import { createHash, randomBytes, randomUUID } from "node:crypto";
import { transaction, type PultDb } from "../db.js";
import type { HubDb } from "../hub.js";

export type McpKeyAccess = "read" | "write";

/** Не больше 5 действующих ключей MCP на человека. */
export const MAX_MCP_KEYS = 5;
export const MCP_KEY_NAME_MAX_LENGTH = 60;

export type McpKey = {
  id: string;
  sub: string;
  name: string;
  access: McpKeyAccess;
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
};

export type McpKeyWithHash = McpKey & { tokenHash: string };

type McpKeyRow = {
  id: string;
  sub: string;
  token_hash: string;
  name: string;
  access: McpKeyAccess;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
};

function rowToKey(row: McpKeyRow): McpKeyWithHash {
  return {
    id: row.id,
    sub: row.sub,
    tokenHash: row.token_hash,
    name: row.name,
    access: row.access,
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at ?? null,
    revokedAt: row.revoked_at ?? null,
  };
}

export type PublicMcpKey = Omit<McpKey, "sub">;

/** Публичное представление ключа: без `sub` и без хеша/токена. */
export function publicMcpKey(key: McpKey): PublicMcpKey {
  const { sub: _sub, ...rest } = key;
  return rest;
}

function publicKey(key: McpKeyWithHash): PublicMcpKey {
  const { tokenHash: _tokenHash, sub: _sub, ...rest } = key;
  return rest;
}

/** В hub лежит только SHA-256 ключа: полный ключ показывается один раз. */
export function hashMcpToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

export function createMcpKey(
  hub: HubDb,
  input: { sub: string; name: string; access: McpKeyAccess; now: Date },
):
  | { ok: true; key: PublicMcpKey; token: string }
  | { ok: false; reason: "limit"; max: number } {
  const name = input.name.trim();
  if (name.length === 0) throw new RangeError("Название ключа MCP пустое");
  if (name.length > MCP_KEY_NAME_MAX_LENGTH) {
    throw new RangeError(`Название ключа MCP длиннее ${MCP_KEY_NAME_MAX_LENGTH} символов`);
  }
  const nowIso = input.now.toISOString();
  return transaction(hub, () => {
    const row = hub.raw
      .prepare("SELECT COUNT(*) AS count FROM mcp_keys WHERE sub = ? AND revoked_at IS NULL")
      .get(input.sub) as { count?: number } | undefined;
    if (Number(row?.count ?? 0) >= MAX_MCP_KEYS) {
      return { ok: false as const, reason: "limit" as const, max: MAX_MCP_KEYS };
    }
    const token = `pult_mcp_${randomBytes(32).toString("base64url")}`;
    const key: McpKey = {
      id: `mcpk-${randomUUID()}`,
      sub: input.sub,
      name,
      access: input.access,
      createdAt: nowIso,
      lastUsedAt: null,
      revokedAt: null,
    };
    hub.raw
      .prepare(
        `INSERT INTO mcp_keys
           (id, sub, token_hash, name, access, created_at, last_used_at, revoked_at)
         VALUES (?, ?, ?, ?, ?, ?, NULL, NULL)`,
      )
      .run(key.id, key.sub, hashMcpToken(token), key.name, key.access, key.createdAt);
    return { ok: true as const, key: publicMcpKey(key), token };
  });
}

export function listMcpKeys(hub: HubDb, sub: string): PublicMcpKey[] {
  const rows = hub.raw
    .prepare(
      `SELECT * FROM mcp_keys
       WHERE sub = ? AND revoked_at IS NULL
       ORDER BY julianday(created_at), id`,
    )
    .all(sub) as McpKeyRow[];
  return rows.map((row) => publicKey(rowToKey(row)));
}

export function findMcpKeyByTokenHash(hub: HubDb, tokenHash: string): McpKeyWithHash | null {
  const row = hub.raw
    .prepare("SELECT * FROM mcp_keys WHERE token_hash = ?")
    .get(tokenHash) as McpKeyRow | undefined;
  return row ? rowToKey(row) : null;
}

/** Проверка ключа для `/mcp`: только действующий (не отозванный), отметка usage. */
export function authenticateMcpKey(
  hub: HubDb,
  token: string | null,
  now: Date,
): McpKeyWithHash | null {
  if (token === null || token.length === 0) return null;
  const key = findMcpKeyByTokenHash(hub, hashMcpToken(token));
  if (!key || key.revokedAt !== null) return null;
  hub.raw
    .prepare("UPDATE mcp_keys SET last_used_at = ? WHERE id = ?")
    .run(now.toISOString(), key.id);
  return { ...key, lastUsedAt: now.toISOString() };
}

export function revokeMcpKey(hub: HubDb, sub: string, id: string, now: Date): boolean {
  const result = hub.raw
    .prepare(
      `UPDATE mcp_keys SET revoked_at = ?
       WHERE id = ? AND sub = ? AND revoked_at IS NULL`,
    )
    .run(now.toISOString(), id, sub);
  return Number(result.changes) > 0;
}

export function countActiveMcpKeys(hub: PultDb, sub: string): number {
  const row = hub.raw
    .prepare("SELECT COUNT(*) AS count FROM mcp_keys WHERE sub = ? AND revoked_at IS NULL")
    .get(sub) as { count?: number } | undefined;
  return Number(row?.count ?? 0);
}
