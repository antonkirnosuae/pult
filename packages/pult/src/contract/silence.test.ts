import { describe, expect, it } from "vitest";
import { rows, settingsSchema, resourceSchema } from "./index.js";
import { silenceReachedAt, type Outage } from "./silence.js";

const MIN = 60_000;
const outage = (from: number, to: number): Outage => ({ from: from * MIN, to: to * MIN });
const reached = (measured: number, now: number, outages: Outage[]) => {
  const value = silenceReachedAt(measured * MIN, now * MIN, outages);
  return value === null ? null : value / MIN;
};

describe("silenceReachedAt", () => {
  it.each([
    ["без перерывов: 4:59 — рано", 0, 5 - 1 / 60, [], null],
    ["без перерывов: 5:00 — упал", 0, 5, [], 5],
    ["минута до перерыва и меньше четырёх после: рано", 0, 11, [outage(1, 8)], null],
    ["минута до перерыва и четыре после — упал", 0, 12, [outage(1, 8)], 12],
    ["упал до перерыва — время прежнее", 0, 20, [outage(7, 14)], 5],
    ["упал ровно к началу перерыва", 0, 20, [outage(5, 14)], 5],
    ["два перерыва: складываем только работу", 0, 14, [outage(1, 8), outage(11, 14)], null],
    ["два перерыва: пятая минута после второго", 0, 15, [outage(1, 8), outage(11, 14)], 15],
    ["упал между перерывами", 0, 30, [outage(1, 8), outage(20, 25)], 12],
    ["замер после первого перерыва, потом второй", 13, 18, [outage(1, 8), outage(14, 18)], null],
    ["перерыв до замера не важен", 20, 25, [outage(1, 8)], 25],
    ["замер новее отметки жизни", 7.5, 15, [outage(7, 14)], null],
  ])("%s", (_name, measured, now, outages, expected) => {
    expect(reached(measured, now, outages)).toBe(expected);
  });

  it("случайные цепочки перерывов совпадают с поминутным счётом", () => {
    let seed = 1390;
    const random = (max: number) => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return seed % max;
    };
    for (let round = 0; round < 500; round += 1) {
      const outages: Outage[] = [];
      let cursor = random(4);
      for (let index = random(5); index > 0; index -= 1) {
        const from = cursor + random(9);
        const to = from + 3 + random(9);
        outages.push(outage(from, to));
        cursor = to;
      }
      const measured = random(12);
      const now = measured + random(50);

      let expected: number | null = null;
      let silent = 0;
      for (let minute = measured; minute < now && expected === null; minute += 1) {
        const down = outages.some((item) => item.from <= minute * MIN && minute * MIN < item.to);
        if (!down) silent += 1;
        if (silent === 5) expected = minute + 1;
      }
      expect(reached(measured, now, outages), JSON.stringify({ measured, now, outages })).toBe(expected);
    }
  });
});

describe("rows и простой Пульта", () => {
  const measuredAt = Date.UTC(2026, 10, 18, 10, 2);
  const state = {
    resources: [
      resourceSchema.parse({
        id: "srv",
        kind: "server",
        name: "FirstVDS",
        price: null,
        currency: null,
        period: null,
        paidUntil: null,
        payment: "manual",
        ownership: "own",
      }),
    ],
    measurements: [
      {
        id: "m0",
        resourceId: "srv",
        measuredAt: new Date(measuredAt).toISOString(),
        cpuPercent: 1,
        memoryUsedGb: 1,
        memoryTotalGb: 2,
        diskPercent: 10,
        containers: null,
        startedAt: null,
        rebootPending: false,
      },
    ] as never,
  };
  const now = new Date(measuredAt + 8 * MIN);
  const statusWith = (outages: Outage[]) =>
    rows({ ...state, outages }, settingsSchema.parse({}), now)[0]!.status;

  it("сразу после простоя живой сервер зелёный, без простоя — красный", () => {
    expect(statusWith([{ from: measuredAt + MIN, to: now.getTime() }])).toBe("green");
    expect(statusWith([])).toBe("red");
  });
});
