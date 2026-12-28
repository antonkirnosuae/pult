import { createHash, randomBytes } from "node:crypto";
import { transaction } from "./db.js";
import { dictionaries, type Locale } from "../i18n/index.js";
import { getHubMeta, getPersonBySpaceId, setHubMeta, type HubDb } from "./hub.js";
import { safeFetch, type SafeFetchExtraOptions } from "./safeFetch.js";

/**
 * Telegram-тревоги Пульта: привязка личного чата к пространству по коду из
 * `POST /api/telegram/link` и длинный опрос бота (`getMe` + `getUpdates`).
 * Токен бота — секрет: он стоит в адресе запроса, поэтому сырые ошибки
 * `fetch` и адреса наружу (в журнал, ошибки тревог, ответы API) не отдаются.
 */

export const TELEGRAM_API_BASE = "https://api.telegram.org";
export const TELEGRAM_CODE_TTL_MS = 15 * 60 * 1000;
export const TELEGRAM_LONG_POLL_TIMEOUT_SEC = 25;
export const TELEGRAM_UPDATE_OFFSET_KEY = "telegram_update_offset";
/** Общий предел safeFetch для Telegram: длинный опрос идёт 25 с + запас. */
export const TELEGRAM_FETCH_TIMEOUT_MS = 60_000;
/**
 * Предел тела ответа Telegram: `getUpdates` отдаёт пачку до 100 обновлений,
 * а одно сообщение — до 4096 символов; дефолтных 64 КБ safeFetch не хватает,
 * и обрезанный JSON навсегда клинил бы long poll.
 */
export const TELEGRAM_MAX_BODY_BYTES = 4 * 1024 * 1024;
export const TELEGRAM_UPDATES_LIMIT = 100;

export type TelegramFetchOptions = Pick<
  SafeFetchExtraOptions,
  "checkAddress" | "resolve" | "timeoutMs" | "maxBodyBytes" | "ca"
>;

/**
 * Fetch для Telegram Bot API. Вебхуковый `safeFetch` по умолчанию не читает
 * тело ответа (`readBody: false`) и режет запрос 10 секундами — для `getMe`,
 * `getUpdates` (JSON и `retry_after`) и длинного опроса нужен свой режим:
 * читаем тело целиком (до 4 МБ) и держим предел не меньше long poll. Реальный
 * срок каждого запроса по-прежнему задаёт `AbortSignal` вызывающего.
 */
export function createTelegramFetch(options: TelegramFetchOptions = {}): typeof fetch {
  return (input, init = {}) =>
    safeFetch(input, init, {
      readBody: true,
      timeoutMs: options.timeoutMs ?? TELEGRAM_FETCH_TIMEOUT_MS,
      maxBodyBytes: options.maxBodyBytes ?? TELEGRAM_MAX_BODY_BYTES,
      ...(options.checkAddress !== undefined ? { checkAddress: options.checkAddress } : {}),
      ...(options.resolve !== undefined ? { resolve: options.resolve } : {}),
      ...(options.ca !== undefined ? { ca: options.ca } : {}),
    });
}

export const telegramFetch: typeof fetch = createTelegramFetch();

export const TELEGRAM_START_OK = dictionaries.ru.alerts.telegramStartOk;
export const TELEGRAM_START_EXPIRED = dictionaries.ru.alerts.telegramStartExpired;
export const TELEGRAM_START_NO_CODE = dictionaries.ru.alerts.telegramStartNoCode;
export const TELEGRAM_STOP_OK = dictionaries.ru.alerts.telegramStopOk;

const CODE_BYTES = 24; // base64url = 32 символа, предел Telegram для start — 64
const GET_ME_TIMEOUT_MS = 10_000;
const MESSAGE_TIMEOUT_MS = 10_000;
const INITIAL_BACKOFF_MS = 1000;
const MAX_BACKOFF_MS = 60_000;

export type TelegramLink = {
  spaceId: string;
  chatId: string;
  username: string | null;
  linkedAt: string;
};

export type TelegramLinkView = {
  username: string | null;
  linkedAt: string;
};

type TelegramLinkRow = {
  space_id: string;
  chat_id: string;
  username: string | null;
  linked_at: string;
};

type TelegramCodeRow = {
  code_hash: string;
  space_id: string;
  expires_at: string;
};

export function hashTelegramCode(code: string): string {
  return createHash("sha256").update(code, "utf8").digest("hex");
}

export function createTelegramCode(
  hub: HubDb,
  input: { spaceId: string; now: Date },
): { code: string; expiresAt: string } {
  const code = randomBytes(CODE_BYTES).toString("base64url");
  const codeHash = hashTelegramCode(code);
  const expiresAt = new Date(input.now.getTime() + TELEGRAM_CODE_TTL_MS).toISOString();
  transaction(hub, () => {
    // Новый код отменяет прежний код того же пространства.
    hub.raw.prepare("DELETE FROM telegram_codes WHERE space_id = ?").run(input.spaceId);
    hub.raw
      .prepare("INSERT INTO telegram_codes (code_hash, space_id, expires_at) VALUES (?, ?, ?)")
      .run(codeHash, input.spaceId, expiresAt);
  });
  return { code, expiresAt };
}

/** Пространство кода без погашения — чтобы ответить об истёкшей ссылке на его языке. */
export function peekTelegramCodeSpace(hub: HubDb, code: string): string | null {
  if (code.length === 0) return null;
  const row = hub.raw
    .prepare("SELECT space_id FROM telegram_codes WHERE code_hash = ?")
    .get(hashTelegramCode(code)) as { space_id?: unknown } | undefined;
  return typeof row?.space_id === "string" ? row.space_id : null;
}

/** Погасить код: вернуть space_id или null (неверный/просроченный/уже использован). */
export function consumeTelegramCode(
  hub: HubDb,
  code: string,
  now: Date,
): string | null {
  if (code.length === 0) return null;
  const codeHash = hashTelegramCode(code);
  return transaction(hub, () => {
    const row = hub.raw
      .prepare("SELECT * FROM telegram_codes WHERE code_hash = ?")
      .get(codeHash) as TelegramCodeRow | undefined;
    if (!row) return null;
    hub.raw.prepare("DELETE FROM telegram_codes WHERE code_hash = ?").run(codeHash);
    const expiresMs = Date.parse(row.expires_at);
    if (!Number.isFinite(expiresMs) || expiresMs <= now.getTime()) return null;
    return row.space_id;
  });
}

export function deleteTelegramCodesForSpace(hub: HubDb, spaceId: string): void {
  hub.raw.prepare("DELETE FROM telegram_codes WHERE space_id = ?").run(spaceId);
}

export function getTelegramLink(hub: HubDb, spaceId: string): TelegramLink | null {
  const row = hub.raw
    .prepare("SELECT * FROM telegram_links WHERE space_id = ?")
    .get(spaceId) as TelegramLinkRow | undefined;
  if (!row) return null;
  return {
    spaceId: row.space_id,
    chatId: row.chat_id,
    username: row.username ?? null,
    linkedAt: row.linked_at,
  };
}

export function getTelegramLinkView(hub: HubDb, spaceId: string): TelegramLinkView | null {
  const link = getTelegramLink(hub, spaceId);
  return link ? { username: link.username, linkedAt: link.linkedAt } : null;
}

export function upsertTelegramLink(
  hub: HubDb,
  input: {
    spaceId: string;
    chatId: string;
    username: string | null;
    linkedAt: string;
  },
): void {
  transaction(hub, () => {
    // Один чат — одна привязка: перенос чата в другое пространство не должен
    // оставлять старые тревоги идущими в тот же личный чат.
    hub.raw
      .prepare("DELETE FROM telegram_links WHERE chat_id = ? AND space_id <> ?")
      .run(input.chatId, input.spaceId);
    hub.raw
      .prepare(
        `INSERT INTO telegram_links (space_id, chat_id, username, linked_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(space_id) DO UPDATE SET
           chat_id = excluded.chat_id,
           username = excluded.username,
           linked_at = excluded.linked_at`,
      )
      .run(input.spaceId, input.chatId, input.username, input.linkedAt);
  });
}

export function deleteTelegramLinkForSpace(hub: HubDb, spaceId: string): boolean {
  const result = hub.raw.prepare("DELETE FROM telegram_links WHERE space_id = ?").run(spaceId);
  return Number(result.changes) > 0;
}

/** Убрать все привязки чата (`/stop`, блокировка бота, `my_chat_member` → kicked). */
export function deleteTelegramLinksForChat(hub: HubDb, chatId: string): number {
  const result = hub.raw.prepare("DELETE FROM telegram_links WHERE chat_id = ?").run(chatId);
  return Number(result.changes);
}

function getTelegramSpaceIdByChat(hub: HubDb, chatId: string): string | null {
  const row = hub.raw
    .prepare("SELECT space_id FROM telegram_links WHERE chat_id = ? LIMIT 1")
    .get(chatId) as { space_id?: unknown } | undefined;
  return typeof row?.space_id === "string" ? row.space_id : null;
}

/** Канал доставки тревог в личный чат пространства. */
export type TelegramChannel = {
  token: string;
  chatId: string;
  spaceId: string;
  /** Удалить привязку пространства (бот заблокирован, 403). */
  onForbidden: () => void;
};

/**
 * Канал для пространства по текущей привязке в hub. Читает привязку каждый
 * раз заново: подключили Telegram — следующий проход уже шлёт туда.
 */
export function buildTelegramChannel(
  hub: HubDb,
  spaceId: string,
  token: string | null | undefined,
): TelegramChannel | null {
  if (!token) return null;
  const link = getTelegramLink(hub, spaceId);
  if (!link) return null;
  return {
    token,
    chatId: link.chatId,
    spaceId,
    onForbidden: () => {
      deleteTelegramLinkForSpace(hub, spaceId);
    },
  };
}

export type TelegramSendResult =
  | { ok: true }
  | { ok: false; kind: "forbidden" }
  | { ok: false; kind: "status"; status: number }
  | { ok: false; kind: "network" };

export type TelegramInlineKeyboard = {
  inline_keyboard: Array<Array<{ text: string; url: string }>>;
};

function isHttpsUrl(raw: string): boolean {
  try {
    return new URL(raw).protocol === "https:";
  } catch {
    return false;
  }
}

/** Текст тревоги для Telegram: заголовок, текст, ссылка кнопкой или строкой. */
export function buildTelegramAlertBody(payload: {
  title: string;
  text: string;
  link: { url: string; label: string };
}): { text: string; replyMarkup?: TelegramInlineKeyboard } {
  let text = `${payload.title}\n${payload.text}`;
  if (isHttpsUrl(payload.link.url)) {
    return {
      text,
      replyMarkup: {
        inline_keyboard: [[{ text: payload.link.label, url: payload.link.url }]],
      },
    };
  }
  // Telegram не принимает кнопки с http/localhost — ссылка строкой в тексте.
  text += `\n${payload.link.label}: ${payload.link.url}`;
  return { text };
}

async function cancelBody(response: Response): Promise<void> {
  try {
    if (response.body) await response.body.cancel();
  } catch {
    // тело не нужно, ошибка закрытия потока не влияет на отправку
  }
}

/**
 * `sendMessage` обычным текстом (без parse_mode). Таймаут — как у вебхука.
 * Сырая ошибка fetch наружу не возвращается: в ней может быть адрес с токеном.
 */
export async function sendTelegramMessage(
  fetchImpl: typeof fetch,
  input: {
    token: string;
    chatId: string;
    text: string;
    replyMarkup?: TelegramInlineKeyboard;
    timeoutMs: number;
  },
): Promise<TelegramSendResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), input.timeoutMs);
  timer.unref?.();
  try {
    const body: Record<string, unknown> = {
      chat_id: input.chatId,
      text: input.text,
    };
    if (input.replyMarkup) body.reply_markup = input.replyMarkup;
    const response = await fetchImpl(
      `${TELEGRAM_API_BASE}/bot${input.token}/sendMessage`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: controller.signal,
      },
    );
    await cancelBody(response);
    const status = Number(response.status);
    if (status >= 200 && status < 300) return { ok: true };
    if (status === 403) return { ok: false, kind: "forbidden" };
    return { ok: false, kind: "status", status };
  } catch {
    return { ok: false, kind: "network" };
  } finally {
    clearTimeout(timer);
  }
}

type TelegramApiResult =
  | { kind: "ok"; result: unknown }
  | { kind: "http"; status: number; retryAfter?: number }
  | { kind: "invalid"; status: number }
  | { kind: "network" };

function parseRetryAfter(data: unknown, response: Response): number | undefined {
  if (data !== null && typeof data === "object") {
    const parameters = (data as { parameters?: { retry_after?: unknown } }).parameters;
    if (typeof parameters?.retry_after === "number" && Number.isFinite(parameters.retry_after)) {
      return Math.max(1, Math.ceil(parameters.retry_after));
    }
  }
  try {
    const header = response.headers?.get?.("retry-after");
    if (header) {
      const value = Number(header);
      if (Number.isFinite(value)) return Math.max(1, Math.ceil(value));
    }
  } catch {
    // у подмены fetch заголовков может не быть
  }
  return undefined;
}

export type TelegramService = {
  readonly token: string | null;
  available(): boolean;
  botUsername(): string | null;
  channelFor(spaceId: string): TelegramChannel | null;
  start(): void;
  stop(): Promise<void>;
};

export type TelegramServiceOptions = {
  hub: HubDb;
  token: string | null;
  /** По умолчанию — Telegram-обёртка safeFetch, а не вебхуковый fetch. */
  fetchImpl?: typeof fetch;
  now: () => Date;
  onError?: (message: string) => void;
  /** Для тестов: стартовая пауза повтора, по умолчанию 1 секунда. */
  initialBackoffMs?: number;
  /** Для тестов: длительность длинного опроса, по умолчанию 25 секунд. */
  longPollTimeoutSec?: number;
  /** Язык ответов бота для пространства (настройки → последний вход → ru). */
  localeForSpace?: (spaceId: string) => Locale;
};

export function createTelegramService(options: TelegramServiceOptions): TelegramService {
  const { hub, token, now } = options;
  const fetchImpl = options.fetchImpl ?? telegramFetch;
  const report = options.onError ?? (() => {});
  const initialBackoffMs = Math.max(1, options.initialBackoffMs ?? INITIAL_BACKOFF_MS);
  const longPollTimeoutSec = options.longPollTimeoutSec ?? TELEGRAM_LONG_POLL_TIMEOUT_SEC;
  const localeForSpace =
    options.localeForSpace ??
    ((spaceId: string): Locale => getPersonBySpaceId(hub, spaceId)?.locale ?? "ru");
  const localeForChat = (chatId: string): Locale => {
    const spaceId = getTelegramSpaceIdByChat(hub, chatId);
    return spaceId === null ? "ru" : localeForSpace(spaceId);
  };

  let botUsername: string | null = null;
  let started = false;
  let stopped = false;
  let loopPromise: Promise<void> | null = null;
  let activeController: AbortController | null = null;
  let sleepTimer: NodeJS.Timeout | null = null;
  let sleepResolve: (() => void) | null = null;

  const sleep = (ms: number): Promise<void> => {
    if (stopped || ms <= 0) return Promise.resolve();
    return new Promise((resolve) => {
      sleepResolve = resolve;
      sleepTimer = setTimeout(() => {
        sleepTimer = null;
        sleepResolve = null;
        resolve();
      }, ms);
      sleepTimer.unref?.();
    });
  };

  const wakeSleep = () => {
    if (sleepTimer) {
      clearTimeout(sleepTimer);
      sleepTimer = null;
    }
    const resolve = sleepResolve;
    sleepResolve = null;
    resolve?.();
  };

  const call = async (
    method: string,
    body: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<TelegramApiResult> => {
    if (stopped || !token) return { kind: "network" };
    const controller = new AbortController();
    activeController = controller;
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();
    try {
      const response = await fetchImpl(`${TELEGRAM_API_BASE}/bot${token}/${method}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      const status = Number(response.status);
      let data: unknown = null;
      let parsed = false;
      try {
        data = await response.json();
        parsed = true;
      } catch {
        // не JSON или обрезанное тело — статус 2xx не считается успехом
      }
      if (status >= 200 && status < 300) {
        if (
          parsed &&
          data !== null &&
          typeof data === "object" &&
          (data as { ok?: unknown }).ok === true
        ) {
          return { kind: "ok", result: (data as { result?: unknown }).result };
        }
        return { kind: "invalid", status };
      }
      if (status === 429) {
        const retryAfter = parseRetryAfter(data, response);
        return retryAfter === undefined
          ? { kind: "http", status }
          : { kind: "http", status, retryAfter };
      }
      return { kind: "http", status };
    } catch {
      return { kind: "network" };
    } finally {
      clearTimeout(timer);
      if (activeController === controller) activeController = null;
    }
  };

  const sendReply = async (chatId: string, text: string): Promise<void> => {
    if (!token || stopped) return;
    await sendTelegramMessage(fetchImpl, {
      token,
      chatId,
      text,
      timeoutMs: MESSAGE_TIMEOUT_MS,
    });
  };

  const handleMessage = async (message: {
    chat?: { id?: unknown; type?: unknown; username?: unknown };
    from?: { username?: unknown };
    text?: unknown;
  }): Promise<void> => {
    const chat = message.chat;
    if (!chat || chat.type !== "private") return;
    if (typeof message.text !== "string") return;
    const text = message.text.trim();
    if (!text.startsWith("/")) return;
    const chatId = String(chat.id);
    const username =
      typeof message.from?.username === "string"
        ? message.from.username
        : typeof chat.username === "string"
          ? chat.username
          : null;

    const startMatch = /^\/start(?:@[A-Za-z0-9_]+)?(?:\s+([\s\S]+))?$/.exec(text);
    if (startMatch) {
      const code = (startMatch[1] ?? "").trim().split(/\s+/)[0] ?? "";
      if (code.length === 0) {
        const locale = localeForChat(chatId);
        await sendReply(chatId, dictionaries[locale].alerts.telegramStartNoCode);
        return;
      }
      const codeSpaceId = peekTelegramCodeSpace(hub, code);
      const spaceId = consumeTelegramCode(hub, code, now());
      if (!spaceId) {
        const locale =
          codeSpaceId !== null ? localeForSpace(codeSpaceId) : localeForChat(chatId);
        await sendReply(chatId, dictionaries[locale].alerts.telegramStartExpired);
        return;
      }
      upsertTelegramLink(hub, {
        spaceId,
        chatId,
        username,
        linkedAt: now().toISOString(),
      });
      const locale = localeForSpace(spaceId);
      await sendReply(chatId, dictionaries[locale].alerts.telegramStartOk);
      return;
    }

    if (/^\/stop(?:@[A-Za-z0-9_]+)?$/.test(text)) {
      const locale = localeForChat(chatId);
      deleteTelegramLinksForChat(hub, chatId);
      await sendReply(chatId, dictionaries[locale].alerts.telegramStopOk);
      return;
    }
  };

  const handleUpdate = async (update: unknown): Promise<void> => {
    if (update === null || typeof update !== "object") return;
    const record = update as {
      message?: Parameters<typeof handleMessage>[0];
      my_chat_member?: {
        chat?: { id?: unknown; type?: unknown };
        new_chat_member?: { status?: unknown };
      };
    };
    if (record.my_chat_member) {
      const member = record.my_chat_member;
      if (member.chat?.type !== "private") return;
      if (member.new_chat_member?.status === "kicked") {
        deleteTelegramLinksForChat(hub, String(member.chat.id));
      }
      return;
    }
    if (record.message) await handleMessage(record.message);
  };

  const readOffset = (): number | null => {
    const raw = getHubMeta(hub, TELEGRAM_UPDATE_OFFSET_KEY);
    if (raw === null) return null;
    const value = Number(raw);
    return Number.isInteger(value) && value >= 0 ? value : null;
  };

  const run = async (): Promise<void> => {
    let backoff = initialBackoffMs;
    while (!stopped) {
      const response = await call("getMe", {}, GET_ME_TIMEOUT_MS);
      if (stopped) return;
      if (response.kind === "ok") {
        const result = response.result as { username?: unknown } | null;
        if (typeof result?.username === "string" && result.username.trim().length > 0) {
          botUsername = result.username.trim();
          break;
        }
      }
      if (response.kind === "http" && response.status === 429) {
        await sleep(Math.max(1, response.retryAfter ?? 1) * 1000);
      } else {
        report("Telegram: getMe не ответил, повторю позже");
        await sleep(backoff);
        backoff = Math.min(backoff * 2, MAX_BACKOFF_MS);
      }
    }
    if (stopped) return;

    let offset = readOffset();
    let updateBackoff = initialBackoffMs;
    while (!stopped) {
      const body: Record<string, unknown> = {
        timeout: longPollTimeoutSec,
        limit: TELEGRAM_UPDATES_LIMIT,
        allowed_updates: ["message", "my_chat_member"],
      };
      if (offset !== null) body.offset = offset;
      const response = await call(
        "getUpdates",
        body,
        longPollTimeoutSec * 1000 + 10_000,
      );
      if (stopped) return;
      if (response.kind === "ok") {
        updateBackoff = initialBackoffMs;
        const updates = Array.isArray(response.result) ? response.result : [];
        for (const update of updates) {
          if (stopped) return;
          try {
            await handleUpdate(update);
          } catch {
            report("Telegram: не удалось обработать обновление");
          }
          const updateId =
            update !== null && typeof update === "object"
              ? (update as { update_id?: unknown }).update_id
              : undefined;
          if (typeof updateId === "number" && Number.isFinite(updateId)) {
            const next = updateId + 1;
            if (offset === null || next > offset) {
              offset = next;
              setHubMeta(hub, TELEGRAM_UPDATE_OFFSET_KEY, String(next));
            }
          }
        }
        continue;
      }
      if (response.kind === "http" && response.status === 429) {
        await sleep(Math.max(1, response.retryAfter ?? 1) * 1000);
        continue;
      }
      if (response.kind === "invalid") {
        report("Telegram: ответ getUpdates не разобран, повторю позже");
      }
      await sleep(updateBackoff);
      updateBackoff = Math.min(updateBackoff * 2, MAX_BACKOFF_MS);
    }
  };

  return {
    token,
    available() {
      return token !== null && botUsername !== null;
    },
    botUsername() {
      return botUsername;
    },
    channelFor(spaceId: string) {
      return buildTelegramChannel(hub, spaceId, token);
    },
    start() {
      if (!token || started) return;
      started = true;
      stopped = false;
      loopPromise = run().catch(() => {
        report("Telegram: опрос бота остановился с ошибкой");
      });
    },
    async stop() {
      if (!started) return;
      stopped = true;
      wakeSleep();
      activeController?.abort();
      const loop = loopPromise;
      loopPromise = null;
      started = false;
      if (loop) await loop.catch(() => {});
    },
  };
}
