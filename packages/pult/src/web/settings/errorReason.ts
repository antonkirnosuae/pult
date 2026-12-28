// TAS-1396: единый разбор причины ошибки из ответа API: сначала `error`,
// затем `message`; пустые строки не считаем причиной.
export function payloadReason(payload: unknown): string | null {
  if (!payload || typeof payload !== "object") return null;
  const raw = payload as Record<string, unknown>;
  if (typeof raw.error === "string" && raw.error.trim()) return raw.error.trim();
  if (typeof raw.message === "string" && raw.message.trim()) return raw.message.trim();
  return null;
}
