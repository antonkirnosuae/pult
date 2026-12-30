import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  resourceSchema,
  settingsSchema,
  type Check,
  type Incident,
  type Measurement,
  type ModelLimit,
  type Resource,
} from "../contract/index.js";
import type { FastifyInstance } from "fastify";
import { buildApp, openDb } from "./app.js";
import type { PultDb } from "./db.js";
import { putSettings, getSettings } from "./settings.repo.js";
import { getResource, upsertResource } from "./resources.repo.js";
import { listProjects, upsertProject } from "./projects.repo.js";
import { listPayments } from "./payments.repo.js";
import {
  insertMeasurement,
  upsertCheck,
  upsertIncident,
  upsertModelLimit,
} from "./telemetry.repo.js";
import type { SessionLookup } from "./auth.js";
import type { Session } from "./sessions.repo.js";

const NOW = new Date("2026-11-18T10:00:00.000Z");
const SESSION: Session = {
  id: "test-session",
  sub: "owner",
  createdAt: "2026-11-01T00:00:00.000Z",
  expiresAt: "2026-12-01T00:00:00.000Z",
};

const ORIGIN = "http://127.0.0.1:3030";
const AUTH = {
  ownerSub: "owner",
  oidcIssuer: "https://taskless.ru/api",
  oidcClientId: "tl_client",
  oidcClientSecret: "tlsec_secret",
  publicUrl: ORIGIN,
};
const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

function addDefaultOrigin(app: FastifyInstance): void {
  const originalInject = (app.inject as unknown as (...args: unknown[]) => unknown).bind(app);
  const mutable = app as unknown as { inject: (...args: unknown[]) => unknown };
  mutable.inject = (...args: unknown[]) => {
    const options = args[0];
    if (options && typeof options === "object") {
      const opts = options as { method?: string; headers?: Record<string, string> };
      if (MUTATING_METHODS.has(String(opts.method ?? "GET").toUpperCase())) {
        const headers = { ...(opts.headers ?? {}) };
        if (!Object.keys(headers).some((key) => key.toLowerCase() === "origin")) {
          headers.origin = ORIGIN;
        }
        return originalInject({ ...opts, headers }, args[1]);
      }
    }
    return originalInject(...args);
  };
}

const apps: Array<{ close(): Promise<unknown> }> = [];

afterEach(async () => {
  for (const app of apps.splice(0)) await app.close().catch(() => {});
});

type AppOptions = {
  db?: PultDb;
  now?: () => Date;
  session?: Session;
  getSession?: SessionLookup;
};

async function makeApp(options: AppOptions = {}) {
  const db = options.db ?? openDb(":memory:");
  const getSession = options.getSession ?? (options.session ? () => options.session! : undefined);
  const app = await buildApp({
    db,
    config: { version: "0.1.0", webDir: join(tmpdir(), "pult-api-no-web"), ...AUTH },
    now: options.now ?? (() => NOW),
    ...(getSession ? { getSession } : {}),
  });
  addDefaultOrigin(app);
  await app.ready();
  apps.push(app);
  return { app, db };
}

function resource(overrides: Partial<Resource> & Pick<Resource, "id" | "kind" | "name">): Resource {
  return resourceSchema.parse({
    price: null,
    currency: null,
    period: "month",
    paidUntil: "2026-11-21",
    payment: "manual",
    ownership: "own",
    projectIds: [],
    ...overrides,
  });
}

function measurement(overrides: Partial<Measurement> & Pick<Measurement, "id" | "resourceId" | "measuredAt">): Measurement {
  return {
    cpuPercent: 4,
    memoryUsedGb: 5.7,
    memoryTotalGb: 11.6,
    diskPercent: 86,
    containers: 17,
    startedAt: "2026-11-16T21:28:00.000Z",
    rebootPending: false,
    ...overrides,
  };
}

describe("server/api вход", () => {
  it("каждый маршрут /api/* без входа отвечает 401; новый маршрут без проверки роняет тест", async () => {
    const { app } = await makeApp();
    const routes = collectApiRoutes(app.printRoutes({ commonPrefix: false }));
    expect(routes.map((route) => `${route.method} ${route.url}`)).toEqual(
      expect.arrayContaining([
        "GET /api/state",
        "POST /api/resources",
        "PATCH /api/resources/:id",
        "DELETE /api/resources/:id",
        "POST /api/resources/:id/paid",
        "PUT /api/settings",
        "GET /api/projects",
        "POST /api/projects",
        "PATCH /api/projects/:id",
        "DELETE /api/projects/:id",
      ]),
    );
    for (const route of routes) {
      const response = await app.inject({
        method: route.method,
        url: route.url.replace(/:[^/]+/g, "probe"),
      });
      expect(response.statusCode, `${route.method} ${route.url}`).toBe(401);
    }
  });

  it("без входа битый JSON получает 401, а не 400 от разбора тела", async () => {
    const { app } = await makeApp();
    const response = await app.inject({
      method: "POST",
      url: "/api/resources",
      headers: { "content-type": "application/json" },
      payload: "{",
    });
    expect(response.statusCode).toBe(401);
    expect(response.json()).toEqual({ error: "unauthorized" });
  });

  it("подмена getSession для тестов открывает API, а без неё 401", async () => {
    const unauthorized = await makeApp();
    expect((await unauthorized.app.inject({ method: "GET", url: "/api/state" })).statusCode).toBe(401);
    expect((await unauthorized.app.inject({ method: "GET", url: "/api/state" })).json()).toEqual({
      error: "unauthorized",
    });

    const authorized = await makeApp({ session: SESSION });
    const response = await authorized.app.inject({ method: "GET", url: "/api/state" });
    expect(response.statusCode).toBe(200);
  });
});

type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

function collectApiRoutes(printed: string): Array<{ method: HttpMethod; url: string }> {
  const routes: Array<{ method: HttpMethod; url: string }> = [];
  const stack: string[] = [];
  for (const line of printed.split("\n")) {
    const connector = line.search(/[├└]── /);
    if (connector < 0) continue;
    const depth = connector / 4;
    const rest = line.slice(connector + 4);
    const match = /^(.+?) \(([^)]+)\)$/.exec(rest);
    if (!match) continue;
    const segment = match[1]!;
    const parent = depth === 0 ? "" : (stack[depth - 1] ?? "");
    const path =
      depth === 0
        ? segment
        : segment.startsWith("/")
          ? parent === "/"
            ? segment
            : parent + segment
          : parent === "/"
            ? "/" + segment
            : parent + "/" + segment;
    stack[depth] = path;
    stack.length = depth + 1;
    if (!path.startsWith("/api/")) continue;
    for (const method of match[2]!.split(",").map((value) => value.trim())) {
      if (method === "HEAD") continue;
      routes.push({ method: method as HttpMethod, url: path });
    }
  }
  return routes;
}

describe("server/api состояние", () => {
  it("GET /api/state отдаёт всё нужное одним ответом, включая оплаты за два месяца", async () => {
    const db = openDb(":memory:");
    const { app } = await makeApp({ db, session: SESSION });

    upsertResource(
      db,
      resource({
        id: "srv",
        kind: "server",
        name: "Сервер",
        price: 100,
        currency: "RUB",
        period: "month",
        paidUntil: "2026-11-21",
        projectIds: ["p1"],
      }),
    );
    upsertProject(db, { id: "p1", name: "Проект", order: 1 });
    upsertResource(
      db,
      resource({
        id: "dom",
        kind: "domain",
        name: "Домен",
        period: "year",
        paidUntil: "2026-12-05",
      }),
    );
    insertMeasurement(db, measurement({ id: "m1", resourceId: "srv", measuredAt: "2026-11-18T09:59:00.000Z" }));
    insertMeasurement(db, measurement({ id: "m2", resourceId: "srv", measuredAt: "2026-11-18T09:58:00.000Z" }));
    const check: Check = {
      id: "site-1",
      kind: "site",
      target: "https://taskless.ru",
      resourceId: "srv",
      lastSuccessAt: "2026-11-18T09:00:00.000Z",
      lastErrorAt: null,
      lastError: null,
      manual: false,
    };
    upsertCheck(db, check);
    const limit: ModelLimit = {
      resourceId: "srv",
      window: "5 часов",
      fraction: 0.3,
      resetsAt: null,
      measuredAt: "2026-11-18T09:00:00.000Z",
    };
    upsertModelLimit(db, limit);
    const incident: Incident = {
      id: "inc-1",
      kind: "site",
      title: "Сайт лежал",
      resourceId: "srv",
      startedAt: "2026-11-17T10:00:00.000Z",
      endedAt: null,
    };
    upsertIncident(db, incident);
    putSettings(db, settingsSchema.parse({ showForeign: false }));

    const response = await app.inject({ method: "GET", url: "/api/state" });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      resources: [
        resource({ id: "dom", kind: "domain", name: "Домен", period: "year", paidUntil: "2026-12-05" }),
        resource({ id: "srv", kind: "server", name: "Сервер", price: 100, currency: "RUB", paidUntil: "2026-11-21", projectIds: ["p1"] }),
      ],
      projects: [{ id: "p1", name: "Проект", order: 1 }],
      measurements: [{ ...measurement({ id: "m1", resourceId: "srv", measuredAt: "2026-11-18T09:59:00.000Z" }) }],
      checks: [check],
      modelLimits: [limit],
      incidents: [incident],
      payments: [
        { resourceId: "srv", date: "2026-11-21" },
        { resourceId: "dom", date: "2026-12-05" },
        { resourceId: "srv", date: "2026-12-21" },
      ],
      paymentLog: [],
      settings: {
        ...settingsSchema.parse({ showForeign: false }),
        webhookConfigured: false,
        webhookSource: null,
        webhookKind: null,
      },
      outages: [],
      now: NOW.toISOString(),
    });
  });
});

describe("server/api state: балансы", () => {
  it("GET /api/state отдаёт срок баланса от даты записи; нулевой расход и старый Timeweb — без срока и без прогноза", async () => {
    const db = openDb(":memory:");
    upsertResource(
      db,
      resource({
        id: "manual-bal",
        kind: "balance",
        name: "Anthropic",
        period: null,
        paidUntil: null,
        balance: {
          amount: 50,
          dailySpend: 10,
          recordedAt: "2026-11-13T10:00:00+03:00",
        },
      }),
    );
    upsertResource(
      db,
      resource({
        id: "zero-bal",
        kind: "balance",
        name: "Zero",
        period: null,
        paidUntil: "2026-11-20",
        balance: {
          amount: 500,
          dailySpend: 0,
          recordedAt: "2026-11-18T10:00:00+03:00",
        },
      }),
    );
    upsertResource(
      db,
      resource({
        id: "stale-tw",
        kind: "balance",
        name: "Timeweb Cloud",
        period: null,
        paidUntil: null,
        balance: {
          amount: 4450,
          dailySpend: 288,
          recordedAt: "2026-11-17T08:00:00+03:00",
          source: "timeweb",
        },
      }),
    );
    const { app } = await makeApp({ db, session: SESSION });

    const response = await app.inject({ method: "GET", url: "/api/state" });
    expect(response.statusCode).toBe(200);
    const body = response.json() as {
      resources: Resource[];
      payments: Array<{ resourceId: string; date: string }>;
    };
    expect(body.resources.find((item) => item.id === "manual-bal")?.paidUntil).toBe("2026-11-18");
    expect(body.resources.find((item) => item.id === "zero-bal")?.paidUntil).toBeNull();
    expect(body.resources.find((item) => item.id === "stale-tw")?.paidUntil).toBeNull();
    expect(body.payments).toContainEqual({ resourceId: "manual-bal", date: "2026-11-18" });
    expect(body.payments.some((payment) => payment.resourceId === "zero-bal")).toBe(false);
    expect(body.payments.some((payment) => payment.resourceId === "stale-tw")).toBe(false);
  });

  it("PATCH устаревшего Timeweb-баланса возвращает и сохраняет paidUntil:null, как GET /api/state", async () => {
    const db = openDb(":memory:");
    upsertResource(
      db,
      resource({
        id: "stale-tw",
        kind: "balance",
        name: "Timeweb Cloud",
        period: null,
        paidUntil: null,
        balance: {
          amount: 4450,
          dailySpend: 288,
          recordedAt: "2026-11-17T08:00:00+03:00",
          source: "timeweb",
        },
      }),
    );
    const { app } = await makeApp({ db, session: SESSION });

    const patched = await app.inject({
      method: "PATCH",
      url: "/api/resources/stale-tw",
      payload: { note: "x" },
    });
    expect(patched.statusCode).toBe(200);
    expect(patched.json()).toMatchObject({ id: "stale-tw", note: "x", paidUntil: null });
    expect(getResource(db, "stale-tw")?.paidUntil).toBeNull();

    const state = await app.inject({ method: "GET", url: "/api/state" });
    const listed = (state.json().resources as Resource[]).find((item) => item.id === "stale-tw");
    expect(listed?.paidUntil).toBeNull();
  });

  it("POST устаревшего Timeweb-баланса возвращает и сохраняет paidUntil:null", async () => {
    const { app, db } = await makeApp({ session: SESSION });
    const created = await app.inject({
      method: "POST",
      url: "/api/resources",
      payload: {
        id: "stale-tw",
        kind: "balance",
        name: "Timeweb Cloud",
        balance: {
          amount: 4450,
          dailySpend: 288,
          recordedAt: "2026-11-17T08:00:00+03:00",
          source: "timeweb",
        },
      },
    });
    expect(created.statusCode).toBe(201);
    expect(created.json()).toMatchObject({ id: "stale-tw", paidUntil: null });
    expect(getResource(db, "stale-tw")?.paidUntil).toBeNull();
  });
});

describe("server/api ресурсы", () => {
  it("POST /api/resources создаёт ресурс с умолчаниями и отклоняет дубликат id", async () => {
    const { app, db } = await makeApp({ session: SESSION });
    const created = await app.inject({
      method: "POST",
      url: "/api/resources",
      payload: {
        id: "srv-1",
        kind: "server",
        name: "FirstVDS",
        price: 2989,
        currency: "RUB",
        period: "month",
        paidUntil: "2026-11-21",
        payment: "auto",
      },
    });
    expect(created.statusCode).toBe(201);
    expect(created.json()).toEqual(
      resource({
        id: "srv-1",
        kind: "server",
        name: "FirstVDS",
        price: 2989,
        currency: "RUB",
        paidUntil: "2026-11-21",
        payment: "auto",
      }),
    );
    expect(getResource(db, "srv-1")?.name).toBe("FirstVDS");

    const generated = await app.inject({
      method: "POST",
      url: "/api/resources",
      payload: { kind: "domain", name: "taskless.ru" },
    });
    expect(generated.statusCode).toBe(201);
    expect(generated.json()).toMatchObject({
      id: "taskless-ru",
      price: null,
      currency: null,
      period: null,
      paidUntil: null,
      payment: "manual",
      ownership: "own",
      required: true,
      projectIds: [],
    });

    const duplicate = await app.inject({
      method: "POST",
      url: "/api/resources",
      payload: { id: "srv-1", kind: "server", name: "Другой" },
    });
    expect(duplicate.statusCode).toBe(409);
  });

  it("POST /api/resources отклоняет кривой ввод из свободного текста и битый JSON", async () => {
    const { app } = await makeApp({ session: SESSION });
    const invalidPayloads = [
      { kind: "planet", name: "X" },
      { kind: "server", name: "" },
      { kind: "server", name: "X", price: -1 },
      { kind: "server", name: "X", paidUntil: "2026-02-31" },
      { kind: "server", name: "X", period: "week" },
      { kind: "server", name: "X", consoleUrl: "не ссылка" },
    ];
    for (const payload of invalidPayloads) {
      const response = await app.inject({ method: "POST", url: "/api/resources", payload });
      expect(response.statusCode, JSON.stringify(payload)).toBe(400);
    }
    const malformed = await app.inject({
      method: "POST",
      url: "/api/resources",
      headers: { "content-type": "application/json" },
      payload: "{not json",
    });
    expect(malformed.statusCode).toBe(400);
  });

  it("POST /api/resources отклоняет непарсящееся смещение времени в balance.recordedAt", async () => {
    const { app, db } = await makeApp({ session: SESSION });
    for (const recordedAt of [
      "2026-11-18T13:30:00+2400",
      "2026-11-18T13:30:00+0360",
      "2026-11-18T13:30:00-2500",
    ]) {
      const response = await app.inject({
        method: "POST",
        url: "/api/resources",
        payload: {
          id: "balance-1",
          kind: "balance",
          name: "Баланс",
          balance: { amount: 100, dailySpend: 10, recordedAt },
        },
      });
      expect(response.statusCode, recordedAt).toBe(400);
      expect(response.json()).toMatchObject({ error: "validation" });
    }
    expect(getResource(db, "balance-1")).toBeNull();
  });

  it("PATCH /api/resources/:id обновляет только переданные поля; 404 для чужого id и 400 для смены id", async () => {
    const { app, db } = await makeApp({ session: SESSION });
    upsertResource(
      db,
      resource({
        id: "srv-1",
        kind: "server",
        name: "FirstVDS",
        price: 2989,
        currency: "RUB",
        paidUntil: "2026-11-21",
        note: "old",
      }),
    );

    const patched = await app.inject({
      method: "PATCH",
      url: "/api/resources/srv-1",
      payload: { price: 3500, note: "new" },
    });
    expect(patched.statusCode).toBe(200);
    expect(patched.json()).toMatchObject({
      id: "srv-1",
      name: "FirstVDS",
      price: 3500,
      note: "new",
      paidUntil: "2026-11-21",
      period: "month",
    });
    expect(getResource(db, "srv-1")).toMatchObject({ price: 3500, note: "new" });

    expect(
      (await app.inject({ method: "PATCH", url: "/api/resources/missing", payload: { note: "x" } }))
        .statusCode,
    ).toBe(404);
    expect(
      (
        await app.inject({
          method: "PATCH",
          url: "/api/resources/srv-1",
          payload: { id: "other" },
        })
      ).statusCode,
    ).toBe(400);
  });

  it("PATCH баланса без unit сохраняет GB, а с валютой в той же правке возвращает деньги", async () => {
    const { app, db } = await makeApp({ session: SESSION });
    const recordedAt = "2026-11-18T09:00:00.000Z";
    upsertResource(
      db,
      resource({
        id: "bal-gb",
        kind: "balance",
        name: "DataImpulse",
        currency: null,
        paidUntil: null,
        period: null,
        balance: { amount: 10, dailySpend: null, recordedAt, source: "manual", unit: "GB" },
      }),
    );

    const inherited = await app.inject({
      method: "PATCH",
      url: "/api/resources/bal-gb",
      payload: {
        note: "после отключения",
        balance: { amount: 12.5, dailySpend: 1, recordedAt: NOW.toISOString(), source: "manual" },
      },
    });
    expect(inherited.statusCode).toBe(200);
    expect(inherited.json()).toMatchObject({
      note: "после отключения",
      balance: { amount: 12.5, dailySpend: 1, unit: "GB", source: "manual" },
    });
    expect(getResource(db, "bal-gb")?.balance?.unit).toBe("GB");

    const money = await app.inject({
      method: "PATCH",
      url: "/api/resources/bal-gb",
      payload: {
        currency: "USD",
        balance: { amount: 20, dailySpend: 2, recordedAt: NOW.toISOString(), source: "manual" },
      },
    });
    expect(money.statusCode).toBe(200);
    expect(money.json()).toMatchObject({ currency: "USD", balance: { amount: 20 } });
    expect(money.json().balance.unit).toBeUndefined();
    expect(getResource(db, "bal-gb")?.balance?.unit).toBeUndefined();
  });

  it.each([
    ["без paymentDay", {}],
    ["с прежним paymentDay из формы", { paymentDay: 31 }],
  ])("PATCH срока сбрасывает прежний день оплаты (%s): следующий период идёт от нового числа", async (_name, extra) => {
    const { app, db } = await makeApp({ session: SESSION });
    upsertResource(
      db,
      resource({ id: "srv", kind: "server", name: "srv", paidUntil: "2026-11-30", paymentDay: 31 }),
    );

    const patched = await app.inject({
      method: "PATCH",
      url: "/api/resources/srv",
      payload: { paidUntil: "2026-12-15", ...extra },
    });
    expect(patched.statusCode).toBe(200);

    const paid = await app.inject({
      method: "POST",
      url: "/api/resources/srv/paid",
      payload: { expectedPaidUntil: "2026-12-15" },
    });
    expect(paid.statusCode).toBe(200);
    expect(getResource(db, "srv")).toMatchObject({ paidUntil: "2027-01-15", paymentDay: 15 });
  });

  it.each([
    ["возврат на конец короткого месяца сохраняет 31-е", "2027-03-31", { paidUntil: "2027-02-28" }, 31],
    ["явный новый день сохраняется", "2026-11-30", { paidUntil: "2026-12-15", paymentDay: 20 }, 20],
    ["срок стал неизвестен", "2026-11-30", { paidUntil: null }, 31],
  ])("PATCH срока: %s", async (_name, before, payload, expectedDay) => {
    const { app, db } = await makeApp({ session: SESSION });
    upsertResource(
      db,
      resource({ id: "srv", kind: "server", name: "srv", paidUntil: before, paymentDay: 31 }),
    );
    const patched = await app.inject({ method: "PATCH", url: "/api/resources/srv", payload });
    expect(patched.statusCode).toBe(200);
    expect(getResource(db, "srv")).toMatchObject({
      paidUntil: payload.paidUntil,
      paymentDay: expectedDay,
    });
  });

  it("PATCH других полей не трогает день оплаты", async () => {
    const { app, db } = await makeApp({ session: SESSION });
    upsertResource(
      db,
      resource({ id: "srv", kind: "server", name: "srv", paidUntil: "2026-11-30", paymentDay: 31 }),
    );
    const patched = await app.inject({
      method: "PATCH",
      url: "/api/resources/srv",
      payload: { note: "x", paidUntil: "2026-11-30" },
    });
    expect(patched.statusCode).toBe(200);
    expect(getResource(db, "srv")).toMatchObject({ paidUntil: "2026-11-30", paymentDay: 31 });
  });

  it("DELETE /api/resources/:id удаляет ресурс и его данные; повторно 404", async () => {
    const { app, db } = await makeApp({ session: SESSION });
    upsertResource(db, resource({ id: "srv-1", kind: "server", name: "FirstVDS" }));
    insertMeasurement(db, measurement({ id: "m1", resourceId: "srv-1", measuredAt: "2026-11-18T09:59:00.000Z" }));

    const deleted = await app.inject({ method: "DELETE", url: "/api/resources/srv-1" });
    expect(deleted.statusCode).toBe(204);
    expect(getResource(db, "srv-1")).toBeNull();
    expect((await app.inject({ method: "DELETE", url: "/api/resources/srv-1" })).statusCode).toBe(404);
  });
});

describe("server/api оплачено", () => {
  it("два POST paid с одним expectedPaidUntil: первый 200, второй 409, срок сдвинут на один период", async () => {
    const { app, db } = await makeApp({ session: SESSION });
    upsertResource(
      db,
      resource({
        id: "srv-1",
        kind: "server",
        name: "FirstVDS",
        price: 2989,
        currency: "RUB",
        period: "month",
        paidUntil: "2026-01-31",
        paymentDay: 31,
      }),
    );

    const first = await app.inject({
      method: "POST",
      url: "/api/resources/srv-1/paid",
      payload: { expectedPaidUntil: "2026-01-31" },
    });
    expect(first.statusCode).toBe(200);
    expect(first.json().resource.paidUntil).toBe("2026-02-28");
    expect(first.json().payment).toMatchObject({ source: "manual" });

    const second = await app.inject({
      method: "POST",
      url: "/api/resources/srv-1/paid",
      payload: { expectedPaidUntil: "2026-01-31" },
    });
    expect(second.statusCode).toBe(409);
    expect(second.json()).toMatchObject({ currentPaidUntil: "2026-02-28" });

    expect(getResource(db, "srv-1")).toMatchObject({ paidUntil: "2026-02-28", paymentDay: 31 });
    const payments = listPayments(db);
    expect(payments).toHaveLength(1);
    expect(payments[0]).toMatchObject({
      resourceId: "srv-1",
      fromPaidUntil: "2026-01-31",
      toPaidUntil: "2026-02-28",
      paymentDay: 31,
      source: "manual",
    });
  });

  it("POST paid проверяет тело, 404 для чужого id и 400 для периода без сдвига", async () => {
    const { app, db } = await makeApp({ session: SESSION });
    upsertResource(db, resource({ id: "once", kind: "other", name: "Разово", period: "none", paidUntil: "2026-11-21" }));

    expect(
      (await app.inject({ method: "POST", url: "/api/resources/once/paid", payload: {} })).statusCode,
    ).toBe(400);
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/resources/once/paid",
          payload: { expectedPaidUntil: "21.11.2026" },
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/resources/missing/paid",
          payload: { expectedPaidUntil: null },
        })
      ).statusCode,
    ).toBe(404);

    const noShift = await app.inject({
      method: "POST",
      url: "/api/resources/once/paid",
      payload: { expectedPaidUntil: "2026-11-21" },
    });
    expect(noShift.statusCode).toBe(400);
    expect(getResource(db, "once")?.paidUntil).toBe("2026-11-21");
    expect(listPayments(db)).toEqual([]);
  });
});

describe("server/api авто-оплата", () => {
  it("на следующий день после срока сдвигает на период и пишет source auto; срок сегодня не сдвигает", async () => {
    const db = openDb(":memory:");
    upsertResource(
      db,
      resource({ id: "yesterday", kind: "server", name: "Вчера", period: "month", paidUntil: "2026-11-17", payment: "auto" }),
    );
    upsertResource(
      db,
      resource({ id: "today", kind: "server", name: "Сегодня", period: "month", paidUntil: "2026-11-18", payment: "auto" }),
    );
    upsertResource(
      db,
      resource({ id: "future", kind: "server", name: "Дальше", period: "month", paidUntil: "2026-11-19", payment: "auto" }),
    );
    const { app } = await makeApp({ db, session: SESSION });

    await app.inject({ method: "GET", url: "/api/state" });
    expect(getResource(db, "yesterday")?.paidUntil).toBe("2026-12-17");
    expect(getResource(db, "today")?.paidUntil).toBe("2026-11-18");
    expect(getResource(db, "future")?.paidUntil).toBe("2026-11-19");
    expect(listPayments(db)).toEqual([
      expect.objectContaining({
        resourceId: "yesterday",
        fromPaidUntil: "2026-11-17",
        toPaidUntil: "2026-12-17",
        source: "auto",
      }),
    ]);
  });

  it("простой несколько периодов сдвигает до ближайшего будущего срока; ручные и балансы не трогает", async () => {
    const db = openDb(":memory:");
    upsertResource(
      db,
      resource({
        id: "catchup",
        kind: "server",
        name: "Простоял",
        period: "month",
        paidUntil: "2026-08-31",
        paymentDay: 31,
        payment: "auto",
      }),
    );
    upsertResource(
      db,
      resource({ id: "yearly", kind: "domain", name: "Год", period: "year", paidUntil: "2024-02-29", payment: "auto" }),
    );
    upsertResource(
      db,
      resource({ id: "manual", kind: "server", name: "Руками", period: "month", paidUntil: "2026-11-01", payment: "manual" }),
    );
    upsertResource(
      db,
      resource({ id: "balance", kind: "balance", name: "Баланс", period: "month", paidUntil: "2026-11-01", payment: "auto" }),
    );
    const { app } = await makeApp({ db, session: SESSION });

    await app.inject({ method: "GET", url: "/api/state" });
    expect(getResource(db, "catchup")).toMatchObject({ paidUntil: "2026-11-30", paymentDay: 31 });
    expect(getResource(db, "yearly")?.paidUntil).toBe("2027-02-28");
    expect(getResource(db, "manual")?.paidUntil).toBe("2026-11-01");
    expect(getResource(db, "balance")?.paidUntil).toBe("2026-11-01");

    const payments = listPayments(db);
    expect(payments.filter((payment) => payment.resourceId === "catchup")).toEqual([
      expect.objectContaining({ fromPaidUntil: "2026-08-31", toPaidUntil: "2026-09-30", source: "auto" }),
      expect.objectContaining({ fromPaidUntil: "2026-09-30", toPaidUntil: "2026-10-31", source: "auto" }),
      expect.objectContaining({ fromPaidUntil: "2026-10-31", toPaidUntil: "2026-11-30", source: "auto" }),
    ]);
    expect(payments.filter((payment) => payment.resourceId === "yearly")).toHaveLength(3);
    expect(payments.filter((payment) => payment.resourceId === "manual")).toEqual([]);
    expect(payments.filter((payment) => payment.resourceId === "balance")).toEqual([]);

    await app.inject({ method: "GET", url: "/api/state" });
    expect(listPayments(db)).toHaveLength(payments.length);
  });
});

describe("server/api настройки и проекты", () => {
  it("PUT /api/settings сохраняет одну запись, частичное обновление сохраняет остальные поля, кривое — 400", async () => {
    const { app, db } = await makeApp({ session: SESSION });
    const full = {
      thresholds: { serverDays: 10, domainDays: 20, otherDays: 5 },
      alerts: {
        payment: false,
        server: true,
        site: false,
        backup: true,
        disk: false,
        modelLimit: true,
        memory: true,
        cpu: false,
      },
      showForeign: false,
      locale: null,
    };
    const put = await app.inject({ method: "PUT", url: "/api/settings", payload: full });
    expect(put.statusCode).toBe(200);
    expect(put.json()).toEqual({
      ...full,
      webhookConfigured: false,
      webhookSource: null,
      webhookKind: null,
    });
    expect(getSettings(db)).toEqual(full);

    const partial = await app.inject({ method: "PUT", url: "/api/settings", payload: { showForeign: true } });
    expect(partial.statusCode).toBe(200);
    expect(partial.json()).toEqual({
      ...full,
      showForeign: true,
      webhookConfigured: false,
      webhookSource: null,
      webhookKind: null,
    });
    expect(getSettings(db)).toEqual({ ...full, showForeign: true });

    for (const payload of [
      { thresholds: { serverDays: 0 } },
      { thresholds: { serverDays: -1 } },
      { thresholds: { serverDays: "7" } },
      { thresholds: { domainDays: 1.5 } },
      { alerts: { payment: "да" } },
      { locale: "de" },
      { locale: "ru-RU" },
      { locale: 1 },
    ]) {
      const invalid = await app.inject({
        method: "PUT",
        url: "/api/settings",
        payload,
      });
      expect(invalid.statusCode, JSON.stringify(payload)).toBe(400);
      expect(getSettings(db)).toEqual({ ...full, showForeign: true });
    }

    const count = db.raw.prepare("SELECT COUNT(*) AS c FROM settings").get() as { c: number };
    expect(count.c).toBe(1);
  });

  it("PUT /api/settings: locale en/ru/null сохраняется, частичный PUT без locale не затирает выбор", async () => {
    const { app, db } = await makeApp({ session: SESSION });
    const defaults = getSettings(db);
    expect(defaults.locale).toBeNull();

    const toEn = await app.inject({
      method: "PUT",
      url: "/api/settings",
      payload: { locale: "en" },
    });
    expect(toEn.statusCode).toBe(200);
    expect(toEn.json()).toMatchObject({ locale: "en" });
    expect(getSettings(db).locale).toBe("en");

    const threshold = await app.inject({
      method: "PUT",
      url: "/api/settings",
      payload: { thresholds: { serverDays: 5 } },
    });
    expect(threshold.statusCode).toBe(200);
    expect(getSettings(db)).toMatchObject({
      thresholds: { serverDays: 5 },
      locale: "en",
    });

    const toRu = await app.inject({
      method: "PUT",
      url: "/api/settings",
      payload: { locale: "ru" },
    });
    expect(toRu.statusCode).toBe(200);
    expect(getSettings(db).locale).toBe("ru");

    const toAuto = await app.inject({
      method: "PUT",
      url: "/api/settings",
      payload: { locale: null },
    });
    expect(toAuto.statusCode).toBe(200);
    expect(getSettings(db).locale).toBeNull();
  });

  it("ручки проектов: создание, список по порядку, изменение и удаление с чисткой ссылок ресурсов", async () => {
    const { app, db } = await makeApp({ session: SESSION });
    const first = await app.inject({ method: "POST", url: "/api/projects", payload: { name: "Рой" } });
    expect(first.statusCode).toBe(201);
    expect(first.json()).toEqual({ id: "roy", name: "Рой", order: 0 });

    const second = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: { id: "p2", name: "Личные агенты", order: 5 },
    });
    expect(second.statusCode).toBe(201);
    expect(listProjects(db)).toEqual([
      { id: "roy", name: "Рой", order: 0 },
      { id: "p2", name: "Личные агенты", order: 5 },
    ]);

    const patched = await app.inject({
      method: "PATCH",
      url: "/api/projects/roy",
      payload: { name: "Рой агентов", order: 9 },
    });
    expect(patched.statusCode).toBe(200);
    expect(patched.json()).toEqual({ id: "roy", name: "Рой агентов", order: 9 });

    upsertResource(db, resource({ id: "srv", kind: "server", name: "Сервер", projectIds: ["roy", "p2"] }));
    const removed = await app.inject({ method: "DELETE", url: "/api/projects/roy" });
    expect(removed.statusCode).toBe(204);
    expect(getResource(db, "srv")?.projectIds).toEqual(["p2"]);
    expect(listProjects(db)).toEqual([{ id: "p2", name: "Личные агенты", order: 5 }]);
    expect((await app.inject({ method: "DELETE", url: "/api/projects/roy" })).statusCode).toBe(404);
  });
});

describe("server/api история нагрузки", () => {
  it("GET /api/load: без входа 401, кривой range 400, дыра в замерах не заполняется нулями", async () => {
    const unauthorized = await makeApp();
    const noAuth = await unauthorized.app.inject({ method: "GET", url: "/api/load?range=day" });
    expect(noAuth.statusCode).toBe(401);
    expect(noAuth.json()).toEqual({ error: "unauthorized" });

    const { app, db } = await makeApp({ session: SESSION });
    upsertResource(db, resource({ id: "srv", kind: "server", name: "srv", paidUntil: null }));
    const bad = await app.inject({ method: "GET", url: "/api/load?range=year" });
    expect(bad.statusCode).toBe(400);
    expect((await app.inject({ method: "GET", url: "/api/load" })).statusCode).toBe(400);

    // Замеры в 09:40 и 09:55; отрезки 09:50 сначала пуст, потом заполнен, а
    // между 09:40 и 09:50 (отрезок 09:40..09:50) есть дыра.
    insertMeasurement(db, {
      ...measurement({ id: "m1", resourceId: "srv", measuredAt: "2026-11-18T09:40:00.000Z" }),
      cpuPercent: 10,
      memoryUsedGb: 5,
      memoryTotalGb: 10,
      diskPercent: 0,
      disks: null,
    });
    insertMeasurement(db, {
      ...measurement({ id: "m2", resourceId: "srv", measuredAt: "2026-11-18T09:55:00.000Z" }),
      cpuPercent: 30,
      memoryUsedGb: 8,
      memoryTotalGb: 10,
      diskPercent: 0,
      disks: [
        { mount: "/", totalGb: 100, freeGb: 40, percent: 60 },
        { mount: "/mnt/backup", totalGb: null, freeGb: null, percent: null },
      ],
    });

    const response = await app.inject({ method: "GET", url: "/api/load?range=day" });
    expect(response.statusCode).toBe(200);
    const body = response.json() as {
      range: string;
      servers: Record<string, Array<Record<string, unknown>>>;
    };
    expect(body.range).toBe("day");
    expect(body.servers.srv).toHaveLength(2);
    expect(body.servers.srv!.map((point) => point.at)).toEqual([
      "2026-11-18T09:40:00.000Z",
      "2026-11-18T09:50:00.000Z",
    ]);
    expect(body.servers.srv![0]).toMatchObject({ cpuAvg: 10, cpuMax: 10, memoryPercent: 50, disks: [] });
    expect(body.servers.srv![1]).toMatchObject({
      cpuAvg: 30,
      cpuMax: 30,
      memoryPercent: 80,
      disks: [{ mount: "/", percent: 60 }],
    });
    // В дыре между замерами точек нет (нулём не заполнено).
    expect(body.servers.srv!.some((point) => point.at === "2026-11-18T09:00:00.000Z")).toBe(false);
  });

  it("GET /api/load: сервер без замеров отдаётся с пустым списком; week/month работают", async () => {
    const { app, db } = await makeApp({ session: SESSION });
    upsertResource(db, resource({ id: "srv", kind: "server", name: "srv", paidUntil: null }));
    insertMeasurement(db, {
      ...measurement({ id: "old", resourceId: "srv", measuredAt: "2026-11-10T10:00:00.000Z" }),
      disks: [{ mount: "/", totalGb: 100, freeGb: 30, percent: 70 }],
    });
    const week = await app.inject({ method: "GET", url: "/api/load?range=week" });
    expect(week.statusCode).toBe(200);
    expect(week.json()).toEqual({ range: "week", servers: { srv: [] }, forecast: { srv: [] } });
    const month = await app.inject({ method: "GET", url: "/api/load?range=month" });
    expect(month.statusCode).toBe(200);
    const body = month.json() as { servers: Record<string, Array<{ at: string }>> };
    expect(body.servers.srv!.map((point) => point.at)).toEqual(["2026-11-10T06:00:00.000Z"]);
  });

  it("GET /api/load: среднее и пик считаются по всем замерам отрезка, диски — по последнему известному", async () => {
    const { app, db } = await makeApp({ session: SESSION });
    upsertResource(db, resource({ id: "srv", kind: "server", name: "srv", paidUntil: null }));
    const put = (
      measuredAt: string,
      cpuPercent: number,
      memoryUsedGb: number,
      disks: Measurement["disks"],
    ) =>
      insertMeasurement(db, {
        ...measurement({ id: `m-${measuredAt}`, resourceId: "srv", measuredAt }),
        cpuPercent,
        memoryUsedGb,
        memoryTotalGb: 10,
        diskPercent: 0,
        disks,
      });
    const root = (percent: number) => [
      { mount: "/", totalGb: 100, freeGb: 100 - percent, percent },
    ];
    // Один шестичасовой отрезок из двух разных часов: в первом три замера, во втором один.
    put("2026-11-17T06:10:00.000Z", 10, 2, root(50));
    put("2026-11-17T06:20:00.000Z", 10, 2, root(51));
    put("2026-11-17T06:30:00.000Z", 40, 2, root(52));
    put("2026-11-17T08:30:00.000Z", 80, 6, null);

    const month = await app.inject({ method: "GET", url: "/api/load?range=month" });
    expect(month.json().servers.srv).toEqual([
      {
        at: "2026-11-17T06:00:00.000Z",
        cpuAvg: 35,
        cpuMax: 80,
        memoryPercent: 30,
        disks: [{ mount: "/", percent: 52 }],
      },
    ]);
  });

  it("GET /api/load: память — среднее процентов по замерам отрезка, а не отношение средних", async () => {
    const { app, db } = await makeApp({ session: SESSION });
    upsertResource(db, resource({ id: "srv", kind: "server", name: "srv", paidUntil: null }));
    const put = (id: string, measuredAt: string, memoryUsedGb: number, memoryTotalGb: number) =>
      insertMeasurement(db, {
        ...measurement({ id, resourceId: "srv", measuredAt }),
        memoryUsedGb,
        memoryTotalGb,
        diskPercent: 0,
        disks: null,
      });
    // Объём RAM поменялся внутри отрезка: (50 % + 25 %) / 2 = 37.5 %, а не 4 / 12 = 33.33 %.
    put("ram-a", "2026-11-18T09:52:00.000Z", 4, 8);
    put("ram-b", "2026-11-18T09:58:00.000Z", 4, 16);
    // Допустимый схемой used > total ограничивается 100 %: (100 % + 0 %) / 2 = 50 %.
    put("ram-c", "2026-11-18T09:32:00.000Z", 20, 10);
    put("ram-d", "2026-11-18T09:38:00.000Z", 0, 10);

    const response = await app.inject({ method: "GET", url: "/api/load?range=day" });
    expect(response.statusCode).toBe(200);
    const points = (
      response.json() as {
        servers: { srv: Array<{ at: string; memoryPercent: number }> };
      }
    ).servers.srv!;
    expect(points.map((point) => [point.at, point.memoryPercent])).toEqual([
      ["2026-11-18T09:30:00.000Z", 50],
      ["2026-11-18T09:50:00.000Z", 37.5],
    ]);
  });

  it("GET /api/load: диски отрезка — последний известный по каждому mount, disks:[] их не стирает", async () => {
    const { app, db } = await makeApp({ session: SESSION });
    upsertResource(db, resource({ id: "srv", kind: "server", name: "srv", paidUntil: null }));
    const put = (
      id: string,
      measuredAt: string,
      disks: Measurement["disks"],
      diskPercent = 0,
    ) =>
      insertMeasurement(db, {
        ...measurement({ id, resourceId: "srv", measuredAt }),
        diskPercent,
        disks,
      });
    const both = [
      { mount: "/", totalGb: 100, freeGb: 40, percent: 60 },
      { mount: "/mnt/data", totalGb: 200, freeGb: 40, percent: 80 },
    ];
    // 09:50: последний замер отрезка — disks:[] без старого корня; оба диска из
    // предыдущего замера отрезка должны остаться.
    put("a1", "2026-11-18T09:51:00.000Z", both);
    put("a2", "2026-11-18T09:59:00.000Z", [], 0);
    // 09:40: последний замер — disks:[] со старым корнем 91 %; /mnt/data не пропадает.
    put("b1", "2026-11-18T09:41:00.000Z", both);
    put("b2", "2026-11-18T09:49:00.000Z", [], 91);

    const response = await app.inject({ method: "GET", url: "/api/load?range=day" });
    expect(response.statusCode).toBe(200);
    const points = (
      response.json() as {
        servers: {
          srv: Array<{ at: string; disks: Array<{ mount: string; percent: number }> }>;
        };
      }
    ).servers.srv!;
    expect(points.map((point) => ({ at: point.at, disks: point.disks }))).toEqual([
      {
        at: "2026-11-18T09:40:00.000Z",
        disks: [
          { mount: "/", percent: 91 },
          { mount: "/mnt/data", percent: 80 },
        ],
      },
      {
        at: "2026-11-18T09:50:00.000Z",
        disks: [
          { mount: "/", percent: 60 },
          { mount: "/mnt/data", percent: 80 },
        ],
      },
    ]);
  });

  it("GET /api/load: прогноз по каждому диску; мало данных или место не убывает — null", async () => {
    const { app, db } = await makeApp({ session: SESSION });
    upsertResource(db, resource({ id: "srv", kind: "server", name: "srv", paidUntil: null }));
    const now = new Date("2026-11-18T10:00:00.000Z").getTime();
    for (let day = 7; day >= 0; day -= 1) {
      const measuredAt = new Date(now - day * 86_400_000).toISOString();
      insertMeasurement(db, {
        ...measurement({ id: `m-${day}`, resourceId: "srv", measuredAt }),
        diskPercent: 80 - 2 * day,
        disks: [
          { mount: "/", totalGb: 100, freeGb: 20 + 2 * day, percent: 80 - 2 * day },
          { mount: "/flat", totalGb: 100, freeGb: 50, percent: 50 },
          ...(day <= 2 ? [{ mount: "/new", totalGb: 100, freeGb: 10 + day, percent: 90 - day }] : []),
        ],
      });
    }
    const response = await app.inject({ method: "GET", url: "/api/load?range=day" });
    expect(response.json().forecast.srv).toEqual([
      { mount: "/", days: 10 },
      { mount: "/flat", days: null },
      { mount: "/new", days: null },
    ]);
  });
});
