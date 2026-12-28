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
  mkdirSync(join(dir, "landing"));
  writeFileSync(join(dir, "index.html"), "<!doctype html><div id=\"root\"></div><script src=\"/assets/app.js\"></script>");
  writeFileSync(join(dir, "assets", "app.js"), "console.log('pult');");
  writeFileSync(
    join(dir, "landing", "index.html"),
    '<!doctype html><html lang="ru"><body><div id="landing-ru"></div>' +
      '<a class="pill main lg" href="#invite">Попросить приглашение</a>' +
      '<a class="pill main lg" href="#invite" id="ask">Попросить приглашение</a></body></html>',
  );
  writeFileSync(
    join(dir, "landing", "en.html"),
    '<!doctype html><html lang="en"><body><div id="landing-en"></div>' +
      '<a class="pill main lg" href="#invite">Ask for an invite</a>' +
      '<a class="pill main lg" href="#invite" id="ask">Ask for an invite</a></body></html>',
  );
  writeFileSync(join(dir, "landing", "land.css"), "body{margin:0}");
  writeFileSync(join(dir, "landing", "land.js"), "console.log('landing');");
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

  it("отдаёт собранную статику веба: /login и ассеты", async () => {
    const db = openDb(":memory:");
    const webDir = webFixture();
    const app = await buildApp({ db, config: { version: "9.9.9", webDir, ...AUTH } });
    apps.push(app);

    const index = await app.inject({ method: "GET", url: "/login" });
    expect(index.statusCode).toBe(200);
    expect(index.headers["content-type"]).toContain("text/html");
    expect(index.body).toContain('<div id="root">');

    const asset = await app.inject({ method: "GET", url: "/assets/app.js" });
    expect(asset.statusCode).toBe(200);
    expect(asset.body).toContain("pult");
  });

  it("GET / без сессии отдаёт лендинг, с живой сессией — приложение, оба с no-store", async () => {
    const db = openDb(":memory:");
    const webDir = webFixture();
    const now = () => new Date("2026-11-18T10:00:00Z");
    const app = await buildApp({
      db,
      config: { version: "9.9.9", webDir, ...AUTH },
      now,
    });
    apps.push(app);

    const guest = await app.inject({ method: "GET", url: "/" });
    expect(guest.statusCode).toBe(200);
    expect(guest.body).toContain('id="landing-ru"');
    expect(guest.body).not.toContain('<div id="root">');
    expect(guest.headers["cache-control"]).toBe("no-store");
    expect(guest.headers.vary).toContain("Accept-Language");
    expect(guest.headers.vary).toContain("Cookie");

    const stale = await app.inject({
      method: "GET",
      url: "/",
      headers: { cookie: "pult_session=expired-or-unknown" },
    });
    expect(stale.body).toContain('id="landing-ru"');

    const key = "landing-session-key";
    createSession(app.pultHub, {
      id: hashSessionKey(key),
      sub: AUTH.ownerSub,
      name: "Илья",
      createdAt: new Date("2026-11-18T09:00:00Z").toISOString(),
      expiresAt: new Date("2026-12-18T09:00:00Z").toISOString(),
    });
    const signedIn = await app.inject({
      method: "GET",
      url: "/",
      headers: { cookie: `pult_session=${key}` },
    });
    expect(signedIn.statusCode).toBe(200);
    expect(signedIn.body).toContain('<div id="root">');
    expect(signedIn.body).not.toContain('id="landing-ru"');
    expect(signedIn.headers["cache-control"]).toBe("no-store");
  });

  it("GET / выбирает язык по Accept-Language, а /en и /ru всегда фиксированы", async () => {
    const db = openDb(":memory:");
    const webDir = webFixture();
    const app = await buildApp({ db, config: { version: "9.9.9", webDir, ...AUTH } });
    apps.push(app);

    for (const [header, expected] of [
      ["ru", "ru"],
      ["en-US,en;q=0.9", "en"],
      ["de", "en"],
      [undefined, "ru"],
    ] as const) {
      const response = await app.inject({
        method: "GET",
        url: "/",
        ...(header === undefined ? {} : { headers: { "accept-language": header } }),
      });
      expect(response.statusCode, String(header)).toBe(200);
      expect(response.body, String(header)).toContain(`id="landing-${expected}"`);
    }

    const en = await app.inject({
      method: "GET",
      url: "/en",
      headers: { "accept-language": "ru" },
    });
    expect(en.body).toContain('id="landing-en"');

    const ru = await app.inject({
      method: "GET",
      url: "/ru",
      headers: { "accept-language": "en-US,en;q=0.9" },
    });
    expect(ru.body).toContain('id="landing-ru"');
  });

  it("кнопки приглашения: без настройки их нет, https-адрес подставляется в обе, javascript: не отдаётся", async () => {
    const db = openDb(":memory:");
    const webDir = webFixture();
    const absent = await buildApp({ db, config: { version: "9.9.9", webDir, ...AUTH } });
    apps.push(absent);
    for (const url of ["/", "/en"]) {
      const page = await absent.inject({ method: "GET", url });
      expect(page.statusCode, url).toBe(200);
      expect(page.body, url).not.toContain('href="#invite"');
      expect(page.body, url).not.toContain("Попросить приглашение");
      expect(page.body, url).not.toContain("Ask for an invite");
    }

    const db2 = openDb(":memory:");
    const withUrl = await buildApp({
      db: db2,
      config: {
        version: "9.9.9",
        webDir,
        ...AUTH,
        inviteContactUrl: "https://t.me/pult_contact",
      },
    });
    apps.push(withUrl);
    const ru = await withUrl.inject({ method: "GET", url: "/" });
    expect(ru.body.match(/href="https:\/\/t\.me\/pult_contact"/g)).toHaveLength(2);
    expect(ru.body).not.toContain('href="#invite"');
    const en = await withUrl.inject({ method: "GET", url: "/en" });
    expect(en.body.match(/href="https:\/\/t\.me\/pult_contact"/g)).toHaveLength(2);

    const db3 = openDb(":memory:");
    const bad = await buildApp({
      db: db3,
      config: {
        version: "9.9.9",
        webDir,
        ...AUTH,
        inviteContactUrl: "javascript:alert(1)",
      },
    });
    apps.push(bad);
    const badPage = await bad.inject({ method: "GET", url: "/" });
    expect(badPage.statusCode).toBe(200);
    expect(badPage.body).not.toContain("javascript:");
    expect(badPage.body).not.toContain('href="#invite"');
    expect(badPage.body).not.toContain("Попросить приглашение");
  });

  it("сырые HTML-шаблоны лендинга не отдаются статикой, а land.css/land.js — отдаются", async () => {
    const webDir = webFixture();
    const absent = await buildApp({
      db: openDb(":memory:"),
      config: { version: "9.9.9", webDir, ...AUTH },
    });
    apps.push(absent);
    for (const url of [
      "/landing",
      "/landing/",
      "/landing/index.html",
      "/landing/en.html",
      "/landing/%69ndex.html",
    ]) {
      const page = await absent.inject({ method: "GET", url });
      expect(page.statusCode, url).toBe(404);
      expect(page.body, url).not.toContain('href="#invite"');
      expect(page.body, url).not.toContain("Попросить приглашение");
      expect(page.body, url).not.toContain('id="landing-');
    }
    for (const url of ["/landing/land.css", "/landing/land.js"]) {
      const asset = await absent.inject({ method: "GET", url });
      expect(asset.statusCode, url).toBe(200);
    }

    const configured = await buildApp({
      db: openDb(":memory:"),
      config: {
        version: "9.9.9",
        webDir,
        ...AUTH,
        inviteContactUrl: "https://t.me/pult_contact",
      },
    });
    apps.push(configured);
    for (const url of ["/landing/", "/landing/index.html", "/landing/en.html"]) {
      const page = await configured.inject({ method: "GET", url });
      expect(page.statusCode, url).toBe(404);
      expect(page.body, url).not.toContain('href="#invite"');
      expect(page.body, url).not.toContain("t.me/pult_contact");
    }
  });

  it("URL приглашения с $ не ломает подстановку ($&, $', $`, $$)", async () => {
    const db = openDb(":memory:");
    const webDir = webFixture();
    const app = await buildApp({
      db,
      config: {
        version: "9.9.9",
        webDir,
        ...AUTH,
        inviteContactUrl: "https://t.me/pult?x=$&$'$`$$",
      },
    });
    apps.push(app);

    const expectedHref = 'href="https://t.me/pult?x=$&amp;$\'$`$$"';
    for (const url of ["/", "/en"]) {
      const page = await app.inject({ method: "GET", url });
      expect(page.statusCode, url).toBe(200);
      expect(page.body.split(expectedHref), url).toHaveLength(3);
      expect(page.body, url).not.toContain('href="#invite"');
      expect(page.body, url).toContain("</body></html>");
    }
  });

  it("прямые адреса видов и входа отдают index.html, а /api и ассеты — нет", async () => {
    const db = openDb(":memory:");
    const webDir = webFixture();
    const app = await buildApp({ db, config: { version: "9.9.9", webDir, ...AUTH } });
    apps.push(app);

    for (const route of [
      "/links",
      "/calendar",
      "/calendar/2026-11",
      "/calendar/2027-01",
      "/load",
      "/resources",
      "/login",
    ]) {
      const response = await app.inject({ method: "GET", url: route });
      expect(response.statusCode, route).toBe(200);
      expect(response.body, route).toContain('<div id="root">');
      expect(response.headers["cache-control"], route).toBe("no-store");
    }
    const asset = await app.inject({ method: "GET", url: "/assets/app.js" });
    expect(asset.statusCode).toBe(200);
    expect(asset.headers["cache-control"]).toBe("public, max-age=31536000, immutable");
    const landingCss = await app.inject({ method: "GET", url: "/landing/land.css" });
    expect(landingCss.headers["cache-control"]).not.toContain("immutable");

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
    expect(guest.headers["cache-control"]).toBe("no-store");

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
