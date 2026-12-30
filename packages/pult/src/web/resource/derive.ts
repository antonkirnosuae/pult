// TAS-1355: чистые производные для панели ресурса. Ничего не сливаем частично:
// функции только читают PultStateResponse и возвращают то, что можно показать.
import {
  dateLabel,
  dueLabel,
  formatGigabytes,
  formatMoney,
  formatPercent,
  isReadingFresh,
  moscowDateParts,
  moscowTimeLabel,
  resourceDueDate,
  silenceReachedAt,
  type Check,
  type Currency,
  type Incident,
  type Locale,
  type Measurement,
  type PultState,
  type ModelLimit,
  type Project,
  type Resource,
  type Settings,
} from "../../contract/index";
import { toDayNumber } from "../../contract/dates";
import { dictionaries } from "../../i18n/index";
import type { PaymentLogEntry, PultStateResponse } from "../state";
import { resolveServerDisks, type ResolvedDisks } from "./disks";

export const NBSP = "\u00a0";
const DAY_MS = 86_400_000;

export type MeterView = {
  label: string;
  percent: number;
  valueText: string;
  note?: string;
  warn?: boolean;
  /** Значение не из последнего замера (прежнее известное/нет данных). */
  dim?: boolean;
};

export type FactView = [label: string, value: string];

export type ResourceView = {
  resource: Resource | null;
  subtitle: string;
  due: string | null;
  dueLabel: string;
  dateLabel: string;
  dueTone: "red" | "yellow" | "strip";
  duePercent: number;
  dueLate: boolean;
  priceText: string;
  measurement: Measurement | null;
  measurementTime: string | null;
  metrics: MeterView[];
  limits: MeterView[];
  facts: FactView[];
  holds: string[];
  holdsTitle: string;
  activeIncident: Incident | null;
  activeIncidentTitle: string | null;
  activeIncidentText: string | null;
  silent: { title: string; text: string; tone: "red" | "yellow" } | null;
  checks: Check[];
  incidents: Incident[];
  recentIncidents: Incident[];
  projects: Project[];
};

export { formatMoney };

export function formatDecimal(value: number, locale: Locale = "ru"): string {
  return String(Math.round(value * 10) / 10).replace(".", locale === "en" ? "." : ",");
}

function percentText(value: number): string {
  return `${formatPercent(value)}${NBSP}%`;
}

/** Дата без дня недели: «16 ноября» в текущем году, «13 мая 2027» в другом. */
export function shortDateLabel(iso: string, nowIso: string, locale: Locale = "ru"): string {
  const target = moscowDateParts(iso);
  if (!target) return "";
  const now = moscowDateParts(nowIso);
  const messages = dictionaries[locale].resources;
  const monthIndex = target.month - 1;
  if (now && target.year !== now.year) {
    return messages.dates.shortOther(target.day, monthIndex, target.year);
  }
  return messages.dates.shortCurrent(target.day, monthIndex);
}

/** «16 ноября, 21:28» в текущем году, «13 мая 2027, 09:05» в другом. */
export function shortDateTimeLabel(iso: string, nowIso: string, locale: Locale = "ru"): string {
  const date = shortDateLabel(iso, nowIso, locale);
  const time = moscowTimeLabel(iso);
  if (!date) return time ?? "";
  return time ? `${date},${NBSP}${time}` : date;
}

export function formatDuration(ms: number, locale: Locale = "ru"): string {
  const messages = dictionaries[locale].resources.duration;
  if (!Number.isFinite(ms) || ms <= 0) return messages.lessThanMinute;
  const totalMinutes = Math.floor(ms / 60_000);
  if (totalMinutes < 1) return messages.lessThanMinute;
  const days = Math.floor(totalMinutes / (60 * 24));
  const hours = Math.floor((totalMinutes % (60 * 24)) / 60);
  const minutes = totalMinutes % 60;
  const parts: string[] = [];
  if (days > 0) parts.push(messages.days(days));
  if (hours > 0) parts.push(messages.hours(hours));
  if (minutes > 0 && days === 0) parts.push(messages.minutes(minutes));
  return parts.join(" ") || messages.lessThanMinute;
}

/** Короткая длительность для строк видов: «1 ч 32 мин», «2 д 3 ч», «45 мин». */
export function formatShortDuration(ms: number, locale: Locale = "ru"): string {
  const messages = dictionaries[locale].resources.duration;
  if (!Number.isFinite(ms)) return messages.minutesShort(0);
  const totalMinutes = Math.max(0, Math.floor(ms / 60_000));
  if (totalMinutes < 60) return messages.minutesShort(totalMinutes);
  const hours = Math.floor(totalMinutes / 60);
  const restMinutes = totalMinutes % 60;
  if (hours < 24) {
    return restMinutes > 0
      ? `${messages.hoursShort(hours)}${NBSP}${messages.minutesShort(restMinutes)}`
      : messages.hoursShort(hours);
  }
  const days = Math.floor(hours / 24);
  const restHours = hours % 24;
  return restHours > 0
    ? `${messages.daysShort(days)}${NBSP}${messages.hoursShort(restHours)}`
    : messages.daysShort(days);
}

/** Как давно началось событие; null — если дата не читается. */
export function formatElapsed(startedAt: string, now: Date, locale: Locale = "ru"): string | null {
  const start = Date.parse(startedAt);
  if (!Number.isFinite(start)) return null;
  return formatShortDuration(now.getTime() - start, locale);
}

export type ResourceSubtitleInput = {
  hoster?: string | null | undefined;
  location?: string | null | undefined;
  ownership?: string | undefined;
};

export function resourceSubtitle(resource: ResourceSubtitleInput, locale: Locale = "ru"): string {
  const messages = dictionaries[locale].resources;
  const parts: string[] = [];
  const hoster = resource.hoster?.trim();
  const location = resource.location?.trim();
  if (hoster) parts.push(hoster);
  if (location) parts.push(location);
  const base = parts.join(", ");
  if (resource.ownership === "other") {
    const foreign = messages.subtitle.foreign;
    return base ? `${base}, ${foreign}` : foreign;
  }
  return base;
}

export function payVerb(resource: Resource, locale: Locale = "ru"): string {
  const messages = dictionaries[locale].resources;
  if (resource.kind === "balance") return messages.payVerb.balance;
  if (resource.kind === "domain") return messages.payVerb.domain;
  return messages.payVerb.other;
}

export function hasPrice(resource: Resource): boolean {
  return (
    resource.price !== null &&
    resource.price !== undefined &&
    Number.isFinite(resource.price) &&
    resource.price >= 0 &&
    resource.currency !== null &&
    resource.currency !== undefined
  );
}

export function priceText(resource: Resource, locale: Locale = "ru"): string {
  const messages = dictionaries[locale].resources;
  if (hasPrice(resource)) {
    const money = formatMoney(resource.price as number, resource.currency as Currency, locale);
    if (resource.period === "year") return messages.price.withPeriod(money, "year");
    if (resource.period === "month") return messages.price.withPeriod(money, "month");
    return money;
  }
  if (resource.kind === "balance" && resource.balance) {
    if (resource.balance.unit === "GB") {
      return messages.price.balance(formatGigabytes(resource.balance.amount, locale));
    }
    return messages.price.balance(
      formatMoney(resource.balance.amount, resource.currency ?? "RUB", locale),
    );
  }
  if (resource.kind === "domain") return "";
  return messages.price.notSet;
}

export function thresholdDays(kind: Resource["kind"], settings: Settings): number {
  if (kind === "server") return settings.thresholds.serverDays;
  if (kind === "domain") return settings.thresholds.domainDays;
  return settings.thresholds.otherDays;
}

export function capitalise(value: string): string {
  if (!value) return value;
  return value[0]!.toUpperCase() + value.slice(1);
}

function parseTime(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

export function isActiveIncident(incident: Incident, nowMs: number): boolean {
  const started = parseTime(incident.startedAt);
  if (started === null || started > nowMs) return false;
  if (incident.endedAt === null || incident.endedAt === undefined) return true;
  const ended = parseTime(incident.endedAt);
  return ended === null || ended >= nowMs;
}

export function checksForResource(resource: Resource, checks: readonly Check[]): Check[] {
  return checks.filter((check) => {
    if (check.resourceId === resource.id) return true;
    if (
      check.kind === "site" &&
      resource.siteUrl &&
      resource.siteUrl !== "" &&
      check.target === resource.siteUrl
    ) {
      return true;
    }
    return false;
  });
}

export function incidentsForResource(resource: Resource, incidents: readonly Incident[]): Incident[] {
  // Копия базы — отдельная проверка, а не падение ресурса.
  return incidents.filter(
    (incident) => incident.resourceId === resource.id && incident.kind !== "backup",
  );
}

/** Активное происшествие ресурса; kinds ограничивает типы (по умолчанию — не backup). */
export function activeIncidentFor(
  state: Pick<PultState, "incidents">,
  resourceId: string | null | undefined,
  kinds: readonly Incident["kind"][] = ["server", "site", "connection"],
  now: Date = new Date(),
): Incident | null {
  if (!resourceId) return null;
  const nowMs = now.getTime();
  const matching = (state.incidents ?? [])
    .filter(
      (incident) =>
        incident.resourceId === resourceId &&
        kinds.includes(incident.kind) &&
        isActiveIncident(incident, nowMs),
    )
    .sort((a, b) => (parseTime(b.startedAt) ?? 0) - (parseTime(a.startedAt) ?? 0));
  return matching[0] ?? null;
}

/** Последний замер ресурса не из будущего; null — замеров нет. */
export function latestMeasurementFor(
  resourceId: string | null | undefined,
  measurements: readonly Measurement[],
  nowMs: number,
): Measurement | null {
  if (!resourceId) return null;
  let latest: Measurement | null = null;
  let latestTime = -Infinity;
  for (const measurement of measurements) {
    if (measurement.resourceId !== resourceId) continue;
    const time = parseTime(measurement.measuredAt);
    if (time === null || time > nowMs) continue;
    if (!latest || time >= latestTime) {
      latest = measurement;
      latestTime = time;
    }
  }
  return latest;
}

function latestLimitsFor(
  resourceId: string,
  limits: readonly ModelLimit[],
  nowMs: number,
): ModelLimit[] {
  const latestByWindow = new Map<string, { limit: ModelLimit; time: number }>();
  for (const limit of limits) {
    if (limit.resourceId !== resourceId) continue;
    const time = parseTime(limit.measuredAt);
    if (time === null || time > nowMs) continue;
    const previous = latestByWindow.get(limit.window);
    if (!previous || time >= previous.time) latestByWindow.set(limit.window, { limit, time });
  }
  return Array.from(latestByWindow.values())
    .map((entry) => entry.limit)
    .sort((a, b) => a.window.localeCompare(b.window));
}

function measurementMetrics(
  measurement: Measurement | null,
  resolved: ResolvedDisks,
  locale: Locale,
): MeterView[] {
  if (!measurement) return [];
  const messages = dictionaries[locale].resources.metrics;
  const metrics: MeterView[] = [];
  const disks = resolved.disks;
  const primary =
    disks.find((disk) => disk.mount === "/") ??
    disks
      .filter((disk) => disk.known && disk.percent !== null)
      .sort((a, b) => (b.percent ?? 0) - (a.percent ?? 0))[0] ??
    disks[0];
  if (!primary) {
    // Замер есть, но о дисках в нём ничего не известно: не 0 %, а «нет данных».
    metrics.push({
      label: messages.disk,
      percent: 0,
      valueText: messages.noData,
      note: messages.noDiskData,
      dim: true,
    });
  } else if (!primary.known || primary.percent === null) {
    metrics.push({
      label: primary.mount === "/" ? messages.disk : messages.diskMount(primary.mount),
      percent: 0,
      valueText: messages.noData,
      note: messages.collectorNoDisk,
      dim: true,
    });
  } else {
    const disk = Math.max(0, Math.min(100, primary.percent));
    const diskFreeGb = primary.freeGb;
    const freeNote =
      typeof diskFreeGb === "number" && Number.isFinite(diskFreeGb) && diskFreeGb >= 0
        ? messages.freeGb(diskFreeGb)
        : messages.freePercent(formatPercent(100 - disk));
    metrics.push({
      label: primary.mount === "/" ? messages.disk : messages.diskMount(primary.mount),
      percent: disk,
      valueText: percentText(disk),
      note: primary.current ? freeNote : `${freeNote}, ${messages.lastKnown}`,
      warn: disk >= 85,
      ...(primary.current ? {} : { dim: true }),
    });
  }
  if (
    typeof measurement.memoryUsedGb === "number" &&
    Number.isFinite(measurement.memoryUsedGb) &&
    typeof measurement.memoryTotalGb === "number" &&
    Number.isFinite(measurement.memoryTotalGb) &&
    measurement.memoryTotalGb > 0
  ) {
    const used = Math.max(0, measurement.memoryUsedGb);
    const total = measurement.memoryTotalGb;
    metrics.push({
      label: messages.memory,
      percent: Math.max(0, Math.min(100, (used / total) * 100)),
      valueText: messages.memoryValue(formatDecimal(used, locale), formatDecimal(total, locale)),
    });
  }
  if (
    typeof measurement.cpuPercent === "number" &&
    Number.isFinite(measurement.cpuPercent)
  ) {
    const cpu = Math.max(0, Math.min(100, measurement.cpuPercent));
    metrics.push({
      label: messages.cpu,
      percent: cpu,
      valueText: percentText(cpu),
    });
  }
  return metrics;
}

function limitMetrics(limits: readonly ModelLimit[], now: Date, locale: Locale): MeterView[] {
  const messages = dictionaries[locale].resources.metrics;
  const nowMs = now.getTime();
  return limits.map((limit) => {
    const resets = parseTime(limit.resetsAt);
    const resetPassed = resets !== null && resets <= nowMs;
    if (!isReadingFresh(limit.measuredAt, now) || resetPassed) {
      return {
        label: limit.window,
        percent: 0,
        valueText: messages.noFreshData,
        dim: true,
      };
    }
    const percent = Math.max(0, Math.min(100, limit.fraction * 100));
    const note =
      resets !== null && resets > nowMs
        ? messages.resetsIn(formatDuration(resets - nowMs, locale))
        : undefined;
    return {
      label: limit.window,
      percent,
      valueText: percentText(percent),
      ...(note ? { note } : {}),
      warn: percent >= 90,
    };
  });
}

/** Пункты `breaksWithout`: разделители — перевод строки, запятая и точка с запятой. */
export function parseBreaksWithout(value: string | null | undefined): string[] {
  const raw = value?.trim();
  if (!raw) return [];
  return raw
    .split(/[\r\n,;]+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

/** Имена проектов ресурса с дедупом (для «Без него встанут» и подтверждения удаления). */
export function projectsForResource(
  resource: Pick<Resource, "projectIds">,
  projects: readonly Project[],
): string[] {
  const byId = new Map(projects.map((project) => [project.id, project.name]));
  const names: string[] = [];
  for (const id of resource.projectIds ?? []) {
    const name = byId.get(id) ?? id;
    if (name && !names.includes(name)) names.push(name);
  }
  return names;
}

function holdsForResource(
  resource: Resource,
  projects: readonly Project[],
): string[] {
  const holds = projectsForResource(resource, projects);
  for (const value of parseBreaksWithout(resource.breaksWithout)) {
    if (!holds.includes(value)) holds.push(value);
  }
  return holds;
}

function factsForResource(
  resource: Resource,
  measurement: Measurement | null,
  checks: readonly Check[],
  nowIso: string,
  outage: boolean,
  locale: Locale,
): FactView[] {
  const messages = dictionaries[locale].resources.facts;
  const facts: FactView[] = [];
  if (measurement) {
    const cpuCount = measurement.cpuCount;
    const hasCpu =
      typeof cpuCount === "number" && Number.isInteger(cpuCount) && cpuCount > 0;
    const diskTotalGb = measurement.diskTotalGb;
    const hasDiskTotal =
      typeof diskTotalGb === "number" && Number.isFinite(diskTotalGb) && diskTotalGb > 0;
    const memoryTotalGb = measurement.memoryTotalGb;
    const hasMemory =
      typeof memoryTotalGb === "number" &&
      Number.isFinite(memoryTotalGb) &&
      memoryTotalGb > 0;
    const sizeParts: string[] = [];
    if (hasCpu) {
      sizeParts.push(messages.cores(cpuCount));
    }
    if (hasMemory) {
      if (hasCpu && hasDiskTotal) {
        sizeParts.push(messages.gb(Math.round(memoryTotalGb)));
      } else {
        sizeParts.push(messages.ram(formatDecimal(memoryTotalGb, locale)));
      }
    }
    if (hasDiskTotal) {
      sizeParts.push(messages.disk(diskTotalGb));
    }
    if (sizeParts.length > 0) {
      facts.push([messages.size, sizeParts.join(", ")]);
    }
    if (
      typeof measurement.containers === "number" &&
      Number.isInteger(measurement.containers) &&
      measurement.containers >= 0
    ) {
      const n = measurement.containers;
      facts.push([messages.inside, messages.containers(n)]);
    }
    if (!outage && measurement.startedAt) {
      const started = shortDateTimeLabel(measurement.startedAt, nowIso, locale);
      if (started) facts.push([messages.runningSince, started]);
    }
    if (!outage && measurement.rebootPending) {
      facts.push([messages.kernel, messages.rebootPending]);
    }
    if (
      !outage &&
      Array.isArray(measurement.failedServices) &&
      measurement.failedServices.length > 0
    ) {
      facts.push([messages.failedServices, measurement.failedServices.join(", ")]);
    }
  }
  const certs: Array<{ target: string; expires: string }> = [];
  for (const check of checks) {
    if (check.kind !== "site" && check.kind !== "domain") continue;
    if (!check.certificateExpiresAt) continue;
    const expires = shortDateLabel(check.certificateExpiresAt, nowIso, locale);
    if (!expires) continue;
    certs.push({ target: check.target, expires });
  }
  if (certs.length === 1) {
    const only = certs[0]!;
    facts.push([messages.certificates, messages.certificateUntilShort(only.expires)]);
  } else if (certs.length > 1) {
    facts.push([
      messages.certificates,
      certs.map((cert) => messages.certificateUntil(cert.target, cert.expires)).join(", "),
    ]);
  }
  if (resource.payment === "auto") facts.push([messages.payment, messages.autoCharged]);
  if (resource.quotaAccount) facts.push([messages.account, resource.quotaAccount]);
  return facts;
}

function incidentTitleFor(incident: Incident, locale: Locale): string {
  const messages = dictionaries[locale].resources.incidentTitles;
  if (incident.kind === "site") return messages.site;
  if (incident.kind === "backup") return messages.backup;
  if (incident.kind === "connection") return messages.connection;
  return messages.fallback;
}

const SERVER_NOT_RESPONDING = /^(.+?)\s+не отвечает$/i;
const SITE_NOT_RESPONDING = /^Сайт\s+(.+?)\s+не отвечает$/i;

/** Имя из сохранённого серверного заголовка — историю не переписываем текущим именем. */
function storedIncidentName(incident: Incident): string | null {
  const title = incident.title.trim();
  if (incident.kind === "site") {
    const match = SITE_NOT_RESPONDING.exec(title);
    return match?.[1]?.trim() || null;
  }
  if (incident.kind === "server") {
    const match = SERVER_NOT_RESPONDING.exec(title);
    const name = match?.[1]?.trim();
    return name && name.toLowerCase() !== "сервер" ? name : null;
  }
  return null;
}

/**
 * Заголовок происшествия для истории в карточке. Сервер хранит заголовки
 * по-русски (`<name> не отвечает`, `Сайт <name> не отвечает`), поэтому в
 * английской карточке переводим их, сохраняя имя из самого заголовка (а не
 * подставляя текущее имя ресурса: после переименования старая история не должна
 * переписываться); уже английские/пользовательские заголовки не трогаем.
 */
export function incidentHistoryTitle(incident: Incident, locale: Locale): string {
  const title = incident.title.trim();
  if (locale === "ru" || !/[а-яё]/i.test(title)) return title;
  const messages = dictionaries[locale].resources.incidentTitles;
  if (incident.kind === "site") {
    const name = storedIncidentName(incident);
    return name ? messages.siteNamed(name) : messages.site;
  }
  if (incident.kind === "server") {
    const name = storedIncidentName(incident);
    return name ? messages.serverNamed(name) : messages.fallback;
  }
  return incidentTitleFor(incident, locale);
}

function latestPaymentFor(
  resourceId: string,
  paymentLog: readonly PaymentLogEntry[] | undefined,
): PaymentLogEntry | null {
  let latest: PaymentLogEntry | null = null;
  let latestMs = -Infinity;
  for (const entry of paymentLog ?? []) {
    if (entry.resourceId !== resourceId) continue;
    const ms = Date.parse(entry.paidAt);
    if (!Number.isFinite(ms) || ms < latestMs) continue;
    latest = entry;
    latestMs = ms;
  }
  return latest;
}

export function deriveResourceView(
  state: PultStateResponse,
  resourceId: string,
  locale: Locale = "ru",
): ResourceView {
  const messages = dictionaries[locale].resources;
  const now = new Date(state.now);
  const nowMs = now.getTime();
  const resource = state.resources.find((item) => item.id === resourceId) ?? null;
  if (!resource) {
    return {
      resource: null,
      subtitle: "",
      due: null,
      dueLabel: "",
      dateLabel: "",
      dueTone: "strip",
      duePercent: 2,
      dueLate: false,
      priceText: "",
      measurement: null,
      measurementTime: null,
      metrics: [],
      limits: [],
      facts: [],
      holds: [],
      holdsTitle: messages.holds.default,
      activeIncident: null,
      activeIncidentTitle: null,
      activeIncidentText: null,
      silent: null,
      checks: [],
      incidents: [],
      recentIncidents: [],
      projects: state.projects,
    };
  }

  const due = resourceDueDate(resource, now);
  const today = toDayNumber(now);
  const dueDay = due ? toDayNumber(due) : null;
  const remaining = dueDay === null ? null : dueDay - today;
  const dueLate = remaining !== null && remaining < 0;
  const threshold = thresholdDays(resource.kind, state.settings);
  const dueTone: "red" | "yellow" | "strip" = dueLate
    ? "red"
    : remaining !== null && remaining <= threshold
      ? "yellow"
      : "strip";
  const periodDays = resource.period === "year" ? 365 : 31;
  const duePercent =
    remaining === null
      ? 2
      : Math.max(2, Math.min(100, (remaining / periodDays) * 100));

  const measurement = latestMeasurementFor(resource.id, state.measurements, nowMs);
  const checks = checksForResource(resource, state.checks);
  const incidents = incidentsForResource(resource, state.incidents);
  const active = activeIncidentFor(state, resource.id, ["server", "site", "connection"], now);
  const activeServer = active !== null && active.kind === "server";

  let activeIncidentText: string | null = null;
  if (active) {
    const started = parseTime(active.startedAt);
    const startedAtLabel = started !== null ? moscowTimeLabel(active.startedAt) : null;
    const parts: string[] = [];
    if (startedAtLabel) {
      const date = moscowDateParts(active.startedAt);
      const todayParts = moscowDateParts(state.now);
      const sameDay =
        date && todayParts && date.year === todayParts.year && date.month === todayParts.month && date.day === todayParts.day;
      parts.push(
        sameDay
          ? messages.incidentText.activeSince(startedAtLabel)
          : messages.incidentText.activeSince(shortDateTimeLabel(active.startedAt, state.now, locale)),
      );
    }
    if (started !== null) {
      const duration = formatDuration(nowMs - started, locale);
      if (duration && duration !== messages.duration.lessThanMinute) {
        parts.push(messages.incidentText.activeFor(duration));
      }
    }
    activeIncidentText = parts.join(", ") || null;
  }

  let silent: ResourceView["silent"] = null;
  if (!activeServer && resource.kind === "server" && measurement) {
    const measured = parseTime(measurement.measuredAt);
    if (measured !== null && silenceReachedAt(measured, nowMs, state.outages) !== null) {
      const elapsedDays = Math.floor((nowMs - measured) / DAY_MS);
      const title =
        elapsedDays >= 1
          ? messages.incidentText.silentDays(elapsedDays)
          : messages.incidentText.notResponding;
      const date = shortDateLabel(measurement.measuredAt, state.now, locale);
      silent = {
        title,
        text: date ? messages.incidentText.since(date) : "",
        tone: resource.required ? "red" : "yellow",
      };
    }
  }

  const limits = latestLimitsFor(resource.id, state.modelLimits, nowMs);
  const resolvedDisks = resolveServerDisks(state.measurements, resource.id, nowMs);
  const metrics = activeServer ? [] : measurementMetrics(measurement, resolvedDisks, locale);
  const facts = factsForResource(resource, measurement, checks, state.now, activeServer, locale);
  if (resource.kind === "subscription") {
    const lastPayment = latestPaymentFor(resource.id, state.paymentLog);
    if (lastPayment) {
      const date = shortDateLabel(lastPayment.paidAt, state.now, locale);
      const paymentAmount =
        typeof lastPayment.amount === "number" && Number.isFinite(lastPayment.amount)
          ? lastPayment.amount
          : typeof resource.price === "number" && Number.isFinite(resource.price)
            ? resource.price
            : null;
      const amount =
        paymentAmount !== null
          ? formatMoney(paymentAmount, resource.currency ?? "RUB", locale)
          : null;
      const value = amount
        ? messages.facts.lastPaymentValue(date, amount)
        : date;
      if (value) facts.push([messages.facts.lastPayment, value]);
    }
  }
  const holds = holdsForResource(resource, state.projects);
  let holdsTitle = messages.holds.default;
  if (active) holdsTitle = messages.holds.together;
  else if (silent) holdsTitle = messages.holds.busy;

  const recentStart = nowMs - 30 * DAY_MS;
  const recentIncidents = incidents
    .filter((incident) => {
      if (active && incident.id === active.id) return false;
      const started = parseTime(incident.startedAt);
      return started !== null && started >= recentStart && started <= nowMs;
    })
    .sort((a, b) => {
      const ta = parseTime(a.startedAt) ?? 0;
      const tb = parseTime(b.startedAt) ?? 0;
      return tb - ta;
    });

  return {
    resource,
    subtitle: resourceSubtitle(resource, locale),
    due,
    dueLabel: due ? capitalise(dueLabel(due, now, locale)) : "",
    dateLabel: due ? dateLabel(due, now, locale) : "",
    dueTone,
    duePercent,
    dueLate,
    priceText: priceText(resource, locale),
    measurement,
    measurementTime:
      measurement && !activeServer ? moscowTimeLabel(measurement.measuredAt) : null,
    metrics,
    limits: limitMetrics(limits, now, locale),
    facts,
    holds,
    holdsTitle,
    activeIncident: active,
    activeIncidentTitle: active ? incidentTitleFor(active, locale) : null,
    activeIncidentText,
    silent,
    checks,
    incidents,
    recentIncidents,
    projects: state.projects,
  };
}


/**
 * TAS-1357: раздел «Подключить сервер» в общей панели — своему серверу,
 * от которого ещё не было ни одного замера. Имя, цена и срок не влияют;
 * isPlaceholderServer остаётся отдельным условием экрана первого запуска.
 */
export function needsServerConnect(state: PultStateResponse, resource: Resource): boolean {
  return (
    resource.kind === "server" &&
    resource.ownership === "own" &&
    !state.measurements.some((measurement) => measurement.resourceId === resource.id)
  );
}

/** Имена сервера-заглушки, которые создаёт сам Пульт на разных языках. */
const PLACEHOLDER_SERVER_NAMES = new Set([
  dictionaries.ru.resources.connect.serverName,
  dictionaries.en.resources.connect.serverName,
]);

/** Сервер-заглушка: ресурс создан, но замеров и проверок от него ещё не было. */
export function isPlaceholderServer(state: PultStateResponse, resource: Resource): boolean {
  return (
    resource.kind === "server" &&
    PLACEHOLDER_SERVER_NAMES.has(resource.name) &&
    resource.price === null &&
    resource.currency === null &&
    resource.period === null &&
    resource.paidUntil === null &&
    resource.ownership === "own" &&
    !state.measurements.some((measurement) => measurement.resourceId === resource.id) &&
    !state.checks.some((check) => check.resourceId === resource.id) &&
    !state.incidents.some((incident) => incident.resourceId === resource.id) &&
    !state.modelLimits.some((limit) => limit.resourceId === resource.id)
  );
}
