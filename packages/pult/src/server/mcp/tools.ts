import { z } from "zod";
import { fromDayNumber, toDayNumber } from "../../contract/dates.js";
import {
  counts,
  currencySchema,
  dateLabel,
  dueLabel,
  isoDate,
  loadRangeSchema,
  occurrences,
  resourceKindSchema,
  rows,
  resourceDueDate,
  type Outage,
  type Resource,
} from "../../contract/index.js";
import type { PultDb } from "../db.js";
import type { HubDb, Person } from "../hub.js";
import {
  projectPatchSchema,
  resourcePatchSchema,
  resourceInputSchema,
  type ResourceInput,
} from "../inputs.js";
import { loadHistory } from "../load.js";
import { markResourcePaid } from "../payments.repo.js";
import { findProjectByName, getProject } from "../projects.repo.js";
import { findResourceByKindAndName, getResource, listResources } from "../resources.repo.js";
import { getState } from "../state.js";
import {
  createProjectOutcome,
  createResourceOutcome,
  issueBuilderInstallKey,
  limitMessage,
  patchProjectOutcome,
  patchResourceOutcome,
  type ProjectWriteOutcome,
  type ResourceWriteOutcome,
} from "../writes.js";
import { rateLimitMessage, type McpRateLimiter } from "./auth.js";
import type { McpKeyWithHash } from "./keys.repo.js";

export type ToolCallResult = {
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
};

export type PultToolContext = {
  hub: HubDb;
  db: PultDb;
  person: Person;
  /** Пространство владельца: пределы ресурсов и серверов на него не действуют. */
  isOwner: boolean;
  key: McpKeyWithHash;
  now: () => Date;
  /** Перерывы в работе Пульта — как в `GET /api/state`. */
  outages: readonly Outage[];
  publicUrl: string;
  rateLimiter: McpRateLimiter;
};

export type PultTool = {
  name: string;
  description: string;
  write: boolean;
  schema: z.ZodTypeAny;
  run: (args: unknown, ctx: PultToolContext) => ToolCallResult | Promise<ToolCallResult>;
};

const COMMON_NOTE =
  "Неизвестную цену и дату оставляй пустой (null), а не выдумывай. Пароли и токены в заметки не пиши.";

export const PULT_MCP_INSTRUCTIONS =
  "Пульт — личные серверы, домены, подписки и оплаты. " +
  "Для записи нужен ключ с правом «чтение и запись»; ключ «чтение» видит только чтение. " +
  COMMON_NOTE;

function ok(data: unknown): ToolCallResult {
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
}

function fail(text: string): ToolCallResult {
  return { content: [{ type: "text", text }], isError: true };
}

function notFound(kind: string, id: string): ToolCallResult {
  return fail(`не найдено: ${kind} с id «${id}» не существует`);
}

function formatZodError(error: z.ZodError): string {
  const parts = error.issues.map((issue) => {
    const path = issue.path.join(".");
    return path ? `${path} — ${issue.message}` : issue.message;
  });
  return `Аргументы не прошли проверку: ${[...new Set(parts)].join("; ")}`;
}

function mapResourceOutcome(
  outcome: ResourceWriteOutcome,
  action: "создан" | "изменён",
): ToolCallResult {
  if (outcome.kind === "created" || outcome.kind === "updated") {
    return ok({
      ok: true,
      action: outcome.kind === "created" ? "создан" : action,
      resource: outcome.resource,
    });
  }
  if (outcome.kind === "conflict") {
    return fail(`Ресурс с id «${outcome.id}» уже существует. Измените существующий ресурс по id.`);
  }
  if (outcome.kind === "not_found") return fail("не найдено: ресурс не существует");
  if (outcome.kind === "invalid") return fail(formatZodError(outcome.error));
  return fail(limitMessage(outcome.limit, outcome.max));
}

function mapProjectOutcome(
  outcome: ProjectWriteOutcome,
  action: "создан" | "изменён",
): ToolCallResult {
  if (outcome.kind === "created" || outcome.kind === "updated") {
    return ok({
      ok: true,
      action: outcome.kind === "created" ? "создан" : action,
      project: outcome.project,
    });
  }
  if (outcome.kind === "conflict") {
    return fail(`Проект с id «${outcome.id}» уже существует. Измените существующий проект по id.`);
  }
  if (outcome.kind === "not_found") return fail("не найдено: проект не существует");
  return fail(formatZodError(outcome.error));
}

const saveResourceSchema = resourcePatchSchema.extend({
  name: z.string().trim().min(1).optional(),
});

const saveProjectSchema = projectPatchSchema.extend({
  name: z.string().trim().min(1).optional(),
});

const markPaidSchema = z.object({
  id: z.string().min(1),
  expectedPaidUntil: isoDate.nullable(),
});

const installCommandSchema = z.object({
  id: z.string().min(1),
});

const upcomingSchema = z.object({
  days: z.number().int().min(1).max(3650).default(30),
});

const listResourcesSchema = z.object({
  kind: resourceKindSchema.optional(),
});

const serverLoadSchema = z.object({
  id: z.string().min(1).optional(),
  range: loadRangeSchema.default("week"),
});

const summarySchema = z.object({});

function upcomingEntry(
  resource: Resource,
  date: string,
  today: number,
  now: Date,
): Record<string, unknown> {
  const daysUntil = toDayNumber(date) - today;
  return {
    resourceId: resource.id,
    name: resource.name,
    kind: resource.kind,
    date,
    daysUntil,
    overdue: daysUntil < 0,
    dateLabel: dateLabel(date, now),
    dueLabel: dueLabel(date, now),
    price: resource.price,
    currency: resource.currency,
    period: resource.period,
    ownership: resource.ownership,
  };
}

export const PULT_TOOLS: readonly PultTool[] = [
  {
    name: "pult_summary",
    write: false,
    description:
      "Общий статус Пульта: сколько ресурсов, серверов, проектов, красных и жёлтых строк и что требует внимания. " +
      COMMON_NOTE,
    schema: summarySchema,
    run: (_args, ctx) => {
      const now = ctx.now();
      const state = getState(ctx.db, now, ctx.outages);
      const allRows = rows(state, state.settings, now);
      const attention = allRows
        .filter((row) => row.status === "red" || row.status === "yellow")
        .map((row) => ({
          id: row.id,
          kind: row.kind,
          status: row.status,
          section: row.section,
          name: row.name,
          resourceId: row.resourceId,
          due: row.due,
          label: row.label,
          projectIds: row.projectIds,
        }));
      return ok({
        now: now.toISOString(),
        counts: counts(allRows),
        resources: state.resources.length,
        servers: state.resources.filter((resource) => resource.kind === "server").length,
        projects: state.projects.length,
        attention,
      });
    },
  },
  {
    name: "pult_upcoming",
    write: false,
    description:
      "Оплаты и сроки на ближайшие N дней (по умолчанию 30), включая просроченные сроки. " +
      COMMON_NOTE,
    schema: upcomingSchema,
    run: (args, ctx) => {
      const { days } = args as z.infer<typeof upcomingSchema>;
      const now = ctx.now();
      const today = toDayNumber(now);
      const end = today + days;
      const from = fromDayNumber(today);
      const to = fromDayNumber(end);
      const entries: Array<Record<string, unknown>> = [];
      for (const resource of listResources(ctx.db)) {
        const due = resourceDueDate(resource, now);
        if (due === null) continue;
        const dueDay = toDayNumber(due);
        if (dueDay < today) {
          entries.push(upcomingEntry(resource, due, today, now));
          continue;
        }
        const effective: Resource = { ...resource, paidUntil: due };
        for (const date of occurrences(effective, from, to)) {
          entries.push(upcomingEntry(resource, date, today, now));
        }
      }
      entries.sort((a, b) => {
        const dateA = String(a.date);
        const dateB = String(b.date);
        if (dateA !== dateB) return dateA < dateB ? -1 : 1;
        const idA = String(a.resourceId);
        const idB = String(b.resourceId);
        return idA === idB ? 0 : idA < idB ? -1 : 1;
      });
      return ok({ days, from, to, payments: entries });
    },
  },
  {
    name: "pult_list_resources",
    write: false,
    description:
      "Список всех ресурсов пространства (серверы, домены, подписки, балансы, прочее); можно отфильтровать по виду kind. " +
      COMMON_NOTE,
    schema: listResourcesSchema,
    run: (args, ctx) => {
      const { kind } = args as z.infer<typeof listResourcesSchema>;
      const resources = listResources(ctx.db).filter((resource) =>
        kind === undefined ? true : resource.kind === kind,
      );
      return ok({ count: resources.length, resources });
    },
  },
  {
    name: "pult_server_load",
    write: false,
    description:
      "Нагрузка серверов и прогноз заполнения дисков за отрезок range (day, week или month; по умолчанию week). " +
      "Если передан id — только этот сервер; чужой или несуществующий id даёт «не найдено». " +
      COMMON_NOTE,
    schema: serverLoadSchema,
    run: (args, ctx) => {
      const { id, range } = args as z.infer<typeof serverLoadSchema>;
      if (id !== undefined) {
        const resource = getResource(ctx.db, id);
        if (!resource || resource.kind !== "server") {
          return notFound("сервер", id);
        }
      }
      const history = loadHistory(ctx.db, ctx.now(), range);
      if (id === undefined) return ok(history);
      return ok({
        range: history.range,
        servers: { [id]: history.servers[id] ?? [] },
        forecast: { [id]: history.forecast[id] ?? [] },
      });
    },
  },
  {
    name: "pult_save_resource",
    write: true,
    description:
      "Создать или изменить ресурс (сервер, домен, подписку, баланс, прочее). " +
      "У подписки isAi: true/false — это ИИ, null — определить по названию. " +
      "С id — меняет существующий ресурс; несуществующий id отвечает «не найдено». " +
      "Без id находит ресурс того же вида с тем же именем и возвращает/обновляет его, не создавая дубль. " +
      COMMON_NOTE,
    schema: saveResourceSchema,
    run: (args, ctx) => {
      const input = args as z.infer<typeof saveResourceSchema>;
      const now = ctx.now();
      if (input.id !== undefined) {
        if (!getResource(ctx.db, input.id)) return notFound("ресурс", input.id);
        const { id: _ignored, ...patch } = input;
        return mapResourceOutcome(
          patchResourceOutcome(ctx.db, input.id, patch, now, { isOwner: ctx.isOwner }),
          "изменён",
        );
      }
      if (input.kind === undefined || input.name === undefined) {
        return fail("Для создания ресурса нужно указать поля kind и name.");
      }
      const existing = findResourceByKindAndName(ctx.db, input.kind, input.name);
      if (existing) {
        const { id: _ignored, ...patch } = input;
        return mapResourceOutcome(
          patchResourceOutcome(ctx.db, existing.id, patch, now, { isOwner: ctx.isOwner }),
          "изменён",
        );
      }
      const parsed = resourceInputSchema.safeParse(input);
      if (!parsed.success) return fail(formatZodError(parsed.error));
      return mapResourceOutcome(
        createResourceOutcome(ctx.db, parsed.data as ResourceInput, now, {
          isOwner: ctx.isOwner,
        }),
        "создан",
      );
    },
  },
  {
    name: "pult_save_project",
    write: true,
    description:
      "Создать или изменить проект. С id — меняет существующий проект; несуществующий id отвечает «не найдено». " +
      "Без id повторное создание с тем же именем возвращает имеющийся проект, не создавая дубль. " +
      COMMON_NOTE,
    schema: saveProjectSchema,
    run: (args, ctx) => {
      const input = args as z.infer<typeof saveProjectSchema>;
      if (input.id !== undefined) {
        if (!getProject(ctx.db, input.id)) return notFound("проект", input.id);
        const { id: _ignored, ...patch } = input;
        return mapProjectOutcome(patchProjectOutcome(ctx.db, input.id, patch), "изменён");
      }
      if (input.name === undefined) {
        return fail("Для создания проекта нужно указать поле name.");
      }
      const existing = findProjectByName(ctx.db, input.name);
      if (existing) {
        if (input.order === undefined) {
          return ok({ ok: true, action: "существующий", project: existing });
        }
        return mapProjectOutcome(
          patchProjectOutcome(ctx.db, existing.id, { order: input.order }),
          "изменён",
        );
      }
      return mapProjectOutcome(
        createProjectOutcome(ctx.db, {
          name: input.name,
          ...(input.order === undefined ? {} : { order: input.order }),
        }),
        "создан",
      );
    },
  },
  {
    name: "pult_mark_paid",
    write: true,
    description:
      "Отметить очередную оплату ресурса: сдвигает срок на период и пишет оплату в журнал. " +
      "Обязательно передай expectedPaidUntil — тот paidUntil, который ты видел (или null, если срок пуст). " +
      "Если срок уже изменился, возвращает отказ с актуальным значением, чтобы не сдвинуть дважды. " +
      COMMON_NOTE,
    schema: markPaidSchema,
    run: (args, ctx) => {
      const input = args as z.infer<typeof markPaidSchema>;
      const existing = getResource(ctx.db, input.id);
      if (!existing) return notFound("ресурс", input.id);
      const result = markResourcePaid(ctx.db, input.id, input.expectedPaidUntil, ctx.now());
      if (result.ok) {
        return ok({ ok: true, resource: result.resource, payment: result.payment });
      }
      if (result.reason === "not_found") return notFound("ресурс", input.id);
      if (result.reason === "conflict") {
        return fail(
          `Срок оплаты уже изменился: сейчас paidUntil = ${result.currentPaidUntil ?? "пусто"}. ` +
            "Повторите вызов с актуальным expectedPaidUntil.",
        );
      }
      return fail(
        "Нельзя отметить оплату: у ресурса нет срока или периода, либо срок не сдвигается.",
      );
    },
  },
  {
    name: "pult_server_install_command",
    write: true,
    description:
      "Команда установки сборщика замеров для сервера. Внимание: прежний ключ сервера перестанет работать — " +
      "новый ключ отзывает предыдущие ключи этого сервера. " +
      COMMON_NOTE,
    schema: installCommandSchema,
    run: (args, ctx) => {
      const { id } = args as z.infer<typeof installCommandSchema>;
      const resource = getResource(ctx.db, id);
      if (!resource) return notFound("сервер", id);
      if (resource.kind !== "server") {
        return fail(`не найдено: сервер с id «${id}» не существует (ресурс другого вида)`);
      }
      const issued = issueBuilderInstallKey({
        db: ctx.db,
        hub: ctx.hub,
        spaceId: ctx.person.spaceId,
        resourceId: id,
        now: ctx.now(),
        publicUrl: ctx.publicUrl,
      });
      if (!issued) return notFound("сервер", id);
      return ok({
        ...issued,
        warning: "Прежний ключ сервера перестанет работать.",
      });
    },
  },
];

export const PULT_TOOLS_BY_NAME = new Map(PULT_TOOLS.map((tool) => [tool.name, tool]));

export function listedTools(access: "read" | "write"): Array<{
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}> {
  return PULT_TOOLS.filter((tool) => access === "write" || !tool.write).map((tool) => ({
    name: tool.name,
    description: tool.description,
    inputSchema: zodToJsonSchema(tool.schema),
  }));
}

export async function callPultTool(
  name: string,
  rawArgs: unknown,
  ctx: PultToolContext,
): Promise<ToolCallResult> {
  const rate = ctx.rateLimiter.take(ctx.key.id, ctx.now().getTime());
  if (!rate.ok) return fail(rateLimitMessage(rate.retryAfterSeconds));
  const tool = PULT_TOOLS_BY_NAME.get(name);
  if (!tool) return fail(`Неизвестный инструмент: ${name}`);
  if (ctx.key.access === "read" && tool.write) {
    return fail(
      "Отказано: ключ с правом «чтение» не может вызывать инструменты записи. " +
        "Создайте ключ с правом «чтение и запись».",
    );
  }
  const parsed = tool.schema.safeParse(rawArgs ?? {});
  if (!parsed.success) return fail(formatZodError(parsed.error));
  try {
    return await tool.run(parsed.data, ctx);
  } catch (error) {
    return fail(`Ошибка инструмента: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export function zodToJsonSchema(schema: z.ZodTypeAny): Record<string, unknown> {
  const out = zodToJsonSchemaCore(schema);
  const description = (schema as unknown as { description?: unknown }).description;
  if (typeof description === "string" && description.length > 0) {
    return { ...out, description };
  }
  return out;
}

function zodToJsonSchemaCore(schema: z.ZodTypeAny): Record<string, unknown> {
  const def = (schema as unknown as { _def: Record<string, any> })._def;
  switch (def.typeName) {
    case "ZodObject": {
      const shape = (schema as z.ZodObject<z.ZodRawShape>).shape;
      const properties: Record<string, unknown> = {};
      const required: string[] = [];
      for (const [key, value] of Object.entries(shape)) {
        properties[key] = zodToJsonSchema(value);
        if (!(value instanceof z.ZodOptional) && !(value instanceof z.ZodDefault)) {
          required.push(key);
        }
      }
      return {
        type: "object",
        properties,
        ...(required.length > 0 ? { required } : {}),
      };
    }
    case "ZodOptional":
      return zodToJsonSchema(def.innerType as z.ZodTypeAny);
    case "ZodDefault":
      return zodToJsonSchema(def.innerType as z.ZodTypeAny);
    case "ZodEffects":
      return zodToJsonSchema(def.schema as z.ZodTypeAny);
    case "ZodNullable": {
      const inner = zodToJsonSchema(def.innerType as z.ZodTypeAny);
      const t = inner.type;
      const type =
        typeof t === "string" ? [t, "null"] : Array.isArray(t) ? [...t, "null"] : undefined;
      const values = inner.enum;
      const enumWithNull =
        Array.isArray(values) && !values.includes(null) ? { enum: [...values, null] } : {};
      return { ...inner, ...(type ? { type } : {}), ...enumWithNull, nullable: true };
    }
    case "ZodString": {
      const out: Record<string, unknown> = { type: "string" };
      for (const check of def.checks ?? []) {
        if (check.kind === "min") out.minLength = check.value;
        if (check.kind === "max") out.maxLength = check.value;
      }
      return out;
    }
    case "ZodNumber":
      return { type: "number" };
    case "ZodBoolean":
      return { type: "boolean" };
    case "ZodEnum":
      return { type: "string", enum: def.values };
    case "ZodLiteral":
      return { const: def.value, enum: [def.value] };
    case "ZodArray":
      return { type: "array", items: zodToJsonSchema(def.type as z.ZodTypeAny) };
    case "ZodUnion":
      return {
        anyOf: (def.options as z.ZodTypeAny[]).map((option) => zodToJsonSchema(option)),
      };
    case "ZodRecord":
      return { type: "object", additionalProperties: zodToJsonSchema(def.valueType as z.ZodTypeAny) };
    case "ZodUnknown":
    case "ZodAny":
      return {};
    default:
      return {};
  }
}
