import { createHash, randomBytes, randomUUID } from "node:crypto";
import { z } from "zod";
import {
  addMonthsClamped,
  dayOfMonth,
  fitsPaymentDay,
  fromDayNumber,
  toDayNumber,
} from "../contract/dates.js";
import {
  currencySchema,
  diskSchema,
  isoDate,
  isoDateTime,
  resourceSchema,
  silenceReachedAt,
  SILENT_AFTER_MS,
  withBalanceDue,
  type Check,
  type Measurement,
  type Outage,
  type Resource,
} from "../contract/index.js";
import {
  createBuilderKey,
  findBuilderKeyByTokenHash,
  listBuilderKeys,
  revokeBuilderKey,
  touchBuilderKey,
  type BuilderKey,
} from "./builder-keys.repo.js";
import { hasConnectionForResource } from "./connections.repo.js";
import { withTransaction, type PultDb } from "./db.js";
import { findBuilderKeySpace, type HubDb } from "./hub.js";
import { toUtcIso } from "./iso.js";
import type { Spaces } from "./spaces.js";
import {
  latestPaymentForResource,
  recordPayment,
  type Payment,
} from "./payments.repo.js";
import { getResource, listResources, upsertResource } from "./resources.repo.js";
import {
  deleteCheck,
  getCheck,
  insertMeasurement,
  latestMeasurements,
  listChecks,
  listOpenIncidents,
  listOpenServerIncidentsForResource,
  upsertCheck,
  upsertIncident,
} from "./telemetry.repo.js";

/** Тело замера больше 64 КБ не принимаем (лимит ставится и на маршруте). */
export const INGEST_BODY_LIMIT = 64 * 1024;
/** Один сервер не чаще раза в 10 секунд. */
export const INGEST_MIN_INTERVAL_MS = 10_000;
/** Молчание сборщика 5 минут открывает происшествие «не отвечает». */
export const SILENCE_TIMEOUT_MS = SILENT_AFTER_MS;
/** Допуск на расхождение часов сборщика и Пульта: время дальше него — из будущего. */
export const BALANCE_FUTURE_TOLERANCE_MS = 5 * 60 * 1000;

/** Начало id происшествия, которое Пульт открывает сам по молчанию сервера. */
export const SILENCE_INCIDENT_PREFIX = "silence:";

const INGEST_CHECK_KINDS = ["backup", "connection", "unit"] as const;

export const ingestCheckSchema = z.object({
  kind: z.enum(INGEST_CHECK_KINDS),
  // Длинное обрезаем, а не отвергаем: иначе из-за одной строки пропал бы весь замер.
  name: z.string().transform((value) => value.slice(0, 200) || "без имени"),
  ok: z.boolean(),
  /** Судить рано (служба ещё не запускалась или выполняется): прежний итог остаётся. */
  pending: z.boolean().optional(),
  error: z
    .string()
    .transform((value) => value.slice(0, 1000))
    .nullable()
    .optional(),
});

export const ingestMeasurementSchema = z.object({
  cpuPercent: z.number().finite().min(0).max(100),
  memoryUsedGb: z.number().finite().nonnegative(),
  memoryTotalGb: z.number().finite().positive(),
  // null — сборщик не смог получить данные о дисках; в базе старые поля
  // остаются числом (0), а «неизвестно» несёт disks:null.
  diskPercent: z.number().finite().min(0).max(100).nullable().optional(),
  cpuCount: z.number().int().positive().nullable().optional(),
  diskTotalGb: z.number().finite().positive().nullable().optional(),
  diskFreeGb: z.number().finite().nonnegative().nullable().optional(),
  disks: z.array(diskSchema).max(16).nullable().optional(),
  containers: z.number().int().nonnegative().nullable().optional(),
  startedAt: isoDateTime.nullable().optional(),
  rebootPending: z.boolean().optional(),
  failedServices: z
    .array(z.string())
    .transform((items) => items.filter((item) => item !== "").slice(0, 200))
    .optional(),
});

export const ingestBodySchema = z.object({
  // Необязательный id ресурса: если прислан и не совпадает с ключом — 403.
  resourceId: z.string().min(1).optional(),
  measurement: ingestMeasurementSchema,
  checks: z
    .array(ingestCheckSchema)
    .transform((items) => items.slice(0, 100))
    .optional(),
});

export type IngestBody = z.infer<typeof ingestBodySchema>;
export type IngestCheckResult = z.infer<typeof ingestCheckSchema>;

/** Тело оплаты подписки от сборщика; лишние поля отбрасываются схемой. */
export const ingestPaymentSchema = z.object({
  amount: z.number().finite().nonnegative(),
  currency: currencySchema,
  paidAt: isoDate,
  paidUntil: isoDate.optional(),
});

export type IngestPaymentBody = z.infer<typeof ingestPaymentSchema>;

/**
 * Остаток на счёте от сборщика, который читает готовый файл замера.
 * Лишние поля файла сюда не попадают: схема их отбрасывает.
 */
export const ingestBalanceSchema = z.object({
  balance: z.number().finite().nonnegative(),
  measuredAt: isoDateTime,
});

export type IngestBalanceBody = z.infer<typeof ingestBalanceSchema>;

export function hashBuilderToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export type IssuedBuilderKey = {
  key: BuilderKey;
  token: string;
  /** Хеши отозванных прежних ключей этого ресурса — их указатели снимает API. */
  revokedTokenHashes: string[];
};

/** Сырой ключ показывается один раз; в базе только его SHA-256. */
export function issueBuilderKey(
  db: PultDb,
  resourceId: string,
  now: Date,
): IssuedBuilderKey | null {
  const token = randomBytes(32).toString("hex");
  const createdAt = now.toISOString();
  const outcome = withTransaction(db.raw, () => {
    if (!getResource(db, resourceId)) return null;
    const revokedTokenHashes: string[] = [];
    for (const existing of listBuilderKeys(db, resourceId)) {
      if (existing.revokedAt === null) {
        revokeBuilderKey(db, existing.id, createdAt);
        revokedTokenHashes.push(existing.tokenHash);
      }
    }
    const key = createBuilderKey(db, {
      id: `bk-${randomUUID()}`,
      resourceId,
      tokenHash: hashBuilderToken(token),
      createdAt,
      revokedAt: null,
      lastSeenAt: null,
    });
    return { key, revokedTokenHashes };
  });
  return outcome === null ? null : { ...outcome, token };
}

type HeaderValue = string | string[] | undefined;

function firstHeader(value: HeaderValue): string | null {
  if (typeof value === "string") return value;
  if (Array.isArray(value) && typeof value[0] === "string") return value[0];
  return null;
}

export function extractBuilderToken(headers: Record<string, HeaderValue>): string | null {
  const direct = firstHeader(headers["x-pult-key"]);
  if (direct !== null && direct.trim() !== "") return direct.trim();
  const authorization = firstHeader(headers.authorization);
  if (authorization !== null) {
    const match = /^Bearer\s+(.+)$/i.exec(authorization.trim());
    if (match && match[1]!.trim() !== "") return match[1]!.trim();
  }
  return null;
}

export function authenticateBuilderKey(db: PultDb, token: string | null): BuilderKey | null {
  if (token === null || token === "") return null;
  const key = findBuilderKeyByTokenHash(db, hashBuilderToken(token));
  if (!key || key.revokedAt !== null) return null;
  if (!getResource(db, key.resourceId)) return null;
  return key;
}

export type IngestTarget =
  | { ok: true; db: PultDb; spaceId: string | null }
  | { ok: false; error: "space_unavailable" };

/**
 * Пространство для `/ingest` ищется по SHA-256 ключа в hub. Старая база
 * владельца остаётся запасным путём только для ключей без указателя (до
 * переноса); ошибка открытия базы одного пространства не должна давать доступ
 * к чужой базе.
 */
export function resolveIngestTarget(options: {
  hub: HubDb;
  spaces: Spaces;
  legacyDb: PultDb;
  token: string | null;
}): IngestTarget {
  if (options.token === null || options.token === "") {
    return { ok: true, db: options.legacyDb, spaceId: null };
  }
  const pointer = findBuilderKeySpace(options.hub, hashBuilderToken(options.token));
  if (!pointer) return { ok: true, db: options.legacyDb, spaceId: null };
  try {
    const db = options.spaces.open(pointer.spaceId);
    if (!db.ping()) return { ok: false, error: "space_unavailable" };
    return { ok: true, db, spaceId: pointer.spaceId };
  } catch {
    return { ok: false, error: "space_unavailable" };
  }
}

function upsertIngestCheck(
  db: PultDb,
  resourceId: string,
  result: IngestCheckResult,
  now: Date,
): Check {
  const id = `${result.kind}:${resourceId}:${result.name}`;
  const existing = getCheck(db, id);
  const at = now.toISOString();
  if (result.pending === true) {
    if (existing !== null) return existing;
    return upsertCheck(db, {
      id,
      kind: result.kind,
      target: result.name,
      resourceId,
      lastSuccessAt: null,
      lastErrorAt: null,
      lastError: null,
      manual: false,
    });
  }
  const check: Check = {
    id,
    kind: result.kind,
    target: result.name,
    resourceId,
    lastSuccessAt: result.ok ? at : (existing?.lastSuccessAt ?? null),
    lastErrorAt: result.ok ? (existing?.lastErrorAt ?? null) : at,
    lastError: result.ok
      ? (existing?.lastError ?? null)
      : (result.error ?? "проверка не прошла"),
    manual: false,
    consecutiveFailures: result.ok ? 0 : (existing?.consecutiveFailures ?? 0) + 1,
    checkedAt: at,
  };
  return upsertCheck(db, check);
}

/**
 * Сборщик присылает весь список проверок. Чего в нём больше нет, то убрали из
 * конфига сервера: без удаления такая проверка осталась бы красной навсегда.
 */
function dropMissingChecks(db: PultDb, resourceId: string, kept: readonly Check[]): void {
  const keptIds = new Set(kept.map((check) => check.id));
  for (const check of listChecks(db)) {
    const fromProbe = INGEST_CHECK_KINDS.some((kind) => check.id.startsWith(`${kind}:${resourceId}:`));
    if (fromProbe && check.resourceId === resourceId && !keptIds.has(check.id)) {
      deleteCheck(db, check.id);
    }
  }
}

export function closeSilenceIncidents(db: PultDb, resourceId: string, now: Date): number {
  let closed = 0;
  // Приём замера не читает всю историю происшествий: только открытые этого сервера.
  for (const incident of listOpenServerIncidentsForResource(db, resourceId)) {
    if (incident.endedAt !== null) continue;
    upsertIncident(db, { ...incident, endedAt: now.toISOString() });
    closed += 1;
  }
  return closed;
}

export type IngestOutcome =
  | { ok: true; measurement: Measurement; checks: Check[] }
  | { ok: false; code: 401 | 403 | 429; error: string };

export type PaymentIngestOutcome =
  | { ok: true; resource: Resource; payment: Payment; unchanged: boolean }
  | { ok: false; code: 400 | 401 | 403 | 409 | 429; error: string };

export type BalanceIngestOutcome =
  | { ok: true; resource: Resource; unchanged: boolean }
  | { ok: false; code: 400 | 401 | 403 | 409 | 429; error: string };

/**
 * Приём остатка от сборщика: ключ привязан к ресурсу вида balance с валютой
 * USD и без неденежной единицы и без включённого опрашиваемого подключения.
 * Время замера дальше серверного больше чем на 5 минут отклоняется, небольшое
 * расхождение часов заменяется временем сервера, более старый замер не затирает
 * записанный. Обновление сохраняет ручной расход и пересчитывает прогноз срока.
 */
export function ingestBalance(
  db: PultDb,
  key: BuilderKey,
  body: IngestBalanceBody,
  now: Date,
): BalanceIngestOutcome {
  return withTransaction(db.raw, (): BalanceIngestOutcome => {
    const fresh = findBuilderKeyByTokenHash(db, key.tokenHash);
    if (!fresh || fresh.revokedAt !== null) {
      return { ok: false, code: 401, error: "unauthorized" };
    }
    const current = getResource(db, fresh.resourceId);
    if (!current) return { ok: false, code: 401, error: "unauthorized" };
    if (current.kind !== "balance") {
      return { ok: false, code: 403, error: "forbidden_kind" };
    }
    if (current.currency !== "USD") {
      return { ok: false, code: 403, error: "forbidden_currency" };
    }
    if (current.balance?.unit !== undefined) {
      return { ok: false, code: 403, error: "forbidden_unit" };
    }
    if (hasConnectionForResource(db, current.id)) {
      return { ok: false, code: 409, error: "connection_enabled" };
    }

    const serverIso = toUtcIso(now.toISOString());
    const serverMs = now.getTime();
    const incomingMs = Date.parse(body.measuredAt);
    if (incomingMs > serverMs + BALANCE_FUTURE_TOLERANCE_MS) {
      return { ok: false, code: 400, error: "future_balance" };
    }
    const measuredAt = incomingMs > serverMs ? serverIso : toUtcIso(body.measuredAt);
    const recordedAt = current.balance?.recordedAt;
    if (recordedAt !== undefined) {
      const recordedMs = Date.parse(recordedAt);
      if (Number.isFinite(recordedMs)) {
        if (incomingMs < recordedMs) {
          return { ok: false, code: 409, error: "stale_balance" };
        }
        if (incomingMs === recordedMs) {
          return { ok: true, resource: current, unchanged: true };
        }
      }
    }
    if (fresh.lastSeenAt !== null) {
      const lastMs = Date.parse(fresh.lastSeenAt);
      if (Number.isFinite(lastMs) && serverMs - lastMs < INGEST_MIN_INTERVAL_MS) {
        return { ok: false, code: 429, error: "too_frequent" };
      }
    }

    const next = withBalanceDue(
      resourceSchema.parse({
        ...current,
        currency: "USD",
        balance: {
          amount: body.balance,
          dailySpend: current.balance?.dailySpend ?? null,
          recordedAt: measuredAt,
          source: "xai",
        },
      }),
      now,
    );
    upsertResource(db, next, now);
    touchBuilderKey(db, fresh.id, serverIso);
    return { ok: true, resource: next, unchanged: false };
  });
}

/**
 * Приём оплаты подписки от сборщика: пишет цену, валюту и последнюю оплату,
 * срок сдвигает по присланной дате или от даты оплаты на период по правилам
 * дня оплаты. Старая и будущая оплата отклоняются, повтор той же даты ничего
 * не меняет; частота ограничена как у `/ingest`.
 */
export function ingestPayment(
  db: PultDb,
  key: BuilderKey,
  body: IngestPaymentBody,
  now: Date,
): PaymentIngestOutcome {
  return withTransaction(db.raw, (): PaymentIngestOutcome => {
    const fresh = findBuilderKeyByTokenHash(db, key.tokenHash);
    if (!fresh || fresh.revokedAt !== null) {
      return { ok: false, code: 401, error: "unauthorized" };
    }
    const current = getResource(db, fresh.resourceId);
    if (!current) return { ok: false, code: 401, error: "unauthorized" };
    if (current.kind !== "subscription") {
      return { ok: false, code: 403, error: "forbidden_kind" };
    }

    const paidAtDay = toDayNumber(body.paidAt);
    if (paidAtDay > toDayNumber(now)) {
      return { ok: false, code: 400, error: "future_payment" };
    }
    const latest = latestPaymentForResource(db, current.id);
    if (latest) {
      const latestDay = toDayNumber(latest.paidAt);
      if (paidAtDay < latestDay) {
        return { ok: false, code: 409, error: "stale_payment" };
      }
      if (paidAtDay === latestDay) {
        return { ok: true, resource: current, payment: latest, unchanged: true };
      }
    }
    if (fresh.lastSeenAt !== null) {
      const lastMs = Date.parse(fresh.lastSeenAt);
      if (
        Number.isFinite(lastMs) &&
        now.getTime() - lastMs < INGEST_MIN_INTERVAL_MS
      ) {
        return { ok: false, code: 429, error: "too_frequent" };
      }
    }

    let nextPaidUntil = current.paidUntil ?? null;
    let nextPaymentDay = current.paymentDay;
    let setPaymentDay = false;
    if (body.paidUntil !== undefined) {
      nextPaidUntil = body.paidUntil;
      if (
        current.paymentDay !== null &&
        current.paymentDay !== undefined &&
        !fitsPaymentDay(nextPaidUntil, current.paymentDay)
      ) {
        nextPaymentDay = null;
        setPaymentDay = true;
      }
    } else if (current.period === "month" || current.period === "year") {
      const baseDay = toDayNumber(body.paidAt);
      const keepAnchor =
        current.paymentDay !== null &&
        current.paymentDay !== undefined &&
        fitsPaymentDay(body.paidAt, current.paymentDay);
      const anchorDay = keepAnchor ? current.paymentDay! : dayOfMonth(baseDay);
      const months = current.period === "year" ? 12 : 1;
      nextPaidUntil = fromDayNumber(addMonthsClamped(baseDay, months, anchorDay));
      nextPaymentDay = anchorDay;
      setPaymentDay = true;
    }

    const next = resourceSchema.parse({
      ...current,
      price: body.amount,
      currency: body.currency,
      paidUntil: nextPaidUntil,
      ...(setPaymentDay ? { paymentDay: nextPaymentDay ?? null } : {}),
    });
    upsertResource(db, next, now);
    const payment = recordPayment(db, {
      resourceId: current.id,
      paidAt: body.paidAt,
      fromPaidUntil: current.paidUntil ?? null,
      toPaidUntil: next.paidUntil ?? body.paidAt,
      paymentDay: next.paymentDay ?? null,
      source: "manual",
      amount: body.amount,
    });
    touchBuilderKey(db, fresh.id, toUtcIso(now.toISOString()));
    return { ok: true, resource: next, payment, unchanged: false };
  });
}

export function ingestMeasurement(
  db: PultDb,
  key: BuilderKey,
  body: IngestBody,
  now: Date,
): IngestOutcome {
  if (body.resourceId !== undefined && body.resourceId !== key.resourceId) {
    return { ok: false, code: 403, error: "forbidden_resource" };
  }
  // В базе время хранится только каноническим ISO UTC — сравниваем строки.
  const measuredAt = toUtcIso(now.toISOString());
  return withTransaction(db.raw, (): IngestOutcome => {
    const fresh = findBuilderKeyByTokenHash(db, key.tokenHash);
    if (!fresh || fresh.revokedAt !== null) {
      return { ok: false, code: 401, error: "unauthorized" };
    }
    const latestRow = db.raw
      .prepare(
        `SELECT measured_at FROM measurements
         WHERE resource_id = ?
         ORDER BY measured_at DESC, id DESC
         LIMIT 1`,
      )
      .get(key.resourceId) as { measured_at?: string } | undefined;
    if (latestRow?.measured_at) {
      const lastMs = Date.parse(latestRow.measured_at);
      if (Number.isFinite(lastMs) && now.getTime() - lastMs < INGEST_MIN_INTERVAL_MS) {
        return { ok: false, code: 429, error: "too_frequent" };
      }
    }

    const measurement: Measurement = {
      id: `m-${randomUUID()}`,
      resourceId: key.resourceId,
      measuredAt,
      cpuPercent: body.measurement.cpuPercent,
      memoryUsedGb: body.measurement.memoryUsedGb,
      memoryTotalGb: body.measurement.memoryTotalGb,
      diskPercent: body.measurement.diskPercent ?? 0,
      cpuCount: body.measurement.cpuCount ?? null,
      diskTotalGb: body.measurement.diskTotalGb ?? null,
      diskFreeGb: body.measurement.diskFreeGb ?? null,
      ...(body.measurement.disks === undefined ? {} : { disks: body.measurement.disks }),
      containers: body.measurement.containers ?? null,
      startedAt: body.measurement.startedAt ? toUtcIso(body.measurement.startedAt) : null,
      rebootPending: body.measurement.rebootPending ?? false,
      ...(body.measurement.failedServices === undefined
        ? {}
        : { failedServices: body.measurement.failedServices }),
    };
    insertMeasurement(db, measurement);

    const checks: Check[] = [];
    for (const result of body.checks ?? []) {
      checks.push(upsertIngestCheck(db, key.resourceId, result, now));
    }
    if (body.checks !== undefined) dropMissingChecks(db, key.resourceId, checks);
    closeSilenceIncidents(db, key.resourceId, now);
    touchBuilderKey(db, key.id, measuredAt);
    return { ok: true, measurement, checks };
  });
}

/**
 * Молчание: если по серверу нет замера 5 минут и открытого происшествия ещё
 * нет — открываем одно. Повторный вызов (в т.ч. после перезапуска Пульта) не
 * создаёт второго: id привязан к последнему замеру, а открытое происшествие
 * проверяется явно.
 *
 * Время, когда не работал сам Пульт, молчанием не считается — см. `silenceReachedAt`.
 */
export function sweepSilence(
  db: PultDb,
  now: Date,
  outages: readonly Outage[],
): number {
  return withTransaction(db.raw, () => {
    const incidents = listOpenIncidents(db);
    const latestByResource = new Map(
      latestMeasurements(db).map((measurement) => [measurement.resourceId, measurement]),
    );
    let opened = 0;
    for (const resource of listResources(db)) {
      if (resource.kind !== "server") continue;
      const latest = latestByResource.get(resource.id);
      if (!latest) continue;
      const measuredMs = Date.parse(latest.measuredAt);
      if (!Number.isFinite(measuredMs)) continue;
      const ownIncidentId = `${SILENCE_INCIDENT_PREFIX}${resource.id}:${latest.id}`;
      // Замера не было с тех пор, как открыли это происшествие: сервер всё ещё молчит.
      if (incidents.some((incident) => incident.id === ownIncidentId)) continue;
      const fellAt = silenceReachedAt(measuredMs, now.getTime(), outages);
      if (fellAt === null) {
        // Замер свежий — молчание кончилось, даже если приём его не закрыл.
        for (const incident of incidents) {
          if (
            incident.id.startsWith(SILENCE_INCIDENT_PREFIX) &&
            incident.resourceId === resource.id &&
            incident.endedAt === null
          ) {
            upsertIncident(db, { ...incident, endedAt: latest.measuredAt });
            incident.endedAt = latest.measuredAt;
          }
        }
        continue;
      }
      const hasOpen = incidents.some(
        (incident) =>
          incident.kind === "server" &&
          incident.resourceId === resource.id &&
          incident.endedAt === null,
      );
      if (hasOpen) continue;
      const incident = {
        id: ownIncidentId,
        kind: "server" as const,
        title: `${resource.name} не отвечает`,
        resourceId: resource.id,
        startedAt: new Date(fellAt).toISOString(),
        endedAt: null,
      };
      upsertIncident(db, incident);
      incidents.push(incident);
      opened += 1;
    }
    return opened;
  });
}
