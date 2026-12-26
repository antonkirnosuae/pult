// TAS-1353: подписи вида «Сроки». Статусы и строки приходят из contract/rows,
// здесь — только форматирование цен, сроков и длительности «как давно».
import {
  MONTHS_GENITIVE,
  SILENT_AFTER_MS,
  dateLabel,
  daysLabel,
  pluralRu,
  toDayNumber,
  type Check,
  type Incident,
  type PultState,
  type Resource,
  type Row,
} from "../../contract/index";
import {
  activeIncidentFor,
  formatElapsed,
  formatMoney,
  latestMeasurementFor,
  parseBreaksWithout,
} from "../resource";

export { formatElapsed, formatMoney };

export const NBSP = "\u00a0";

const MONTHS_PATTERN = MONTHS_GENITIVE.join("|");

/** Неразрывный пробел между числом и единицей/месяцем — как в макете. */
export function displayLabel(text: string): string {
  return text
    .replace(new RegExp(`(\\d) (?=(?:день|дня|дней|месяц|месяца|месяцев|%))`, "g"), `$1${NBSP}`)
    .replace(new RegExp(`(\\d) (?=(?:${MONTHS_PATTERN})(?:\\s|,|$))`, "g"), `$1${NBSP}`)
    .replace(/(\d) (?=20\d\d\b)/g, `$1${NBSP}`);
}

export function rowCaption(row: Row): string {
  if (row.ownership === "other") return "чужой";
  if (row.resourceKind === "balance") return "баланс";
  if (row.price !== null && row.currency !== null && row.price > 0) {
    return formatMoney(row.price, row.currency);
  }
  return `без${NBSP}цены`;
}

export function payVerb(row: Row): string {
  if (row.resourceKind === "balance") return "Пополнить";
  if (row.resourceKind === "domain") return "Продлить";
  return "Оплатить";
}

export function resourceName(row: Row): string {
  return row.kind === "disk" ? `Диск ${row.name}` : row.name;
}

/** Иконка вида строки для строк сверх макета (домен, сертификат, служба). */
export function rowKindIcon(row: Row): "globe" | "shield" | "wrench" | null {
  if (row.kind === "domain") return "globe";
  if (row.kind === "certificate") return "shield";
  if (row.kind === "resource" && row.label === "служба не работает") return "wrench";
  return null;
}

/** Дата «сегодня» без дня недели: «18 ноября». */
export function todayLabel(now: Date): string {
  const full = dateLabel(now, now);
  const head = full.split(",")[0] ?? full;
  return head.replace(/ /g, NBSP);
}

export function pluralServers(n: number): string {
  return pluralRu(n, "сервер отвечает", "сервера отвечают", "серверов отвечают");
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
export function describeBadRow(row: Row, state: PultState, now: Date): BadRowView {
  const resource = resourceForRow(row, state);
  const check = checkForRow(row, state);
  const incident =
    row.kind === "resource" && row.label === "не отвечает"
      ? activeServerIncident(row.resourceId, state, now)
      : undefined;
  const today = toDayNumber(now);

  let say = displayLabel(row.label);
  let days = 0;

  if (row.kind === "backup" && check) {
    const age = check.lastSuccessAt ? daysBetween(check.lastSuccessAt, now) : null;
    if (row.status === "red") {
      if (age !== null) {
        days = age;
        say = age >= 1 ? `не проходит ${displayLabel(daysLabel(age))}` : "не проходит";
      }
    } else if (check.manual) {
      if (age !== null) {
        days = age;
        say = age >= 1 ? `вручную, ${displayLabel(daysLabel(age))} назад` : "вручную, сегодня";
      }
    }
  } else if (incident) {
    const elapsed = formatElapsed(incident.startedAt, now);
    say = elapsed ? `не отвечает ${elapsed}` : displayLabel(row.label);
  } else if (row.kind === "resource") {
    if (row.due !== null) {
      const dueDay = toDayNumber(row.due);
      if (dueDay < today) days = today - dueDay;
    }
    if (row.label.startsWith("молчит") && days === 0) {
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
    name: resourceName(row),
    say,
    days,
    outage: incident !== undefined,
    fell: incident ? splitBreaks(resource, state, row) : [],
    overdue,
  };
}
