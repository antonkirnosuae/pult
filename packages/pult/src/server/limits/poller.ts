import { withBalanceDue, type Currency, type Resource } from "../../contract/index.js";
import { withTransaction, type PultDb } from "../db.js";
import type { HubDb } from "../hub.js";
import { listResources, upsertResource } from "../resources.repo.js";
import { openSpaceTargets } from "../space-jobs.js";
import type { Spaces } from "../spaces.js";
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
  /** Одна база (совместимость и тесты). */
  db?: PultDb;
  /** Все пространства из hub; ключи окружения — только для владельца. */
  hub?: HubDb;
  spaces?: Spaces;
  ownerSub?: string;
  env?: NodeJS.ProcessEnv;
  fetch?: typeof fetch;
  now?: () => Date;
  intervalMs?: number;
  timeoutMs?: number;
  logger?: Pick<Console, "warn">;
};

export type LimitsPollerExtraOptions = Omit<
  LimitsPollerOptions,
  "db" | "now" | "hub" | "spaces" | "ownerSub"
>;

export type LimitsPoller = {
  pollOnce(): Promise<LimitsPollResult>;
  start(): void;
  stop(): Promise<void>;
  readonly intervalMs: number;
};

const CURRENCIES: readonly Currency[] = ["RUB", "USD", "EUR"];
const NO_LIMITS_ENV: LimitsEnv = { teamclaude: null, timeweb: null };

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

function mergeResults(results: readonly LimitsPollResult[]): LimitsPollResult {
  let teamclaude: LimitsSourceState = "disabled";
  let timeweb: LimitsSourceState = "disabled";
  for (const result of results) {
    if (result.teamclaude === "error") teamclaude = "error";
    else if (result.teamclaude === "ok" && teamclaude !== "error") teamclaude = "ok";
    if (result.timeweb === "error") timeweb = "error";
    else if (result.timeweb === "ok" && timeweb !== "error") timeweb = "ok";
  }
  return { teamclaude, timeweb };
}

export function createLimitsPoller(options: LimitsPollerOptions): LimitsPoller {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const now = options.now ?? (() => new Date());
  const logger = options.logger ?? console;
  const intervalMs = options.intervalMs ?? intervalFromEnv(env);
  const timeoutMs = options.timeoutMs ?? FETCH_TIMEOUT_MS;
  let timer: ReturnType<typeof setInterval> | null = null;
  let inFlight: Promise<LimitsPollResult> | null = null;

  async function pollTeamClaude(
    db: PultDb,
    config: TeamClaudeEnv,
    nowDate: Date,
  ): Promise<void> {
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

  async function pollTimeweb(db: PultDb, config: TimewebEnv, nowDate: Date): Promise<void> {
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

  async function pollDb(
    db: PultDb,
    config: LimitsEnv,
    nowDate: Date,
    context?: string,
  ): Promise<LimitsPollResult> {
    const prefix = context ? `[pult/limits] ${context}: ` : "[pult/limits] ";
    const result: LimitsPollResult = {
      teamclaude: config.teamclaude ? "ok" : "disabled",
      timeweb: config.timeweb ? "ok" : "disabled",
    };
    const tasks: Promise<void>[] = [];
    if (config.teamclaude) {
      const teamConfig = config.teamclaude;
      tasks.push(
        pollTeamClaude(db, teamConfig, nowDate).catch((error: unknown) => {
          result.teamclaude = "error";
          logger.warn(`${prefix}TeamClaude: ${errorReason(error)}; прежние данные остаются`);
        }),
      );
    }
    if (config.timeweb) {
      const timewebConfig = config.timeweb;
      tasks.push(
        pollTimeweb(db, timewebConfig, nowDate).catch((error: unknown) => {
          result.timeweb = "error";
          logger.warn(`${prefix}Timeweb: ${errorReason(error)}; прежние данные остаются`);
        }),
      );
    }
    await Promise.all(tasks);
    return result;
  }

  async function runPoll(): Promise<LimitsPollResult> {
    const nowDate = now();
    if (options.hub && options.spaces) {
      const { targets, failures } = openSpaceTargets({
        hub: options.hub,
        spaces: options.spaces,
        ownerSub: options.ownerSub ?? "",
      });
      for (const failure of failures) {
        logger.warn(`[pult/limits] пространство ${failure.spaceId}: база недоступна`);
      }
      const envConfig = readLimitsEnv(env);
      // Общие ключи TeamClaude/Timeweb действуют только в пространстве
      // владельца; остальным пространствам источники не полагаются.
      const results = await Promise.all(
        targets.map((target) =>
          pollDb(
            target.db,
            target.isOwner ? envConfig : NO_LIMITS_ENV,
            nowDate,
            `пространство ${target.spaceId}`,
          ).catch((error: unknown) => {
            logger.warn(
              `[pult/limits] пространство ${target.spaceId}: ${errorReason(error)}; прежние данные остаются`,
            );
            return { teamclaude: "error", timeweb: "error" } satisfies LimitsPollResult;
          }),
        ),
      );
      return mergeResults(results);
    }
    if (!options.db) {
      return { teamclaude: "disabled", timeweb: "disabled" };
    }
    return pollDb(options.db, readLimitsEnv(env), nowDate);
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
