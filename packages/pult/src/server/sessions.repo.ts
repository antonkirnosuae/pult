import type { PultDb } from "./db.js";
import { toUtcIso } from "./iso.js";

export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const SESSION_MAX_AGE_SECONDS = Math.floor(SESSION_TTL_MS / 1000);

/** Вход в Пульт; `id` — хеш ключа из куки (сам ключ в базе не лежит). */
export type Session = {
  id: string;
  sub: string;
  /** Отображаемое имя из id_token; у старых строк без миграции v3 — null. */
  name?: string | null;
  createdAt: string;
  expiresAt: string;
};

type SessionRow = {
  id: string;
  sub: string;
  name: string | null;
  created_at: string;
  expires_at: string;
};

function rowToSession(row: SessionRow): Session {
  return {
    id: row.id,
    sub: row.sub,
    name: row.name ?? null,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
  };
}

export function createSession(db: PultDb, input: Session): Session {
  const session: Session = {
    ...input,
    name: input.name ?? null,
    createdAt: toUtcIso(input.createdAt),
    expiresAt: toUtcIso(input.expiresAt),
  };
  db.raw
    .prepare(
      `INSERT INTO sessions (id, sub, name, created_at, expires_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         sub = excluded.sub, name = excluded.name,
         created_at = excluded.created_at, expires_at = excluded.expires_at`,
    )
    .run(session.id, session.sub, session.name ?? null, session.createdAt, session.expiresAt);
  return session;
}

export function getSession(db: PultDb, id: string, now: Date): Session | null {
  const row = db.raw.prepare("SELECT * FROM sessions WHERE id = ?").get(id) as
    | SessionRow
    | undefined;
  if (!row) return null;
  const expiresAt = Date.parse(row.expires_at);
  if (!Number.isFinite(expiresAt) || expiresAt <= now.getTime()) return null;
  return rowToSession(row);
}

export function deleteSession(db: PultDb, id: string): boolean {
  const result = db.raw.prepare("DELETE FROM sessions WHERE id = ?").run(id);
  return Number(result.changes) > 0;
}

export function deleteExpiredSessions(db: PultDb, now: Date): number {
  const result = db.raw
    .prepare("DELETE FROM sessions WHERE julianday(expires_at) <= julianday(?)")
    .run(now.toISOString());
  return Number(result.changes);
}
