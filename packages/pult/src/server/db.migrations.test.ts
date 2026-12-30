import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { CURRENT_SCHEMA_VERSION, MIGRATIONS, openDb, type PultDb } from "./db.js";
import { listProjects } from "./projects.repo.js";
import { getResource } from "./resources.repo.js";
import { getSettings } from "./settings.repo.js";
import { getCheck, latestMeasurements, upsertCheck } from "./telemetry.repo.js";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDbFile(): string {
  const dir = mkdtempSync(join(tmpdir(), "pult-mig-"));
  dirs.push(dir);
  return join(dir, "pult.sqlite");
}

function pragmaNumber(db: PultDb, pragma: string): number {
  const row = db.raw.prepare(`PRAGMA ${pragma}`).get() as Record<string, number> | undefined;
  return Number(row?.[pragma] ?? 0);
}

function tableNames(db: PultDb): string[] {
  return (
    db.raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as Array<{
      name: string;
    }>
  ).map((row) => row.name);
}

function snapshot(db: PultDb): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const table of ["resources", "projects", "settings", "payments"]) {
    result[table] = db.raw.prepare(`SELECT * FROM ${table} ORDER BY id`).all();
  }
  return result;
}

const EXPECTED_TABLES = [
  "builder_keys",
  "checks",
  "incidents",
  "measurements",
  "model_limits",
  "payments",
  "projects",
  "resources",
  "sent_alerts",
  "sessions",
  "settings",
];

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const tsxBin = resolve(packageRoot, "node_modules/.bin/tsx");

const OPEN_DB_CHILD = `
import { openDb } from "./src/server/db.ts";
console.log("ready");
try {
  const db = openDb(process.env.PULT_RACE_DB);
  console.log("ok");
  db.close();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
`;

function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

function startOpenDbChild(file: string) {
  const child = spawn(tsxBin, ["-e", OPEN_DB_CHILD], {
    cwd: packageRoot,
    env: { ...process.env, PULT_RACE_DB: file },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  const ready = new Promise<void>((resolveReady, reject) => {
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
      if (stdout.includes("ready")) resolveReady();
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.once("error", reject);
    child.once("exit", (code) => {
      if (!stdout.includes("ready")) {
        reject(new Error(`процесс вышел до ready (${code}): ${stderr}`));
      }
    });
  });
  const done = new Promise<{ code: number | null; stdout: string; stderr: string }>(
    (resolveDone, reject) => {
      child.once("error", reject);
      child.once("exit", (code) => resolveDone({ code, stdout, stderr }));
    },
  );
  return { child, ready, done };
}

describe("server/db миграции", () => {
  it("файловая база включает WAL, внешние ключи и применяет миграции до последней версии", () => {
    const db = openDb(tempDbFile());
    const journal = db.raw.prepare("PRAGMA journal_mode").get() as { journal_mode?: string };
    expect(journal.journal_mode).toBe("wal");
    expect(pragmaNumber(db, "foreign_keys")).toBe(1);
    expect(pragmaNumber(db, "user_version")).toBe(CURRENT_SCHEMA_VERSION);

    const tables = tableNames(db);
    for (const name of EXPECTED_TABLES) {
      expect(tables, name).toContain(name);
    }
    db.close();
  });

  it("база прошлой версии открывается новой программой: миграции применились, данные на месте; повторный старт ничего не меняет", () => {
    const file = tempDbFile();
    const legacy = new DatabaseSync(file);
    legacy.exec("PRAGMA journal_mode = WAL");
    legacy.exec(MIGRATIONS[0]!.sql);
    legacy.exec("PRAGMA user_version = 1");
    legacy
      .prepare("INSERT INTO resources (id, kind, name, payment, ownership) VALUES (?, ?, ?, ?, ?)")
      .run("old-server", "server", "Старый сервер", "manual", "own");
    legacy
      .prepare("INSERT INTO projects (id, name, sort_order) VALUES (?, ?, ?)")
      .run("old-project", "Старый проект", 3);
    legacy
      .prepare("INSERT INTO settings (id, data) VALUES (1, ?)")
      .run(
        JSON.stringify({
          thresholds: { serverDays: 9, domainDays: 30, otherDays: 3 },
          alerts: { payment: true, server: true, site: true, backup: true, disk: true, modelLimit: true },
          showForeign: false,
        }),
      );
    legacy.close();

    const first = openDb(file);
    expect(pragmaNumber(first, "user_version")).toBe(CURRENT_SCHEMA_VERSION);
    expect(getResource(first, "old-server")).toMatchObject({
      id: "old-server",
      name: "Старый сервер",
      payment: "manual",
      ownership: "own",
      paidUntil: null,
    });
    expect(listProjects(first)).toEqual([{ id: "old-project", name: "Старый проект", order: 3 }]);
    const tablesAfter = tableNames(first);
    for (const name of EXPECTED_TABLES) {
      expect(tablesAfter, name).toContain(name);
    }
    const before = snapshot(first);
    first.close();

    const second = openDb(file);
    expect(pragmaNumber(second, "user_version")).toBe(CURRENT_SCHEMA_VERSION);
    expect(tableNames(second)).toEqual(tablesAfter);
    expect(snapshot(second)).toEqual(before);
    expect(getResource(second, "old-server")?.name).toBe("Старый сервер");
    second.close();
  });

  it("база v2 с существующим входом открывается программой v3: имя стало NULL, данные на месте", () => {
    const file = tempDbFile();
    const legacy = new DatabaseSync(file);
    legacy.exec("PRAGMA journal_mode = WAL");
    for (const migration of MIGRATIONS.filter((item) => item.version <= 2)) {
      legacy.exec(migration.sql);
    }
    legacy.exec("PRAGMA user_version = 2");
    legacy
      .prepare("INSERT INTO sessions (id, sub, created_at, expires_at) VALUES (?, ?, ?, ?)")
      .run(
        "legacy-session",
        "owner",
        "2026-11-01T00:00:00.000Z",
        "2026-12-01T00:00:00.000Z",
      );
    legacy.close();

    const db = openDb(file);
    expect(pragmaNumber(db, "user_version")).toBe(CURRENT_SCHEMA_VERSION);
    const row = db.raw.prepare("SELECT * FROM sessions WHERE id = ?").get("legacy-session") as
      | Record<string, unknown>
      | undefined;
    expect(row).toMatchObject({
      id: "legacy-session",
      sub: "owner",
      name: null,
      created_at: "2026-11-01T00:00:00.000Z",
      expires_at: "2026-12-01T00:00:00.000Z",
    });
    db.close();
  });

  it("база v6 с замерами открывается v7: столбцы ядер и диска добавлены, замеры на месте", () => {
    const file = tempDbFile();
    const legacy = new DatabaseSync(file);
    legacy.exec("PRAGMA journal_mode = WAL");
    for (const migration of MIGRATIONS.filter((item) => item.version <= 6)) {
      legacy.exec(migration.sql);
    }
    legacy.exec("PRAGMA user_version = 6");
    legacy
      .prepare("INSERT INTO resources (id, kind, name, payment, ownership) VALUES (?, ?, ?, ?, ?)")
      .run("old-server", "server", "Старый сервер", "manual", "own");
    legacy
      .prepare(
        `INSERT INTO measurements (
           id, resource_id, measured_at, cpu_percent, memory_used_gb, memory_total_gb,
           disk_percent, containers, started_at, reboot_pending, failed_services
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        "old-measurement",
        "old-server",
        "2026-11-18T10:00:00.000Z",
        4,
        5.7,
        11.6,
        86,
        17,
        "2026-11-16T21:28:00.000Z",
        0,
        null,
      );
    legacy.close();

    const db = openDb(file);
    expect(pragmaNumber(db, "user_version")).toBe(CURRENT_SCHEMA_VERSION);
    const row = db.raw
      .prepare("SELECT * FROM measurements WHERE id = ?")
      .get("old-measurement") as Record<string, unknown> | undefined;
    expect(row).toMatchObject({
      id: "old-measurement",
      resource_id: "old-server",
      cpu_percent: 4,
      disk_percent: 86,
      cpu_count: null,
      disk_total_gb: null,
      disk_free_gb: null,
    });
    expect(latestMeasurements(db)).toMatchObject([
      {
        id: "old-measurement",
        resourceId: "old-server",
        diskPercent: 86,
      },
    ]);
    db.close();
  });

  it("база v7 с замерами открывается v8: колонка disks добавлена, замеры на месте", () => {
    const file = tempDbFile();
    const legacy = new DatabaseSync(file);
    legacy.exec("PRAGMA journal_mode = WAL");
    for (const migration of MIGRATIONS.filter((item) => item.version <= 7)) {
      legacy.exec(migration.sql);
    }
    legacy.exec("PRAGMA user_version = 7");
    legacy
      .prepare("INSERT INTO resources (id, kind, name, payment, ownership) VALUES (?, ?, ?, ?, ?)")
      .run("old-server", "server", "Старый сервер", "manual", "own");
    const insert = legacy.prepare(
      `INSERT INTO measurements (
         id, resource_id, measured_at, cpu_percent, memory_used_gb, memory_total_gb,
         disk_percent, cpu_count, disk_total_gb, disk_free_gb, containers,
         started_at, reboot_pending, failed_services
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    insert.run(
      "old-1",
      "old-server",
      "2026-11-18T09:00:00.000Z",
      4,
      5.7,
      11.6,
      86,
      4,
      120,
      17,
      17,
      null,
      0,
      null,
    );
    insert.run(
      "old-2",
      "old-server",
      "2026-11-18T10:00:00.000Z",
      8,
      5.9,
      11.6,
      87,
      8,
      120,
      16,
      18,
      null,
      0,
      '["old.service"]',
    );
    legacy.close();

    const db = openDb(file);
    expect(pragmaNumber(db, "user_version")).toBe(CURRENT_SCHEMA_VERSION);
    const columns = (
      db.raw.prepare("PRAGMA table_info(measurements)").all() as Array<{ name: string }>
    ).map((column) => column.name);
    expect(columns).toContain("disks");
    const count = (
      db.raw.prepare("SELECT COUNT(*) AS c FROM measurements").get() as { c: number }
    ).c;
    expect(count).toBe(2);
    const stored = db.raw
      .prepare("SELECT id, disk_percent, disks FROM measurements ORDER BY id")
      .all();
    expect(stored).toEqual([
      { id: "old-1", disk_percent: 86, disks: null },
      { id: "old-2", disk_percent: 87, disks: null },
    ]);
    expect(latestMeasurements(db)).toMatchObject([
      {
        id: "old-2",
        resourceId: "old-server",
        diskPercent: 87,
        cpuCount: 8,
        diskTotalGb: 120,
        diskFreeGb: 16,
      },
    ]);
    db.close();
  });

  it("база прежней схемы v10 с сохранёнными настройками открывается: пороги и тревоги прежние, locale null", () => {
    const file = tempDbFile();
    const legacy = new DatabaseSync(file);
    legacy.exec("PRAGMA journal_mode = WAL");
    for (const migration of MIGRATIONS.filter((item) => item.version <= 10)) {
      legacy.exec(migration.sql);
    }
    legacy.exec("PRAGMA user_version = 10");
    const savedSettings = {
      thresholds: { serverDays: 9, domainDays: 14, otherDays: 2 },
      alerts: {
        payment: false,
        server: true,
        site: false,
        backup: true,
        disk: false,
        modelLimit: true,
        memory: false,
        cpu: true,
      },
      showForeign: false,
    };
    legacy
      .prepare("INSERT INTO settings (id, data) VALUES (1, ?)")
      .run(JSON.stringify(savedSettings));
    legacy.close();

    const db = openDb(file);
    expect(pragmaNumber(db, "user_version")).toBe(CURRENT_SCHEMA_VERSION);
    const parsed = getSettings(db);
    expect(parsed.thresholds).toEqual(savedSettings.thresholds);
    expect(parsed.alerts).toEqual(savedSettings.alerts);
    expect(parsed.showForeign).toBe(false);
    expect(parsed.locale).toBeNull();
    db.close();
  });

  it("база новее программы не открывается", () => {
    const file = tempDbFile();
    const future = new DatabaseSync(file);
    future.exec(`PRAGMA user_version = ${CURRENT_SCHEMA_VERSION + 1}`);
    future.close();
    expect(() => openDb(file)).toThrow(/новее/i);
  });

  it("одновременный первый старт: busy_timeout ставится до WAL и ждёт чужую блокировку", async () => {
    const file = tempDbFile();
    const lock = new DatabaseSync(file);
    // Как у обычного соединения: без busy_timeout COMMIT падает SQLITE_BUSY,
    // если дочерний процесс в этот момент пробует PRAGMA journal_mode = WAL.
    lock.exec("PRAGMA busy_timeout = 5000");
    lock.exec("BEGIN IMMEDIATE");
    const { child, ready, done } = startOpenDbChild(file);
    let finished = false;
    void done.then(() => {
      finished = true;
    });
    try {
      await ready;
      await sleep(400);
      lock.exec("COMMIT");
      lock.close();
      const result = await done;
      expect(result.code, result.stderr).toBe(0);
    } finally {
      if (!finished) child.kill();
      try {
        lock.close();
      } catch {
        // уже закрыта после COMMIT
      }
    }

    const db = openDb(file);
    expect(pragmaNumber(db, "user_version")).toBe(CURRENT_SCHEMA_VERSION);
    expect(tableNames(db)).toContain("resources");
    db.close();
  });

  it("одновременный первый старт: user_version перечитывается под BEGIN IMMEDIATE", async () => {
    const file = tempDbFile();
    const lock = new DatabaseSync(file);
    lock.exec("PRAGMA busy_timeout = 5000");
    lock.exec("PRAGMA journal_mode = WAL");
    lock.exec("BEGIN IMMEDIATE");
    const { child, ready, done } = startOpenDbChild(file);
    let finished = false;
    void done.then(() => {
      finished = true;
    });
    try {
      await ready;
      await sleep(400);
      for (const migration of MIGRATIONS) {
        lock.exec(migration.sql);
        lock.exec(`PRAGMA user_version = ${migration.version}`);
      }
      lock.exec("COMMIT");
      lock.close();
      const result = await done;
      expect(result.code, result.stderr).toBe(0);
    } finally {
      if (!finished) child.kill();
      try {
        lock.close();
      } catch {
        // уже закрыта после COMMIT
      }
    }

    const db = openDb(file);
    expect(pragmaNumber(db, "user_version")).toBe(CURRENT_SCHEMA_VERSION);
    expect(tableNames(db)).toContain("resources");
    db.close();
  });

  it("база v2 со строками sent_alerts без payload: миграция закрывает pending/failed как skipped", () => {
    const file = tempDbFile();
    const legacy = new DatabaseSync(file);
    legacy.exec("PRAGMA journal_mode = WAL");
    legacy.exec(MIGRATIONS[0]!.sql);
    legacy.exec("PRAGMA user_version = 1");
    legacy.exec(MIGRATIONS[1]!.sql);
    legacy.exec("PRAGMA user_version = 2");
    legacy.prepare("INSERT INTO resources (id, kind, name) VALUES (?, ?, ?)").run(
      "srv",
      "server",
      "Сервер",
    );
    const insert = legacy.prepare(
      `INSERT INTO sent_alerts (event_key, kind, resource_id, channel, status, created_at, attempts)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    insert.run("old:pending", "server", "srv", "taskless", "pending", "2026-11-18T10:00:00.000Z", 0);
    insert.run("old:failed", "server", "srv", "taskless", "failed", "2026-11-18T10:00:00.000Z", 2);
    insert.run("old:sent", "server", "srv", "taskless", "sent", "2026-11-18T10:00:00.000Z", 1);
    legacy.close();

    const db = openDb(file);
    const rows = db.raw
      .prepare("SELECT event_key, status, next_attempt_at FROM sent_alerts ORDER BY event_key")
      .all();
    expect(rows).toEqual([
      { event_key: "old:failed", status: "skipped", next_attempt_at: null },
      { event_key: "old:pending", status: "skipped", next_attempt_at: null },
      { event_key: "old:sent", status: "sent", next_attempt_at: null },
    ]);
    db.close();
  });

  it("база v2 со старой проверкой открывается новой программой: новые поля пусты и пишутся", () => {
    const file = tempDbFile();
    const legacy = new DatabaseSync(file);
    legacy.exec(MIGRATIONS[0]!.sql);
    legacy.exec(MIGRATIONS[1]!.sql);
    legacy.exec("PRAGMA user_version = 2");
    legacy
      .prepare("INSERT INTO resources (id, kind, name, payment, ownership) VALUES (?, ?, ?, ?, ?)")
      .run("old-site", "domain", "old-site", "manual", "own");
    legacy
      .prepare(
        "INSERT INTO checks (id, kind, target, resource_id, last_success_at, last_error_at, last_error, manual) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        "old-check",
        "site",
        "https://example.com",
        "old-site",
        "2026-12-20T10:00:00.000Z",
        "2026-12-26T10:00:00.000Z",
        "старая ошибка",
        0,
      );
    legacy.close();

    const db = openDb(file);
    expect(pragmaNumber(db, "user_version")).toBe(CURRENT_SCHEMA_VERSION);
    const check = getCheck(db, "old-check");
    expect(check).toMatchObject({
      id: "old-check",
      kind: "site",
      target: "https://example.com",
      lastSuccessAt: "2026-12-20T10:00:00.000Z",
      lastErrorAt: "2026-12-26T10:00:00.000Z",
      lastError: "старая ошибка",
    });
    expect(check?.certificateExpiresAt).toBeUndefined();
    expect(check?.consecutiveFailures).toBeUndefined();
    expect(check?.checkedAt).toBeUndefined();

    upsertCheck(db, {
      ...check!,
      certificateExpiresAt: "2027-01-05T10:00:00.000Z",
      consecutiveFailures: 2,
      checkedAt: "2026-12-26T12:00:00.000Z",
    });
    expect(getCheck(db, "old-check")).toMatchObject({
      certificateExpiresAt: "2027-01-05T10:00:00.000Z",
      consecutiveFailures: 2,
      checkedAt: "2026-12-26T12:00:00.000Z",
    });
    db.close();
  }, 20_000);

  it("поднимает базу версии 11 и добавляет подключения сервисов, не теряя ресурсы", () => {
    const file = tempDbFile();
    const legacy = new DatabaseSync(file);
    for (const migration of MIGRATIONS.filter((item) => item.version <= 11)) {
      legacy.exec(migration.sql);
    }
    legacy.exec("PRAGMA user_version = 11");
    legacy
      .prepare(
        "INSERT INTO resources (id, kind, name, period, payment, ownership) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run("old-balance", "balance", "Старый баланс", "month", "manual", "own");
    legacy.close();

    const db = openDb(file);
    expect(pragmaNumber(db, "user_version")).toBe(CURRENT_SCHEMA_VERSION);
    expect(CURRENT_SCHEMA_VERSION).toBeGreaterThanOrEqual(13);
    expect(db.raw.prepare("SELECT id, name FROM resources").all()).toEqual([
      expect.objectContaining({ id: "old-balance", name: "Старый баланс" }),
    ]);
    expect(db.raw.prepare("SELECT COUNT(*) AS c FROM connections").get()).toMatchObject({ c: 0 });
    const connectionColumns = (
      db.raw.prepare("PRAGMA table_info(connections)").all() as Array<{ name: string }>
    ).map((column) => column.name);
    expect(connectionColumns).toContain("poll_reason");
    db.close();
  }, 20_000);
});
