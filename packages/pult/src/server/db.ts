import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

/**
 * Слой базы Пульта. Все запросы к `node:sqlite` живут здесь и в соседних
 * `*.repo.ts` — библиотеку можно заменить, не трогая остальной сервер (риск
 * из спеки).
 */
export interface PultDb {
  readonly raw: DatabaseSync;
  ping(): boolean;
  close(): void;
}

export type Migration = {
  version: number;
  sql: string;
};

/**
 * Миграции по номеру версии (`PRAGMA user_version`). Версия 1 — база Пульта
 * (ресурсы, проекты, настройки, отмеченные оплаты), версия 2 — таблицы для
 * соседних задач (замеры, проверки, лимиты, происшествия, входы, ключи
 * сборщиков, отправленные тревоги), версия 3 — имя человека в сессии (для
 * `GET /auth/me`; токены Taskless не храним), версия 4 — у проверок срок
 * сертификата, счётчик неудач подряд и время проверки, версия 5 — очередь
 * доставки тревог (текст, повторы, письмо) и активные условия для пар
 * «началось/кончилось», версия 6 — упавшие службы в замере, версия 7 — ядра
 * и объём/остаток диска в замере, версия 8 — список всех дисков сервера (JSON),
 * версия 9 — индексы для чистки происшествий/тревог и выборки последних 200,
 * версия 10 — адрес вебхука, версия 11 — признак подписки на ИИ `is_ai`
 * (nullable: старые записи читаются как null), версия 12 — подключения сервисов
 * (ключ только шифртекстом), версия 13 — код причины последнего опроса
 * подключения (текст для человека переводится по коду), версия 14 — сумма
 * оплаты в журнале (nullable: старые записи читаются как null), версия 15 —
 * курс пересчёта токенов AnyModel в подключении.
 * Новые миграции только дописываются в конец списка.
 */
export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    sql: `
      CREATE TABLE resources (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        name TEXT NOT NULL,
        hoster TEXT,
        location TEXT,
        console_url TEXT,
        site_url TEXT,
        required INTEGER NOT NULL DEFAULT 1,
        price REAL,
        currency TEXT,
        period TEXT,
        paid_until TEXT,
        payment_day INTEGER,
        payment TEXT NOT NULL DEFAULT 'manual',
        ownership TEXT NOT NULL DEFAULT 'own',
        project_ids TEXT NOT NULL DEFAULT '[]',
        breaks_without TEXT,
        note TEXT,
        balance TEXT,
        quota_account TEXT
      );

      CREATE TABLE projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        sort_order INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE settings (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        data TEXT NOT NULL
      );

      CREATE TABLE payments (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        resource_id TEXT NOT NULL REFERENCES resources(id) ON DELETE CASCADE,
        paid_at TEXT NOT NULL,
        from_paid_until TEXT,
        to_paid_until TEXT NOT NULL,
        payment_day INTEGER,
        source TEXT NOT NULL CHECK (source IN ('manual', 'auto'))
      );

      CREATE INDEX payments_resource_paid_at ON payments(resource_id, paid_at);
    `,
  },
  {
    version: 2,
    sql: `
      CREATE TABLE measurements (
        id TEXT PRIMARY KEY,
        resource_id TEXT NOT NULL REFERENCES resources(id) ON DELETE CASCADE,
        measured_at TEXT NOT NULL,
        cpu_percent REAL NOT NULL,
        memory_used_gb REAL NOT NULL,
        memory_total_gb REAL NOT NULL,
        disk_percent REAL NOT NULL,
        containers INTEGER,
        started_at TEXT,
        reboot_pending INTEGER NOT NULL DEFAULT 0
      );

      CREATE INDEX measurements_resource_time ON measurements(resource_id, measured_at DESC);
      CREATE INDEX measurements_time ON measurements(measured_at);

      CREATE TABLE checks (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        target TEXT NOT NULL,
        resource_id TEXT REFERENCES resources(id) ON DELETE SET NULL,
        last_success_at TEXT,
        last_error_at TEXT,
        last_error TEXT,
        manual INTEGER NOT NULL DEFAULT 0
      );

      CREATE INDEX checks_resource ON checks(resource_id);
      CREATE INDEX checks_kind_target ON checks(kind, target);

      CREATE TABLE model_limits (
        resource_id TEXT NOT NULL REFERENCES resources(id) ON DELETE CASCADE,
        window TEXT NOT NULL,
        fraction REAL NOT NULL,
        resets_at TEXT,
        measured_at TEXT NOT NULL,
        PRIMARY KEY (resource_id, window)
      );

      CREATE TABLE incidents (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        resource_id TEXT REFERENCES resources(id) ON DELETE SET NULL,
        started_at TEXT NOT NULL,
        ended_at TEXT
      );

      CREATE INDEX incidents_resource ON incidents(resource_id);

      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        sub TEXT NOT NULL,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL
      );

      CREATE INDEX sessions_expires_at ON sessions(expires_at);

      CREATE TABLE builder_keys (
        id TEXT PRIMARY KEY,
        resource_id TEXT NOT NULL REFERENCES resources(id) ON DELETE CASCADE,
        token_hash TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL,
        revoked_at TEXT,
        last_seen_at TEXT
      );

      CREATE INDEX builder_keys_resource ON builder_keys(resource_id);

      CREATE TABLE sent_alerts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        event_key TEXT NOT NULL UNIQUE,
        kind TEXT NOT NULL,
        resource_id TEXT REFERENCES resources(id) ON DELETE CASCADE,
        channel TEXT NOT NULL DEFAULT 'taskless',
        status TEXT NOT NULL DEFAULT 'pending',
        created_at TEXT NOT NULL,
        sent_at TEXT,
        attempts INTEGER NOT NULL DEFAULT 0,
        last_error TEXT
      );

      CREATE INDEX sent_alerts_sent_at ON sent_alerts(sent_at);
    `,
  },
  {
    version: 3,
    sql: `
      ALTER TABLE sessions ADD COLUMN name TEXT;
    `,
  },
  {
    version: 4,
    sql: `
      ALTER TABLE checks ADD COLUMN certificate_expires_at TEXT;
      ALTER TABLE checks ADD COLUMN consecutive_failures INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE checks ADD COLUMN checked_at TEXT;
    `,
  },
  {
    version: 5,
    sql: `
      ALTER TABLE sent_alerts ADD COLUMN level TEXT;
      ALTER TABLE sent_alerts ADD COLUMN payload TEXT;
      ALTER TABLE sent_alerts ADD COLUMN last_attempt_at TEXT;
      ALTER TABLE sent_alerts ADD COLUMN next_attempt_at TEXT;
      ALTER TABLE sent_alerts ADD COLUMN email_sent_at TEXT;
      ALTER TABLE sent_alerts ADD COLUMN email_last_error TEXT;

      CREATE INDEX sent_alerts_pending ON sent_alerts(status, next_attempt_at);

      CREATE TABLE alert_conditions (
        condition_key TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        resource_id TEXT,
        started_at TEXT NOT NULL,
        announced INTEGER NOT NULL DEFAULT 0,
        level TEXT NOT NULL DEFAULT 'warn',
        meta TEXT
      );

      -- Старые pending/failed строки v2 без текста тревоги отправить нельзя:
      -- терминально закрываем их, чтобы они не крутились в вечном retry.
      UPDATE sent_alerts
         SET status = 'skipped', next_attempt_at = NULL
       WHERE payload IS NULL AND status IN ('pending', 'failed');
    `,
  },
  {
    version: 6,
    sql: `
      ALTER TABLE measurements ADD COLUMN failed_services TEXT;
    `,
  },
  {
    version: 7,
    sql: `
      ALTER TABLE measurements ADD COLUMN cpu_count INTEGER;
      ALTER TABLE measurements ADD COLUMN disk_total_gb REAL;
      ALTER TABLE measurements ADD COLUMN disk_free_gb REAL;
    `,
  },
  {
    version: 8,
    sql: `
      ALTER TABLE measurements ADD COLUMN disks TEXT;
    `,
  },
  {
    version: 9,
    sql: `
      CREATE INDEX incidents_ended_at ON incidents(ended_at);
      CREATE INDEX incidents_started_at ON incidents(started_at DESC);
      CREATE INDEX sent_alerts_created_at ON sent_alerts(created_at, id);
      CREATE INDEX sent_alerts_status_sent_at ON sent_alerts(status, sent_at);
    `,
  },
  {
    version: 10,
    sql: `
      ALTER TABLE settings ADD COLUMN webhook_url TEXT;
    `,
  },
  {
    version: 11,
    sql: `
      ALTER TABLE resources ADD COLUMN is_ai INTEGER;
    `,
  },
  {
    version: 12,
    sql: `
      CREATE TABLE connections (
        service TEXT PRIMARY KEY,
        resource_id TEXT NOT NULL UNIQUE REFERENCES resources(id) ON DELETE CASCADE,
        secret TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        polled_at TEXT,
        poll_result TEXT
      );
    `,
  },
  {
    version: 13,
    sql: `
      ALTER TABLE connections ADD COLUMN poll_reason TEXT;
    `,
  },
  {
    version: 14,
    sql: `
      ALTER TABLE payments ADD COLUMN amount REAL;
    `,
  },
  {
    version: 15,
    sql: `
      ALTER TABLE connections ADD COLUMN rate REAL;
    `,
  },
];

export const CURRENT_SCHEMA_VERSION = MIGRATIONS[MIGRATIONS.length - 1]!.version;

function userVersion(raw: DatabaseSync): number {
  const row = raw.prepare("PRAGMA user_version").get() as { user_version?: number } | undefined;
  return Number(row?.user_version ?? 0);
}

const BUSY_TIMEOUT_MS = 5000;
const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));

function isBusyError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = (error as Error & { errcode?: number }).errcode;
  return code === 5 || /database is locked|SQLITE_BUSY/i.test(error.message);
}

/** PRAGMA journal_mode не ждёт busy_timeout — SQLITE_BUSY отдаёт сразу. */
function execWithBusyRetry(raw: DatabaseSync, sql: string): void {
  const deadline = Date.now() + BUSY_TIMEOUT_MS;
  for (;;) {
    try {
      raw.exec(sql);
      return;
    } catch (error) {
      if (!isBusyError(error) || Date.now() >= deadline) throw error;
      Atomics.wait(SLEEP_BUFFER, 0, 0, 10);
    }
  }
}

function configure(raw: DatabaseSync): void {
  // busy_timeout и внешние ключи — до переключения на WAL: при одновременном
  // первом старте другого процесса переключение может упереться в его
  // блокировку, и ждать её нужно с уже настроенным таймаутом.
  raw.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
  raw.exec("PRAGMA foreign_keys = ON");
  execWithBusyRetry(raw, "PRAGMA journal_mode = WAL");
}

export function withTransaction<T>(raw: DatabaseSync, fn: () => T): T {
  raw.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    raw.exec("COMMIT");
    return result;
  } catch (error) {
    try {
      raw.exec("ROLLBACK");
    } catch {
      // база могла уже закрыться — исходную ошибку не прячем
    }
    throw error;
  }
}

export function transaction<T>(db: PultDb, fn: () => T): T {
  return withTransaction(db.raw, fn);
}

function migrate(raw: DatabaseSync, migrations: readonly Migration[], label: string): void {
  const latest = migrations[migrations.length - 1]?.version ?? 0;
  // Версию читаем ТОЛЬКО под BEGIN IMMEDIATE: иначе два процесса на свежем
  // файле оба видят user_version = 0, и второй применяет миграцию повторно
  // к уже созданным таблицам.
  raw.exec("BEGIN IMMEDIATE");
  try {
    const current = userVersion(raw);
    if (current > latest) {
      throw new Error(
        `${label} новее программы: схема v${current}, а программа знает только v${latest}`,
      );
    }
    for (const migration of migrations) {
      if (migration.version <= current) continue;
      raw.exec(migration.sql);
      raw.exec(`PRAGMA user_version = ${migration.version}`);
    }
    raw.exec("COMMIT");
  } catch (error) {
    try {
      raw.exec("ROLLBACK");
    } catch {
      // исходную ошибку не прячем
    }
    throw error;
  }
}

function wrapMigratedDb(
  raw: DatabaseSync,
  migrations: readonly Migration[],
  label: string,
): PultDb {
  configure(raw);
  migrate(raw, migrations, label);
  let closed = false;
  return {
    raw,
    ping() {
      if (closed) return false;
      try {
        const row = raw.prepare("SELECT 1 AS ok").get() as { ok?: number } | undefined;
        return row?.ok === 1;
      } catch {
        return false;
      }
    },
    close() {
      if (closed) return;
      closed = true;
      raw.close();
    },
  };
}

export function wrapDb(raw: DatabaseSync): PultDb {
  return wrapMigratedDb(raw, MIGRATIONS, "База");
}

/** Открыть SQLite-файл со своей схемой и миграциями (общий раннер для Пульта и hub). */
export function openMigratedDb(
  path: string,
  migrations: readonly Migration[],
  label = "База",
): PultDb {
  if (path !== ":memory:" && !path.startsWith("file:")) {
    mkdirSync(dirname(path), { recursive: true });
  }
  const raw = new DatabaseSync(path);
  try {
    return wrapMigratedDb(raw, migrations, label);
  } catch (error) {
    try {
      raw.close();
    } catch {
      // закрытие после ошибки миграции не должно прятать причину
    }
    throw error;
  }
}

export function openDb(path: string): PultDb {
  return openMigratedDb(path, MIGRATIONS, "База");
}

export function isPultDb(value: unknown): value is PultDb {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as PultDb).ping === "function" &&
    typeof (value as PultDb).close === "function"
  );
}
