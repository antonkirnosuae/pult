// TAS-1389: клиентские вызовы /api/mcp-keys. Полный ключ приходит только в
// ответе POST; список и отзыв работают без токена. Ошибка 409 limit_reached
// несёт готовый message с сервера; в русской локали показываем его как
// есть, в английской — переводим по коду и статусу.
import type { Locale } from "../../contract/index";
import { dictionaries, type ConnectMessages } from "../../i18n";

export type McpKeyAccess = "read" | "write";

export type McpKey = {
  id: string;
  name: string;
  access: McpKeyAccess;
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
};

export type CreatedMcpKey = McpKey & { token: string };

export type PultRequest = (input: string, init?: RequestInit) => Promise<Response>;

export class McpKeyError extends Error {
  readonly status: number;
  readonly code: string;
  readonly max?: number;

  constructor(status: number, code: string, message: string, max?: number) {
    super(message);
    this.name = "McpKeyError";
    this.status = status;
    this.code = code;
    if (max !== undefined) this.max = max;
  }
}

function readMessage(payload: unknown): { code: string; message: string; max?: number } {
  if (!payload || typeof payload !== "object") return { code: "", message: "" };
  const record = payload as Record<string, unknown>;
  const code = typeof record.error === "string" ? record.error : "";
  const message =
    typeof record.message === "string" && record.message.trim() ? record.message.trim() : "";
  const max = typeof record.max === "number" ? record.max : undefined;
  return { code, message, ...(max === undefined ? {} : { max }) };
}

async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

function fallbackError(
  status: number,
  action: "list" | "create" | "revoke",
  messages: ConnectMessages,
): string {
  if (status === 401) return messages.errors.sessionExpired;
  if (status === 403) return messages.errors.forbidden;
  if (action === "create") return messages.errors.createKeyFailed;
  if (action === "revoke") return messages.errors.revokeKeyFailed;
  return messages.errors.listKeysFailed;
}

function isMcpKey(value: unknown): value is McpKey {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.id === "string" &&
    typeof record.name === "string" &&
    (record.access === "read" || record.access === "write") &&
    typeof record.createdAt === "string"
  );
}

/** Список действующих ключей. 404 старого сервера без ручки = пустой список. */
export async function listMcpKeys(
  request: PultRequest,
  messages: ConnectMessages = dictionaries.ru.connect,
): Promise<McpKey[]> {
  const response = await request("/api/mcp-keys", {
    credentials: "same-origin",
    headers: { Accept: "application/json" },
    cache: "no-store",
  });
  if (response.status === 404) return [];
  const payload = await readJson(response);
  if (!response.ok) {
    const { code, message, max } = readMessage(payload);
    throw new McpKeyError(
      response.status,
      code,
      message || fallbackError(response.status, "list", messages),
      max,
    );
  }
  if (!Array.isArray(payload)) return [];
  return payload
    .filter(isMcpKey)
    .map((key) => ({
      ...key,
      lastUsedAt: typeof key.lastUsedAt === "string" ? key.lastUsedAt : null,
      revokedAt: typeof key.revokedAt === "string" ? key.revokedAt : null,
    }));
}

export async function createMcpKey(
  request: PultRequest,
  input: { name: string; access: McpKeyAccess },
  messages: ConnectMessages = dictionaries.ru.connect,
): Promise<CreatedMcpKey> {
  const response = await request("/api/mcp-keys", {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ name: input.name, access: input.access }),
  });
  const payload = await readJson(response);
  if (!response.ok) {
    const { code, message, max } = readMessage(payload);
    throw new McpKeyError(
      response.status,
      code,
      message || fallbackError(response.status, "create", messages),
      max,
    );
  }
  if (!isMcpKey(payload) || typeof (payload as { token?: unknown }).token !== "string") {
    throw new McpKeyError(500, "bad_response", messages.errors.noKeyFromServer);
  }
  const created = payload as CreatedMcpKey;
  if (!created.token) {
    throw new McpKeyError(500, "bad_response", messages.errors.noKeyFromServer);
  }
  return created;
}

export async function revokeMcpKey(
  request: PultRequest,
  id: string,
  messages: ConnectMessages = dictionaries.ru.connect,
): Promise<void> {
  const response = await request(`/api/mcp-keys/${encodeURIComponent(id)}`, {
    method: "DELETE",
    credentials: "same-origin",
    headers: { Accept: "application/json" },
  });
  if (response.ok) return;
  const payload = await readJson(response);
  const { code, message, max } = readMessage(payload);
  if (response.status === 404) {
    throw new McpKeyError(404, code || "not_found", message || messages.errors.keyNotFound);
  }
  throw new McpKeyError(
    response.status,
    code,
    message || fallbackError(response.status, "revoke", messages),
    max,
  );
}

export function mcpKeyErrorMessage(
  error: unknown,
  fallback: string,
  locale: Locale = "ru",
): string {
  if (!(error instanceof McpKeyError)) return fallback;
  if (locale === "ru") return error.message;
  const m = dictionaries[locale].connect.errors;
  if (error.status === 401) return m.sessionExpired;
  if (error.status === 403) return m.forbidden;
  if (error.code === "limit_reached") return m.limitReached(error.max ?? 5);
  if (error.status === 404 || error.code === "not_found") return m.keyNotFound;
  if (error.code === "bad_response") return m.noKeyFromServer;
  return fallback;
}

/** Публичная часть созданного ключа — без полного токена. */
export function publicMcpKey(key: CreatedMcpKey | McpKey): McpKey {
  const { token: _token, ...rest } = key as CreatedMcpKey;
  return {
    id: rest.id,
    name: rest.name,
    access: rest.access,
    createdAt: rest.createdAt,
    lastUsedAt: rest.lastUsedAt ?? null,
    revokedAt: rest.revokedAt ?? null,
  };
}
