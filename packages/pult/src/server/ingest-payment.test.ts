import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resourceSchema, type Resource } from "../contract/index.js";
import { buildApp, openDb, type PultDb } from "./app.js";
import { hashSessionKey } from "./auth.js";
import {
  bootstrapOwnerSpace,
  createPerson,
  hubDbPath,
  openHubDb,
} from "./hub.js";
import { INGEST_BODY_LIMIT, INGEST_MIN_INTERVAL_MS } from "./ingest.js";
import { listPayments } from "./payments.repo.js";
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

function subscription(
  id: string,
  overrides: Partial<Resource> = {},
): Resource {
  return resourceSchema.parse({
    id,
    kind: "subscription",
    name: id,
    price: null,
    currency: null,
    period: "month",
    paidUntil: "2026-10-15",
    payment: "manual",
    ownership: "own",
    ...overrides,
  });
}

function server(id: string): Resource {
  return resourceSchema.parse({
    id,
    kind: "server",
    name: id,
    price: null,
    currency: null,
    period: "month",
    paidUntil: "2026-11-21",
    payment: "manual",
    ownership: "own",
  });
}

async function makeApp(db: PultDb, now: () => Date) {
  const app = await buildApp({
    db,
    config: { version: "0.1.0", webDir: join(tmpdir(), "pult-ingest-payment-no-web"), ...AUTH },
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

function paymentBody(overrides: Record<string, unknown> = {}) {
  return {
    amount: 1200,
    currency: "RUB",
    paidAt: "2026-11-18",
    ...overrides,
  };
}

describe("server/ingest/payment", () => {
  it("принятая оплата подписки пишет price, currency, срок по периоду и последнюю оплату", async () => {
    let current = new Date(T0);
    const db = openDb(":memory:");
    upsertResource(db, subscription("sub-month"));
    upsertResource(
      db,
      subscription("sub-year", { period: "year", paidUntil: "2026-01-01" }),
    );
    upsertResource(
      db,
      subscription("sub-none", { period: "none", paidUntil: "2026-12-01" }),
    );
    const app = await makeApp(db, () => current);

    const monthToken = await createKey(app, "sub-month");
    const month = await app.inject({
      method: "POST",
      url: "/ingest/payment",
      headers: { "x-pult-key": monthToken },
      payload: paymentBody({ extra: "лишнее поле" }),
    });
    expect(month.statusCode).toBe(200);
    expect(getResource(db, "sub-month")).toMatchObject({
      price: 1200,
      currency: "RUB",
      paidUntil: "2026-12-18",
      paymentDay: 18,
    });
    expect(listPayments(db, undefined).at(-1)).toMatchObject({
      resourceId: "sub-month",
      paidAt: "2026-11-18T00:00:00.000Z",
      fromPaidUntil: "2026-10-15",
      toPaidUntil: "2026-12-18",
      amount: 1200,
      source: "manual",
    });

    current = new Date(current.getTime() + INGEST_MIN_INTERVAL_MS);
    const yearToken = await createKey(app, "sub-year");
    const year = await app.inject({
      method: "POST",
      url: "/ingest/payment",
      headers: { authorization: `Bearer ${yearToken}` },
      payload: paymentBody({ amount: 500, currency: "USD" }),
    });
    expect(year.statusCode).toBe(200);
    expect(getResource(db, "sub-year")).toMatchObject({
      price: 500,
      currency: "USD",
      paidUntil: "2027-11-18",
    });

    current = new Date(current.getTime() + INGEST_MIN_INTERVAL_MS);
    const noneToken = await createKey(app, "sub-none");
    const none = await app.inject({
      method: "POST",
      url: "/ingest/payment",
      headers: { "x-pult-key": noneToken },
      payload: paymentBody({ amount: 75, currency: "EUR" }),
    });
    expect(none.statusCode).toBe(200);
    expect(getResource(db, "sub-none")).toMatchObject({
      price: 75,
      currency: "EUR",
      paidUntil: "2026-12-01",
    });

    current = new Date("2026-11-19T10:00:00.000Z");
    const explicitToken = await createKey(app, "sub-month");
    const explicit = await app.inject({
      method: "POST",
      url: "/ingest/payment",
      headers: { "x-pult-key": explicitToken },
      payload: paymentBody({ paidAt: "2026-11-19", paidUntil: "2027-01-31" }),
    });
    expect(explicit.statusCode).toBe(200);
    expect(getResource(db, "sub-month")?.paidUntil).toBe("2027-01-31");
  });

  it("без ключа, с отозванным ключом и с ключом сервера — отказ, данные не меняются", async () => {
    const current = new Date(T0);
    const db = openDb(":memory:");
    upsertResource(db, subscription("sub"));
    upsertResource(db, server("srv"));
    const app = await makeApp(db, () => current);

    const missing = await app.inject({
      method: "POST",
      url: "/ingest/payment",
      payload: paymentBody(),
    });
    expect(missing.statusCode).toBe(401);

    const wrong = await app.inject({
      method: "POST",
      url: "/ingest/payment",
      headers: { "x-pult-key": "wrong" },
      payload: paymentBody(),
    });
    expect(wrong.statusCode).toBe(401);

    const serverToken = await createKey(app, "srv");
    const serverKey = await app.inject({
      method: "POST",
      url: "/ingest/payment",
      headers: { "x-pult-key": serverToken },
      payload: paymentBody(),
    });
    expect(serverKey.statusCode).toBe(403);
    expect(getResource(db, "srv")).toMatchObject({ price: null, currency: null });

    const first = await createKey(app, "sub");
    await createKey(app, "sub");
    const revoked = await app.inject({
      method: "POST",
      url: "/ingest/payment",
      headers: { "x-pult-key": first },
      payload: paymentBody(),
    });
    expect(revoked.statusCode).toBe(401);
    expect(getResource(db, "sub")).toMatchObject({ price: null, currency: null, paidUntil: "2026-10-15" });
    expect(listPayments(db)).toEqual([]);
  });

  it("старая и будущая оплата не принимаются, повтор ничего не меняет, размер и частота ограничены", async () => {
    let current = new Date(T0);
    const db = openDb(":memory:");
    upsertResource(db, subscription("sub"));
    const app = await makeApp(db, () => current);
    const token = await createKey(app, "sub");

    const first = await app.inject({
      method: "POST",
      url: "/ingest/payment",
      headers: { "x-pult-key": token },
      payload: paymentBody({ paidAt: "2026-11-10", amount: 100 }),
    });
    expect(first.statusCode).toBe(200);
    expect(listPayments(db)).toHaveLength(1);
    expect(getResource(db, "sub")).toMatchObject({ price: 100, paidUntil: "2026-12-10" });

    current = new Date(current.getTime() + INGEST_MIN_INTERVAL_MS);

    const older = await app.inject({
      method: "POST",
      url: "/ingest/payment",
      headers: { "x-pult-key": token },
      payload: paymentBody({ paidAt: "2026-11-05", amount: 999 }),
    });
    expect(older.statusCode).toBe(409);
    expect(getResource(db, "sub")).toMatchObject({ price: 100, paidUntil: "2026-12-10" });
    expect(listPayments(db)).toHaveLength(1);

    const future = await app.inject({
      method: "POST",
      url: "/ingest/payment",
      headers: { "x-pult-key": token },
      payload: paymentBody({ paidAt: "2026-11-19", amount: 999 }),
    });
    expect(future.statusCode).toBe(400);
    expect(getResource(db, "sub")).toMatchObject({ price: 100, paidUntil: "2026-12-10" });
    expect(listPayments(db)).toHaveLength(1);

    const repeat = await app.inject({
      method: "POST",
      url: "/ingest/payment",
      headers: { "x-pult-key": token },
      payload: paymentBody({ paidAt: "2026-11-10", amount: 777 }),
    });
    expect(repeat.statusCode).toBe(200);
    expect(getResource(db, "sub")).toMatchObject({ price: 100, paidUntil: "2026-12-10" });
    expect(listPayments(db)).toHaveLength(1);

    const next = await app.inject({
      method: "POST",
      url: "/ingest/payment",
      headers: { "x-pult-key": token },
      payload: paymentBody({ paidAt: "2026-11-11", amount: 200 }),
    });
    expect(next.statusCode).toBe(200);
    expect(listPayments(db)).toHaveLength(2);

    const tooFrequent = await app.inject({
      method: "POST",
      url: "/ingest/payment",
      headers: { "x-pult-key": token },
      payload: paymentBody({ paidAt: "2026-11-12", amount: 300 }),
    });
    expect(tooFrequent.statusCode).toBe(429);
    expect(listPayments(db)).toHaveLength(2);

    current = new Date(current.getTime() + INGEST_MIN_INTERVAL_MS);
    const big = await app.inject({
      method: "POST",
      url: "/ingest/payment",
      headers: { "x-pult-key": token },
      payload: { ...paymentBody({ paidAt: "2026-11-12" }), padding: "x".repeat(INGEST_BODY_LIMIT + 1024) },
    });
    expect(big.statusCode).toBe(413);
    expect(listPayments(db)).toHaveLength(2);
  });

  it("ключ подписки из другого пространства не меняет чужую подписку", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pult-ingest-payment-space-"));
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
    upsertResource(dbA, subscription("sub", { name: "A" }));
    upsertResource(dbB, subscription("sub", { name: "B" }));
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
      config: { version: "0.1.0", webDir: join(tmpdir(), "pult-ingest-payment-no-web"), ...AUTH },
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
      url: "/api/resources/sub/builder-key",
      headers: { cookie: "pult_session=cookie-friend", origin: ORIGIN },
    });
    expect(issued.statusCode).toBe(201);
    const token = (issued.json() as { token: string }).token;

    const response = await app.inject({
      method: "POST",
      url: "/ingest/payment",
      headers: { "x-pult-key": token },
      payload: paymentBody({ amount: 150 }),
    });
    expect(response.statusCode).toBe(200);
    expect(getResource(dbA, "sub")).toMatchObject({
      price: 150,
      paidUntil: "2026-12-18",
    });
    expect(getResource(dbB, "sub")).toMatchObject({
      price: null,
      paidUntil: "2026-10-15",
    });
    expect(listPayments(dbB)).toEqual([]);
  });

  it("ручная правка суммы и срока подписки с ключом сборщика остаётся доступной", async () => {
    const db = openDb(":memory:");
    upsertResource(db, subscription("sub"));
    const app = await makeApp(db, () => new Date(T0));
    await createKey(app, "sub");

    const patched = await app.inject({
      method: "PATCH",
      url: "/api/resources/sub",
      headers: { origin: ORIGIN },
      payload: { price: 333, paidUntil: "2027-02-01" },
    });
    expect(patched.statusCode).toBe(200);
    expect(getResource(db, "sub")).toMatchObject({
      price: 333,
      paidUntil: "2027-02-01",
    });
  });
});
