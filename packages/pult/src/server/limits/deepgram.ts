export type ParsedDeepgramBalance = {
  amount: number;
  currency: "USD";
};

/** id проекта подставляется в адрес, поэтому только буквы, цифры и дефис. */
const PROJECT_ID = /^[A-Za-z0-9-]+$/;

/** Предел проектов, опрашиваемых по одному ключу за один цикл. */
export const MAX_DEEPGRAM_PROJECTS = 20;

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function finiteNonNegative(value: unknown): number | null {
  if (typeof value === "boolean") return null;
  if (typeof value === "number") {
    return Number.isFinite(value) && value >= 0 ? value : null;
  }
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
  }
  return null;
}

/**
 * Разбор записанного ответа `GET /v1/projects` Deepgram: список id проектов.
 * Пустой список — ошибка, не ноль. Слишком длинный список отклоняется, чтобы
 * один ключ не запускал бесконечную серию запросов. id, который нельзя
 * безопасно подставить в адрес `/v1/projects/{id}/balances`, отклоняется до
 * запроса.
 */
export function parseDeepgramProjects(body: unknown): string[] {
  const root = asRecord(body);
  if (!root || !Array.isArray(root.projects)) {
    throw new Error("Deepgram: в ответе нет projects");
  }
  if (root.projects.length === 0) {
    throw new Error("Deepgram: пустой список проектов");
  }
  if (root.projects.length > MAX_DEEPGRAM_PROJECTS) {
    throw new Error("Deepgram: слишком много проектов");
  }
  const ids: string[] = [];
  for (const raw of root.projects) {
    const project = asRecord(raw);
    const id = project?.project_id;
    if (typeof id !== "string" || !PROJECT_ID.test(id)) {
      throw new Error("Deepgram: недопустимый project_id");
    }
    ids.push(id);
  }
  return ids;
}

/**
 * Разбор записанного ответа `GET /v1/projects/{id}/balances` Deepgram:
 * `balances[]` с `amount` и `units`. Остаток — сумма; чужие единицы (не usd)
 * не складываем и не переводим, пустой или отсутствующий список — ошибка.
 */
export function parseDeepgramBalances(body: unknown): ParsedDeepgramBalance {
  const root = asRecord(body);
  if (!root || !Array.isArray(root.balances)) {
    throw new Error("Deepgram: в ответе нет balances");
  }
  if (root.balances.length === 0) {
    throw new Error("Deepgram: пустой список balances");
  }
  let total = 0;
  for (const raw of root.balances) {
    const row = asRecord(raw);
    if (!row) throw new Error("Deepgram: битый элемент balances");
    if (typeof row.units !== "string" || row.units.trim().toLowerCase() !== "usd") {
      throw new Error("Deepgram: единицы баланса не USD");
    }
    const amount = finiteNonNegative(row.amount);
    if (amount === null) throw new Error("Deepgram: в балансе нет числа amount");
    total += amount;
  }
  return { amount: total, currency: "USD" };
}
