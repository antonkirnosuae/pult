import {
  checkSchema,
  incidentSchema,
  measurementDisks,
  measurementSchema,
  modelLimitSchema,
  observableDisks,
  type Check,
  type Incident,
  type LoadSample,
  type Measurement,
  type ModelLimit,
  type ObservableDisk,
} from "../contract/index.js";
import { withTransaction, type PultDb } from "./db.js";
import { toUtcIso, toUtcIsoOrNull } from "./iso.js";
import { currentPaymentEventPrefixes } from "./payment-alerts.js";
import { listResources } from "./resources.repo.js";

type MeasurementRow = {
  id: string;
  resource_id: string;
  measured_at: string;
  cpu_percent: number;
  memory_used_gb: number;
  memory_total_gb: number;
  disk_percent: number;
  cpu_count: number | null;
  disk_total_gb: number | null;
  disk_free_gb: number | null;
  disks: string | null;
  containers: number | null;
  started_at: string | null;
  reboot_pending: number;
  failed_services: string | null;
};

function rowToMeasurement(row: MeasurementRow): Measurement {
  const failedServices =
    row.failed_services === null || row.failed_services === undefined
      ? undefined
      : (JSON.parse(row.failed_services) as unknown);
  const disks =
    row.disks === null || row.disks === undefined
      ? undefined
      : (JSON.parse(row.disks) as unknown);
  return measurementSchema.parse({
    id: row.id,
    resourceId: row.resource_id,
    measuredAt: row.measured_at,
    cpuPercent: row.cpu_percent,
    memoryUsedGb: row.memory_used_gb,
    memoryTotalGb: row.memory_total_gb,
    diskPercent: row.disk_percent,
    ...(row.cpu_count === null || row.cpu_count === undefined ? {} : { cpuCount: row.cpu_count }),
    ...(row.disk_total_gb === null || row.disk_total_gb === undefined
      ? {}
      : { diskTotalGb: row.disk_total_gb }),
    ...(row.disk_free_gb === null || row.disk_free_gb === undefined
      ? {}
      : { diskFreeGb: row.disk_free_gb }),
    ...(disks === undefined ? {} : { disks }),
    containers: row.containers,
    startedAt: row.started_at,
    rebootPending: row.reboot_pending !== 0,
    ...(failedServices === undefined ? {} : { failedServices }),
  });
}

export function insertMeasurement(db: PultDb, input: Measurement): Measurement {
  const parsed = measurementSchema.parse(input);
  const measurement: Measurement = {
    ...parsed,
    measuredAt: toUtcIso(parsed.measuredAt),
    startedAt: toUtcIsoOrNull(parsed.startedAt),
  };
  db.raw
    .prepare(
      `INSERT INTO measurements (
         id, resource_id, measured_at, cpu_percent, memory_used_gb, memory_total_gb,
         disk_percent, cpu_count, disk_total_gb, disk_free_gb, disks, containers,
         started_at, reboot_pending, failed_services
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         resource_id = excluded.resource_id,
         measured_at = excluded.measured_at,
         cpu_percent = excluded.cpu_percent,
         memory_used_gb = excluded.memory_used_gb,
         memory_total_gb = excluded.memory_total_gb,
         disk_percent = excluded.disk_percent,
         cpu_count = excluded.cpu_count,
         disk_total_gb = excluded.disk_total_gb,
         disk_free_gb = excluded.disk_free_gb,
         disks = excluded.disks,
         containers = excluded.containers,
         started_at = excluded.started_at,
         reboot_pending = excluded.reboot_pending,
         failed_services = excluded.failed_services`,
    )
    .run(
      measurement.id,
      measurement.resourceId,
      measurement.measuredAt,
      measurement.cpuPercent,
      measurement.memoryUsedGb,
      measurement.memoryTotalGb,
      measurement.diskPercent,
      measurement.cpuCount ?? null,
      measurement.diskTotalGb ?? null,
      measurement.diskFreeGb ?? null,
      measurement.disks === undefined ? null : JSON.stringify(measurement.disks),
      measurement.containers ?? null,
      measurement.startedAt,
      measurement.rebootPending ? 1 : 0,
      measurement.failedServices === undefined
        ? null
        : JSON.stringify(measurement.failedServices),
    );
  return measurement;
}

/**
 * Последний замер по каждому ресурсу. Время в базе всегда UTC одного вида
 * (`toUtcIso` при записи), поэтому строки сравниваются как время, и запрос идёт
 * по индексу, а не по всей таблице поминутных замеров.
 */
export function latestMeasurements(db: PultDb): Measurement[] {
  const rows = db.raw
    .prepare(
      `SELECT m.* FROM resources r
       JOIN measurements m ON m.id = (
         SELECT id FROM measurements
         WHERE resource_id = r.id
         ORDER BY measured_at DESC, id DESC
         LIMIT 1
       )
       ORDER BY m.resource_id`,
    )
    .all() as MeasurementRow[];
  return rows.map(rowToMeasurement);
}

/** Глубже недели прежнее значение диска не ищем: оно уже ни о чём не говорит. */
const DISK_HISTORY_MS = 7 * 86_400_000;

type DiskHistoryRow = Pick<
  MeasurementRow,
  "id" | "disks" | "disk_percent" | "disk_total_gb" | "disk_free_gb"
>;

function needsDiskHistory(measurement: Measurement): boolean {
  if (measurement.disks === null) return true;
  return (measurement.disks ?? []).some((disk) => disk.percent === null);
}

/**
 * Замеры для состояния Пульта: последний по каждому ресурсу плюс ровно те
 * более ранние, из которых контракт статуса видит последнее известное значение
 * неопросившихся дисков (`percent: null`) или всего списка (`disks: null`).
 * `latestMeasurements` отдаёт один замер на ресурс, поэтому без этой истории
 * `/api/state` терял бы прежние диски.
 *
 * Диск может не отвечать никогда (у сборщика нет к нему прав), и тогда перебор
 * идёт до конца на каждый запрос состояния. Поэтому он ограничен неделей и читает
 * только столбцы дисков, а целиком разбираются лишь выбранные замеры.
 */
export function measurementsWithDiskHistory(db: PultDb): Measurement[] {
  const latest = latestMeasurements(db);
  const history: Measurement[] = [];
  const historyStmt = db.raw.prepare(
    `SELECT id, disks, disk_percent, disk_total_gb, disk_free_gb FROM measurements
     WHERE resource_id = ? AND measured_at >= ?
     ORDER BY measured_at DESC, id DESC`,
  );
  const byId = db.raw.prepare("SELECT * FROM measurements WHERE id = ?");

  for (const measurement of latest) {
    if (!needsDiskHistory(measurement)) continue;

    let needWholeList = measurement.disks === null;
    const neededMounts = new Set<string>();
    if (measurement.disks !== null && measurement.disks !== undefined) {
      for (const disk of measurement.disks) {
        if (disk.percent === null) neededMounts.add(disk.mount);
      }
    }
    const selected: string[] = [];
    const since = new Date(Date.parse(measurement.measuredAt) - DISK_HISTORY_MS).toISOString();
    for (const row of historyStmt.iterate(
      measurement.resourceId,
      since,
    ) as Iterable<DiskHistoryRow>) {
      if (row.id === measurement.id) continue;
      // Явный `disks: "null"` — данных нет; он не говорит ни о значении, ни о размонтировании.
      if (row.disks === "null") continue;
      const disks = measurementDisks({
        disks: row.disks === null ? undefined : (JSON.parse(row.disks) as Measurement["disks"]),
        diskPercent: row.disk_percent,
        diskTotalGb: row.disk_total_gb,
        diskFreeGb: row.disk_free_gb,
      });
      if (needWholeList) {
        // `disks: null`: берём последний замер, где список вообще был.
        selected.push(row.id);
        needWholeList = false;
        for (const disk of disks) {
          if (disk.percent === null) neededMounts.add(disk.mount);
        }
        if (neededMounts.size === 0) break;
        continue;
      }
      let resolved = false;
      for (const mount of [...neededMounts]) {
        const disk = disks.find((item) => item.mount === mount);
        if (!disk) {
          // В этом замере диска уже не было (размонтирован) — значение до этого не тянем.
          neededMounts.delete(mount);
          continue;
        }
        if (disk.percent !== null) {
          neededMounts.delete(mount);
          resolved = true;
        }
      }
      if (resolved) selected.push(row.id);
      if (neededMounts.size === 0) break;
    }
    for (const id of selected.reverse()) {
      history.push(rowToMeasurement(byId.get(id) as MeasurementRow));
    }
  }

  return [...history, ...latest];
}

/**
 * Замеры серверов за диапазон [fromIso, toIso] напрямую из базы, в порядке
 * времени. Нужны тревогам по памяти/CPU, окно короткое (полчаса): каждая строка
 * разбирается целиком, поэтому недели и месяцы читать этой функцией нельзя.
 * `getState().measurements` может содержать несколько замеров одного сервера
 * ради истории неопросившихся дисков, поэтому для этих расчётов он не годится.
 */
export function listMeasurementsBetween(
  db: PultDb,
  fromIso: string,
  toIso: string,
): Measurement[] {
  const rows = db.raw
    .prepare(
      `SELECT m.* FROM measurements m
       JOIN resources r ON r.id = m.resource_id
       WHERE r.kind = 'server'
         AND m.measured_at >= ?
         AND m.measured_at <= ?
       ORDER BY m.resource_id, m.measured_at, m.id`,
    )
    .all(toUtcIso(fromIso), toUtcIso(toIso)) as MeasurementRow[];
  return rows.map(rowToMeasurement);
}

type LoadBucketRow = {
  resource_id: string;
  last_at: string;
  cpu_avg: number;
  cpu_max: number;
  memory_percent: number;
  samples: number;
  bucket_key: string;
};

/** Диски из узкого набора столбцов, без полного разбора замера. */
function diskColumns(
  row: Pick<MeasurementRow, "disks" | "disk_percent" | "disk_total_gb" | "disk_free_gb">,
): Pick<Measurement, "disks" | "diskPercent" | "diskTotalGb" | "diskFreeGb"> {
  return {
    disks: row.disks === null ? undefined : (JSON.parse(row.disks) as Measurement["disks"]),
    diskPercent: row.disk_percent,
    diskTotalGb: row.disk_total_gb,
    diskFreeGb: row.disk_free_gb,
  };
}

/**
 * Условие «в замере есть хотя бы один наблюдаемый диск» — та же логика, что
 * `observableDisks`: JSON-список с известным процентом либо старый корень из
 * `disk_percent > 0`, если списка не было или в нём нет корня. Нужно, чтобы
 * `disks: []` + `disk_percent = 0` не считался замером с известными дисками.
 */
const OBSERVABLE_DISKS_SQL = `(
  (disks IS NOT NULL AND disks <> 'null' AND EXISTS (
    SELECT 1 FROM json_each(disks) e
    WHERE json_extract(e.value, '$.percent') IS NOT NULL
  ))
  OR (
    disk_percent > 0 AND (
      disks IS NULL OR (
        disks <> 'null' AND NOT EXISTS (
          SELECT 1 FROM json_each(disks) e
          WHERE json_extract(e.value, '$.mount') = '/'
        )
      )
    )
  )
)`;

type DiskColumnsRow = Pick<
  MeasurementRow,
  "disks" | "disk_percent" | "disk_total_gb" | "disk_free_gb"
>;

/**
 * Диски отрезка: последнее известное значение каждого. Замеры идут от конца
 * отрезка, и обычно хватает одного. Дальше читаем, только пока список неполный:
 * нет корня (`disks: []` при сбое `df`) или какой-то диск не ответил. Полный
 * список окончательный: диска, которого в нём нет, на сервере уже нет.
 */
function latestKnownDisks(rows: Iterable<DiskColumnsRow>): ObservableDisk[] {
  const known = new Map<string, ObservableDisk>();
  for (const row of rows) {
    const measurement = diskColumns(row);
    for (const disk of observableDisks(measurement)) {
      if (!known.has(disk.mount)) known.set(disk.mount, disk);
    }
    const complete =
      measurement.disks === undefined
        ? measurement.diskPercent > 0
        : (measurement.disks ?? []).some((disk) => disk.mount === "/") &&
          (measurement.disks ?? []).every((disk) => disk.percent !== null);
    if (complete) break;
  }
  return [...known.values()];
}

/**
 * Нагрузка серверов за [from, to], свёрнутая самой базой по 10 минутам или по
 * часу. За месяц у сервера больше сорока тысяч поминутных замеров: разбор
 * каждого (в том числе `json_each` по дискам внутри базы) на секунды
 * останавливал бы единственный процесс Пульта. Время в базе всегда UTC одного
 * вида, поэтому начало строки до часа (13 знаков) или десятка минут (15) и есть
 * отрезок. Память — среднее процентов по замерам: объём RAM мог поменяться.
 */
export function listLoadSamples(
  db: PultDb,
  from: Date,
  to: Date,
  step: "tenMinutes" | "hour",
): Map<string, LoadSample[]> {
  const fromIso = from.toISOString();
  const toIso = to.toISOString();
  const rows = db.raw
    .prepare(
      `SELECT m.resource_id,
              substr(m.measured_at, 1, ${step === "hour" ? 13 : 15}) AS bucket_key,
              MAX(m.measured_at) AS last_at,
              AVG(m.cpu_percent) AS cpu_avg,
              MAX(m.cpu_percent) AS cpu_max,
              AVG(CASE WHEN m.memory_total_gb > 0
                    THEN MIN(100.0, MAX(0.0, m.memory_used_gb / m.memory_total_gb * 100.0))
                    ELSE 0.0 END) AS memory_percent,
              COUNT(*) AS samples
       FROM measurements m
       JOIN resources r ON r.id = m.resource_id
       WHERE r.kind = 'server' AND m.measured_at >= ? AND m.measured_at <= ?
       GROUP BY m.resource_id, bucket_key
       ORDER BY m.resource_id, bucket_key`,
    )
    .all(fromIso, toIso) as LoadBucketRow[];
  // `last_at` — конец отрезка, начало ключа — его нижняя граница.
  const bucketDisks = db.raw.prepare(
    `SELECT disks, disk_percent, disk_total_gb, disk_free_gb FROM measurements
     WHERE resource_id = ? AND measured_at >= ? AND measured_at >= ? AND measured_at <= ?
     ORDER BY measured_at DESC, id DESC`,
  );

  const result = new Map<string, LoadSample[]>();
  for (const row of rows) {
    const sample: LoadSample = {
      measuredAt: row.last_at,
      cpuPercent: row.cpu_avg,
      cpuMax: row.cpu_max,
      memoryPercent: row.memory_percent,
      samples: row.samples,
      disks: latestKnownDisks(
        bucketDisks.iterate(
          row.resource_id,
          row.bucket_key,
          fromIso,
          row.last_at,
        ) as Iterable<DiskColumnsRow>,
      ),
      diskPercent: 0,
      diskTotalGb: null,
      diskFreeGb: null,
    };
    const list = result.get(row.resource_id);
    if (list) list.push(sample);
    else result.set(row.resource_id, [sample]);
  }
  return result;
}

const DISK_SAMPLE_STEP_MS = 3_600_000;

/**
 * Диски сервера за [from, to]: последний замер каждого часа, где о дисках
 * что-то известно, плюс самый ранний такой замер окна — иначе первый час
 * отрезается до 59 минут и ровно трёхдневное покрытие превращается в меньше
 * трёх дней. Прогноз считается раз в минуту, поэтому вместо чтения всей недели
 * берём по одной строке на час прямо по индексу.
 */
export function listHourlyDiskSamples(
  db: PultDb,
  resourceId: string,
  from: Date,
  to: Date,
): Array<{ at: string; disks: ObservableDisk[] }> {
  const lastInHour = db.raw.prepare(
    `SELECT measured_at, disks, disk_percent, disk_total_gb, disk_free_gb FROM measurements
     WHERE resource_id = ? AND measured_at >= ? AND measured_at < ? AND measured_at <= ?
       AND ${OBSERVABLE_DISKS_SQL}
     ORDER BY measured_at DESC, id DESC
     LIMIT 1`,
  );
  const earliest = db.raw.prepare(
    `SELECT measured_at, disks, disk_percent, disk_total_gb, disk_free_gb FROM measurements
     WHERE resource_id = ? AND measured_at >= ? AND measured_at <= ?
       AND ${OBSERVABLE_DISKS_SQL}
     ORDER BY measured_at ASC, id ASC
     LIMIT 1`,
  );
  const result: Array<{ at: string; disks: ObservableDisk[] }> = [];
  const fromIso = from.toISOString();
  const toIso = to.toISOString();
  const firstHour = Math.floor(from.getTime() / DISK_SAMPLE_STEP_MS) * DISK_SAMPLE_STEP_MS;
  for (let hour = firstHour; hour <= to.getTime(); hour += DISK_SAMPLE_STEP_MS) {
    const row = lastInHour.get(
      resourceId,
      new Date(Math.max(hour, from.getTime())).toISOString(),
      new Date(hour + DISK_SAMPLE_STEP_MS).toISOString(),
      toIso,
    ) as
      | Pick<
          MeasurementRow,
          "measured_at" | "disks" | "disk_percent" | "disk_total_gb" | "disk_free_gb"
        >
      | undefined;
    if (row) result.push({ at: row.measured_at, disks: observableDisks(diskColumns(row)) });
  }
  const first = earliest.get(resourceId, fromIso, toIso) as
    | Pick<
        MeasurementRow,
        "measured_at" | "disks" | "disk_percent" | "disk_total_gb" | "disk_free_gb"
      >
    | undefined;
  if (first && !result.some((item) => item.at === first.measured_at)) {
    result.unshift({ at: first.measured_at, disks: observableDisks(diskColumns(first)) });
  }
  return result;
}

/**
 * Запросы чистки/свёртки замеров вынесены константами: время в базе —
 * канонический ISO UTC (`toUtcIso` при записи), поэтому сравнение строк
 * работает по индексу `measurements_time`, в отличие от `julianday(measured_at)`.
 */
export const PRUNE_MEASUREMENTS_SQL = "DELETE FROM measurements WHERE measured_at < ?";

export const COMPACT_RAW_MEASUREMENTS_SQL = `SELECT * FROM measurements
 WHERE id NOT LIKE 'hour:%'
   AND measured_at < ?
 ORDER BY resource_id, measured_at, id`;

export function pruneMeasurements(db: PultDb, beforeIso: string): number {
  const result = db.raw.prepare(PRUNE_MEASUREMENTS_SQL).run(toUtcIso(beforeIso));
  return Number(result.changes);
}

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const HOUR_ID_PREFIX = "hour:";
const RETENTION_DAYS = 180;

/** Граница хранения закрытых происшествий и отправленных тревог. */
export function retentionCutoff(now: Date): string {
  return new Date(now.getTime() - RETENTION_DAYS * DAY_MS).toISOString();
}

export type MeasurementCompaction = {
  /** Сколько часовых строк получилось из поминутных. */
  rolledUpHours: number;
  /** Сколько строк удалено (старше года + свёрнутые поминутные). */
  deleted: number;
};

export type RetentionCleanup = {
  /** Сколько закрытых происшествий старше 180 дней удалено. */
  incidents: number;
  /** Сколько отправленных тревог старше 180 дней удалено. */
  alerts: number;
};

/**
 * Чистка истории: закрытые происшествия и отправленные тревоги хранятся
 * 180 дней. Открытое происшествие, неотправленную тревогу (pending/failed/
 * skipped), запись, на которую ссылается активное условие (происшествие в
 * ключе условия или начало/эскалация эпизода в `sent_alerts`), и отправленную
 * тревогу оплаты `payment:<id>:<paidUntil>:*` с текущим сроком существующего
 * ресурса (какой бы ни была стадия), не удаляем никогда. Время в базе
 * каноническое UTC, поэтому граница — сравнение строк.
 */
export function pruneRetention(db: PultDb, now: Date): RetentionCleanup {
  const cutoff = retentionCutoff(now);
  const protectedPaymentPrefixes = currentPaymentEventPrefixes(listResources(db));
  const incidents = Number(
    db.raw
      .prepare(
        `DELETE FROM incidents
         WHERE ended_at IS NOT NULL
           AND ended_at < ?
           AND NOT EXISTS (
             SELECT 1 FROM alert_conditions c
             WHERE c.condition_key = 'incident:' || incidents.id
                OR substr(c.condition_key, -length(':incident:' || incidents.id))
                   = ':incident:' || incidents.id
           )`,
      )
      .run(cutoff).changes,
  );
  const alerts = Number(
    db.raw
      .prepare(
        `DELETE FROM sent_alerts
         WHERE status = 'sent'
           AND COALESCE(sent_at, created_at) < ?
           AND NOT EXISTS (
             SELECT 1 FROM json_each(?) p
             WHERE substr(sent_alerts.event_key, 1, length(p.value)) = p.value
           )
           AND NOT EXISTS (
             SELECT 1 FROM alert_conditions c
             WHERE sent_alerts.event_key = 'start:' || c.condition_key || ':' || c.started_at
                OR (
                  substr(
                    sent_alerts.event_key,
                    1,
                    length('change:' || c.condition_key || ':')
                  ) = 'change:' || c.condition_key || ':'
                  AND sent_alerts.created_at >= c.started_at
                )
           )`,
      )
      .run(cutoff, JSON.stringify([...protectedPaymentPrefixes])).changes,
  );
  return { incidents, alerts };
}

function insertHourRollup(db: PultDb, rows: MeasurementRow[], hour: string): void {
  const last = rows[rows.length - 1]!;
  const avg = (pick: (row: MeasurementRow) => number): number =>
    rows.reduce((sum, row) => sum + pick(row), 0) / rows.length;
  const containersValues = rows
    .map((row) => row.containers)
    .filter((value): value is number => value !== null && value !== undefined);
  const containers =
    containersValues.length === 0
      ? null
      : Math.round(
          containersValues.reduce((sum, value) => sum + value, 0) / containersValues.length,
        );
  const failedServices =
    last.failed_services === null
      ? undefined
      : (JSON.parse(last.failed_services) as string[]);
  // Память храним через среднее процентов: объём RAM внутри часа мог
  // поменяться, и отношение средних даёт не тот процент.
  const memoryTotalGb = avg((row) => row.memory_total_gb);
  const memoryPercent = avg((row) =>
    row.memory_total_gb > 0
      ? Math.min(100, Math.max(0, (row.memory_used_gb / row.memory_total_gb) * 100))
      : 0,
  );
  // Список дисков не усредняется: часовая строка хранит последний замер часа.
  const disks =
    last.disks === null || last.disks === undefined
      ? undefined
      : (JSON.parse(last.disks) as Measurement["disks"]);
  insertMeasurement(db, {
    id: `${HOUR_ID_PREFIX}${last.resource_id}:${hour}`,
    resourceId: last.resource_id,
    measuredAt: last.measured_at,
    cpuPercent: avg((row) => row.cpu_percent),
    memoryUsedGb: (memoryTotalGb * memoryPercent) / 100,
    memoryTotalGb,
    diskPercent: avg((row) => row.disk_percent),
    ...(last.cpu_count === null || last.cpu_count === undefined
      ? {}
      : { cpuCount: last.cpu_count }),
    ...(last.disk_total_gb === null || last.disk_total_gb === undefined
      ? {}
      : { diskTotalGb: last.disk_total_gb }),
    ...(last.disk_free_gb === null || last.disk_free_gb === undefined
      ? {}
      : { diskFreeGb: last.disk_free_gb }),
    ...(disks === undefined ? {} : { disks }),
    containers,
    startedAt: last.started_at,
    rebootPending: rows.some((row) => row.reboot_pending !== 0),
    ...(failedServices === undefined ? {} : { failedServices }),
  });
}

/**
 * Хранение замеров: месяц поминутно, год по часам. Старше года — удаляем,
 * поминутные старше месяца сворачиваем в средние за час. Сворачиваем только
 * целые часы (час границы месяца ждёт следующего запуска), поэтому одна и та
 * же строка не пересчитывается и повторный запуск идемпотентен. Заодно чистим
 * закрытые происшествия и отправленные тревоги старше 180 дней.
 */
export function compactMeasurements(db: PultDb, now: Date): MeasurementCompaction {
  const nowMs = now.getTime();
  const yearCutoff = new Date(nowMs - 365 * DAY_MS).toISOString();
  const monthCutoffMs = nowMs - 30 * DAY_MS;
  const monthHourStart = new Date(Math.floor(monthCutoffMs / HOUR_MS) * HOUR_MS).toISOString();

  return withTransaction(db.raw, () => {
    const oldDeleted = Number(
      db.raw.prepare(PRUNE_MEASUREMENTS_SQL).run(yearCutoff).changes,
    );

    const rawRows = db.raw
      .prepare(COMPACT_RAW_MEASUREMENTS_SQL)
      .all(monthHourStart) as MeasurementRow[];

    let rolledUpHours = 0;
    let rawDeleted = 0;
    if (rawRows.length > 0) {
      const groups = new Map<string, MeasurementRow[]>();
      for (const row of rawRows) {
        const hour = toUtcIso(row.measured_at).slice(0, 13);
        const key = `${row.resource_id}\u0000${hour}`;
        const list = groups.get(key);
        if (list) list.push(row);
        else groups.set(key, [row]);
      }

      for (const [key, rows] of groups) {
        const hour = key.slice(key.indexOf("\u0000") + 1);
        insertHourRollup(db, rows, hour);
      }
      rolledUpHours = groups.size;

      rawDeleted = Number(
        db.raw
          .prepare(
            `DELETE FROM measurements
             WHERE id NOT LIKE '${HOUR_ID_PREFIX}%'
               AND measured_at < ?`,
          )
          .run(monthHourStart).changes,
      );
    }

    pruneRetention(db, now);
    return { rolledUpHours, deleted: oldDeleted + rawDeleted };
  });
}

/**
 * Фоновая свёртка без долгой блокировки единственного процесса Пульта:
 * обрабатывает по одной часовой группе в своей короткой транзакции и отдаёт
 * событийный цикл между пачками. Результат тот же, что у `compactMeasurements`,
 * и повторный/прерванный запуск идемпотентен.
 */
export async function compactMeasurementsInBackground(
  db: PultDb,
  now: Date,
  options: { groupsPerYield?: number; yieldFn?: () => Promise<void> } = {},
): Promise<MeasurementCompaction> {
  const groupsPerYield = Math.max(1, options.groupsPerYield ?? 25);
  const yieldFn =
    options.yieldFn ?? (() => new Promise<void>((resolve) => setImmediate(resolve)));
  const nowMs = now.getTime();
  const yearCutoff = new Date(nowMs - 365 * DAY_MS).toISOString();
  const monthHourStart = new Date(
    Math.floor((nowMs - 30 * DAY_MS) / HOUR_MS) * HOUR_MS,
  ).toISOString();

  let deleted = withTransaction(db.raw, () =>
    Number(db.raw.prepare(PRUNE_MEASUREMENTS_SQL).run(yearCutoff).changes),
  );
  let rolledUpHours = 0;
  let sinceYield = 0;

  const resourceIds = (
    db.raw.prepare("SELECT id FROM resources ORDER BY id").all() as Array<{ id: string }>
  ).map((row) => row.id);
  const firstOld = db.raw.prepare(
    `SELECT measured_at FROM measurements
     WHERE resource_id = ? AND measured_at < ? AND id NOT LIKE '${HOUR_ID_PREFIX}%'
     ORDER BY measured_at ASC, id ASC
     LIMIT 1`,
  );
  const hourRows = db.raw.prepare(
    `SELECT * FROM measurements
     WHERE resource_id = ? AND measured_at >= ? AND measured_at < ?
       AND id NOT LIKE '${HOUR_ID_PREFIX}%'
     ORDER BY measured_at ASC, id ASC`,
  );
  const deleteHour = db.raw.prepare(
    `DELETE FROM measurements
     WHERE resource_id = ? AND measured_at >= ? AND measured_at < ?
       AND id NOT LIKE '${HOUR_ID_PREFIX}%'`,
  );

  for (const resourceId of resourceIds) {
    for (;;) {
      const processed = withTransaction(db.raw, () => {
        const first = firstOld.get(resourceId, monthHourStart) as
          | { measured_at?: string }
          | undefined;
        if (!first?.measured_at) return null;
        const hour = toUtcIso(first.measured_at).slice(0, 13);
        const hourStart = `${hour}:00:00.000Z`;
        const nextHour = new Date(Date.parse(hourStart) + HOUR_MS).toISOString();
        const rows = hourRows.all(resourceId, hourStart, nextHour) as MeasurementRow[];
        if (rows.length === 0) return null;
        insertHourRollup(db, rows, hour);
        return Number(deleteHour.run(resourceId, hourStart, nextHour).changes);
      });
      if (processed === null) break;
      rolledUpHours += 1;
      deleted += processed;
      sinceYield += 1;
      if (sinceYield >= groupsPerYield) {
        sinceYield = 0;
        await yieldFn();
      }
    }
  }
  await yieldFn();
  withTransaction(db.raw, () => {
    pruneRetention(db, now);
  });
  return { rolledUpHours, deleted };
}

type CheckRow = {
  id: string;
  kind: string;
  target: string;
  resource_id: string | null;
  last_success_at: string | null;
  last_error_at: string | null;
  last_error: string | null;
  manual: number;
  certificate_expires_at: string | null;
  consecutive_failures: number;
  checked_at: string | null;
};

function rowToCheck(row: CheckRow): Check {
  const check: Record<string, unknown> = {
    id: row.id,
    kind: row.kind,
    target: row.target,
    resourceId: row.resource_id,
    lastSuccessAt: row.last_success_at,
    lastErrorAt: row.last_error_at,
    lastError: row.last_error,
    manual: row.manual !== 0,
  };
  // Необязательные поля появились в v4: пустые не добавляем, чтобы старые
  // записи и их снимки читались одинаково.
  if (row.certificate_expires_at !== null) {
    check.certificateExpiresAt = row.certificate_expires_at;
  }
  if (row.consecutive_failures > 0) {
    check.consecutiveFailures = row.consecutive_failures;
  }
  if (row.checked_at !== null) {
    check.checkedAt = row.checked_at;
  }
  return checkSchema.parse(check);
}

export function upsertCheck(db: PultDb, input: Check): Check {
  const parsed = checkSchema.parse(input);
  const check: Check = {
    ...parsed,
    lastSuccessAt: toUtcIsoOrNull(parsed.lastSuccessAt),
    lastErrorAt: toUtcIsoOrNull(parsed.lastErrorAt),
    ...(parsed.certificateExpiresAt !== undefined && parsed.certificateExpiresAt !== null
      ? { certificateExpiresAt: toUtcIso(parsed.certificateExpiresAt) }
      : {}),
    ...(parsed.checkedAt !== undefined && parsed.checkedAt !== null
      ? { checkedAt: toUtcIso(parsed.checkedAt) }
      : {}),
  };
  db.raw
    .prepare(
      `INSERT INTO checks (
         id, kind, target, resource_id, last_success_at, last_error_at, last_error, manual,
         certificate_expires_at, consecutive_failures, checked_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         kind = excluded.kind,
         target = excluded.target,
         resource_id = excluded.resource_id,
         last_success_at = excluded.last_success_at,
         last_error_at = excluded.last_error_at,
         last_error = excluded.last_error,
         manual = excluded.manual,
         certificate_expires_at = excluded.certificate_expires_at,
         consecutive_failures = excluded.consecutive_failures,
         checked_at = excluded.checked_at`,
    )
    .run(
      check.id,
      check.kind,
      check.target,
      check.resourceId ?? null,
      check.lastSuccessAt,
      check.lastErrorAt,
      check.lastError ?? null,
      check.manual ? 1 : 0,
      check.certificateExpiresAt ?? null,
      check.consecutiveFailures ?? 0,
      check.checkedAt ?? null,
    );
  return check;
}

export function getCheck(db: PultDb, id: string): Check | null {
  const row = db.raw.prepare("SELECT * FROM checks WHERE id = ?").get(id) as CheckRow | undefined;
  return row ? rowToCheck(row) : null;
}

export function deleteCheck(db: PultDb, id: string): boolean {
  return Number(db.raw.prepare("DELETE FROM checks WHERE id = ?").run(id).changes) > 0;
}

/**
 * Перед удалением ресурса: проверки удалить, происшествия закрыть. Внешний ключ
 * лишь обнуляет `resource_id`, и беда удалённого ресурса осталась бы навсегда.
 */
export function retireResourceTelemetry(db: PultDb, resourceId: string, at: string): void {
  db.raw.prepare("DELETE FROM checks WHERE resource_id = ?").run(resourceId);
  db.raw
    .prepare("UPDATE incidents SET ended_at = ? WHERE resource_id = ? AND ended_at IS NULL")
    .run(toUtcIso(at), resourceId);
}

export function listChecks(db: PultDb): Check[] {
  const rows = db.raw.prepare("SELECT * FROM checks ORDER BY kind, target, id").all() as CheckRow[];
  return rows.map(rowToCheck);
}

type ModelLimitRow = {
  resource_id: string;
  window: string;
  fraction: number;
  resets_at: string | null;
  measured_at: string;
};

function rowToModelLimit(row: ModelLimitRow): ModelLimit {
  return modelLimitSchema.parse({
    resourceId: row.resource_id,
    window: row.window,
    fraction: row.fraction,
    resetsAt: row.resets_at,
    measuredAt: row.measured_at,
  });
}

export function upsertModelLimit(db: PultDb, input: ModelLimit): ModelLimit {
  const parsed = modelLimitSchema.parse(input);
  const limit: ModelLimit = {
    ...parsed,
    resetsAt: toUtcIsoOrNull(parsed.resetsAt),
    measuredAt: toUtcIso(parsed.measuredAt),
  };
  db.raw
    .prepare(
      `INSERT INTO model_limits (resource_id, window, fraction, resets_at, measured_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(resource_id, window) DO UPDATE SET
         fraction = excluded.fraction,
         resets_at = excluded.resets_at,
         measured_at = excluded.measured_at
       WHERE julianday(excluded.measured_at) >= julianday(model_limits.measured_at)`,
    )
    .run(limit.resourceId, limit.window, limit.fraction, limit.resetsAt, limit.measuredAt);
  return limit;
}

export function listModelLimits(db: PultDb): ModelLimit[] {
  const rows = db.raw
    .prepare("SELECT * FROM model_limits ORDER BY resource_id, window")
    .all() as ModelLimitRow[];
  return rows.map(rowToModelLimit);
}

/** Удалить у ресурса замеры окон, которых нет в свежем успешном ответе. */
export function deleteModelLimitsExcept(
  db: PultDb,
  resourceId: string,
  keepWindows: readonly string[],
): number {
  const result =
    keepWindows.length === 0
      ? db.raw.prepare("DELETE FROM model_limits WHERE resource_id = ?").run(resourceId)
      : db.raw
          .prepare(
            `DELETE FROM model_limits WHERE resource_id = ? AND window NOT IN (${keepWindows
              .map(() => "?")
              .join(", ")})`,
          )
          .run(resourceId, ...keepWindows);
  return Number(result.changes);
}

type IncidentRow = {
  id: string;
  kind: string;
  title: string;
  resource_id: string | null;
  started_at: string;
  ended_at: string | null;
};

function rowToIncident(row: IncidentRow): Incident {
  return incidentSchema.parse({
    id: row.id,
    kind: row.kind,
    title: row.title,
    resourceId: row.resource_id,
    startedAt: row.started_at,
    endedAt: row.ended_at,
  });
}

export function upsertIncident(db: PultDb, input: Incident): Incident {
  const parsed = incidentSchema.parse(input);
  const incident: Incident = {
    ...parsed,
    startedAt: toUtcIso(parsed.startedAt),
    endedAt: toUtcIsoOrNull(parsed.endedAt),
  };
  db.raw
    .prepare(
      `INSERT INTO incidents (id, kind, title, resource_id, started_at, ended_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         kind = excluded.kind,
         title = excluded.title,
         resource_id = excluded.resource_id,
         started_at = excluded.started_at,
         ended_at = excluded.ended_at`,
    )
    .run(
      incident.id,
      incident.kind,
      incident.title,
      incident.resourceId ?? null,
      incident.startedAt,
      incident.endedAt,
    );
  return incident;
}

/**
 * Происшествия в порядке убывания начала. `since` — граница для `/api/state`:
 * открытые всегда, закрытые не раньше `ended_at >= since` (180 дней хранения).
 * `keepActiveConditionIncidents` оставляет и более старые закрытые происшествия,
 * на которые ссылается активное условие, — иначе тревога не пришлёт конец.
 */
export function listIncidents(
  db: PultDb,
  options: { since?: string; keepActiveConditionIncidents?: boolean } = {},
): Incident[] {
  if (options.since === undefined) {
    const rows = db.raw
      .prepare("SELECT * FROM incidents ORDER BY started_at DESC, id")
      .all() as IncidentRow[];
    return rows.map(rowToIncident);
  }
  const since = toUtcIso(options.since);
  const rows = options.keepActiveConditionIncidents
    ? (db.raw
        .prepare(
          `SELECT * FROM incidents
           WHERE ended_at IS NULL
              OR ended_at >= ?
              OR EXISTS (
                SELECT 1 FROM alert_conditions c
                WHERE c.condition_key = 'incident:' || incidents.id
                   OR substr(c.condition_key, -length(':incident:' || incidents.id))
                      = ':incident:' || incidents.id
              )
           ORDER BY started_at DESC, id`,
        )
        .all(since) as IncidentRow[])
    : (db.raw
        .prepare(
          `SELECT * FROM incidents
           WHERE ended_at IS NULL OR ended_at >= ?
           ORDER BY started_at DESC, id`,
        )
        .all(since) as IncidentRow[]);
  return rows.map(rowToIncident);
}

/** Только открытые происшествия: их читают приём замера и проверка молчания. */
export function listOpenIncidents(db: PultDb): Incident[] {
  const rows = db.raw
    .prepare("SELECT * FROM incidents WHERE ended_at IS NULL ORDER BY started_at DESC, id")
    .all() as IncidentRow[];
  return rows.map(rowToIncident);
}

export function listOpenServerIncidentsForResource(
  db: PultDb,
  resourceId: string,
): Incident[] {
  const rows = db.raw
    .prepare(
      `SELECT * FROM incidents
       WHERE resource_id = ? AND kind = 'server' AND ended_at IS NULL
       ORDER BY started_at DESC, id`,
    )
    .all(resourceId) as IncidentRow[];
  return rows.map(rowToIncident);
}
