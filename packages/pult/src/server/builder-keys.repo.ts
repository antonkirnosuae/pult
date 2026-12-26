import type { PultDb } from "./db.js";
import { toUtcIso, toUtcIsoOrNull } from "./iso.js";

/** Ключ сборщика для приёма замеров; хранится только хэш токена. */
export type BuilderKey = {
  id: string;
  resourceId: string;
  tokenHash: string;
  createdAt: string;
  revokedAt: string | null;
  lastSeenAt: string | null;
};

type BuilderKeyRow = {
  id: string;
  resource_id: string;
  token_hash: string;
  created_at: string;
  revoked_at: string | null;
  last_seen_at: string | null;
};

function rowToBuilderKey(row: BuilderKeyRow): BuilderKey {
  return {
    id: row.id,
    resourceId: row.resource_id,
    tokenHash: row.token_hash,
    createdAt: row.created_at,
    revokedAt: row.revoked_at,
    lastSeenAt: row.last_seen_at,
  };
}

export function createBuilderKey(db: PultDb, input: BuilderKey): BuilderKey {
  const key: BuilderKey = {
    ...input,
    createdAt: toUtcIso(input.createdAt),
    revokedAt: toUtcIsoOrNull(input.revokedAt),
    lastSeenAt: toUtcIsoOrNull(input.lastSeenAt),
  };
  db.raw
    .prepare(
      `INSERT INTO builder_keys (id, resource_id, token_hash, created_at, revoked_at, last_seen_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(
      key.id,
      key.resourceId,
      key.tokenHash,
      key.createdAt,
      key.revokedAt,
      key.lastSeenAt,
    );
  return key;
}

export function findBuilderKeyByTokenHash(db: PultDb, tokenHash: string): BuilderKey | null {
  const row = db.raw
    .prepare("SELECT * FROM builder_keys WHERE token_hash = ?")
    .get(tokenHash) as BuilderKeyRow | undefined;
  return row ? rowToBuilderKey(row) : null;
}

export function listBuilderKeys(db: PultDb, resourceId?: string): BuilderKey[] {
  const rows = (
    resourceId === undefined
      ? db.raw.prepare("SELECT * FROM builder_keys ORDER BY julianday(created_at), id").all()
      : db.raw
          .prepare(
            "SELECT * FROM builder_keys WHERE resource_id = ? ORDER BY julianday(created_at), id",
          )
          .all(resourceId)
  ) as BuilderKeyRow[];
  return rows.map(rowToBuilderKey);
}

export function revokeBuilderKey(db: PultDb, id: string, revokedAt: string): boolean {
  const result = db.raw
    .prepare("UPDATE builder_keys SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL")
    .run(toUtcIso(revokedAt), id);
  return Number(result.changes) > 0;
}

export function touchBuilderKey(db: PultDb, id: string, seenAt: string): boolean {
  const result = db.raw
    .prepare("UPDATE builder_keys SET last_seen_at = ? WHERE id = ?")
    .run(toUtcIso(seenAt), id);
  return Number(result.changes) > 0;
}
