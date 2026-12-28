import { dirname, join } from "node:path";
import { isLocale, type Locale } from "../i18n/index.js";
import { SESSION_TTL_MS } from "./sessions.repo.js";
import { openMigratedDb, transaction, type Migration, type PultDb } from "./db.js";
import { assertValidSpaceId, createSpaceId } from "./spaces.js";

/**
 * Общий файл `hub.sqlite` рядом с `PULT_DB_PATH`: люди, их пространства,
 * входы, приглашения, ключи MCP и указатель «хеш ключа сборщика → пространство».
 * Данные самих людей (ресурсы, оплаты, замеры) сюда не попадают — они лежат
 * в отдельных базах пространств (`spaces.ts`).
 */
export type HubDb = PultDb;

export const HUB_MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    sql: `
      CREATE TABLE people (
        sub TEXT PRIMARY KEY,
        name TEXT,
        space_id TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL
      );

      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        sub TEXT NOT NULL REFERENCES people(sub) ON DELETE CASCADE,
        name TEXT,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL
      );

      CREATE INDEX sessions_expires_at ON sessions(expires_at);
      CREATE INDEX sessions_sub ON sessions(sub);

      CREATE TABLE invitations (
        token_hash TEXT PRIMARY KEY,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        used_by_sub TEXT REFERENCES people(sub) ON DELETE SET NULL,
        used_at TEXT
      );

      CREATE INDEX invitations_expires_at ON invitations(expires_at);

      CREATE TABLE mcp_keys (
        id TEXT PRIMARY KEY,
        sub TEXT NOT NULL REFERENCES people(sub) ON DELETE CASCADE,
        token_hash TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        access TEXT NOT NULL CHECK (access IN ('read', 'write')),
        created_at TEXT NOT NULL,
        last_used_at TEXT,
        revoked_at TEXT
      );

      CREATE INDEX mcp_keys_sub ON mcp_keys(sub);

      CREATE TABLE builder_key_spaces (
        token_hash TEXT PRIMARY KEY,
        space_id TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE INDEX builder_key_spaces_space ON builder_key_spaces(space_id);
    `,
  },
  {
    version: 2,
    sql: `
      ALTER TABLE invitations ADD COLUMN id TEXT;
      ALTER TABLE invitations ADD COLUMN revoked_at TEXT;
      CREATE UNIQUE INDEX invitations_id ON invitations(id);

      CREATE TABLE hub_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `,
  },
  {
    version: 3,
    sql: `
      ALTER TABLE invitations ADD COLUMN label TEXT;
    `,
  },
  {
    version: 4,
    sql: `
      CREATE TABLE telegram_links (
        space_id TEXT PRIMARY KEY,
        chat_id TEXT NOT NULL,
        username TEXT,
        linked_at TEXT NOT NULL
      );

      CREATE TABLE telegram_codes (
        code_hash TEXT PRIMARY KEY,
        space_id TEXT NOT NULL,
        expires_at TEXT NOT NULL
      );

      CREATE INDEX telegram_codes_space ON telegram_codes(space_id);
    `,
  },
  {
    // Язык браузера при последнем входе: тревоги пространства без явного
    // выбора языка приходят на нём. NULL у старых людей и входов без заголовка.
    version: 5,
    sql: `
      ALTER TABLE people ADD COLUMN locale TEXT;
    `,
  },
];

export const CURRENT_HUB_SCHEMA_VERSION = HUB_MIGRATIONS[HUB_MIGRATIONS.length - 1]!.version;

export function hubDbPath(pultDbPath: string): string {
  if (pultDbPath === ":memory:") return ":memory:";
  return join(dirname(pultDbPath), "hub.sqlite");
}

export function openHubDb(path: string): HubDb {
  return openMigratedDb(path, HUB_MIGRATIONS, "База hub");
}

export function getHubMeta(hub: HubDb, key: string): string | null {
  const row = hub.raw.prepare("SELECT value FROM hub_meta WHERE key = ?").get(key) as
    | { value?: unknown }
    | undefined;
  return typeof row?.value === "string" ? row.value : null;
}

export function setHubMeta(hub: HubDb, key: string, value: string): void {
  hub.raw
    .prepare(
      `INSERT INTO hub_meta (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    )
    .run(key, value);
}

export type Person = {
  sub: string;
  name: string | null;
  spaceId: string;
  createdAt: string;
  /** Язык браузера при последнем входе; null — не записан или старая база. */
  locale: Locale | null;
};

type PersonRow = {
  sub: string;
  name: string | null;
  space_id: string;
  created_at: string;
  locale?: string | null;
};

function rowToPerson(row: PersonRow): Person {
  return {
    sub: row.sub,
    name: row.name ?? null,
    spaceId: row.space_id,
    createdAt: row.created_at,
    locale: isLocale(row.locale) ? row.locale : null,
  };
}

export function getPersonBySub(hub: HubDb, sub: string): Person | null {
  const row = hub.raw.prepare("SELECT * FROM people WHERE sub = ?").get(sub) as
    | PersonRow
    | undefined;
  return row ? rowToPerson(row) : null;
}

export function getPersonBySpaceId(hub: HubDb, spaceId: string): Person | null {
  const row = hub.raw.prepare("SELECT * FROM people WHERE space_id = ?").get(spaceId) as
    | PersonRow
    | undefined;
  return row ? rowToPerson(row) : null;
}

/** Все люди и их пространства — для фоновых задач по всем пространствам. */
export function listPeople(hub: HubDb): Person[] {
  const rows = hub.raw
    .prepare("SELECT * FROM people ORDER BY created_at, sub")
    .all() as PersonRow[];
  return rows.map(rowToPerson);
}

export function listSpaceIds(hub: HubDb): string[] {
  return listPeople(hub).map((person) => person.spaceId);
}

export function createPerson(
  hub: HubDb,
  input: { sub: string; name?: string | null; createdAt: string },
): Person {
  if (input.sub.trim().length === 0) throw new Error("Пустой sub человека");
  const createdAtMs = Date.parse(input.createdAt);
  if (!Number.isFinite(createdAtMs)) {
    throw new RangeError(`Некорректное ISO-время: ${input.createdAt}`);
  }
  const person: Person = {
    sub: input.sub,
    name: input.name ?? null,
    spaceId: createSpaceId(),
    createdAt: new Date(createdAtMs).toISOString(),
    locale: null,
  };
  hub.raw
    .prepare("INSERT INTO people (sub, name, space_id, created_at) VALUES (?, ?, ?, ?)")
    .run(person.sub, person.name, person.spaceId, person.createdAt);
  return person;
}

/** Запомнить язык браузера при входе человека (последний вход главнее). */
export function setPersonLocale(hub: HubDb, sub: string, locale: Locale): void {
  hub.raw.prepare("UPDATE people SET locale = ? WHERE sub = ?").run(locale, sub);
}

export type HubSession = {
  id: string;
  sub: string;
  name: string | null;
  createdAt: string;
  expiresAt: string;
};

type HubSessionRow = {
  id: string;
  sub: string;
  name: string | null;
  created_at: string;
  expires_at: string;
};

export function getHubSession(hub: HubDb, id: string, now: Date): HubSession | null {
  const row = hub.raw.prepare("SELECT * FROM sessions WHERE id = ?").get(id) as
    | HubSessionRow
    | undefined;
  if (!row) return null;
  const expiresAt = Date.parse(row.expires_at);
  if (!Number.isFinite(expiresAt) || expiresAt <= now.getTime()) return null;
  return {
    id: row.id,
    sub: row.sub,
    name: row.name ?? null,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
  };
}

export type BuilderKeySpace = {
  tokenHash: string;
  spaceId: string;
  createdAt: string;
};

type BuilderKeySpaceRow = {
  token_hash: string;
  space_id: string;
  created_at: string;
};

export function bindBuilderKeySpace(
  hub: HubDb,
  input: { tokenHash: string; spaceId: string; createdAt: string },
): void {
  const spaceId = assertValidSpaceId(input.spaceId);
  hub.raw
    .prepare(
      `INSERT INTO builder_key_spaces (token_hash, space_id, created_at) VALUES (?, ?, ?)
       ON CONFLICT(token_hash) DO UPDATE SET space_id = excluded.space_id`,
    )
    .run(input.tokenHash, spaceId, input.createdAt);
}

export function findBuilderKeySpace(hub: HubDb, tokenHash: string): BuilderKeySpace | null {
  const row = hub.raw
    .prepare("SELECT * FROM builder_key_spaces WHERE token_hash = ?")
    .get(tokenHash) as BuilderKeySpaceRow | undefined;
  if (!row) return null;
  return {
    tokenHash: row.token_hash,
    spaceId: row.space_id,
    createdAt: row.created_at,
  };
}

/** Снять указатель отозванного ключа: старый ключ больше не ведёт в пространство. */
export function unbindBuilderKeySpace(hub: HubDb, tokenHash: string): boolean {
  const result = hub.raw
    .prepare("DELETE FROM builder_key_spaces WHERE token_hash = ?")
    .run(tokenHash);
  return Number(result.changes) > 0;
}

function parseIso(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function latestLegacyName(legacyDb: PultDb, ownerSub: string): string | null {
  const row = legacyDb.raw
    .prepare(
      `SELECT name FROM sessions
        WHERE sub = ? AND name IS NOT NULL AND trim(name) <> ''
        ORDER BY julianday(created_at) DESC, id DESC
        LIMIT 1`,
    )
    .get(ownerSub) as { name?: unknown } | undefined;
  return typeof row?.name === "string" && row.name.trim().length > 0 ? row.name : null;
}

type LegacySessionRow = {
  id: string;
  sub: string;
  name: string | null;
  created_at: string;
  expires_at: string;
};

function replaceOwnerSessions(
  hub: HubDb,
  legacyDb: PultDb,
  ownerSub: string,
  nowMs: number,
): number {
  const rows = legacyDb.raw
    .prepare("SELECT id, sub, name, created_at, expires_at FROM sessions ORDER BY id")
    .all() as LegacySessionRow[];
  // Старая версия копировала сессии в hub при каждом запуске, а выход удалял
  // их только из pult.sqlite. До переключения на hub сверяем копии с
  // активными сессиями старой базы: вышедшие до обновления не оживают.
  hub.raw.prepare("DELETE FROM sessions WHERE sub = ?").run(ownerSub);
  let copied = 0;
  const insert = hub.raw.prepare(
    `INSERT INTO sessions (id, sub, name, created_at, expires_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(id) DO NOTHING`,
  );
  for (const row of rows) {
    if (row.id.length === 0) continue;
    // Старая база могла принадлежать только владельцу: чужие сессии не переносим.
    if (row.sub !== ownerSub) continue;
    const createdMs = parseIso(row.created_at);
    const expiresMs = parseIso(row.expires_at);
    if (createdMs === null || expiresMs === null) continue;
    if (expiresMs <= nowMs || createdMs + SESSION_TTL_MS <= nowMs) continue;
    const result = insert.run(
      row.id,
      row.sub,
      row.name ?? null,
      new Date(createdMs).toISOString(),
      new Date(expiresMs).toISOString(),
    );
    copied += Number(result.changes);
  }
  return copied;
}

type LegacyBuilderKeyRow = {
  token_hash: string;
  created_at: string;
};

function copyActiveBuilderKeys(
  hub: HubDb,
  legacyDb: PultDb,
  spaceId: string,
  nowIso: string,
): number {
  const rows = legacyDb.raw
    .prepare("SELECT token_hash, created_at FROM builder_keys WHERE revoked_at IS NULL ORDER BY id")
    .all() as LegacyBuilderKeyRow[];
  // Как и с сессиями: указатели, скопированные старой версией для
  // отозванных/удалённых ключей, не должны пережить переключение на hub.
  hub.raw.prepare("DELETE FROM builder_key_spaces WHERE space_id = ?").run(spaceId);
  let copied = 0;
  const insert = hub.raw.prepare(
    `INSERT INTO builder_key_spaces (token_hash, space_id, created_at) VALUES (?, ?, ?)
     ON CONFLICT(token_hash) DO NOTHING`,
  );
  for (const row of rows) {
    if (row.token_hash.length === 0) continue;
    const createdMs = parseIso(row.created_at);
    const createdAt = createdMs === null ? nowIso : new Date(createdMs).toISOString();
    const result = insert.run(row.token_hash, spaceId, createdAt);
    copied += Number(result.changes);
  }
  return copied;
}

/** Отметка в hub: старые сессии и ключи сборщика уже перенесены (один раз). */
export const LEGACY_IMPORT_META_KEY = "legacy_import_v1";

export type OwnerBootstrapResult = {
  person: Person;
  createdPerson: boolean;
  copiedSessions: number;
  copiedBuilderKeys: number;
};

/**
 * Первый запуск на старой базе: `pult.sqlite` остаётся на своём месте и
 * становится пространством `ownerSub`. Заводим человека с серверным id
 * пространства, переносим действующие сессии владельца и указатели активных
 * ключей сборщиков в hub. Всё в одной транзакции: обрыв посередине откатывает
 * записи, повторный запуск ничего не дублирует.
 */
export function bootstrapOwnerSpace(options: {
  hub: HubDb;
  legacyDb: PultDb;
  ownerSub: string;
  now?: Date;
}): OwnerBootstrapResult {
  const { hub, legacyDb, ownerSub } = options;
  if (ownerSub.trim().length === 0) {
    throw new Error("PULT_OWNER_SUB пуст — некому отдать старое пространство");
  }
  const now = options.now ?? new Date();
  const nowMs = now.getTime();
  if (!Number.isFinite(nowMs)) throw new Error("Некорректная дата запуска");
  const nowIso = now.toISOString();

  return transaction(hub, () => {
    let person = getPersonBySub(hub, ownerSub);
    let createdPerson = false;
    if (!person) {
      person = createPerson(hub, {
        sub: ownerSub,
        name: latestLegacyName(legacyDb, ownerSub),
        createdAt: nowIso,
      });
      createdPerson = true;
    }
    const spaceId = assertValidSpaceId(person.spaceId);
    // Перенос из старой базы — ровно один раз. Без отметки вышедший человек
    // после перезапуска получал бы старую сессию из pult.sqlite обратно, а
    // отозванный ключ сборщика возвращался бы в hub. Отметка пишется в той же
    // транзакции: обрыв откатывает и перенос, и отметку.
    const alreadyImported = getHubMeta(hub, LEGACY_IMPORT_META_KEY) !== null;
    const copiedSessions = alreadyImported
      ? 0
      : replaceOwnerSessions(hub, legacyDb, ownerSub, nowMs);
    const copiedBuilderKeys = alreadyImported
      ? 0
      : copyActiveBuilderKeys(hub, legacyDb, spaceId, nowIso);
    if (!alreadyImported) setHubMeta(hub, LEGACY_IMPORT_META_KEY, nowIso);
    return { person, createdPerson, copiedSessions, copiedBuilderKeys };
  });
}
