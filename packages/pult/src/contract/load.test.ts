import { describe, expect, it } from "vitest";
import { measurementSchema, type Measurement } from "./schema.js";
import { buildLoadPoints, observableDisks } from "./load.js";

const NOW = new Date("2026-11-18T10:00:00.000Z");

function m(
  measuredAt: string,
  overrides: Partial<Measurement> = {},
): Measurement {
  return measurementSchema.parse({
    id: `m-${measuredAt}-${Math.random()}`,
    resourceId: "srv",
    measuredAt,
    cpuPercent: 10,
    memoryUsedGb: 5,
    memoryTotalGb: 10,
    diskPercent: 40,
    startedAt: "2026-11-01T00:00:00.000Z",
    rebootPending: false,
    ...overrides,
  });
}

describe("contract/load: агрегация истории нагрузки", () => {
  it("сутки по 10 минут: среднее/максимум CPU, память, последний процент диска; дыра не заполняется", () => {
    const points = buildLoadPoints(
      [
        m("2026-11-18T09:55:00.000Z", {
          cpuPercent: 10,
          memoryUsedGb: 5,
          disks: [{ mount: "/", totalGb: 100, freeGb: 60, percent: 40 }],
        }),
        m("2026-11-18T09:57:00.000Z", {
          cpuPercent: 30,
          memoryUsedGb: 7,
          disks: [
            { mount: "/", totalGb: 100, freeGb: 40, percent: 60 },
            { mount: "/mnt/backup", totalGb: 100, freeGb: 10, percent: 90 },
          ],
        }),
        m("2026-11-18T08:00:00.000Z", { cpuPercent: 50 }),
      ],
      "day",
      NOW,
    );
    expect(points.map((point) => point.at)).toEqual([
      "2026-11-18T08:00:00.000Z",
      "2026-11-18T09:50:00.000Z",
    ]);
    expect(points[1]).toEqual({
      at: "2026-11-18T09:50:00.000Z",
      cpuAvg: 20,
      cpuMax: 30,
      memoryPercent: 60,
      disks: [
        { mount: "/", percent: 60 },
        { mount: "/mnt/backup", percent: 90 },
      ],
    });
    // Пропущенных 10-минутных отрезков в ответе нет — нулями не доливаем.
    expect(points.some((point) => point.at === "2026-11-18T08:10:00.000Z")).toBe(false);
  });

  it("неделя по часу, месяц по 6 часов; замеры вне окна и будущие отбрасываются", () => {
    const now = new Date("2026-11-18T11:00:00.000Z");
    const measurements = [
      m("2026-11-18T10:01:00.000Z", { cpuPercent: 10 }),
      m("2026-11-18T10:45:00.000Z", { cpuPercent: 20 }),
      m("2026-11-05T00:10:00.000Z", { cpuPercent: 30 }),
      m("2026-11-05T05:50:00.000Z", { cpuPercent: 40 }),
      m("2026-11-18T11:00:01.000Z", { cpuPercent: 99 }), // будущее
    ];
    const week = buildLoadPoints(measurements, "week", now);
    expect(week.map((point) => point.at)).toEqual(["2026-11-18T10:00:00.000Z"]);
    expect(week[0]).toMatchObject({ cpuAvg: 15, cpuMax: 20 });

    const month = buildLoadPoints(measurements, "month", now);
    expect(month.map((point) => point.at)).toEqual([
      "2026-11-05T00:00:00.000Z",
      "2026-11-18T06:00:00.000Z",
    ]);
    expect(month[0]).toMatchObject({ cpuAvg: 35, cpuMax: 40 });
  });

  it("disks:null, percent:null и старый diskPercent=0 не попадают в точки; старый замер без disks даёт корень", () => {
    expect(
      observableDisks({
        disks: null,
        diskPercent: 0,
      }),
    ).toEqual([]);
    expect(
      observableDisks({
        disks: [
          { mount: "/", totalGb: 100, freeGb: 20, percent: 80 },
          { mount: "/mnt/backup", totalGb: null, freeGb: null, percent: null },
        ],
        diskPercent: 0,
      }),
    ).toEqual([{ mount: "/", percent: 80, totalGb: 100, freeGb: 20 }]);
    expect(observableDisks({ diskPercent: 0 })).toEqual([]);
    expect(observableDisks({ diskPercent: 45, diskTotalGb: 100, diskFreeGb: 55 })).toEqual([
      { mount: "/", percent: 45, totalGb: 100, freeGb: 55 },
    ]);
    // Зонд отдал disks:[] (общий df не сработал), но корень из df / известен:
    // корень не теряется; старый маркер diskPercent=0 по-прежнему «нет данных».
    expect(
      observableDisks({ disks: [], diskPercent: 91, diskTotalGb: 100, diskFreeGb: 9 }),
    ).toEqual([{ mount: "/", percent: 91, totalGb: 100, freeGb: 9 }]);
    expect(observableDisks({ disks: [], diskPercent: 0 })).toEqual([]);

    const points = buildLoadPoints(
      [
        m("2026-11-18T09:50:00.000Z", { disks: null, diskPercent: 0 }),
        m("2026-11-18T09:51:00.000Z", {
          diskPercent: 0,
          disks: [
            { mount: "/", totalGb: 100, freeGb: 60, percent: 40 },
            { mount: "/mnt/backup", totalGb: 100, freeGb: null, percent: null },
          ],
        }),
        m("2026-11-18T09:52:00.000Z", {
          disks: [],
          diskPercent: 91,
          diskTotalGb: 100,
          diskFreeGb: 9,
        }),
      ],
      "day",
      NOW,
    );
    expect(points).toHaveLength(1);
    expect(points[0]!.disks).toEqual([{ mount: "/", percent: 91 }]);
    expect(points[0]!.memoryPercent).toBe(50);
  });
});
