import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resourceSchema } from "../contract/index.js";
import { getResource, upsertResource } from "./resources.repo.js";
import { buildApp, openDb } from "./app.js";
import { hashSessionKey } from "./auth.js";
import { createSession } from "./sessions.repo.js";

const AUTH = {
  ownerSub: "owner",
  oidcIssuer: "https://taskless.ru/api",
  oidcClientId: "tl_client",
  oidcClientSecret: "tlsec_secret",
  publicUrl: "http://127.0.0.1:3030",
};

const apps: Array<{ close(): Promise<unknown> }> = [];
const dirs: string[] = [];

afterEach(async () => {
  for (const app of apps.splice(0)) await app.close().catch(() => {});
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function webFixture(): string {
  const dir = mkdtempSync(join(tmpdir(), "pult-web-"));
  dirs.push(dir);
  mkdirSync(join(dir, "assets"));
  writeFileSync(join(dir, "index.html"), "<!doctype html><div id=\"root\"></div><script src=\"/assets/app.js\"></script>");
  writeFileSync(join(dir, "assets", "app.js"), "console.log('pult');");
  return dir;
}

describe("server/app", () => {
  it("GET /healthz отвечает 200 { ok: true, version } на базе в памяти", async () => {
    const db = openDb(":memory:");
    const app = await buildApp({
      db,
      config: { version: "1.2.3", webDir: webFixture(), ...AUTH },
      now: () => new Date("2026-11-18T10:00:00Z"),
    });
    apps.push(app);

    const response = await app.inject({ method: "GET", url: "/healthz" });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ ok: true, version: "1.2.3" });
    expect(app.pultNow().toISOString()).toBe("2026-11-18T10:00:00.000Z");
  });

  it("GET /healthz отвечает 503, если база недоступна", async () => {
    const db = openDb(":memory:");
    db.close();
    const app = await buildApp({ db, config: { version: "1.2.3", webDir: webFixture(), ...AUTH } });
    apps.push(app);

    const response = await app.inject({ method: "GET", url: "/healthz" });
    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({ ok: false, version: "1.2.3" });
  });

  it("отдаёт собранную статику веба: / и ассеты", async () => {
    const db = openDb(":memory:");
    const webDir = webFixture();
    const app = await buildApp({ db, config: { version: "9.9.9", webDir, ...AUTH } });
    apps.push(app);

    const index = await app.inject({ method: "GET", url: "/" });
    expect(index.statusCode).toBe(200);
    expect(index.headers["content-type"]).toContain("text/html");
    expect(index.body).toContain('<div id="root">');

    const asset = await app.inject({ method: "GET", url: "/assets/app.js" });
    expect(asset.statusCode).toBe(200);
    expect(asset.body).toContain("pult");
  });

  it("прямые адреса видов и входа отдают index.html, а /api и ассеты — нет", async () => {
    const db = openDb(":memory:");
    const webDir = webFixture();
    const app = await buildApp({ db, config: { version: "9.9.9", webDir, ...AUTH } });
    apps.push(app);

    for (const route of [
      "/",
      "/links",
      "/calendar",
      "/calendar/2026-11",
      "/calendar/2027-01",
      "/resources",
      "/login",
    ]) {
      const response = await app.inject({ method: "GET", url: route });
      expect(response.statusCode, route).toBe(200);
      expect(response.body, route).toContain('<div id="root">');
    }

    const api = await app.inject({ method: "GET", url: "/api/state" });
    expect(api.statusCode).toBe(401);
    for (const route of [
      "/api/unknown",
      "/auth/unknown",
      "/assets/missing.js",
      "/calendar/2026-13",
      "/calendar/abc",
    ]) {
      const response = await app.inject({ method: "GET", url: route });
      expect(response.statusCode, route).toBe(404);
      expect(response.body, route).not.toContain('<div id="root">');
    }
  });

  it("прямой адрес приглашения отдаёт index.html, а с действующей сессией — 302 на /", async () => {
    const db = openDb(":memory:");
    const webDir = webFixture();
    const app = await buildApp({
      db,
      config: { version: "9.9.9", webDir, ...AUTH },
      now: () => new Date("2026-11-18T10:00:00Z"),
    });
    apps.push(app);

    const guest = await app.inject({ method: "GET", url: "/invite/abc_DEF-123" });
    expect(guest.statusCode).toBe(200);
    expect(guest.body).toContain('<div id="root">');

    const stale = await app.inject({
      method: "GET",
      url: "/invite/abc_DEF-123",
      headers: { cookie: "pult_session=expired-or-unknown" },
    });
    expect(stale.statusCode).toBe(200);
    expect(stale.body).toContain('<div id="root">');

    const key = "invite-session-key";
    createSession(app.pultHub, {
      id: hashSessionKey(key),
      sub: AUTH.ownerSub,
      name: "Илья",
      createdAt: new Date("2026-11-18T09:00:00Z").toISOString(),
      expiresAt: new Date("2026-12-18T09:00:00Z").toISOString(),
    });
    const signedIn = await app.inject({
      method: "GET",
      url: "/invite/abc_DEF-123",
      headers: { cookie: `pult_session=${key}` },
    });
    expect(signedIn.statusCode).toBe(302);
    expect(signedIn.headers.location).toBe("/");
  });

  it("без собранного веба / отвечает 503 с объяснением, а healthz жив", async () => {
    const db = openDb(":memory:");
    const app = await buildApp({
      db,
      config: { version: "1.0.0", webDir: join(tmpdir(), "pult-missing-web-dir"), ...AUTH },
    });
    apps.push(app);

    const index = await app.inject({ method: "GET", url: "/" });
    expect(index.statusCode).toBe(503);
    expect(index.body).toContain("Веб ещё не собран");

    const health = await app.inject({ method: "GET", url: "/healthz" });
    expect(health.statusCode).toBe(200);
  });

  it("опрос лимитов стартует на onReady и обновляет баланс Timeweb", async () => {
    const db = openDb(":memory:");
    upsertResource(
      db,
      resourceSchema.parse({
        id: "tw",
        kind: "balance",
        name: "Timeweb Cloud",
        price: null,
        currency: "RUB",
        period: null,
        paidUntil: null,
        payment: "manual",
        ownership: "own",
      }),
    );
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          finances: { balance: 4450, currency: "RUB", hourly_cost: 12, hourly_fee: 12 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    const app = await buildApp({
      db,
      config: { version: "1.0.0", webDir: join(tmpdir(), "pult-missing-web-dir"), ...AUTH },
      now: () => new Date("2026-11-18T07:00:00.000Z"),
      limits: {
        env: { TIMEWEB_CLOUD_TOKEN: "tw-token" },
        fetch: fetchMock as unknown as typeof fetch,
        logger: { warn: vi.fn() },
      },
    });
    apps.push(app);
    await app.ready();
    await vi.waitFor(() => {
      expect(getResource(db, "tw")?.balance?.amount).toBe(4450);
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(getResource(db, "tw")?.paidUntil).toBe("2026-12-03");
    await app.close();
  });

  it("app.close останавливает таймер опроса лимитов: после закрытия новых запросов нет", async () => {
    vi.useFakeTimers();
    try {
      const db = openDb(":memory:");
      upsertResource(
        db,
        resourceSchema.parse({
          id: "tw",
          kind: "balance",
          name: "Timeweb Cloud",
          price: null,
          currency: "RUB",
          period: null,
          paidUntil: null,
          payment: "manual",
          ownership: "own",
        }),
      );
      let firstCallResolve!: () => void;
      const firstCall = new Promise<void>((resolve) => {
        firstCallResolve = resolve;
      });
      const fetchMock = vi.fn(async () => {
        firstCallResolve();
        return new Response(
          JSON.stringify({
            finances: { balance: 4450, currency: "RUB", hourly_cost: 12, hourly_fee: 12 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      });
      const app = await buildApp({
        db,
        config: { version: "1.0.0", webDir: join(tmpdir(), "pult-missing-web-dir"), ...AUTH },
        now: () => new Date("2026-11-18T07:00:00.000Z"),
        limits: {
          env: { TIMEWEB_CLOUD_TOKEN: "tw-token" },
          fetch: fetchMock as unknown as typeof fetch,
          intervalMs: 60_000,
          logger: { warn: vi.fn() },
        },
      });
      apps.push(app);
      await app.ready();
      await firstCall;
      await app.close();
      expect(fetchMock).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("принимает голый DatabaseSync и Date в now, закрывает базу на app.close", async () => {
    const raw = new DatabaseSync(":memory:");
    const fixed = new Date("2026-11-18T10:00:00Z");
    const app = await buildApp({
      db: raw,
      config: { version: "0.1.0", webDir: webFixture(), ...AUTH },
      now: fixed,
    });

    expect(app.pultNow()).toBe(fixed);
    const health = await app.inject({ method: "GET", url: "/healthz" });
    expect(health.json()).toEqual({ ok: true, version: "0.1.0" });

    await app.close();
    expect(() => raw.prepare("SELECT 1").get()).toThrow();
  });
});
