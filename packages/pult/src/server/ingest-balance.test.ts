import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resourceSchema, type Resource } from "../contract/index.js";
import { buildApp, getState, openDb, type PultDb } from "./app.js";
import { hashSessionKey } from "./auth.js";
import {
  bootstrapOwnerSpace,
  createPerson,
  hubDbPath,
  openHubDb,
} from "./hub.js";
import { INGEST_BODY_LIMIT, INGEST_MIN_INTERVAL_MS } from "./ingest.js";
import { getResource, upsertResource } from "./resources.repo.js";
import { createSession, type Session } from "./sessions.repo.js";
import { Spaces } from "./spaces.js";

const T0 = new Date("2026-11-18T10:00:00.000Z");
const ORIGIN = "http://127.0.0.1:3030";
const SESSION: Session = {
  id: "test-session",
  sub: "owner",
  createdAt: "2026-11-01T00:00:00.000Z",
  expiresAt: "2026-12-01T00:00:00.000Z",
};
const AUTH = {
  ownerSub: "owner",
  oidcIssuer: "https://taskless.ru/api",
  oidcClientId: "tl_client",
  oidcClientSecret: "tlsec_secret",
  publicUrl: ORIGIN,
};

const dirs: string[] = [];
const apps: Array<{ close(): Promise<unknown> }> = [];

afterEach(async () => {
  for (const app of apps.splice(0)) await app.close().catch(() => {});
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function balanceResource(
  id: string,
  overrides: Partial<Resource> = {},
): Resource {
  return resourceSchema.parse({
    id,
    kind: "balance",
    name: id,
    price: null,
    currency: "USD",
    period: null,
    paidUntil: null,
    payment: "manual",
    ownership: "own",
    ...overrides,
  });
}

function otherResource(id: string, kind: Resource["kind"]): Resource {
  return resourceSchema.parse({
    id,
    kind,
    name: id,
    price: null,
    currency: "USD",
    period: "month",
    paidUntil: "2026-12-01",
    payment: "manual",
    ownership: "own",
  });
}

async function makeApp(db: PultDb, now: () => Date) {
  const app = await buildApp({
    db,
    config: { version: "0.1.0", webDir: join(tmpdir(), "pult-ingest-balance-no-web"), ...AUTH },
    now,
    getSession: () => SESSION,
  });
  await app.ready();
  apps.push(app);
  return app;
}

async function createKey(
  app: Awaited<ReturnType<typeof makeApp>>,
  resourceId: string,
): Promise<string> {
  const response = await app.inject({
    method: "POST",
    url: `/api/resources/${resourceId}/builder-key`,
    headers: { origin: ORIGIN },
  });
  expect(response.statusCode).toBe(201);
  return (response.json() as { token: string }).token;
}

function balanceBody(overrides: Record<string, unknown> = {}) {
  return {
    balance: 42.5,
    measuredAt: "2026-11-18T09:00:00.000Z",
    ...overrides,
  };
}

describe("server/ingest/balance", () => {
  it("принимает остаток долларового баланса, сохраняет расход и пересчитывает прогноз срока", async () => {
    let current = new Date(T0);
    const db = openDb(":memory:");
    upsertResource(
      db,
      balanceResource("bal", {
        balance: {
          amount: 50,
          dailySpend: 5,
          recordedAt: "2026-11-17T10:00:00.000Z",
          source: "manual",
        },
      }),
    );
    const app = await makeApp(db, () => current);
    const token = await createKey(app, "bal");

    const response = await app.inject({
      method: "POST",
      url: "/ingest/balance",
      headers: { "x-pult-key": token },
      payload: balanceBody({
        balance: 100,
        measuredAt: "2026-11-18T09:59:00.000Z",
        currency: "RUB",
        dailySpend: 999,
        source: "manual",
        unit: "GB",
        cost_usd: 123,
        paidUntil: "2099-01-01",
      }),
    });
    expect(response.statusCode).toBe(200);
    expect(getResource(db, "bal")).toMatchObject({
      kind: "balance",
      currency: "USD",
      paidUntil: "2026-12-08",
      balance: {
        amount: 100,
        dailySpend: 5,
        recordedAt: "2026-11-18T09:59:00.000Z",
        source: "xai",
      },
    });
    const stored = getResource(db, "bal")!;
    expect(stored.balance?.unit).toBeUndefined();
    const state = getState(db, current, []);
    expect(state.resources[0]?.paidUntil).toBe("2026-12-08");
  });

  it("остаток без прежнего расхода не даёт прогноза срока", async () => {
    const current = new Date(T0);
    const db = openDb(":memory:");
    upsertResource(db, balanceResource("bal"));
    const app = await makeApp(db, () => current);
    const token = await createKey(app, "bal");

    const response = await app.inject({
      method: "POST",
      url: "/ingest/balance",
      headers: { authorization: `Bearer ${token}` },
      payload: balanceBody(),
    });
    expect(response.statusCode).toBe(200);
    expect(getResource(db, "bal")).toMatchObject({
      paidUntil: null,
      balance: {
        amount: 42.5,
        dailySpend: null,
        recordedAt: "2026-11-18T09:00:00.000Z",
        source: "xai",
      },
    });
  });

  it("принимает только ключ ресурса вида balance с валютой USD и без единицы GB", async () => {
    const current = new Date(T0);
    const db = openDb(":memory:");
    upsertResource(db, otherResource("srv", "server"));
    upsertResource(db, otherResource("sub", "subscription"));
    upsertResource(db, balanceResource("rub", { currency: "RUB" }));
    upsertResource(db, balanceResource("nocur", { currency: null }));
    upsertResource(
      db,
      balanceResource("gb", {
        balance: {
          amount: 10,
          dailySpend: null,
          recordedAt: "2026-11-17T10:00:00.000Z",
          source: "manual",
          unit: "GB",
        },
      }),
    );
    upsertResource(db, balanceResource("usd"));
    const app = await makeApp(db, () => current);

    const missing = await app.inject({
      method: "POST",
      url: "/ingest/balance",
      payload: balanceBody(),
    });
    expect(missing.statusCode).toBe(401);

    const wrong = await app.inject({
      method: "POST",
      url: "/ingest/balance",
      headers: { "x-pult-key": "wrong" },
      payload: balanceBody(),
    });
    expect(wrong.statusCode).toBe(401);

    for (const id of ["srv", "sub", "rub", "nocur", "gb"]) {
      const token = await createKey(app, id);
      const response = await app.inject({
        method: "POST",
        url: "/ingest/balance",
        headers: { "x-pult-key": token },
        payload: balanceBody(),
      });
      expect(response.statusCode, id).toBe(403);
      if (id === "gb") {
        expect(getResource(db, id)?.balance, id).toEqual({
          amount: 10,
          dailySpend: null,
          recordedAt: "2026-11-17T10:00:00.000Z",
          source: "manual",
          unit: "GB",
        });
      } else {
        expect(getResource(db, id)?.balance, id).toBeUndefined();
      }
    }

    const first = await createKey(app, "usd");
    await createKey(app, "usd");
    const revoked = await app.inject({
      method: "POST",
      url: "/ingest/balance",
      headers: { "x-pult-key": first },
      payload: balanceBody(),
    });
    expect(revoked.statusCode).toBe(401);
    expect(getResource(db, "usd")?.balance).toBeUndefined();

    const valid = await createKey(app, "usd");
    const ok = await app.inject({
      method: "POST",
      url: "/ingest/balance",
      headers: { "x-pult-key": valid },
      payload: balanceBody(),
    });
    expect(ok.statusCode).toBe(200);
    expect(getResource(db, "usd")?.balance?.amount).toBe(42.5);
  });

  it("старый замер не затирает новый, будущий получает время сервера, повтор не меняет остаток", async () => {
    let current = new Date(T0);
    const db = openDb(":memory:");
    upsertResource(db, balanceResource("bal"));
    const app = await makeApp(db, () => current);
    const token = await createKey(app, "bal");

    const first = await app.inject({
      method: "POST",
      url: "/ingest/balance",
      headers: { "x-pult-key": token },
      payload: balanceBody({ balance: 10, measuredAt: "2026-11-18T09:00:00.000Z" }),
    });
    expect(first.statusCode).toBe(200);

    const tooFrequent = await app.inject({
      method: "POST",
      url: "/ingest/balance",
      headers: { "x-pult-key": token },
      payload: balanceBody({ balance: 11, measuredAt: "2026-11-18T09:05:00.000Z" }),
    });
    expect(tooFrequent.statusCode).toBe(429);
    expect(getResource(db, "bal")?.balance?.amount).toBe(10);

    current = new Date(current.getTime() + INGEST_MIN_INTERVAL_MS);
    const newer = await app.inject({
      method: "POST",
      url: "/ingest/balance",
      headers: { "x-pult-key": token },
      payload: balanceBody({ balance: 20, measuredAt: "2026-11-18T09:05:00.000Z" }),
    });
    expect(newer.statusCode).toBe(200);
    expect(getResource(db, "bal")?.balance).toMatchObject({
      amount: 20,
      recordedAt: "2026-11-18T09:05:00.000Z",
    });

    current = new Date(current.getTime() + INGEST_MIN_INTERVAL_MS);
    const older = await app.inject({
      method: "POST",
      url: "/ingest/balance",
      headers: { "x-pult-key": token },
      payload: balanceBody({ balance: 999, measuredAt: "2026-11-18T09:01:00.000Z" }),
    });
    expect(older.statusCode).toBe(409);
    expect(getResource(db, "bal")?.balance).toMatchObject({
      amount: 20,
      recordedAt: "2026-11-18T09:05:00.000Z",
    });

    const repeat = await app.inject({
      method: "POST",
      url: "/ingest/balance",
      headers: { "x-pult-key": token },
      payload: balanceBody({ balance: 777, measuredAt: "2026-11-18T09:05:00.000Z" }),
    });
    expect(repeat.statusCode).toBe(200);
    expect(repeat.json()).toMatchObject({ ok: true, unchanged: true });
    expect(getResource(db, "bal")?.balance?.amount).toBe(20);

    current = new Date(current.getTime() + INGEST_MIN_INTERVAL_MS);
    const future = await app.inject({
      method: "POST",
      url: "/ingest/balance",
      headers: { "x-pult-key": token },
      payload: balanceBody({ balance: 30, measuredAt: "2099-01-01T00:00:00.000Z" }),
    });
    expect(future.statusCode).toBe(400);
    expect(future.json()).toMatchObject({ error: "future_balance" });
    expect(getResource(db, "bal")?.balance).toMatchObject({
      amount: 20,
      recordedAt: "2026-11-18T09:05:00.000Z",
    });

    const serverTime = current.toISOString();
    const nearFuture = new Date(current.getTime() + 4 * 60_000).toISOString();
    const withinTolerance = await app.inject({
      method: "POST",
      url: "/ingest/balance",
      headers: { "x-pult-key": token },
      payload: balanceBody({ balance: 35, measuredAt: nearFuture }),
    });
    expect(withinTolerance.statusCode).toBe(200);
    expect(getResource(db, "bal")?.balance).toMatchObject({
      amount: 35,
      recordedAt: serverTime,
    });
  });

  it("замер для баланса с включённым опрашиваемым подключением отклоняется и не меняет остаток", async () => {
    const current = new Date(T0);
    const db = openDb(":memory:");
    upsertResource(
      db,
      balanceResource("bal", {
        balance: {
          amount: 55,
          dailySpend: null,
          recordedAt: "2026-11-18T09:30:00.000Z",
          source: "openrouter",
        },
      }),
    );
    const app = await makeApp(db, () => current);
    const token = await createKey(app, "bal");
    db.raw
      .prepare(
        "INSERT INTO connections (service, resource_id, secret, updated_at) VALUES (?, ?, ?, ?)",
      )
      .run("openrouter", "bal", "ciphertext", T0.toISOString());

    const response = await app.inject({
      method: "POST",
      url: "/ingest/balance",
      headers: { "x-pult-key": token },
      payload: balanceBody({
        balance: 99,
        measuredAt: "2026-11-18T09:50:00.000Z",
      }),
    });
    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({ error: "connection_enabled" });
    expect(getResource(db, "bal")?.balance).toEqual({
      amount: 55,
      dailySpend: null,
      recordedAt: "2026-11-18T09:30:00.000Z",
      source: "openrouter",
    });
  });

  it("ограничения полей, размера и частоты как у /ingest", async () => {
    const current = new Date(T0);
    const db = openDb(":memory:");
    upsertResource(db, balanceResource("bal"));
    const app = await makeApp(db, () => current);
    const token = await createKey(app, "bal");

    for (const payload of [
      { balance: -1, measuredAt: "2026-11-18T09:00:00.000Z" },
      { balance: 1, measuredAt: "не дата" },
      { balance: 1 },
      { measuredAt: "2026-11-18T09:00:00.000Z" },
      { balance: "10", measuredAt: "2026-11-18T09:00:00.000Z" },
    ]) {
      const response = await app.inject({
        method: "POST",
        url: "/ingest/balance",
        headers: { "x-pult-key": token },
        payload,
      });
      expect(response.statusCode).toBe(400);
    }
    expect(getResource(db, "bal")?.balance).toBeUndefined();

    const big = await app.inject({
      method: "POST",
      url: "/ingest/balance",
      headers: { "x-pult-key": token },
      payload: { ...balanceBody(), padding: "x".repeat(INGEST_BODY_LIMIT + 1024) },
    });
    expect(big.statusCode).toBe(413);

    const ok = await app.inject({
      method: "POST",
      url: "/ingest/balance",
      headers: { "x-pult-key": token },
      payload: balanceBody(),
    });
    expect(ok.statusCode).toBe(200);
    const tooOften = await app.inject({
      method: "POST",
      url: "/ingest/balance",
      headers: { "x-pult-key": token },
      payload: balanceBody({ balance: 43, measuredAt: "2026-11-18T09:05:00.000Z" }),
    });
    expect(tooOften.statusCode).toBe(429);
  });

  it("ключ баланса из другого пространства не меняет чужой баланс", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pult-ingest-balance-space-"));
    dirs.push(dir);
    const legacyPath = join(dir, "pult.sqlite");
    const ownerDb = openDb(legacyPath);
    const hub = openHubDb(hubDbPath(legacyPath));
    const boot = bootstrapOwnerSpace({
      hub,
      legacyDb: ownerDb,
      ownerSub: "owner",
      now: T0,
    });
    const friend = createPerson(hub, {
      sub: "friend",
      name: "Friend",
      createdAt: T0.toISOString(),
    });
    const spaces = new Spaces({
      baseDir: dir,
      legacy: { spaceId: boot.person.spaceId, dbPath: legacyPath, db: ownerDb },
    });
    const dbA = spaces.open(friend.spaceId);
    const dbB = ownerDb;
    upsertResource(dbA, balanceResource("bal", { name: "A" }));
    upsertResource(dbB, balanceResource("bal", { name: "B" }));
    createSession(hub, {
      id: hashSessionKey("cookie-friend"),
      sub: "friend",
      name: "Friend",
      createdAt: new Date(T0.getTime() - 60_000).toISOString(),
      expiresAt: new Date(T0.getTime() + 30 * 86_400_000).toISOString(),
    });
    const app = await buildApp({
      db: ownerDb,
      hub,
      spaces,
      config: { version: "0.1.0", webDir: join(tmpdir(), "pult-ingest-balance-no-web"), ...AUTH },
      now: () => T0,
    });
    await app.ready();
    apps.push({
      close: async () => {
        await app.close();
        spaces.closeAll();
        hub.close();
        ownerDb.close();
      },
    });
    const issued = await app.inject({
      method: "POST",
      url: "/api/resources/bal/builder-key",
      headers: { cookie: "pult_session=cookie-friend", origin: ORIGIN },
    });
    expect(issued.statusCode).toBe(201);
    const token = (issued.json() as { token: string }).token;

    const response = await app.inject({
      method: "POST",
      url: "/ingest/balance",
      headers: { "x-pult-key": token },
      payload: balanceBody({ balance: 77 }),
    });
    expect(response.statusCode).toBe(200);
    expect(getResource(dbA, "bal")?.balance?.amount).toBe(77);
    expect(getResource(dbB, "bal")?.balance).toBeUndefined();
  });
});
