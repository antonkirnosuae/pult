import {
  DISK_FORECAST_MIN_COVERAGE_DAYS,
  DISK_FORECAST_WINDOW_DAYS,
  forecastDiskDays,
  type DiskForecastSample,
} from "../contract/index.js";
import type { PultDb } from "./db.js";
import { listHourlyDiskSamples } from "./telemetry.repo.js";

const DAY_MS = 86_400_000;
/** Прогнозу нельзя верить, если внутри 7 дней был пробел больше двух суток. */
const MAX_GAP_MS = 2 * DAY_MS;

/**
 * `known: false` — данных мало (меньше трёх дней или дыра больше двух суток):
 * тревогу по ним не включают и не снимают. `days: null` при `known: true` —
 * место не убывает или хватит больше чем на 60 дней.
 */
export type DiskForecastResult = { known: false } | { known: true; days: number | null };

function samplesCovered(samples: readonly DiskForecastSample[]): boolean {
  const times = samples.map((sample) => Date.parse(sample.at)).sort((a, b) => a - b);
  if (times.length < 2) return false;
  if (times[times.length - 1]! - times[0]! < DISK_FORECAST_MIN_COVERAGE_DAYS * DAY_MS) return false;
  for (let index = 1; index < times.length; index += 1) {
    if (times[index]! - times[index - 1]! > MAX_GAP_MS) return false;
  }
  return true;
}

/** Прогноз по каждому диску сервера; ключ — точка монтирования. */
export function serverDiskForecasts(
  db: PultDb,
  resourceId: string,
  now: Date,
): Map<string, DiskForecastResult> {
  const from = new Date(now.getTime() - DISK_FORECAST_WINDOW_DAYS * DAY_MS);
  const byMount = new Map<string, DiskForecastSample[]>();
  for (const { at, disks } of listHourlyDiskSamples(db, resourceId, from, now)) {
    for (const disk of disks) {
      if (disk.totalGb === null || disk.totalGb <= 0) continue;
      const usedGb =
        disk.freeGb !== null
          ? Math.max(0, disk.totalGb - disk.freeGb)
          : (disk.totalGb * disk.percent) / 100;
      const sample = { at, usedGb, totalGb: disk.totalGb };
      const list = byMount.get(disk.mount);
      if (list) list.push(sample);
      else byMount.set(disk.mount, [sample]);
    }
  }
  const result = new Map<string, DiskForecastResult>();
  for (const [mount, samples] of byMount) {
    result.set(
      mount,
      samplesCovered(samples)
        ? { known: true, days: forecastDiskDays(samples, now) }
        : { known: false },
    );
  }
  return result;
}
