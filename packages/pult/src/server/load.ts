import {
  LOAD_RANGES,
  buildLoadPoints,
  loadHistorySchema,
  type DiskForecast,
  type LoadHistory,
  type LoadPoint,
  type LoadRange,
} from "../contract/index.js";
import type { PultDb } from "./db.js";
import { serverDiskForecasts } from "./forecast.js";
import { listResources } from "./resources.repo.js";
import { listLoadSamples } from "./telemetry.repo.js";

/** История нагрузки и прогноз места по всем серверам: только реальные замеры, без нулевых дыр. */
export function loadHistory(db: PultDb, now: Date, range: LoadRange): LoadHistory {
  const from = new Date(now.getTime() - LOAD_RANGES[range].durationMs);
  const samples = listLoadSamples(db, from, now, range === "day" ? "tenMinutes" : "hour");

  const servers: Record<string, LoadPoint[]> = {};
  const forecast: Record<string, DiskForecast[]> = {};
  for (const resource of listResources(db)) {
    if (resource.kind !== "server") continue;
    servers[resource.id] = buildLoadPoints(samples.get(resource.id) ?? [], range, now);
    forecast[resource.id] = [...serverDiskForecasts(db, resource.id, now)]
      .map(([mount, result]) => ({ mount, days: result.known ? result.days : null }))
      .sort((a, b) => (a.mount < b.mount ? -1 : a.mount > b.mount ? 1 : 0));
  }

  return loadHistorySchema.parse({ range, servers, forecast });
}
