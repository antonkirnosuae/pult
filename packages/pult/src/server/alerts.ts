import {
  dueLabel,
  formatPercent,
  isBalanceFresh,
  isReadingFresh,
  measurementMemoryPercent,
  rows,
} from "../contract/index.js";
import { daysLabel, pluralRu, toDayNumber } from "../contract/dates.js";
import type {
  AlertSettings,
  DiskUsage,
  Incident,
  Measurement,
  Resource,
  Settings,
} from "../contract/index.js";
import {
  claimAlert,
  claimAlertEmail,
  conditionBeginningDelivered,
  deleteActiveCondition,
  getAlert,
  getAlertPayload,
  listActiveConditions,
  listDueAlerts,
  listPendingAlertsForKind,
  listRedAlertsForEmail,
  markAlertEmailFailed,
  markAlertRetry,
  markAlertSent,
  setAlertEmailError,
  setConditionAnnounced,
  skipAlert,
  skipPendingAlertsForKind,
  upsertActiveCondition,
  type ActiveCondition,
  type AlertLevel,
} from "./alerts.repo.js";
import type { AlertConfig } from "./alerts.config.js";
import { withTransaction, type PultDb } from "./db.js";
import { serverDiskForecasts } from "./forecast.js";
import { createSmtpMailer } from "./mailer.js";
import { SILENCE_INCIDENT_PREFIX } from "./ingest.js";
import {
  isRecordedBalance,
  paymentEventKey,
  paymentStage,
  paymentThresholdDays,
  type PaymentStage,
} from "./payment-alerts.js";
import { getState } from "./state.js";
import { listMeasurementsBetween } from "./telemetry.repo.js";

export type AlertKind = keyof AlertSettings;
export const ALERT_KINDS: readonly AlertKind[] = [
  "payment",
  "server",
  "site",
  "backup",
  "disk",
  "modelLimit",
  "memory",
  "cpu",
];

/** Значения новых видов для старых литералов настроек (схема их тоже проставляет). */
export function isAlertEnabled(settings: Settings, kind: AlertKind): boolean {
  const value = settings.alerts[kind];
  if (value !== undefined) return value;
  return kind !== "cpu";
}

export type AlertLink = { url: string; label: string };

/** Тело, которое принимает входящий вебхук бота Taskless (TAS-477, §6). */
export type AlertPayload = {
  title: string;
  text: string;
  level: AlertLevel;
  link: AlertLink;
  dedupKey: string;
};

export type AlertMail = { to: string; subject: string; text: string };
export type AlertMailer = (mail: AlertMail) => Promise<void>;

export type AlertRuntime = {
  webhookUrl: string | null;
  publicUrl: string;
  mailTo: string | null;
  mailer: AlertMailer | null;
  fetchImpl: typeof fetch;
  webhookTimeoutMs: number;
  /** С какого момента Пульт работает и мог принимать замеры; null — не учитывать. */
  observedSince: Date | null;
};

export type AlertRuntimeOverrides = {
  webhookUrl?: string | null;
  publicUrl?: string;
  mailTo?: string | null;
  mailer?: AlertMailer | null;
  fetch?: typeof fetch;
  webhookTimeoutMs?: number;
  observedSince?: Date | null;
};

export type AlertDeliveryResult = { ok: true } | { ok: false; error: string };

export type AlertTickResult = {
  conditions: number;
  created: number;
  sent: number;
  failed: number;
  emails: number;
  emailFailed: number;
};

const SILENT_AFTER_MS = 5 * 60 * 1000;
const RED_EMAIL_AFTER_MS = 5 * 60 * 1000;
const CHECK_FAILURES_BEFORE_ALERT = 3;
const SERVER_CHECK_PREFIX = "server:check:";
const BALANCE_CLEAR_MARGIN_DAYS = 2;
const DISK_ON_PERCENT = 85;
const DISK_OFF_PERCENT = 82;
const MEMORY_ON_PERCENT = 90;
const MEMORY_OFF_PERCENT = 85;
const MEMORY_WINDOW_MS = 15 * 60_000;
const CPU_ON_PERCENT = 90;
const CPU_OFF_PERCENT = 80;
const CPU_WINDOW_MS = 30 * 60_000;
const ALERT_MEASUREMENT_STALE_MS = 5 * 60_000;
/** Шаг поминутных замеров; допуск — на фазу тика и пропуск одного замера. */
const MEASUREMENT_STEP_MS = 60_000;
const MEASUREMENT_GAP_TOLERANCE_MS = 2 * MEASUREMENT_STEP_MS;
const DISK_FORECAST_START_DAYS = 7;
const DISK_FORECAST_CLEAR_DAYS = 10;
const FORECAST_KEY_PREFIX = "disk-forecast:";
const MEMORY_KEY_PREFIX = "memory:";
const CPU_KEY_PREFIX = "cpu:";
const DEFAULT_WEBHOOK_TIMEOUT_MS = 5000;

export function buildAlertRuntime(
  config: AlertConfig,
  overrides: AlertRuntimeOverrides = {},
): AlertRuntime {
  const mailer =
    overrides.mailer !== undefined
      ? overrides.mailer
      : config.smtp
        ? createSmtpMailer(config.smtp)
        : null;
  return {
    webhookUrl: overrides.webhookUrl !== undefined ? overrides.webhookUrl : config.webhookUrl,
    publicUrl: overrides.publicUrl ?? config.publicUrl,
    mailTo: overrides.mailTo !== undefined ? overrides.mailTo : config.mailTo,
    mailer,
    fetchImpl: overrides.fetch ?? fetch,
    webhookTimeoutMs: overrides.webhookTimeoutMs ?? DEFAULT_WEBHOOK_TIMEOUT_MS,
    observedSince: overrides.observedSince ?? null,
  };
}

type MessageSpec = {
  eventKey: string;
  kind: AlertKind;
  resourceId: string | null;
  title: string;
  text: string;
  level: AlertLevel;
};

type ConditionSpec = {
  conditionKey: string;
  kind: AlertKind;
  resourceId: string | null;
  title: string;
  text: string;
  level: AlertLevel;
  name: string;
};

function makePayload(message: MessageSpec | ConditionSpec, publicUrl: string): AlertPayload {
  const eventKey = "eventKey" in message ? message.eventKey : message.conditionKey;
  return {
    title: message.title,
    text: message.text,
    level: message.level,
    link: { url: publicUrl, label: "Открыть Пульт" },
    dedupKey: eventKey,
  };
}

function capitalize(text: string): string {
  if (text.length === 0) return text;
  return text[0]!.toUpperCase() + text.slice(1);
}

const CURRENCY_SYMBOL: Record<string, string> = { RUB: "₽", USD: "$", EUR: "€" };

function formatPrice(resource: Resource): string {
  if (resource.price === null || resource.price === undefined) return "";
  const amount = new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 2 })
    .format(resource.price)
    .replace(/[\u00a0\u202f]/g, " ");
  const symbol = resource.currency ? CURRENCY_SYMBOL[resource.currency] : undefined;
  return symbol ? `, ${amount} ${symbol}` : `, ${amount}`;
}

function parseTime(value: string | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  const time = Date.parse(value);
  return Number.isNaN(time) ? null : time;
}

const moscowHourFormatter = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Europe/Moscow",
  hour: "2-digit",
  hourCycle: "h23",
});

function moscowHour(now: Date): number {
  const parts = moscowHourFormatter.formatToParts(now);
  const hour = parts.find((part) => part.type === "hour")?.value;
  return hour === undefined ? 0 : Number(hour);
}

function minutesWord(n: number): string {
  return pluralRu(n, "минуту", "минуты", "минут");
}

function activeIncidents(state: ReturnType<typeof getState>, nowTime: number): Incident[] {
  return state.incidents.filter((incident) => {
    const start = parseTime(incident.startedAt);
    if (start === null || start > nowTime) return false;
    if (incident.endedAt === null || incident.endedAt === undefined) return true;
    const end = parseTime(incident.endedAt);
    return end === null || end > nowTime;
  });
}

function latestMeasurementMap(
  measurements: readonly Measurement[],
  nowTime: number,
): Map<string, Measurement> {
  const result = new Map<string, Measurement>();
  const times = new Map<string, number>();
  for (const measurement of measurements) {
    const time = parseTime(measurement.measuredAt);
    if (time === null || time > nowTime) continue;
    const previous = times.get(measurement.resourceId);
    if (previous === undefined || time >= previous) {
      result.set(measurement.resourceId, measurement);
      times.set(measurement.resourceId, time);
    }
  }
  return result;
}

function affectedProjects(resource: Resource, state: ReturnType<typeof getState>): string {
  const manual = resource.breaksWithout?.trim();
  if (manual) return manual;
  const names = state.projects
    .filter((project) => resource.projectIds.includes(project.id))
    .sort((a, b) => (a.order !== b.order ? a.order - b.order : a.name.localeCompare(b.name)))
    .map((project) => project.name);
  return names.join(", ");
}

function conditionSourceExists(
  active: ActiveCondition,
  resourceIds: ReadonlySet<string>,
  checkIds: ReadonlySet<string>,
  incidentIds: ReadonlySet<string>,
): boolean {
  // Ресурс удалили — говорить о нём «снова в порядке» незачем.
  if (active.resourceId !== null && !resourceIds.has(active.resourceId)) return false;
  if (active.conditionKey.startsWith(SERVER_CHECK_PREFIX)) {
    return checkIds.has(active.conditionKey.slice(SERVER_CHECK_PREFIX.length));
  }
  if (
    active.kind === "server" ||
    active.kind === "disk" ||
    active.kind === "modelLimit" ||
    active.kind === "memory" ||
    active.kind === "cpu"
  ) {
    return active.resourceId !== null;
  }
  if (active.kind === "backup" || active.kind === "site") {
    // Ключ — `<вид тревоги>:<вид строки>:<id>`. Срезаем ровно две приставки: id
    // проверки сам бывает вида `site:<ресурс>`, и лишний срез терял проверку.
    const [, rowKind, ...idParts] = active.conditionKey.split(":");
    const id = idParts.join(":");
    // Закрытое происшествие остаётся в state.incidents и должно прислать конец.
    return rowKind === "incident" ? incidentIds.has(id) : checkIds.has(id);
  }
  return true;
}

/** Условие, о котором сейчас нет данных: оставляем как было, без сообщений. */
function keepCondition(active: ActiveCondition, name: string): ConditionSpec {
  return {
    conditionKey: active.conditionKey,
    kind: active.kind as AlertKind,
    resourceId: active.resourceId,
    title: "",
    text: "",
    level: active.level,
    name,
  };
}

/** Замеры за последние полчаса: окна памяти (15 мин) и процессора (30 мин). */
function loadRecentMeasurements(db: PultDb, now: Date): Measurement[] {
  return listMeasurementsBetween(
    db,
    new Date(now.getTime() - CPU_WINDOW_MS - MEASUREMENT_GAP_TOLERANCE_MS).toISOString(),
    now.toISOString(),
  );
}

function groupMeasurementsByResource(
  measurements: readonly Measurement[],
): Map<string, Array<{ measurement: Measurement; time: number }>> {
  const result = new Map<string, Array<{ measurement: Measurement; time: number }>>();
  for (const measurement of measurements) {
    const time = parseTime(measurement.measuredAt);
    if (time === null) continue;
    const list = result.get(measurement.resourceId);
    if (list) list.push({ measurement, time });
    else result.set(measurement.resourceId, [{ measurement, time }]);
  }
  for (const list of result.values()) list.sort((a, b) => a.time - b.time);
  return result;
}

/**
 * Диски замера для тревог: как `measurementDisks`, но старый корень с
 * `diskPercent <= 0` — маркер «данных не было», а не ноль процентов.
 */
function alertDisks(
  measurement: Pick<Measurement, "disks" | "diskPercent" | "diskTotalGb" | "diskFreeGb">,
): DiskUsage[] {
  if (measurement.disks === null) return [];
  const disks = measurement.disks ?? [];
  if (disks.some((disk) => disk.mount === "/")) return disks;
  if (measurement.diskPercent <= 0) return disks;
  return [
    {
      mount: "/",
      totalGb: measurement.diskTotalGb ?? 0,
      freeGb: measurement.diskFreeGb ?? 0,
      percent: measurement.diskPercent,
    },
    ...disks,
  ];
}

/**
 * Окно [windowStart, now] покрыто поминутными замерами. Граница окна не
 * обязана совпадать с меткой замера: тик планировщика идёт со своим смещением,
 * поэтому берём последний замер до границы (в пределах допуска) и проверяем
 * отсутствие дыр внутри окна и свежесть последнего замера.
 */
function windowCovered(
  samples: readonly { time: number }[],
  windowStart: number,
  nowTime: number,
): boolean {
  let boundary: number | null = null;
  for (const sample of samples) {
    if (sample.time <= windowStart && (boundary === null || sample.time > boundary)) {
      boundary = sample.time;
    }
  }
  if (boundary === null || windowStart - boundary > MEASUREMENT_GAP_TOLERANCE_MS) return false;
  let previous = boundary;
  let inWindow = 0;
  for (const sample of samples) {
    if (sample.time <= windowStart || sample.time > nowTime) continue;
    if (sample.time - previous > MEASUREMENT_GAP_TOLERANCE_MS) return false;
    previous = sample.time;
    inWindow += 1;
  }
  if (inWindow === 0) return false;
  return nowTime - previous <= MEASUREMENT_GAP_TOLERANCE_MS;
}

function computeConditions(
  db: PultDb,
  state: ReturnType<typeof getState>,
  settings: Settings,
  now: Date,
  activeByKey: Map<string, ActiveCondition>,
  observedSince: Date | null = null,
): Map<string, ConditionSpec> {
  const result = new Map<string, ConditionSpec>();
  const nowTime = now.getTime();
  const measurements = latestMeasurementMap(state.measurements, nowTime);
  const incidents = activeIncidents(state, nowTime);
  const recentByResource = groupMeasurementsByResource(loadRecentMeasurements(db, now));

  // Пока Пульт сам не работал, замеры приходить не могли: после старта даём
  // серверам те же 5 минут, прежде чем объявить новое молчание.
  const canJudgeSilence =
    observedSince === null || nowTime - observedSince.getTime() >= SILENT_AFTER_MS;

  // Сервер молчит 5 минут или на нём открыто происшествие.
  for (const resource of state.resources) {
    if (resource.kind !== "server") continue;
    const latest = measurements.get(resource.id);
    let since: number | null = null;
    if (latest) {
      const measured = parseTime(latest.measuredAt);
      const silent = measured !== null && nowTime - measured >= SILENT_AFTER_MS;
      if (silent && (canJudgeSilence || activeByKey.has(`server:${resource.id}`))) since = measured;
    }
    for (const incident of incidents) {
      if (incident.kind !== "server" || incident.resourceId !== resource.id) continue;
      const started = parseTime(incident.startedAt);
      if (started === null) continue;
      // Происшествие по молчанию открывает сам Пульт — на него та же отсрочка.
      if (
        incident.id.startsWith(SILENCE_INCIDENT_PREFIX) &&
        !canJudgeSilence &&
        !activeByKey.has(`server:${resource.id}`)
      ) {
        continue;
      }
      since = since === null ? started : Math.min(since, started);
    }
    if (since === null) continue;
    const minutes = Math.max(5, Math.floor((nowTime - since) / 60_000));
    const affected = affectedProjects(resource, state);
    const text = `${resource.name} не отвечает ${minutes} ${minutesWord(minutes)}.${affected ? ` Встали: ${affected}` : ""}`;
    result.set(`server:${resource.id}`, {
      conditionKey: `server:${resource.id}`,
      kind: "server",
      resourceId: resource.id,
      title: "Сервер не отвечает",
      text,
      level: resource.required ? "error" : "warn",
      name: resource.name,
    });
  }

  // Служба или соединение с сервера: замер идёт раз в минуту, поэтому тревожим
  // с третьей неудачи подряд — разовый обрыв связи не повод.
  for (const check of state.checks) {
    if (check.kind !== "connection" && check.kind !== "unit") continue;
    if ((check.consecutiveFailures ?? 0) < CHECK_FAILURES_BEFORE_ALERT) continue;
    const resource = state.resources.find((item) => item.id === check.resourceId);
    const name = resource ? `${resource.name}: ${check.target}` : check.target;
    const key = `${SERVER_CHECK_PREFIX}${check.id}`;
    result.set(key, {
      conditionKey: key,
      kind: "server",
      resourceId: check.resourceId ?? null,
      title: check.kind === "unit" ? "Служба не работает" : "Нет соединения",
      text: check.lastError ? `${name} — ${check.lastError}` : name,
      level: "error",
      name,
    });
  }

  // Память: от 90 % в каждом замере за 15 минут, снимается ниже 85 %.
  // Пробел в замерах (окно не покрыто/слишком старый последний замер) не
  // включает новую тревогу и не снимает уже горящую.
  for (const resource of state.resources) {
    if (resource.kind !== "server") continue;
    const key = `${MEMORY_KEY_PREFIX}${resource.id}`;
    const active = activeByKey.get(key);
    const allSamples = recentByResource.get(resource.id) ?? [];
    const windowStart = nowTime - MEMORY_WINDOW_MS;
    const samples = allSamples.filter(
      ({ time }) => time >= windowStart && time <= nowTime,
    );
    const latest = samples[samples.length - 1];
    const fresh =
      latest !== undefined && nowTime - latest.time <= ALERT_MEASUREMENT_STALE_MS;
    const covered = windowCovered(allSamples, windowStart, nowTime);
    if (active) {
      if (!fresh || !covered) {
        result.set(key, keepCondition(active, activeConditionName(active, resource.name)));
        continue;
      }
      const latestPercent = measurementMemoryPercent(latest.measurement);
      if (latestPercent < MEMORY_OFF_PERCENT) continue;
      result.set(key, {
        conditionKey: key,
        kind: "memory",
        resourceId: resource.id,
        title: "Память на исходе",
        text: `Память ${resource.name}: занято ${formatPercent(latestPercent)} %`,
        level: "warn",
        name: resource.name,
      });
      continue;
    }
    if (!fresh || !covered || samples.length === 0) continue;
    if (samples.some(({ measurement }) => measurementMemoryPercent(measurement) < MEMORY_ON_PERCENT)) {
      continue;
    }
    const latestPercent = measurementMemoryPercent(latest.measurement);
    result.set(key, {
      conditionKey: key,
      kind: "memory",
      resourceId: resource.id,
      title: "Память на исходе",
      text: `Память ${resource.name}: занято ${formatPercent(latestPercent)} %`,
      level: "warn",
      name: resource.name,
    });
  }

  // Процессор: среднее от 90 % за 30 минут, снимается ниже 80 %.
  // По умолчанию вид выключен, но условие всё равно ведём — чтобы включение
  // вида при уже идущей нагрузке прислало одно стартовое сообщение.
  for (const resource of state.resources) {
    if (resource.kind !== "server") continue;
    const key = `${CPU_KEY_PREFIX}${resource.id}`;
    const active = activeByKey.get(key);
    const allSamples = recentByResource.get(resource.id) ?? [];
    const windowStart = nowTime - CPU_WINDOW_MS;
    const samples = allSamples.filter(
      ({ time }) => time >= windowStart && time <= nowTime,
    );
    const covered = windowCovered(allSamples, windowStart, nowTime);
    if (active && !covered) {
      result.set(key, keepCondition(active, activeConditionName(active, resource.name)));
      continue;
    }
    if (!covered || samples.length === 0) continue;
    const average =
      samples.reduce((sum, { measurement }) => sum + measurement.cpuPercent, 0) /
      samples.length;
    if (active) {
      if (average < CPU_OFF_PERCENT) continue;
    } else if (average < CPU_ON_PERCENT) {
      continue;
    }
    result.set(key, {
      conditionKey: key,
      kind: "cpu",
      resourceId: resource.id,
      title: "Процессор загружен",
      text: `Процессор ${resource.name}: средняя загрузка ${formatPercent(average)} %`,
      level: "warn",
      name: resource.name,
    });
  }

  // Диски: тревога 85/82 % на каждый диск отдельно и прогноз «меньше недели».
  for (const resource of state.resources) {
    if (resource.kind !== "server") continue;
    const latest = measurements.get(resource.id);
    if (!latest) continue;
    const disks = alertDisks(latest);
    // Данных о дисках нет: активные тревоги оставляем как были, не снимая
    // их ложным «занято 0 %».
    if (latest.disks === null || disks.length === 0) {
      for (const [key, active] of activeByKey) {
        if (active.kind !== "disk" || active.resourceId !== resource.id) continue;
        if (result.has(key)) continue;
        result.set(key, keepCondition(active, activeConditionName(active, resource.name)));
      }
      continue;
    }
    const latestTime = parseTime(latest.measuredAt);
    const latestFresh =
      latestTime !== null && nowTime - latestTime <= ALERT_MEASUREMENT_STALE_MS;
    const forecasts = serverDiskForecasts(db, resource.id, now);
    for (const disk of disks) {
      const root = disk.mount === "/";
      const key = root ? `disk:${resource.id}` : `disk:${resource.id}:${disk.mount}`;
      const forecastKey = root
        ? `${FORECAST_KEY_PREFIX}${resource.id}`
        : `${FORECAST_KEY_PREFIX}${resource.id}:${disk.mount}`;
      const name = root ? resource.name : `${resource.name} (${disk.mount})`;
      if (disk.percent === null) {
        // Диск не опросился: активные тревоги по нему не снимаем и новые не
        // включаем, остальные диски считаются как обычно.
        for (const conditionKey of [key, forecastKey]) {
          const active = activeByKey.get(conditionKey);
          if (active && !result.has(conditionKey)) {
            result.set(conditionKey, keepCondition(active, activeConditionName(active, name)));
          }
        }
        continue;
      }
      const wasActive = activeByKey.has(key);
      const percentActive = wasActive
        ? disk.percent >= DISK_OFF_PERCENT
        : disk.percent >= DISK_ON_PERCENT;
      let percentOn = false;
      if (percentActive) {
        percentOn = true;
        result.set(key, {
          conditionKey: key,
          kind: "disk",
          resourceId: resource.id,
          title: "Место на диске",
          text: `Диск ${name} занят на ${formatPercent(disk.percent)} %`,
          level: "warn",
          name,
        });
      }

      const activeForecast = activeByKey.get(forecastKey);
      if (percentOn) {
        // Пока у диска горит тревога «85 %», вторую не начинаем. Уже шедшую
        // тревогу прогноза держим молча, чтобы не слать ложное «снова в порядке».
        if (activeForecast && !result.has(forecastKey)) {
          result.set(forecastKey, keepCondition(activeForecast, activeConditionName(activeForecast, name)));
        }
        continue;
      }
      if (!latestFresh) {
        // Пробел в замерах: новую тревогу не включаем, активную не снимаем.
        if (activeForecast && !result.has(forecastKey)) {
          result.set(forecastKey, keepCondition(activeForecast, activeConditionName(activeForecast, name)));
        }
        continue;
      }
      const forecast = forecasts.get(disk.mount);
      if (!forecast?.known) {
        // Данных мало или в них дыра: новую не включаем, активную не снимаем.
        if (activeForecast && !result.has(forecastKey)) {
          result.set(forecastKey, keepCondition(activeForecast, activeConditionName(activeForecast, name)));
        }
        continue;
      }
      const days = forecast.days;
      if (days === null) continue;
      const limit = activeForecast ? DISK_FORECAST_CLEAR_DAYS : DISK_FORECAST_START_DAYS;
      if (days > limit) continue;
      result.set(forecastKey, {
        conditionKey: forecastKey,
        kind: "disk",
        resourceId: resource.id,
        title: "Места хватит меньше чем на неделю",
        text: `Диск ${name}: по прогнозу места хватит на ${daysLabel(days)}`,
        level: "warn",
        name,
      });
    }
  }

  // Остальные строки берём из rows(...): копии, сайты, лимиты моделей.
  // Показ чужих ресурсов — настройка вида, а не тревог: иначе выключение
  // showForeign шлёт ложное восстановление по всё ещё активной проверке.
  const currentRows = rows(state, { ...settings, showForeign: true }, now);
  for (const row of currentRows) {
    if (row.kind === "backup") {
      const key = `backup:${row.id}`;
      const red = row.status === "red";
      const check = state.checks.find((item) => `backup:${item.id}` === row.id);
      const reason = check?.lastError;
      const sameResourceChecks =
        check?.resourceId !== null && check?.resourceId !== undefined
          ? state.checks.filter(
              (item) => item.kind === "backup" && item.resourceId === check.resourceId,
            )
          : [];
      // Несколько копий одного ресурса различаем целью проверки, иначе тексты
      // тревог одинаковы и не понять, какая копия упала.
      const name =
        check && sameResourceChecks.length > 1 ? `${row.name}: ${check.target}` : row.name;
      result.set(key, {
        conditionKey: key,
        kind: "backup",
        resourceId: row.resourceId,
        title: red ? "Копия не проходит" : "Копии нет по расписанию",
        text: red
          ? `Копия не проходит: ${name}${reason ? ` — ${reason}` : ""}`
          : `Копии нет по расписанию: ${name}`,
        level: red ? "error" : "warn",
        name,
      });
    } else if (row.kind === "site") {
      const key = `site:${row.id}`;
      const red = row.status === "red";
      result.set(key, {
        conditionKey: key,
        kind: "site",
        resourceId: row.resourceId,
        title: "Сайт не отвечает",
        text: `${row.name} не отвечает`,
        level: red ? "error" : "warn",
        name: row.name,
      });
    } else if (row.kind === "certificate") {
      // Настройка та же, что у сайта: без сертификата он не откроется.
      const key = `site:${row.id}`;
      const red = row.status === "red";
      result.set(key, {
        conditionKey: key,
        kind: "site",
        resourceId: row.resourceId,
        title: red ? "Сертификат истёк" : "Сертификат истекает",
        text: `${row.name}: ${row.label}`,
        level: red ? "error" : "warn",
        name: row.name,
      });
    } else if (row.kind === "limit") {
      const key = `limit:${row.id}`;
      result.set(key, {
        conditionKey: key,
        kind: "modelLimit",
        resourceId: row.resourceId,
        title: "Лимит модели",
        text: `${row.name}: ${row.label}`,
        level: "warn",
        name: row.name,
      });
    }
  }

  // Источник лимитов молчит больше суток: лимит неизвестен, а не «в норме».
  for (const resource of state.resources) {
    const key = `limit:limit:${resource.id}`;
    const active = activeByKey.get(key);
    if (!active || result.has(key)) continue;
    const unknown = state.modelLimits.some((limit) => {
      if (limit.resourceId !== resource.id || isReadingFresh(limit.measuredAt, now)) return false;
      const resetsAt = parseTime(limit.resetsAt);
      return resetsAt === null || resetsAt > nowTime;
    });
    if (unknown) result.set(key, keepCondition(active, resource.name));
  }

  // Баланс: его срок плавает, поэтому это беда с началом и концом, а не дата.
  for (const resource of state.resources) {
    const balance = isRecordedBalance(resource) ? resource.balance : null;
    if (!balance) continue;
    const key = `payment:balance:${resource.id}`;
    const active = activeByKey.get(key);
    if (!isBalanceFresh(balance, now)) {
      // Остаток давно не обновлялся — это не «пополнен».
      if (active) result.set(key, keepCondition(active, resource.name));
      continue;
    }
    // При нулевом остатке расход тоже встаёт на ноль, и срока нет, а деньги кончились.
    let days = 0;
    if (balance.amount > 0) {
      if (resource.paidUntil === null || resource.paidUntil === undefined) continue;
      days = toDayNumber(resource.paidUntil) - toDayNumber(now);
    }
    const threshold = paymentThresholdDays(resource, settings);
    // Запас при снятии — чтобы дрожание расхода у порога не слало пары сообщений.
    if (days > (active ? threshold + BALANCE_CLEAR_MARGIN_DAYS : threshold)) continue;
    const over = days <= 0;
    if (!active && !over && moscowHour(now) < 10) continue;
    result.set(key, {
      conditionKey: key,
      kind: "payment",
      resourceId: resource.id,
      title: over ? "Баланс на исходе" : "Пора пополнить баланс",
      text: over
        ? `${resource.name}: денег хватит меньше чем на день`
        : `${resource.name}: денег хватит на ${daysLabel(days)}`,
      level: over ? "error" : "warn",
      name: resource.name,
    });
  }

  return result;
}

type PaymentCandidate = {
  eventKey: string;
  resourceId: string;
  kind: "payment";
  title: string;
  text: string;
  level: AlertLevel;
  stage: PaymentStage;
  sendableNow: boolean;
};

function paymentCandidates(state: ReturnType<typeof getState>, now: Date): PaymentCandidate[] {
  const today = toDayNumber(now);
  const hour = moscowHour(now);
  const result: PaymentCandidate[] = [];
  for (const resource of state.resources) {
    if (resource.paidUntil === null || resource.paidUntil === undefined) continue;
    const stage = paymentStage(resource, state.settings, today);
    if (stage === null) continue;

    const price = formatPrice(resource);
    let title: string;
    let text: string;
    let level: AlertLevel;
    if (stage === "overdue") {
      title = "Оплата просрочена";
      text = `Просрочена оплата ${resource.name}${price}: ${dueLabel(resource.paidUntil, now)}`;
      level = "error";
    } else if (stage === "due") {
      title = "Оплата сегодня";
      text = `Сегодня оплата ${resource.name}${price}`;
      level = "warn";
    } else {
      title = "Скоро оплата";
      text = `${capitalize(dueLabel(resource.paidUntil, now))} оплата ${resource.name}${price}`;
      level = "warn";
    }
    result.push({
      eventKey: paymentEventKey(resource.id, resource.paidUntil, stage),
      resourceId: resource.id,
      kind: "payment",
      title,
      text,
      level,
      stage,
      // Порог и день срока — не раньше 10:00 по Москве; просрочка — со следующего дня.
      sendableNow: stage === "overdue" ? true : hour >= 10,
    });
  }
  return result;
}

function activeConditionName(active: ActiveCondition, fallback: string): string {
  try {
    const meta = active.meta ? (JSON.parse(active.meta) as { name?: unknown }) : null;
    if (meta && typeof meta.name === "string" && meta.name.length > 0) return meta.name;
  } catch {
    // метаданные — необязательная подсказка для текста
  }
  return fallback;
}

function endMessageFor(
  active: ActiveCondition,
  state: ReturnType<typeof getState>,
  now: Date,
): MessageSpec {
  const name = activeConditionName(active, active.resourceId ?? "Ресурс");
  const kind = active.kind as AlertKind;
  let title = "Тревога снята";
  let text = `${name}: снова в порядке`;
  if (active.conditionKey.startsWith(SERVER_CHECK_PREFIX)) {
    title = "Снова работает";
    text = `${name}: снова работает`;
  } else if (kind === "server") {
    title = "Сервер снова на связи";
    text = `${name} снова отвечает`;
  } else if (active.conditionKey.startsWith(FORECAST_KEY_PREFIX)) {
    title = "Места на диске достаточно";
    text = `Диск ${name}: места снова хватает`;
  } else if (kind === "disk") {
    title = "Диск в норме";
    const nowTime = now.getTime();
    const latest = latestMeasurementMap(state.measurements, nowTime).get(active.resourceId ?? "");
    const rootKey = `disk:${active.resourceId ?? ""}`;
    const mount =
      active.conditionKey === rootKey
        ? "/"
        : active.conditionKey.startsWith(`${rootKey}:`)
          ? active.conditionKey.slice(rootKey.length + 1)
          : "/";
    const disk =
      latest === undefined
        ? undefined
        : alertDisks(latest).find((item) => item.mount === mount);
    text =
      disk === undefined || disk.percent === null
        ? `Диск ${name} снова в норме`
        : `Диск ${name} снова в норме: занято ${formatPercent(disk.percent)} %`;
  } else if (kind === "backup") {
    title = "Копия снова в порядке";
    text = `Копия снова в порядке: ${name}`;
  } else if (active.conditionKey.startsWith("site:certificate:")) {
    title = "Сертификат в порядке";
    text = `${name}: с сертификатом снова всё в порядке`;
  } else if (kind === "site") {
    title = "Сайт снова отвечает";
    text = `${name} снова отвечает`;
  } else if (kind === "payment") {
    title = "Баланс пополнен";
    text = `${name}: денег снова достаточно`;
  } else if (kind === "modelLimit") {
    title = "Лимит модели в норме";
    text = `${name}: лимит модели снова в норме`;
  } else if (kind === "memory") {
    title = "Память в норме";
    text = `Память ${name}: снова в норме`;
  } else if (kind === "cpu") {
    title = "Процессор в норме";
    text = `Процессор ${name}: снова в норме`;
  }
  return {
    eventKey: `end:${active.conditionKey}:${active.startedAt}`,
    kind,
    resourceId: active.resourceId,
    title,
    text,
    level: "success",
  };
}

function enqueueMessage(db: PultDb, message: MessageSpec, createdAt: string, publicUrl: string): boolean {
  return claimAlert(db, {
    eventKey: message.eventKey,
    kind: message.kind,
    resourceId: message.resourceId,
    createdAt,
    level: message.level,
    payload: JSON.stringify(makePayload(message, publicUrl)),
  });
}

/**
 * Снять недоставленные сообщения условия, когда появилось новое или условие
 * исчезло. Иначе после простоя вебхука старое сообщение придёт последним и
 * соврёт: «не отвечает» про живой сервер или «снова отвечает» про лежащий.
 */
function skipSuperseded(db: PultDb, kind: string, conditionKey: string): void {
  const prefixes = ["start", "change", "end"].map((stage) => `${stage}:${conditionKey}:`);
  for (const alert of listPendingAlertsForKind(db, kind)) {
    // Хвост — ровно время: иначе проверка `db` задела бы соседнюю `db:replica`.
    if (
      prefixes.some(
        (prefix) =>
          alert.eventKey.startsWith(prefix) &&
          /^\d{4}-\d{2}-\d{2}T/.test(alert.eventKey.slice(prefix.length)),
      )
    ) {
      skipAlert(db, alert.eventKey);
    }
  }
}

async function postWebhook(
  runtime: AlertRuntime,
  payload: AlertPayload,
): Promise<AlertDeliveryResult> {
  if (!runtime.webhookUrl) return { ok: false, error: "вебхук не настроен" };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), runtime.webhookTimeoutMs);
  timer.unref?.();
  try {
    const response = await runtime.fetchImpl(runtime.webhookUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    if (response.body) {
      try {
        await response.body.cancel();
      } catch {
        // тело не нужно, ошибка закрытия потока не влияет на доставку
      }
    }
    if (response.status >= 200 && response.status < 300) return { ok: true };
    return { ok: false, error: `вебхук ответил ${response.status}` };
  } catch (error) {
    // Сырую ошибку не отдаём: в ней может оказаться адрес вебхука с секретом.
    const aborted =
      error instanceof Error &&
      (error.name === "AbortError" || error.name === "TimeoutError");
    return {
      ok: false,
      error: aborted ? "вебхук не ответил вовремя" : "вебхук недоступен",
    };
  } finally {
    clearTimeout(timer);
  }
}

/** Нарастающая пауза между повторами: 1, 2, 3… минут (не больше 10). */
export function retryDelayMs(attempts: number): number {
  return Math.min(Math.max(1, attempts), 10) * 60_000;
}

async function deliverDueAlerts(
  db: PultDb,
  now: Date,
  runtime: AlertRuntime,
): Promise<{ sent: number; failed: number }> {
  let sent = 0;
  let failed = 0;
  const due = listDueAlerts(db, now);
  for (const { alert, payload } of due) {
    // Пока тик ждал вебхук, вид могли выключить и пометить строку skipped.
    const fresh = getAlert(db, alert.eventKey);
    if (!fresh || (fresh.status !== "pending" && fresh.status !== "failed")) continue;
    if (!payload) {
      skipAlert(db, alert.eventKey);
      failed += 1;
      continue;
    }
    let parsed: AlertPayload;
    try {
      parsed = JSON.parse(payload) as AlertPayload;
    } catch {
      skipAlert(db, alert.eventKey);
      failed += 1;
      continue;
    }
    const result = await postWebhook(runtime, parsed);
    if (result.ok) {
      markAlertSent(db, alert.eventKey, now.toISOString());
      sent += 1;
    } else {
      markAlertRetry(
        db,
        alert.eventKey,
        result.error,
        now.toISOString(),
        new Date(now.getTime() + retryDelayMs(alert.attempts + 1)).toISOString(),
      );
      failed += 1;
    }
  }
  return { sent, failed };
}

async function sendFallbackEmails(
  db: PultDb,
  now: Date,
  runtime: AlertRuntime,
): Promise<{ sent: number; failed: number }> {
  if (!runtime.mailer || !runtime.mailTo) return { sent: 0, failed: 0 };
  const alerts = listRedAlertsForEmail(
    db,
    new Date(now.getTime() - RED_EMAIL_AFTER_MS),
  );
  let sent = 0;
  let failed = 0;
  for (let index = 0; index < alerts.length; index += 1) {
    const alert = alerts[index]!;
    const raw = getAlertPayload(db, alert.eventKey);
    if (!raw) continue;
    let payload: AlertPayload;
    try {
      payload = JSON.parse(raw) as AlertPayload;
    } catch {
      continue;
    }
    if (!claimAlertEmail(db, alert.eventKey, now.toISOString())) continue;
    try {
      await runtime.mailer({
        to: runtime.mailTo,
        subject: `Пульт: ${payload.title}`,
        text: `${payload.text}\n${payload.link.url}`,
      });
      setAlertEmailError(db, alert.eventKey, null);
      sent += 1;
    } catch (error) {
      const message = sanitizeAlertError(error, runtime);
      markAlertEmailFailed(db, alert.eventKey, now.toISOString(), message);
      // После первой неудачи остальные письма в этом тике не шлём, а их
      // следующую попытку переносим на пять минут вперёд.
      for (const rest of alerts.slice(index + 1)) {
        markAlertEmailFailed(db, rest.eventKey, now.toISOString(), message);
      }
      failed += 1;
      break;
    }
  }
  return { sent, failed };
}

function reconcile(
  db: PultDb,
  state: ReturnType<typeof getState>,
  now: Date,
  publicUrl: string,
  observedSince: Date | null,
): { conditions: number; created: number } {
  const nowIso = now.toISOString();
  const settings = state.settings;
  let created = 0;
  let conditions = 0;

  withTransaction(db.raw, () => {
    const activeRows = listActiveConditions(db);
    const activeByKey = new Map(activeRows.map((row) => [row.conditionKey, row]));
    const current = computeConditions(
      db,
      state,
      settings,
      now,
      activeByKey,
      observedSince,
    );
    conditions = current.size;

    for (const condition of current.values()) {
      const existing = activeByKey.get(condition.conditionKey);
      const enabled = isAlertEnabled(settings, condition.kind);
      const hasText = condition.text.length > 0;
      const meta = JSON.stringify({ name: condition.name });
      if (!existing) {
        upsertActiveCondition(db, {
          conditionKey: condition.conditionKey,
          kind: condition.kind,
          resourceId: condition.resourceId,
          startedAt: nowIso,
          announced: enabled && hasText,
          level: condition.level,
          meta,
        });
        if (enabled && hasText) {
          const startedAt = nowIso;
          const message: MessageSpec = {
            eventKey: `start:${condition.conditionKey}:${startedAt}`,
            kind: condition.kind,
            resourceId: condition.resourceId,
            title: condition.title,
            text: condition.text,
            level: condition.level,
          };
          skipSuperseded(db, condition.kind, condition.conditionKey);
          if (enqueueMessage(db, message, nowIso, publicUrl)) created += 1;
        }
      } else {
        const levelChanged = existing.level !== condition.level;
        if (existing.resourceId !== condition.resourceId || existing.meta !== meta || levelChanged) {
          upsertActiveCondition(db, {
            conditionKey: condition.conditionKey,
            kind: condition.kind,
            resourceId: condition.resourceId,
            startedAt: existing.startedAt,
            announced: existing.announced,
            level: condition.level,
            meta,
          });
        }
        if (!enabled) {
          // Выключили вид тревог посреди эпизода: конец тоже не шлём.
          if (existing.announced) setConditionAnnounced(db, condition.conditionKey, false);
        } else if (!hasText) {
          // Условие держится, но данных для текста нет (дыра в замерах):
          // не ставим пустое сообщение в очередь и не объявляем эпизод.
        } else if (levelChanged) {
          // Эскалация/смена уровня — новое событие, а не молчаливое обновление строки.
          // Срабатывает и после включения вида: эпизод стартовал молча, но
          // красная тревога уже случилась при включённых уведомлениях.
          const message: MessageSpec = {
            eventKey: `change:${condition.conditionKey}:${nowIso}:${condition.level}`,
            kind: condition.kind,
            resourceId: condition.resourceId,
            title: condition.title,
            text: condition.text,
            level: condition.level,
          };
          skipSuperseded(db, condition.kind, condition.conditionKey);
          if (enqueueMessage(db, message, nowIso, publicUrl)) created += 1;
          setConditionAnnounced(db, condition.conditionKey, true);
        } else if (!existing.announced && (condition.kind === "cpu" || condition.kind === "memory")) {
          // Новые виды (память/процессор): их включили, пока условие уже идёт
          // (процессор по умолчанию выключен). Присылаем одно стартовое
          // сообщение; ключ привязан к startedAt, поэтому повторное включение
          // и рестарт не двоят.
          const message: MessageSpec = {
            eventKey: `start:${condition.conditionKey}:${existing.startedAt}`,
            kind: condition.kind,
            resourceId: condition.resourceId,
            title: condition.title,
            text: condition.text,
            level: condition.level,
          };
          skipSuperseded(db, condition.kind, condition.conditionKey);
          if (enqueueMessage(db, message, nowIso, publicUrl)) created += 1;
          setConditionAnnounced(db, condition.conditionKey, true);
        }
      }
    }

    const resourceIds = new Set(state.resources.map((resource) => resource.id));
    const checkIds = new Set(state.checks.map((check) => check.id));
    const incidentIds = new Set(state.incidents.map((incident) => incident.id));
    for (const active of activeRows) {
      if (current.has(active.conditionKey)) continue;
      if (!conditionSourceExists(active, resourceIds, checkIds, incidentIds)) {
        // Ресурс или проверку удалили — снимаем условие молча, без «снова отвечает».
        skipSuperseded(db, active.kind, active.conditionKey);
        deleteActiveCondition(db, active.conditionKey);
        continue;
      }
      const enabled = isAlertEnabled(settings, active.kind as AlertKind);
      if (active.announced && enabled) {
        const beginningDelivered = conditionBeginningDelivered(
          db,
          active.conditionKey,
          active.startedAt,
        );
        const message = endMessageFor(active, state, now);
        skipSuperseded(db, active.kind, active.conditionKey);
        // «Снова в порядке» имеет смысл, только если человек получил начало
        // эпизода в канал или письмом.
        if (beginningDelivered && enqueueMessage(db, message, nowIso, publicUrl)) created += 1;
      }
      deleteActiveCondition(db, active.conditionKey);
    }

    for (const kind of ALERT_KINDS) {
      if (!isAlertEnabled(settings, kind)) skipPendingAlertsForKind(db, kind);
    }

    // Оплата: точечные события с детерминированными ключами, рестарт не двоит.
    const payments = paymentCandidates(state, now);
    const paymentKeys = new Set(payments.map((payment) => payment.eventKey));
    for (const payment of payments) {
      if (!isAlertEnabled(settings, "payment")) {
        claimAlert(db, {
          eventKey: payment.eventKey,
          kind: "payment",
          resourceId: payment.resourceId,
          createdAt: nowIso,
          level: payment.level,
          status: "skipped",
        });
        continue;
      }
      if (!payment.sendableNow) continue;
      if (
        enqueueMessage(
          db,
          {
            eventKey: payment.eventKey,
            kind: "payment",
            resourceId: payment.resourceId,
            title: payment.title,
            text: payment.text,
            level: payment.level,
          },
          nowIso,
          publicUrl,
        )
      ) {
        created += 1;
      }
    }
    // Срок оплаты сдвинулся (ресурс оплачен/удалён) — недоставленные события
    // старого срока больше не актуальны и не должны уйти после восстановления вебхука.
    for (const alert of listPendingAlertsForKind(db, "payment")) {
      // У балансов ключи условий (`start:`…), их судьбу решает сверка условий.
      if (alert.eventKey.startsWith("payment:") && !paymentKeys.has(alert.eventKey)) skipAlert(db, alert.eventKey);
    }
  });

  return { conditions, created };
}

const dbLocks = new WeakMap<PultDb, Promise<unknown>>();

/** Один тик: пересчитать условия, поставить разницу в очередь, доставить и написать письмо. */
export function runAlertTick(
  db: PultDb,
  now: Date,
  runtime: AlertRuntime,
): Promise<AlertTickResult> {
  const previous = dbLocks.get(db) ?? Promise.resolve();
  const run = previous
    .catch(() => undefined)
    .then(async () => {
      const state = getState(db, now);
      const { conditions, created } = reconcile(db, state, now, runtime.publicUrl, runtime.observedSince);
      const delivery = await deliverDueAlerts(db, now, runtime);
      const mail = await sendFallbackEmails(db, now, runtime);
      return {
        conditions,
        created,
        sent: delivery.sent,
        failed: delivery.failed,
        emails: mail.sent,
        emailFailed: mail.failed,
      };
    });
  dbLocks.set(db, run);
  return run.finally(() => {
    if (dbLocks.get(db) === run) dbLocks.delete(db);
  });
}

/** Проверочное сообщение для `POST /api/alerts/test`. */
export async function sendTestAlert(
  runtime: AlertRuntime,
  now: Date,
): Promise<AlertDeliveryResult> {
  return postWebhook(runtime, {
    title: "Проверка Пульта",
    text: "Проверочное сообщение: связь с каналом работает.",
    level: "info",
    link: { url: runtime.publicUrl, label: "Открыть Пульт" },
    dedupKey: `alerts:test:${now.toISOString()}`,
  });
}

/**
 * Смена настроек: только что включённый или выключенный вид не должен
 * прислать накопленное задним числом. Текущие условия такого вида помечаем
 * молчащими, а уже поставленные в очередь события отбрасываем.
 */
export function applyAlertSettingsChange(
  db: PultDb,
  now: Date,
  changedKinds: readonly AlertKind[],
  observedSince: Date | null = null,
): void {
  if (changedKinds.length === 0) return;
  const state = getState(db, now);
  const settings = state.settings;
  const nowIso = now.toISOString();
  withTransaction(db.raw, () => {
    const activeRows = listActiveConditions(db);
    const activeByKey = new Map(activeRows.map((row) => [row.conditionKey, row]));
    const current = computeConditions(
      db,
      state,
      settings,
      now,
      activeByKey,
      observedSince,
    );
    for (const kind of changedKinds) {
      const enabled = isAlertEnabled(settings, kind);
      for (const condition of current.values()) {
        if (condition.kind !== kind) continue;
        const existing = activeByKey.get(condition.conditionKey);
        if (!existing) {
          upsertActiveCondition(db, {
            conditionKey: condition.conditionKey,
            kind: condition.kind,
            resourceId: condition.resourceId,
            startedAt: nowIso,
            announced: false,
            level: condition.level,
            meta: JSON.stringify({ name: condition.name }),
          });
        } else if (!enabled && existing.announced) {
          setConditionAnnounced(db, condition.conditionKey, false);
        }
      }
      if (!enabled) {
        skipPendingAlertsForKind(db, kind);
        if (kind === "payment") {
          for (const payment of paymentCandidates(state, now)) {
            claimAlert(db, {
              eventKey: payment.eventKey,
              kind: "payment",
              resourceId: payment.resourceId,
              createdAt: nowIso,
              level: payment.level,
              status: "skipped",
            });
          }
        }
      }
    }
  });
}


export type AlertSchedulerOptions = {
  db: PultDb;
  runtime: AlertRuntime;
  now?: () => Date;
  intervalMs?: number;
  onError?: (message: string) => void;
};

/**
 * Тик раз в минуту. Перекрытие тиков запрещено: если предыдущий ещё идёт,
 * следующий пропускается. Таймер не держит процесс и снимается на закрытии.
 */
export function startAlertScheduler(options: AlertSchedulerOptions): () => void {
  const now = options.now ?? (() => new Date());
  const intervalMs = options.intervalMs ?? 60_000;
  let running = false;
  let stopped = false;
  const run = async () => {
    if (running || stopped) return;
    running = true;
    try {
      const result = await runAlertTick(options.db, now(), options.runtime);
      const failures: string[] = [];
      if (result.failed > 0) failures.push(`вебхуком не доставлено: ${result.failed}`);
      if (result.emailFailed > 0) failures.push(`писем не отправлено: ${result.emailFailed}`);
      if (failures.length > 0) {
        options.onError?.(`Тревоги: ${failures.join(", ")}`);
      }
    } catch (error) {
      options.onError?.(sanitizeAlertError(error, options.runtime));
    } finally {
      running = false;
    }
  };
  const timer = setInterval(() => void run(), intervalMs);
  timer.unref?.();
  void run();
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}

/** Безопасный текст ошибки для журнала: адрес вебхука вырезан. */
export function sanitizeAlertError(error: unknown, runtime: AlertRuntime): string {
  const raw = error instanceof Error ? error.message : String(error);
  const secret = runtime.webhookUrl;
  const withoutSecret = secret ? raw.split(secret).join("[вебхук]") : raw;
  return withoutSecret.slice(0, 500);
}
