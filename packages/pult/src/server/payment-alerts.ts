import { toDayNumber } from "../contract/dates.js";
import type { Resource, Settings } from "../contract/schema.js";

export type PaymentStage = "threshold" | "due" | "overdue";

/** Порог дней до срока оплаты для вида ресурса. */
export function paymentThresholdDays(
  resource: Pick<Resource, "kind">,
  settings: Settings,
): number {
  if (resource.kind === "server") return settings.thresholds.serverDays;
  if (resource.kind === "domain") return settings.thresholds.domainDays;
  return settings.thresholds.otherDays;
}

/** Срок этого баланса считается от остатка и сдвигается чуть ли не каждый день. */
export function isRecordedBalance(resource: Pick<Resource, "kind" | "balance">): boolean {
  return resource.kind === "balance" && resource.balance !== null && resource.balance !== undefined;
}

/** Стадия точечной тревоги оплаты на сутки `today` (номер суток по Москве). */
export function paymentStage(
  resource: Pick<Resource, "kind" | "balance" | "paidUntil">,
  settings: Settings,
  today: number,
): PaymentStage | null {
  if (isRecordedBalance(resource)) return null;
  if (resource.paidUntil === null || resource.paidUntil === undefined) return null;
  const diff = toDayNumber(resource.paidUntil) - today;
  const threshold = paymentThresholdDays(resource, settings);
  if (diff > 0 && diff <= threshold) return "threshold";
  if (diff === 0) return "due";
  if (diff < 0) return "overdue";
  return null;
}

export function paymentEventKey(
  resourceId: string,
  paidUntil: string,
  stage: PaymentStage,
): string {
  return `payment:${resourceId}:${paidUntil}:${stage}`;
}

/**
 * Префиксы `payment:<id>:<paidUntil>:` для текущих сроков ресурсов. Чистка не
 * трогает ни одну отправленную тревогу с таким префиксом (`threshold`, `due`,
 * `overdue` или иной вид), пока срок у ресурса не сменился и ресурс не удалён:
 * `paymentCandidates` может пересоздать её с тем же ключом.
 */
export function currentPaymentEventPrefixes(
  resources: readonly Pick<Resource, "id" | "paidUntil">[],
): Set<string> {
  const prefixes = new Set<string>();
  for (const resource of resources) {
    if (resource.paidUntil === null || resource.paidUntil === undefined) continue;
    prefixes.add(`payment:${resource.id}:${resource.paidUntil}:`);
  }
  return prefixes;
}
