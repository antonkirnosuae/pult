import { describe, expect, it } from "vitest";
import {
  measurementSchema,
  resourceSchema,
  resourceStatus,
  rows,
  settingsSchema,
  type Measurement,
  type Resource,
} from "../contract/index.js";
import { upsertActiveCondition } from "./alerts.repo.js";
import { openDb } from "./app.js";
import { upsertResource } from "./resources.repo.js";
import { getState } from "./state.js";
import { insertMeasurement, upsertIncident } from "./telemetry.repo.js";

const NOW = new Date("2026-11-18T10:00:00.000Z");

function server(): Resource {
  return resourceSchema.parse({
    id: "srv",
    kind: "server",
    name: "srv",
    price: 1000,
    currency: "RUB",
    period: "month",
    paidUntil: "2026-12-28",
    payment: "auto",
    ownership: "own",
  });
}

function measurement(
  id: string,
  measuredAt: string,
  diskPercent: number,
  disks: Measurement["disks"],
): Measurement {
  return measurementSchema.parse({
    id,
    resourceId: "srv",
    measuredAt,
    cpuPercent: 5,
    memoryUsedGb: 1,
    memoryTotalGb: 2,
    diskPercent,
    disks,
    startedAt: "2026-11-01T00:00:00.000Z",
    rebootPending: false,
  });
}

describe("server/state: последние известные диски в реальном /api/state", () => {
  it("percent:null у /mnt/backup сохраняет строку 91 % и жёлтый сервер по getState", () => {
    const db = openDb(":memory:");
    upsertResource(db, server());
    const settings = settingsSchema.parse({});
    insertMeasurement(
      db,
      measurement("m1", "2026-11-18T09:58:00.000Z", 50, [
        { mount: "/", totalGb: 120, freeGb: 60, percent: 50 },
        { mount: "/mnt/backup", totalGb: 100, freeGb: 9, percent: 91 },
      ]),
    );
    insertMeasurement(
      db,
      measurement("m2", "2026-11-18T09:59:00.000Z", 50, [
        { mount: "/", totalGb: 120, freeGb: 60, percent: 50 },
        { mount: "/mnt/backup", totalGb: null, freeGb: null, percent: null },
      ]),
    );

    const state = getState(db, NOW, []);
    // Последний замер не подменяется: unknown-маркер остаётся для тревог.
    expect(state.measurements.find((item) => item.id === "m2")?.disks).toContainEqual({
      mount: "/mnt/backup",
      totalGb: null,
      freeGb: null,
      percent: null,
    });

    const diskRows = rows(state, settings, NOW).filter((row) => row.kind === "disk");
    expect(diskRows).toHaveLength(1);
    expect(diskRows[0]).toMatchObject({
      id: "disk:srv:/mnt/backup",
      status: "yellow",
      section: "bad",
    });
    expect(diskRows[0]?.label).toContain("/mnt/backup");
    expect(diskRows[0]?.label).toContain("91");
    expect(resourceStatus(server(), state, settings, NOW)).toBe("yellow");

    // Повторный неопросившийся замер тоже не теряет последнее известное.
    insertMeasurement(
      db,
      measurement("m3", "2026-11-18T10:00:00.000Z", 50, [
        { mount: "/", totalGb: 120, freeGb: 60, percent: 50 },
        { mount: "/mnt/backup", totalGb: null, freeGb: null, percent: null },
      ]),
    );
    const later = new Date("2026-11-18T10:01:00.000Z");
    const repeated = getState(db, later, []);
    const repeatedRows = rows(repeated, settings, later).filter((row) => row.kind === "disk");
    expect(repeatedRows).toHaveLength(1);
    expect(repeatedRows[0]?.label).toContain("91");

    // Диск пропал из списка — размонтирован, строка и желтизна уходят.
    insertMeasurement(
      db,
      measurement("m4", "2026-11-18T10:01:00.000Z", 50, [
        { mount: "/", totalGb: 120, freeGb: 60, percent: 50 },
      ]),
    );
    const afterUnmount = getState(db, new Date("2026-11-18T10:02:00.000Z"), []);
    expect(rows(afterUnmount, settings, new Date("2026-11-18T10:02:00.000Z")).filter((row) => row.kind === "disk")).toEqual([]);
    expect(resourceStatus(server(), afterUnmount, settings, new Date("2026-11-18T10:02:00.000Z"))).toBe("green");
    db.close();
  });

  it("disks:null сохраняет последний известный корневой диск 91 % по getState", () => {
    const db = openDb(":memory:");
    upsertResource(db, server());
    const settings = settingsSchema.parse({});
    insertMeasurement(
      db,
      measurement("m1", "2026-11-18T09:58:00.000Z", 91, [
        { mount: "/", totalGb: 100, freeGb: 9, percent: 91 },
      ]),
    );
    insertMeasurement(db, measurement("m2", "2026-11-18T09:59:00.000Z", 0, null));

    const state = getState(db, NOW, []);
    expect(state.measurements.find((item) => item.id === "m2")?.disks).toBeNull();
    const diskRows = rows(state, settings, NOW).filter((row) => row.kind === "disk");
    expect(diskRows).toHaveLength(1);
    expect(diskRows[0]).toMatchObject({
      id: "disk:srv",
      status: "yellow",
      section: "bad",
    });
    expect(diskRows[0]?.label).toContain("91");
    expect(resourceStatus(server(), state, settings, NOW)).toBe("yellow");
    db.close();
  });

  it("значение диска старше недели не тянется, а свежее в пределах недели находится", () => {
    const unknown: Measurement["disks"] = [
      { mount: "/", totalGb: 120, freeGb: 60, percent: 50 },
      { mount: "/mnt/backup", totalGb: null, freeGb: null, percent: null },
    ];
    const known: Measurement["disks"] = [
      { mount: "/", totalGb: 120, freeGb: 60, percent: 50 },
      { mount: "/mnt/backup", totalGb: 100, freeGb: 9, percent: 91 },
    ];
    const diskRows = (knownAt: string) => {
      const db = openDb(":memory:");
      upsertResource(db, server());
      insertMeasurement(db, measurement("known", knownAt, 50, known));
      insertMeasurement(db, measurement("gap", "2026-11-17T09:59:00.000Z", 50, unknown));
      insertMeasurement(db, measurement("last", "2026-11-18T09:59:00.000Z", 50, unknown));
      const state = getState(db, NOW, []);
      db.close();
      return {
        ids: state.measurements.map((item) => item.id),
        rows: rows(state, settingsSchema.parse({}), NOW).filter((row) => row.kind === "disk"),
      };
    };

    const recent = diskRows("2026-11-12T10:00:00.000Z");
    expect(recent.ids).toEqual(["known", "last"]);
    expect(recent.rows).toHaveLength(1);

    const stale = diskRows("2026-11-10T10:00:00.000Z");
    expect(stale.ids).toEqual(["last"]);
    expect(stale.rows).toEqual([]);
  });
});

describe("server/state: окно происшествий", () => {
  it("/api/state отдаёт открытые и закрытые за 180 дней, включая происшествия под активным условием", () => {
    const db = openDb(":memory:");
    upsertResource(db, server());
    const base = {
      kind: "site" as const,
      title: "Сайт не отвечает",
      resourceId: "srv",
    };
    upsertIncident(db, {
      ...base,
      id: "open-old",
      startedAt: "2026-01-01T00:00:00.000Z",
      endedAt: null,
    });
    upsertIncident(db, {
      ...base,
      id: "closed-recent",
      startedAt: "2026-11-10T00:00:00.000Z",
      endedAt: "2026-11-15T00:00:00.000Z",
    });
    // NOW = 2026-11-18, граница 180 дней — 2026-05-22.
    upsertIncident(db, {
      ...base,
      id: "closed-within-180",
      startedAt: "2026-09-01T00:00:00.000Z",
      endedAt: "2026-09-02T00:00:00.000Z",
    });
    upsertIncident(db, {
      ...base,
      id: "closed-beyond-180",
      startedAt: "2026-05-01T00:00:00.000Z",
      endedAt: "2026-05-02T00:00:00.000Z",
    });
    upsertIncident(db, {
      ...base,
      id: "closed-protected",
      startedAt: "2026-05-03T00:00:00.000Z",
      endedAt: "2026-05-04T00:00:00.000Z",
    });
    upsertActiveCondition(db, {
      conditionKey: "site:incident:closed-protected",
      kind: "site",
      resourceId: "srv",
      startedAt: "2026-05-03T00:00:00.000Z",
      announced: true,
      level: "error",
    });

    const state = getState(db, NOW, []);
    expect(new Set(state.incidents.map((incident) => incident.id))).toEqual(
      new Set(["open-old", "closed-recent", "closed-within-180", "closed-protected"]),
    );
    db.close();
  });
});
