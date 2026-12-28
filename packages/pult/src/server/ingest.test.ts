import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resourceSchema, rows, settingsSchema, type Resource } from "../contract/index.js";
import { buildAlertRuntime, buildApp, openDb, runAlertTick } from "./app.js";
import type { AlertRuntimeOverrides } from "./alerts.js";
import type { PultDb } from "./db.js";
import {
  INGEST_BODY_LIMIT,
  INGEST_MIN_INTERVAL_MS,
  SILENCE_TIMEOUT_MS,
} from "./ingest.js";
import { listBuilderKeys } from "./builder-keys.repo.js";
import {
  bootstrapOwnerSpace,
  getHubMeta,
  hubDbPath,
  openHubDb,
} from "./hub.js";
import { markPultAlive, PULT_ALIVE_META_KEY } from "./outages.js";
import { Spaces } from "./spaces.js";
import { upsertResource } from "./resources.repo.js";
import {
  compactMeasurements,
  insertMeasurement,
  latestMeasurements,
  listChecks,
  listIncidents,
} from "./telemetry.repo.js";
import type { SessionLookup } from "./auth.js";
import type { Session } from "./sessions.repo.js";

const T0 = new Date("2026-11-18T10:00:00.000Z");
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

const dirs: string[] = [];
const apps: Array<{ close(): Promise<unknown> }> = [];

afterEach(async () => {
  for (const app of apps.splice(0)) await app.close().catch(() => {});
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDbFile(): string {
  const dir = mkdtempSync(join(tmpdir(), "pult-ingest-"));
  dirs.push(dir);
  return join(dir, "pult.sqlite");
}

function server(id: string, name = id): Resource {
  return resourceSchema.parse({
    id,
    kind: "server",
    name,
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
    config: { version: "0.1.0", webDir: join(tmpdir(), "pult-ingest-no-web"), ...AUTH },
    now,
    getSession: () => SESSION as Session,
  });
  await app.ready();
  apps.push(app);
  return app;
}

function ingestPayload(overrides: Record<string, unknown> = {}) {
  return {
    measurement: {
      cpuPercent: 12.5,
      memoryUsedGb: 1.5,
      memoryTotalGb: 4,
      diskPercent: 40,
      containers: null,
      startedAt: "2026-11-17T00:00:00.000Z",
      rebootPending: false,
      failedServices: ["broken.service"],
    },
    ...overrides,
  };
}


async function makeHubApp(options: {
  pultPath: string;
  now: () => Date;
  alerts?: AlertRuntimeOverrides;
}) {
  const db = openDb(options.pultPath);
  const hub = openHubDb(hubDbPath(options.pultPath));
  const boot = bootstrapOwnerSpace({
    hub,
    legacyDb: db,
    ownerSub: "owner",
    now: options.now(),
  });
  const spaces = new Spaces({
    baseDir: dirname(options.pultPath),
    legacy: { spaceId: boot.person.spaceId, dbPath: options.pultPath, db },
  });
  const app = await buildApp({
    db,
    hub,
    spaces,
    config: { version: "0.1.0", webDir: join(tmpdir(), "pult-ingest-no-web"), ...AUTH },
    now: options.now,
    getSession: () => SESSION as Session,
    ...(options.alerts ? { alerts: options.alerts } : {}),
  });
  await app.ready();
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await app.close().catch(() => {});
    spaces.closeAll();
    db.close();
    hub.close();
  };
  apps.push({ close });
  return { app, db, hub, close };
}

function recordingAlerts() {
  const titles: string[] = [];
  const fetchFn = (async (_url: unknown, init?: RequestInit) => {
    titles.push((JSON.parse(String(init?.body)) as { title: string }).title);
    return { status: 204 } as Response;
  }) as typeof fetch;
  const alerts: AlertRuntimeOverrides = {
    webhookUrl: "https://hooks.invalid/x",
    publicUrl: ORIGIN,
    fetch: fetchFn,
    mailer: null,
  };
  return { titles, alerts };
}

async function createKey(
  app: Awaited<ReturnType<typeof makeApp>>,
  resourceId: string,
): Promise<{ id: string; token: string; createdAt: string; installCommand: string }> {
  const response = await app.inject({
    method: "POST",
    url: `/api/resources/${resourceId}/builder-key`,
    headers: { origin: ORIGIN },
  });
  expect(response.statusCode).toBe(201);
  return response.json() as {
    id: string;
    token: string;
    createdAt: string;
    installCommand: string;
  };
}

describe("server/ingest приём замеров", () => {
  it("неверный и отозванный ключ — 401; новый ключ отменяет старый; чужой ресурс — 403; тело > 64 КБ — 413; чаще 10 с — 429", async () => {
    let current = new Date(T0);
    const db = openDb(":memory:");
    upsertResource(db, server("srv-a", "Первый"));
    upsertResource(db, server("srv-b", "Второй"));
    const app = await makeApp(db, () => current);

    const missing = await app.inject({
      method: "POST",
      url: "/api/resources/missing/builder-key",
      headers: { origin: ORIGIN },
    });
    expect(missing.statusCode).toBe(404);

    const first = await createKey(app, "srv-a");
    expect(first.token).toMatch(/^[0-9a-f]{64}$/);
    expect(first.installCommand).toContain("/probe/pult-probe.sh");
    expect(first.installCommand).toContain(first.token);
    expect(first.installCommand).toContain("sh -s --");
    const stored = listBuilderKeys(db, "srv-a");
    expect(stored).toHaveLength(1);
    expect(stored[0]!.tokenHash).not.toBe(first.token);
    expect(JSON.stringify(stored)).not.toContain(first.token);

    const wrong = await app.inject({
      method: "POST",
      url: "/ingest",
      headers: { "x-pult-key": "wrong" },
      payload: ingestPayload(),
    });
    expect(wrong.statusCode).toBe(401);
    expect(wrong.json()).toEqual({ error: "unauthorized" });

    const foreign = await app.inject({
      method: "POST",
      url: "/ingest",
      headers: { "x-pult-key": first.token },
      payload: ingestPayload({ resourceId: "srv-b" }),
    });
    expect(foreign.statusCode).toBe(403);
    expect(latestMeasurements(db)).toEqual([]);

    const accepted = await app.inject({
      method: "POST",
      url: "/ingest",
      headers: { "x-pult-key": first.token },
      payload: ingestPayload({
        checks: [
          { kind: "backup", name: "копия", ok: true },
          { kind: "backup", name: "вторая", ok: false, error: "файл не найден" },
          { kind: "unit", name: "очередь", ok: true },
          { kind: "connection", name: "выход", ok: false, error: "соединение не открылось" },
        ],
        measurement: {
          ...ingestPayload().measurement,
          measuredAt: "1999-01-01T00:00:00.000Z",
        },
      }),
    });
    expect(accepted.statusCode).toBe(200);
    const measurements = latestMeasurements(db);
    expect(measurements).toHaveLength(1);
    expect(measurements[0]).toMatchObject({
      resourceId: "srv-a",
      measuredAt: T0.toISOString(),
      containers: null,
      failedServices: ["broken.service"],
    });
    const checks = listChecks(db);
    expect(checks).toHaveLength(4);
    expect(checks.find((check) => check.target === "копия")).toMatchObject({
      kind: "backup",
      resourceId: "srv-a",
      lastSuccessAt: T0.toISOString(),
      lastErrorAt: null,
    });
    expect(checks.find((check) => check.target === "вторая")).toMatchObject({
      kind: "backup",
      lastErrorAt: T0.toISOString(),
      lastError: "файл не найден",
    });
    expect(checks.find((check) => check.target === "очередь")).toMatchObject({
      kind: "unit",
      lastSuccessAt: T0.toISOString(),
    });
    expect(checks.find((check) => check.target === "выход")).toMatchObject({
      kind: "connection",
      lastError: "соединение не открылось",
    });

    current = new Date(T0.getTime() + INGEST_MIN_INTERVAL_MS - 1000);
    const tooFrequent = await app.inject({
      method: "POST",
      url: "/ingest",
      headers: { "x-pult-key": first.token },
      payload: ingestPayload(),
    });
    expect(tooFrequent.statusCode).toBe(429);
    expect(latestMeasurements(db)).toHaveLength(1);

    current = new Date(T0.getTime() + INGEST_MIN_INTERVAL_MS);
    const atBoundary = await app.inject({
      method: "POST",
      url: "/ingest",
      headers: { "x-pult-key": first.token },
      payload: ingestPayload(),
    });
    expect(atBoundary.statusCode).toBe(200);
    expect(latestMeasurements(db)[0]?.measuredAt).toBe(
      new Date(T0.getTime() + INGEST_MIN_INTERVAL_MS).toISOString(),
    );
    const count = (): number =>
      (db.raw.prepare("SELECT COUNT(*) AS c FROM measurements").get() as { c: number }).c;
    expect(count()).toBe(2);

    const second = await createKey(app, "srv-a");
    expect(second.token).not.toBe(first.token);
    const revoked = await app.inject({
      method: "POST",
      url: "/ingest",
      headers: { "x-pult-key": first.token },
      payload: ingestPayload(),
    });
    expect(revoked.statusCode).toBe(401);
    const activeKeys = listBuilderKeys(db, "srv-a");
    expect(activeKeys.filter((key) => key.revokedAt === null)).toHaveLength(1);

    current = new Date(T0.getTime() + 30_000);
    const big = await app.inject({
      method: "POST",
      url: "/ingest",
      headers: { "x-pult-key": second.token },
      payload: {
        ...ingestPayload(),
        padding: "x".repeat(INGEST_BODY_LIMIT + 1024),
      },
    });
    expect(big.statusCode).toBe(413);
    expect(count()).toBe(2);

    const invalid = await app.inject({
      method: "POST",
      url: "/ingest",
      headers: { "x-pult-key": second.token },
      payload: { measurement: { cpuPercent: 101 } },
    });
    expect(invalid.statusCode).toBe(400);
  });

  it("старый сборщик без новых полей принят; ядра и диск сохраняются, null допустим", async () => {
    let current = new Date(T0);
    const db = openDb(":memory:");
    upsertResource(db, server("srv"));
    const app = await makeApp(db, () => current);
    const { token } = await createKey(app, "srv");
    const send = async (measurement: Record<string, unknown>) => {
      const response = await app.inject({
        method: "POST",
        url: "/ingest",
        headers: { "x-pult-key": token },
        payload: { measurement },
      });
      expect(response.statusCode).toBe(200);
      current = new Date(current.getTime() + INGEST_MIN_INTERVAL_MS);
    };

    await send(ingestPayload().measurement);
    expect(latestMeasurements(db)[0]).toMatchObject({
      id: expect.any(String),
      cpuPercent: 12.5,
    });
    expect(latestMeasurements(db)[0]).not.toHaveProperty("cpuCount");
    expect(latestMeasurements(db)[0]).not.toHaveProperty("diskTotalGb");
    expect(latestMeasurements(db)[0]).not.toHaveProperty("diskFreeGb");

    await send({
      ...ingestPayload().measurement,
      cpuCount: 8,
      diskTotalGb: 120,
      diskFreeGb: 17,
    });
    expect(latestMeasurements(db)[0]).toMatchObject({
      cpuCount: 8,
      diskTotalGb: 120,
      diskFreeGb: 17,
    });

    await send({
      ...ingestPayload().measurement,
      cpuCount: null,
      diskTotalGb: null,
      diskFreeGb: null,
    });
    const latest = latestMeasurements(db)[0]!;
    expect(latest).not.toHaveProperty("cpuCount");
    expect(latest).not.toHaveProperty("diskTotalGb");
    expect(latest).not.toHaveProperty("diskFreeGb");
    const row = db.raw
      .prepare("SELECT cpu_count, disk_total_gb, disk_free_gb FROM measurements ORDER BY measured_at DESC LIMIT 1")
      .get() as Record<string, unknown>;
    expect(row).toEqual({
      cpu_count: null,
      disk_total_gb: null,
      disk_free_gb: null,
    });
  });

  it("замер без поля disks принят, корневой диск показывается как раньше", async () => {
    let current = new Date(T0);
    const db = openDb(":memory:");
    const srv = server("srv");
    upsertResource(db, srv);
    const app = await makeApp(db, () => current);
    const { token } = await createKey(app, "srv");

    const response = await app.inject({
      method: "POST",
      url: "/ingest",
      headers: { "x-pult-key": token },
      payload: {
        measurement: {
          ...ingestPayload().measurement,
          diskPercent: 86,
          diskTotalGb: 120,
          diskFreeGb: 17,
        },
      },
    });
    expect(response.statusCode).toBe(200);
    const latest = latestMeasurements(db)[0]!;
    expect(latest).toMatchObject({
      resourceId: "srv",
      diskPercent: 86,
      diskTotalGb: 120,
      diskFreeGb: 17,
    });
    expect(latest).not.toHaveProperty("disks");

    const diskRows = rows(
      { resources: [srv], projects: [], measurements: [latest], checks: [], modelLimits: [], incidents: [] },
      settingsSchema.parse({}),
      current,
    ).filter((row) => row.kind === "disk");
    expect(diskRows).toHaveLength(1);
    expect(diskRows[0]).toMatchObject({
      id: "disk:srv",
      resourceId: "srv",
      status: "yellow",
      section: "bad",
    });
    expect(diskRows[0]?.label).toContain("86");
  });

  it("замер с disks:null (данных о дисках нет) принят и не подставляет корень из старых полей", async () => {
    let current = new Date(T0);
    const db = openDb(":memory:");
    const srv = server("srv");
    upsertResource(db, srv);
    const app = await makeApp(db, () => current);
    const { token } = await createKey(app, "srv");

    const response = await app.inject({
      method: "POST",
      url: "/ingest",
      headers: { "x-pult-key": token },
      payload: {
        measurement: {
          ...ingestPayload().measurement,
          diskPercent: 91,
          disks: null,
        },
      },
    });
    expect(response.statusCode).toBe(200);
    const latest = latestMeasurements(db)[0]!;
    expect(latest.disks).toBeNull();
    const diskRows = rows(
      { resources: [srv], projects: [], measurements: [latest], checks: [], modelLimits: [], incidents: [] },
      settingsSchema.parse({}),
      T0,
    ).filter((row) => row.kind === "disk");
    expect(diskRows).toEqual([]);

    // Сборщик шлёт diskPercent:null, когда df не ответил; старый замер без
    // данных о дисках всё равно должен приниматься.
    current = new Date(T0.getTime() + INGEST_MIN_INTERVAL_MS);
    const nullPercent = await app.inject({
      method: "POST",
      url: "/ingest",
      headers: { "x-pult-key": token },
      payload: {
        measurement: {
          ...ingestPayload().measurement,
          diskPercent: null,
          disks: null,
        },
      },
    });
    expect(nullPercent.statusCode).toBe(200);
  });

  it("замер с неопросившимся диском (percent:null, объёмы null) принят и сохраняет остальные диски", async () => {
    let current = new Date(T0);
    const db = openDb(":memory:");
    const srv = server("srv");
    upsertResource(db, srv);
    const app = await makeApp(db, () => current);
    const { token } = await createKey(app, "srv");

    const disks = [
      { mount: "/", totalGb: 120, freeGb: 12, percent: 90 },
      { mount: "/mnt/backup", totalGb: null, freeGb: null, percent: null },
    ];
    const response = await app.inject({
      method: "POST",
      url: "/ingest",
      headers: { "x-pult-key": token },
      payload: {
        measurement: {
          ...ingestPayload().measurement,
          diskPercent: 90,
          disks,
        },
      },
    });
    expect(response.statusCode).toBe(200);
    const latest = latestMeasurements(db)[0]!;
    expect(latest.disks).toEqual(disks);
    expect(latest.diskPercent).toBe(90);
  });

  it("время замера ставит сервер, а ключ через Authorization Bearer тоже работает", async () => {
    let current = new Date(T0);
    const db = openDb(":memory:");
    upsertResource(db, server("srv"));
    const app = await makeApp(db, () => current);
    const { token } = await createKey(app, "srv");

    const response = await app.inject({
      method: "POST",
      url: "/ingest",
      headers: { authorization: `Bearer ${token}` },
      payload: ingestPayload(),
    });
    expect(response.statusCode).toBe(200);
    expect(latestMeasurements(db)[0]?.measuredAt).toBe(T0.toISOString());
  });
});

describe("server/ingest молчание и хранение", () => {
  it("4:59 — происшествия нет, 5:00 — одно, после замера закрыто; перезапуск второго не создаёт", async () => {
    const file = tempDbFile();
    const seed = openDb(file);
    upsertResource(seed, server("srv", "FirstVDS"));
    insertMeasurement(seed, {
      id: "m0",
      resourceId: "srv",
      measuredAt: T0.toISOString(),
      cpuPercent: 1,
      memoryUsedGb: 1,
      memoryTotalGb: 2,
      diskPercent: 10,
      containers: null,
      startedAt: null,
      rebootPending: false,
    });
    seed.close();

    let current = new Date(T0.getTime() + SILENCE_TIMEOUT_MS - 1000);
    const beforeDb = openDb(file);
    const beforeApp = await makeApp(beforeDb, () => current);
    const beforeState = await beforeApp.inject({ method: "GET", url: "/api/state" });
    expect(beforeState.statusCode).toBe(200);
    expect(listIncidents(beforeDb)).toEqual([]);
    await beforeApp.close();
    apps.splice(apps.indexOf(beforeApp), 1);

    current = new Date(T0.getTime() + SILENCE_TIMEOUT_MS);
    const atDb = openDb(file);
    const atApp = await makeApp(atDb, () => current);
    const atState = await atApp.inject({ method: "GET", url: "/api/state" });
    expect(atState.statusCode).toBe(200);
    const opened = listIncidents(atDb);
    expect(opened).toHaveLength(1);
    expect(opened[0]).toMatchObject({
      kind: "server",
      resourceId: "srv",
      endedAt: null,
      startedAt: new Date(T0.getTime() + SILENCE_TIMEOUT_MS).toISOString(),
    });
    expect(opened[0]!.title).toContain("не отвечает");
    await atApp.close();
    apps.splice(apps.indexOf(atApp), 1);

    current = new Date(T0.getTime() + SILENCE_TIMEOUT_MS + 30_000);
    const restartedDb = openDb(file);
    const restartedApp = await makeApp(restartedDb, () => current);
    const restartedState = await restartedApp.inject({ method: "GET", url: "/api/state" });
    expect(restartedState.statusCode).toBe(200);
    expect(listIncidents(restartedDb)).toHaveLength(1);

    const { token } = await createKey(restartedApp, "srv");
    current = new Date(T0.getTime() + SILENCE_TIMEOUT_MS + 60_000);
    const afterIngest = await restartedApp.inject({
      method: "POST",
      url: "/ingest",
      headers: { "x-pult-key": token },
      payload: ingestPayload(),
    });
    expect(afterIngest.statusCode).toBe(200);
    const closed = listIncidents(restartedDb);
    expect(closed).toHaveLength(1);
    expect(closed[0]?.endedAt).toBe(current.toISOString());
    const stateAfter = await restartedApp.inject({ method: "GET", url: "/api/state" });
    expect(stateAfter.json().incidents).toHaveLength(1);
    expect(stateAfter.json().incidents[0].endedAt).toBe(current.toISOString());
  });


  it("простой Пульта 7 минут: замер через минуту после запуска не создаёт происшествий и тревог", async () => {
    const pultPath = tempDbFile();
    const seed = openDb(pultPath);
    upsertResource(seed, server("srv", "FirstVDS"));
    insertMeasurement(seed, {
      id: "m0",
      resourceId: "srv",
      measuredAt: T0.toISOString(),
      cpuPercent: 1,
      memoryUsedGb: 1,
      memoryTotalGb: 2,
      diskPercent: 10,
      containers: null,
      startedAt: null,
      rebootPending: false,
    });
    seed.close();
    const oldHub = openHubDb(hubDbPath(pultPath));
    markPultAlive(oldHub, new Date(T0.getTime() + 60_000));
    oldHub.close();

    const restartedAt = new Date(T0.getTime() + 60_000 + 7 * 60_000);
    let current = new Date(restartedAt);
    const { titles, alerts } = recordingAlerts();
    const { app, db, hub } = await makeHubApp({
      pultPath,
      now: () => current,
      alerts,
    });
    expect(getHubMeta(hub, PULT_ALIVE_META_KEY)).toBe(restartedAt.toISOString());

    current = new Date(restartedAt.getTime() + 60_000);
    const { token } = await createKey(app, "srv");
    const response = await app.inject({
      method: "POST",
      url: "/ingest",
      headers: { "x-pult-key": token },
      payload: ingestPayload(),
    });
    expect(response.statusCode).toBe(200);
    await runAlertTick(db, current, app.pultAlerts);
    expect(listIncidents(db)).toEqual([]);
    expect(titles.filter((title) => !title.includes("плат"))).toEqual([]);
  });

  it("быстрый перезапуск после простоя не забывает о простое", async () => {
    const pultPath = tempDbFile();
    const seed = openDb(pultPath);
    upsertResource(seed, server("srv", "FirstVDS"));
    insertMeasurement(seed, {
      id: "m0",
      resourceId: "srv",
      measuredAt: T0.toISOString(),
      cpuPercent: 1,
      memoryUsedGb: 1,
      memoryTotalGb: 2,
      diskPercent: 10,
      containers: null,
      startedAt: null,
      rebootPending: false,
    });
    seed.close();
    const oldHub = openHubDb(hubDbPath(pultPath));
    markPultAlive(oldHub, new Date(T0.getTime() + 30_000));
    oldHub.close();

    // Первый запуск после семиминутного простоя записывает его в hub.
    const firstStart = new Date(T0.getTime() + 30_000 + 7 * 60_000);
    let current = new Date(firstStart);
    const first = recordingAlerts();
    const firstRun = await makeHubApp({ pultPath, now: () => current, alerts: first.alerts });
    await firstRun.close();

    // Перезапуск через минуту: простой перед ним помним.
    current = new Date(firstStart.getTime() + 60_000);
    const second = recordingAlerts();
    const secondRun = await makeHubApp({ pultPath, now: () => current, alerts: second.alerts });
    expect(listIncidents(secondRun.db)).toEqual([]);
    await runAlertTick(secondRun.db, current, secondRun.app.pultAlerts);
    expect(listIncidents(secondRun.db)).toEqual([]);
    expect(second.titles.filter((title) => !title.includes("плат"))).toEqual([]);

    // Молчание при работающем Пульте: 30 секунд до простоя и 4:30 после.
    current = new Date(firstStart.getTime() + 60_000 + SILENCE_TIMEOUT_MS - 30_000);
    await runAlertTick(secondRun.db, current, secondRun.app.pultAlerts);
    const incidents = listIncidents(secondRun.db);
    expect(incidents).toHaveLength(1);
    expect(incidents[0]).toMatchObject({
      kind: "server",
      resourceId: "srv",
      startedAt: current.toISOString(),
      endedAt: null,
    });
    expect(second.titles.filter((title) => !title.includes("плат"))).toEqual(["Сервер не отвечает"]);
  });

  it("два простоя подряд: складывается только время работы Пульта", async () => {
    const pultPath = tempDbFile();
    const seed = openDb(pultPath);
    upsertResource(seed, server("srv", "FirstVDS"));
    insertMeasurement(seed, {
      id: "m0",
      resourceId: "srv",
      measuredAt: T0.toISOString(),
      cpuPercent: 1,
      memoryUsedGb: 1,
      memoryTotalGb: 2,
      diskPercent: 10,
      containers: null,
      startedAt: null,
      rebootPending: false,
    });
    seed.close();
    const oldHub = openHubDb(hubDbPath(pultPath));
    // Сервер замолчал за 3 минуты до простоя Пульта — до падения не хватило.
    markPultAlive(oldHub, new Date(T0.getTime() + 3 * 60_000));
    oldHub.close();

    const firstStart = new Date(T0.getTime() + 14 * 60_000);
    let current = new Date(firstStart);
    const first = recordingAlerts();
    const firstRun = await makeHubApp({ pultPath, now: () => current, alerts: first.alerts });
    // Пульт проработал 1.5 минуты (heartbeat до 10:15) и снова упал.
    markPultAlive(firstRun.hub, new Date(T0.getTime() + 15 * 60_000));
    await firstRun.close();

    // Второй простой, 3 минуты: между простоями Пульт работал только минуту.
    current = new Date(T0.getTime() + 18 * 60_000);
    const second = recordingAlerts();
    const secondRun = await makeHubApp({ pultPath, now: () => current, alerts: second.alerts });
    expect(listIncidents(secondRun.db)).toEqual([]);
    await runAlertTick(secondRun.db, current, secondRun.app.pultAlerts);
    expect(listIncidents(secondRun.db)).toEqual([]);
    expect(second.titles.filter((title) => !title.includes("плат"))).toEqual([]);

    // 3 минуты до простоя, минута между ними и ещё минута — всего пять (T0+19м).
    current = new Date(T0.getTime() + 19 * 60_000 - 1000);
    await runAlertTick(secondRun.db, current, secondRun.app.pultAlerts);
    expect(listIncidents(secondRun.db)).toEqual([]);
    current = new Date(T0.getTime() + 19 * 60_000);
    await runAlertTick(secondRun.db, current, secondRun.app.pultAlerts);
    const incidents = listIncidents(secondRun.db);
    expect(incidents).toHaveLength(1);
    expect(incidents[0]).toMatchObject({
      kind: "server",
      resourceId: "srv",
      startedAt: current.toISOString(),
      endedAt: null,
    });
    expect(second.titles.filter((title) => !title.includes("плат"))).toEqual(["Сервер не отвечает"]);
    await secondRun.close();
  });

  it("время первого простоя не засчитывается серверу после второго", async () => {
    const pultPath = tempDbFile();
    const seed = openDb(pultPath);
    upsertResource(seed, server("srv", "FirstVDS"));
    insertMeasurement(seed, {
      id: "m0",
      resourceId: "srv",
      measuredAt: T0.toISOString(),
      cpuPercent: 1,
      memoryUsedGb: 1,
      memoryTotalGb: 2,
      diskPercent: 10,
      containers: null,
      startedAt: null,
      rebootPending: false,
    });
    seed.close();
    const oldHub = openHubDb(hubDbPath(pultPath));
    markPultAlive(oldHub, new Date(T0.getTime() + 60_000));
    oldHub.close();

    // Первый рестарт в T0+8м, работа 3 минуты до T0+11м, простой 3 минуты.
    const firstStart = new Date(T0.getTime() + 8 * 60_000);
    let current = new Date(firstStart);
    const first = recordingAlerts();
    const firstRun = await makeHubApp({ pultPath, now: () => current, alerts: first.alerts });
    markPultAlive(firstRun.hub, new Date(T0.getTime() + 11 * 60_000));
    await firstRun.close();

    // Второй запуск в T0+14м: Пульт проработал без замера 1 + 3 минуты.
    current = new Date(T0.getTime() + 14 * 60_000);
    const second = recordingAlerts();
    const secondRun = await makeHubApp({ pultPath, now: () => current, alerts: second.alerts });
    expect(listIncidents(secondRun.db)).toEqual([]);
    await runAlertTick(secondRun.db, current, secondRun.app.pultAlerts);
    expect(listIncidents(secondRun.db)).toEqual([]);
    expect(second.titles.filter((title) => !title.includes("плат"))).toEqual([]);

    // Пятая минута набирается в T0+15м.
    current = new Date(T0.getTime() + 15 * 60_000);
    await runAlertTick(secondRun.db, current, secondRun.app.pultAlerts);
    const incidents = listIncidents(secondRun.db);
    expect(incidents).toHaveLength(1);
    expect(incidents[0]).toMatchObject({
      kind: "server",
      resourceId: "srv",
      startedAt: current.toISOString(),
      endedAt: null,
    });
    expect(second.titles.filter((title) => !title.includes("плат"))).toEqual(["Сервер не отвечает"]);
    await secondRun.close();
  });

  it("второй простой после спокойной работы: живой сервер упавшим не считается", async () => {
    const pultPath = tempDbFile();
    const seed = openDb(pultPath);
    upsertResource(seed, server("srv", "FirstVDS"));
    insertMeasurement(seed, {
      id: "m0",
      resourceId: "srv",
      measuredAt: T0.toISOString(),
      cpuPercent: 1,
      memoryUsedGb: 1,
      memoryTotalGb: 2,
      diskPercent: 10,
      containers: null,
      startedAt: null,
      rebootPending: false,
    });
    seed.close();
    const oldHub = openHubDb(hubDbPath(pultPath));
    markPultAlive(oldHub, new Date(T0.getTime() + 60_000));
    oldHub.close();

    // Первый запуск в T0+8м, работа 6 минут, свежий замер в T0+13м.
    const firstStart = new Date(T0.getTime() + 8 * 60_000);
    let current = new Date(firstStart);
    const first = recordingAlerts();
    const firstRun = await makeHubApp({ pultPath, now: () => current, alerts: first.alerts });
    insertMeasurement(firstRun.db, {
      id: "m1",
      resourceId: "srv",
      measuredAt: new Date(T0.getTime() + 13 * 60_000).toISOString(),
      cpuPercent: 1,
      memoryUsedGb: 1,
      memoryTotalGb: 2,
      diskPercent: 10,
      containers: null,
      startedAt: null,
      rebootPending: false,
    });
    markPultAlive(firstRun.hub, new Date(T0.getTime() + 14 * 60_000));
    await firstRun.close();

    // Второй простой T0+14м…T0+18м.
    current = new Date(T0.getTime() + 18 * 60_000);
    const second = recordingAlerts();
    const secondRun = await makeHubApp({ pultPath, now: () => current, alerts: second.alerts });
    expect(listIncidents(secondRun.db)).toEqual([]);
    await runAlertTick(secondRun.db, current, secondRun.app.pultAlerts);
    expect(listIncidents(secondRun.db)).toEqual([]);
    expect(second.titles.filter((title) => !title.includes("плат"))).toEqual([]);

    // Минута до простоя и четыре после: происшествие в T0+22м.
    current = new Date(T0.getTime() + 22 * 60_000);
    await runAlertTick(secondRun.db, current, secondRun.app.pultAlerts);
    const incidents = listIncidents(secondRun.db);
    expect(incidents).toHaveLength(1);
    expect(incidents[0]).toMatchObject({
      kind: "server",
      resourceId: "srv",
      startedAt: current.toISOString(),
      endedAt: null,
    });
    expect(second.titles.filter((title) => !title.includes("плат"))).toEqual(["Сервер не отвечает"]);
    await secondRun.close();
  });

  it("сервер не вернулся после простоя: быстрый перезапуск не сдвигает время падения", async () => {
    const pultPath = tempDbFile();
    const seed = openDb(pultPath);
    upsertResource(seed, server("srv", "FirstVDS"));
    insertMeasurement(seed, {
      id: "m0",
      resourceId: "srv",
      measuredAt: T0.toISOString(),
      cpuPercent: 1,
      memoryUsedGb: 1,
      memoryTotalGb: 2,
      diskPercent: 10,
      containers: null,
      startedAt: null,
      rebootPending: false,
    });
    seed.close();
    const oldHub = openHubDb(hubDbPath(pultPath));
    markPultAlive(oldHub, new Date(T0.getTime() + 30_000));
    oldHub.close();

    const firstStart = new Date(T0.getTime() + 30_000 + 7 * 60_000);
    let current = new Date(firstStart);
    const first = recordingAlerts();
    const firstRun = await makeHubApp({ pultPath, now: () => current, alerts: first.alerts });
    // Пульт проработал 6 минут, последняя отметка — за 30 секунд до остановки.
    markPultAlive(firstRun.hub, new Date(firstStart.getTime() + 6 * 60_000 - 30_000));
    await firstRun.close();

    // Время падения — внутри работы после простоя, а не T0+5м во время него.
    current = new Date(firstStart.getTime() + 6 * 60_000);
    const second = recordingAlerts();
    const secondRun = await makeHubApp({ pultPath, now: () => current, alerts: second.alerts });
    const incidents = listIncidents(secondRun.db);
    expect(incidents).toHaveLength(1);
    expect(incidents[0]).toMatchObject({
      kind: "server",
      resourceId: "srv",
      startedAt: new Date(firstStart.getTime() + SILENCE_TIMEOUT_MS - 30_000).toISOString(),
      endedAt: null,
    });
    await runAlertTick(secondRun.db, current, secondRun.app.pultAlerts);
    expect(second.titles.filter((title) => !title.includes("плат"))).toEqual(["Сервер не отвечает"]);
    await secondRun.close();
  });

  it("сервер молчит 5 минут после запуска Пульта: одно происшествие и одна тревога", async () => {
    const pultPath = tempDbFile();
    const seed = openDb(pultPath);
    upsertResource(seed, server("srv", "FirstVDS"));
    insertMeasurement(seed, {
      id: "m0",
      resourceId: "srv",
      measuredAt: T0.toISOString(),
      cpuPercent: 1,
      memoryUsedGb: 1,
      memoryTotalGb: 2,
      diskPercent: 10,
      containers: null,
      startedAt: null,
      rebootPending: false,
    });
    seed.close();
    const oldHub = openHubDb(hubDbPath(pultPath));
    markPultAlive(oldHub, new Date(T0.getTime() + 30_000));
    oldHub.close();

    const restartedAt = new Date(T0.getTime() + 30_000 + 7 * 60_000);
    let current = new Date(restartedAt);
    const { titles, alerts } = recordingAlerts();
    const { app, db } = await makeHubApp({ pultPath, now: () => current, alerts });

    await runAlertTick(db, current, app.pultAlerts);
    expect(listIncidents(db)).toEqual([]);
    expect(titles.filter((title) => !title.includes("плат"))).toEqual([]);

    // Ещё 30 секунд сервер молчал до простоя, поэтому порог — 4:30 после запуска.
    current = new Date(restartedAt.getTime() + SILENCE_TIMEOUT_MS - 31_000);
    await runAlertTick(db, current, app.pultAlerts);
    expect(listIncidents(db)).toEqual([]);
    expect(titles.filter((title) => !title.includes("плат"))).toEqual([]);

    const fellAt = new Date(restartedAt.getTime() + SILENCE_TIMEOUT_MS - 30_000);
    current = new Date(restartedAt.getTime() + SILENCE_TIMEOUT_MS);
    await runAlertTick(db, current, app.pultAlerts);
    const incidents = listIncidents(db);
    expect(incidents).toHaveLength(1);
    expect(incidents[0]).toMatchObject({
      kind: "server",
      resourceId: "srv",
      startedAt: fellAt.toISOString(),
      endedAt: null,
    });
    expect(titles.filter((title) => !title.includes("плат"))).toEqual(["Сервер не отвечает"]);
  });

  it("сервер, упавший до простоя Пульта, остаётся упавшим с прежним временем начала", async () => {
    const pultPath = tempDbFile();
    const seed = openDb(pultPath);
    upsertResource(seed, server("srv", "FirstVDS"));
    insertMeasurement(seed, {
      id: "m0",
      resourceId: "srv",
      measuredAt: T0.toISOString(),
      cpuPercent: 1,
      memoryUsedGb: 1,
      memoryTotalGb: 2,
      diskPercent: 10,
      containers: null,
      startedAt: null,
      rebootPending: false,
    });
    seed.close();
    const oldHub = openHubDb(hubDbPath(pultPath));
    markPultAlive(oldHub, new Date(T0.getTime() + 7 * 60_000));
    oldHub.close();

    const restartedAt = new Date(T0.getTime() + 14 * 60_000);
    const current = restartedAt;
    const { titles, alerts } = recordingAlerts();
    const { app, db } = await makeHubApp({ pultPath, now: () => current, alerts });
    const incidents = listIncidents(db);
    expect(incidents).toHaveLength(1);
    expect(incidents[0]).toMatchObject({
      kind: "server",
      resourceId: "srv",
      startedAt: new Date(T0.getTime() + SILENCE_TIMEOUT_MS).toISOString(),
      endedAt: null,
    });
    await runAlertTick(db, current, app.pultAlerts);
    expect(titles.filter((title) => !title.includes("плат"))).toEqual(["Сервер не отвечает"]);
  });

  it("тревога ушла, а отметка жизни отстала на минуту: после простоя нет ложного «снова отвечает»", async () => {
    const pultPath = tempDbFile();
    const seed = openDb(pultPath);
    upsertResource(seed, server("srv", "FirstVDS"));
    insertMeasurement(seed, {
      id: "m0",
      resourceId: "srv",
      measuredAt: T0.toISOString(),
      cpuPercent: 1,
      memoryUsedGb: 1,
      memoryTotalGb: 2,
      diskPercent: 10,
      containers: null,
      startedAt: null,
      rebootPending: false,
    });
    seed.close();

    let current = new Date(T0.getTime() + 60_000);
    const { titles, alerts } = recordingAlerts();
    const firstRun = await makeHubApp({ pultPath, now: () => current, alerts });
    markPultAlive(firstRun.hub, new Date(T0.getTime() + SILENCE_TIMEOUT_MS - 10_000));
    current = new Date(T0.getTime() + SILENCE_TIMEOUT_MS);
    await runAlertTick(firstRun.db, current, firstRun.app.pultAlerts);
    await firstRun.close();

    current = new Date(T0.getTime() + 15 * 60_000);
    const secondRun = await makeHubApp({ pultPath, now: () => current, alerts });
    await runAlertTick(secondRun.db, current, secondRun.app.pultAlerts);
    expect(titles.filter((title) => !title.includes("плат"))).toEqual(["Сервер не отвечает"]);
    const incidents = listIncidents(secondRun.db);
    expect(incidents).toHaveLength(1);
    expect(incidents[0]).toMatchObject({
      startedAt: new Date(T0.getTime() + SILENCE_TIMEOUT_MS).toISOString(),
      endedAt: null,
    });
    await secondRun.close();
  });

  it.each([
    ["падает по кругу: запуск раз в минуту, живёт 2 секунды", 6, 58_000, 2_000],
    ["три простоя по 100 секунд, между ними 10 секунд работы", 3, 100_000, 10_000],
  ])("серия коротких перезапусков (%s): живой сервер не падает", async (_name, starts, downMs, upMs) => {
    const pultPath = tempDbFile();
    const seed = openDb(pultPath);
    upsertResource(seed, server("srv", "FirstVDS"));
    insertMeasurement(seed, {
      id: "m0",
      resourceId: "srv",
      measuredAt: T0.toISOString(),
      cpuPercent: 1,
      memoryUsedGb: 1,
      memoryTotalGb: 2,
      diskPercent: 10,
      containers: null,
      startedAt: null,
      rebootPending: false,
    });
    seed.close();
    const oldHub = openHubDb(hubDbPath(pultPath));
    markPultAlive(oldHub, new Date(T0.getTime() + 5_000));
    oldHub.close();

    let current = new Date(T0.getTime() + 5_000);
    const { titles, alerts } = recordingAlerts();
    for (let start = 0; start <= starts; start += 1) {
      current = new Date(current.getTime() + downMs);
      const run = await makeHubApp({ pultPath, now: () => current, alerts });
      current = new Date(current.getTime() + (start === starts ? 60_000 : upMs));
      await runAlertTick(run.db, current, run.app.pultAlerts);
      expect(listIncidents(run.db)).toEqual([]);
      await run.close();
    }
    expect(titles.filter((title) => !title.includes("плат"))).toEqual([]);
  });

  it("старше месяца сворачивает поминутные в почасовые, старше года удаляет; повтор идемпотентен", () => {
    const db = openDb(":memory:");
    upsertResource(db, server("srv"));
    const now = new Date("2026-12-01T12:00:00.000Z");
    const base = {
      resourceId: "srv",
      memoryTotalGb: 8,
      containers: 2,
      startedAt: "2026-10-01T00:00:00.000Z",
      rebootPending: false,
    };
    const old = new Date(now.getTime() - 40 * 86_400_000);
    const oldHour = new Date(Date.UTC(old.getUTCFullYear(), old.getUTCMonth(), old.getUTCDate(), 10, 0, 0));
    insertMeasurement(db, {
      ...base,
      id: "old-1",
      measuredAt: oldHour.toISOString(),
      cpuPercent: 10,
      memoryUsedGb: 1,
      diskPercent: 40,
      cpuCount: 4,
      diskTotalGb: 100,
      diskFreeGb: 50,
      disks: [{ mount: "/", totalGb: 100, freeGb: 60, percent: 40 }],
      containers: 1,
      rebootPending: false,
      failedServices: ["old.service"],
    });
    insertMeasurement(db, {
      ...base,
      id: "old-2",
      measuredAt: new Date(oldHour.getTime() + 30 * 60_000).toISOString(),
      cpuPercent: 30,
      memoryUsedGb: 3,
      diskPercent: 60,
      cpuCount: 8,
      diskTotalGb: 120,
      diskFreeGb: 17,
      disks: [
        { mount: "/", totalGb: 120, freeGb: 48, percent: 60 },
        { mount: "/mnt/backup", totalGb: 100, freeGb: 9, percent: 91 },
      ],
      containers: null,
      rebootPending: true,
      failedServices: ["new.service"],
    });
    insertMeasurement(db, {
      ...base,
      id: "old-next-hour",
      measuredAt: new Date(oldHour.getTime() + 60 * 60_000).toISOString(),
      cpuPercent: 50,
      memoryUsedGb: 4,
      diskPercent: 70,
      containers: null,
      rebootPending: false,
    });
    insertMeasurement(db, {
      ...base,
      id: "recent",
      measuredAt: new Date(now.getTime() - 5 * 86_400_000).toISOString(),
      cpuPercent: 5,
      memoryUsedGb: 2,
      diskPercent: 20,
      containers: 3,
      rebootPending: false,
    });
    insertMeasurement(db, {
      ...base,
      id: "too-old",
      measuredAt: new Date(now.getTime() - 366 * 86_400_000).toISOString(),
      cpuPercent: 1,
      memoryUsedGb: 1,
      diskPercent: 1,
      containers: 0,
      rebootPending: false,
    });

    const first = compactMeasurements(db, now);
    expect(first.rolledUpHours).toBe(2);
    expect(first.deleted).toBe(4);
    const rows = db.raw.prepare("SELECT * FROM measurements ORDER BY id").all() as Array<Record<string, unknown>>;
    expect(rows.map((row) => row.id).sort()).toEqual([
      "hour:srv:2026-10-22T10",
      "hour:srv:2026-10-22T11",
      "recent",
    ]);
    const rolled = rows.find((row) => row.id === "hour:srv:2026-10-22T10")!;
    expect(rolled).toMatchObject({
      resource_id: "srv",
      cpu_percent: 20,
      memory_used_gb: 2,
      disk_percent: 50,
      cpu_count: 8,
      disk_total_gb: 120,
      disk_free_gb: 17,
      disks: JSON.stringify([
        { mount: "/", totalGb: 120, freeGb: 48, percent: 60 },
        { mount: "/mnt/backup", totalGb: 100, freeGb: 9, percent: 91 },
      ]),
      containers: 1,
      reboot_pending: 1,
      failed_services: '["new.service"]',
    });
    expect(rolled.measured_at).toBe(new Date(oldHour.getTime() + 30 * 60_000).toISOString());
    expect(rows.find((row) => row.id === "too-old")).toBeUndefined();

    const second = compactMeasurements(db, now);
    expect(second).toEqual({ rolledUpHours: 0, deleted: 0 });
    const rowsAgain = db.raw.prepare("SELECT id FROM measurements ORDER BY id").all() as Array<{ id: string }>;
    expect(rowsAgain.map((row) => row.id)).toEqual(rows.map((row) => row.id).sort());
  });

  it("свёртка за час хранит среднее процентов памяти, а не отношение средних", () => {
    const db = openDb(":memory:");
    upsertResource(db, server("srv"));
    const now = new Date("2026-12-01T12:00:00.000Z");
    const oldHour = new Date("2026-10-22T10:00:00.000Z");
    const base = {
      resourceId: "srv",
      cpuPercent: 4,
      diskPercent: 0,
      containers: null,
      startedAt: "2026-10-01T00:00:00.000Z",
      rebootPending: false,
    };
    // RAM увеличили внутри часа: (4/8 = 50 % + 4/16 = 25 %) / 2 = 37.5 %.
    insertMeasurement(db, {
      ...base,
      id: "ram-1",
      measuredAt: oldHour.toISOString(),
      memoryUsedGb: 4,
      memoryTotalGb: 8,
    });
    insertMeasurement(db, {
      ...base,
      id: "ram-2",
      measuredAt: new Date(oldHour.getTime() + 30 * 60_000).toISOString(),
      memoryUsedGb: 4,
      memoryTotalGb: 16,
    });
    expect(compactMeasurements(db, now).rolledUpHours).toBe(1);
    const row = db.raw
      .prepare("SELECT memory_used_gb, memory_total_gb FROM measurements WHERE id = ?")
      .get("hour:srv:2026-10-22T10") as { memory_used_gb: number; memory_total_gb: number };
    expect(row.memory_total_gb).toBe(12);
    expect((row.memory_used_gb / row.memory_total_gb) * 100).toBeCloseTo(37.5);
    db.close();
  });
});

describe("server/ingest проверки и тревоги", () => {
  function fakeWebhook() {
    const titles: string[] = [];
    const fetchFn = (async (_url: unknown, init?: RequestInit) => {
      titles.push((JSON.parse(String(init?.body)) as { title: string }).title);
      return { status: 204 } as Response;
    }) as typeof fetch;
    const runtime = buildAlertRuntime(
      { webhookUrl: "https://hooks.invalid/x", publicUrl: ORIGIN, smtp: null, mailTo: null },
      { fetch: fetchFn, mailer: null },
    );
    return { titles, runtime };
  }

  it("служба упала: тревога с третьей неудачи, поднялась — конец; убранная из конфига проверка исчезает", async () => {
    let current = new Date(T0);
    const db = openDb(":memory:");
    upsertResource(db, server("srv", "FirstVDS"));
    const app = await makeApp(db, () => current);
    const { token } = await createKey(app, "srv");
    const { titles, runtime } = fakeWebhook();
    const send = async (minute: number, checks: unknown[]) => {
      current = new Date(T0.getTime() + minute * 60_000);
      const response = await app.inject({
        method: "POST",
        url: "/ingest",
        headers: { "x-pult-key": token },
        payload: ingestPayload({ checks }),
      });
      expect(response.statusCode).toBe(200);
      await runAlertTick(db, current, runtime);
    };
    const own = () => titles.filter((title) => !title.includes("плат"));
    const failed = [{ kind: "unit", name: "очередь", ok: false, error: "failed/1" }];

    await send(0, failed);
    await send(1, failed);
    expect(own()).toEqual([]);
    await send(2, failed);
    expect(own()).toEqual(["Служба не работает"]);
    await send(3, [{ kind: "unit", name: "очередь", ok: true }]);
    expect(own()).toEqual(["Служба не работает", "Снова работает"]);

    for (const minute of [4, 5, 6]) await send(minute, failed);
    expect(own()).toHaveLength(3);
    // Проверку убрали из конфига сервера: она исчезает молча.
    await send(7, []);
    expect(listChecks(db)).toEqual([]);
    expect(own()).toHaveLength(3);
  });

  it("«судить рано» не стирает прежний итог проверки", async () => {
    let current = new Date(T0);
    const db = openDb(":memory:");
    upsertResource(db, server("srv"));
    const app = await makeApp(db, () => current);
    const { token } = await createKey(app, "srv");
    const send = async (check: Record<string, unknown>) => {
      const response = await app.inject({
        method: "POST",
        url: "/ingest",
        headers: { "x-pult-key": token },
        payload: ingestPayload({ checks: [{ kind: "unit", name: "копия", ...check }] }),
      });
      expect(response.statusCode).toBe(200);
    };
    await send({ ok: true });
    current = new Date(T0.getTime() + 60_000);
    await send({ ok: false, pending: true, error: "выполняется" });
    expect(listChecks(db)[0]).toMatchObject({
      lastSuccessAt: T0.toISOString(),
      lastErrorAt: null,
    });
  });

  it("слишком длинное имя и ошибка обрезаются, замер не теряется", async () => {
    const db = openDb(":memory:");
    upsertResource(db, server("srv"));
    const app = await makeApp(db, () => T0);
    const { token } = await createKey(app, "srv");
    const response = await app.inject({
      method: "POST",
      url: "/ingest",
      headers: { "x-pult-key": token },
      payload: ingestPayload({
        checks: [{ kind: "backup", name: "и".repeat(300), ok: false, error: "о".repeat(2000) }],
      }),
    });
    expect(response.statusCode).toBe(200);
    expect(listChecks(db)[0]!.target).toHaveLength(200);
    expect(listChecks(db)[0]!.lastError).toHaveLength(1000);
  });
});
