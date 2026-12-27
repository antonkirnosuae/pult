import type { PultDb } from "./db.js";
import { toUtcIso } from "./iso.js";

export type AlertStatus = "pending" | "sent" | "failed" | "skipped";
export type AlertLevel = "info" | "success" | "warn" | "error";

export type SentAlert = {
  id: number;
  eventKey: string;
  kind: string;
  resourceId: string | null;
  channel: string;
  status: AlertStatus;
  createdAt: string;
  sentAt: string | null;
  attempts: number;
  lastError: string | null;
  level: AlertLevel | null;
  lastAttemptAt: string | null;
  nextAttemptAt: string | null;
  emailSentAt: string | null;
  emailLastError: string | null;
};

type AlertRow = {
  id: number;
  event_key: string;
  kind: string;
  resource_id: string | null;
  channel: string;
  status: AlertStatus;
  created_at: string;
  sent_at: string | null;
  attempts: number;
  last_error: string | null;
  level: AlertLevel | null;
  last_attempt_at: string | null;
  next_attempt_at: string | null;
  email_sent_at: string | null;
  email_last_error: string | null;
};

function rowToAlert(row: AlertRow): SentAlert {
  return {
    id: Number(row.id),
    eventKey: row.event_key,
    kind: row.kind,
    resourceId: row.resource_id,
    channel: row.channel,
    status: row.status,
    createdAt: row.created_at,
    sentAt: row.sent_at,
    attempts: Number(row.attempts),
    lastError: row.last_error,
    level: row.level,
    lastAttemptAt: row.last_attempt_at,
    nextAttemptAt: row.next_attempt_at,
    emailSentAt: row.email_sent_at,
    emailLastError: row.email_last_error,
  };
}

export type ClaimAlertInput = {
  eventKey: string;
  kind: string;
  resourceId?: string | null;
  channel?: string;
  createdAt: string;
  level?: AlertLevel | null;
  payload?: string | null;
  status?: AlertStatus;
};

/** Занять событие до отправки: true — событие новое, false — уже было. */
export function claimAlert(db: PultDb, input: ClaimAlertInput): boolean {
  const result = db.raw
    .prepare(
      `INSERT OR IGNORE INTO sent_alerts
         (event_key, kind, resource_id, channel, status, created_at, sent_at, attempts, last_error, level, payload)
       VALUES (?, ?, ?, ?, ?, ?, NULL, 0, NULL, ?, ?)`,
    )
    .run(
      input.eventKey,
      input.kind,
      input.resourceId ?? null,
      input.channel ?? "taskless",
      input.status ?? "pending",
      toUtcIso(input.createdAt),
      input.level ?? null,
      input.payload ?? null,
    );
  return Number(result.changes) > 0;
}

export function markAlertSent(
  db: PultDb,
  eventKey: string,
  sentAt: string,
  channel?: string,
): boolean {
  const iso = toUtcIso(sentAt);
  const result = db.raw
    .prepare(
      `UPDATE sent_alerts
       SET status = 'sent', sent_at = ?, last_attempt_at = ?, next_attempt_at = NULL,
           attempts = attempts + 1, channel = COALESCE(?, channel), last_error = NULL
       WHERE event_key = ? AND status IN ('pending', 'failed')`,
    )
    .run(iso, iso, channel ?? null, eventKey);
  return Number(result.changes) > 0;
}

export function markAlertFailed(db: PultDb, eventKey: string, error: string): boolean {
  const result = db.raw
    .prepare(
      `UPDATE sent_alerts
       SET status = 'failed', attempts = attempts + 1, last_error = ?
       WHERE event_key = ? AND status IN ('pending', 'failed')`,
    )
    .run(error, eventKey);
  return Number(result.changes) > 0;
}

/** Неудачная попытка доставки: записать ошибку и время следующей попытки. */
export function markAlertRetry(
  db: PultDb,
  eventKey: string,
  error: string,
  now: string,
  nextAttemptAt: string,
): boolean {
  const result = db.raw
    .prepare(
      `UPDATE sent_alerts
       SET status = 'failed', attempts = attempts + 1, last_error = ?,
           last_attempt_at = ?, next_attempt_at = ?
       WHERE event_key = ? AND status IN ('pending', 'failed')`,
    )
    .run(error, toUtcIso(now), toUtcIso(nextAttemptAt), eventKey);
  return Number(result.changes) > 0;
}

/** Пометить событие пропущенным: выключенный вид тревог не шлётся и не копится. */
export function skipPendingAlertsForKind(db: PultDb, kind: string): number {
  const result = db.raw
    .prepare(
      `UPDATE sent_alerts
       SET status = 'skipped', next_attempt_at = NULL
       WHERE kind = ? AND status IN ('pending', 'failed')`,
    )
    .run(kind);
  return Number(result.changes);
}

/** Неотправленные события вида: pending и failed. */
export function listPendingAlertsForKind(db: PultDb, kind: string): SentAlert[] {
  const rows = db.raw
    .prepare(
      `SELECT * FROM sent_alerts
       WHERE kind = ? AND status IN ('pending', 'failed')
       ORDER BY id`,
    )
    .all(kind) as AlertRow[];
  return rows.map(rowToAlert);
}

export function skipAlert(db: PultDb, eventKey: string): boolean {
  const result = db.raw
    .prepare(
      `UPDATE sent_alerts
       SET status = 'skipped', next_attempt_at = NULL
       WHERE event_key = ? AND status IN ('pending', 'failed')`,
    )
    .run(eventKey);
  return Number(result.changes) > 0;
}

export function getAlert(db: PultDb, eventKey: string): SentAlert | null {
  const row = db.raw
    .prepare("SELECT * FROM sent_alerts WHERE event_key = ?")
    .get(eventKey) as AlertRow | undefined;
  return row ? rowToAlert(row) : null;
}

/** Последние `limit` тревог (по умолчанию 200) в хронологическом порядке. */
export function listAlerts(db: PultDb, limit = 200): SentAlert[] {
  const safeLimit = Number.isFinite(limit) ? Math.max(0, Math.trunc(limit)) : 0;
  if (safeLimit === 0) return [];
  const rows = db.raw
    .prepare(
      `SELECT * FROM (
         SELECT * FROM sent_alerts
         ORDER BY created_at DESC, id DESC
         LIMIT ?
       )
       ORDER BY created_at ASC, id ASC`,
    )
    .all(safeLimit) as AlertRow[];
  return rows.map(rowToAlert);
}

export type AlertWithPayload = { alert: SentAlert; payload: string | null };

/** Неотправленные события, которым пора на попытку (новые — сразу). */
export function listDueAlerts(db: PultDb, now: Date): AlertWithPayload[] {
  const nowIso = now.toISOString();
  const rows = db.raw
    .prepare(
      `SELECT * FROM sent_alerts
       WHERE status IN ('pending', 'failed')
         AND julianday(created_at) <= julianday(?)
         AND (next_attempt_at IS NULL OR julianday(next_attempt_at) <= julianday(?))
       ORDER BY julianday(created_at), id`,
    )
    .all(nowIso, nowIso) as Array<AlertRow & { payload: string | null }>;
  return rows.map((row) => ({ alert: rowToAlert(row), payload: row.payload }));
}

/**
 * Красные тревоги, которые не дошли за отведённое время и ещё не письмом.
 * `email_sent_at` — время последней попытки письма: успешное письмо не
 * повторяется, а после неудачи (`email_last_error` не пуст) следующая попытка
 * не раньше `retryBefore`.
 */
export function listRedAlertsForEmail(
  db: PultDb,
  createdBefore: Date,
  retryBefore: Date = createdBefore,
): SentAlert[] {
  const rows = db.raw
    .prepare(
      `SELECT * FROM sent_alerts
       WHERE channel = 'taskless'
         AND level = 'error'
         AND status IN ('pending', 'failed')
         AND julianday(created_at) <= julianday(?)
         AND (
           email_sent_at IS NULL
           OR (email_last_error IS NOT NULL AND julianday(email_sent_at) <= julianday(?))
         )
       ORDER BY julianday(created_at), id`,
    )
    .all(createdBefore.toISOString(), retryBefore.toISOString()) as AlertRow[];
  return rows.map(rowToAlert);
}

/** Занять письмо до отправки, чтобы два тика не отправили его дважды. */
export function claimAlertEmail(db: PultDb, eventKey: string, at: string): boolean {
  const result = db.raw
    .prepare(
      `UPDATE sent_alerts SET email_sent_at = ?
       WHERE event_key = ? AND (email_sent_at IS NULL OR email_last_error IS NOT NULL)`,
    )
    .run(toUtcIso(at), eventKey);
  return Number(result.changes) > 0;
}

/** Неудачная попытка письма: время попытки и ошибка (для паузы перед повтором). */
export function markAlertEmailFailed(
  db: PultDb,
  eventKey: string,
  at: string,
  error: string,
): void {
  db.raw
    .prepare(
      `UPDATE sent_alerts
       SET email_sent_at = ?, email_last_error = ?
       WHERE event_key = ? AND status IN ('pending', 'failed')`,
    )
    .run(toUtcIso(at), error, eventKey);
}

/**
 * Начало эпизода дошло до человека в канал или письмом: старт (или эскалация
 * `change`) этого эпизода отправлен либо успешно ушёл письмом.
 */
export function conditionBeginningDelivered(
  db: PultDb,
  conditionKey: string,
  startedAt: string,
): boolean {
  const changePrefix = `change:${conditionKey}:`;
  const row = db.raw
    .prepare(
      `SELECT 1 AS ok FROM sent_alerts
       WHERE (
         event_key = ?
         OR (substr(event_key, 1, ?) = ? AND julianday(created_at) >= julianday(?))
       )
         AND (
           status = 'sent'
           OR (email_sent_at IS NOT NULL AND email_last_error IS NULL)
         )
       LIMIT 1`,
    )
    .get(
      `start:${conditionKey}:${startedAt}`,
      changePrefix.length,
      changePrefix,
      toUtcIso(startedAt),
    ) as { ok?: number } | undefined;
  return row !== undefined;
}

export function clearAlertEmail(db: PultDb, eventKey: string): void {
  db.raw.prepare("UPDATE sent_alerts SET email_sent_at = NULL WHERE event_key = ?").run(eventKey);
}

export function setAlertEmailError(db: PultDb, eventKey: string, error: string | null): void {
  db.raw
    .prepare("UPDATE sent_alerts SET email_last_error = ? WHERE event_key = ?")
    .run(error, eventKey);
}

export function getAlertPayload(db: PultDb, eventKey: string): string | null {
  const row = db.raw
    .prepare("SELECT payload FROM sent_alerts WHERE event_key = ?")
    .get(eventKey) as { payload: string | null } | undefined;
  return row?.payload ?? null;
}

export type ActiveCondition = {
  conditionKey: string;
  kind: string;
  resourceId: string | null;
  startedAt: string;
  announced: boolean;
  level: AlertLevel;
  meta: string | null;
};

type ActiveConditionRow = {
  condition_key: string;
  kind: string;
  resource_id: string | null;
  started_at: string;
  announced: number;
  level: AlertLevel;
  meta: string | null;
};

function rowToCondition(row: ActiveConditionRow): ActiveCondition {
  return {
    conditionKey: row.condition_key,
    kind: row.kind,
    resourceId: row.resource_id,
    startedAt: row.started_at,
    announced: row.announced !== 0,
    level: row.level,
    meta: row.meta,
  };
}

export function listActiveConditions(db: PultDb): ActiveCondition[] {
  const rows = db.raw
    .prepare("SELECT * FROM alert_conditions ORDER BY condition_key")
    .all() as ActiveConditionRow[];
  return rows.map(rowToCondition);
}

export function getActiveCondition(db: PultDb, conditionKey: string): ActiveCondition | null {
  const row = db.raw
    .prepare("SELECT * FROM alert_conditions WHERE condition_key = ?")
    .get(conditionKey) as ActiveConditionRow | undefined;
  return row ? rowToCondition(row) : null;
}

export function upsertActiveCondition(
  db: PultDb,
  input: {
    conditionKey: string;
    kind: string;
    resourceId?: string | null;
    startedAt: string;
    announced: boolean;
    level: AlertLevel;
    meta?: string | null;
  },
): void {
  db.raw
    .prepare(
      `INSERT INTO alert_conditions
         (condition_key, kind, resource_id, started_at, announced, level, meta)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(condition_key) DO UPDATE SET
         kind = excluded.kind,
         resource_id = excluded.resource_id,
         level = excluded.level,
         meta = excluded.meta`,
    )
    .run(
      input.conditionKey,
      input.kind,
      input.resourceId ?? null,
      toUtcIso(input.startedAt),
      input.announced ? 1 : 0,
      input.level,
      input.meta ?? null,
    );
}

export function setConditionAnnounced(
  db: PultDb,
  conditionKey: string,
  announced: boolean,
): void {
  db.raw
    .prepare("UPDATE alert_conditions SET announced = ? WHERE condition_key = ?")
    .run(announced ? 1 : 0, conditionKey);
}

export function deleteActiveCondition(db: PultDb, conditionKey: string): void {
  db.raw.prepare("DELETE FROM alert_conditions WHERE condition_key = ?").run(conditionKey);
}

