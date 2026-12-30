import { isoDate, isoDateTime } from "../../contract/schema.js";

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * Разбор ответа `GET /v2/users/me/limits` Apify: срок оплаченного периода —
 * дата из `data.monthlyUsageCycle.endAt` (ISO 8601). Остальные поля ответа
 * (расход, лимиты) не читаем и не возвращаем. Пустой или битый ответ — ошибка:
 * прежний срок ресурса при этом не меняется.
 */
export function parseApifyPaidUntil(body: unknown): string {
  const root = asRecord(body);
  if (!root) throw new Error("Apify: в ответе нет объекта");
  const data = asRecord(root.data);
  if (!data) throw new Error("Apify: в ответе нет data");
  const cycle = asRecord(data.monthlyUsageCycle);
  if (!cycle) throw new Error("Apify: в ответе нет monthlyUsageCycle");
  const endAt = cycle.endAt;
  if (typeof endAt !== "string") {
    throw new Error("Apify: в monthlyUsageCycle нет строки endAt");
  }
  let date: string;
  if (isoDate.safeParse(endAt).success) {
    date = endAt;
  } else if (isoDateTime.safeParse(endAt).success) {
    date = endAt.slice(0, 10);
  } else {
    throw new Error("Apify: endAt не ISO 8601");
  }
  if (!isoDate.safeParse(date).success) {
    throw new Error("Apify: endAt не корректная дата");
  }
  return date;
}
