// TAS-1367: чистая модель вида «Нагрузка». Строка на сервер собирается из
// `/api/state` (последний замер, происшествие, диски с историей) и `/api/load`
// (прогноз из `forecast` по mount). Ничего не считаем в вебе, кроме показа.
import {
  LOAD_RANGES,
  daysLabel,
  moscowDateParts,
  moscowTimeLabel,
  toDayNumber,
  type DiskForecast,
  type LoadHistory,
  type LoadPoint,
  type LoadRange,
  type Locale,
  type Measurement,
  type Resource,
} from "../../contract/index";
import { dictionaries } from "../../i18n";
import type { PultStateResponse } from "../state";
import { formatElapsed, shortDateTimeLabel } from "../dates/format";
import { activeIncidentFor } from "../resource/derive";
import { mostFilledDisk, resolveServerDisks, type ResolvedDisk } from "../resource/disks";
import { visibleResources } from "../resources/model";

export const LOAD_NBSP = "\u00a0";
export const STALE_AFTER_MS = 5 * 60 * 1000;
const DAY_MS = 86_400_000;
const MSK_OFFSET_MS = 3 * 3_600_000;

export type LoadMetric = "disk" | "mem" | "cpu";
export type LoadServerStatus = "outage" | "live" | "stale" | "nodata";

export type LoadServerRow = {
  resource: Resource;
  id: string;
  name: string;
  status: LoadServerStatus;
  measurement: Measurement | null;
  latestTime: number | null;
  measuredAt: string | null;
  measuredAtText: string | null;
  stale: boolean;
  outage: boolean;
  incidentElapsed: string | null;
  disks: ResolvedDisk[];
  primary: ResolvedDisk | null;
  cpuPercent: number | null;
  memoryUsedGb: number | null;
  memoryTotalGb: number | null;
  memoryPercent: number | null;
  freeGb: number | null;
  leftPercent: number | null;
  forecastDays: number | null;
  forecastText: string | null;
  warnings: string[];
  reason: string;
  reasonTone: "red" | "yellow" | null;
  hot: boolean;
  tone: "red" | "yellow" | "green" | "none";
  canConnect: boolean;
};

function clampPercent(value: number): number {
  return Math.max(0, Math.min(100, value));
}

function finiteOrNull(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function parseNowIso(nowIso: string): Date {
  const parsed = new Date(nowIso);
  return Number.isNaN(parsed.getTime()) ? new Date(0) : parsed;
}

function momentLabel(iso: string, nowIso: string, locale: Locale): string | null {
  const m = dictionaries[locale].load;
  const target = moscowDateParts(iso);
  const now = moscowDateParts(nowIso);
  if (target && now && target.year === now.year && target.month === now.month && target.day === now.day) {
    const time = moscowTimeLabel(iso);
    return time ? m.atTime(time) : null;
  }
  const full = shortDateTimeLabel(iso, nowIso, locale);
  if (!full) return null;
  // Английский «last reading November 11, 10:00» без предлога перед датой;
  // русский «последний замер в 11 ноября, 10:00» остаётся как был.
  return locale === "en" ? full : m.atTime(full);
}

function daysPhrase(days: number, locale: Locale): string {
  return daysLabel(days, locale).replace(" ", LOAD_NBSP);
}

export function formatLoadPercent(value: number, locale: Locale = "ru"): string {
  if (locale === "en") return `${Math.round(value)}%`;
  return `${Math.round(value)}${LOAD_NBSP}%`;
}

export function toneFor(
  row: LoadServerRow,
  metric: LoadMetric,
): "green" | "yellow" | "red" | "none" {
  if (row.outage) return "red";
  if (row.status === "nodata" || row.status === "stale") return "none";
  if (metric === "mem" && (row.memoryPercent ?? 0) >= 90) return "yellow";
  if (metric === "disk" && row.primary?.known && (row.primary.percent ?? 0) >= 85) return "yellow";
  if (metric === "cpu" && (row.cpuPercent ?? 0) >= 90) return "yellow";
  return "green";
}

export function formatGb(value: number, locale: Locale = "ru"): string {
  const m = dictionaries[locale].load;
  const decimal = locale === "en" ? "." : ",";
  if (value >= 1000) {
    return `${(Math.round(value / 100) / 10).toFixed(1).replace(".", decimal)}${LOAD_NBSP}${m.tb}`;
  }
  return `${Math.round(value)}${LOAD_NBSP}${m.gb}`;
}

function forecastFor(
  history: LoadHistory | null,
  resourceId: string,
  mount: string | undefined,
): DiskForecast | null {
  if (!history || !mount) return null;
  const list = history.forecast[resourceId];
  if (!list) return null;
  return list.find((item) => item.mount === mount) ?? null;
}

function rowFor(
  state: PultStateResponse,
  resource: Resource,
  history: LoadHistory | null,
  now: Date,
  nowMs: number,
  nowIso: string,
  locale: Locale,
): LoadServerRow {
  const m = dictionaries[locale].load;
  const resolved = resolveServerDisks(state.measurements, resource.id, nowMs);
  const measurement = resolved.latest;
  const latestTime = resolved.latestTime;
  const incident = activeIncidentFor(state, resource.id, ["server"], now);
  const outage = incident !== null;
  const stale =
    measurement !== null && latestTime !== null && nowMs - latestTime > STALE_AFTER_MS;
  const status: LoadServerStatus = outage
    ? "outage"
    : !measurement
      ? "nodata"
      : stale
        ? "stale"
        : "live";

  const cpuPercent = measurement
    ? clampPercent(finiteOrNull(measurement.cpuPercent) ?? 0)
    : null;
  const memoryTotalGb = measurement ? finiteOrNull(measurement.memoryTotalGb) : null;
  const memoryUsedGb = measurement ? finiteOrNull(measurement.memoryUsedGb) : null;
  const memoryPercent =
    memoryTotalGb !== null && memoryTotalGb > 0 && memoryUsedGb !== null
      ? clampPercent((memoryUsedGb / memoryTotalGb) * 100)
      : null;

  const primary = mostFilledDisk(resolved.disks);
  const primaryPercent = primary?.percent ?? null;
  const freeGb =
    primary?.known && primary.freeGb !== null
      ? primary.freeGb
      : primary?.known && primary.totalGb !== null && primaryPercent !== null
        ? Math.max(0, primary.totalGb * (1 - primaryPercent / 100))
        : null;
  const leftPercent =
    primary?.known && primaryPercent !== null ? clampPercent(100 - primaryPercent) : null;

  const forecast = primary ? forecastFor(history, resource.id, primary.mount) : null;
  const forecastDays = forecast && forecast.days !== null ? forecast.days : null;
  const forecastText =
    forecastDays !== null ? m.lastsFor(daysPhrase(forecastDays, locale)) : null;

  const memoryWarn = memoryPercent !== null && memoryPercent >= 90;
  const diskWarn = primary?.known === true && primaryPercent !== null && primaryPercent >= 85;
  const warnings: string[] = [];
  if (memoryWarn && memoryPercent !== null) {
    warnings.push(m.memoryWarning(formatLoadPercent(memoryPercent, locale)));
  }
  if (diskWarn && primaryPercent !== null) {
    warnings.push(m.diskUsed(formatLoadPercent(primaryPercent, locale)));
  }

  const incidentElapsed = incident
    ? formatElapsed(incident.startedAt, now, locale)
    : null;
  const measuredAtText =
    measurement !== null ? momentLabel(measurement.measuredAt, nowIso, locale) : null;

  let reason = "";
  if (outage) {
    reason = m.notResponding(incidentElapsed);
  } else if (!measurement) {
    reason = m.collectorNotConnected;
  } else if (stale) {
    reason = m.lastReading(measuredAtText);
  } else if (forecastText) {
    reason = forecastText;
  } else if (memoryWarn && memoryPercent !== null) {
    reason = m.memoryWarning(formatLoadPercent(memoryPercent, locale));
  } else if (diskWarn && primaryPercent !== null) {
    reason = m.diskUsed(formatLoadPercent(primaryPercent, locale));
  }

  const reasonTone: "red" | "yellow" | null = outage
    ? "red"
    : warnings.length > 0 ||
        (forecastDays !== null && forecastDays <= 7) ||
        (leftPercent !== null && leftPercent <= 15)
      ? "yellow"
      : null;
  const hot =
    status === "live" &&
    (warnings.length > 0 ||
      (forecastDays !== null && forecastDays <= 7) ||
      (leftPercent !== null && leftPercent <= 15));
  const tone: LoadServerRow["tone"] = outage
    ? "red"
    : status === "nodata" || status === "stale"
      ? "none"
      : reasonTone === "yellow"
        ? "yellow"
        : "green";

  return {
    resource,
    id: resource.id,
    name: resource.name || resource.id,
    status,
    measurement,
    latestTime,
    measuredAt: measurement?.measuredAt ?? null,
    measuredAtText,
    stale,
    outage,
    incidentElapsed,
    disks: resolved.disks,
    primary,
    cpuPercent,
    memoryUsedGb,
    memoryTotalGb,
    memoryPercent,
    freeGb,
    leftPercent,
    forecastDays,
    forecastText,
    warnings,
    reason,
    reasonTone,
    hot,
    tone,
    canConnect: status === "nodata" && resource.ownership === "own",
  };
}

function severity(row: LoadServerRow): number {
  return Math.max(
    row.primary?.known && row.primary.percent !== null ? row.primary.percent : 0,
    row.memoryPercent ?? 0,
  );
}

function statusRank(row: LoadServerRow): number {
  if (row.status === "outage") return 0;
  if (row.status === "live") return 1;
  if (row.status === "stale") return 2;
  return 3;
}

/**
 * Строки серверов: сверху хуже по месту/памяти (сначала горячие), затем
 * спокойные; без замеров — внизу отдельным списком.
 */
export function buildLoadRows(
  state: PultStateResponse,
  history: LoadHistory | null,
  nowOverride?: Date,
  locale: Locale = "ru",
): LoadServerRow[] {
  const now = nowOverride ?? parseNowIso(state.now);
  const nowMs = now.getTime();
  const nowIso = now.toISOString();
  const resources = visibleResources(state).filter((resource) => resource.kind === "server");
  return resources
    .map((resource) => rowFor(state, resource, history, now, nowMs, nowIso, locale))
    .sort((a, b) => {
      const rank = statusRank(a) - statusRank(b);
      if (rank !== 0) return rank;
      if (a.status === "outage" || a.status === "nodata") {
        return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
      }
      const hot = (a.hot ? 0 : 1) - (b.hot ? 0 : 1);
      if (hot !== 0) return hot;
      const sev = severity(b) - severity(a);
      if (sev !== 0) return sev;
      const left = (a.leftPercent ?? 101) - (b.leftPercent ?? 101);
      if (left !== 0) return left;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
}

export type LoadSeries = {
  start: number;
  end: number;
  bucketMs: number;
  points: Array<{ at: string; time: number; value: number | null }>;
};

function pointValue(
  point: LoadPoint,
  metric: LoadMetric,
  mount: string | undefined,
): number | null {
  if (metric === "cpu") return clampPercent(point.cpuAvg);
  if (metric === "mem") return clampPercent(point.memoryPercent);
  if (!mount) return null;
  const disk = point.disks.find((item) => item.mount === mount);
  return disk ? clampPercent(disk.percent) : null;
}

/** Серия точек графика сервера за период; дыры остаются `null`. */
export function buildLoadSeries(
  history: LoadHistory | null,
  serverId: string,
  range: LoadRange,
  metric: LoadMetric,
  mount: string | undefined,
  nowMs: number,
): LoadSeries {
  const config = LOAD_RANGES[range];
  const start = nowMs - config.durationMs;
  const end = nowMs;
  const raw = history?.servers[serverId] ?? [];
  const points = raw
    .map((point) => {
      const time = Date.parse(point.at);
      return {
        at: point.at,
        time,
        value: Number.isFinite(time) ? pointValue(point, metric, mount) : null,
      };
    })
    .filter(
      (point) =>
        Number.isFinite(point.time) && point.time >= start && point.time <= end,
    )
    .sort((a, b) => a.time - b.time);
  return { start, end, bucketMs: config.bucketMs, points };
}

/** Значение серии в доле ширины 0…1 (для указателя на графике). */
export function seriesValueAt(series: LoadSeries, fraction: number): number | null {
  if (series.points.length === 0) return null;
  const f = Math.max(0, Math.min(1, fraction));
  const target = series.start + (series.end - series.start) * f;
  let nearest = series.points[0]!;
  for (const point of series.points) {
    if (Math.abs(point.time - target) < Math.abs(nearest.time - target)) nearest = point;
  }
  const tolerance = Math.max(series.bucketMs * 0.75, 60_000);
  if (Math.abs(nearest.time - target) > tolerance) return null;
  return nearest.value;
}

/** Указатель раньше первого замера периода (с запасом в ширину корзины). */
export function isBeforeFirstPoint(series: LoadSeries, fraction: number): boolean {
  const first = series.points[0];
  if (!first) return false;
  const target = series.start + (series.end - series.start) * Math.max(0, Math.min(1, fraction));
  return target < first.time;
}

/** Подпись времени под указателем. */
export function loadAtLabel(
  range: LoadRange,
  nowMs: number,
  fraction: number,
  nowIso?: string,
  locale: Locale = "ru",
): string {
  const config = LOAD_RANGES[range];
  const time = nowMs - config.durationMs * (1 - Math.max(0, Math.min(1, fraction)));
  const iso = new Date(time).toISOString();
  const now = nowIso ?? new Date(nowMs).toISOString();
  if (range === "day") return moscowTimeLabel(iso) ?? "";
  const target = moscowDateParts(iso);
  if (!target) return "";
  const tag = locale === "en" ? "en-US" : "ru-RU";
  const date = new Intl.DateTimeFormat(tag, {
    day: "numeric",
    month: "long",
    timeZone: "UTC",
  })
    .format(new Date(Date.UTC(target.year, target.month - 1, target.day)))
    .replace(/ /g, LOAD_NBSP);
  const sameYear = target.year === moscowDateParts(now)?.year;
  const full =
    sameYear
      ? date
      : locale === "en"
        ? `${date}, ${target.year}`
        : `${date} ${target.year}`;
  return `${full}, ${moscowTimeLabel(iso) ?? ""}`;
}

/** Подпись дня недели по московской календарной дате (номер суток эпохи). */
function weekdayLabel(dayNumber: number, locale: Locale): string {
  const tag = locale === "en" ? "en-US" : "ru-RU";
  return new Intl.DateTimeFormat(tag, {
    weekday: "short",
    timeZone: "UTC",
  }).format(new Date(dayNumber * DAY_MS));
}

/** Оценка ширины подписи тика (12 px, system-ui), чтобы скрыть не влезающие у края. */
export function tickLabelWidth(label: string): number {
  let width = 0;
  for (const ch of label) {
    if (ch === " " || ch === ":" || ch === "." || ch === ",") width += 3.4;
    else if (ch >= "0" && ch <= "9") width += 6.7;
    else width += 6.5;
  }
  return width;
}

/** Масштаб шкалы времени для подписей под графиком. */
export function loadTicks(
  range: LoadRange,
  nowMs: number,
  locale: Locale = "ru",
): Array<{ fraction: number; label: string }> {
  const ticks: Array<{ fraction: number; label: string }> = [];
  const today = toDayNumber(new Date(nowMs));
  const duration = LOAD_RANGES[range].durationMs;
  const start = nowMs - duration;
  const midnight = (dayNumber: number) => dayNumber * DAY_MS - MSK_OFFSET_MS;
  if (range === "day") {
    // Ровные 0:00/6:00/12:00/18:00 по Москве, а не «сейчас минус N часов».
    for (let dayNumber = today - 1; dayNumber <= today; dayNumber += 1) {
      const base = midnight(dayNumber);
      for (const hour of [0, 6, 12, 18]) {
        const time = base + hour * 3_600_000;
        if (time <= start || time >= nowMs) continue;
        ticks.push({ fraction: (time - start) / duration, label: `${hour}:00` });
      }
    }
    return ticks;
  }
  if (range === "week") {
    for (let dayNumber = today - 6; dayNumber <= today; dayNumber += 1) {
      const time = midnight(dayNumber);
      if (time <= start || time >= nowMs) continue;
      ticks.push({
        fraction: (time - start) / duration,
        label: weekdayLabel(dayNumber, locale),
      });
    }
    return ticks;
  }
  for (let dayNumber = today - 28; dayNumber <= today - 7; dayNumber += 7) {
    const time = midnight(dayNumber);
    if (time <= start || time >= nowMs) continue;
    const date = new Date(dayNumber * DAY_MS);
    const tag = locale === "en" ? "en-US" : "ru-RU";
    const label = new Intl.DateTimeFormat(tag, {
      day: "numeric",
      month: "long",
      timeZone: "UTC",
    }).format(date);
    ticks.push({
      fraction: (time - start) / duration,
      label,
    });
  }
  return ticks;
}
