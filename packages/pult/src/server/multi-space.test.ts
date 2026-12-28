import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resourceSchema, type Resource } from "../contract/index.js";
import {
  buildApp,
  hashBuilderToken,
  openDb,
  type AlertPayload,
  type PultDb,
} from "./app.js";
import { startAlertScheduler } from "./alerts.js";
import { listAlerts } from "./alerts.repo.js";
import type { AlertConfig } from "./alerts.config.js";
import { hashSessionKey } from "./auth.js";
import { MAX_CONCURRENT_NETWORK_CHECKS, startChecks } from "./checks/index.js";
import {
  bootstrapOwnerSpace,
  createPerson,
  findBuilderKeySpace,
  hubDbPath,
  openHubDb,
  type HubDb,
  type Person,
} from "./hub.js";
import { createLimitsPoller } from "./limits/index.js";
import { RECORDED_TIMEWEB } from "./limits/fixtures.js";
import { getResource, upsertResource } from "./resources.repo.js";
import { createSession } from "./sessions.repo.js";
import { getWebhookUrl, setWebhookUrl } from "./settings.repo.js";
import { Spaces } from "./spaces.js";
import {
  insertMeasurement,
  latestMeasurements,
  listChecks,
} from "./telemetry.repo.js";

const OWNER = "owner-sub";
const FRIEND_A = "friend-a-sub";
const FRIEND_B = "friend-b-sub";
const ORIGIN = "http://127.0.0.1:3030";
const NOW = new Date("2026-11-18T10:00:00.000Z");
const DAY_MS = 86_400_000;

const AUTH = {
  version: "0.1.0",
  webDir: join(tmpdir(), "pult-multi-no-web"),
  ownerSub: OWNER,
  oidcIssuer: "https://taskless.ru/api",
  oidcClientId: "tl_pult",
  oidcClientSecret: "",
  publicUrl: ORIGIN,
};

const dirs: string[] = [];
const closers: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const close of closers.splice(0).reverse()) {
    await close();
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function serverResource(id: string, name = id): Resource {
  return resourceSchema.parse({
    id,
    kind: "server",
    name,
    price: null,
    currency: null,
    period: "month",
    paidUntil: "2026-12-01",
    payment: "manual",
    ownership: "own",
  });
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

function balanceResource(id: string): Resource {
  return resourceSchema.parse({
    id,
    kind: "balance",
    name: "Timeweb Cloud",
    price: null,
    currency: "RUB",
    period: null,
    paidUntil: null,
    payment: "manual",
    ownership: "own",
  });
}

function measurement(resourceId: string, measuredAt: string, cpuPercent = 10) {
  return {
    id: `m-${resourceId}-${measuredAt}`,
    resourceId,
    measuredAt,
    cpuPercent,
    memoryUsedGb: 1,
    memoryTotalGb: 2,
    diskPercent: 20,
    containers: null,
    startedAt: null,
    rebootPending: false,
  };
}

function ingestPayload(cpuPercent = 10) {
  return {
    measurement: {
      cpuPercent,
      memoryUsedGb: 1.5,
      memoryTotalGb: 4,
      diskPercent: 40,
      containers: null,
      startedAt: "2026-11-17T00:00:00.000Z",
      rebootPending: false,
    },
  };
}

function recordingFetch(status = 204) {
  const calls: Array<{ url: string; payload: AlertPayload }> = [];
  const fn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const payload = JSON.parse(String(init?.body)) as AlertPayload;
    calls.push({ url, payload });
    return { status } as Response;
  }) as typeof fetch;
  return { calls, fn };
}

function addSession(hub: HubDb, sub: string, cookieKey: string): void {
  createSession(hub, {
    id: hashSessionKey(cookieKey),
    sub,
    name: sub,
    createdAt: new Date(NOW.getTime() - 60_000).toISOString(),
    expiresAt: new Date(NOW.getTime() + 30 * DAY_MS).toISOString(),
  });
}

type World = {
  dir: string;
  ownerDb: PultDb;
  hub: HubDb;
  spaces: Spaces;
  owner: Person;
  friendA: Person;
  friendB: Person;
  dbA: PultDb;
  dbB: PultDb;
};

function setupWorld(): World {
  const dir = mkdtempSync(join(tmpdir(), "pult-multi-"));
  dirs.push(dir);
  const legacyPath = join(dir, "pult.sqlite");
  const ownerDb = openDb(legacyPath);
  const hub = openHubDb(hubDbPath(legacyPath));
  const boot = bootstrapOwnerSpace({
    hub,
    legacyDb: ownerDb,
    ownerSub: OWNER,
    now: NOW,
  });
  const friendA = createPerson(hub, {
    sub: FRIEND_A,
    name: "Друг A",
    createdAt: NOW.toISOString(),
  });
  const friendB = createPerson(hub, {
    sub: FRIEND_B,
    name: "Друг B",
    createdAt: NOW.toISOString(),
  });
  const spaces = new Spaces({
    baseDir: dir,
    legacy: { spaceId: boot.person.spaceId, dbPath: legacyPath },
  });
  const dbA = spaces.open(friendA.spaceId);
  const dbB = spaces.open(friendB.spaceId);
  closers.push(() => {
    spaces.closeAll();
    hub.close();
    ownerDb.close();
  });
  return { dir, ownerDb, hub, spaces, owner: boot.person, friendA, friendB, dbA, dbB };
}

async function makeApp(world: World) {
  const app = await buildApp({
    db: world.ownerDb,
    hub: world.hub,
    spaces: world.spaces,
    config: AUTH,
    now: () => NOW,
  });
  await app.ready();
  closers.push(async () => {
    await app.close();
  });
  return app;
}

function cookie(key: string): Record<string, string> {
  return { cookie: `pult_session=${key}`, origin: ORIGIN };
}

async function issueKey(
  app: Awaited<ReturnType<typeof makeApp>>,
  cookieKey: string,
  resourceId = "srv",
): Promise<string> {
  const response = await app.inject({
    method: "POST",
    url: `/api/resources/${resourceId}/builder-key`,
    headers: cookie(cookieKey),
  });
  expect(response.statusCode).toBe(201);
  return (response.json() as { token: string }).token;
}

describe("server/multi-space: замеры, ключи и тревоги по всем пространствам", () => {
  it("критерий 1: два пространства с одинаковым id сервера — замер по ключу A только в A, новый ключ отзывает прежний и обновляет указатель", async () => {
    const world = setupWorld();
    upsertResource(world.dbA, serverResource("srv", "Сервер A"));
    upsertResource(world.dbB, serverResource("srv", "Сервер B"));
    addSession(world.hub, FRIEND_A, "cookie-a");
    addSession(world.hub, FRIEND_B, "cookie-b");
    const app = await makeApp(world);

    const tokenA1 = await issueKey(app, "cookie-a");
    const tokenB = await issueKey(app, "cookie-b");
    const tokenA2 = await issueKey(app, "cookie-a");

    expect(findBuilderKeySpace(world.hub, hashBuilderToken(tokenA1))).toBeNull();
    expect(findBuilderKeySpace(world.hub, hashBuilderToken(tokenA2))?.spaceId).toBe(
      world.friendA.spaceId,
    );
    expect(findBuilderKeySpace(world.hub, hashBuilderToken(tokenB))?.spaceId).toBe(
      world.friendB.spaceId,
    );

    const old = await app.inject({
      method: "POST",
      url: "/ingest",
      headers: { "x-pult-key": tokenA1 },
      payload: ingestPayload(11),
    });
    expect(old.statusCode).toBe(401);

    const fromA = await app.inject({
      method: "POST",
      url: "/ingest",
      headers: { "x-pult-key": tokenA2 },
      payload: ingestPayload(11),
    });
    expect(fromA.statusCode).toBe(200);
    expect(latestMeasurements(world.dbA)).toHaveLength(1);
    expect(latestMeasurements(world.dbA)[0]).toMatchObject({ resourceId: "srv", cpuPercent: 11 });
    expect(latestMeasurements(world.dbB)).toEqual([]);

    const fromB = await app.inject({
      method: "POST",
      url: "/ingest",
      headers: { "x-pult-key": tokenB },
      payload: ingestPayload(22),
    });
    expect(fromB.statusCode).toBe(200);
    expect(latestMeasurements(world.dbA)).toHaveLength(1);
    expect(latestMeasurements(world.dbA)[0]?.cpuPercent).toBe(11);
    expect(latestMeasurements(world.dbB)).toHaveLength(1);
    expect(latestMeasurements(world.dbB)[0]).toMatchObject({ resourceId: "srv", cpuPercent: 22 });
  });

  it("критерий 1: тревога пространства A уходит только на адрес A, адрес наружу не отдаётся", async () => {
    const world = setupWorld();
    upsertResource(world.dbA, serverResource("srv", "Сервер A"));
    upsertResource(world.dbB, serverResource("srv", "Сервер B"));
    insertMeasurement(world.dbA, measurement("srv", "2026-11-18T09:50:00.000Z"));
    insertMeasurement(world.dbB, measurement("srv", "2026-11-18T09:50:00.000Z"));
    addSession(world.hub, FRIEND_A, "cookie-a");
    addSession(world.hub, FRIEND_B, "cookie-b");
    const app = await makeApp(world);

    const urlA = "https://hooks-a.example/secret-a";
    const urlB = "https://hooks-b.example/secret-b";
    const setA = await app.inject({
      method: "PUT",
      url: "/api/settings",
      headers: cookie("cookie-a"),
      payload: { webhookUrl: urlA },
    });
    expect(setA.statusCode).toBe(200);
    expect(setA.json()).toMatchObject({ webhookConfigured: true });
    expect(setA.body).not.toContain(urlA);
    const setB = await app.inject({
      method: "PUT",
      url: "/api/settings",
      headers: cookie("cookie-b"),
      payload: { webhookUrl: urlB },
    });
    expect(setB.statusCode).toBe(200);
    expect(setB.body).not.toContain(urlB);
    expect(getWebhookUrl(world.dbA)).toBe(urlA);
    expect(getWebhookUrl(world.dbB)).toBe(urlB);

    const stateA = await app.inject({
      method: "GET",
      url: "/api/state",
      headers: cookie("cookie-a"),
    });
    expect(stateA.statusCode).toBe(200);
    expect(stateA.json().settings.webhookConfigured).toBe(true);
    expect(stateA.body).not.toContain(urlA);
    expect(stateA.body).not.toContain(urlB);

    const rec = recordingFetch();
    const config: AlertConfig = {
      webhookUrl: "https://owner-env.example/hook",
      publicUrl: "https://pult.example",
      smtp: null,
      mailTo: "owner@example.com",
    };
    const errors: string[] = [];
    const stop = startAlertScheduler({
      hub: world.hub,
      spaces: world.spaces,
      ownerSub: OWNER,
      config,
      overrides: { fetch: rec.fn },
      now: () => NOW,
      intervalMs: 10,
      onError: (message) => errors.push(message),
    });
    try {
      await vi.waitFor(() => {
        expect(rec.calls.some((call) => call.url === urlA)).toBe(true);
        expect(rec.calls.some((call) => call.url === urlB)).toBe(true);
      });
      expect(rec.calls.every((call) => call.url === urlA || call.url === urlB)).toBe(true);
      const callA = rec.calls.find((call) => call.url === urlA)!;
      expect(callA.payload.text).toContain("Сервер A");
      expect(callA.payload.text).not.toContain("Сервер B");
      const callB = rec.calls.find((call) => call.url === urlB)!;
      expect(callB.payload.text).toContain("Сервер B");
      expect(callB.payload.text).not.toContain("Сервер A");
    } finally {
      stop();
    }
    expect(listAlerts(world.dbA).filter((alert) => alert.status === "sent")).toHaveLength(1);
    expect(listAlerts(world.dbB).filter((alert) => alert.status === "sent")).toHaveLength(1);
    expect(errors).toEqual([]);
  });

  it("критерий 2: тревога пространства без своего адреса не уходит в PULT_WEBHOOK_URL и на почту владельца, видна на сайте, повторы не копятся", async () => {
    const world = setupWorld();
    upsertResource(world.dbA, serverResource("srv", "Сервер A"));
    insertMeasurement(world.dbA, measurement("srv", "2026-11-18T09:50:00.000Z"));
    addSession(world.hub, FRIEND_A, "cookie-a");
    const app = await makeApp(world);

    const ownerHook = "https://owner-env.example/secret-owner";
    const rec = recordingFetch(500);
    const mails: unknown[] = [];
    let clock = new Date(NOW);
    const config: AlertConfig = {
      webhookUrl: ownerHook,
      publicUrl: "https://pult.example",
      smtp: null,
      mailTo: "owner@example.com",
    };
    const stop = startAlertScheduler({
      hub: world.hub,
      spaces: world.spaces,
      ownerSub: OWNER,
      config,
      overrides: {
        fetch: rec.fn,
        mailer: async (mail) => {
          mails.push(mail);
        },
      },
      now: () => clock,
      intervalMs: 10,
      onError: () => {},
    });
    try {
      await vi.waitFor(() => {
        expect(listAlerts(world.dbA)).toHaveLength(1);
        expect(listAlerts(world.dbA)[0]?.status).toBe("skipped");
      });
      clock = new Date(NOW.getTime() + 10 * 60_000);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(rec.calls).toEqual([]);
      expect(mails).toEqual([]);
      const alerts = listAlerts(world.dbA);
      expect(alerts).toHaveLength(1);
      expect(alerts[0]).toMatchObject({
        status: "skipped",
        attempts: 0,
        nextAttemptAt: null,
      });
      expect(alerts[0]?.lastError).toBeNull();
    } finally {
      stop();
    }

    const site = await app.inject({
      method: "GET",
      url: "/api/alerts",
      headers: cookie("cookie-a"),
    });
    expect(site.statusCode).toBe(200);
    const body = site.json() as { alerts: Array<{ eventKey: string; status: string }> };
    expect(body.alerts).toHaveLength(1);
    expect(body.alerts[0]).toMatchObject({ status: "skipped" });
    expect(site.body).not.toContain(ownerHook);
  });

  it("критерий 3: ошибка базы одного пространства не мешает проверкам и тревогам другого", async () => {
    const world = setupWorld();
    upsertResource(world.dbB, siteResource("site-b", "https://site-b.example/"));
    upsertResource(world.dbB, serverResource("srv", "Сервер B"));
    insertMeasurement(world.dbB, measurement("srv", "2026-11-18T09:50:00.000Z"));
    setWebhookUrl(world.dbB, "https://hooks-b.example/hook");
    // База пространства A сломана (закрыта), но остаётся в Spaces.
    world.dbA.close();

    const probed: string[] = [];
    const checkErrors: string[] = [];
    const checks = startChecks(
      { hub: world.hub, spaces: world.spaces, ownerSub: OWNER },
      {
        now: () => NOW,
        startImmediately: false,
        siteIntervalMs: 60_000,
        domainIntervalMs: 86_400_000,
        probeSite: async (url) => {
          probed.push(url);
          return { ok: true, status: 200, certificateExpiresAt: null };
        },
        onError: (_error, context) => checkErrors.push(context),
      },
    );
    try {
      await checks.tickSites();
      expect(probed).toEqual(["https://site-b.example/"]);
      expect(listChecks(world.dbB).find((check) => check.kind === "site")).toMatchObject({
        lastSuccessAt: NOW.toISOString(),
      });
      expect(checkErrors.some((context) => context.includes(world.friendA.spaceId))).toBe(true);
    } finally {
      checks.stop();
    }

    const rec = recordingFetch();
    const alertErrors: string[] = [];
    const stopAlerts = startAlertScheduler({
      hub: world.hub,
      spaces: world.spaces,
      ownerSub: OWNER,
      config: {
        webhookUrl: "https://owner-env.example/hook",
        publicUrl: "https://pult.example",
        smtp: null,
        mailTo: "owner@example.com",
      },
      overrides: { fetch: rec.fn },
      now: () => NOW,
      intervalMs: 10,
      onError: (message) => alertErrors.push(message),
    });
    try {
      await vi.waitFor(() => {
        expect(rec.calls.some((call) => call.url === "https://hooks-b.example/hook")).toBe(true);
      });
      const call = rec.calls.find((entry) => entry.url === "https://hooks-b.example/hook")!;
      expect(call.payload.text).toContain("Сервер B");
      expect(listAlerts(world.dbB).some((alert) => alert.status === "sent")).toBe(true);
      expect(alertErrors.some((message) => message.includes(world.friendA.spaceId))).toBe(true);
    } finally {
      stopAlerts();
    }
  });

  it("настройки вебхука: валидация, снятие адреса, наружу только задан/не задан", async () => {
    const world = setupWorld();
    addSession(world.hub, FRIEND_A, "cookie-a");
    const app = await makeApp(world);

    const invalid = await app.inject({
      method: "PUT",
      url: "/api/settings",
      headers: cookie("cookie-a"),
      payload: { webhookUrl: "ftp://secret.example/hook" },
    });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.body).not.toContain("secret.example");

    const secret = "https://secret.example/hook-token";
    const set = await app.inject({
      method: "PUT",
      url: "/api/settings",
      headers: cookie("cookie-a"),
      payload: { webhookUrl: secret },
    });
    expect(set.statusCode).toBe(200);
    expect(set.json().webhookConfigured).toBe(true);
    expect(set.body).not.toContain(secret);

    const state = await app.inject({
      method: "GET",
      url: "/api/state",
      headers: cookie("cookie-a"),
    });
    expect(state.json().settings.webhookConfigured).toBe(true);
    expect(state.body).not.toContain(secret);

    const clear = await app.inject({
      method: "PUT",
      url: "/api/settings",
      headers: cookie("cookie-a"),
      payload: { webhookUrl: null },
    });
    expect(clear.statusCode).toBe(200);
    expect(clear.json().webhookConfigured).toBe(false);
    expect(getWebhookUrl(world.dbA)).toBeNull();
    expect(getWebhookUrl(world.dbB)).toBeNull();
  });

  it("ключи TeamClaude/Timeweb из окружения действуют только в пространстве владельца", async () => {
    const world = setupWorld();
    upsertResource(world.ownerDb, balanceResource("tw"));
    upsertResource(world.dbA, balanceResource("tw"));
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify(RECORDED_TIMEWEB), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    const poller = createLimitsPoller({
      hub: world.hub,
      spaces: world.spaces,
      ownerSub: OWNER,
      env: {
        PULT_TIMEWEB_URL: "https://api.timeweb.cloud/api/v1/account/finances",
        TIMEWEB_CLOUD_TOKEN: "tw-token",
      },
      fetch: fetchMock as unknown as typeof fetch,
      now: () => NOW,
      logger: { warn: vi.fn() },
    });
    await expect(poller.pollOnce()).resolves.toEqual({
      teamclaude: "disabled",
      timeweb: "ok",
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(getResource(world.ownerDb, "tw")?.balance?.amount).toBe(4450);
    expect(getResource(world.dbA, "tw")?.balance).toBeUndefined();
    expect(getResource(world.dbB, "tw")).toBeNull();
  });

  it("автопродление и чистка истории на старте идут по всем пространствам", async () => {
    const world = setupWorld();
    upsertResource(
      world.dbA,
      resourceSchema.parse({
        id: "auto",
        kind: "server",
        name: "Авто",
        price: 100,
        currency: "RUB",
        period: "month",
        paidUntil: "2026-10-01",
        payment: "auto",
        ownership: "own",
      }),
    );
    upsertResource(world.dbA, serverResource("srv", "Сервер A"));
    insertMeasurement(world.dbA, {
      ...measurement("srv", "2025-01-01T00:00:00.000Z"),
      id: "too-old",
    });
    await makeApp(world);
    expect(getResource(world.dbA, "auto")?.paidUntil).toBe("2026-12-01");
    expect(latestMeasurements(world.dbA).some((item) => item.id === "too-old")).toBe(false);
  });

  it("одновременных сетевых проверок общий предел на все пространства", async () => {
    const world = setupWorld();
    for (let index = 0; index < 3; index += 1) {
      upsertResource(world.dbA, siteResource(`a-${index}`, `https://a-${index}.example/`));
      upsertResource(world.dbB, siteResource(`b-${index}`, `https://b-${index}.example/`));
    }
    let active = 0;
    let maxActive = 0;
    const scheduler = startChecks(
      { hub: world.hub, spaces: world.spaces, ownerSub: OWNER },
      {
        now: () => NOW,
        startImmediately: false,
        siteIntervalMs: 60_000,
        domainIntervalMs: 86_400_000,
        probeSite: async () => {
          active += 1;
          maxActive = Math.max(maxActive, active);
          await new Promise((resolve) => setTimeout(resolve, 15));
          active -= 1;
          return { ok: true, status: 200, certificateExpiresAt: null };
        },
        onError: () => {},
      },
    );
    try {
      await scheduler.tickSites();
      expect(maxActive).toBeLessThanOrEqual(MAX_CONCURRENT_NETWORK_CHECKS);
      expect(maxActive).toBeGreaterThan(1);
    } finally {
      scheduler.stop();
    }
  });

  it("доставка в вебхук пространства A не завершается, в пространстве B новая тревога появляется после начала этого прохода", async () => {
    const world = setupWorld();
    const urlA = "https://hooks-a.example/slow";
    const urlB = "https://hooks-b.example/fast";
    setWebhookUrl(world.dbA, urlA);
    setWebhookUrl(world.dbB, urlB);
    upsertResource(world.dbA, serverResource("srv-a", "Сервер A"));
    insertMeasurement(world.dbA, measurement("srv-a", "2026-11-18T09:50:00.000Z"));

    const calls: string[] = [];
    const slow = { release: null as (() => void) | null };
    let markStarted!: () => void;
    const startedA = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      calls.push(url);
      if (url === urlA) {
        markStarted();
        return await new Promise<Response>((resolve) => {
          slow.release = () => resolve({ status: 204 } as Response);
        });
      }
      return { status: 204 } as Response;
    }) as typeof fetch;

    const stop = startAlertScheduler({
      hub: world.hub,
      spaces: world.spaces,
      ownerSub: OWNER,
      config: {
        webhookUrl: null,
        publicUrl: "https://pult.example",
        smtp: null,
        mailTo: null,
      },
      overrides: { fetch: fetchImpl },
      now: () => NOW,
      intervalMs: 10,
      onError: () => {},
    });
    try {
      await startedA;
      // Новая тревога в B появляется уже после того, как проход A завис на вебхуке.
      upsertResource(world.dbB, serverResource("srv-b", "Сервер B"));
      insertMeasurement(world.dbB, measurement("srv-b", "2026-11-18T09:50:00.000Z"));
      await vi.waitFor(() => {
        expect(calls).toContain(urlB);
      });
      expect(listAlerts(world.dbB).some((alert) => alert.status === "sent")).toBe(true);
      expect(calls.filter((url) => url === urlA)).toHaveLength(1);
      // Несколько следующих тиков: второй проход A поверх зависшего не стартует.
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(calls.filter((url) => url === urlA)).toHaveLength(1);
    } finally {
      stop();
      slow.release?.();
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  });

  it("у пространства A 20 сайтов ждут места в очереди, затем в очередь встаёт один сайт пространства B", async () => {
    const world = setupWorld();
    for (let index = 0; index < 20; index += 1) {
      upsertResource(world.dbA, siteResource(`a-${index}`, `https://a-${index}.example/`));
    }
    upsertResource(world.dbB, siteResource("b-0", "https://b-0.example/"));

    const started: string[] = [];
    const releases = new Map<string, () => void>();
    let active = 0;
    let maxActive = 0;
    const scheduler = startChecks(
      { hub: world.hub, spaces: world.spaces, ownerSub: OWNER },
      {
        now: () => NOW,
        startImmediately: false,
        siteIntervalMs: 60_000,
        domainIntervalMs: 86_400_000,
        probeSite: async (url) => {
          started.push(url);
          active += 1;
          maxActive = Math.max(maxActive, active);
          await new Promise<void>((resolve) => {
            releases.set(url, resolve);
          });
          active -= 1;
          releases.delete(url);
          return { ok: true, status: 200, certificateExpiresAt: null };
        },
        onError: () => {},
      },
    );
    const tick = scheduler.tickSites();
    const drainAll = async () => {
      for (let guard = 0; guard < 1000 && (started.length < 21 || releases.size > 0); guard += 1) {
        for (const release of [...releases.values()]) release();
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
      await tick;
    };
    try {
      await vi.waitFor(() => {
        expect(started).toHaveLength(MAX_CONCURRENT_NETWORK_CHECKS);
      });
      expect(started.every((url) => url.includes("https://a-"))).toBe(true);
      expect(maxActive).toBe(MAX_CONCURRENT_NETWORK_CHECKS);

      const first = started[0]!;
      releases.get(first)!();
      await vi.waitFor(() => {
        expect(started).toHaveLength(MAX_CONCURRENT_NETWORK_CHECKS + 1);
      });
      // Освободившееся место получил сайт B, а не следующий сайт A из очереди.
      expect(started[MAX_CONCURRENT_NETWORK_CHECKS]).toBe("https://b-0.example/");
      expect(maxActive).toBeLessThanOrEqual(MAX_CONCURRENT_NETWORK_CHECKS);

      await drainAll();
      expect(started).toHaveLength(21);
      expect(maxActive).toBe(MAX_CONCURRENT_NETWORK_CHECKS);
    } finally {
      scheduler.stop();
      await drainAll().catch(() => {});
    }
  });

  it("проверка домена по всем пространствам не срывается ошибкой чужой базы", async () => {
    const world = setupWorld();
    upsertResource(
      world.dbB,
      resourceSchema.parse({
        id: "dom",
        kind: "domain",
        name: "example.ru",
        price: null,
        currency: null,
        period: "year",
        paidUntil: "2027-11-01",
        payment: "auto",
        ownership: "own",
      }),
    );
    world.dbA.close();
    const asked: string[] = [];
    const scheduler = startChecks(
      { hub: world.hub, spaces: world.spaces, ownerSub: OWNER },
      {
        now: () => NOW,
        startImmediately: false,
        siteIntervalMs: 60_000,
        domainIntervalMs: 86_400_000,
        fetchWhois: async (domain) => {
          asked.push(domain);
          return "domain: EXAMPLE.RU\npaid-till: 2027-05-21T19:46:15Z\n";
        },
        onError: () => {},
      },
    );
    try {
      await scheduler.tickDomains();
      expect(asked).toEqual(["example.ru"]);
      expect(getResource(world.dbB, "dom")?.paidUntil).toBe("2027-05-21");
    } finally {
      scheduler.stop();
    }
  });
});
