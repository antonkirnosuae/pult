import { describe, expect, it } from "vitest";
import { resourceSchema } from "../contract/index.js";
import {
  claimAlert,
  listAlerts,
  markAlertFailed,
  markAlertSent,
  skipAlert,
  upsertActiveCondition,
} from "./alerts.repo.js";
import { openDb } from "./db.js";
import {
  COMPACT_RAW_MEASUREMENTS_SQL,
  PRUNE_MEASUREMENTS_SQL,
  compactMeasurements,
  compactMeasurementsInBackground,
  listIncidents,
  upsertIncident,
} from "./telemetry.repo.js";
import { upsertResource } from "./resources.repo.js";

const NOW = new Date("2026-12-26T12:00:00.000Z");

function server() {
  return resourceSchema.parse({
    id: "srv",
    kind: "server",
    name: "srv",
    price: null,
    currency: null,
    period: "month",
    paidUntil: null,
    payment: "manual",
    ownership: "own",
  });
}

function sentAlert(db: ReturnType<typeof openDb>, eventKey: string, at: string): void {
  claimAlert(db, {
    eventKey,
    kind: "payment",
    resourceId: "srv",
    createdAt: at,
  });
  expect(markAlertSent(db, eventKey, at)).toBe(true);
}

describe("server/retention: чистка происшествий и тревог", () => {
  it("удаляет закрытые происшествия и отправленные тревоги старше 180 дней, оставляя открытые, неотправленные и записи активных условий", () => {
    const db = openDb(":memory:");
    upsertResource(db, server());
    const baseIncident = {
      kind: "site" as const,
      title: "Сайт не отвечает",
      resourceId: "srv",
    };
    upsertIncident(db, {
      ...baseIncident,
      id: "inc-closed-old",
      startedAt: "2026-01-01T00:00:00.000Z",
      endedAt: "2026-01-02T00:00:00.000Z",
    });
    upsertIncident(db, {
      ...baseIncident,
      id: "inc-open-old",
      startedAt: "2025-01-01T00:00:00.000Z",
      endedAt: null,
    });
    upsertIncident(db, {
      ...baseIncident,
      id: "inc-closed-fresh",
      startedAt: "2026-12-01T00:00:00.000Z",
      endedAt: "2026-12-20T00:00:00.000Z",
    });
    upsertIncident(db, {
      ...baseIncident,
      id: "inc-active-ref",
      startedAt: "2026-01-01T00:00:00.000Z",
      endedAt: "2026-01-02T00:00:00.000Z",
    });
    upsertActiveCondition(db, {
      conditionKey: "site:incident:inc-active-ref",
      kind: "site",
      resourceId: "srv",
      startedAt: "2026-01-01T00:00:00.000Z",
      announced: true,
      level: "error",
    });
    upsertActiveCondition(db, {
      conditionKey: "server:srv",
      kind: "server",
      resourceId: "srv",
      startedAt: "2026-01-01T00:00:00.000Z",
      announced: true,
      level: "error",
    });

    sentAlert(db, "sent-old", "2026-01-01T00:00:00.000Z");
    sentAlert(db, "sent-fresh", "2026-12-20T00:00:00.000Z");
    sentAlert(db, "start:server:srv:2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z");
    sentAlert(db, "change:server:srv:2026-02-01T00:00:00.000Z:warn", "2026-02-01T00:00:00.000Z");

    claimAlert(db, {
      eventKey: "pending-old",
      kind: "payment",
      resourceId: "srv",
      createdAt: "2025-01-01T00:00:00.000Z",
    });
    claimAlert(db, {
      eventKey: "failed-old",
      kind: "payment",
      resourceId: "srv",
      createdAt: "2025-01-01T00:00:00.000Z",
    });
    markAlertFailed(db, "failed-old", "вебхук недоступен");
    claimAlert(db, {
      eventKey: "skipped-old",
      kind: "payment",
      resourceId: "srv",
      createdAt: "2025-01-01T00:00:00.000Z",
    });
    skipAlert(db, "skipped-old");

    expect(compactMeasurements(db, NOW)).toEqual({ rolledUpHours: 0, deleted: 0 });

    expect(new Set(listIncidents(db).map((incident) => incident.id))).toEqual(
      new Set(["inc-open-old", "inc-closed-fresh", "inc-active-ref"]),
    );
    expect(new Set(listAlerts(db, 1000).map((alert) => alert.eventKey))).toEqual(
      new Set([
        "sent-fresh",
        "start:server:srv:2026-01-01T00:00:00.000Z",
        "change:server:srv:2026-02-01T00:00:00.000Z:warn",
        "pending-old",
        "failed-old",
        "skipped-old",
      ]),
    );
    db.close();
  });

  it("отправленные тревоги оплаты живут, пока срок у ресурса текущий; устаревшие ключи оплат чистятся", () => {
    const db = openDb(":memory:");
    upsertResource(db, { ...server(), paidUntil: "2026-01-01" });
    upsertResource(db, {
      ...server(),
      id: "paid-up",
      paidUntil: "2027-01-01",
    });
    upsertResource(db, {
      ...server(),
      id: "due-today",
      paidUntil: "2026-12-26",
    });
    sentAlert(db, "payment:srv:2026-01-01:overdue", "2026-01-01T00:00:00.000Z");
    sentAlert(db, "payment:paid-up:2027-01-01:threshold", "2026-01-01T00:00:00.000Z");
    sentAlert(db, "payment:due-today:2026-12-26:due", "2026-01-01T00:00:00.000Z");
    sentAlert(db, "payment:srv:2026-01-01:threshold", "2026-01-01T00:00:00.000Z");
    sentAlert(db, "payment:srv:2025-01-01:overdue", "2026-01-01T00:00:00.000Z");
    sentAlert(db, "payment:paid-up:2026-01-01:overdue", "2026-01-01T00:00:00.000Z");
    sentAlert(db, "payment:gone:2026-01-01:overdue", "2026-01-01T00:00:00.000Z");

    compactMeasurements(db, NOW);

    expect(new Set(listAlerts(db, 1000).map((alert) => alert.eventKey))).toEqual(
      new Set([
        "payment:srv:2026-01-01:overdue",
        "payment:srv:2026-01-01:threshold",
        "payment:paid-up:2027-01-01:threshold",
        "payment:due-today:2026-12-26:due",
      ]),
    );
    db.close();
  });

  it("EXPLAIN QUERY PLAN запроса свёртки идёт по индексу, а не SCAN measurements", () => {
    const db = openDb(":memory:");
    const plan = db.raw
      .prepare(`EXPLAIN QUERY PLAN ${COMPACT_RAW_MEASUREMENTS_SQL}`)
      .all("2026-01-01T00:00:00.000Z") as Array<{ detail: string }>;
    const details = plan.map((row) => row.detail).join("\n");
    expect(details).toMatch(/SEARCH measurements USING (COVERING )?INDEX/);
    expect(details).not.toMatch(/SCAN measurements/);

    const deletePlan = db.raw
      .prepare(`EXPLAIN QUERY PLAN ${PRUNE_MEASUREMENTS_SQL}`)
      .all("2026-01-01T00:00:00.000Z") as Array<{ detail: string }>;
    const deleteDetails = deletePlan.map((row) => row.detail).join("\n");
    expect(deleteDetails).toMatch(/SEARCH measurements USING (COVERING )?INDEX/);
    expect(deleteDetails).not.toMatch(/SCAN measurements/);
    db.close();
  });

  it("фоновая свёртка отдаёт цикл между пачками и даёт тот же результат", async () => {
    const db = openDb(":memory:");
    upsertResource(db, server());
    const old = new Date("2026-10-22T10:00:00.000Z");
    for (let i = 0; i < 2; i += 1) {
      db.raw
        .prepare(
          `INSERT INTO measurements (
             id, resource_id, measured_at, cpu_percent, memory_used_gb, memory_total_gb,
             disk_percent, containers, started_at, reboot_pending
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          `raw-${i}`,
          "srv",
          new Date(old.getTime() + i * 60 * 60_000).toISOString(),
          10 + i * 10,
          1,
          2,
          50,
          1,
          "2026-10-01T00:00:00.000Z",
          0,
        );
    }
    let yields = 0;
    const result = await compactMeasurementsInBackground(db, NOW, {
      groupsPerYield: 1,
      yieldFn: async () => {
        yields += 1;
      },
    });
    expect(result).toEqual({ rolledUpHours: 2, deleted: 2 });
    expect(yields).toBeGreaterThanOrEqual(2);
    const ids = (
      db.raw.prepare("SELECT id FROM measurements ORDER BY id").all() as Array<{ id: string }>
    ).map((row) => row.id);
    expect(ids).toEqual(["hour:srv:2026-10-22T10", "hour:srv:2026-10-22T11"]);
    db.close();
  });

  it("/api/alerts отдаёт последние 200 тревог, а не всю историю", () => {
    const db = openDb(":memory:");
    upsertResource(db, server());
    const base = Date.parse("2026-12-26T00:00:00.000Z");
    for (let i = 0; i < 205; i += 1) {
      claimAlert(db, {
        eventKey: `event-${i}`,
        kind: "payment",
        resourceId: "srv",
        createdAt: new Date(base + i * 1000).toISOString(),
      });
    }
    const alerts = listAlerts(db);
    expect(alerts).toHaveLength(200);
    expect(alerts[0]?.eventKey).toBe("event-5");
    expect(alerts[alerts.length - 1]?.eventKey).toBe("event-204");
    db.close();
  });
});
