import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resourceSchema, settingsSchema, type Resource } from "../contract/index.js";
import type { AlertPayload } from "./alerts.js";
import { buildApp, openDb, type PultDb } from "./app.js";
import type { Session } from "./sessions.repo.js";
import { putSettings } from "./settings.repo.js";
import { upsertResource } from "./resources.repo.js";
import { upsertCheck, upsertIncident } from "./telemetry.repo.js";

const ORIGIN = "http://127.0.0.1:3030";
const WEBHOOK = "https://hooks.taskless.invalid/api/hooks/test";
const PUBLIC_URL = "https://pult.example";
const NOW = new Date("2026-11-18T10:00:00.000Z");
const SESSION: Session = {
  id: "test-session",
  sub: "owner",
  createdAt: "2026-11-01T00:00:00.000Z",
  expiresAt: "2026-12-01T00:00:00.000Z",
};
const CONFIG = {
  version: "0.1.0",
  webDir: join(tmpdir(), "pult-api-i18n-no-web"),
  ownerSub: "owner",
  oidcIssuer: "https://taskless.ru/api",
  oidcClientId: "tl_client",
  oidcClientSecret: "tlsec_secret",
  publicUrl: ORIGIN,
};

const apps: Array<{ close(): Promise<unknown> }> = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.close().catch(() => {});
});

function hasCyrillic(text: string): boolean {
  return /[а-яё]/i.test(text);
}

async function makeApp(options: {
  db?: PultDb;
  alerts?: {
    webhookUrl?: string | null;
    fetch?: typeof fetch;
  };
} = {}) {
  const db = options.db ?? openDb(":memory:");
  const app = await buildApp({
    db,
    config: CONFIG,
    now: () => NOW,
    getSession: () => SESSION,
    alerts: {
      webhookUrl: options.alerts?.webhookUrl ?? null,
      publicUrl: PUBLIC_URL,
      ...(options.alerts?.fetch ? { fetch: options.alerts.fetch } : {}),
      mailer: null,
    },
  });
  await app.ready();
  apps.push(app);
  return { app, db };
}

function serverResource(overrides: Partial<Resource> = {}): Resource {
  return resourceSchema.parse({
    id: "srv-alpha",
    kind: "server",
    name: "srv-alpha",
    price: null,
    currency: null,
    period: null,
    paidUntil: null,
    payment: "manual",
    ownership: "own",
    required: true,
    projectIds: [],
    ...overrides,
  });
}

describe("server/api: причины ошибок на языке запроса", () => {
  it("поля ресурса: ru и en, коды ошибок не меняются", async () => {
    const { app } = await makeApp();
    const payload = {
      kind: "server",
      name: "srv-alpha",
      paidUntil: "2026-02-31",
      siteUrl: "not a url",
    };

    const ru = await app.inject({
      method: "POST",
      url: "/api/resources",
      headers: { origin: ORIGIN, "accept-language": "ru-RU,ru;q=0.9" },
      payload,
    });
    expect(ru.statusCode).toBe(400);
    expect(ru.json()).toMatchObject({
      error: "validation",
      details: {
        fieldErrors: {
          paidUntil: ["такой даты нет в календаре"],
          siteUrl: ["Проверьте адрес сайта"],
        },
      },
    });

    const en = await app.inject({
      method: "POST",
      url: "/api/resources",
      headers: { origin: ORIGIN, "accept-language": "en-US,en;q=0.9" },
      payload,
    });
    expect(en.statusCode).toBe(400);
    const body = en.json() as {
      error: string;
      details: { fieldErrors: Record<string, string[]> };
    };
    expect(body.error).toBe("validation");
    expect(body.details.fieldErrors.paidUntil).toEqual(["no such date in the calendar"]);
    expect(body.details.fieldErrors.siteUrl).toEqual(["Check the site address"]);
    expect(hasCyrillic(JSON.stringify(body.details))).toBe(false);
  });

  it("кривой адрес вебхука в настройках: ru и en, код validation прежний", async () => {
    const { app } = await makeApp();
    const ru = await app.inject({
      method: "PUT",
      url: "/api/settings",
      headers: { origin: ORIGIN, "accept-language": "ru" },
      payload: { webhookUrl: "ftp://example.com/hook" },
    });
    expect(ru.statusCode).toBe(400);
    expect(ru.json()).toMatchObject({
      error: "validation",
      details: { fieldErrors: { webhookUrl: ["Адрес вебхука должен быть http(s) URL"] } },
    });

    const en = await app.inject({
      method: "PUT",
      url: "/api/settings",
      headers: { origin: ORIGIN, "accept-language": "en" },
      payload: { webhookUrl: "ftp://example.com/hook" },
    });
    expect(en.statusCode).toBe(400);
    const body = en.json() as { error: string; details: { fieldErrors: Record<string, string[]> } };
    expect(body.error).toBe("validation");
    expect(body.details.fieldErrors.webhookUrl).toEqual([
      "Webhook address must be an http(s) URL",
    ]);
    expect(hasCyrillic(JSON.stringify(body.details))).toBe(false);
  });

  it("проверка канала: причина на языке запроса, само сообщение — на языке пространства", async () => {
    const payloads: AlertPayload[] = [];
    const fetchFn = (async (_input: string | URL | Request, init?: RequestInit) => {
      payloads.push(JSON.parse(String(init?.body)) as AlertPayload);
      return { status: 500 } as Response;
    }) as typeof fetch;
    const db = openDb(":memory:");
    putSettings(db, settingsSchema.parse({ locale: "en" }));
    const { app } = await makeApp({
      db,
      alerts: { webhookUrl: WEBHOOK, fetch: fetchFn },
    });

    const ruRequest = await app.inject({
      method: "POST",
      url: "/api/alerts/test",
      headers: { origin: ORIGIN, "accept-language": "ru" },
    });
    expect(ruRequest.statusCode).toBe(200);
    expect(ruRequest.json()).toEqual({
      delivered: false,
      ok: false,
      error: "вебхук ответил 500",
    });
    expect(payloads[0]).toMatchObject({
      title: "Pult test",
      link: { url: PUBLIC_URL, label: "Open Pult" },
    });
    expect(hasCyrillic(payloads[0]!.text)).toBe(false);

    putSettings(db, settingsSchema.parse({ locale: "ru" }));
    const enRequest = await app.inject({
      method: "POST",
      url: "/api/alerts/test",
      headers: { origin: ORIGIN, "accept-language": "en" },
    });
    expect(enRequest.statusCode).toBe(200);
    expect(enRequest.json()).toEqual({
      delivered: false,
      ok: false,
      error: "webhook responded 500",
    });
    expect(payloads[1]).toMatchObject({ title: "Проверка Пульта" });
  });

  it("GET /api/state переводит сохранённые причины проверок и заголовки происшествий", async () => {
    const db = openDb(":memory:");
    upsertResource(db, serverResource({ id: "shop", name: "shop" }));
    upsertCheck(db, {
      id: "site:shop",
      kind: "site",
      target: "https://shop.example",
      resourceId: "shop",
      lastSuccessAt: null,
      lastErrorAt: NOW.toISOString(),
      lastError: "Этот адрес внутренний, Пульт его не проверяет",
      manual: false,
    });
    upsertIncident(db, {
      id: "site-outage",
      kind: "site",
      title: "shop не отвечает",
      resourceId: "shop",
      startedAt: NOW.toISOString(),
      endedAt: null,
    });
    const { app } = await makeApp({ db });

    const en = await app.inject({
      method: "GET",
      url: "/api/state",
      headers: { "accept-language": "en-US,en;q=0.9" },
    });
    expect(en.statusCode).toBe(200);
    const enState = en.json() as {
      checks: Array<{ lastError: string | null }>;
      incidents: Array<{ title: string }>;
    };
    expect(enState.checks[0]?.lastError).toBe(
      "This address is internal; Pult does not check it",
    );
    expect(enState.incidents[0]?.title).toBe("shop is not responding");
    expect(hasCyrillic(enState.checks[0]!.lastError ?? "")).toBe(false);
    expect(hasCyrillic(enState.incidents[0]!.title)).toBe(false);

    const ru = await app.inject({
      method: "GET",
      url: "/api/state",
      headers: { "accept-language": "ru-RU,ru;q=0.9" },
    });
    const ruState = ru.json() as {
      checks: Array<{ lastError: string | null }>;
      incidents: Array<{ title: string }>;
    };
    expect(ruState.checks[0]?.lastError).toBe(
      "Этот адрес внутренний, Пульт его не проверяет",
    );
    expect(ruState.incidents[0]?.title).toBe("shop не отвечает");
  });

  it("GET /api/alerts переводит причину недоставки под язык запроса", async () => {
    const db = openDb(":memory:");
    upsertResource(db, serverResource());
    db.raw
      .prepare(
        `INSERT INTO sent_alerts
           (event_key, kind, resource_id, channel, status, created_at, attempts, last_error, level, payload)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        "start:server:srv-alpha:2026-11-18T09:05:00.000Z",
        "server",
        "srv-alpha",
        "taskless",
        "failed",
        "2026-11-18T09:05:00.000Z",
        1,
        "вебхук ответил 500",
        "error",
        JSON.stringify({
          title: "Сервер не отвечает",
          text: "srv-alpha не отвечает",
          level: "error",
          link: { url: PUBLIC_URL, label: "Открыть Пульт" },
          dedupKey: "start:server:srv-alpha:2026-11-18T09:05:00.000Z",
        }),
      );
    const { app } = await makeApp({ db });

    const en = await app.inject({
      method: "GET",
      url: "/api/alerts",
      headers: { "accept-language": "en" },
    });
    expect(en.statusCode).toBe(200);
    const enBody = en.json() as { alerts: Array<{ lastError: string | null }> };
    expect(enBody.alerts[0]?.lastError).toBe("webhook responded 500");

    const ru = await app.inject({
      method: "GET",
      url: "/api/alerts",
      headers: { "accept-language": "ru" },
    });
    const ruBody = ru.json() as { alerts: Array<{ lastError: string | null }> };
    expect(ruBody.alerts[0]?.lastError).toBe("вебхук ответил 500");
  });

  it("Accept-Language с весами q: en приоритетнее ru, причины ошибок API на английском", async () => {
    const { app } = await makeApp();
    for (const header of ["en-US,en;q=0.9,ru;q=0.8", "ru;q=0.5,en;q=0.9"]) {
      const response = await app.inject({
        method: "POST",
        url: "/api/resources",
        headers: { origin: ORIGIN, "accept-language": header },
        payload: {
          kind: "server",
          name: "srv-alpha",
          paidUntil: "2026-02-31",
          siteUrl: "not a url",
        },
      });
      expect(response.statusCode, header).toBe(400);
      const body = response.json() as {
        error: string;
        details: { fieldErrors: Record<string, string[]> };
      };
      expect(body.error, header).toBe("validation");
      expect(body.details.fieldErrors.paidUntil, header).toEqual(["no such date in the calendar"]);
      expect(body.details.fieldErrors.siteUrl, header).toEqual(["Check the site address"]);
      expect(hasCyrillic(JSON.stringify(body.details)), header).toBe(false);
    }
  });

  it("GET /api/state переводит реальные ошибки проверок сборщика, включая rdap: и systemctl", async () => {
    const db = openDb(":memory:");
    upsertResource(db, serverResource({ id: "srv-alpha", name: "srv-alpha" }));
    const checks: Array<[string, string, string, string]> = [
      ["backup:db", "backup", "db", "файл не найден"],
      ["connection:srv-alpha:db:5432", "connection", "db:5432", "соединение не открылось"],
      ["unit:srv-alpha:worker", "unit", "worker", "systemctl недоступен"],
      ["domain:smurov", "domain", "smurov.com", "rdap: RDAP ответил HTTP 403"],
    ];
    for (const [id, kind, target, lastError] of checks) {
      upsertCheck(db, {
        id,
        kind: kind as "backup" | "connection" | "unit" | "domain",
        target,
        resourceId: "srv-alpha",
        lastSuccessAt: null,
        lastErrorAt: NOW.toISOString(),
        lastError,
        manual: false,
      });
    }
    const { app } = await makeApp({ db });

    const en = await app.inject({
      method: "GET",
      url: "/api/state",
      headers: { "accept-language": "en-US,en;q=0.9" },
    });
    expect(en.statusCode).toBe(200);
    const enState = en.json() as { checks: Array<{ id: string; lastError: string | null }> };
    const byId = new Map(enState.checks.map((check) => [check.id, check.lastError]));
    expect(byId.get("backup:db")).toBe("file not found");
    expect(byId.get("connection:srv-alpha:db:5432")).toBe("connection could not be opened");
    expect(byId.get("unit:srv-alpha:worker")).toBe("systemctl is unavailable");
    expect(byId.get("domain:smurov")).toBe("rdap: RDAP responded HTTP 403");
    for (const value of byId.values()) {
      expect(hasCyrillic(value ?? "")).toBe(false);
    }

    const ru = await app.inject({
      method: "GET",
      url: "/api/state",
      headers: { "accept-language": "ru" },
    });
    const ruState = ru.json() as { checks: Array<{ id: string; lastError: string | null }> };
    const ruById = new Map(ruState.checks.map((check) => [check.id, check.lastError]));
    expect(ruById.get("backup:db")).toBe("файл не найден");
    expect(ruById.get("unit:srv-alpha:worker")).toBe("systemctl недоступен");
  });

  it("неверный тип поля даёт «Проверьте поле», а не «вне диапазона»", async () => {
    const { app } = await makeApp();
    const payload = { kind: "server", name: 123 };
    const ru = await app.inject({
      method: "POST",
      url: "/api/resources",
      headers: { origin: ORIGIN, "accept-language": "ru" },
      payload,
    });
    expect(ru.statusCode).toBe(400);
    expect(ru.json()).toMatchObject({
      error: "validation",
      details: { fieldErrors: { name: ["Проверьте поле"] } },
    });
    const en = await app.inject({
      method: "POST",
      url: "/api/resources",
      headers: { origin: ORIGIN, "accept-language": "en" },
      payload,
    });
    expect(en.statusCode).toBe(400);
    expect(en.json()).toMatchObject({
      error: "validation",
      details: { fieldErrors: { name: ["Check this field"] } },
    });
  });
});
