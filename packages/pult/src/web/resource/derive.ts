// TAS-1355: чистые производные для панели ресурса. Ничего не сливаем частично:
// функции только читают PultStateResponse и возвращают то, что можно показать.
import {
  MONTHS_GENITIVE,
  dateLabel,
  dueLabel,
  formatPercent,
  isReadingFresh,
  moscowDateParts,
  moscowTimeLabel,
  resourceDueDate,
  silenceReachedAt,
  type Check,
  type Currency,
  type Incident,
  type Measurement,
  type PultState,
  type ModelLimit,
  type Project,
  type Resource,
  type Settings,
} from "../../contract/index";
import { daysLabel, pluralRu, toDayNumber } from "../../contract/dates";
import type { PultStateResponse } from "../state";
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

export function formatMoney(value: number, currency: Currency | string): string {
  const rounded = Math.round((value + Number.EPSILON) * 100) / 100;
  const safe = Object.is(rounded, -0) ? 0 : rounded;
  const negative = safe < 0;
  const abs = Math.abs(safe);
  const raw = Number.isInteger(abs) ? String(abs) : abs.toFixed(2);
  const [whole = "0", fractional] = raw.split(".");
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, NBSP);
  const number = fractional ? `${grouped},${fractional}` : grouped;
  const signed = negative ? `-${number}` : number;
  const symbol = currency === "USD" ? "$" : currency === "EUR" ? "€" : currency === "RUB" ? "₽" : currency;
  if (symbol === "$") return `${negative ? "-" : ""}$${number}`;
  return `${signed}${NBSP}${symbol}`;
}

export function formatDecimal(value: number): string {
  return String(Math.round(value * 10) / 10).replace(".", ",");
}

function percentText(value: number): string {
  return `${formatPercent(value)}${NBSP}%`;
}

/** Дата без дня недели: «16 ноября» в текущем году, «13 мая 2027» в другом. */
export function shortDateLabel(iso: string, nowIso: string): string {
  const target = moscowDateParts(iso);
  if (!target) return "";
  const now = moscowDateParts(nowIso);
  const month = MONTHS_GENITIVE[target.month - 1] ?? "";
  if (now && target.year !== now.year) return `${target.day}${NBSP}${month}${NBSP}${target.year}`;
  return `${target.day}${NBSP}${month}`;
}

/** «16 ноября, 21:28» в текущем году, «13 мая 2027, 09:05» в другом. */
export function shortDateTimeLabel(iso: string, nowIso: string): string {
  const date = shortDateLabel(iso, nowIso);
  const time = moscowTimeLabel(iso);
  if (!date) return time ?? "";
  return time ? `${date},${NBSP}${time}` : date;
}

export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "меньше минуты";
  const totalMinutes = Math.floor(ms / 60_000);
  if (totalMinutes < 1) return "меньше минуты";
  const days = Math.floor(totalMinutes / (60 * 24));
  const hours = Math.floor((totalMinutes % (60 * 24)) / 60);
  const minutes = totalMinutes % 60;
  const parts: string[] = [];
  if (days > 0) parts.push(`${days}${NBSP}${pluralRu(days, "день", "дня", "дней")}`);
  if (hours > 0) parts.push(`${hours}${NBSP}ч`);
  if (minutes > 0 && days === 0) parts.push(`${minutes}${NBSP}мин`);
  return parts.join(" ") || "меньше минуты";
}

/** Короткая длительность для строк видов: «1 ч 32 мин», «2 д 3 ч», «45 мин». */
export function formatShortDuration(ms: number): string {
  if (!Number.isFinite(ms)) return `0${NBSP}мин`;
  const totalMinutes = Math.max(0, Math.floor(ms / 60_000));
  if (totalMinutes < 60) return `${totalMinutes}${NBSP}мин`;
  const hours = Math.floor(totalMinutes / 60);
  const restMinutes = totalMinutes % 60;
  if (hours < 24) {
    return restMinutes > 0
      ? `${hours}${NBSP}ч${NBSP}${restMinutes}${NBSP}мин`
      : `${hours}${NBSP}ч`;
  }
  const days = Math.floor(hours / 24);
  const restHours = hours % 24;
  return restHours > 0
    ? `${days}${NBSP}д${NBSP}${restHours}${NBSP}ч`
    : `${days}${NBSP}д`;
}

/** Как давно началось событие; null — если дата не читается. */
export function formatElapsed(startedAt: string, now: Date): string | null {
  const start = Date.parse(startedAt);
  if (!Number.isFinite(start)) return null;
  return formatShortDuration(now.getTime() - start);
}

export type ResourceSubtitleInput = {
  hoster?: string | null | undefined;
  location?: string | null | undefined;
  ownership?: string | undefined;
};

export function resourceSubtitle(resource: ResourceSubtitleInput): string {
  const parts: string[] = [];
  const hoster = resource.hoster?.trim();
  const location = resource.location?.trim();
  if (hoster) parts.push(hoster);
  if (location) parts.push(location);
  const base = parts.join(", ");
  if (resource.ownership === "other") return base ? `${base}, чужой` : "чужой";
  return base;
}

export function payVerb(resource: Resource): string {
  if (resource.kind === "balance") return "Пополнить";
  if (resource.kind === "domain") return "Продлить";
  return "Оплатить";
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

export function priceText(resource: Resource): string {
  if (hasPrice(resource)) {
    const money = formatMoney(resource.price as number, resource.currency as Currency);
    if (resource.period === "year") return `${money}${NBSP}в${NBSP}год`;
    if (resource.period === "month") return `${money}${NBSP}в${NBSP}месяц`;
    return money;
  }
  if (resource.kind === "balance" && resource.balance) {
    return `Остаток${NBSP}${formatMoney(resource.balance.amount, resource.currency ?? "RUB")}`;
  }
  if (resource.kind === "domain") return "";
  return "Цена не указана";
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
): MeterView[] {
  if (!measurement) return [];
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
      label: "Диск",
      percent: 0,
      valueText: "нет данных",
      note: `замер без данных о дисках`,
      dim: true,
    });
  } else if (!primary.known || primary.percent === null) {
    metrics.push({
      label: primary.mount === "/" ? "Диск" : `Диск ${primary.mount}`,
      percent: 0,
      valueText: "нет данных",
      note: `сборщик не прочитал диск в последнем замере`,
      dim: true,
    });
  } else {
    const disk = Math.max(0, Math.min(100, primary.percent));
    const diskFreeGb = primary.freeGb;
    const freeNote =
      typeof diskFreeGb === "number" && Number.isFinite(diskFreeGb) && diskFreeGb >= 0
        ? `Свободно ${Math.round(diskFreeGb)}${NBSP}ГБ`
        : `Свободно ${formatPercent(100 - disk)}${NBSP}%`;
    metrics.push({
      label: primary.mount === "/" ? "Диск" : `Диск ${primary.mount}`,
      percent: disk,
      valueText: percentText(disk),
      note: primary.current ? freeNote : `${freeNote}, последнее известное`,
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
      label: "Память",
      percent: Math.max(0, Math.min(100, (used / total) * 100)),
      valueText: `${formatDecimal(used)}${NBSP}из${NBSP}${formatDecimal(total)}${NBSP}ГБ`,
    });
  }
  if (
    typeof measurement.cpuPercent === "number" &&
    Number.isFinite(measurement.cpuPercent)
  ) {
    const cpu = Math.max(0, Math.min(100, measurement.cpuPercent));
    metrics.push({
      label: "Процессор",
      percent: cpu,
      valueText: percentText(cpu),
    });
  }
  return metrics;
}

function limitMetrics(limits: readonly ModelLimit[], now: Date): MeterView[] {
  const nowMs = now.getTime();
  return limits.map((limit) => {
    const resets = parseTime(limit.resetsAt);
    const resetPassed = resets !== null && resets <= nowMs;
    if (!isReadingFresh(limit.measuredAt, now) || resetPassed) {
      return {
        label: limit.window,
        percent: 0,
        valueText: "нет свежих данных",
        dim: true,
      };
    }
    const percent = Math.max(0, Math.min(100, limit.fraction * 100));
    const note =
      resets !== null && resets > nowMs ? `сброс через ${formatDuration(resets - nowMs)}` : undefined;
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
): FactView[] {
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
      sizeParts.push(`${cpuCount}${NBSP}${pluralRu(cpuCount, "ядро", "ядра", "ядер")}`);
    }
    if (hasMemory) {
      if (hasCpu && hasDiskTotal) {
        sizeParts.push(`${Math.round(memoryTotalGb)}${NBSP}ГБ`);
      } else {
        sizeParts.push(`${formatDecimal(memoryTotalGb)}${NBSP}ГБ${NBSP}памяти`);
      }
    }
    if (hasDiskTotal) {
      sizeParts.push(`диск ${Math.round(diskTotalGb)}${NBSP}ГБ`);
    }
    if (sizeParts.length > 0) {
      facts.push(["Размер", sizeParts.join(", ")]);
    }
    if (
      typeof measurement.containers === "number" &&
      Number.isInteger(measurement.containers) &&
      measurement.containers >= 0
    ) {
      const n = measurement.containers;
      facts.push(["Внутри", `${n}${NBSP}${pluralRu(n, "контейнер", "контейнера", "контейнеров")}`]);
    }
    if (!outage && measurement.startedAt) {
      const started = shortDateTimeLabel(measurement.startedAt, nowIso);
      if (started) facts.push(["Работает с", started]);
    }
    if (!outage && measurement.rebootPending) {
      facts.push(["Ядро", "обновлено, ждёт перезагрузки"]);
    }
    if (
      !outage &&
      Array.isArray(measurement.failedServices) &&
      measurement.failedServices.length > 0
    ) {
      facts.push(["Упавшие службы", measurement.failedServices.join(", ")]);
    }
  }
  const certs: string[] = [];
  for (const check of checks) {
    if (check.kind !== "site" && check.kind !== "domain") continue;
    if (!check.certificateExpiresAt) continue;
    const expires = shortDateLabel(check.certificateExpiresAt, nowIso);
    if (!expires) continue;
    certs.push(`${check.target} до ${expires}`);
  }
  if (certs.length === 1) {
    const only = certs[0]!;
    const separator = only.indexOf(" до ");
    facts.push(["Сертификаты", separator >= 0 ? `до ${only.slice(separator + 4)}` : only]);
  } else if (certs.length > 1) {
    facts.push(["Сертификаты", certs.join(", ")]);
  }
  if (resource.payment === "auto") facts.push(["Оплата", "списывается сама"]);
  if (resource.quotaAccount) facts.push(["Аккаунт", resource.quotaAccount]);
  return facts;
}

function incidentTitleFor(incident: Incident): string {
  if (incident.kind === "site") return "Сайт не отвечает";
  if (incident.kind === "backup") return "Копия не проходит";
  if (incident.kind === "connection") return "Нет соединения";
  return "Не отвечает";
}

export function deriveResourceView(
  state: PultStateResponse,
  resourceId: string,
): ResourceView {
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
      holdsTitle: "Без него встанут",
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
      parts.push(sameDay ? `с ${startedAtLabel}` : `с ${shortDateTimeLabel(active.startedAt, state.now)}`);
    }
    if (started !== null) {
      const duration = formatDuration(nowMs - started);
      if (duration && duration !== "меньше минуты") parts.push(`уже ${duration}`);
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
          ? `Молчит ${elapsedDays}${NBSP}${pluralRu(elapsedDays, "день", "дня", "дней")}`
          : "Не отвечает";
      const date = shortDateLabel(measurement.measuredAt, state.now);
      silent = {
        title,
        text: date ? `с ${date}` : "",
        tone: resource.required ? "red" : "yellow",
      };
    }
  }

  const limits = latestLimitsFor(resource.id, state.modelLimits, nowMs);
  const resolvedDisks = resolveServerDisks(state.measurements, resource.id, nowMs);
  const metrics = activeServer ? [] : measurementMetrics(measurement, resolvedDisks);
  const facts = factsForResource(resource, measurement, checks, state.now, activeServer);
  const holds = holdsForResource(resource, state.projects);
  let holdsTitle = "Без него встанут";
  if (active) holdsTitle = "Легли вместе с ним";
  else if (silent) holdsTitle = "Чем занят";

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
    subtitle: resourceSubtitle(resource),
    due,
    dueLabel: due ? capitalise(dueLabel(due, now)) : "",
    dateLabel: due ? dateLabel(due, now) : "",
    dueTone,
    duePercent,
    dueLate,
    priceText: priceText(resource),
    measurement,
    measurementTime:
      measurement && !activeServer ? moscowTimeLabel(measurement.measuredAt) : null,
    metrics,
    limits: limitMetrics(limits, now),
    facts,
    holds,
    holdsTitle,
    activeIncident: active,
    activeIncidentTitle: active ? incidentTitleFor(active) : null,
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

/** Сервер-заглушка: ресурс создан, но замеров и проверок от него ещё не было. */
export function isPlaceholderServer(state: PultStateResponse, resource: Resource): boolean {
  return (
    resource.kind === "server" &&
    resource.name === "Сервер" &&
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
