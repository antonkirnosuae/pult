/**
 * Подключения сервисов в базе пространства (PULT-61). Ключ лежит только
 * шифртекстом; в представлении для API его нет.
 */
import {
  connectionServiceSupportsKind,
  type ConnectionPollReason,
} from "../contract/schema.js";
import type { PultDb } from "./db.js";
import { seal, unseal } from "./sealed-box.js";
import { isKnownService, isServiceEnabled, type ServiceId } from "./services.js";

export type ConnectionView = {
  service: ServiceId;
  resourceId: string;
  updatedAt: string;
  /** Время и исход последнего опроса; null — ещё не опрашивали. */
  polledAt: string | null;
  pollResult: string | null;
  /** Код причины последнего опроса; null — старые записи и ещё не опрашивали. */
  pollReason: ConnectionPollReason | null;
};

type ConnectionRow = {
  service: string;
  resource_id: string;
  updated_at: string;
  polled_at: string | null;
  poll_result: string | null;
  poll_reason: string | null;
};

const VIEW_COLUMNS = "service, resource_id, updated_at, polled_at, poll_result, poll_reason";

function toView(row: ConnectionRow): ConnectionView {
  return {
    service: row.service as ServiceId,
    resourceId: row.resource_id,
    updatedAt: row.updated_at,
    polledAt: row.polled_at,
    pollResult: row.poll_result,
    pollReason: row.poll_reason as ConnectionPollReason | null,
  };
}

export function listConnections(db: PultDb): ConnectionView[] {
  const rows = db.raw
    .prepare(`SELECT ${VIEW_COLUMNS} FROM connections ORDER BY service`)
    .all() as ConnectionRow[];
  return rows.map(toView);
}

/**
 * Сохранить или заменить ключ. Замена сбрасывает итог прошлого опроса.
 * "resource_taken" — баланс уже заполняет другой сервис.
 */
export function saveConnection(
  db: PultDb,
  input: {
    secretsKey: Buffer;
    spaceId: string;
    service: ServiceId;
    resourceId: string;
    key: string;
    now: Date;
  },
): ConnectionView | "resource_taken" | "service_taken" {
  const existingService = db.raw
    .prepare("SELECT resource_id FROM connections WHERE service = ?")
    .get(input.service) as { resource_id: string } | undefined;
  if (existingService && existingService.resource_id !== input.resourceId) {
    // Сервис уже занят другим живым балансом: молча забирать его нельзя.
    // Если прежний ресурс удалён (или запись осталась от удалённого), перенос
    // разрешён.
    const previousResource = db.raw
      .prepare("SELECT kind FROM resources WHERE id = ?")
      .get(existingService.resource_id) as { kind: string } | undefined;
    if (
      previousResource &&
      connectionServiceSupportsKind(input.service, previousResource.kind)
    ) {
      return "service_taken";
    }
  }
  const taken = db.raw
    .prepare("SELECT 1 AS found FROM connections WHERE resource_id = ? AND service <> ?")
    .get(input.resourceId, input.service);
  if (taken) return "resource_taken";
  const sealed = seal(
    input.secretsKey,
    { spaceId: input.spaceId, service: input.service },
    input.key,
  );
  const row = db.raw
    .prepare(
      `INSERT INTO connections (service, resource_id, secret, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(service) DO UPDATE SET
         resource_id = excluded.resource_id,
         secret = excluded.secret,
         updated_at = excluded.updated_at,
         polled_at = NULL,
         poll_result = NULL,
         poll_reason = NULL
       RETURNING ${VIEW_COLUMNS}`,
    )
    .get(input.service, input.resourceId, sealed, input.now.toISOString()) as ConnectionRow;
  return toView(row);
}

/** Сервис, подключённый к ресурсу; null — подключения включённого сервиса нет. */
export function connectionServiceForResource(
  db: PultDb,
  resourceId: string,
): ServiceId | null {
  const rows = db.raw
    .prepare("SELECT service FROM connections WHERE resource_id = ?")
    .all(resourceId) as Array<{ service: string }>;
  for (const row of rows) {
    if (isKnownService(row.service) && isServiceEnabled(row.service)) {
      return row.service;
    }
  }
  return null;
}

/** Есть ли у ресурса подключение включённого сервиса. */
export function hasConnectionForResource(db: PultDb, resourceId: string): boolean {
  return connectionServiceForResource(db, resourceId) !== null;
}

export function deleteConnection(db: PultDb, service: ServiceId): boolean {
  const result = db.raw.prepare("DELETE FROM connections WHERE service = ?").run(service);
  return Number(result.changes) > 0;
}

export type ConnectionIdentity = {
  resourceId: string;
  /** Шифртекст ключа: по нему видно, что ключ не заменили во время опроса. */
  secret: string;
};

/** Текущее подключение сервиса для сверки перед записью результата опроса. */
export function readConnectionIdentity(
  db: PultDb,
  service: ServiceId,
): ConnectionIdentity | null {
  const row = db.raw
    .prepare("SELECT resource_id, secret FROM connections WHERE service = ?")
    .get(service) as { resource_id: string; secret: string } | undefined;
  return row ? { resourceId: row.resource_id, secret: row.secret } : null;
}

/**
 * Записать время, исход и код причины последнего опроса; ключ и тело ответа
 * сюда не идут. С `expected` запись идёт только если подключение всё ещё то же
 * самое (ресурс и шифртекст ключа) — опрос, начатый до отключения, замены
 * ключа или переноса, не оставляет ни остатка, ни ошибки.
 */
export function recordConnectionPoll(
  db: PultDb,
  service: ServiceId,
  input: {
    polledAt: string;
    pollResult: string;
    pollReason: ConnectionPollReason;
    expected?: ConnectionIdentity;
  },
): boolean {
  if (input.expected) {
    const result = db.raw
      .prepare(
        "UPDATE connections SET polled_at = ?, poll_result = ?, poll_reason = ? WHERE service = ? AND resource_id = ? AND secret = ?",
      )
      .run(
        input.polledAt,
        input.pollResult,
        input.pollReason,
        service,
        input.expected.resourceId,
        input.expected.secret,
      );
    return Number(result.changes) > 0;
  }
  db.raw
    .prepare(
      "UPDATE connections SET polled_at = ?, poll_result = ?, poll_reason = ? WHERE service = ?",
    )
    .run(input.polledAt, input.pollResult, input.pollReason, service);
  return true;
}

/** Расшифровать конкретный шифртекст подключения (тот, что был на старте опроса). */
export function decryptConnectionKey(
  secretsKey: Buffer,
  spaceId: string,
  service: ServiceId,
  secret: string,
): string | null {
  return unseal(secretsKey, { spaceId, service }, secret);
}

/**
 * Расшифрованный ключ — только для опроса на сервере; в ответы API и MCP его
 * не отдавать. null — подключения нет или ключ не расшифровывается.
 */
export function readConnectionKey(
  db: PultDb,
  secretsKey: Buffer,
  spaceId: string,
  service: ServiceId,
): string | null {
  const identity = readConnectionIdentity(db, service);
  return identity ? decryptConnectionKey(secretsKey, spaceId, service, identity.secret) : null;
}
