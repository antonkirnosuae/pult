import { z } from "zod";
import { isoDateTime, type Measurement } from "./schema.js";

/** История нагрузки: сутки по 10 минут, неделя по часу, месяц по 6 часов. */
export const loadRangeSchema = z.enum(["day", "week", "month"]);
export type LoadRange = z.infer<typeof loadRangeSchema>;

export const loadPointSchema = z.object({
  at: isoDateTime,
  cpuAvg: z.number().finite().min(0).max(100),
  cpuMax: z.number().finite().min(0).max(100),
  memoryPercent: z.number().finite().min(0).max(100),
  disks: z.array(
    z.object({
      mount: z.string().min(1),
      percent: z.number().finite().min(0).max(100),
    }),
  ),
});
export type LoadPoint = z.infer<typeof loadPointSchema>;

export const diskForecastSchema = z.object({
  mount: z.string().min(1),
  /** На сколько полных дней хватит места; `null` — не убывает, хватит надолго или мало данных. */
  days: z.number().int().min(0).nullable(),
});
export type DiskForecast = z.infer<typeof diskForecastSchema>;

export const loadHistorySchema = z.object({
  range: loadRangeSchema,
  /** Точки по каждому серверу; сервер без замеров — пустой список. */
  servers: z.record(z.string(), z.array(loadPointSchema)),
  /** Прогноз по дискам каждого сервера; от выбранного отрезка не зависит. */
  forecast: z.record(z.string(), z.array(diskForecastSchema)),
});
export type LoadHistory = z.infer<typeof loadHistorySchema>;

const DAY_MS = 86_400_000;
const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;

export const LOAD_RANGES: Record<LoadRange, { durationMs: number; bucketMs: number }> = {
  day: { durationMs: DAY_MS, bucketMs: 10 * MINUTE_MS },
  week: { durationMs: 7 * DAY_MS, bucketMs: HOUR_MS },
  month: { durationMs: 30 * DAY_MS, bucketMs: 6 * HOUR_MS },
};

export type ObservableDisk = {
  mount: string;
  percent: number;
  totalGb: number | null;
  freeGb: number | null;
};

/**
 * Диски, про которые в замере есть настоящее значение процента.
 * `disks: null` — о дисках ничего не известно; `percent: null` у диска — он не
 * ответил; старые поля с `diskPercent = 0` при этом — не «ноль процентов», а
 * отсутствие данных. Такие диски в историю, прогноз и тревоги не берём.
 */
export function observableDisks(
  measurement: Pick<
    Measurement,
    "disks" | "diskPercent" | "diskTotalGb" | "diskFreeGb"
  >,
): ObservableDisk[] {
  if (measurement.disks === null) return [];
  const disks = measurement.disks ?? [];
  const result: ObservableDisk[] = [];
  // Список без корня (в т.ч. `disks: []` от зонда, когда `df /` ответил, а
  // общий `df` нет) — корень берём из старых полей, как `measurementDisks`.
  // Ноль — маркер «данных о диске не было», а не настоящая занятость.
  if (!disks.some((disk) => disk.mount === "/") && measurement.diskPercent > 0) {
    result.push({
      mount: "/",
      percent: measurement.diskPercent,
      totalGb: measurement.diskTotalGb ?? null,
      freeGb: measurement.diskFreeGb ?? null,
    });
  }
  for (const disk of disks) {
    if (disk.percent === null) continue;
    result.push({
      mount: disk.mount,
      percent: disk.percent,
      totalGb:
        disk.totalGb ?? (disk.mount === "/" ? (measurement.diskTotalGb ?? null) : null),
      freeGb:
        disk.freeGb ?? (disk.mount === "/" ? (measurement.diskFreeGb ?? null) : null),
    });
  }
  return result;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(100, Math.max(0, value));
}

export function measurementMemoryPercent(
  measurement: Pick<Measurement, "memoryUsedGb" | "memoryTotalGb">,
): number {
  if (measurement.memoryTotalGb <= 0) return 0;
  return clampPercent((measurement.memoryUsedGb / measurement.memoryTotalGb) * 100);
}

/**
 * Один замер либо несколько, уже свёрнутых базой: тогда проценты и память —
 * средние, `cpuMax` — пик, `samples` — сколько замеров внутри.
 */
export type LoadSample = Pick<
  Measurement,
  "measuredAt" | "cpuPercent" | "disks" | "diskPercent" | "diskTotalGb" | "diskFreeGb"
> & {
  memoryUsedGb?: number;
  memoryTotalGb?: number;
  /** Средний процент памяти по замерам отрезка (0..100). */
  memoryPercent?: number;
  cpuMax?: number;
  samples?: number;
};

function sampleMemoryPercent(sample: LoadSample): number {
  if (sample.memoryPercent !== undefined) return clampPercent(sample.memoryPercent);
  if (sample.memoryUsedGb === undefined || sample.memoryTotalGb === undefined) return 0;
  return measurementMemoryPercent({
    memoryUsedGb: sample.memoryUsedGb,
    memoryTotalGb: sample.memoryTotalGb,
  });
}

type Bucket = {
  start: number;
  cpuSum: number;
  cpuMax: number;
  memorySum: number;
  count: number;
  disks: Map<string, number>;
};

/**
 * Точки истории по замерам одного сервера. Замеры вне окна [now − range, now]
 * отбрасываем; пустой бакет не создаётся — дыру нулями не заполняем.
 */
export function buildLoadPoints(
  measurements: readonly LoadSample[],
  range: LoadRange,
  now: Date,
): LoadPoint[] {
  const { durationMs, bucketMs } = LOAD_RANGES[range];
  const nowTime = now.getTime();
  const since = nowTime - durationMs;
  const buckets = new Map<number, Bucket>();

  const ordered = measurements
    .map((measurement) => ({
      measurement,
      time: Date.parse(measurement.measuredAt),
    }))
    .filter(
      ({ time }) => Number.isFinite(time) && time >= since && time <= nowTime,
    )
    .sort((a, b) => a.time - b.time);

  for (const { measurement, time } of ordered) {
    const start = Math.floor(time / bucketMs) * bucketMs;
    let bucket = buckets.get(start);
    if (!bucket) {
      bucket = {
        start,
        cpuSum: 0,
        cpuMax: 0,
        memorySum: 0,
        count: 0,
        disks: new Map(),
      };
      buckets.set(start, bucket);
    }
    const samples = measurement.samples ?? 1;
    bucket.cpuSum += clampPercent(measurement.cpuPercent) * samples;
    bucket.cpuMax = Math.max(
      bucket.cpuMax,
      clampPercent(measurement.cpuMax ?? measurement.cpuPercent),
    );
    bucket.memorySum += sampleMemoryPercent(measurement) * samples;
    bucket.count += samples;
    for (const disk of observableDisks(measurement)) {
      bucket.disks.set(disk.mount, disk.percent);
    }
  }

  return [...buckets.values()]
    .sort((a, b) => a.start - b.start)
    .map((bucket) => ({
      at: new Date(bucket.start).toISOString(),
      cpuAvg: round2(bucket.cpuSum / bucket.count),
      cpuMax: round2(bucket.cpuMax),
      memoryPercent: round2(bucket.memorySum / bucket.count),
      disks: [...bucket.disks.entries()]
        .map(([mount, percent]) => ({ mount, percent: round2(percent) }))
        .sort((a, b) => (a.mount < b.mount ? -1 : a.mount > b.mount ? 1 : 0)),
    }));
}
