import {
  dueLabel,
  isBalanceFresh,
  isReadingFresh,
  measurementMemoryPercent,
  rows,
  silenceReachedAt,
  SILENT_AFTER_MS,
} from "../contract/index.js";
import { daysLabel, toDayNumber } from "../contract/dates.js";
import { dictionaries, type Locale } from "../i18n/index.js";
import type {
  AlertSettings,
  DiskUsage,
  Incident,
  Measurement,
  Outage,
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
import { getPersonBySpaceId, type HubDb } from "./hub.js";
import {
  alertLocale,
  formatAlertPercent,
  localizeCheckError,
  localizeConditionName,
  localizeIncidentTitle,
  localizeLimitLabel,
} from "./localize.js";
import { createSmtpMailer } from "./mailer.js";
import { getWebhookUrl } from "./settings.repo.js";
import { openSpaceTargets } from "./space-jobs.js";
import type { Spaces } from "./spaces.js";
import {
  isRecordedBalance,
  paymentEventKey,
  paymentStage,
  paymentThresholdDays,
  type PaymentStage,
} from "./payment-alerts.js";
import { getState } from "./state.js";
import { SafeFetchError, safeFetch } from "./safeFetch.js";
import { listMeasurementsBetween } from "./telemetry.repo.js";
import {
  buildTelegramAlertBody,
  buildTelegramChannel,
  sendTelegramMessage,
  TELEGRAM_API_BASE,
  telegramFetch,
  type TelegramChannel,
} from "./telegram.js";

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
  /** Fetch для Telegram Bot API (читает JSON-тело, не режет long poll). */
  telegramFetchImpl: typeof fetch;
  webhookTimeoutMs: number;
  /** Когда не работал сам Пульт: это время не считается молчанием серверов. */
  outages: readonly Outage[];
  /** Telegram-канал пространства; null — не выбран или не привязан. */
  telegram: TelegramChannel | null;
  /** Язык последнего входа человека из hub — запасной, если в настройках null. */
  lastLoginLocale?: Locale | null;
};

export type AlertRuntimeOverrides = {
  webhookUrl?: string | null;
  publicUrl?: string;
  mailTo?: string | null;
  mailer?: AlertMailer | null;
  fetch?: typeof fetch;
  telegramFetch?: typeof fetch;
  webhookTimeoutMs?: number;
  outages?: readonly Outage[];
  telegram?: TelegramChannel | null;
  lastLoginLocale?: Locale | null;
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
    fetchImpl: overrides.fetch ?? safeFetch,
    telegramFetchImpl: overrides.telegramFetch ?? overrides.fetch ?? telegramFetch,
    webhookTimeoutMs: overrides.webhookTimeoutMs ?? DEFAULT_WEBHOOK_TIMEOUT_MS,
    outages: overrides.outages ?? [],
    telegram: overrides.telegram ?? null,
    lastLoginLocale: overrides.lastLoginLocale ?? null,
  };
}

/**
 * Рантайм тревог конкретного пространства. Канал один, порядок выбора:
 * вебхук из окружения (только у владельца) → Telegram → вебхук пространства
 * из настроек. Почта из окружения тоже только у владельца.
 */
export function buildSpaceAlertRuntime(options: {
  config: AlertConfig;
  isOwner: boolean;
  spaceWebhookUrl: string | null;
  telegram?: TelegramChannel | null;
  lastLoginLocale?: Locale | null;
  overrides?: AlertRuntimeOverrides | undefined;
}): AlertRuntime {
  const overrides = options.overrides ?? {};
  const lastLoginLocale =
    options.lastLoginLocale !== undefined
      ? options.lastLoginLocale
      : (overrides.lastLoginLocale ?? null);
  const telegram =
    options.telegram !== undefined ? options.telegram : (overrides.telegram ?? null);
  if (options.isOwner) {
    const envWebhook =
      overrides.webhookUrl !== undefined ? overrides.webhookUrl : options.config.webhookUrl;
    const config: AlertConfig = { ...options.config };
    let chosenTelegram: TelegramChannel | null = null;
    if (envWebhook === null) {
      if (telegram) {
        chosenTelegram = telegram;
        config.webhookUrl = null;
      } else if (overrides.webhookUrl === undefined && options.spaceWebhookUrl !== null) {
        config.webhookUrl = options.spaceWebhookUrl;
      }
    }
    return buildAlertRuntime(config, {
      ...overrides,
      telegram: envWebhook === null ? chosenTelegram : null,
      lastLoginLocale,
    });
  }
  if (telegram) {
    return {
      webhookUrl: null,
      publicUrl: overrides.publicUrl ?? options.config.publicUrl,
      mailTo: null,
      mailer: null,
      fetchImpl: overrides.fetch ?? safeFetch,
      telegramFetchImpl: overrides.telegramFetch ?? overrides.fetch ?? telegramFetch,
      webhookTimeoutMs: overrides.webhookTimeoutMs ?? DEFAULT_WEBHOOK_TIMEOUT_MS,
      outages: overrides.outages ?? [],
      telegram,
      lastLoginLocale,
    };
  }
  return {
    webhookUrl: options.spaceWebhookUrl,
    publicUrl: overrides.publicUrl ?? options.config.publicUrl,
    mailTo: null,
    mailer: null,
    fetchImpl: overrides.fetch ?? safeFetch,
    telegramFetchImpl: overrides.telegramFetch ?? overrides.fetch ?? telegramFetch,
    webhookTimeoutMs: overrides.webhookTimeoutMs ?? DEFAULT_WEBHOOK_TIMEOUT_MS,
    outages: overrides.outages ?? [],
    telegram: null,
    lastLoginLocale,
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

function makePayload(
  message: MessageSpec | ConditionSpec,
  publicUrl: string,
  locale: Locale,
): AlertPayload {
  const eventKey = "eventKey" in message ? message.eventKey : message.conditionKey;
  return {
    title: message.title,
    text: message.text,
    level: message.level,
    link: { url: publicUrl, label: dictionaries[locale].alerts.openPult },
    dedupKey: eventKey,
  };
}

const CURRENCY_SYMBOL: Record<string, string> = { RUB: "₽", USD: "$", EUR: "€" };

function formatPrice(resource: Resource, locale: Locale): string {
  if (resource.price === null || resource.price === undefined) return "";
  const amount = new Intl.NumberFormat(locale === "en" ? "en-US" : "ru-RU", {
    maximumFractionDigits: 2,
  })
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
  locale: Locale,
  outages: readonly Outage[] = [],
): Map<string, ConditionSpec> {
  const t = dictionaries[locale].alerts;
  const result = new Map<string, ConditionSpec>();
  const nowTime = now.getTime();
  const measurements = latestMeasurementMap(state.measurements, nowTime);
  const incidents = activeIncidents(state, nowTime);
  const recentByResource = groupMeasurementsByResource(loadRecentMeasurements(db, now));

  // Сервер молчит 5 минут или на нём открыто происшествие.
  for (const resource of state.resources) {
    if (resource.kind !== "server") continue;
    const latest = measurements.get(resource.id);
    let since: number | null = null;
    if (latest) {
      const measured = parseTime(latest.measuredAt);
      if (measured !== null) {
        const fellAt = silenceReachedAt(measured, nowTime, outages);
        if (fellAt !== null) since = fellAt - SILENT_AFTER_MS;
      }
    }
    for (const incident of incidents) {
      if (incident.kind !== "server" || incident.resourceId !== resource.id) continue;
      const started = parseTime(incident.startedAt);
      if (started === null) continue;
      since = since === null ? started : Math.min(since, started);
    }
    if (since === null) continue;
    const minutes = Math.max(5, Math.floor((nowTime - since) / 60_000));
    const affected = affectedProjects(resource, state);
    const text = t.serverDownText(resource.name, minutes, affected || null);
    result.set(`server:${resource.id}`, {
      conditionKey: `server:${resource.id}`,
      kind: "server",
      resourceId: resource.id,
      title: t.serverDownTitle,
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
      title:
        check.kind === "unit" ? t.serverCheckUnitTitle : t.serverCheckConnectionTitle,
      text: t.serverCheckText(name, localizeCheckError(check.lastError, locale)),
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
        title: t.memoryTitle,
        text: t.memoryText(resource.name, formatAlertPercent(latestPercent, locale)),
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
      title: t.memoryTitle,
      text: t.memoryText(resource.name, formatAlertPercent(latestPercent, locale)),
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
      title: t.cpuTitle,
      text: t.cpuText(resource.name, formatAlertPercent(average, locale)),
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
          title: t.diskTitle,
          text: t.diskText(name, formatAlertPercent(disk.percent, locale)),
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
        title: t.diskForecastTitle,
        text: t.diskForecastText(name, daysLabel(days, locale)),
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
      const reason = check?.lastError
        ? localizeCheckError(check.lastError, locale)
        : null;
      const sameResourceChecks =
        check?.resourceId !== null && check?.resourceId !== undefined
          ? state.checks.filter(
              (item) => item.kind === "backup" && item.resourceId === check.resourceId,
            )
          : [];
      // Несколько копий одного ресурса различаем целью проверки, иначе тексты
      // тревог одинаковы и не понять, какая копия упала.
      const name = localizeConditionName(
        check && sameResourceChecks.length > 1 ? `${row.name}: ${check.target}` : row.name,
        "backup",
        locale,
      );
      result.set(key, {
        conditionKey: key,
        kind: "backup",
        resourceId: row.resourceId,
        title: red ? t.backupFailedTitle : t.backupMissingTitle,
        text: red ? t.backupFailedText(name, reason) : t.backupMissingText(name),
        level: red ? "error" : "warn",
        name,
      });
    } else if (row.kind === "site") {
      const key = `site:${row.id}`;
      const red = row.status === "red";
      const siteName = localizeConditionName(row.name, "site", locale);
      const incidentSentence =
        locale === "en" ? localizeIncidentTitle(row.name, "en") : row.name;
      result.set(key, {
        conditionKey: key,
        kind: "site",
        resourceId: row.resourceId,
        title: t.siteDownTitle,
        text:
          locale === "en" && incidentSentence !== row.name
            ? incidentSentence
            : t.siteDownText(siteName),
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
        title: red ? t.certificateExpiredTitle : t.certificateExpiringTitle,
        text: t.certificateText(row.name, red),
        level: red ? "error" : "warn",
        name: row.name,
      });
    } else if (row.kind === "limit") {
      const key = `limit:${row.id}`;
      result.set(key, {
        conditionKey: key,
        kind: "modelLimit",
        resourceId: row.resourceId,
        title: t.limitTitle,
        text: t.limitText(row.name, localizeLimitLabel(row.label, locale)),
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
    const key = `payment:balance:${resource.id}`;
    const active = activeByKey.get(key);
    // Остаток трафика в гигабайтах — не деньги: денежных тревог по нему нет.
    // Уже начатую денежную тревогу держим молча, иначе переход на ГБ
    // выглядит как «Баланс пополнен».
    if (!balance || balance.unit === "GB") {
      if (balance?.unit === "GB" && active) result.set(key, keepCondition(active, resource.name));
      continue;
    }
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
      title: over ? t.balanceLowTitle : t.balanceTopUpTitle,
      text: over
        ? t.balanceLowText(resource.name)
        : t.balanceTopUpText(resource.name, daysLabel(days, locale)),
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

function paymentCandidates(
  state: ReturnType<typeof getState>,
  now: Date,
  locale: Locale,
): PaymentCandidate[] {
  const today = toDayNumber(now);
  const hour = moscowHour(now);
  const t = dictionaries[locale].alerts;
  const result: PaymentCandidate[] = [];
  for (const resource of state.resources) {
    if (resource.paidUntil === null || resource.paidUntil === undefined) continue;
    const stage = paymentStage(resource, state.settings, today);
    if (stage === null) continue;

    const price = formatPrice(resource, locale);
    const due = dueLabel(resource.paidUntil, now, locale);
    let title: string;
    let text: string;
    let level: AlertLevel;
    if (stage === "overdue") {
      title = t.paymentOverdueTitle;
      text = t.paymentOverdueText(resource.name, price, due);
      level = "error";
    } else if (stage === "due") {
      title = t.paymentTodayTitle;
      text = t.paymentTodayText(resource.name, price);
      level = "warn";
    } else {
      title = t.paymentUpcomingTitle;
      text = t.paymentUpcomingText(resource.name, price, due);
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
  locale: Locale,
): MessageSpec {
  const t = dictionaries[locale].alerts;
  const rawName = activeConditionName(active, active.resourceId ?? t.resourceFallback);
  const kind = active.kind as AlertKind;
  const name =
    locale === "en" && kind === "site"
      ? localizeConditionName(rawName, "site", locale)
      : locale === "en" && kind === "backup"
        ? localizeConditionName(rawName, "backup", locale)
        : rawName;
  let title = t.endDefaultTitle;
  let text = t.endDefaultText(name);
  if (active.conditionKey.startsWith(SERVER_CHECK_PREFIX)) {
    title = t.endCheckTitle;
    text = t.endCheckText(name);
  } else if (kind === "server") {
    title = t.endServerTitle;
    text = t.endServerText(name);
  } else if (active.conditionKey.startsWith(FORECAST_KEY_PREFIX)) {
    title = t.endForecastTitle;
    text = t.endForecastText(name);
  } else if (kind === "disk") {
    title = t.endDiskTitle;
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
    text = t.endDiskText(
      name,
      disk === undefined || disk.percent === null
        ? null
        : formatAlertPercent(disk.percent, locale),
    );
  } else if (kind === "backup") {
    title = t.endBackupTitle;
    text = t.endBackupText(name);
  } else if (active.conditionKey.startsWith("site:certificate:")) {
    title = t.endCertificateTitle;
    text = t.endCertificateText(name);
  } else if (kind === "site") {
    title = t.endSiteTitle;
    text = t.endSiteText(name);
  } else if (kind === "payment") {
    title = t.endPaymentTitle;
    text = t.endPaymentText(name);
  } else if (kind === "modelLimit") {
    title = t.endLimitTitle;
    text = t.endLimitText(name);
  } else if (kind === "memory") {
    title = t.endMemoryTitle;
    text = t.endMemoryText(name);
  } else if (kind === "cpu") {
    title = t.endCpuTitle;
    text = t.endCpuText(name);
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

function enqueueMessage(
  db: PultDb,
  message: MessageSpec,
  createdAt: string,
  publicUrl: string,
  locale: Locale,
): boolean {
  return claimAlert(db, {
    eventKey: message.eventKey,
    kind: message.kind,
    resourceId: message.resourceId,
    createdAt,
    level: message.level,
    payload: JSON.stringify(makePayload(message, publicUrl, locale)),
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
  locale: Locale = "ru",
): Promise<AlertDeliveryResult> {
  const messages = dictionaries[locale].errors;
  if (!runtime.webhookUrl) return { ok: false, error: messages.webhookNotConfigured };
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
    return { ok: false, error: messages.webhookStatus(response.status) };
  } catch (error) {
    // Сырую ошибку не отдаём: в ней может оказаться адрес вебхука с секретом.
    // Безопасные сообщения safeFetch (внутренний адрес и т.п.) не содержат
    // ни IP, ни URL — их можно показать человеку.
    if (error instanceof SafeFetchError) {
      if (error.code === "timeout") return { ok: false, error: messages.webhookTimeout };
      if (
        error.code === "blocked_address" ||
        error.code === "too_many_redirects" ||
        error.code === "invalid_url" ||
        error.code === "unsupported_body"
      ) {
        return {
          ok: false,
          error: localizeCheckError(error.message, locale) ?? error.message,
        };
      }
    }
    const aborted =
      error instanceof Error &&
      (error.name === "AbortError" || error.name === "TimeoutError");
    return {
      ok: false,
      error: aborted ? messages.webhookTimeout : messages.webhookUnavailable,
    };
  } finally {
    clearTimeout(timer);
  }
}

async function postTelegram(
  runtime: AlertRuntime,
  payload: AlertPayload,
  locale: Locale = "ru",
): Promise<AlertDeliveryResult> {
  const messages = dictionaries[locale].errors;
  const channel = runtime.telegram;
  if (!channel) return { ok: false, error: messages.webhookNotConfigured };
  const { text, replyMarkup } = buildTelegramAlertBody(payload);
  const result = await sendTelegramMessage(runtime.telegramFetchImpl, {
    token: channel.token,
    chatId: channel.chatId,
    text,
    ...(replyMarkup ? { replyMarkup } : {}),
    timeoutMs: runtime.webhookTimeoutMs,
  });
  if (result.ok) return { ok: true };
  if (result.kind === "forbidden") {
    // Бота заблокировали: привязка больше не действует.
    channel.onForbidden();
    return { ok: false, error: messages.telegramForbidden };
  }
  if (result.kind === "status") {
    return { ok: false, error: messages.telegramStatus(result.status) };
  }
  return { ok: false, error: messages.telegramUnavailable };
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
  const hasChannel =
    Boolean(runtime.webhookUrl) ||
    Boolean(runtime.telegram) ||
    Boolean(runtime.mailer && runtime.mailTo);
  if (!hasChannel) {
    // Канала нет: тревоги остаются видны на сайте (история и активные
    // условия), но попытки доставки не растут и очередь повторов не копится.
    for (const { alert } of due) skipAlert(db, alert.eventKey);
    return { sent, failed };
  }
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
    const result =
      runtime.webhookUrl === null && runtime.telegram !== null
        ? await postTelegram(runtime, parsed)
        : await postWebhook(runtime, parsed);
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
  locale: Locale,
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
        subject: dictionaries[locale].alerts.emailSubject(payload.title),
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
  outages: readonly Outage[],
  locale: Locale,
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
      locale,
      outages,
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
          if (enqueueMessage(db, message, nowIso, publicUrl, locale)) created += 1;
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
          if (enqueueMessage(db, message, nowIso, publicUrl, locale)) created += 1;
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
          if (enqueueMessage(db, message, nowIso, publicUrl, locale)) created += 1;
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
        const message = endMessageFor(active, state, now, locale);
        skipSuperseded(db, active.kind, active.conditionKey);
        // «Снова в порядке» имеет смысл, только если человек получил начало
        // эпизода в канал или письмом.
        if (beginningDelivered && enqueueMessage(db, message, nowIso, publicUrl, locale)) created += 1;
      }
      deleteActiveCondition(db, active.conditionKey);
    }

    for (const kind of ALERT_KINDS) {
      if (!isAlertEnabled(settings, kind)) skipPendingAlertsForKind(db, kind);
    }

    // Оплата: точечные события с детерминированными ключами, рестарт не двоит.
    const payments = paymentCandidates(state, now, locale);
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
          locale,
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
      const state = getState(db, now, runtime.outages);
      const locale = alertLocale(state.settings.locale, runtime.lastLoginLocale);
      const { conditions, created } = reconcile(
        db,
        state,
        now,
        runtime.publicUrl,
        runtime.outages,
        locale,
      );
      const delivery = await deliverDueAlerts(db, now, runtime);
      const mail = await sendFallbackEmails(db, now, runtime, locale);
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
  locale: Locale = "ru",
  errorLocale: Locale = locale,
): Promise<AlertDeliveryResult> {
  const t = dictionaries[locale].alerts;
  const payload: AlertPayload = {
    title: t.testTitle,
    text: t.testText,
    level: "info",
    link: { url: runtime.publicUrl, label: t.openPult },
    dedupKey: `alerts:test:${now.toISOString()}`,
  };
  return runtime.webhookUrl === null && runtime.telegram !== null
    ? postTelegram(runtime, payload, errorLocale)
    : postWebhook(runtime, payload, errorLocale);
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
  outages: readonly Outage[] = [],
): void {
  if (changedKinds.length === 0) return;
  const state = getState(db, now, outages);
  const settings = state.settings;
  const nowIso = now.toISOString();
  withTransaction(db.raw, () => {
    const activeRows = listActiveConditions(db);
    const activeByKey = new Map(activeRows.map((row) => [row.conditionKey, row]));
    const locale = alertLocale(settings.locale, null);
    const current = computeConditions(
      db,
      state,
      settings,
      now,
      activeByKey,
      locale,
      outages,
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
          for (const payment of paymentCandidates(state, now, locale)) {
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
  /** Одна база (совместимость и тесты). */
  db?: PultDb;
  runtime?: AlertRuntime;
  /** Все пространства из hub: свой рантайм и своя доставка у каждого. */
  hub?: HubDb;
  spaces?: Spaces;
  ownerSub?: string;
  config?: AlertConfig;
  overrides?: AlertRuntimeOverrides;
  now?: () => Date;
  intervalMs?: number;
  onError?: (message: string, context?: string) => void;
};

/**
 * Тик раз в минуту. Признак «проход идёт» свой у каждого пространства: тик
 * запускает свободные пространства и пропускает только занятые. Долгая или
 * зависшая доставка одного пространства не задерживает остальные, а второй
 * проход того же пространства поверх первого не запускается. Таймер не держит
 * процесс и снимается на закрытии.
 */
export function startAlertScheduler(options: AlertSchedulerOptions): () => void {
  const now = options.now ?? (() => new Date());
  const intervalMs = options.intervalMs ?? 60_000;
  const runningSpaces = new Set<string>();
  let stopped = false;
  const report = (message: string, context?: string) => {
    options.onError?.(message, context);
  };
  const runOne = async (db: PultDb, runtime: AlertRuntime, context?: string) => {
    try {
      const result = await runAlertTick(db, now(), runtime);
      const failures: string[] = [];
      if (result.failed > 0) failures.push(`вебхуком не доставлено: ${result.failed}`);
      if (result.emailFailed > 0) failures.push(`писем не отправлено: ${result.emailFailed}`);
      if (failures.length > 0) {
        const prefix = context ? `Тревоги пространства ${context}: ` : "Тревоги: ";
        report(`${prefix}${failures.join(", ")}`, context);
      }
    } catch (error) {
      report(sanitizeAlertError(error, runtime), context);
    }
  };
  const launchSpace = (
    spaceKey: string,
    context: string | undefined,
    task: () => Promise<void>,
  ) => {
    if (stopped || runningSpaces.has(spaceKey)) return;
    runningSpaces.add(spaceKey);
    void (async () => {
      try {
        await task();
      } catch (error) {
        report(
          (error instanceof Error ? error.message : String(error)).slice(0, 500),
          context,
        );
      } finally {
        runningSpaces.delete(spaceKey);
      }
    })();
  };
  const run = () => {
    if (stopped) return;
    if (!(options.hub && options.spaces && options.config)) {
      if (options.db && options.runtime) {
        const db = options.db;
        const runtime = options.runtime;
        launchSpace("__single__", undefined, () => runOne(db, runtime));
        return;
      }
      report("Тревоги: не настроен источник пространств");
      return;
    }
    let opened: ReturnType<typeof openSpaceTargets>;
    try {
      opened = openSpaceTargets({
        hub: options.hub,
        spaces: options.spaces,
        ownerSub: options.ownerSub ?? "",
      });
    } catch (error) {
      report(
        `Тревоги: не удалось прочитать пространства: ${
          error instanceof Error ? error.message : String(error)
        }`.slice(0, 500),
      );
      return;
    }
    for (const failure of opened.failures) {
      report(`Тревоги пространства ${failure.spaceId}: база недоступна`, failure.spaceId);
    }
    const config = options.config;
    for (const target of opened.targets) {
      launchSpace(target.spaceId, target.spaceId, async () => {
        let runtime: AlertRuntime;
        try {
          const telegram = buildTelegramChannel(
            options.hub!,
            target.spaceId,
            config.telegramBotToken ?? null,
          );
          const person = getPersonBySpaceId(options.hub!, target.spaceId);
          runtime = buildSpaceAlertRuntime({
            config,
            isOwner: target.isOwner,
            spaceWebhookUrl: getWebhookUrl(target.db),
            telegram,
            lastLoginLocale: person?.locale ?? null,
            overrides: options.overrides,
          });
        } catch (error) {
          report(
            `Тревоги пространства ${target.spaceId}: ошибка базы: ${
              error instanceof Error ? error.message : String(error)
            }`.slice(0, 500),
            target.spaceId,
          );
          return;
        }
        await runOne(target.db, runtime, target.spaceId);
      });
    }
  };
  const timer = setInterval(run, intervalMs);
  timer.unref?.();
  run();
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}

/** Безопасный текст ошибки для журнала: адрес вебхука и токен Telegram вырезаны. */
export function sanitizeAlertError(error: unknown, runtime: AlertRuntime): string {
  const raw = error instanceof Error ? error.message : String(error);
  let cleaned = raw;
  if (runtime.webhookUrl) cleaned = cleaned.split(runtime.webhookUrl).join("[вебхук]");
  if (runtime.telegram?.token) {
    cleaned = cleaned.split(runtime.telegram.token).join("[телеграм]");
    cleaned = cleaned.split(TELEGRAM_API_BASE).join("[телеграм]");
  }
  return cleaned.slice(0, 500);
}
