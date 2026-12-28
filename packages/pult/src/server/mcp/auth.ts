import type { IncomingHttpHeaders } from "node:http";
import type { HubDb } from "../hub.js";
import { getPersonBySub, type Person } from "../hub.js";
import { authenticateMcpKey, type McpKeyWithHash } from "./keys.repo.js";

export const MCP_RATE_LIMIT_MAX = 60;
export const MCP_RATE_WINDOW_MS = 60_000;

export type BearerExtraction = { ok: true; token: string } | { ok: false };

/** Ключ MCP приходит только в `Authorization: Bearer`; cookie не принимаем. */
export function extractBearerToken(headers: IncomingHttpHeaders): BearerExtraction {
  const raw = headers.authorization;
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== "string") return { ok: false };
  const match = /^Bearer\s+(.+)$/i.exec(value.trim());
  if (!match) return { ok: false };
  const token = match[1]!.trim();
  return token.length > 0 ? { ok: true, token } : { ok: false };
}

export type McpAuthResult =
  | { ok: true; key: McpKeyWithHash; person: Person }
  | { ok: false; reason: "unauthorized" };

export function authenticateMcpRequest(
  hub: HubDb,
  headers: IncomingHttpHeaders,
  now: Date,
): McpAuthResult {
  const extracted = extractBearerToken(headers);
  if (!extracted.ok) return { ok: false, reason: "unauthorized" };
  const key = authenticateMcpKey(hub, extracted.token, now);
  if (!key) return { ok: false, reason: "unauthorized" };
  const person = getPersonBySub(hub, key.sub);
  if (!person) return { ok: false, reason: "unauthorized" };
  return { ok: true, key, person };
}

/**
 * Предел частоты: 60 вызовов инструментов в минуту на один ключ.
 * Хранится в памяти процесса (статистика не нужна после рестарта).
 */
export class McpRateLimiter {
  private readonly hits = new Map<string, number[]>();

  constructor(
    private readonly max = MCP_RATE_LIMIT_MAX,
    private readonly windowMs = MCP_RATE_WINDOW_MS,
  ) {}

  /** Отмечает вызов; `ok:false` — предел уже исчерпан, вызов не засчитан. */
  take(
    keyId: string,
    nowMs: number,
  ): { ok: true } | { ok: false; retryAfterSeconds: number } {
    const cutoff = nowMs - this.windowMs;
    const fresh = (this.hits.get(keyId) ?? []).filter((stamp) => stamp > cutoff);
    if (fresh.length >= this.max) {
      this.hits.set(keyId, fresh);
      const oldest = fresh[0] ?? nowMs;
      return {
        ok: false,
        retryAfterSeconds: Math.max(1, Math.ceil((oldest + this.windowMs - nowMs) / 1000)),
      };
    }
    fresh.push(nowMs);
    this.hits.set(keyId, fresh);
    return { ok: true };
  }

  clear(): void {
    this.hits.clear();
  }
}

export function rateLimitMessage(retryAfterSeconds: number): string {
  return (
    `Слишком много вызовов: не больше ${MCP_RATE_LIMIT_MAX} в минуту на ключ. ` +
    `Попробуйте снова через ${retryAfterSeconds} с.`
  );
}
