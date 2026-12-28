import { daysLabel, dueLabel, dateLabel, toDayNumber } from "./dates.js";
import { en } from "../i18n/en/index.js";
import { ru } from "../i18n/ru/index.js";
import { isReadingFresh, resourceDueDate } from "./limits.js";
import { measurementDisks } from "./schema.js";
import type { DiskUsage } from "./schema.js";
import type {
  Check,
  Currency,
  Locale,
  Incident,
  Measurement,
  ModelLimit,
  Project,
  Resource,
  ResourceKind,
  ResourceOwnership,
  Settings,
} from "./schema.js";
import { silenceReachedAt, type Outage } from "./silence.js";

export type Status = "red" | "yellow" | "green" | "none";
export type RowKind =
  | "resource"
  | "disk"
  | "backup"
  | "site"
  | "domain"
  | "limit"
  | "certificate";
export type RowSection = "bad" | "pay" | "none" | "far";

/** Снимок данных Пульта, из которого считаются строки и статусы. */
export type PultState = {
  resources: readonly Resource[];
  projects?: readonly Project[];
  measurements?: readonly Measurement[];
  checks?: readonly Check[];
  modelLimits?: readonly ModelLimit[];
  incidents?: readonly Incident[];
  /** Когда не работал сам Пульт: это время не считается молчанием серверов. */
  outages?: readonly Outage[];
};

export type Row = {
  id: string;
  kind: RowKind;
  section: RowSection;
  status: Status;
  resourceId: string | null;
  name: string;
  resourceKind: ResourceKind | null;
  ownership: ResourceOwnership | null;
  due: string | null;
  dueLabel: string | null;
  dateLabel: string | null;
  label: string;
  projectIds: string[];
  price: number | null;
  currency: Currency | null;
};

const DAY_MS = 86_400_000;
const DISK_WARN_PERCENT = 85;
const LIMIT_WARN_FRACTION = 0.9;
const DOMAIN_FAILURES_BEFORE_WARN = 3;
const CERTIFICATE_WARN_DAYS = 14;
const CERTIFICATE_WARN_MS = CERTIFICATE_WARN_DAYS * DAY_MS;
const PAY_HORIZON_DAYS = 30;

const SECTION_ORDER: Record<RowSection, number> = { bad: 0, pay: 1, none: 2, far: 3 };
const STATUS_ORDER: Record<Status, number> = { red: 0, yellow: 1, green: 2, none: 3 };

type LatestMeasurement = { measurement: Measurement; time: number };

type StatusContext = {
  now: Date;
  nowTime: number;
  today: number;
  latestMeasurements: Map<string, LatestMeasurement>;
  // Последние известные диски: замер с disks:null не превращает их в 0 %.
  latestKnownDisks: Map<string, { disks: DiskUsage[]; time: number }>;
  latestLimits: Map<string, ModelLimit[]>;
  activeIncidents: Incident[];
  outages: readonly Outage[];
};

function parseInstant(value: string | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  const time = Date.parse(value);
  return Number.isNaN(time) ? null : time;
}

function isActiveIncident(incident: Incident, nowTime: number): boolean {
  const start = parseInstant(incident.startedAt);
  if (start === null || start > nowTime) return false;
  if (incident.endedAt === null || incident.endedAt === undefined) return true;
  const end = parseInstant(incident.endedAt);
  return end === null || end >= nowTime;
}

function buildContext(state: PultState, now: Date): StatusContext {
  const nowTime = now.getTime();

  const latestMeasurements = new Map<string, LatestMeasurement>();
  const latestKnownDisks = new Map<string, { disks: DiskUsage[]; time: number }>();
  for (const measurement of state.measurements ?? []) {
    const time = parseInstant(measurement.measuredAt);
    if (time === null || time > nowTime) continue;
    const prev = latestMeasurements.get(measurement.resourceId);
    if (!prev || time >= prev.time) latestMeasurements.set(measurement.resourceId, { measurement, time });
    // `disks: null` — данных о дисках нет вообще: оставляем прежние известные.
    if (measurement.disks === null) continue;
    const prevDisks = latestKnownDisks.get(measurement.resourceId);
    if (prevDisks && time < prevDisks.time) continue;
    const prevByMount = new Map((prevDisks?.disks ?? []).map((disk) => [disk.mount, disk]));
    const merged: DiskUsage[] = [];
    for (const disk of measurementDisks(measurement)) {
      if (disk.percent === null) {
        // Диск в списке, но не опросился: держим последнее известное значение.
        const previous = prevByMount.get(disk.mount);
        if (previous && previous.percent !== null) merged.push(previous);
      } else {
        merged.push(disk);
      }
    }
    // Диска нет в новом списке — он размонтирован, его строка уходит.
    if (merged.length > 0) {
      latestKnownDisks.set(measurement.resourceId, { disks: merged, time });
    } else {
      latestKnownDisks.delete(measurement.resourceId);
    }
  }

  const latestByWindow = new Map<string, { limit: ModelLimit; time: number }>();
  for (const limit of state.modelLimits ?? []) {
    const time = parseInstant(limit.measuredAt);
    if (time === null || time > nowTime) continue;
    // Замер источника старше суток — лимит неизвестен, строки и окраски нет.
    if (!isReadingFresh(limit.measuredAt, now)) continue;
    // Окно уже сброшено — замер не описывает текущий лимит.
    const resetsAt = parseInstant(limit.resetsAt);
    if (resetsAt !== null && resetsAt <= nowTime) continue;
    const key = `${limit.resourceId}\u0000${limit.window}`;
    const prev = latestByWindow.get(key);
    if (!prev || time >= prev.time) latestByWindow.set(key, { limit, time });
  }
  const latestLimits = new Map<string, ModelLimit[]>();
  for (const { limit } of latestByWindow.values()) {
    const list = latestLimits.get(limit.resourceId);
    if (list) list.push(limit);
    else latestLimits.set(limit.resourceId, [limit]);
  }

  const activeIncidents = (state.incidents ?? []).filter((incident) =>
    isActiveIncident(incident, nowTime),
  );

  return {
    now,
    nowTime,
    today: toDayNumber(now),
    latestMeasurements,
    latestKnownDisks,
    latestLimits,
    activeIncidents,
    outages: state.outages ?? [],
  };
}

function worstOf(statuses: readonly Status[]): Status {
  let hasRed = false;
  let hasYellow = false;
  let hasGreen = false;
  for (const status of statuses) {
    if (status === "red") hasRed = true;
    else if (status === "yellow") hasYellow = true;
    else if (status === "green") hasGreen = true;
  }
  if (hasRed) return "red";
  if (hasYellow) return "yellow";
  if (hasGreen) return "green";
  return "none";
}

function thresholdDays(kind: ResourceKind, settings: Settings): number {
  if (kind === "server") return settings.thresholds.serverDays;
  if (kind === "domain") return settings.thresholds.domainDays;
  return settings.thresholds.otherDays;
}

function paymentStatusFor(
  resource: Resource,
  settings: Settings,
  today: number,
  dueDate: string | null,
): Status | undefined {
  if (dueDate === null) return undefined;
  const due = toDayNumber(dueDate);
  if (due < today) return "red";
  if (due - today <= thresholdDays(resource.kind, settings)) return "yellow";
  return "green";
}

function checkBaseStatus(check: Check): Status {
  const errorTime = parseInstant(check.lastErrorAt);
  const successTime = parseInstant(check.lastSuccessAt);
  // Сайт краснеет только при открытом происшествии: его накладывает
  // checkStatus. Одиночная ошибка до третьей неудачи подряд — не красный.
  if (check.kind === "site") {
    return successTime !== null ? "green" : "none";
  }
  // Домен проверяется раз в сутки, прежний срок при ошибке остаётся. Одна
  // осечка whois или RDAP — не беда, три дня подряд — повод посмотреть.
  if (check.kind === "domain") {
    if ((check.consecutiveFailures ?? 0) >= DOMAIN_FAILURES_BEFORE_WARN) return "yellow";
    return successTime !== null ? "green" : "none";
  }
  if (errorTime !== null && (successTime === null || errorTime >= successTime)) return "red";
  if (successTime !== null) return "green";
  return "none";
}

function certificateStatus(check: Check, nowTime: number): Status | undefined {
  if (check.kind !== "site") return undefined;
  const expires = parseInstant(check.certificateExpiresAt ?? null);
  if (expires === null) return undefined;
  const remaining = expires - nowTime;
  // Сертификаты продлеваются сами, поэтому беспокоим только за < 14 дней.
  if (remaining >= CERTIFICATE_WARN_MS) return undefined;
  return remaining < 0 ? "red" : "yellow";
}

function hasActiveIncidentForCheck(check: Check, incidents: readonly Incident[]): boolean {
  if (check.resourceId === null || check.resourceId === undefined) return false;
  return incidents.some(
    (incident) => incident.kind === check.kind && incident.resourceId === check.resourceId,
  );
}

function checkStatus(check: Check, ctx: StatusContext): Status {
  let status = checkBaseStatus(check);
  if (hasActiveIncidentForCheck(check, ctx.activeIncidents)) status = "red";
  if (check.kind === "backup" && check.manual && status !== "red") return "yellow";
  return status;
}

function serverStateStatus(resource: Resource, ctx: StatusContext): Status | undefined {
  if (resource.kind !== "server") return undefined;
  const statuses: Status[] = [];
  const latest = ctx.latestMeasurements.get(resource.id);
  if (latest) {
    const silent = silenceReachedAt(latest.time, ctx.nowTime, ctx.outages) !== null;
    statuses.push(silent ? (resource.required ? "red" : "yellow") : "green");
  }
  const hasServerIncident = ctx.activeIncidents.some(
    (incident) => incident.kind === "server" && incident.resourceId === resource.id,
  );
  if (hasServerIncident) statuses.push(resource.required ? "red" : "yellow");
  if (statuses.length === 0) return undefined;
  return worstOf(statuses);
}

function connectionStatusFor(
  resource: Resource,
  state: PultState,
  ctx: StatusContext,
): Status | undefined {
  const statuses: Status[] = [];
  for (const check of state.checks ?? []) {
    if ((check.kind !== "connection" && check.kind !== "unit") || check.resourceId !== resource.id) continue;
    statuses.push(checkStatus(check, ctx));
  }
  const hasIncident = ctx.activeIncidents.some(
    (incident) => incident.kind === "connection" && incident.resourceId === resource.id,
  );
  if (hasIncident) statuses.push("red");
  if (statuses.length === 0) return undefined;
  return worstOf(statuses);
}

function diskStatusFor(resource: Resource, ctx: StatusContext): Status | undefined {
  if (resource.kind !== "server") return undefined;
  const known = ctx.latestKnownDisks.get(resource.id);
  if (!known) return undefined;
  return known.disks.some(
    (disk) => disk.percent !== null && disk.percent >= DISK_WARN_PERCENT,
  )
    ? "yellow"
    : "green";
}

function backupStatusesForResource(
  resource: Resource,
  state: PultState,
  ctx: StatusContext,
): Status[] {
  const statuses: Status[] = [];
  for (const check of state.checks ?? []) {
    if (check.kind === "backup" && check.resourceId === resource.id) {
      statuses.push(checkStatus(check, ctx));
    }
  }
  if (
    ctx.activeIncidents.some(
      (incident) => incident.kind === "backup" && incident.resourceId === resource.id,
    )
  ) {
    statuses.push("red");
  }
  return statuses;
}

function siteStatusesForResource(
  resource: Resource,
  state: PultState,
  ctx: StatusContext,
): Status[] {
  const statuses: Status[] = [];
  const siteUrl = resource.siteUrl ?? null;
  for (const check of state.checks ?? []) {
    if (check.kind !== "site") continue;
    const linked =
      check.resourceId === resource.id ||
      (siteUrl !== null && siteUrl !== "" && check.target === siteUrl);
    if (linked) {
      statuses.push(checkStatus(check, ctx));
      const certificate = certificateStatus(check, ctx.nowTime);
      if (certificate !== undefined) statuses.push(certificate);
    }
  }
  if (
    ctx.activeIncidents.some(
      (incident) => incident.kind === "site" && incident.resourceId === resource.id,
    )
  ) {
    statuses.push("red");
  }
  return statuses;
}

function domainStatusesForResource(
  resource: Resource,
  state: PultState,
  ctx: StatusContext,
): Status[] {
  const statuses: Status[] = [];
  for (const check of state.checks ?? []) {
    if (check.kind !== "domain" || check.resourceId !== resource.id) continue;
    statuses.push(checkStatus(check, ctx));
  }
  return statuses;
}

function limitStatusesForResource(resource: Resource, ctx: StatusContext): Status[] {
  const limits = ctx.latestLimits.get(resource.id) ?? [];
  return limits.map((limit) => (limit.fraction >= LIMIT_WARN_FRACTION ? "yellow" : "green"));
}

function computeResourceStatus(
  resource: Resource,
  state: PultState,
  settings: Settings,
  ctx: StatusContext,
): Status {
  const statuses: Status[] = [];

  const payment = paymentStatusFor(resource, settings, ctx.today, resourceDueDate(resource, ctx.now));
  if (payment !== undefined) statuses.push(payment);

  const server = serverStateStatus(resource, ctx);
  if (server !== undefined) statuses.push(server);

  const connection = connectionStatusFor(resource, state, ctx);
  if (connection !== undefined) statuses.push(connection);

  const disk = diskStatusFor(resource, ctx);
  if (disk !== undefined) statuses.push(disk);

  statuses.push(...backupStatusesForResource(resource, state, ctx));
  statuses.push(...siteStatusesForResource(resource, state, ctx));
  statuses.push(...domainStatusesForResource(resource, state, ctx));
  statuses.push(...limitStatusesForResource(resource, ctx));

  return worstOf(statuses);
}

/**
 * Статус ресурса для «Связей»: диск, копия, сайт и лимит красят сам ресурс,
 * потому что отдельных строк в этом виде нет.
 */
export function resourceStatus(
  resource: Resource,
  state: PultState,
  settings: Settings,
  now: Date,
): Status {
  const ctx = buildContext(state, now);
  return computeResourceStatus(resource, state, settings, ctx);
}

/**
 * Ресурс «лежит»: сервер, сайт или соединение не отвечает (красный статус
 * без учёта оплаты, копий, диска, домена и лимитов). Для плохого дня «Связей».
 */
export function resourceDown(
  resource: Resource,
  state: PultState,
  now: Date,
): boolean {
  const ctx = buildContext(state, now);
  const server = serverStateStatus(resource, ctx);
  if (server === "red") return true;
  const connection = connectionStatusFor(resource, state, ctx);
  if (connection === "red") return true;
  return ctx.activeIncidents.some(
    (incident) =>
      incident.resourceId === resource.id &&
      (incident.kind === "site" ||
        incident.kind === "server" ||
        incident.kind === "connection"),
  );
}

/** Худший статус ресурсов проекта (red > yellow > green > none). */
export function projectStatus(
  projectId: string,
  state: PultState,
  settings: Settings,
  now: Date,
): Status {
  const ctx = buildContext(state, now);
  const resources = (state.resources ?? []).filter((resource) =>
    resource.projectIds.includes(projectId),
  );
  const visible = settings.showForeign
    ? resources
    : resources.filter((resource) => resource.ownership !== "other");
  if (visible.length === 0) return "none";
  return worstOf(
    visible.map((resource) => computeResourceStatus(resource, state, settings, ctx)),
  );
}

function messagesFor(locale: Locale) {
  return (locale === "en" ? en : ru).dates;
}

export function formatPercent(value: number, locale: Locale = "ru"): string {
  return String(Math.round(value * 10) / 10).replace(".", locale === "en" ? "." : ",");
}

function sectionForResource(
  paymentStatus: Status | undefined,
  nonPaymentStatus: Status | undefined,
  baseStatus: Status,
  resource: Resource,
  settings: Settings,
  today: number,
  dueDate: string | null,
): RowSection {
  if (baseStatus === "red") return "bad";
  if (baseStatus === "yellow") {
    if (nonPaymentStatus === "yellow" || nonPaymentStatus === "red") return "bad";
    if (paymentStatus === "yellow" && dueDate !== null) {
      const due = toDayNumber(dueDate);
      if (due >= today) return "pay";
    }
    return "bad";
  }
  if (baseStatus === "none") return "none";
  if (dueDate === null) return "none";
  const diff = toDayNumber(dueDate) - today;
  if (diff <= PAY_HORIZON_DAYS || diff <= thresholdDays(resource.kind, settings)) return "pay";
  return "far";
}

function resourceRow(
  resource: Resource,
  state: PultState,
  settings: Settings,
  ctx: StatusContext,
  locale: Locale,
): Row {
  const m = messagesFor(locale);
  const due = resourceDueDate(resource, ctx.now);
  const payment = paymentStatusFor(resource, settings, ctx.today, due);
  const server = serverStateStatus(resource, ctx);
  const connection = connectionStatusFor(resource, state, ctx);
  const nonPaymentStatuses: Status[] = [];
  if (server !== undefined) nonPaymentStatuses.push(server);
  if (connection !== undefined) nonPaymentStatuses.push(connection);
  const nonPaymentStatus = nonPaymentStatuses.length > 0 ? worstOf(nonPaymentStatuses) : undefined;
  const baseStatuses: Status[] = [];
  if (payment !== undefined) baseStatuses.push(payment);
  if (nonPaymentStatus !== undefined) baseStatuses.push(nonPaymentStatus);
  const baseStatus = worstOf(baseStatuses);

  const section = sectionForResource(
    payment,
    nonPaymentStatus,
    baseStatus,
    resource,
    settings,
    ctx.today,
    due,
  );

  const latest = ctx.latestMeasurements.get(resource.id);
  const silent =
    resource.kind === "server" &&
    latest !== undefined &&
    silenceReachedAt(latest.time, ctx.nowTime, ctx.outages) !== null;
  const hasServerIncident =
    resource.kind === "server" &&
    ctx.activeIncidents.some(
      (incident) => incident.kind === "server" && incident.resourceId === resource.id,
    );
  const connectionFailed = connection === "red";

  let label: string;
  if (due !== null && toDayNumber(due) < ctx.today) {
    label = dueLabel(due, ctx.now, locale);
  } else if (hasServerIncident) {
    label = m.notResponding;
  } else if (silent && latest !== undefined) {
    const staleDays = Math.floor((ctx.nowTime - latest.time) / DAY_MS);
    label =
      staleDays >= 1
        ? m.silentDays(daysLabel(staleDays, locale))
        : m.notResponding;
  } else if (connectionFailed) {
    const unitOnly = !(state.checks ?? []).some(
      (check) =>
        check.kind === "connection" &&
        check.resourceId === resource.id &&
        checkStatus(check, ctx) === "red",
    );
    const hasUnit = (state.checks ?? []).some(
      (check) =>
        check.kind === "unit" && check.resourceId === resource.id && checkStatus(check, ctx) === "red",
    );
    label = unitOnly && hasUnit ? m.serviceDown : m.connectionFailed;
  } else if (due !== null) {
    label = dueLabel(due, ctx.now, locale);
  } else {
    label = m.noDate;
  }

  return {
    id: `resource:${resource.id}`,
    kind: "resource",
    section,
    status: baseStatus,
    resourceId: resource.id,
    name: resource.name,
    resourceKind: resource.kind,
    ownership: resource.ownership,
    due,
    dueLabel: due === null ? null : dueLabel(due, ctx.now, locale),
    dateLabel: due === null ? null : dateLabel(due, ctx.now, locale),
    label,
    projectIds: [...resource.projectIds],
    price: resource.price,
    currency: resource.currency,
  };
}

function specialRow(
  resource: Resource | undefined,
  fields: {
    id: string;
    kind: RowKind;
    status: Status;
    name: string;
    label: string;
    resourceId?: string | null;
  },
): Row {
  return {
    id: fields.id,
    kind: fields.kind,
    section: "bad",
    status: fields.status,
    resourceId: fields.resourceId ?? resource?.id ?? null,
    name: fields.name,
    resourceKind: resource?.kind ?? null,
    ownership: resource?.ownership ?? null,
    due: null,
    dueLabel: null,
    dateLabel: null,
    label: fields.label,
    projectIds: resource ? [...resource.projectIds] : [],
    price: resource?.price ?? null,
    currency: resource?.currency ?? null,
  };
}

function siteResourceForCheck(
  check: Check,
  resources: readonly Resource[],
  byId: Map<string, Resource>,
): Resource | undefined {
  if (check.resourceId !== null && check.resourceId !== undefined) {
    return byId.get(check.resourceId);
  }
  return resources.find(
    (resource) =>
      resource.siteUrl !== null &&
      resource.siteUrl !== undefined &&
      resource.siteUrl !== "" &&
      resource.siteUrl === check.target,
  );
}

/**
 * Готовый список строк для экранов Пульта: «Разобраться» (`bad`), «Оплатить»
 * (`pay`), «Без срока» (`none`) и «Дальше» (`far`). Диск, копия, сайт и лимит
 * модели — отдельные строки в `bad`, когда требуют внимания.
 */
export function rows(
  state: PultState,
  settings: Settings,
  now: Date,
  locale: Locale = "ru",
): Row[] {
  const m = messagesFor(locale);
  const ctx = buildContext(state, now);
  const allResources = state.resources ?? [];
  const resourceById = new Map(allResources.map((resource) => [resource.id, resource]));
  const visibleResources = settings.showForeign
    ? allResources
    : allResources.filter((resource) => resource.ownership !== "other");
  const visibleIds = new Set(visibleResources.map((resource) => resource.id));

  const result: Row[] = [];

  for (const resource of visibleResources) {
    result.push(resourceRow(resource, state, settings, ctx, locale));
  }

  // Диск — отдельная строка на каждый заполненный диск; оплата сервера от него не желтеет.
  for (const resource of visibleResources) {
    if (resource.kind !== "server") continue;
    const known = ctx.latestKnownDisks.get(resource.id);
    if (!known) continue;
    for (const disk of known.disks) {
      if (disk.percent === null) continue;
      const status: Status = disk.percent >= DISK_WARN_PERCENT ? "yellow" : "green";
      if (status === "green") continue;
      const root = disk.mount === "/";
      result.push(
        specialRow(resource, {
          id: root ? `disk:${resource.id}` : `disk:${resource.id}:${disk.mount}`,
          kind: "disk",
          status,
          name: root ? resource.name : `${resource.name} (${disk.mount})`,
          label: root
            ? m.diskUsed(formatPercent(disk.percent, locale))
            : m.diskUsedMount(disk.mount, formatPercent(disk.percent, locale)),
        }),
      );
    }
  }

  const backupChecks = (state.checks ?? []).filter((check) => check.kind === "backup");
  const backupCheckResources = new Set<string>();
  for (const check of backupChecks) {
    const linked =
      check.resourceId !== null && check.resourceId !== undefined
        ? resourceById.get(check.resourceId)
        : undefined;
    if (check.resourceId !== null && check.resourceId !== undefined && linked) {
      backupCheckResources.add(check.resourceId);
      if (!visibleIds.has(check.resourceId)) continue;
    }
    const status = checkStatus(check, ctx);
    if (status !== "red" && status !== "yellow") continue;
    result.push(
      specialRow(linked, {
        id: `backup:${check.id}`,
        kind: "backup",
        status,
        name: linked?.name ?? check.target,
        label: status === "red" ? m.backupFailing : m.backupNotScheduled,
        resourceId: check.resourceId ?? null,
      }),
    );
  }
  for (const incident of ctx.activeIncidents) {
    if (incident.kind !== "backup") continue;
    const resourceId = incident.resourceId ?? null;
    if (resourceId !== null && backupCheckResources.has(resourceId)) continue;
    const linked = resourceId !== null ? resourceById.get(resourceId) : undefined;
    if (linked && !visibleIds.has(linked.id)) continue;
    result.push(
      specialRow(linked, {
        id: `incident:${incident.id}`,
        kind: "backup",
        status: "red",
        name: linked?.name ?? incident.title,
        label: m.backupFailing,
        resourceId,
      }),
    );
  }

  const siteChecks = (state.checks ?? []).filter((check) => check.kind === "site");
  const siteCheckResources = new Set<string>();
  for (const check of siteChecks) {
    const linked = siteResourceForCheck(check, allResources, resourceById);
    if (linked) {
      siteCheckResources.add(linked.id);
      if (!visibleIds.has(linked.id)) continue;
    }
    let status = checkStatus(check, ctx);
    if (
      linked &&
      ctx.activeIncidents.some(
        (incident) => incident.kind === "site" && incident.resourceId === linked.id,
      )
    ) {
      status = "red";
    }
    if (status !== "red" && status !== "yellow") continue;
    result.push(
      specialRow(linked, {
        id: `site:${check.id}`,
        kind: "site",
        status,
        name: linked?.name ?? check.target,
        label: m.siteDown,
        resourceId: linked?.id ?? check.resourceId ?? null,
      }),
    );
  }
  for (const check of siteChecks) {
    const status = certificateStatus(check, ctx.nowTime);
    if (status === undefined) continue;
    const linked = siteResourceForCheck(check, allResources, resourceById);
    if (linked && !visibleIds.has(linked.id)) continue;
    result.push(
      specialRow(linked, {
        id: `certificate:${check.id}`,
        kind: "certificate",
        status,
        name: linked?.name ?? check.target,
        label: status === "red" ? m.certificateExpired : m.certificateExpiring,
        resourceId: linked?.id ?? check.resourceId ?? null,
      }),
    );
  }
  for (const incident of ctx.activeIncidents) {
    if (incident.kind !== "site") continue;
    const resourceId = incident.resourceId ?? null;
    if (resourceId !== null && siteCheckResources.has(resourceId)) continue;
    const linked = resourceId !== null ? resourceById.get(resourceId) : undefined;
    if (linked && !visibleIds.has(linked.id)) continue;
    result.push(
      specialRow(linked, {
        id: `incident:${incident.id}`,
        kind: "site",
        status: "red",
        name: linked?.name ?? incident.title,
        label: m.siteDown,
        resourceId,
      }),
    );
  }

  // Домен: отказ whois/RDAP оставляет прежний срок. Строка появляется, когда
  // срок не удаётся проверить несколько дней подряд.
  for (const check of state.checks ?? []) {
    if (check.kind !== "domain") continue;
    const linked =
      check.resourceId !== null && check.resourceId !== undefined
        ? resourceById.get(check.resourceId)
        : undefined;
    if (linked && !visibleIds.has(linked.id)) continue;
    const status = checkStatus(check, ctx);
    if (status !== "red" && status !== "yellow") continue;
    result.push(
      specialRow(linked, {
        id: `domain:${check.id}`,
        kind: "domain",
        status,
        name: linked?.name ?? check.target,
        label: m.domainUnchecked,
        resourceId: linked?.id ?? check.resourceId ?? null,
      }),
    );
  }

  // Лимит модели — своя строка на ресурс по худшему окну.
  for (const resource of visibleResources) {
    const limits = ctx.latestLimits.get(resource.id);
    if (!limits || limits.length === 0) continue;
    let worst = limits[0]!;
    for (const limit of limits) {
      if (
        limit.fraction > worst.fraction ||
        (limit.fraction === worst.fraction && limit.window < worst.window)
      ) {
        worst = limit;
      }
    }
    if (worst.fraction < LIMIT_WARN_FRACTION) continue;
    result.push(
      specialRow(resource, {
        id: `limit:${resource.id}`,
        kind: "limit",
        status: "yellow",
        name: resource.name,
        label: m.limitWarning(worst.window, formatPercent(worst.fraction * 100, locale)),
      }),
    );
  }

  result.sort((a, b) => {
    const bySection = SECTION_ORDER[a.section] - SECTION_ORDER[b.section];
    if (bySection !== 0) return bySection;
    if (a.section === "bad") {
      const byStatus = STATUS_ORDER[a.status] - STATUS_ORDER[b.status];
      if (byStatus !== 0) return byStatus;
    }
    const dueA = a.due === null ? Number.POSITIVE_INFINITY : toDayNumber(a.due);
    const dueB = b.due === null ? Number.POSITIVE_INFINITY : toDayNumber(b.due);
    if (dueA !== dueB) return dueA - dueB;
    if (a.name !== b.name) return a.name < b.name ? -1 : 1;
    if (a.id === b.id) return 0;
    return a.id < b.id ? -1 : 1;
  });

  return result;
}

/** Сколько строк красных и жёлтых — для счёта в шапке. */
export function counts(rowsList: readonly Row[]): { red: number; yellow: number } {
  let red = 0;
  let yellow = 0;
  for (const row of rowsList) {
    if (row.status === "red") red += 1;
    else if (row.status === "yellow") yellow += 1;
  }
  return { red, yellow };
}
