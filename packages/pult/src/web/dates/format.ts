// TAS-1353: подписи вида «Сроки». Статусы и строки приходят из contract/rows,
// здесь — только форматирование цен, сроков и длительности «как давно».
import {
  SILENT_AFTER_MS,
  dateLabel,
  daysLabel,
  formatMoney,
  toDayNumber,
  type Check,
  type Incident,
  type Locale,
  type PultState,
  type Resource,
  type Row,
} from "../../contract/index";
import { dictionaries } from "../../i18n";
import {
  activeIncidentFor,
  latestMeasurementFor,
  parseBreaksWithout,
  resourceIconName,
  resourceKindIconName,
  type KindIconName,
} from "../resource";
import {
  NBSP,
  formatDecimal,
  formatElapsed,
  formatShortDuration,
  shortDateLabel,
  shortDateTimeLabel,
} from "./labels";

export { formatMoney };
export {
  NBSP,
  formatDecimal,
  formatElapsed,
  formatShortDuration,
  shortDateLabel,
  shortDateTimeLabel,
};

/** Неразрывный пробел между числом и единицей/месяцем — как в макете. */
export function displayLabel(text: string, locale: Locale = "ru"): string {
  const months = dictionaries[locale].dates.monthNames.join("|");
  const units =
    locale === "en" ? "day|days|month|months|%" : "день|дня|дней|месяц|месяца|месяцев|%";
  let out = text
    .replace(new RegExp(`(\\d) (?=(?:${units}))`, "g"), `$1${NBSP}`)
    .replace(new RegExp(`(\\d) (?=(?:${months})(?:\\s|,|$))`, "g"), `$1${NBSP}`)
    .replace(/(\d) (?=20\d\d\b)/g, `$1${NBSP}`);
  if (locale === "en") {
    out = out.replace(new RegExp(`\\b(${months}) (?=\\d)`, "g"), `$1${NBSP}`);
  }
  return out;
}

export function rowCaption(row: Row, locale: Locale = "ru"): string {
  const m = dictionaries[locale].dates;
  if (row.ownership === "other") return m.foreign;
  if (row.resourceKind === "balance") return m.balance;
  if (row.price !== null && row.currency !== null && row.price > 0) {
    return formatMoney(row.price, row.currency, locale);
  }
  return m.noPrice;
}

export function payVerb(row: Row, locale: Locale = "ru"): string {
  const m = dictionaries[locale].dates;
  if (row.resourceKind === "balance") return m.payBalance;
  if (row.resourceKind === "domain") return m.payDomain;
  return m.pay;
}

export function resourceName(row: Row, locale: Locale = "ru"): string {
  const m = dictionaries[locale].dates;
  return row.kind === "disk" ? m.diskPrefix(row.name) : row.name;
}

/**
 * Значок в подписи строки сверх макета: сертификат и упавшая служба остаются
 * с нынешними shield и wrench, второго значка рядом с именем у них нет.
 */
export function rowKindIcon(row: Row, locale: Locale = "ru"): "shield" | "wrench" | null {
  if (row.kind === "certificate") return "shield";
  if (row.kind === "resource" && row.label === dictionaries[locale].dates.serviceDown) {
    return "wrench";
  }
  return null;
}

/** Значок вида слева от имени строки. У certificate/service его нет — их значок в подписи. */
export function rowLeadingIcon(
  row: Row,
  state: PultState,
  locale: Locale = "ru",
): KindIconName | null {
  if (row.kind === "certificate") return null;
  if (row.kind === "resource" && row.label === dictionaries[locale].dates.serviceDown) {
    return null;
  }
  if (row.kind === "backup") return "db-restore";
  if (row.kind === "domain") return "globe";
  if (row.kind === "disk") return "server";
  const resource = resourceForRow(row, state);
  if (resource) return resourceIconName(resource, state.checks);
  if (row.resourceKind) {
    return resourceKindIconName({ kind: row.resourceKind, name: row.name, isAi: null });
  }
  return null;
}

/** Дата «сегодня» без дня недели: «18 ноября» / «November 18». */
export function todayLabel(now: Date, locale: Locale = "ru"): string {
  const full = dateLabel(now, now, locale);
  const head = full.split(",")[0] ?? full;
  return head.replace(/ /g, NBSP);
}

export function pluralServers(n: number, locale: Locale = "ru"): string {
  return dictionaries[locale].dates.serversAnswer(n);
}

function latestServerMeasurement(
  row: Row,
  state: PultState,
  now: Date,
): { measuredAt: string } | null {
  if (row.kind !== "resource" || row.resourceKind !== "server" || !row.resourceId) return null;
  return latestMeasurementFor(row.resourceId, state.measurements ?? [], now.getTime());
}

function isFreshMeasurement(measuredAt: string, now: Date): boolean {
  const measured = Date.parse(measuredAt);
  if (!Number.isFinite(measured)) return false;
  return now.getTime() - measured < SILENT_AFTER_MS;
}

function checkFailed(check: Check): boolean {
  const error = check.lastErrorAt ? Date.parse(check.lastErrorAt) : NaN;
  const success = check.lastSuccessAt ? Date.parse(check.lastSuccessAt) : NaN;
  if (!Number.isFinite(error)) return false;
  return !Number.isFinite(success) || error >= success;
}

function serverChecksFailed(resourceId: string, state: PultState): boolean {
  return (state.checks ?? []).some(
    (check) =>
      (check.kind === "connection" || check.kind === "unit") &&
      check.resourceId === resourceId &&
      checkFailed(check),
  );
}

/**
 * Отвечает ли сервер: нужен свежий замер (тот же порог `SILENT_AFTER_MS`, что
 * в contract/status) и отсутствие открытого происшествия о недоступности или
 * проваленной проверки соединения/службы. Считается по данным, а не по подписи.
 */
export function serverAnswers(row: Row, state: PultState, now: Date): boolean {
  if (row.kind !== "resource" || row.resourceKind !== "server" || !row.resourceId) return false;
  const latest = latestServerMeasurement(row, state, now);
  if (!latest || !isFreshMeasurement(latest.measuredAt, now)) return false;
  if (activeIncidentFor(state, row.resourceId, ["server", "connection"], now)) return false;
  if (serverChecksFailed(row.resourceId, state)) return false;
  return true;
}

/** Сервер без единого замера (не из будущего) — для подписи «без данных N». */
export function serverWithoutData(row: Row, state: PultState, now: Date): boolean {
  if (row.kind !== "resource" || row.resourceKind !== "server" || !row.resourceId) return false;
  return latestServerMeasurement(row, state, now) === null;
}

/** Есть ли хотя бы один свежий замер сервера среди видимых строк. */
export function hasFreshMeasurement(
  rowList: readonly Row[],
  state: PultState,
  now: Date,
): boolean {
  return rowList.some((row) => {
    const latest = latestServerMeasurement(row, state, now);
    return latest !== null && isFreshMeasurement(latest.measuredAt, now);
  });
}

export function daysBetween(fromIso: string, now: Date): number | null {
  const parsed = Date.parse(fromIso);
  if (!Number.isFinite(parsed)) return null;
  const diff = toDayNumber(now) - toDayNumber(fromIso);
  return Number.isFinite(diff) ? Math.max(0, diff) : null;
}

export function checkForRow(row: Row, state: PultState): Check | undefined {
  if (row.kind !== "backup" && row.kind !== "site" && row.kind !== "domain") return undefined;
  if (!row.id.startsWith(`${row.kind}:`)) return undefined;
  const checkId = row.id.slice(row.kind.length + 1);
  return state.checks?.find((check) => check.id === checkId);
}

export function activeServerIncident(
  resourceId: string | null,
  state: PultState,
  now: Date,
): Incident | undefined {
  return activeIncidentFor(state, resourceId, ["server"], now) ?? undefined;
}

export function resourceForRow(row: Row, state: PultState): Resource | undefined {
  if (!row.resourceId) return undefined;
  return state.resources.find((resource) => resource.id === row.resourceId);
}

export function splitBreaks(resource: Resource | undefined, state: PultState, row: Row): string[] {
  const raw = resource?.breaksWithout?.trim();
  if (raw) return parseBreaksWithout(raw);
  if (row.projectIds.length === 0) return [];
  const projects = state.projects ?? [];
  return row.projectIds
    .map((id) => projects.find((project) => project.id === id)?.name ?? id)
    .filter(Boolean);
}

export type BadRowView = {
  row: Row;
  name: string;
  say: string;
  days: number;
  outage: boolean;
  fell: string[];
  overdue: boolean;
};

/** Строка «Разобраться»: подпись, возраст для полосы и список того, что встало. */
export function describeBadRow(
  row: Row,
  state: PultState,
  now: Date,
  locale: Locale = "ru",
): BadRowView {
  const m = dictionaries[locale].dates;
  const resource = resourceForRow(row, state);
  const check = checkForRow(row, state);
  const incident =
    row.kind === "resource" && row.label === m.notResponding
      ? activeServerIncident(row.resourceId, state, now)
      : undefined;
  const today = toDayNumber(now);

  let say = displayLabel(row.label, locale);
  let days = 0;

  if (row.kind === "backup" && check) {
    const age = check.lastSuccessAt ? daysBetween(check.lastSuccessAt, now) : null;
    if (row.status === "red") {
      if (age !== null) {
        days = age;
        say =
          age >= 1
            ? m.failingDays(displayLabel(daysLabel(age, locale), locale))
            : m.failing;
      }
    } else if (check.manual) {
      if (age !== null) {
        days = age;
        say =
          age >= 1
            ? m.manualAgo(displayLabel(daysLabel(age, locale), locale))
            : m.manualToday;
      }
    }
  } else if (incident) {
    const elapsed = formatElapsed(incident.startedAt, now, locale);
    say = elapsed ? `${m.notResponding}${locale === "en" ? " for" : ""} ${elapsed}` : displayLabel(row.label, locale);
  } else if (row.kind === "resource") {
    if (row.due !== null) {
      const dueDay = toDayNumber(row.due);
      if (dueDay < today) days = today - dueDay;
    }
    if (row.label.startsWith(m.silentPrefix) && days === 0) {
      const latest = latestMeasurementFor(row.resourceId, state.measurements ?? [], now.getTime());
      const measured = latest ? Date.parse(latest.measuredAt) : NaN;
      days = Number.isFinite(measured)
        ? Math.max(0, Math.floor((now.getTime() - measured) / 86_400_000))
        : 0;
    }
  }

  const overdue =
    row.kind === "resource" &&
    row.status === "red" &&
    row.due !== null &&
    toDayNumber(row.due) < today;

  return {
    row,
    name: resourceName(row, locale),
    say,
    days,
    outage: incident !== undefined,
    fell: incident ? splitBreaks(resource, state, row) : [],
    overdue,
  };
}
