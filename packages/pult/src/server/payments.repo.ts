import { advance, type Resource } from "../contract/index.js";
import { toDayNumber } from "../contract/dates.js";
import { withTransaction, type PultDb } from "./db.js";
import { toUtcIso } from "./iso.js";
import { getResource, listResources, upsertResource } from "./resources.repo.js";
import { listChecks } from "./telemetry.repo.js";

export type PaymentSource = "manual" | "auto";

export type Payment = {
  id: number;
  resourceId: string;
  paidAt: string;
  fromPaidUntil: string | null;
  toPaidUntil: string;
  paymentDay: number | null;
  source: PaymentSource;
  /** Сумма оплаты; null — старые записи до миграции 14. */
  amount: number | null;
};

export type RecordPaymentInput = Omit<Payment, "id" | "amount"> & {
  amount?: number | null;
};

export type MarkPaidResult =
  | { ok: true; resource: Resource; payment: Payment }
  | { ok: false; reason: "not_found" }
  | { ok: false; reason: "conflict"; currentPaidUntil: string | null }
  | { ok: false; reason: "cannot_advance"; currentPaidUntil: string | null };

type PaymentRow = {
  id: number;
  resource_id: string;
  paid_at: string;
  from_paid_until: string | null;
  to_paid_until: string;
  payment_day: number | null;
  source: PaymentSource;
  amount: number | null;
};

function rowToPayment(row: PaymentRow): Payment {
  return {
    id: Number(row.id),
    resourceId: row.resource_id,
    paidAt: row.paid_at,
    fromPaidUntil: row.from_paid_until,
    toPaidUntil: row.to_paid_until,
    paymentDay: row.payment_day,
    source: row.source,
    amount: row.amount ?? null,
  };
}

export function recordPayment(db: PultDb, input: RecordPaymentInput): Payment {
  const normalized: RecordPaymentInput & { amount: number | null } = {
    ...input,
    paidAt: toUtcIso(input.paidAt),
    amount: input.amount ?? null,
  };
  const result = db.raw
    .prepare(
      `INSERT INTO payments (resource_id, paid_at, from_paid_until, to_paid_until, payment_day, source, amount)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      normalized.resourceId,
      normalized.paidAt,
      normalized.fromPaidUntil,
      normalized.toPaidUntil,
      normalized.paymentDay,
      normalized.source,
      normalized.amount,
    );
  return {
    id: Number(result.lastInsertRowid),
    ...normalized,
  };
}

/** Последняя принятая оплата ресурса по дате оплаты (и id при равенстве). */
export function latestPaymentForResource(
  db: PultDb,
  resourceId: string,
): Payment | null {
  const row = db.raw
    .prepare(
      `SELECT * FROM payments
       WHERE resource_id = ?
       ORDER BY julianday(paid_at) DESC, id DESC
       LIMIT 1`,
    )
    .get(resourceId) as PaymentRow | undefined;
  return row ? rowToPayment(row) : null;
}

export function listPayments(
  db: PultDb,
  range?: { from?: string; to?: string },
): Payment[] {
  const conditions: string[] = [];
  const params: string[] = [];
  if (range?.from !== undefined) {
    conditions.push("julianday(paid_at) >= julianday(?)");
    params.push(toUtcIso(range.from));
  }
  if (range?.to !== undefined) {
    conditions.push("julianday(paid_at) <= julianday(?)");
    params.push(toUtcIso(range.to));
  }
  const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
  const rows = db.raw
    .prepare(`SELECT * FROM payments ${where} ORDER BY julianday(paid_at), id`)
    .all(...params) as PaymentRow[];
  return rows.map(rowToPayment);
}

/**
 * «Оплачено» человеком: сдвигает срок от прежнего `paidUntil` через `advance`
 * и пишет оплату. Если срок уже другой — 409 с текущим значением; проверка,
 * сдвиг и запись идут одной транзакцией, поэтому двойное нажатие не сдвинет
 * срок дважды.
 */
export function markResourcePaid(
  db: PultDb,
  resourceId: string,
  expectedPaidUntil: string | null,
  now: Date,
): MarkPaidResult {
  return withTransaction(db.raw, () => {
    const current = getResource(db, resourceId);
    if (!current) return { ok: false, reason: "not_found" };
    const currentPaidUntil = current.paidUntil ?? null;
    if (currentPaidUntil !== expectedPaidUntil) {
      return { ok: false, reason: "conflict", currentPaidUntil };
    }
    if (
      currentPaidUntil === null ||
      current.period === null ||
      current.period === "none"
    ) {
      return { ok: false, reason: "cannot_advance", currentPaidUntil };
    }
    const advanced = advance(current);
    if (
      advanced.paidUntil === null ||
      advanced.paidUntil === current.paidUntil
    ) {
      return { ok: false, reason: "cannot_advance", currentPaidUntil };
    }
    upsertResource(db, advanced, now);
    const payment = recordPayment(db, {
      resourceId: current.id,
      paidAt: now.toISOString(),
      fromPaidUntil: currentPaidUntil,
      toPaidUntil: advanced.paidUntil,
      paymentDay: advanced.paymentDay ?? null,
      source: "manual",
      amount: current.price ?? null,
    });
    return { ok: true, resource: advanced, payment };
  });
}

/**
 * Авто-оплата: ресурсы с `payment: "auto"` и периодом месяц/год, у которых
 * срок уже прошёл (сегодня — ещё не прошёл), сдвигаются через `advance` до
 * ближайшего не прошедшего срока. Каждый шаг пишется в журнал оплат с
 * пометкой `auto`. Ручные ресурсы и балансы не трогаем.
 */
export function applyAutoPayments(db: PultDb, now: Date): number {
  const today = toDayNumber(now);
  const paidAt = now.toISOString();
  return withTransaction(db.raw, () => {
    const checks = listChecks(db);
    let shifts = 0;
    for (const resource of listResources(db)) {
      if (resource.payment !== "auto") continue;
      if (resource.kind === "balance") continue;
      // Срок домена — из whois/RDAP; после успешной проверки автооплата его не
      // трогает, иначе просрочка маскируется сдвигом на год вперёд.
      if (
        resource.kind === "domain" &&
        checks.some(
          (check) =>
            check.kind === "domain" &&
            check.resourceId === resource.id &&
            check.lastSuccessAt !== null &&
            check.lastSuccessAt !== undefined &&
            check.lastSuccessAt !== "",
        )
      ) {
        continue;
      }
      if (resource.period !== "month" && resource.period !== "year") continue;
      if (resource.paidUntil === null || resource.paidUntil === undefined) continue;

      let current = resource;
      while (
        current.paidUntil !== null &&
        current.paidUntil !== undefined &&
        toDayNumber(current.paidUntil) < today
      ) {
        const next = advance(current);
        if (next.paidUntil === null || next.paidUntil === current.paidUntil) break;
        upsertResource(db, next, now);
        recordPayment(db, {
          resourceId: next.id,
          paidAt,
          fromPaidUntil: current.paidUntil ?? null,
          toPaidUntil: next.paidUntil,
          paymentDay: next.paymentDay ?? null,
          source: "auto",
          amount: next.price ?? null,
        });
        current = next;
        shifts += 1;
      }
    }
    return shifts;
  });
}
