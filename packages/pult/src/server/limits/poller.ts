import { withBalanceDue, type Currency, type Resource } from "../../contract/index.js";
import { withTransaction, type PultDb } from "../db.js";
import { listResources, upsertResource } from "../resources.repo.js";
import { deleteModelLimitsExcept, upsertModelLimit } from "../telemetry.repo.js";
import { readLimitsEnv, type LimitsEnv, type TeamClaudeEnv, type TimewebEnv } from "./env.js";
import { parseTeamClaudeQuota } from "./teamclaude.js";
import { parseTimewebFinances } from "./timeweb.js";

export const LIMITS_POLL_INTERVAL_MS = 10 * 60 * 1000;
const FETCH_TIMEOUT_MS = 10_000;

export type LimitsSourceState = "disabled" | "ok" | "error";

export type LimitsPollResult = {
  teamclaude: LimitsSourceState;
  timeweb: LimitsSourceState;
};

export type LimitsPollerOptions = {
  db: PultDb;
  env?: NodeJS.ProcessEnv;
  fetch?: typeof fetch;
  now?: () => Date;
  intervalMs?: number;
  timeoutMs?: number;
  logger?: Pick<Console, "warn">;
};

export type LimitsPollerExtraOptions = Omit<LimitsPollerOptions, "db" | "now">;

export type LimitsPoller = {
  pollOnce(): Promise<LimitsPollResult>;
  start(): void;
  stop(): Promise<void>;
  readonly intervalMs: number;
};

const CURRENCIES: readonly Currency[] = ["RUB", "USD", "EUR"];

function intervalFromEnv(env: NodeJS.ProcessEnv): number {
  const raw = env.PULT_LIMITS_INTERVAL_MS;
  if (raw === undefined || raw.trim() === "") return LIMITS_POLL_INTERVAL_MS;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : LIMITS_POLL_INTERVAL_MS;
}

async function fetchJson(
  fetchImpl: typeof fetch,
  url: string,
  headers: Record<string, string>,
  timeoutMs: number,
): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const response = await fetchImpl(url, { headers, signal: controller.signal });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return (await response.json()) as unknown;
  } finally {
    clearTimeout(timer);
  }
}

function isTimewebBalanceResource(resource: Resource): boolean {
  if (resource.kind !== "balance") return false;
  const haystack = [
    resource.name,
    resource.hoster ?? "",
    resource.quotaAccount ?? "",
    resource.consoleUrl ?? "",
  ]
    .join(" ")
    .toLowerCase();
  return haystack.includes("timeweb");
}

function asCurrency(value: string | null): Currency | null {
  return value !== null && (CURRENCIES as readonly string[]).includes(value)
    ? (value as Currency)
    : null;
}

function errorReason(error: unknown): string {
  if (error instanceof Error) {
    if (error.name === "AbortError") return "таймаут";
    return error.message;
  }
  return "неизвестная ошибка";
}

export function createLimitsPoller(options: LimitsPollerOptions): LimitsPoller {
  const db = options.db;
  const env = options.env ?? process.env;
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const now = options.now ?? (() => new Date());
  const logger = options.logger ?? console;
  const intervalMs = options.intervalMs ?? intervalFromEnv(env);
  const timeoutMs = options.timeoutMs ?? FETCH_TIMEOUT_MS;
  let timer: ReturnType<typeof setInterval> | null = null;
  let inFlight: Promise<LimitsPollResult> | null = null;

  async function pollTeamClaude(config: TeamClaudeEnv, nowDate: Date): Promise<void> {
    const body = await fetchJson(
      fetchImpl,
      config.url,
      { accept: "application/json", "x-api-key": config.apiKey },
      timeoutMs,
    );
    const accounts = parseTeamClaudeQuota(body);
    const measuredAt = nowDate.toISOString();
    withTransaction(db.raw, () => {
      const resources = listResources(db);
      for (const resource of resources) {
        if (resource.kind !== "subscription") continue;
        const windows =
          resource.quotaAccount === null || resource.quotaAccount === undefined
            ? []
            : accounts
                .filter((account) => account.name === resource.quotaAccount)
                .flatMap((account) => account.windows);
        // Успешный ответ — источник истины: окна и аккаунты, исчезнувшие из
        // него, сразу перестают считаться, а не живут до суток по старому замеру.
        deleteModelLimitsExcept(
          db,
          resource.id,
          windows.map((window) => window.window),
        );
        for (const window of windows) {
          upsertModelLimit(db, {
            resourceId: resource.id,
            window: window.window,
            fraction: window.utilization,
            resetsAt: window.resetAt,
            measuredAt,
          });
        }
      }
    });
  }

  async function pollTimeweb(config: TimewebEnv, nowDate: Date): Promise<void> {
    const body = await fetchJson(
      fetchImpl,
      config.url,
      { accept: "application/json", authorization: `Bearer ${config.token}` },
      timeoutMs,
    );
    const finances = parseTimewebFinances(body);
    const recordedAt = nowDate.toISOString();
    const currency = asCurrency(finances.currency);
    withTransaction(db.raw, () => {
      const resources = listResources(db).filter(isTimewebBalanceResource);
      for (const resource of resources) {
        const next = withBalanceDue(
          {
            ...resource,
            ...(currency !== null ? { currency } : {}),
            balance: {
              amount: finances.balance,
              dailySpend: finances.dailySpend,
              recordedAt,
              source: "timeweb",
            },
          },
          nowDate,
        );
        upsertResource(db, next, nowDate);
      }
    });
  }

  async function runPoll(): Promise<LimitsPollResult> {
    const config: LimitsEnv = readLimitsEnv(env);
    const nowDate = now();
    const result: LimitsPollResult = {
      teamclaude: config.teamclaude ? "ok" : "disabled",
      timeweb: config.timeweb ? "ok" : "disabled",
    };
    const tasks: Promise<void>[] = [];
    if (config.teamclaude) {
      const teamConfig = config.teamclaude;
      tasks.push(
        pollTeamClaude(teamConfig, nowDate).catch((error: unknown) => {
          result.teamclaude = "error";
          logger.warn(
            `[pult/limits] TeamClaude: ${errorReason(error)}; прежние данные остаются`,
          );
        }),
      );
    }
    if (config.timeweb) {
      const timewebConfig = config.timeweb;
      tasks.push(
        pollTimeweb(timewebConfig, nowDate).catch((error: unknown) => {
          result.timeweb = "error";
          logger.warn(
            `[pult/limits] Timeweb: ${errorReason(error)}; прежние данные остаются`,
          );
        }),
      );
    }
    await Promise.all(tasks);
    return result;
  }

  function pollOnce(): Promise<LimitsPollResult> {
    if (inFlight) return inFlight;
    inFlight = runPoll().finally(() => {
      inFlight = null;
    });
    return inFlight;
  }

  function start(): void {
    if (timer !== null) return;
    const config = readLimitsEnv(env);
    // Нет ни одного ключа — источник молча выключен: ни запроса, ни таймера.
    if (!config.teamclaude && !config.timeweb) return;
    void pollOnce();
    timer = setInterval(() => {
      void pollOnce();
    }, intervalMs);
    timer.unref?.();
  }

  async function stop(): Promise<void> {
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
    if (inFlight) {
      await inFlight.catch(() => undefined);
    }
  }

  return { pollOnce, start, stop, intervalMs };
}
