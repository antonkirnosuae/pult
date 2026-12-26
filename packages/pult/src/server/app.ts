import Fastify, { type FastifyInstance } from "fastify";
import fastifyStatic from "@fastify/static";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { DatabaseSync } from "node:sqlite";
import { apiPlugin } from "./api.js";
import { buildAlertRuntime, type AlertRuntime, type AlertRuntimeOverrides } from "./alerts.js";
import { readAlertConfig } from "./alerts.config.js";
import { authPlugin } from "./auth.routes.js";
import { defaultSessionLookup, requireSameOrigin, type SessionLookup } from "./auth.js";
import { assertAuthConfig, defaultConfig, type PultConfig } from "./config.js";
import { isPultDb, wrapDb, type PultDb } from "./db.js";
import { createLimitsPoller, type LimitsPollerExtraOptions } from "./limits/index.js";
import { applyAutoPayments } from "./payments.repo.js";
import {
  authenticateBuilderKey,
  extractBuilderToken,
  INGEST_BODY_LIMIT,
  ingestBodySchema,
  ingestMeasurement,
  sweepSilence,
} from "./ingest.js";
import { compactMeasurements } from "./telemetry.repo.js";
import { resolvePultLogger, type PultLoggerOption } from "./logger.js";

export { assertAuthConfig, defaultConfig, missingAuthConfig, type PultConfig } from "./config.js";
export { isPultDb, openDb, wrapDb, type PultDb } from "./db.js";
export { defaultSessionLookup, requireSameOrigin, requireSession, type SessionLookup } from "./auth.js";
export { getState, paymentOccurrences, twoMonthWindow, type PultStateResponse, type StatePayment } from "./state.js";
export { loadHistory } from "./load.js";
export { runImport, importFile, readImportFile, type ImportSummary } from "./import.js";
export { apiPlugin } from "./api.js";
export {
  authenticateBuilderKey,
  hashBuilderToken,
  ingestBodySchema,
  ingestMeasurement,
  issueBuilderKey,
  sweepSilence,
  INGEST_BODY_LIMIT,
  INGEST_MIN_INTERVAL_MS,
  SILENCE_TIMEOUT_MS,
} from "./ingest.js";
export { compactMeasurements, compactMeasurementsInBackground } from "./telemetry.repo.js";
export { createPultLoggerOptions, resolvePultLogger, stripQueryString } from "./logger.js";
export { startAlertScheduler, runAlertTick, applyAlertSettingsChange, sendTestAlert, retryDelayMs, buildAlertRuntime, sanitizeAlertError } from "./alerts.js";
export type { AlertRuntime, AlertPayload, AlertTickResult, AlertMailer, AlertDeliveryResult } from "./alerts.js";
export { readAlertConfig, type AlertConfig, type SmtpConfig } from "./alerts.config.js";
export {
  ChecksRunner,
  startChecks,
  type ChecksRunnerOptions,
  type ChecksScheduler,
  type ChecksSchedulerOptions,
} from "./checks/index.js";

export type Now = () => Date;

export type BuildAppOptions = {
  db: PultDb | DatabaseSync;
  config?: Partial<PultConfig>;
  now?: Now | Date;
  logger?: PultLoggerOption;
  /** Подмена проверки сессии для тестов (и точка подключения входа). */
  getSession?: SessionLookup;
  /** Подмена доставки тревог (вебхук, SMTP, адрес ссылки) для тестов и запуска. */
  alerts?: AlertRuntimeOverrides;
  /** Подмена окружения/сети/таймера опроса лимитов и балансов. */
  limits?: LimitsPollerExtraOptions;
};

function normalizeDb(db: PultDb | DatabaseSync): PultDb {
  return isPultDb(db) ? db : wrapDb(db);
}

function normalizeNow(now: Now | Date | undefined): Now {
  if (now === undefined) return () => new Date();
  return typeof now === "function" ? now : () => now;
}

export async function buildApp(options: BuildAppOptions): Promise<FastifyInstance> {
  const config: PultConfig = {
    ...defaultConfig(process.env, { requireAuth: false }),
    ...options.config,
  };
  // Даже если конфиг пришёл не через окружение (встраивание/тесты),
  // сервер без обязательных настроек входа не поднимаем.
  assertAuthConfig(config);
  const db = normalizeDb(options.db);
  const now = normalizeNow(options.now);
  const getSession: SessionLookup = options.getSession ?? defaultSessionLookup;
  const alertConfig = readAlertConfig(process.env, { host: config.host, port: config.port });
  const alertRuntime: AlertRuntime = buildAlertRuntime(alertConfig, {
    observedSince: now(),
    ...options.alerts,
  });
  const limitsPoller = createLimitsPoller({ db, now, ...(options.limits ?? {}) });
  const logger = resolvePultLogger(options.logger, [
    alertRuntime.webhookUrl,
    alertConfig.smtp?.pass,
    config.oidcClientSecret,
  ]);
  // Пульт в проде сидит за Caddy в приватной docker-сети и наружу не торчит.
  // Доверяем X-Forwarded-For только соединению из private-сети (Caddy
  // перезаписывает заголовок адресом клиента), а loopback/публичный адрес
  // заголовком управлять не может — иначе rate-limit /auth/login обходился бы
  // подменой X-Forwarded-For в обход Caddy.
  const app = Fastify({ logger, trustProxy: ["uniquelocal"] });

  app.decorate("pultDb", db);
  app.decorate("pultConfig", config);
  app.decorate("pultNow", now);
  app.decorate("pultGetSession", getSession);
  app.decorate("pultAlerts", alertRuntime);
  app.decorateRequest("pultSession", null);

  // Раньше входа и разбора тела: чужой Origin на меняющем запросе — 403.
  app.addHook("onRequest", requireSameOrigin);

  app.get("/healthz", async (_request, reply) => {
    const ok = db.ping();
    if (!ok) return reply.code(503).send({ ok: false, version: config.version });
    return { ok: true, version: config.version };
  });

  if (db.ping()) {
    applyAutoPayments(db, now());
    sweepSilence(db, now());
    compactMeasurements(db, now());
  }

  const probeDir = resolve(dirname(fileURLToPath(import.meta.url)), "../../probe");
  const probeRoutes: Array<{ route: string; file: string; type: string }> = [
    {
      route: "/probe/pult-probe.sh",
      file: "pult-probe.sh",
      type: "text/x-shellscript; charset=utf-8",
    },
    {
      route: "/probe/pult-probe.service",
      file: "pult-probe.service",
      type: "text/plain; charset=utf-8",
    },
    {
      route: "/probe/pult-probe.timer",
      file: "pult-probe.timer",
      type: "text/plain; charset=utf-8",
    },
  ];
  for (const { route, file, type } of probeRoutes) {
    app.get(route, async (_request, reply) => {
      const filePath = resolve(probeDir, file);
      if (!existsSync(filePath)) {
        return reply.code(404).send({ error: "probe_not_found" });
      }
      return reply.type(type).send(readFileSync(filePath, "utf8"));
    });
  }

  // Приём замеров — вне входа по сессии: ключ сборщика привязан к ресурсу.
  app.post(
    "/ingest",
    { bodyLimit: INGEST_BODY_LIMIT },
    async (request, reply) => {
      const at = now();
      const token = extractBuilderToken(request.headers);
      const key = authenticateBuilderKey(db, token);
      if (!key) return reply.code(401).send({ error: "unauthorized" });
      const parsed = ingestBodySchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: "validation", details: parsed.error.flatten() });
      }
      const result = ingestMeasurement(db, key, parsed.data, at);
      if (!result.ok) return reply.code(result.code).send({ error: result.error });
      return reply.code(200).send({ ok: true, measurement: result.measurement });
    },
  );

  await app.register(authPlugin);
  await app.register(apiPlugin);

  if (existsSync(config.webDir)) {
    await app.register(fastifyStatic, {
      root: config.webDir,
      prefix: "/",
    });
    // TAS-1352: вид и вход живут в адресе — при перезагрузке/прямом переходе
    // отдаём index.html, а не 404. /api, /auth, /healthz и файлы не перехватываем.
    const spaRoutes = new Set(["/", "/links", "/calendar", "/load", "/resources", "/login"]);
    const calendarMonth = /^\/calendar\/\d{4}-(0[1-9]|1[0-2])$/;
    app.setNotFoundHandler((request, reply) => {
      const pathname = request.url.split("?")[0] ?? "/";
      if (
        (request.method === "GET" || request.method === "HEAD") &&
        (spaRoutes.has(pathname) || calendarMonth.test(pathname))
      ) {
        return reply.type("text/html; charset=utf-8").sendFile("index.html");
      }
      return reply.code(404).send({ error: "not_found" });
    });
  } else {
    app.get("/", async (_request, reply) =>
      reply
        .code(503)
        .type("text/plain; charset=utf-8")
        .send(`Веб ещё не собран: нет каталога ${config.webDir}`),
    );
  }

  app.addHook("onReady", async () => {
    limitsPoller.start();
  });

  app.addHook("onClose", async () => {
    await limitsPoller.stop();
    db.close();
  });

  return app;
}
