import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { loadRangeSchema } from "../contract/index.js";
import { isoDate } from "../contract/schema.js";
import { requireSession, spaceDbOf } from "./auth.js";
import { listAlerts } from "./alerts.repo.js";
import {
  ALERT_KINDS,
  applyAlertSettingsChange,
  buildSpaceAlertRuntime,
  sendTestAlert,
  type AlertKind,
} from "./alerts.js";
import { transaction } from "./db.js";
import { getPersonBySub } from "./hub.js";
import {
  createInvitation,
  INVITE_LABEL_MAX_LENGTH,
  listInvitations,
  revokeInvitation,
} from "./invitations.repo.js";
import { retireResourceTelemetry } from "./telemetry.repo.js";
import {
  mergeSettings,
  projectInputSchema,
  projectPatchSchema,
  resourceInputSchema,
  resourcePatchSchema,
  settingsPatchSchema,
} from "./inputs.js";
import { markResourcePaid } from "./payments.repo.js";
import { deleteProject, getProject, listProjects } from "./projects.repo.js";
import { deleteResource, removeProjectFromResources } from "./resources.repo.js";
import {
  createMcpKey,
  listMcpKeys,
  MAX_MCP_KEYS,
  MCP_KEY_NAME_MAX_LENGTH,
  revokeMcpKey,
} from "./mcp/keys.repo.js";
import {
  getSettings,
  getWebhookUrl,
  putSettings,
  setWebhookUrl,
} from "./settings.repo.js";
import { getState } from "./state.js";
import { loadHistory } from "./load.js";
import {
  createTelegramCode,
  deleteTelegramCodesForSpace,
  deleteTelegramLinkForSpace,
  getTelegramLinkView,
} from "./telegram.js";
import {
  createProjectOutcome,
  createResourceOutcome,
  issueBuilderInstallKey,
  limitMessage,
  patchProjectOutcome,
  patchResourceOutcome,
} from "./writes.js";

const paidBodySchema = z.object({
  expectedPaidUntil: isoDate.nullable(),
});
const mcpKeyCreateSchema = z.object({
  name: z.string().trim().min(1).max(MCP_KEY_NAME_MAX_LENGTH),
  access: z.enum(["read", "write"]),
});
const inviteCreateSchema = z.preprocess(
  (value) => (value === undefined || value === null ? {} : value),
  z.object({
    label: z.string().trim().max(INVITE_LABEL_MAX_LENGTH).optional(),
  }),
);

function validationError(reply: FastifyReply, error: z.ZodError) {
  return reply.code(400).send({ error: "validation", details: error.flatten() });
}

function isOwner(request: FastifyRequest): boolean {
  return request.pultSession?.sub === request.server.pultConfig.ownerSub;
}

/**
 * Действующий вебхук: у владельца приоритет у адреса из окружения (тем же
 * порядком, что и у доставки тревог), у остальных — только свой адрес.
 * Наружу отдаём источник, но никогда сам адрес.
 */
function webhookSourceFor(request: FastifyRequest): "env" | "space" | null {
  if (isOwner(request) && request.server.pultAlerts.webhookUrl !== null) return "env";
  if (getWebhookUrl(spaceDbOf(request)) !== null) return "space";
  return null;
}

function spaceIdOf(request: FastifyRequest): string | null {
  const sub = request.pultSession?.sub;
  if (!sub) return null;
  return getPersonBySub(request.server.pultHub, sub)?.spaceId ?? null;
}

export const apiPlugin: FastifyPluginAsync = async (api) => {
  // onRequest, а не preHandler: проверка входа должна срабатывать раньше
  // разбора тела, иначе без сессии битый JSON получает 400 вместо 401.
  api.addHook("onRequest", requireSession);

  api.get("/api/state", async (request) => {
    const state = getState(spaceDbOf(request), api.pultNow(), api.pultAlerts.outages);
    const webhookSource = webhookSourceFor(request);
    return {
      ...state,
      settings: {
        ...state.settings,
        webhookConfigured: webhookSource !== null,
        webhookSource,
      },
    };
  });
  api.get("/api/load", async (request, reply) => {
    const parsed = loadRangeSchema.safeParse(
      (request.query as { range?: unknown } | undefined)?.range,
    );
    if (!parsed.success) {
      return reply.code(400).send({ error: "validation", range: ["day", "week", "month"] });
    }
    return loadHistory(spaceDbOf(request), api.pultNow(), parsed.data);
  });

  // Приглашения — только владелец; остальным 403, не раскрывая чужие данные.
  api.get("/api/invites", async (request, reply) => {
    if (!isOwner(request)) return reply.code(403).send({ error: "forbidden" });
    return listInvitations(request.server.pultHub);
  });

  api.post("/api/invites", async (request, reply) => {
    if (!isOwner(request)) return reply.code(403).send({ error: "forbidden" });
    const parsed = inviteCreateSchema.safeParse(request.body);
    if (!parsed.success) return validationError(reply, parsed.error);
    const created = createInvitation(request.server.pultHub, {
      now: request.server.pultNow(),
      label: parsed.data.label ?? null,
    });
    const base = request.server.pultConfig.publicUrl.replace(/\/+$/, "");
    return reply.code(201).send({
      id: created.invitation.id,
      label: created.invitation.label,
      code: created.code,
      url: `${base}/invite/${encodeURIComponent(created.code)}`,
      createdAt: created.invitation.createdAt,
      expiresAt: created.invitation.expiresAt,
    });
  });

  api.delete<{ Params: { id: string } }>("/api/invites/:id", async (request, reply) => {
    if (!isOwner(request)) return reply.code(403).send({ error: "forbidden" });
    const revoked = revokeInvitation(
      request.server.pultHub,
      request.params.id,
      request.server.pultNow(),
    );
    if (!revoked) return reply.code(404).send({ error: "not_found" });
    return reply.code(204).send();
  });

  // Ключи MCP личные: каждый видит и отзывает только свои. Полный ключ
  // показывается один раз при создании, в hub лежит SHA-256.
  api.get("/api/mcp-keys", async (request, reply) => {
    const sub = request.pultSession?.sub;
    if (!sub) return reply.code(401).send({ error: "unauthorized" });
    return listMcpKeys(request.server.pultHub, sub);
  });

  api.post("/api/mcp-keys", async (request, reply) => {
    const sub = request.pultSession?.sub;
    if (!sub) return reply.code(401).send({ error: "unauthorized" });
    const parsed = mcpKeyCreateSchema.safeParse(request.body);
    if (!parsed.success) return validationError(reply, parsed.error);
    const created = createMcpKey(request.server.pultHub, {
      sub,
      name: parsed.data.name,
      access: parsed.data.access,
      now: request.server.pultNow(),
    });
    if (!created.ok) {
      return reply.code(409).send({
        error: "limit_reached",
        max: MAX_MCP_KEYS,
        message: `Не больше ${MAX_MCP_KEYS} действующих ключей MCP. Отзовите лишний ключ.`,
      });
    }
    return reply.code(201).header("cache-control", "no-store").send({
      ...created.key,
      token: created.token,
    });
  });

  api.delete<{ Params: { id: string } }>("/api/mcp-keys/:id", async (request, reply) => {
    const sub = request.pultSession?.sub;
    if (!sub) return reply.code(401).send({ error: "unauthorized" });
    const revoked = revokeMcpKey(
      request.server.pultHub,
      sub,
      request.params.id,
      request.server.pultNow(),
    );
    if (!revoked) return reply.code(404).send({ error: "not_found" });
    return reply.code(204).send();
  });


  api.post("/api/resources", async (request, reply) => {
    const parsed = resourceInputSchema.safeParse(request.body);
    if (!parsed.success) return validationError(reply, parsed.error);
    const db = spaceDbOf(request);
    const now = api.pultNow();
    const outcome = createResourceOutcome(db, parsed.data, now, { isOwner: isOwner(request) });
    if (outcome.kind === "conflict") {
      return reply.code(409).send({ error: "already_exists", id: outcome.id });
    }
    if (outcome.kind === "limit") {
      return reply.code(409).send({
        error: "limit_reached",
        limit: outcome.limit,
        max: outcome.max,
        message: limitMessage(outcome.limit, outcome.max),
      });
    }
    if (outcome.kind !== "created") {
      return reply.code(400).send({ error: "validation" });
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
    const db = spaceDbOf(request);
    const now = api.pultNow();
    const outcome = patchResourceOutcome(db, id, parsed.data, now, {
      isOwner: isOwner(request),
    });
    if (outcome.kind === "not_found") return reply.code(404).send({ error: "not_found" });
    if (outcome.kind === "invalid") return validationError(reply, outcome.error);
    if (outcome.kind === "limit") {
      return reply.code(409).send({
        error: "limit_reached",
        limit: outcome.limit,
        max: outcome.max,
        message: limitMessage(outcome.limit, outcome.max),
      });
    }
    if (outcome.kind !== "updated") {
      return reply.code(409).send({ error: "conflict" });
    }
    return outcome.resource;
  });

  api.delete<{ Params: { id: string } }>("/api/resources/:id", async (request, reply) => {
    const db = spaceDbOf(request);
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
      spaceDbOf(request),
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
      const db = spaceDbOf(request);
      const session = request.pultSession;
      const person = session
        ? getPersonBySub(request.server.pultHub, session.sub)
        : null;
      const issued = issueBuilderInstallKey({
        db,
        hub: request.server.pultHub,
        spaceId: person?.spaceId ?? null,
        resourceId: request.params.id,
        now: api.pultNow(),
        publicUrl: api.pultConfig.publicUrl,
      });
      if (!issued) return reply.code(404).send({ error: "not_found" });
      return reply.code(201).header("cache-control", "no-store").send(issued);
    },
  );

  api.put("/api/settings", async (request, reply) => {
    const parsed = settingsPatchSchema.safeParse(request.body);
    if (!parsed.success) return validationError(reply, parsed.error);
    const db = spaceDbOf(request);
    const hasWebhook = Object.prototype.hasOwnProperty.call(parsed.data, "webhookUrl");
    const webhookUrl = hasWebhook ? (parsed.data.webhookUrl ?? null) : undefined;
    let merged;
    let previous = getSettings(db);
    try {
      merged = transaction(db, () => {
        previous = getSettings(db);
        const next = mergeSettings(previous, parsed.data);
        putSettings(db, next);
        if (webhookUrl !== undefined) setWebhookUrl(db, webhookUrl);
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
      applyAlertSettingsChange(db, api.pultNow(), changedKinds, api.pultAlerts.outages);
    }
    const webhookSource = webhookSourceFor(request);
    return {
      ...merged,
      webhookConfigured: webhookSource !== null,
      webhookSource,
    };
  });

  // Telegram-привязка личная: каждый видит и отключает только своё
  // пространство. Код одноразовый, в hub лежит только SHA-256.
  api.get("/api/telegram", async (request, reply) => {
    const spaceId = spaceIdOf(request);
    if (!spaceId) return reply.code(401).send({ error: "unauthorized" });
    return {
      available: api.pultTelegram.available(),
      link: getTelegramLinkView(api.pultHub, spaceId),
    };
  });

  api.post("/api/telegram/link", async (request, reply) => {
    const spaceId = spaceIdOf(request);
    if (!spaceId) return reply.code(401).send({ error: "unauthorized" });
    if (!api.pultTelegram.available()) {
      return reply.code(503).send({ error: "telegram_unavailable" });
    }
    const botUsername = api.pultTelegram.botUsername();
    if (!botUsername) {
      return reply.code(503).send({ error: "telegram_unavailable" });
    }
    const created = createTelegramCode(api.pultHub, {
      spaceId,
      now: api.pultNow(),
    });
    return reply.code(201).header("cache-control", "no-store").send({
      url: `https://t.me/${botUsername}?start=${created.code}`,
      expiresAt: created.expiresAt,
    });
  });

  api.delete("/api/telegram", async (request, reply) => {
    const spaceId = spaceIdOf(request);
    if (!spaceId) return reply.code(401).send({ error: "unauthorized" });
    transaction(api.pultHub, () => {
      deleteTelegramLinkForSpace(api.pultHub, spaceId);
      deleteTelegramCodesForSpace(api.pultHub, spaceId);
    });
    return reply.code(204).send();
  });

  api.get("/api/alerts", async (request) => ({ alerts: listAlerts(spaceDbOf(request), 200) }));

  // Канал тревог один: вебхук из окружения (только у владельца) → Telegram →
  // вебхук пространства из настроек.
  api.post("/api/alerts/test", async (request, reply) => {
    const db = spaceDbOf(request);
    const spaceWebhook = getWebhookUrl(db);
    const spaceId = spaceIdOf(request);
    const telegram = spaceId ? api.pultTelegram.channelFor(spaceId) : null;
    const owner = isOwner(request);
    if (!owner && spaceWebhook === null && telegram === null) {
      return reply.code(403).send({ error: "forbidden" });
    }
    const ownerRuntime = api.pultAlerts;
    const runtime = buildSpaceAlertRuntime({
      config: api.pultAlertConfig,
      isOwner: owner,
      spaceWebhookUrl: spaceWebhook,
      telegram,
      overrides: {
        ...(owner && ownerRuntime.webhookUrl !== null
          ? { webhookUrl: ownerRuntime.webhookUrl }
          : {}),
        publicUrl: ownerRuntime.publicUrl,
        mailTo: ownerRuntime.mailTo,
        mailer: ownerRuntime.mailer,
        fetch: ownerRuntime.fetchImpl,
        telegramFetch: ownerRuntime.telegramFetchImpl,
        webhookTimeoutMs: ownerRuntime.webhookTimeoutMs,
        outages: ownerRuntime.outages,
      },
    });
    const result = await sendTestAlert(runtime, api.pultNow());
    if (result.ok) return { delivered: true, ok: true };
    return { delivered: false, ok: false, error: result.error };
  });

  api.get("/api/projects", async (request) => listProjects(spaceDbOf(request)));

  api.post("/api/projects", async (request, reply) => {
    const parsed = projectInputSchema.safeParse(request.body);
    if (!parsed.success) return validationError(reply, parsed.error);
    const db = spaceDbOf(request);
    const outcome = createProjectOutcome(db, parsed.data);
    if (outcome.kind === "conflict") {
      return reply.code(409).send({ error: "already_exists", id: outcome.id });
    }
    if (outcome.kind !== "created") {
      return reply.code(400).send({ error: "validation" });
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
    const db = spaceDbOf(request);
    const outcome = patchProjectOutcome(db, id, parsed.data);
    if (outcome.kind === "not_found") return reply.code(404).send({ error: "not_found" });
    if (outcome.kind === "invalid") return validationError(reply, outcome.error);
    if (outcome.kind !== "updated") {
      return reply.code(409).send({ error: "conflict" });
    }
    return outcome.project;
  });

  api.delete<{ Params: { id: string } }>("/api/projects/:id", async (request, reply) => {
    const db = spaceDbOf(request);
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
