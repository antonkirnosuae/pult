import type { FastifyPluginAsync, FastifyReply } from "fastify";
import { z } from "zod";
import { fitsPaymentDay } from "../contract/dates.js";
import { loadRangeSchema } from "../contract/index.js";
import { withBalanceDue } from "../contract/index.js";
import { isoDate, projectSchema, resourceSchema } from "../contract/schema.js";
import { requireSession } from "./auth.js";
import { listAlerts } from "./alerts.repo.js";
import {
  ALERT_KINDS,
  applyAlertSettingsChange,
  sendTestAlert,
  type AlertKind,
} from "./alerts.js";
import { transaction } from "./db.js";
import { slugify } from "./ids.js";
import { issueBuilderKey } from "./ingest.js";
import { retireResourceTelemetry } from "./telemetry.repo.js";
import {
  mergeSettings,
  parseProjectInput,
  parseResourceInput,
  projectInputSchema,
  resourceInputSchema,
  settingsPatchSchema,
} from "./inputs.js";
import { markResourcePaid } from "./payments.repo.js";
import {
  deleteProject,
  getProject,
  listProjects,
  nextProjectOrder,
  uniqueProjectId,
  upsertProject,
} from "./projects.repo.js";
import {
  deleteResource,
  getResource,
  removeProjectFromResources,
  uniqueResourceId,
  upsertResource,
} from "./resources.repo.js";
import { getSettings, putSettings } from "./settings.repo.js";
import { getState } from "./state.js";
import { loadHistory } from "./load.js";

const resourcePatchSchema = resourceSchema.partial();
const projectPatchSchema = z.object({
  id: z.string().min(1).optional(),
  name: z.string().min(1).optional(),
  order: z.number().int().nonnegative().optional(),
});
const paidBodySchema = z.object({
  expectedPaidUntil: isoDate.nullable(),
});

function validationError(reply: FastifyReply, error: z.ZodError) {
  return reply.code(400).send({ error: "validation", details: error.flatten() });
}

export const apiPlugin: FastifyPluginAsync = async (api) => {
  // onRequest, а не preHandler: проверка входа должна срабатывать раньше
  // разбора тела, иначе без сессии битый JSON получает 400 вместо 401.
  api.addHook("onRequest", requireSession);

  api.get("/api/state", async () => getState(api.pultDb, api.pultNow()));
  api.get("/api/load", async (request, reply) => {
    const parsed = loadRangeSchema.safeParse(
      (request.query as { range?: unknown } | undefined)?.range,
    );
    if (!parsed.success) {
      return reply.code(400).send({ error: "validation", range: ["day", "week", "month"] });
    }
    return loadHistory(api.pultDb, api.pultNow(), parsed.data);
  });


  api.post("/api/resources", async (request, reply) => {
    const parsed = resourceInputSchema.safeParse(request.body);
    if (!parsed.success) return validationError(reply, parsed.error);
    const db = api.pultDb;
    const now = api.pultNow();
    const input = parsed.data;
    const outcome = transaction(db, () => {
      let id: string;
      if (input.id !== undefined) {
        if (getResource(db, input.id)) {
          return { kind: "conflict" as const, id: input.id };
        }
        id = input.id;
      } else {
        id = uniqueResourceId(db, slugify(input.name, "resource"));
      }
      const created = parseResourceInput(input, id, now);
      upsertResource(db, created, now);
      return { kind: "created" as const, resource: created };
    });
    if (outcome.kind === "conflict") {
      return reply.code(409).send({ error: "already_exists", id: outcome.id });
    }
    return reply.code(201).send(outcome.resource);
  });

  api.patch<{ Params: { id: string } }>("/api/resources/:id", async (request, reply) => {
    const parsed = resourcePatchSchema.safeParse(request.body);
    if (!parsed.success) return validationError(reply, parsed.error);
    const id = request.params.id;
    if (parsed.data.id !== undefined && parsed.data.id !== id) {
      return reply.code(400).send({ error: "id_mismatch" });
    }
    const db = api.pultDb;
    const now = api.pultNow();
    const outcome = transaction(db, () => {
      const existing = getResource(db, id);
      if (!existing) return { kind: "not_found" as const };
      const { id: _ignored, ...changes } = parsed.data;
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
      const resource = withBalanceDue(merged.data, now);
      upsertResource(db, resource, now);
      return { kind: "ok" as const, resource };
    });
    if (outcome.kind === "not_found") return reply.code(404).send({ error: "not_found" });
    if (outcome.kind === "invalid") return validationError(reply, outcome.error);
    return outcome.resource;
  });

  api.delete<{ Params: { id: string } }>("/api/resources/:id", async (request, reply) => {
    const db = api.pultDb;
    const deleted = transaction(db, () => {
      retireResourceTelemetry(db, request.params.id, api.pultNow().toISOString());
      return deleteResource(db, request.params.id);
    });
    if (!deleted) return reply.code(404).send({ error: "not_found" });
    return reply.code(204).send();
  });

  api.post<{ Params: { id: string } }>("/api/resources/:id/paid", async (request, reply) => {
    const parsed = paidBodySchema.safeParse(request.body);
    if (!parsed.success) return validationError(reply, parsed.error);
    const result = markResourcePaid(
      api.pultDb,
      request.params.id,
      parsed.data.expectedPaidUntil,
      api.pultNow(),
    );
    if (result.ok) {
      return reply.code(200).send({ resource: result.resource, payment: result.payment });
    }
    if (result.reason === "not_found") return reply.code(404).send({ error: "not_found" });
    if (result.reason === "conflict") {
      return reply.code(409).send({
        error: "paid_until_changed",
        currentPaidUntil: result.currentPaidUntil,
      });
    }
    return reply.code(400).send({
      error: "cannot_advance",
      currentPaidUntil: result.currentPaidUntil,
    });
  });

  api.post<{ Params: { id: string } }>(
    "/api/resources/:id/builder-key",
    async (request, reply) => {
      const issued = issueBuilderKey(api.pultDb, request.params.id, api.pultNow());
      if (!issued) return reply.code(404).send({ error: "not_found" });
      const base = api.pultConfig.publicUrl;
      const installCommand = `curl -fsSL ${base}/probe/pult-probe.sh | sh -s -- ${base} ${issued.token}`;
      return reply.code(201).header("cache-control", "no-store").send({
        id: issued.key.id,
        resourceId: issued.key.resourceId,
        token: issued.token,
        createdAt: issued.key.createdAt,
        installCommand,
      });
    },
  );

  api.put("/api/settings", async (request, reply) => {
    const parsed = settingsPatchSchema.safeParse(request.body);
    if (!parsed.success) return validationError(reply, parsed.error);
    const db = api.pultDb;
    let merged;
    let previous = getSettings(db);
    try {
      merged = transaction(db, () => {
        previous = getSettings(db);
        const next = mergeSettings(previous, parsed.data);
        putSettings(db, next);
        return next;
      });
    } catch (error) {
      if (error instanceof z.ZodError) return validationError(reply, error);
      throw error;
    }
    const changedKinds: AlertKind[] = ALERT_KINDS.filter(
      (kind) => previous.alerts[kind] !== merged.alerts[kind],
    );
    if (changedKinds.length > 0) {
      applyAlertSettingsChange(db, api.pultNow(), changedKinds, api.pultAlerts.observedSince);
    }
    return merged;
  });

  api.get("/api/alerts", async () => ({ alerts: listAlerts(api.pultDb, 200) }));

  api.post("/api/alerts/test", async () => {
    const result = await sendTestAlert(api.pultAlerts, api.pultNow());
    if (result.ok) return { delivered: true, ok: true };
    return { delivered: false, ok: false, error: result.error };
  });

  api.get("/api/projects", async () => listProjects(api.pultDb));

  api.post("/api/projects", async (request, reply) => {
    const parsed = projectInputSchema.safeParse(request.body);
    if (!parsed.success) return validationError(reply, parsed.error);
    const db = api.pultDb;
    const input = parsed.data;
    const outcome = transaction(db, () => {
      let id: string;
      if (input.id !== undefined) {
        if (getProject(db, input.id)) {
          return { kind: "conflict" as const, id: input.id };
        }
        id = input.id;
      } else {
        id = uniqueProjectId(db, slugify(input.name, "project"));
      }
      const project = parseProjectInput(input, id, nextProjectOrder(db));
      upsertProject(db, project);
      return { kind: "created" as const, project };
    });
    if (outcome.kind === "conflict") {
      return reply.code(409).send({ error: "already_exists", id: outcome.id });
    }
    return reply.code(201).send(outcome.project);
  });

  api.patch<{ Params: { id: string } }>("/api/projects/:id", async (request, reply) => {
    const parsed = projectPatchSchema.safeParse(request.body);
    if (!parsed.success) return validationError(reply, parsed.error);
    const id = request.params.id;
    if (parsed.data.id !== undefined && parsed.data.id !== id) {
      return reply.code(400).send({ error: "id_mismatch" });
    }
    const db = api.pultDb;
    const outcome = transaction(db, () => {
      const existing = getProject(db, id);
      if (!existing) return { kind: "not_found" as const };
      const { id: _ignored, ...changes } = parsed.data;
      const merged = projectSchema.safeParse({ ...existing, ...changes });
      if (!merged.success) return { kind: "invalid" as const, error: merged.error };
      upsertProject(db, merged.data);
      return { kind: "ok" as const, project: merged.data };
    });
    if (outcome.kind === "not_found") return reply.code(404).send({ error: "not_found" });
    if (outcome.kind === "invalid") return validationError(reply, outcome.error);
    return outcome.project;
  });

  api.delete<{ Params: { id: string } }>("/api/projects/:id", async (request, reply) => {
    const db = api.pultDb;
    const removed = transaction(db, () => {
      if (!getProject(db, request.params.id)) return false;
      removeProjectFromResources(db, request.params.id, api.pultNow());
      deleteProject(db, request.params.id);
      return true;
    });
    if (!removed) return reply.code(404).send({ error: "not_found" });
    return reply.code(204).send();
  });
};
