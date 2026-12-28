// TAS-1389: клиентские вызовы /api/mcp-keys. Полный ключ приходит только в
// ответе POST; список и отзыв работают без токена. Ошибка 409 limit_reached
// несёт готовый русский message с сервера — показываем его как есть.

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

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "McpKeyError";
    this.status = status;
    this.code = code;
  }
}

function readMessage(payload: unknown): { code: string; message: string } {
  if (!payload || typeof payload !== "object") return { code: "", message: "" };
  const record = payload as Record<string, unknown>;
  const code = typeof record.error === "string" ? record.error : "";
  const message =
    typeof record.message === "string" && record.message.trim() ? record.message.trim() : "";
  return { code, message };
}

async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

function fallbackError(status: number, action: "list" | "create" | "revoke"): string {
  if (status === 401) return "Сессия истекла — войдите заново";
  if (status === 403) return "Недостаточно прав для этого действия";
  if (action === "create") return "Не удалось создать ключ. Попробуйте ещё раз.";
  if (action === "revoke") return "Не удалось отозвать ключ. Попробуйте ещё раз.";
  return "Не удалось загрузить ключи. Попробуйте ещё раз.";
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
export async function listMcpKeys(request: PultRequest): Promise<McpKey[]> {
  const response = await request("/api/mcp-keys", {
    credentials: "same-origin",
    headers: { Accept: "application/json" },
    cache: "no-store",
  });
  if (response.status === 404) return [];
  const payload = await readJson(response);
  if (!response.ok) {
    const { code, message } = readMessage(payload);
    throw new McpKeyError(
      response.status,
      code,
      message || fallbackError(response.status, "list"),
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
): Promise<CreatedMcpKey> {
  const response = await request("/api/mcp-keys", {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ name: input.name, access: input.access }),
  });
  const payload = await readJson(response);
  if (!response.ok) {
    const { code, message } = readMessage(payload);
    throw new McpKeyError(
      response.status,
      code,
      message || fallbackError(response.status, "create"),
    );
  }
  if (!isMcpKey(payload) || typeof (payload as { token?: unknown }).token !== "string") {
    throw new McpKeyError(500, "bad_response", "Сервер не вернул ключ. Попробуйте ещё раз.");
  }
  const created = payload as CreatedMcpKey;
  if (!created.token) {
    throw new McpKeyError(500, "bad_response", "Сервер не вернул ключ. Попробуйте ещё раз.");
  }
  return created;
}

export async function revokeMcpKey(request: PultRequest, id: string): Promise<void> {
  const response = await request(`/api/mcp-keys/${encodeURIComponent(id)}`, {
    method: "DELETE",
    credentials: "same-origin",
    headers: { Accept: "application/json" },
  });
  if (response.ok) return;
  const payload = await readJson(response);
  const { code, message } = readMessage(payload);
  if (response.status === 404) {
    throw new McpKeyError(404, code || "not_found", message || "Ключ не найден — возможно, его уже отозвали.");
  }
  throw new McpKeyError(
    response.status,
    code,
    message || fallbackError(response.status, "revoke"),
  );
}

export function mcpKeyErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof McpKeyError) return error.message;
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
