import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { HubDb } from "./hub.js";
import { toUtcIso } from "./iso.js";

/** Приглашение действует 7 дней и срабатывает один раз. */
export const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** В hub лежит только SHA-256 кода: сам код показывается один раз при создании. */
export function hashInvitationCode(code: string): string {
  return createHash("sha256").update(code, "utf8").digest("hex");
}

/** Имя приглашения, которое владелец видит в списке (необязательное). */
export const INVITE_LABEL_MAX_LENGTH = 60;

export type Invitation = {
  id: string;
  label: string | null;
  createdAt: string;
  expiresAt: string;
  usedBySub: string | null;
  /** Имя вошедшего по приглашению; для неиспользованного — null. */
  usedByName: string | null;
  usedAt: string | null;
  revokedAt: string | null;
};

export type InvitationWithHash = Invitation & { tokenHash: string };

type InvitationRow = {
  id: string | null;
  token_hash: string;
  label: string | null;
  created_at: string;
  expires_at: string;
  used_by_sub: string | null;
  used_by_name?: string | null;
  used_at: string | null;
  revoked_at: string | null;
};

function rowToInvitation(row: InvitationRow): InvitationWithHash {
  return {
    id: row.id ?? row.token_hash,
    tokenHash: row.token_hash,
    label: row.label ?? null,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    usedBySub: row.used_by_sub ?? null,
    usedByName: row.used_by_sub ? (row.used_by_name ?? null) : null,
    usedAt: row.used_at ?? null,
    revokedAt: row.revoked_at ?? null,
  };
}

export function createInvitation(
  hub: HubDb,
  options: { now: Date; ttlMs?: number; label?: string | null },
): { invitation: Invitation; code: string } {
  const nowMs = options.now.getTime();
  if (!Number.isFinite(nowMs)) throw new Error("Некорректная дата создания приглашения");
  const ttlMs = options.ttlMs ?? INVITE_TTL_MS;
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
    throw new Error("Некорректный срок приглашения");
  }
  const rawLabel = options.label ?? null;
  const trimmedLabel = rawLabel === null ? null : rawLabel.trim();
  if (trimmedLabel !== null && trimmedLabel.length > INVITE_LABEL_MAX_LENGTH) {
    throw new RangeError("Имя приглашения длиннее 60 символов");
  }
  const label = trimmedLabel !== null && trimmedLabel.length > 0 ? trimmedLabel : null;
  const code = randomBytes(32).toString("base64url");
  const tokenHash = hashInvitationCode(code);
  const invitation: Invitation = {
    id: `inv-${randomUUID()}`,
    label,
    createdAt: toUtcIso(new Date(nowMs).toISOString()),
    expiresAt: new Date(nowMs + ttlMs).toISOString(),
    usedBySub: null,
    usedByName: null,
    usedAt: null,
    revokedAt: null,
  };
  hub.raw
    .prepare(
      `INSERT INTO invitations (id, token_hash, created_at, expires_at, label)
       VALUES (?, ?, ?, ?, ?)`,
    )
    .run(invitation.id, tokenHash, invitation.createdAt, invitation.expiresAt, invitation.label);
  return { invitation, code };
}

export function getInvitationByHash(
  hub: HubDb,
  tokenHash: string,
): InvitationWithHash | null {
  const row = hub.raw
    .prepare("SELECT * FROM invitations WHERE token_hash = ?")
    .get(tokenHash) as InvitationRow | undefined;
  return row ? rowToInvitation(row) : null;
}

export function listInvitations(hub: HubDb): Invitation[] {
  const rows = hub.raw
    .prepare(
      `SELECT i.*, p.name AS used_by_name
         FROM invitations i
         LEFT JOIN people p ON p.sub = i.used_by_sub
        ORDER BY julianday(i.created_at) DESC, i.id DESC`,
    )
    .all() as InvitationRow[];
  return rows.map((row) => {
    const { tokenHash: _tokenHash, ...invitation } = rowToInvitation(row);
    return invitation;
  });
}

export function isInvitationUsable(invitation: Invitation, now: Date): boolean {
  if (invitation.usedAt !== null || invitation.revokedAt !== null) return false;
  const expiresMs = Date.parse(invitation.expiresAt);
  return Number.isFinite(expiresMs) && expiresMs > now.getTime();
}

/**
 * Гасит приглашение условным UPDATE: только если оно ещё не использовано,
 * не отозвано и срок жив. Вызывать внутри транзакции вместе с созданием
 * человека — тогда повторный/параллельный вход не создаст второго человека.
 */
export function consumeInvitation(
  hub: HubDb,
  input: { tokenHash: string; sub: string; now: Date },
): boolean {
  const nowIso = toUtcIso(input.now.toISOString());
  const result = hub.raw
    .prepare(
      `UPDATE invitations
          SET used_by_sub = ?, used_at = ?
        WHERE token_hash = ?
          AND used_at IS NULL
          AND revoked_at IS NULL
          AND julianday(expires_at) > julianday(?)`,
    )
    .run(input.sub, nowIso, input.tokenHash, nowIso);
  return Number(result.changes) > 0;
}

export function revokeInvitation(hub: HubDb, id: string, now: Date): boolean {
  const nowIso = toUtcIso(now.toISOString());
  const result = hub.raw
    .prepare(
      `UPDATE invitations
          SET revoked_at = ?
        WHERE (id = ? OR (id IS NULL AND token_hash = ?))
          AND revoked_at IS NULL`,
    )
    .run(nowIso, id, id);
  return Number(result.changes) > 0;
}
