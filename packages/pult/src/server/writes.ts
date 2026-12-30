import { z } from "zod";
import { fitsPaymentDay } from "../contract/dates.js";
import {
  connectionServiceSupportsKind,
  projectSchema,
  resourceSchema,
  withBalanceDue,
  type Project,
  type Resource,
} from "../contract/index.js";
import { dictionaries, type Locale } from "../i18n/index.js";
import { connectionServiceForResource } from "./connections.repo.js";
import { transaction, type PultDb } from "./db.js";
import { bindBuilderKeySpace, unbindBuilderKeySpace, type HubDb } from "./hub.js";
import { slugify } from "./ids.js";
import { issueBuilderKey } from "./ingest.js";
import {
  parseProjectInput,
  parseResourceInput,
  resourcePatchSchema,
  type ProjectInput,
  type ProjectPatch,
  type ResourceInput,
} from "./inputs.js";
import {
  getProject,
  nextProjectOrder,
  uniqueProjectId,
  upsertProject,
} from "./projects.repo.js";
import {
  getResource,
  listResources,
  uniqueResourceId,
  upsertResource,
} from "./resources.repo.js";

/** Пределы одного пространства: одинаковы для API и MCP. */
export const MAX_RESOURCES = 100;
export const MAX_SERVERS = 10;

export type WriteLimit = "resources" | "servers";

export type ResourceWriteOutcome =
  | { kind: "created"; resource: Resource }
  | { kind: "updated"; resource: Resource }
  | { kind: "conflict"; id: string }
  | { kind: "not_found" }
  | { kind: "invalid"; error: z.ZodError }
  | { kind: "limit"; limit: WriteLimit; max: number };

export type ProjectWriteOutcome =
  | { kind: "created"; project: Project }
  | { kind: "updated"; project: Project }
  | { kind: "conflict"; id: string }
  | { kind: "not_found" }
  | { kind: "invalid"; error: z.ZodError };

export function limitMessage(limit: WriteLimit, max: number, locale: Locale = "ru"): string {
  const messages = dictionaries[locale].errors;
  if (limit === "servers") return messages.limitServers(max);
  return messages.limitResources(max);
}

/** Пределы действуют только на приглашённых, не на пространство владельца. */
export type ResourceWriteOptions = { isOwner?: boolean };

export function createResourceOutcome(
  db: PultDb,
  input: ResourceInput,
  now: Date,
  options: ResourceWriteOptions = {},
): ResourceWriteOutcome {
  return transaction(db, () => {
    if (input.id !== undefined && getResource(db, input.id)) {
      return { kind: "conflict" as const, id: input.id };
    }
    const resources = listResources(db);
    if (!options.isOwner) {
      if (resources.length >= MAX_RESOURCES) {
        return { kind: "limit" as const, limit: "resources" as const, max: MAX_RESOURCES };
      }
      if (
        input.kind === "server" &&
        resources.filter((resource) => resource.kind === "server").length >= MAX_SERVERS
      ) {
        return { kind: "limit" as const, limit: "servers" as const, max: MAX_SERVERS };
      }
    }
    const id =
      input.id ?? uniqueResourceId(db, slugify(input.name, "resource"));
    const created = parseResourceInput(input, id, now);
    upsertResource(db, created, now);
    return { kind: "created" as const, resource: created };
  });
}

/**
 * Баланс без unit в правке (PATCH, MCP, импорт) наследует прежний "GB":
 * иначе ручная запись трафика после отключения DataImpulse превращается
 * в деньги. Явная валюта в той же правке — способ вернуться к деньгам.
 */
export function inheritBalanceUnit(
  incoming: Resource["balance"],
  existing: Resource["balance"],
  currencyInPatch: unknown,
): Resource["balance"] {
  if (
    incoming === null ||
    incoming === undefined ||
    incoming.unit !== undefined ||
    existing?.unit !== "GB" ||
    typeof currencyInPatch === "string"
  ) {
    return incoming;
  }
  return { ...incoming, unit: "GB" as const };
}

export function patchResourceOutcome(
  db: PultDb,
  id: string,
  patch: z.infer<typeof resourcePatchSchema>,
  now: Date,
  options: ResourceWriteOptions = {},
): ResourceWriteOutcome {
  return transaction(db, () => {
    const existing = getResource(db, id);
    if (!existing) return { kind: "not_found" as const };
    const { id: _ignored, ...changes } = patch;
    const resultingKind = changes.kind ?? existing.kind;
    const connectedService = connectionServiceForResource(db, id);
    const balanceConnected =
      connectedService !== null &&
      existing.kind === "balance" &&
      resultingKind === "balance";
    const expiryConnected =
      connectedService !== null &&
      existing.kind === "subscription" &&
      resultingKind === "subscription" &&
      connectionServiceSupportsKind(connectedService, "subscription");
    if (
      expiryConnected &&
      changes.paidUntil !== undefined &&
      changes.paidUntil !== existing.paidUntil
    ) {
      // Пока подключение живо, срок подписки задаёт опрос API. Форма шлёт
      // неизменённое значение целиком — его не считаем ручной правкой.
      return {
        kind: "invalid" as const,
        error: new z.ZodError([
          {
            code: z.ZodIssueCode.custom,
            path: ["paidUntil"],
            message: "Срок подписки обновляется по API — вручную его менять нельзя",
          },
        ]),
      };
    }
    if (expiryConnected) delete changes.paidUntil;
    if (balanceConnected && connectedService !== null) {
      // Пока у ресурса есть подключение, остаток, валюту, источник и время
      // обновления задаёт сервер. Из карточки принимается только расход:
      // старая копия формы не должна перетирать свежие данные опроса.
      delete changes.currency;
      if (changes.balance !== undefined) {
        if (
          connectedService === "dataimpulse" &&
          changes.balance !== null &&
          changes.balance.dailySpend !== (existing.balance?.dailySpend ?? null)
        ) {
          // У DataImpulse расход трафика вручную не задаётся: отклоняем
          // ошибкой, а не тихо отбрасываем введённое число.
          return {
            kind: "invalid" as const,
            error: new z.ZodError([
              {
                code: z.ZodIssueCode.custom,
                path: ["balance", "dailySpend"],
                message: "Расход DataImpulse обновляется по API — вручную его менять нельзя",
              },
            ]),
          };
        }
        if (
          // Timeweb отдаёт расход в ответе API — ручной расход не принимаем.
          connectedService === "timeweb" ||
          existing.balance === null ||
          existing.balance === undefined ||
          changes.balance === null
        ) {
          delete changes.balance;
        } else {
          changes.balance = {
            ...existing.balance,
            dailySpend: changes.balance.dailySpend,
          };
        }
      }
    } else if (changes.balance !== undefined) {
      changes.balance = inheritBalanceUnit(
        changes.balance,
        existing.balance,
        changes.currency,
      );
    }
    // Срок поправили руками, и прежний день оплаты ему противоречит: иначе
    // `advance` вернёт старое число. 28 февраля при дне 31 не противоречит —
    // это конец месяца. Форма присылает ресурс целиком, поэтому неизменённый
    // `paymentDay` тоже считаем прежним.
    if (
      changes.paidUntil !== undefined &&
      changes.paidUntil !== existing.paidUntil &&
      (changes.paymentDay === undefined || changes.paymentDay === existing.paymentDay) &&
      !fitsPaymentDay(changes.paidUntil, existing.paymentDay)
    ) {
      changes.paymentDay = null;
    }
    const merged = resourceSchema.safeParse({ ...existing, ...changes });
    if (!merged.success) return { kind: "invalid" as const, error: merged.error };
    if (
      !options.isOwner &&
      existing.kind !== "server" &&
      merged.data.kind === "server" &&
      listResources(db).filter((resource) => resource.kind === "server").length >= MAX_SERVERS
    ) {
      return { kind: "limit" as const, limit: "servers" as const, max: MAX_SERVERS };
    }
    const resource = withBalanceDue(merged.data, now);
    upsertResource(db, resource, now);
    return { kind: "updated" as const, resource };
  });
}

export function createProjectOutcome(
  db: PultDb,
  input: ProjectInput,
): ProjectWriteOutcome {
  return transaction(db, () => {
    if (input.id !== undefined && getProject(db, input.id)) {
      return { kind: "conflict" as const, id: input.id };
    }
    const id = input.id ?? uniqueProjectId(db, slugify(input.name, "project"));
    const project = parseProjectInput(input, id, nextProjectOrder(db));
    upsertProject(db, project);
    return { kind: "created" as const, project };
  });
}

export function patchProjectOutcome(
  db: PultDb,
  id: string,
  patch: ProjectPatch,
): ProjectWriteOutcome {
  return transaction(db, () => {
    const existing = getProject(db, id);
    if (!existing) return { kind: "not_found" as const };
    const { id: _ignored, ...changes } = patch;
    const merged = projectSchema.safeParse({ ...existing, ...changes });
    if (!merged.success) return { kind: "invalid" as const, error: merged.error };
    upsertProject(db, merged.data);
    return { kind: "updated" as const, project: merged.data };
  });
}

export type IssuedInstallKey = {
  id: string;
  resourceId: string;
  token: string;
  createdAt: string;
  installCommand: string;
};

/**
 * Новый ключ сборщика для ресурса пространства: прежние ключи ресурса
 * отзываются, их указатели в hub снимаются, новый указатель ведёт в
 * пространство человека. Общая операция API и MCP.
 */
export function issueBuilderInstallKey(options: {
  db: PultDb;
  hub: HubDb;
  spaceId: string | null;
  resourceId: string;
  now: Date;
  publicUrl: string;
}): IssuedInstallKey | null {
  const issued = issueBuilderKey(options.db, options.resourceId, options.now);
  if (!issued) return null;
  for (const tokenHash of issued.revokedTokenHashes) {
    unbindBuilderKeySpace(options.hub, tokenHash);
  }
  if (options.spaceId !== null) {
    bindBuilderKeySpace(options.hub, {
      tokenHash: issued.key.tokenHash,
      spaceId: options.spaceId,
      createdAt: issued.key.createdAt,
    });
  }
  const base = options.publicUrl;
  const installCommand = `curl -fsSL ${base}/probe/pult-probe.sh | sh -s -- ${base} ${issued.token}`;
  return {
    id: issued.key.id,
    resourceId: issued.key.resourceId,
    token: issued.token,
    createdAt: issued.key.createdAt,
    installCommand,
  };
}
