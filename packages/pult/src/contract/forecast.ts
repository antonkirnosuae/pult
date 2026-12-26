/**
 * Прогноз заполнения диска: прямая по занятым гигабайтам за последние 7 дней.
 * Ответ — число полных дней до 100 %. Считаем только при покрытии не меньше
 * трёх дней и положительном росте занятого места; больше 60 дней или нет
 * данных — `null`.
 */
export type DiskForecastSample = {
  at: string;
  usedGb: number;
  totalGb: number;
};

const DAY_MS = 86_400_000;
export const DISK_FORECAST_WINDOW_DAYS = 7;
export const DISK_FORECAST_MIN_COVERAGE_DAYS = 3;
export const DISK_FORECAST_MAX_DAYS = 60;

type Point = { x: number; y: number };

export function forecastDiskDays(
  samples: readonly DiskForecastSample[],
  now: Date,
): number | null {
  const nowTime = now.getTime();
  if (!Number.isFinite(nowTime)) return null;
  const windowStart = nowTime - DISK_FORECAST_WINDOW_DAYS * DAY_MS;

  const points: Point[] = [];
  let latestTime = -Infinity;
  let latestTotal = 0;
  for (const sample of samples) {
    const time = Date.parse(sample.at);
    if (!Number.isFinite(time) || time > nowTime || time < windowStart) continue;
    if (!Number.isFinite(sample.usedGb) || !Number.isFinite(sample.totalGb)) continue;
    if (sample.totalGb <= 0 || sample.usedGb < 0) continue;
    const x = (time - nowTime) / DAY_MS;
    points.push({ x, y: sample.usedGb });
    if (time >= latestTime) {
      latestTime = time;
      latestTotal = sample.totalGb;
    }
  }
  if (points.length < 2) return null;

  let minTime = Infinity;
  let maxTime = -Infinity;
  for (const point of points) {
    const time = point.x * DAY_MS + nowTime;
    if (time < minTime) minTime = time;
    if (time > maxTime) maxTime = time;
  }
  if (maxTime - minTime < DISK_FORECAST_MIN_COVERAGE_DAYS * DAY_MS) return null;

  const n = points.length;
  let meanX = 0;
  let meanY = 0;
  for (const point of points) {
    meanX += point.x;
    meanY += point.y;
  }
  meanX /= n;
  meanY /= n;

  let numerator = 0;
  let denominator = 0;
  for (const point of points) {
    const dx = point.x - meanX;
    numerator += dx * (point.y - meanY);
    denominator += dx * dx;
  }
  if (denominator <= 0) return null;
  const slope = numerator / denominator; // ГБ в день
  if (!Number.isFinite(slope) || slope <= 0) return null;

  // Прямая в точке «сейчас»: x = 0.
  const usedNow = meanY - slope * meanX;
  if (!Number.isFinite(usedNow)) return null;
  const remaining = latestTotal - usedNow;
  if (remaining <= 0) return 0;
  const days = remaining / slope;
  if (!Number.isFinite(days)) return null;
  const fullDays = Math.floor(days + 1e-9);
  if (fullDays > DISK_FORECAST_MAX_DAYS) return null;
  return fullDays;
}
