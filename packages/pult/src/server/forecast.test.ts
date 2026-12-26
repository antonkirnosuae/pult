import { describe, expect, it } from "vitest";
import { resourceSchema } from "../contract/index.js";
import { openDb } from "./db.js";
import { serverDiskForecasts } from "./forecast.js";
import { upsertResource } from "./resources.repo.js";
import { insertMeasurement } from "./telemetry.repo.js";

function dbWithServer() {
  const db = openDb(":memory:");
  upsertResource(
    db,
    resourceSchema.parse({
      id: "srv",
      kind: "server",
      name: "srv",
      price: null,
      currency: null,
      period: "month",
      paidUntil: null,
      payment: "manual",
      ownership: "own",
      projectIds: [],
    }),
  );
  return db;
}

describe("server/forecast прогноз дисков по базе", () => {
  it("ровно три дня замеров с шагом меньше часа считаются полным покрытием", () => {
    const db = dbWithServer();
    const now = new Date("2026-11-18T10:30:00.000Z");
    const spanMs = 3 * 86_400_000;
    const stepMs = 10 * 60_000;
    for (let elapsed = 0; elapsed <= spanMs; elapsed += stepMs) {
      const measuredAt = new Date(now.getTime() - spanMs + elapsed);
      const used = 75 + (9 * elapsed) / spanMs; // 75 → 84 ГБ, ровно 3 ГБ/день
      insertMeasurement(db, {
        id: `m-${elapsed}`,
        resourceId: "srv",
        measuredAt: measuredAt.toISOString(),
        cpuPercent: 4,
        memoryUsedGb: 5.7,
        memoryTotalGb: 11.6,
        diskPercent: used,
        disks: [{ mount: "/", totalGb: 100, freeGb: 100 - used, percent: used }],
        startedAt: "2026-11-01T00:00:00.000Z",
        rebootPending: false,
      });
    }
    // Свободно 16 ГБ при 3 ГБ/день → 5 полных дней. Старая часовая выборка
    // отрезала первый час и считала покрытие меньше трёх дней.
    expect(serverDiskForecasts(db, "srv", now).get("/")).toEqual({ known: true, days: 5 });
    db.close();
  });
});
