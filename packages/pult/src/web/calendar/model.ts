// TAS-1356: модель вида «Календарь». Оплаты — occurrences, суммы — totals,
// цвет — общее правило статуса (rows / resourceStatus), без своей арифметики.
import {
  occurrences,
  resourceDueDate,
  resourceStatus,
  rows,
  type Currency,
  type Resource,
  type Settings,
  type Status,
  type Totals,
} from "../../contract/index";
import {
  daysLabel,
  dueLabel,
  fromDayNumber,
  pluralRu,
  toDayNumber,
} from "../../contract/dates";
import { totals } from "../../contract/money";
import type { PultStateResponse } from "../state";
import {
  formatMoney,
  formatShortDuration,
  isActiveIncident,
  latestMeasurementFor,
} from "../resource";

export { formatMoney };

const DAY_MS = 86_400_000;
const NB = "\u00a0";

const MONTHS_GENITIVE = [
  "января",
  "февраля",
  "марта",
  "апреля",
  "мая",
  "июня",
  "июля",
  "августа",
  "сентября",
  "октября",
  "ноября",
  "декабря",
] as const;

const MONTHS_NOMINATIVE = [
  "Январь",
  "Февраль",
  "Март",
  "Апрель",
  "Май",
  "Июнь",
  "Июль",
  "Август",
  "Сентябрь",
  "Октябрь",
  "Ноябрь",
  "Декабрь",
] as const;

const WEEKDAYS_SHORT = ["вс", "пн", "вт", "ср", "чт", "пт", "сб"] as const;

const CURRENCY_ORDER: readonly Currency[] = ["RUB", "USD", "EUR"];

const DEFAULT_SETTINGS: Settings = {
  thresholds: { serverDays: 7, domainDays: 30, otherDays: 3 },
  alerts: {
    payment: true,
    server: true,
    site: true,
    backup: true,
    disk: true,
    modelLimit: true,
  },
  showForeign: true,
};

export type CalendarMonthParam = { year: number; month: number };

export type CalendarItemKind = "pay" | "long" | "past" | "now" | "paid";

export type CalendarItem = {
  key: string;
  id: string;
  resourceId: string | null;
  checkId?: string | null;
  name: string;
  date: string;
  d: number;
  tone: Status;
  cap: string;
  hover: string | null;
  priceCap: string | null;
  forecast: boolean;
  alien: boolean;
  first: boolean;
  kind: CalendarItemKind;
  long?: boolean;
  past?: boolean;
  now?: boolean;
  down?: boolean;
  paid?: boolean;
};

export type CalendarData = {
  year: number;
  month: number;
  m: number;
  A: number;
  B: number;
  T: number;
  cur: boolean;
  from: string;
  to: string;
  totals: Totals;
  none: Resource[];
  long: CalendarItem[];
  past: CalendarItem[];
  now: CalendarItem[];
  pay: (fromDay: number, toDay: number) => CalendarItem[];
};

export type SummaryParts = {
  label: string;
  amounts: string[];
  withoutPrice: string | null;
};

export function parseCalendarMonth(pathname: string): CalendarMonthParam | null {
  const match = /^\/calendar\/(\d{4})-(0[1-9]|1[0-2])$/.exec(pathname);
  if (!match) return null;
  return { year: Number(match[1]), month: Number(match[2]) };
}

export function calendarMonthPath(year: number, month: number): string {
  return `/calendar/${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}`;
}

export function shiftMonth(month: CalendarMonthParam, delta: number): CalendarMonthParam {
  const index = month.year * 12 + (month.month - 1) + delta;
  const year = Math.floor(index / 12);
  const next = index - year * 12 + 1;
  return { year, month: next };
}

export function resourceCaption(resource: Resource): string {
  if (resource.ownership === "other") return "чужой";
  if (resource.kind === "balance") return "баланс";
  if (resource.price && resource.currency !== null) {
    return formatMoney(resource.price, resource.currency);
  }
  return `без${NB}цены`;
}

export function monthTitle(year: number, month: number): string {
  return `${MONTHS_NOMINATIVE[month - 1] ?? ""} ${year}`;
}

export function dayMonthLabel(day: number): string {
  const date = new Date(day * DAY_MS);
  return `${date.getUTCDate()}${NB}${MONTHS_GENITIVE[date.getUTCMonth()]!}`;
}

export function monthShortLabel(day: number): string {
  const date = new Date(day * DAY_MS);
  return MONTHS_GENITIVE[date.getUTCMonth()]!.slice(0, 3);
}

export function weekdayShort(day: number): string {
  return WEEKDAYS_SHORT[new Date(day * DAY_MS).getUTCDay()]!;
}

function daysText(n: number): string {
  return daysLabel(n).replace(" ", NB);
}

function parseNow(state: PultStateResponse, override?: Date): Date {
  if (override) return override;
  const parsed = new Date(state.now);
  return Number.isNaN(parsed.getTime()) ? new Date(0) : parsed;
}

function safeDay(value: string): number | null {
  try {
    return toDayNumber(value);
  } catch {
    return null;
  }
}

function timeOf(value: string | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : parsed;
}

export function pastDurationLabel(ms: number): string {
  const totalMinutes = Math.max(0, Math.round(ms / 60_000));
  if (totalMinutes < 60) {
    const minutes = Math.max(1, totalMinutes);
    return `${minutes}${NB}${pluralRu(minutes, "минута", "минуты", "минут")}`;
  }
  const hours = Math.round(totalMinutes / 60);
  return `${hours}${NB}${pluralRu(hours, "час", "часа", "часов")}`;
}

function paymentTone(resource: Resource, settings: Settings, now: Date, date: string): Status {
  const clone: Resource = { ...resource, paidUntil: date, balance: null };
  const status = resourceStatus(clone, { resources: [clone] }, settings, now);
  return status === "none" ? "green" : status;
}

function toIsoDay(day: number): string {
  return fromDayNumber(day);
}

export function buildCalendarData(
  state: PultStateResponse,
  monthParam: CalendarMonthParam | null,
  nowOverride?: Date,
): CalendarData {
  const now = parseNow(state, nowOverride);
  const nowTime = now.getTime();
  const T = toDayNumber(now);
  const currentDate = new Date(T * DAY_MS);
  const year = monthParam?.year ?? currentDate.getUTCFullYear();
  const month = monthParam?.month ?? currentDate.getUTCMonth() + 1;
  const mo = month - 1;
  const m = year * 12 + mo;
  const A = Date.UTC(year, mo, 1) / DAY_MS;
  const B = Date.UTC(year, mo + 1, 0) / DAY_MS;
  const from = toIsoDay(A);
  const to = toIsoDay(B);
  const cur = T >= A && T <= B;

  const settings = state.settings ?? DEFAULT_SETTINGS;
  const allResources = state.resources ?? [];
  const visible =
    settings.showForeign === false
      ? allResources.filter((resource) => resource.ownership !== "other")
      : allResources;
  const visibleById = new Map(visible.map((resource) => [resource.id, resource]));

  const rowList = rows(
    {
      resources: allResources,
      projects: state.projects,
      measurements: state.measurements ?? [],
      checks: state.checks ?? [],
      modelLimits: state.modelLimits ?? [],
      incidents: state.incidents ?? [],
      outages: state.outages ?? [],
    },
    settings,
    now,
  );
  const rowStatus = new Map<string, Status>();
  const rowById = new Map(rowList.map((row) => [row.id, row]));
  for (const row of rowList) {
    if (row.kind === "resource" && row.resourceId !== null) {
      rowStatus.set(row.resourceId, row.status);
    }
  }

  type Effective = { resource: Resource; effective: Resource; due: string; dueDay: number };
  const effectiveList: Effective[] = [];
  for (const resource of visible) {
    const due = resourceDueDate(resource, now);
    if (due === null) continue;
    const dueDay = safeDay(due);
    if (dueDay === null) continue;
    const effective = resource.paidUntil === due ? resource : { ...resource, paidUntil: due };
    effectiveList.push({ resource, effective, due, dueDay });
  }

  const pay = (fromDay: number, toDay: number): CalendarItem[] => {
    const start = Math.max(fromDay, T);
    if (start > toDay) return [];
    const fromStr = toIsoDay(start);
    const toStr = toIsoDay(toDay);
    const result: CalendarItem[] = [];
    for (const { resource, effective, dueDay } of effectiveList) {
      let dates: string[] = [];
      try {
        dates = occurrences(effective, fromStr, toStr);
      } catch {
        dates = [];
      }
      for (const date of dates) {
        const d = safeDay(date);
        if (d === null) continue;
        const first = d === dueDay;
        const rowTone = rowStatus.get(resource.id);
        const tone: Status =
          first && rowTone && rowTone !== "none"
            ? rowTone
            : paymentTone(resource, settings, now, date);
        const forecast = resource.kind === "balance";
        const alien = resource.ownership === "other";
        const cap = forecast ? "прогноз" : resourceCaption(resource);
        result.push({
          key: first ? resource.id : `${resource.id}:${date}`,
          id: resource.id,
          resourceId: resource.id,
          name: resource.name,
          date,
          d,
          tone,
          cap,
          hover: dueLabel(date, now),
          priceCap: cap,
          forecast,
          alien,
          first,
          kind: "pay",
        });
      }
    }
    result.sort((a, b) => {
      if (a.d !== b.d) return a.d - b.d;
      if (a.id !== b.id) return a.id < b.id ? -1 : 1;
      return a.date < b.date ? -1 : a.date > b.date ? 1 : 0;
    });
    return result;
  };

  const long: CalendarItem[] = [];
  const past: CalendarItem[] = [];
  const nowItems: CalendarItem[] = [];

  // Просроченные оплаты тянутся с дня срока до сегодня.
  for (const resource of visible) {
    const due = resourceDueDate(resource, now);
    if (due === null) continue;
    const dueDay = safeDay(due);
    if (dueDay === null || dueDay >= T) continue;
    const n = T - dueDay;
    if (n < 1) continue;
    long.push({
      key: `long:overdue:${resource.id}`,
      id: resource.id,
      resourceId: resource.id,
      name: resource.name,
      date: toIsoDay(dueDay),
      d: dueDay,
      tone: "red",
      cap: `просрочено ${daysText(n)}`,
      hover: null,
      priceCap: null,
      forecast: false,
      alien: resource.ownership === "other",
      first: true,
      kind: "long",
      long: true,
    });
  }

  // Копии баз: не проходящая — красная, ручная — жёлтая.
  for (const check of state.checks ?? []) {
    if (check.kind !== "backup") continue;
    const row = rowById.get(`backup:${check.id}`);
    if (!row || (row.status !== "red" && row.status !== "yellow")) continue;
    const linked = row.resourceId ? visibleById.get(row.resourceId) : undefined;
    if (row.resourceId && !linked) continue;
    if (row.status === "red") {
      // Время ошибки обновляется с каждой неудачной попыткой, поэтому срок
      // считаем от последней удачной копии, как «Сроки» и «Связи».
      const rawDate = check.lastSuccessAt ?? check.lastErrorAt;
      const startDay = rawDate ? safeDay(rawDate) : null;
      const d = startDay ?? T;
      const n = T - d;
      const cap = n >= 1 ? `не проходит ${daysText(n)}` : "не проходит";
      if (n >= 1) {
        long.push({
          key: `long:check:${check.id}`,
          id: row.resourceId ?? check.id,
          resourceId: row.resourceId ?? null,
          checkId: check.id,
          name: row.name,
          date: toIsoDay(d),
          d,
          tone: "red",
          cap,
          hover: null,
          priceCap: null,
          forecast: false,
          alien: linked?.ownership === "other",
          first: true,
          kind: "long",
          long: true,
        });
      } else {
        nowItems.push({
          key: `now:check:${check.id}`,
          id: row.resourceId ?? check.id,
          resourceId: row.resourceId ?? null,
          checkId: check.id,
          name: row.name,
          date: toIsoDay(T),
          d: T,
          tone: "red",
          cap,
          hover: null,
          priceCap: null,
          forecast: false,
          alien: linked?.ownership === "other",
          first: true,
          kind: "now",
          now: true,
          down: true,
        });
      }
      continue;
    }
    if (check.manual) {
      const rawDate = check.lastSuccessAt ?? check.lastErrorAt;
      const startDay = rawDate ? safeDay(rawDate) : null;
      const d = startDay ?? T;
      const n = T - d;
      const cap = n >= 1 ? `вручную, ${daysText(n)} назад` : "вручную, сегодня";
      if (n >= 1) {
        long.push({
          key: `long:check:${check.id}`,
          id: row.resourceId ?? check.id,
          resourceId: row.resourceId ?? null,
          checkId: check.id,
          name: row.name,
          date: toIsoDay(d),
          d,
          tone: "yellow",
          cap,
          hover: null,
          priceCap: null,
          forecast: false,
          alien: linked?.ownership === "other",
          first: true,
          kind: "long",
          long: true,
        });
      } else {
        past.push({
          key: `past:check:${check.id}`,
          id: row.resourceId ?? check.id,
          resourceId: row.resourceId ?? null,
          checkId: check.id,
          name: row.name,
          date: toIsoDay(d),
          d,
          tone: "yellow",
          cap,
          hover: null,
          priceCap: null,
          forecast: false,
          alien: linked?.ownership === "other",
          first: true,
          kind: "past",
          past: true,
        });
      }
    }
  }

  // Молчащий сервер: строка из общего правила («молчит N дней») и день последнего замера.
  for (const resource of visible) {
    if (resource.kind !== "server") continue;
    const row = rowById.get(`resource:${resource.id}`);
    if (!row || !row.label.startsWith("молчит")) continue;
    const latest = latestMeasurementFor(resource.id, state.measurements ?? [], nowTime);
    if (!latest) continue;
    const startDay = safeDay(latest.measuredAt);
    if (startDay === null) continue;
    const n = T - startDay;
    if (n < 1) continue;
    long.push({
      key: `long:silent:${resource.id}`,
      id: resource.id,
      resourceId: resource.id,
      name: resource.name,
      date: toIsoDay(startDay),
      d: startDay,
      tone: row.status,
      cap: `молчит ${daysText(n)}`,
      hover: null,
      priceCap: null,
      forecast: false,
      alien: resource.ownership === "other",
      first: true,
      kind: "long",
      long: true,
    });
  }

  // Происшествия: активные — на сегодня, завершённые — на день начала.
  const seenNow = new Set<string>();
  for (const incident of state.incidents ?? []) {
    const startTime = timeOf(incident.startedAt);
    if (startTime === null || startTime > nowTime) continue;
    const endTime = timeOf(incident.endedAt);
    const active = isActiveIncident(incident, nowTime);
    const linked = incident.resourceId ? visibleById.get(incident.resourceId) : undefined;
    if (incident.resourceId && !linked) continue;
    if (active) {
      if (incident.kind === "backup") continue;
      const dedupeKey = incident.resourceId ?? incident.id;
      if (seenNow.has(dedupeKey)) continue;
      seenNow.add(dedupeKey);
      let cap: string;
      if (incident.kind === "server" || incident.kind === "site") {
        cap = `не отвечает ${formatShortDuration(nowTime - startTime)}`;
      } else if (incident.kind === "connection") {
        cap = "нет соединения";
      } else {
        cap = incident.title;
      }
      nowItems.push({
        key: `now:${dedupeKey}`,
        id: dedupeKey,
        resourceId: incident.resourceId ?? null,
        name: linked?.name ?? incident.title,
        date: toIsoDay(T),
        d: T,
        tone: "red",
        cap,
        hover: null,
        priceCap: null,
        forecast: false,
        alien: linked?.ownership === "other",
        first: true,
        kind: "now",
        now: true,
        down: true,
      });
    } else {
      if (incident.kind === "backup") continue;
      const startDay = safeDay(incident.startedAt);
      if (startDay === null) continue;
      const duration = pastDurationLabel(endTime! - startTime);
      let cap: string;
      if (incident.kind === "server" || incident.kind === "site") {
        cap = `${duration} не отвечал`;
      } else if (incident.kind === "connection") {
        cap = "нет соединения";
      } else {
        cap = incident.title;
      }
      past.push({
        key: `past:${incident.id}`,
        id: incident.resourceId ?? incident.id,
        resourceId: incident.resourceId ?? null,
        name: linked?.name ?? incident.title,
        date: toIsoDay(startDay),
        d: startDay,
        tone: "red",
        cap,
        hover: null,
        priceCap: null,
        forecast: false,
        alien: linked?.ownership === "other",
        first: true,
        kind: "past",
        past: true,
      });
    }
  }

  // Прошлые оплаты — только отмеченные «Оплачено» (журнал оплат).
  for (const entry of state.paymentLog ?? []) {
    const day = safeDay(entry.paidAt);
    if (day === null || day > T) continue;
    const resource = visibleById.get(entry.resourceId);
    if (!resource) continue;
    past.push({
      key: `paid:${entry.id}`,
      id: resource.id,
      resourceId: resource.id,
      name: resource.name,
      date: toIsoDay(day),
      d: day,
      tone: "green",
      cap: "оплачено",
      hover: null,
      priceCap: resourceCaption(resource),
      forecast: false,
      alien: resource.ownership === "other",
      first: false,
      kind: "paid",
      past: true,
      paid: true,
    });
  }

  const none = visible.filter(
    (resource) => resourceDueDate(resource, now) === null && resource.period !== "none",
  );

  // Суммы шапки считаются по тем же дням, что и оплаты на сетке: с сегодня
  // в текущем месяце и с начала в будущем; в прошлом месяце оплат на днях нет.
  const totalsFrom = toIsoDay(Math.max(A, T));
  const monthTotals = totals(visible, totalsFrom, to);

  return {
    year,
    month,
    m,
    A,
    B,
    T,
    cur,
    from,
    to,
    totals: monthTotals,
    none,
    long,
    past,
    now: nowItems,
    pay,
  };
}

export function summaryParts(data: CalendarData): SummaryParts {
  const amounts = CURRENCY_ORDER.filter((currency) => data.totals.byCurrency[currency]).map(
    (currency) => formatMoney(data.totals.byCurrency[currency], currency),
  );
  return {
    label: data.cur ? "Осталось" : "За месяц",
    amounts,
    withoutPrice: data.totals.withoutPrice > 0 ? `без цены ${data.totals.withoutPrice}` : null,
  };
}

