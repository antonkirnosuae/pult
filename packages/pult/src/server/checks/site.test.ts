import { execFileSync } from "node:child_process";
import https from "node:https";
import http from "node:http";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resourceSchema, type Resource } from "../../contract/index.js";
import { openDb } from "../db.js";
import { getResource, upsertResource } from "../resources.repo.js";
import { getCheck, listChecks, listIncidents } from "../telemetry.repo.js";
import { isBlockedAddress } from "../safeFetch.js";
import { probeSite, type SiteProbeOptions, type SiteProbeResult } from "./site-probe.js";
import { ChecksRunner } from "./runner.js";

/** Тесты поднимают сервер на loopback — разрешаем только его, остальное строго. */
const allowLocal = (address: string): boolean =>
  address === "127.0.0.1" || !isBlockedAddress(address);

function probeLocal(url: string, options: SiteProbeOptions = {}): Promise<SiteProbeResult> {
  return probeSite(url, { ...options, checkAddress: allowLocal });
}

const servers: Array<http.Server | https.Server> = [];
const dirs: string[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function listen(server: http.Server | https.Server): Promise<string> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  servers.push(server);
  const port = (server.address() as AddressInfo).port;
  return `http://127.0.0.1:${port}`;
}

async function listenHttps(server: https.Server): Promise<string> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  servers.push(server);
  const port = (server.address() as AddressInfo).port;
  return `https://127.0.0.1:${port}`;
}

function siteResource(id: string, siteUrl: string): Resource {
  return resourceSchema.parse({
    id,
    kind: "domain",
    name: id,
    siteUrl,
    price: null,
    currency: null,
    period: null,
    paidUntil: "2027-11-01",
    payment: "auto",
    ownership: "own",
  });
}

describe("checks/site: свои и чужие ответы", () => {
  it("местный сервер: две неудачи — происшествия нет, третья открывает одно, первая удача закрывает; 503 — неудача, 401 — удача", async () => {
    const codes = [503, 503, 503, 401];
    let index = 0;
    let hits = 0;
    const server = http.createServer((_request, response) => {
      hits += 1;
      const code = codes[Math.min(index, codes.length - 1)]!;
      index += 1;
      response.writeHead(code);
      response.end("ответ");
    });
    const url = await listen(server);

    const db = openDb(":memory:");
    const resource = siteResource("site-1", `${url}/`);
    upsertResource(db, resource);
    let clock = new Date("2026-12-26T10:00:00.000Z");
    const runner = new ChecksRunner({
      db,
      now: () => clock,
      siteTimeoutMs: 2000,
      probeSite: (url, { timeoutMs }) => probeSite(url, { timeoutMs, checkAddress: allowLocal }),
    });
    const run = async () => {
      const outcome = await runner.checkSite(getResource(db, "site-1")!);
      clock = new Date(clock.getTime() + 60_000);
      return outcome;
    };
    const activeSiteIncidents = () =>
      listIncidents(db).filter((incident) => incident.kind === "site" && incident.endedAt === null);

    const first = await run();
    expect(first).toMatchObject({
      skipped: false,
      ok: false,
      status: 503,
      failures: 1,
      incidentOpened: false,
    });
    expect(activeSiteIncidents()).toHaveLength(0);
    const check1 = listChecks(db)[0]!;
    expect(check1.consecutiveFailures).toBe(1);
    expect(check1.lastError).toContain("503");
    expect(check1.lastSuccessAt).toBeNull();
    expect(check1.checkedAt).toBe("2026-12-26T10:00:00.000Z");

    const second = await run();
    expect(second).toMatchObject({ ok: false, failures: 2, incidentOpened: false });
    expect(activeSiteIncidents()).toHaveLength(0);

    const third = await run();
    expect(third).toMatchObject({ ok: false, failures: 3, incidentOpened: true });
    const opened = activeSiteIncidents();
    expect(opened).toHaveLength(1);
    expect(opened[0]).toMatchObject({
      kind: "site",
      resourceId: "site-1",
      title: "Сайт site-1 не отвечает",
      startedAt: "2026-12-26T10:02:00.000Z",
      endedAt: null,
    });

    const fourth = await run();
    expect(fourth).toMatchObject({
      skipped: false,
      ok: true,
      status: 401,
      incidentClosed: true,
    });
    expect(activeSiteIncidents()).toHaveLength(0);
    const closed = listIncidents(db)[0]!;
    expect(closed.endedAt).toBe("2026-12-26T10:03:00.000Z");
    const check4 = getCheck(db, check1.id)!;
    expect(check4.lastSuccessAt).toBe("2026-12-26T10:03:00.000Z");
    expect(check4.consecutiveFailures ?? 0).toBe(0);
    expect(hits).toBe(4);
    expect(getResource(db, "site-1")?.paidUntil).toBe("2027-11-01");
    db.close();
  });

  it("503 — неудача; 401, 403 и переадресация — удача", async () => {
    const server = http.createServer((request, response) => {
      const path = request.url ?? "/";
      if (path === "/503") {
        response.writeHead(503);
        response.end("нет");
      } else if (path === "/401") {
        response.writeHead(401);
        response.end("нет доступа");
      } else if (path === "/403") {
        response.writeHead(403);
        response.end("запрещено");
      } else if (path === "/302") {
        response.writeHead(302, { location: "/ok" });
        response.end();
      } else {
        response.writeHead(200);
        response.end("ok");
      }
    });
    const url = await listen(server);

    const bad = await probeLocal(`${url}/503`, { timeoutMs: 2000 });
    expect(bad).toMatchObject({ ok: false, status: 503, error: "HTTP 503" });
    const unauthorized = await probeLocal(`${url}/401`, { timeoutMs: 2000 });
    expect(unauthorized).toMatchObject({ ok: true, status: 401 });
    const forbidden = await probeLocal(`${url}/403`, { timeoutMs: 2000 });
    expect(forbidden).toMatchObject({ ok: true, status: 403 });
    const redirect = await probeLocal(`${url}/302`, { timeoutMs: 2000 });
    expect(redirect).toMatchObject({ ok: true, status: 200 });
    const ok = await probeLocal(`${url}/ok`, { timeoutMs: 2000 });
    expect(ok).toMatchObject({ ok: true, status: 200 });
  });

  it("ответ с заголовками и незакрывающимся телом не ждёт тело: 200 — удача, 503 — статус", async () => {
    const server = http.createServer((request, response) => {
      const path = request.url ?? "/";
      response.writeHead(path === "/503" ? 503 : 200, { "content-type": "text/event-stream" });
      response.write("поток");
      response.on("close", () => {});
    });
    const url = await listen(server);

    const started = Date.now();
    const ok = await probeLocal(`${url}/stream`, { timeoutMs: 1000 });
    expect(ok).toMatchObject({ ok: true, status: 200 });
    expect(Date.now() - started).toBeLessThan(500);

    const bad = await probeLocal(`${url}/503`, { timeoutMs: 1000 });
    expect(bad).toMatchObject({ ok: false, status: 503, error: "HTTP 503" });
  });

  it("таймаут 10 секунд (в тесте уменьшен) и обрыв соединения — неудача без исключения", async () => {
    const server = http.createServer((request, response) => {
      if ((request.url ?? "/") === "/drop") {
        request.socket.destroy();
        return;
      }
      // /hang: не отвечаем до таймаута проверки
      response.on("close", () => {});
    });
    const url = await listen(server);

    const started = Date.now();
    const timeout = await probeLocal(`${url}/hang`, { timeoutMs: 80 });
    expect(timeout.ok).toBe(false);
    expect(timeout.error).toMatch(/таймаут/);
    expect(Date.now() - started).toBeLessThan(2000);

    const drop = await probeLocal(`${url}/drop`, { timeoutMs: 2000 });
    expect(drop.ok).toBe(false);
    expect(drop.status).toBeNull();

    const invalid = await probeLocal("не адрес", { timeoutMs: 200 });
    expect(invalid.ok).toBe(false);
  });

  it("ошибка сертификата — неудача; валидный сертификат даёт срок из того же соединения", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pult-cert-"));
    dirs.push(dir);
    const keyPath = join(dir, "key.pem");
    const certPath = join(dir, "cert.pem");
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-keyout",
        keyPath,
        "-out",
        certPath,
        "-days",
        "1",
        "-subj",
        "/CN=localhost",
        "-addext",
        "subjectAltName=IP:127.0.0.1",
      ],
      { stdio: "ignore" },
    );
    const key = readFileSync(keyPath, "utf8");
    const cert = readFileSync(certPath, "utf8");
    const server = https.createServer({ key, cert }, (_request, response) => {
      response.writeHead(200);
      response.end("ok");
    });
    const url = await listenHttps(server);

    const untrusted = await probeLocal(url, { timeoutMs: 2000 });
    expect(untrusted.ok).toBe(false);
    expect(untrusted.status).toBeNull();
    expect(untrusted.error).toMatch(/self-signed|self signed/i);

    const trusted = await probeLocal(url, { timeoutMs: 2000, ca: cert });
    expect(trusted.ok).toBe(true);
    expect(trusted.status).toBe(200);
    expect(trusted.certificateExpiresAt).toBeTruthy();
    const expires = Date.parse(trusted.certificateExpiresAt!);
    expect(expires).toBeGreaterThan(Date.now());
    expect(expires).toBeLessThan(Date.now() + 3 * 86_400_000);

    // Тот же результат проверки сохраняет срок сертификата на проверке.
    const db = openDb(":memory:");
    upsertResource(db, siteResource("cert-site", "https://example.com/"));
    const runner = new ChecksRunner({
      db,
      now: () => new Date("2026-12-26T10:00:00.000Z"),
      probeSite: async () => ({
        ok: true,
        status: 200,
        certificateExpiresAt: "2027-01-05T10:00:00.000Z",
      }),
    });
    await runner.checkSite(getResource(db, "cert-site")!);
    expect(getCheck(db, listChecks(db)[0]!.id)?.certificateExpiresAt).toBe(
      "2027-01-05T10:00:00.000Z",
    );
    db.close();
  });

  it("успешный ответ без сертификата очищает прежний срок; ошибка сети его сохраняет", async () => {
    const db = openDb(":memory:");
    const resource = siteResource("cert-clear", "https://example.com/");
    upsertResource(db, resource);
    let result: SiteProbeResult = {
      ok: true,
      status: 200,
      certificateExpiresAt: "2027-01-05T10:00:00.000Z",
    };
    const runner = new ChecksRunner({
      db,
      now: () => new Date("2026-12-26T10:00:00.000Z"),
      probeSite: async () => result,
    });

    await runner.checkSite(resource);
    const id = listChecks(db)[0]!.id;
    expect(getCheck(db, id)?.certificateExpiresAt).toBe("2027-01-05T10:00:00.000Z");

    result = { ok: true, status: 200, certificateExpiresAt: null };
    await runner.checkSite(resource);
    expect(getCheck(db, id)?.certificateExpiresAt).toBeUndefined();

    result = { ok: true, status: 200, certificateExpiresAt: "2027-01-05T10:00:00.000Z" };
    await runner.checkSite(resource);
    result = { ok: false, status: null, error: "обрыв", certificateExpiresAt: null };
    await runner.checkSite(resource);
    expect(getCheck(db, id)?.certificateExpiresAt).toBe("2027-01-05T10:00:00.000Z");
    db.close();
  });

  it("адрес сменили на уже проверяемый: прежняя проверка ресурса не остаётся", async () => {
    const db = openDb(":memory:");
    const runner = new ChecksRunner({
      db,
      now: () => new Date("2026-12-26T10:00:00.000Z"),
      probeSite: async () => ({ ok: true, status: 200, certificateExpiresAt: null }),
    });
    const a = siteResource("site-a", "https://old.example/");
    upsertResource(db, a);
    upsertResource(db, siteResource("site-b", "https://shared.example/"));
    await runner.checkSite(a);
    await runner.checkSite(getResource(db, "site-b")!);
    expect(listChecks(db)).toHaveLength(2);

    const moved = { ...a, siteUrl: "https://shared.example/" };
    upsertResource(db, moved);
    await runner.checkSite(moved);
    expect(listChecks(db).map((check) => check.target)).toEqual(["https://shared.example/"]);
    db.close();
  });

  it("onError логирует адрес сайта без query", async () => {
    const db = openDb(":memory:");
    const resource = siteResource("log-site", "https://example.com/health?token=secret");
    upsertResource(db, resource);
    const contexts: string[] = [];
    const runner = new ChecksRunner({
      db,
      onError: (_error, context) => contexts.push(context),
    });
    runner.checkSite = async () => {
      throw new Error("бум");
    };
    await runner.tickSites();
    expect(contexts).toEqual(["site https://example.com/health"]);
    db.close();
  });

  it("повторный запуск проверки того же адреса, пока идёт прежняя, не стартует", async () => {
    let requests = 0;
    let releaseGate: (() => void) | undefined;
    let markStarted: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const server = http.createServer(async (_request, response) => {
      requests += 1;
      markStarted!();
      await gate;
      response.writeHead(200);
      response.end("ok");
    });
    const url = await listen(server);

    const db = openDb(":memory:");
    const resource = siteResource("lock-site", `${url}/`);
    upsertResource(db, resource);
    const runner = new ChecksRunner({
      db,
      siteTimeoutMs: 5000,
      probeSite: (url, { timeoutMs }) => probeSite(url, { timeoutMs, checkAddress: allowLocal }),
    });

    const firstPromise = runner.checkSite(resource);
    await started;
    const secondPromise = runner.checkSite(resource);
    let second;
    try {
      second = await Promise.race([
        secondPromise,
        new Promise<never>((_resolve, reject) => {
          const timer = setTimeout(() => reject(new Error("второй запуск не пропущен")), 250);
          timer.unref?.();
        }),
      ]);
    } finally {
      releaseGate!();
    }
    const first = await firstPromise;
    expect(second).toEqual({ skipped: true });
    expect(requests).toBe(1);
    expect(first).toMatchObject({ skipped: false, ok: true });
    expect(requests).toBe(1);
    db.close();
  });
});

describe("checks/site: адрес убрали у ресурса", () => {
  it("открытое происшествие закрывается, проверка удаляется, соседний сайт не тронут", async () => {
    const db = openDb(":memory:");
    const clock = new Date("2026-12-26T10:00:00.000Z");
    upsertResource(db, siteResource("gone", "https://gone.example/"));
    upsertResource(db, siteResource("stay", "https://stay.example/"));
    const runner = new ChecksRunner({
      db,
      now: () => clock,
      probeSite: async (): Promise<SiteProbeResult> => ({
        ok: false,
        status: 503,
        error: "HTTP 503",
        certificateExpiresAt: null,
      }),
    });
    const open = () =>
      listIncidents(db)
        .filter((incident) => incident.endedAt === null)
        .map((incident) => incident.resourceId)
        .sort();

    for (let i = 0; i < 3; i += 1) await runner.tickSites();
    expect(open()).toEqual(["gone", "stay"]);

    upsertResource(db, { ...getResource(db, "gone")!, siteUrl: null });
    await runner.tickSites();

    expect(open()).toEqual(["stay"]);
    expect(listChecks(db).map((check) => check.resourceId)).toEqual(["stay"]);
  });
});
