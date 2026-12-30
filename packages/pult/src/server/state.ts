import { fromDayNumber, occurrences, toDayNumber } from "../contract/dates.js";
import { resourceDueDate } from "../contract/limits.js";
import type { Outage } from "../contract/silence.js";
import type {
  Check,
  Incident,
  Measurement,
  ModelLimit,
  Project,
  Resource,
} from "../contract/schema.js";
import type { PultDb } from "./db.js";
import { sweepSilence } from "./ingest.js";
import {
  applyAutoPayments,
  latestPaymentForResource,
  listPayments,
  type Payment,
} from "./payments.repo.js";
import { listProjects } from "./projects.repo.js";
import { listResources } from "./resources.repo.js";
import { getSettingsView, type SettingsView } from "./settings.repo.js";
import {
  listChecks,
  listIncidents,
  listModelLimits,
  measurementsWithDiskHistory,
  retentionCutoff,
} from "./telemetry.repo.js";

const DAY_MS = 86_400_000;

export type StatePayment = {
  resourceId: string;
  date: string;
};

export type PultStateResponse = {
  resources: Resource[];
  projects: Project[];
  measurements: Measurement[];
  checks: Check[];
  modelLimits: ModelLimit[];
  incidents: Incident[];
  /** Повторы оплат на текущий и следующий календарный месяц (по Москве). */
  payments: StatePayment[];
  /** Отмеченные оплаты за последние два месяца (журнал). */
  paymentLog: Payment[];
  settings: SettingsView;
  /** Перерывы в работе Пульта: экран и MCP считают молчание с их учётом. */
  outages: readonly Outage[];
  /** Время сервера, ISO. */
  now: string;
};

export function twoMonthWindow(now: Date): { from: string; to: string } {
  const today = toDayNumber(now);
  const date = new Date(today * DAY_MS);
  const year = date.getUTCFullYear();
  const month = date.getUTCMonth();
  const first = Date.UTC(year, month, 1) / DAY_MS;
  const last = Date.UTC(year, month + 2, 0) / DAY_MS;
  return { from: fromDayNumber(first), to: fromDayNumber(last) };
}

export function paymentOccurrences(resources: readonly Resource[], now: Date): StatePayment[] {
  const { from, to } = twoMonthWindow(now);
  const result: StatePayment[] = [];
  for (const resource of resources) {
    const due = resourceDueDate(resource, now);
    if (due === null) continue;
    const effective: Resource = resource.paidUntil === due ? resource : { ...resource, paidUntil: due };
    for (const date of occurrences(effective, from, to)) {
      result.push({ resourceId: resource.id, date });
    }
  }
  result.sort((a, b) => {
    if (a.date !== b.date) return a.date < b.date ? -1 : 1;
    if (a.resourceId === b.resourceId) return 0;
    return a.resourceId < b.resourceId ? -1 : 1;
  });
  return result;
}

export function getState(
  db: PultDb,
  now: Date,
  outages: readonly Outage[],
): PultStateResponse {
  applyAutoPayments(db, now);
  sweepSilence(db, now, outages);
  const resources = listResources(db).map((resource) => {
    const due = resourceDueDate(resource, now);
    return resource.paidUntil === due ? resource : { ...resource, paidUntil: due };
  });
  const paymentsFrom = new Date(now.getTime() - 62 * DAY_MS).toISOString();
  const paymentLog = listPayments(db, { from: paymentsFrom });
  const loggedIds = new Set(paymentLog.map((payment) => payment.id));
  for (const resource of resources) {
    const latest = latestPaymentForResource(db, resource.id);
    if (latest !== null && !loggedIds.has(latest.id)) {
      paymentLog.push(latest);
      loggedIds.add(latest.id);
    }
  }
  paymentLog.sort((a, b) => {
    const diff = Date.parse(a.paidAt) - Date.parse(b.paidAt);
    return diff !== 0 ? diff : a.id - b.id;
  });
  // Интерфейсу нужны закрытые происшествия за всё окно хранения (180 дней):
  // блок «Происшествия» и календарь прошлых месяцев. Происшествия под
  // активным условием оставляем и старше, чтобы тревога прислала конец.
  const incidentsSince = retentionCutoff(now);
  return {
    resources,
    projects: listProjects(db),
    measurements: measurementsWithDiskHistory(db),
    checks: listChecks(db),
    modelLimits: listModelLimits(db),
    incidents: listIncidents(db, {
      since: incidentsSince,
      keepActiveConditionIncidents: true,
    }),
    payments: paymentOccurrences(resources, now),
    paymentLog,
    settings: getSettingsView(db),
    outages,
    now: now.toISOString(),
  };
}
