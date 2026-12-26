export const TEAMCLAUDE_WINDOWS = [
  "fiveHour",
  "weeklyShared",
  "weeklySonnet",
  "weeklyFable",
] as const;

export type TeamClaudeWindowName = (typeof TEAMCLAUDE_WINDOWS)[number];

export type ParsedTeamClaudeWindow = {
  window: TeamClaudeWindowName;
  utilization: number;
  resetAt: string | null;
};

export type ParsedTeamClaudeAccount = {
  name: string;
  windows: ParsedTeamClaudeWindow[];
};

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function resetAtIso(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "number" && Number.isFinite(value)) {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  }
  if (typeof value === "string" && value.trim() !== "") {
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
  }
  return null;
}

/**
 * Разбор записанного ответа `GET /teamclaude/quota`: `accounts[].buckets`
 * с окнами `fiveHour`, `weeklyShared`, `weeklySonnet`, `weeklyFable`.
 * Отсутствующее или `null` окно не роняет остальные; битый корень — ошибка
 * источника (прежние числа не трогаем).
 */
export function parseTeamClaudeQuota(body: unknown): ParsedTeamClaudeAccount[] {
  const root = asRecord(body);
  if (!root || !Array.isArray(root.accounts)) {
    throw new Error("TeamClaude: в ответе нет accounts");
  }
  const accounts: ParsedTeamClaudeAccount[] = [];
  for (const rawAccount of root.accounts) {
    const account = asRecord(rawAccount);
    if (!account) continue;
    const name = typeof account.name === "string" ? account.name.trim() : "";
    if (!name) continue;
    const buckets = asRecord(account.buckets);
    if (!buckets) continue;
    const windows: ParsedTeamClaudeWindow[] = [];
    for (const window of TEAMCLAUDE_WINDOWS) {
      const bucket = asRecord(buckets[window]);
      if (!bucket) continue;
      const utilization = bucket.utilization;
      if (typeof utilization !== "number" || !Number.isFinite(utilization)) continue;
      windows.push({
        window,
        utilization: Math.min(1, Math.max(0, utilization)),
        resetAt: resetAtIso(bucket.resetAt),
      });
    }
    if (windows.length > 0) accounts.push({ name, windows });
  }
  return accounts;
}
