import { createHash } from "node:crypto";
import {
  ANYMODEL_DEFAULT_RATE,
  connectionServiceSupportsKind,
  fitsPaymentDay,
  withBalanceDue,
  type ConnectionPollReason,
  type Currency,
  type Resource,
} from "../../contract/index.js";
import {
  decryptConnectionKey,
  listConnections,
  readConnectionIdentity,
  recordConnectionPoll,
  type ConnectionIdentity,
  type ConnectionView,
} from "../connections.repo.js";
import { withTransaction, type PultDb } from "../db.js";
import type { HubDb } from "../hub.js";
import { getResource, listResources, upsertResource } from "../resources.repo.js";
import {
  SERVICES,
  balanceUrlFor,
  expiryUrlFor,
  isServiceEnabled,
  type ServiceId,
} from "../services.js";
import { openSpaceTargets } from "../space-jobs.js";
import type { Spaces } from "../spaces.js";
import { deleteModelLimitsExcept, upsertModelLimit } from "../telemetry.repo.js";
import { parseAnymodelBalance } from "./anymodel.js";
import { parseApifyPaidUntil } from "./apify.js";
import { parseDeepgramBalances, parseDeepgramProjects } from "./deepgram.js";
import { parseDeepSeekBalance } from "./deepseek.js";
import { parseFalCredits } from "./fal.js";
import { readLimitsEnv, type LimitsEnv, type TeamClaudeEnv, type TimewebEnv } from "./env.js";
import {
  dataImpulseAuthorization,
  parseDataImpulseCredentials,
  parseDataImpulseStats,
} from "./dataimpulse.js";
import { parseMobileProxyBalance, parseMobileProxyExpiry } from "./mobileproxy.js";
import { parseOpenRouterCredits } from "./openrouter.js";
import { parseProxyApiBalance } from "./proxyapi.js";
import { parseTeamClaudeQuota } from "./teamclaude.js";
import { parseTimewebFinances } from "./timeweb.js";
import { parseTwoCaptchaBalance, ServiceKeyError } from "./twocaptcha.js";
import {
  parseUpCloudAccount,
  parseUpCloudCredentials,
  upCloudAuthorization,
} from "./upcloud.js";

export const LIMITS_POLL_INTERVAL_MS = 10 * 60 * 1000;
export const MAX_LIMITS_RESPONSE_BYTES = 64 * 1024;
const FETCH_TIMEOUT_MS = 10_000;
const CONNECTION_POLL_OK: ConnectionPollReason = "ok";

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
  /** Главный ключ расшифровки ключей сервисов; null/undefined — не задан. */
  secretsKey?: Buffer | null;
  env?: NodeJS.ProcessEnv;
  fetch?: typeof fetch;
  now?: () => Date;
  intervalMs?: number;
  timeoutMs?: number;
  logger?: Pick<Console, "warn">;
};

export type LimitsPollerExtraOptions = Omit<
  LimitsPollerOptions,
  "db" | "now" | "hub" | "spaces" | "ownerSub" | "secretsKey"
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

/** Сбой опроса с кодом причины для интерфейса и текстом для журнала. */
class PollFailure extends Error {
  readonly reason: ConnectionPollReason;

  constructor(reason: ConnectionPollReason, message: string) {
    super(message);
    this.name = "PollFailure";
    this.reason = reason;
  }
}

function isAbortError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === "AbortError" || error.name === "TimeoutError")
  );
}

function isRedirectFailure(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const cause = (error as Error & { cause?: unknown }).cause;
  const text = `${error.name} ${error.message} ${String(cause ?? "")}`.toLowerCase();
  return text.includes("redirect");
}

function httpStatusReason(status: number): string {
  if (status === 401) return "HTTP 401: ключ не принят";
  if (status === 403) return "HTTP 403: доступ запрещён";
  return `HTTP ${status}`;
}

function httpStatusFailure(status: number): PollFailure {
  const reason: ConnectionPollReason =
    status === 401 || status === 403 ? "unauthorized" : "unreachable";
  return new PollFailure(reason, httpStatusReason(status));
}

async function readBodyLimited(response: Response, maxBytes: number): Promise<string> {
  const declared = response.headers.get("content-length");
  if (declared !== null) {
    const size = Number(declared);
    if (Number.isFinite(size) && size > maxBytes) {
      try {
        await response.body?.cancel();
      } catch {
        // тело уже закрыто или недоступно
      }
      throw new PollFailure("bad_response", "ответ сервиса слишком большой");
    }
  }
  if (response.body === null) {
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw new PollFailure("bad_response", "ответ сервиса слишком большой");
    }
    return text;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value === undefined) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        try {
          await reader.cancel();
        } catch {
          // поток уже закрыт
        }
        throw new PollFailure("bad_response", "ответ сервиса слишком большой");
      }
      chunks.push(value);
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // замок уже снят
    }
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString("utf8");
}

type FetchJsonOptions = {
  method?: "GET" | "POST";
  body?: string;
  maxBytes?: number;
};

async function fetchJson(
  fetchImpl: typeof fetch,
  url: string,
  headers: Record<string, string>,
  timeoutMs: number,
  options: FetchJsonOptions = {},
): Promise<unknown> {
  const maxBytes = options.maxBytes ?? MAX_LIMITS_RESPONSE_BYTES;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new PollFailure("unreachable", "таймаут"));
    }, timeoutMs);
    timer.unref?.();
  });
  const operation = (async () => {
    let response: Response;
    try {
      response = await fetchImpl(url, {
        method: options.method ?? "GET",
        headers,
        ...(options.body === undefined ? {} : { body: options.body }),
        redirect: "error",
        signal: controller.signal,
      });
    } catch (error) {
      if (controller.signal.aborted || isAbortError(error)) {
        throw new PollFailure("unreachable", "таймаут");
      }
      if (isRedirectFailure(error)) {
        throw new PollFailure("bad_response", "переход на другой адрес запрещён");
      }
      throw new PollFailure("unreachable", "ошибка сети");
    }
    if (
      response.type === "opaqueredirect" ||
      response.redirected ||
      (response.status >= 300 && response.status < 400) ||
      (response.url !== "" && response.url !== url)
    ) {
      throw new PollFailure("bad_response", "переход на другой адрес запрещён");
    }
    if (!response.ok) throw httpStatusFailure(response.status);
    let text: string;
    try {
      text = await readBodyLimited(response, maxBytes);
    } catch (error) {
      if (controller.signal.aborted || isAbortError(error)) {
        throw new PollFailure("unreachable", "таймаут");
      }
      if (error instanceof PollFailure) throw error;
      throw new PollFailure("bad_response", "непонятный ответ сервиса");
    }
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new PollFailure("bad_response", "непонятный ответ сервиса");
    }
  })();
  try {
    return await Promise.race([operation, timeout]);
  } finally {
    if (timer !== null) clearTimeout(timer);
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

function errorReason(error: unknown, secret?: string): string {
  let reason: string;
  if (error instanceof Error) {
    reason = error.name === "AbortError" ? "таймаут" : error.message;
  } else {
    reason = "неизвестная ошибка";
  }
  if (secret) reason = reason.split(secret).join("[скрыто]");
  return reason.trim() === "" ? "неизвестная ошибка" : reason;
}

type ParsedConnectionBalance = {
  /** undefined — сервис не отдаёт остаток и меняет только срок (Apify). */
  amount?: number;
  /** null — в ответе валюта не распознана, валюту ресурса не меняем. */
  currency?: Currency | null;
  /** Расход в день из ответа сервиса; undefined — сервис его не отдаёт. */
  dailySpend?: number;
  /** `GB` — остаток трафика, а не деньги (PULT-66). */
  unit?: "GB";
  /** Срок ресурса из ответа сервиса; null — пустой список, срок не меняем. */
  paidUntil?: string | null;
};

function failureReason(error: unknown): ConnectionPollReason {
  if (error instanceof PollFailure) return error.reason;
  if (error instanceof ServiceKeyError) return "unauthorized";
  if (error instanceof Error && error.name === "AbortError") return "unreachable";
  // Ошибка разбора ответа: сервис ответил, но ответ не распознан.
  return "bad_response";
}

type MarkConnectionResult =
  | { status: "written" }
  | { status: "stale" }
  | { status: "error"; reason: string };

function markConnection(
  db: PultDb,
  service: ServiceId,
  polledAt: string,
  pollReason: ConnectionPollReason,
  pollResult: string,
  identity: ConnectionIdentity,
): MarkConnectionResult {
  try {
    const written = recordConnectionPoll(db, service, {
      polledAt,
      pollResult,
      pollReason,
      expected: identity,
    });
    return { status: written ? "written" : "stale" };
  } catch (error) {
    // Пространство могло закрыться или база недоступна — остальные подключения
    // всё равно должны опроситься, но ошибку записи видно в журнале.
    return { status: "error", reason: errorReason(error, identity.secret) };
  }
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
  const secretsKey = options.secretsKey ?? null;
  let timer: ReturnType<typeof setInterval> | null = null;
  let inFlight: Promise<LimitsPollResult> | null = null;

  const MOBILEPROXY_REQUEST_INTERVAL_MS = 5_000;
  type CachedMobileProxyResponse =
    | { at: number; ok: true; value: unknown }
    | { at: number; ok: false; error: unknown };
  const mobileProxyResponses = new Map<string, CachedMobileProxyResponse>();

  /**
   * Запрос к mobileproxy не чаще раза в 5 секунд на одинаковый адрес и ключ.
   * В кэше лежит только разобранный результат (дата или сумма), не тело
   * ответа: в get_my_proxy есть логины и пароли прокси.
   */
  async function fetchMobileProxyParsed<T>(
    url: string,
    key: string,
    parse: (body: unknown) => T,
  ): Promise<T> {
    const nowMs = now().getTime();
    const digest = createHash("sha256").update(key, "utf8").digest("hex");
    const cacheKey = `${url}\u0000${digest}`;
    const cached = mobileProxyResponses.get(cacheKey);
    if (cached && nowMs - cached.at < MOBILEPROXY_REQUEST_INTERVAL_MS) {
      if (cached.ok) return cached.value as T;
      throw cached.error;
    }
    for (const [entryKey, entry] of mobileProxyResponses) {
      if (nowMs - entry.at >= MOBILEPROXY_REQUEST_INTERVAL_MS) {
        mobileProxyResponses.delete(entryKey);
      }
    }
    try {
      const body = await fetchJson(
        fetchImpl,
        url,
        { accept: "application/json", authorization: `Bearer ${key}` },
        timeoutMs,
      );
      const value = parse(body);
      mobileProxyResponses.set(cacheKey, { at: nowMs, ok: true, value });
      return value;
    } catch (error) {
      mobileProxyResponses.set(cacheKey, { at: nowMs, ok: false, error });
      throw error;
    }
  }

  async function fetchConnectionBalance(
    service: ServiceId,
    key: string,
    resourceKind: Resource["kind"],
    rate?: number,
  ): Promise<ParsedConnectionBalance> {
    switch (service) {
      case "openrouter":
        return parseOpenRouterCredits(
          await fetchJson(
            fetchImpl,
            balanceUrlFor("openrouter"),
            { accept: "application/json", authorization: `Bearer ${key}` },
            timeoutMs,
          ),
        );
      case "deepseek":
        return parseDeepSeekBalance(
          await fetchJson(
            fetchImpl,
            balanceUrlFor("deepseek"),
            { accept: "application/json", authorization: `Bearer ${key}` },
            timeoutMs,
          ),
        );
      case "timeweb": {
        const parsed = parseTimewebFinances(
          await fetchJson(
            fetchImpl,
            balanceUrlFor("timeweb"),
            { accept: "application/json", authorization: `Bearer ${key}` },
            timeoutMs,
          ),
        );
        return {
          amount: parsed.balance,
          currency: asCurrency(parsed.currency),
          // null — платы в ответе нет: опрос по личному ключу сохранит прежний
          // расход, а настоящий ноль из ответа останется нулём.
          ...(parsed.dailySpend === null ? {} : { dailySpend: parsed.dailySpend }),
        };
      }
      case "deepgram": {
        const headers = { accept: "application/json", authorization: `Token ${key}` };
        // Общий срок на весь ключ, а не отдельный таймер на каждый проект:
        // проектов может быть много, и один ключ не должен занимать опрос
        // дольше общего бюджета.
        const deadline = Date.now() + timeoutMs;
        const fetchDeepgram = (url: string) => {
          const remaining = deadline - Date.now();
          if (remaining <= 0) {
            return Promise.reject(new PollFailure("unreachable", "таймаут"));
          }
          return fetchJson(fetchImpl, url, headers, remaining);
        };
        const projects = parseDeepgramProjects(
          await fetchDeepgram(`${SERVICES.deepgram.baseUrl}/v1/projects`),
        );
        let amount = 0;
        for (const projectId of projects) {
          const balance = parseDeepgramBalances(
            await fetchDeepgram(
              `${SERVICES.deepgram.baseUrl}/v1/projects/${projectId}/balances`,
            ),
          );
          amount += balance.amount;
        }
        return { amount, currency: "USD" };
      }
      case "fal":
        return parseFalCredits(
          await fetchJson(
            fetchImpl,
            balanceUrlFor("fal"),
            { accept: "application/json", authorization: `Key ${key}` },
            timeoutMs,
          ),
        );
      case "proxyapi":
        return parseProxyApiBalance(
          await fetchJson(
            fetchImpl,
            balanceUrlFor("proxyapi"),
            { accept: "application/json", authorization: `Bearer ${key}` },
            timeoutMs,
          ),
        );
      case "twocaptcha":
        return parseTwoCaptchaBalance(
          await fetchJson(
            fetchImpl,
            balanceUrlFor("twocaptcha"),
            { accept: "application/json", "content-type": "application/json" },
            timeoutMs,
            { method: "POST", body: JSON.stringify({ clientKey: key }) },
          ),
        );
      case "dataimpulse": {
        const credentials = parseDataImpulseCredentials(key);
        if (!credentials) {
          throw new PollFailure(
            "key_error",
            "не удалось разобрать логин и пароль DataImpulse",
          );
        }
        const parsed = parseDataImpulseStats(
          await fetchJson(
            fetchImpl,
            balanceUrlFor("dataimpulse"),
            {
              accept: "application/json",
              authorization: dataImpulseAuthorization(credentials),
            },
            timeoutMs,
          ),
        );
        return {
          amount: parsed.amountGb,
          currency: null,
          unit: "GB",
        };
      }
      case "mobileproxy": {
        const parsedBalance = await fetchMobileProxyParsed(
          balanceUrlFor("mobileproxy"),
          key,
          parseMobileProxyBalance,
        );
        let paidUntil: string | null | undefined;
        if (resourceKind === "subscription") {
          const expiryUrl = expiryUrlFor("mobileproxy");
          if (expiryUrl === null) throw new Error("MobileProxy: нет адреса срока");
          paidUntil = await fetchMobileProxyParsed(expiryUrl, key, parseMobileProxyExpiry);
        }
        return {
          amount: parsedBalance.amount,
          currency: null,
          ...(paidUntil === undefined ? {} : { paidUntil }),
        };
      }
      case "apify": {
        const expiryUrl = expiryUrlFor("apify");
        if (expiryUrl === null) throw new Error("Apify: нет адреса срока");
        return {
          paidUntil: parseApifyPaidUntil(
            await fetchJson(
              fetchImpl,
              expiryUrl,
              { accept: "application/json", authorization: `Bearer ${key}` },
              timeoutMs,
            ),
          ),
        };
      }
      case "anymodel":
        return parseAnymodelBalance(
          await fetchJson(
            fetchImpl,
            balanceUrlFor("anymodel"),
            { accept: "application/json", authorization: `Bearer ${key}` },
            timeoutMs,
          ),
          rate ?? ANYMODEL_DEFAULT_RATE,
        );
      case "upcloud": {
        const credentials = parseUpCloudCredentials(key);
        if (!credentials) {
          throw new PollFailure(
            "key_error",
            "не удалось разобрать логин и пароль UpCloud",
          );
        }
        return parseUpCloudAccount(
          await fetchJson(
            fetchImpl,
            balanceUrlFor("upcloud"),
            {
              accept: "application/json",
              authorization: upCloudAuthorization(credentials),
            },
            timeoutMs,
          ),
        );
      }
      default: {
        const unknownService: never = service;
        throw new Error(`неизвестный сервис: ${String(unknownService)}`);
      }
    }
  }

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
      // Личное подключение главнее ключа владельца: ресурс с собственным
      // ключом обновляет опрос подключения, а ключ окружения его не трогает.
      const connected = new Set(
        listConnections(db)
          .filter((connection) => isServiceEnabled(connection.service))
          .map((connection) => connection.resourceId),
      );
      const resources = listResources(db).filter(
        (resource) => isTimewebBalanceResource(resource) && !connected.has(resource.id),
      );
      for (const resource of resources) {
        const next = withBalanceDue(
          {
            ...resource,
            ...(currency !== null ? { currency } : {}),
            balance: {
              amount: finances.balance,
              // Ключ окружения работает как раньше: без платы в ответе — 0.
              dailySpend: finances.dailySpend ?? 0,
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

  async function pollConnection(
    db: PultDb,
    spaceId: string,
    connection: ConnectionView,
    nowDate: Date,
    prefix: string,
  ): Promise<void> {
    const service = connection.service;
    const polledAt = nowDate.toISOString();
    // Снимок подключения на старте опроса: результат пишем только если к
    // моменту записи это всё ещё тот же ресурс и тот же шифртекст ключа.
    const identity = readConnectionIdentity(db, service);
    if (!identity || identity.resourceId !== connection.resourceId) return;
    const resourceId = identity.resourceId;
    const fail = (pollReason: ConnectionPollReason, reason: string): void => {
      const marked = markConnection(db, service, polledAt, pollReason, reason, identity);
      if (marked.status === "stale") return;
      if (marked.status === "error") {
        logger.warn(
          `${prefix}${service}: ${reason}; не удалось записать результат опроса: ${marked.reason}; прежний остаток остаётся`,
        );
        return;
      }
      logger.warn(`${prefix}${service}: ${reason}; прежний остаток остаётся`);
    };

    // До запроса: ресурс могли перевести в server, а подключение осталось.
    const before = getResource(db, resourceId);
    if (!before) {
      fail("resource_invalid", "ресурс не найден");
      return;
    }
    if (!connectionServiceSupportsKind(service, before.kind)) {
      fail("resource_invalid", "ресурс больше не является балансом");
      return;
    }
    if (secretsKey === null) {
      fail("key_error", "не удалось расшифровать ключ: главный ключ не задан");
      return;
    }
    const key = decryptConnectionKey(secretsKey, spaceId, service, identity.secret);
    if (key === null) {
      fail("key_error", "не удалось расшифровать ключ: главный ключ изменён или отсутствует");
      return;
    }

    let parsed: ParsedConnectionBalance;
    try {
      parsed = await fetchConnectionBalance(service, key, before.kind, connection.rate);
    } catch (error) {
      fail(failureReason(error), errorReason(error, key));
      return;
    }

    try {
      const skipReason = withTransaction(db.raw, (): string | null => {
        // В той же транзакции сверяем, что подключение не отключили, не
        // заменили ключ и не перенесли на другой ресурс, пока шёл запрос.
        const currentIdentity = readConnectionIdentity(db, service);
        if (
          !currentIdentity ||
          currentIdentity.resourceId !== identity.resourceId ||
          currentIdentity.secret !== identity.secret ||
          currentIdentity.rate !== identity.rate
        ) {
          // Подключение отключили, заменили ключ, курс или перенесли — молча
          // пропускаем устаревший результат.
          return null;
        }
        // Повторная проверка перед записью: вид ресурса мог смениться, пока
        // шёл запрос к сервису.
        const current = getResource(db, resourceId);
        if (!current) {
          const reason = "ресурс не найден";
          recordConnectionPoll(db, service, {
            polledAt,
            pollResult: reason,
            pollReason: "resource_invalid",
            expected: identity,
          });
          return reason;
        }
        if (!connectionServiceSupportsKind(service, current.kind)) {
          const reason = "ресурс больше не является балансом";
          recordConnectionPoll(db, service, {
            polledAt,
            pollResult: reason,
            pollReason: "resource_invalid",
            expected: identity,
          });
          return reason;
        }
        // Расход из ответа сервиса (Timeweb) пишем как есть; для сервисов без
        // расхода в ответе сохраняем ручной. Расход в прежней валюте нельзя
        // считать в валюте сервиса: если валюта ресурса
        // изменилась или не была указана, сбрасываем его.
        const parsedCurrency = parsed.currency ?? null;
        const isGigabytes = parsed.unit === "GB";
        const currencyChanged =
          parsedCurrency !== null &&
          current.currency !== parsedCurrency;
        // Единица прежнего остатка могла остаться "GB" после отключения
        // DataImpulse: тогда расход в ГБ/день нельзя записывать как доллары.
        const unitChanged = (current.balance?.unit ?? null) !== (parsed.unit ?? null);
        const dailySpend =
          parsed.dailySpend !== undefined
            ? parsed.dailySpend
            : currencyChanged || unitChanged
              ? null
              : current.balance?.dailySpend ?? null;
        // У подписки баланс пишем, только если валюта ресурса известна:
        // в ответе mobileproxy валюты нет, а сумма без валюты смысл меняет.
        // Сервис без остатка (Apify) баланс не трогает вовсе.
        const balanceSource = service === "apify" ? null : service;
        const balanceAllowed =
          parsed.amount !== undefined &&
          balanceSource !== null &&
          (current.kind === "balance" ||
            (current.currency !== null && current.currency !== undefined));
        const currencyChange =
          current.kind === "balance"
            ? isGigabytes
              ? { currency: null }
              : parsedCurrency !== null
                ? { currency: parsedCurrency }
                : {}
            : {};
        const paidUntilChange =
          parsed.paidUntil !== undefined && parsed.paidUntil !== null
            ? {
                paidUntil: parsed.paidUntil,
                ...(current.paymentDay !== null &&
                current.paymentDay !== undefined &&
                !fitsPaymentDay(parsed.paidUntil, current.paymentDay)
                  ? { paymentDay: null }
                  : {}),
              }
            : {};
        const next = withBalanceDue(
          {
            ...current,
            ...currencyChange,
            ...(balanceAllowed &&
            parsed.amount !== undefined &&
            balanceSource !== null
              ? {
                  balance: {
                    amount: parsed.amount,
                    dailySpend: isGigabytes ? null : dailySpend,
                    recordedAt: polledAt,
                    source: balanceSource,
                    ...(isGigabytes ? { unit: "GB" as const } : {}),
                  },
                }
              : {}),
            ...paidUntilChange,
          },
          nowDate,
        );
        upsertResource(db, next, nowDate);
        recordConnectionPoll(db, service, {
          polledAt,
          pollResult: CONNECTION_POLL_OK,
          pollReason: CONNECTION_POLL_OK,
          expected: identity,
        });
        return null;
      });
      if (skipReason !== null) {
        logger.warn(`${prefix}${service}: ${skipReason}; прежний остаток остаётся`);
      }
    } catch (error) {
      fail("unknown", errorReason(error, key));
    }
  }

  async function pollConnectionsForSpace(
    db: PultDb,
    spaceId: string,
    nowDate: Date,
    prefix: string,
  ): Promise<void> {
    let connections: ConnectionView[];
    try {
      connections = listConnections(db).filter((connection) =>
        isServiceEnabled(connection.service),
      );
    } catch (error) {
      logger.warn(`${prefix}${errorReason(error)}; подключения не прочитаны`);
      return;
    }
    try {
      await Promise.all(
        connections.map((connection) =>
          pollConnection(db, spaceId, connection, nowDate, prefix).catch((error: unknown) => {
            logger.warn(
              `${prefix}${connection.service}: ${errorReason(error)}; прежний остаток остаётся`,
            );
          }),
        ),
      );
    } catch (error) {
      logger.warn(`${prefix}${errorReason(error)}; подключения не опрошены`);
    }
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
      // владельца; подключения сервисов у каждого пространства свои.
      const results = await Promise.all(
        targets.map(async (target) => {
          const prefix = `[pult/limits] пространство ${target.spaceId}: `;
          const [envResult] = await Promise.all([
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
            pollConnectionsForSpace(target.db, target.spaceId, nowDate, prefix),
          ]);
          return envResult;
        }),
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
    const multiSpace = options.hub !== undefined && options.spaces !== undefined;
    if (!multiSpace) {
      const config = readLimitsEnv(env);
      // В режиме одной базы без ключей окружения источник молча выключен.
      if (!config.teamclaude && !config.timeweb) return;
    }
    // В режиме пространств таймер не зависит от ключей владельца: подключения
    // сервисов могут быть у любого человека (и появиться после старта).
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
