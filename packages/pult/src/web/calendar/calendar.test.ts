import { describe, expect, it } from "vitest";
import { checkSchema, occurrences, resourceDueDate, resourceSchema } from "../../contract/index";
import { fromDayNumber, toDayNumber } from "../../contract/dates";
import {
  buildCalendarData,
  calendarMonthPath,
  formatMoney,
  parseCalendarMonth,
  shiftMonth,
  summaryParts,
  type CalendarData,
  type CalendarMonthParam,
} from "./model";
import { buildDesktopLayout, buildMonthGrid, buildPhoneLayout, measureText } from "./layout";
import { mockState } from "./mockData";
import type { PultStateResponse } from "../state";

const normalize = (value: string) => value.replace(/\u00a0/g, " ");

function stateWith(resourceInput: Record<string, unknown>, now: string): PultStateResponse {
  const resource = resourceSchema.parse(resourceInput);
  return {
    resources: [resource],
    projects: [],
    measurements: [],
    checks: [],
    modelLimits: [],
    incidents: [],
    payments: [],
    paymentLog: [],
    settings: {
      thresholds: { serverDays: 7, domainDays: 30, otherDays: 3 },
      alerts: {
        payment: true,
        server: true,
        site: true,
        backup: true,
        disk: true,
        modelLimit: true,
      },
      showForeign: true,
      locale: null,
    },
    now,
  };
}

function sumPaymentsOnMonthDays(state: PultStateResponse, data: CalendarData) {
  const now = new Date(state.now);
  const byCurrency = { RUB: 0, USD: 0, EUR: 0 };
  let withoutPrice = 0;
  const visible = state.resources.filter(
    (resource) =>
      resource.ownership === "own" && resource.kind !== "balance",
  );
  for (const resource of visible) {
    const due = resourceDueDate(resource, now);
    if (due === null) continue;
    const effective = resource.paidUntil === due ? resource : { ...resource, paidUntil: due };
    const fromDay = Math.max(data.A, data.T);
    if (fromDay > data.B) continue;
    const dates = occurrences(effective, fromDayNumber(fromDay), fromDayNumber(data.B));
    if (dates.length === 0) continue;
    if (resource.price !== null && resource.currency !== null) {
      byCurrency[resource.currency] += resource.price * dates.length;
    } else {
      withoutPrice += 1;
    }
  }
  return { byCurrency, withoutPrice };
}

describe("календарь: данные макета", () => {
  it("ноябрь 2026: 8 389 ₽ и 200 $, без цены 2", () => {
    const state = mockState("day");
    const data = buildCalendarData(state, { year: 2026, month: 11 });
    const summary = summaryParts(data);
    expect(summary.label).toBe("Осталось");
    expect(summary.amounts.map(normalize)).toEqual(["8 389 ₽", "$200"]);
    expect(summary.withoutPrice).toBe("без цены 2");
    expect(data.totals).toEqual({
      byCurrency: { RUB: 8389, USD: 200, EUR: 0 },
      withoutPrice: 2,
    });
    // Сумма в шапке равна сумме оплат на днях месяца.
    expect(data.totals).toEqual(sumPaymentsOnMonthDays(state, data));
    const payments = data.pay(data.A, data.B);
    const sumFromDays = { RUB: 0, USD: 0, EUR: 0 };
    for (const item of payments) {
      if (item.kind !== "pay" || item.forecast || item.alien) continue;
      if (item.cap === "без цены" || item.cap === "чужой") continue;
      const suffix = /(\d[\d\u00a0 ]*)\s*(₽|€)/.exec(item.cap);
      const prefix = /^\$(\d[\d\u00a0 ]*)$/.exec(item.cap);
      if (suffix) {
        const amount = Number(suffix[1]!.replace(/[\u00a0 ]/g, ""));
        const code = suffix[2] === "₽" ? "RUB" : "EUR";
        sumFromDays[code] += amount;
      } else if (prefix) {
        sumFromDays.USD += Number(prefix[1]!.replace(/[\u00a0 ]/g, ""));
      }
    }
    expect(sumFromDays).toEqual({ RUB: 8389, USD: 200, EUR: 0 });
  });

  it("декабрь 2026: 33 029 ₽, 300 $, 11 €, без цены 3; сумма шапки = сумме оплат на днях", () => {
    const state = mockState("day");
    const data = buildCalendarData(state, { year: 2026, month: 12 });
    const summary = summaryParts(data);
    expect(summary.label).toBe("За месяц");
    expect(summary.amounts.map(normalize)).toEqual(["33 029 ₽", "$300", "11 €"]);
    expect(summary.withoutPrice).toBe("без цены 3");
    expect(data.totals).toEqual({
      byCurrency: { RUB: 33029, USD: 300, EUR: 11 },
      withoutPrice: 3,
    });
    expect(data.totals).toEqual(sumPaymentsOnMonthDays(state, data));
  });

  it("форматирует деньги и подписи макета", () => {
    expect(normalize(formatMoney(8389, "RUB"))).toBe("8 389 ₽");
    expect(formatMoney(200, "USD")).toBe("$200");
    expect(normalize(formatMoney(11, "EUR"))).toBe("11 €");
  });

  it("длительность активного происшествия: часы без перевода в сутки", () => {
    const base = stateWith(
      {
        id: "srv",
        kind: "server",
        name: "srv",
        price: null,
        currency: null,
        period: null,
        paidUntil: "2026-12-20",
        payment: "manual",
        ownership: "own",
        projectIds: [],
      },
      "2026-11-18T07:00:00.000Z",
    );
    const day1 = buildCalendarData(
      {
        ...base,
        incidents: [
          {
            id: "i1",
            kind: "server",
            title: "не отвечает",
            resourceId: "srv",
            startedAt: "2026-11-17T06:00:00.000Z",
            endedAt: null,
          },
        ],
      },
      { year: 2026, month: 11 },
    );
    expect(day1.now.map((item) => item.cap)).toContain(
      "не отвечает 1\u00a0д\u00a01\u00a0ч",
    );

    const day2 = buildCalendarData(
      {
        ...base,
        incidents: [
          {
            id: "i2",
            kind: "server",
            title: "не отвечает",
            resourceId: "srv",
            startedAt: "2026-11-16T05:00:00.000Z",
            endedAt: null,
          },
        ],
      },
      { year: 2026, month: 11 },
    );
    expect(day2.now.map((item) => item.cap)).toContain(
      "не отвечает 2\u00a0д\u00a02\u00a0ч",
    );
  });

  it("регулярные оплаты повторяются, баланс — один раз пунктиром", () => {
    const state = mockState("day");
    const dec = buildCalendarData(state, { year: 2026, month: 12 });
    const names = dec.pay(dec.A, dec.B).map((item) => item.name);
    expect(names.filter((name) => name === "firstvds-main")).toHaveLength(1);
    const timewebNov = buildCalendarData(state, { year: 2026, month: 11 })
      .pay(toDayNumber("2026-11-01"), toDayNumber("2026-11-30"))
      .find((item) => item.name === "Timeweb Cloud");
    expect(timewebNov).toMatchObject({ forecast: true, cap: "прогноз" });
    const timewebDec = buildCalendarData(state, { year: 2026, month: 12 }).pay(
      toDayNumber("2026-12-01"),
      toDayNumber("2026-12-31"),
    );
    expect(timewebDec.some((item) => item.name === "Timeweb Cloud")).toBe(false);
  });

  it("прошлые оплаты не выдумываются: только отмеченные «Оплачено» из paymentLog", () => {
    const state = stateWith(
      {
        id: "old",
        kind: "server",
        name: "old",
        price: 100,
        currency: "RUB",
        period: "month",
        paidUntil: "2026-10-15",
        paymentDay: 15,
        payment: "manual",
        ownership: "own",
        projectIds: [],
      },
      "2026-11-18T07:00:00.000Z",
    );
    const withoutLog = buildCalendarData(state, { year: 2026, month: 11 });
    // 15 ноября — прошлый повтор, его не показываем как оплату дня.
    expect(withoutLog.pay(withoutLog.A, withoutLog.B).some((item) => item.date === "2026-11-15")).toBe(
      false,
    );
    // Просрочка тянется с 15 октября.
    expect(withoutLog.long.some((item) => item.date === "2026-10-15")).toBe(true);

    const withLog: PultStateResponse = {
      ...state,
      resources: [{ ...state.resources[0]!, paidUntil: "2026-12-15" }],
      paymentLog: [
        {
          id: 1,
          resourceId: "old",
          paidAt: "2026-11-10T09:00:00.000Z",
          fromPaidUntil: "2026-10-15",
          toPaidUntil: "2026-12-15",
          paymentDay: 15,
          source: "manual",
        },
      ],
    };
    const withPaid = buildCalendarData(withLog, { year: 2026, month: 11 });
    const paid = withPaid.past.filter((item) => item.kind === "paid");
    expect(paid).toHaveLength(1);
    expect(paid[0]).toMatchObject({ date: "2026-11-10", name: "old", cap: "оплачено" });
  });

  it("шапка считает только оплаты, видимые на днях: прошлые и скрытые до сегодня не входят", () => {
    const state = stateWith(
      {
        id: "old",
        kind: "server",
        name: "old",
        price: 100,
        currency: "RUB",
        period: "month",
        paidUntil: "2026-10-15",
        paymentDay: 15,
        payment: "manual",
        ownership: "own",
        projectIds: [],
      },
      "2026-11-18T07:00:00.000Z",
    );
    for (const month of [10, 11]) {
      const data = buildCalendarData(state, { year: 2026, month });
      expect(data.pay(data.A, data.B)).toEqual([]);
      expect(data.totals).toEqual({
        byCurrency: { RUB: 0, USD: 0, EUR: 0 },
        withoutPrice: 0,
      });
      const summary = summaryParts(data);
      expect(summary.amounts).toEqual([]);
      expect(summary.withoutPrice).toBeNull();
    }
    const dec = buildCalendarData(state, { year: 2026, month: 12 });
    expect(dec.pay(dec.A, dec.B).map((item) => item.date)).toEqual(["2026-12-15"]);
    expect(dec.totals.byCurrency.RUB).toBe(100);
  });

  it("без срока — ресурсы без срока и не бесплатные", () => {
    const state = mockState("day");
    const data = buildCalendarData(state, { year: 2026, month: 11 });
    expect(data.none.map((resource) => resource.name)).toEqual([
      "taskless-next",
      "taskless-old",
      "alexgpt-prod",
      "GLM для кода",
    ]);
  });

  it("разбирает и строит адрес месяца, листает через границу года", () => {
    expect(parseCalendarMonth("/calendar/2026-12")).toEqual({ year: 2026, month: 12 });
    expect(parseCalendarMonth("/calendar")).toBeNull();
    expect(parseCalendarMonth("/calendar/2026-13")).toBeNull();
    expect(calendarMonthPath(2026, 12)).toBe("/calendar/2026-12");
    expect(shiftMonth({ year: 2026, month: 12 }, 1)).toEqual({ year: 2027, month: 1 });
    expect(shiftMonth({ year: 2026, month: 1 }, -1)).toEqual({ year: 2025, month: 12 });
  });

  it("месяц берётся из адреса, а без него — текущий по Москве", () => {
    const state = mockState("day");
    const explicit = buildCalendarData(state, { year: 2026, month: 12 });
    expect(explicit.month).toBe(12);
    expect(explicit.cur).toBe(false);
    const current = buildCalendarData(state, null);
    expect(current).toMatchObject({ year: 2026, month: 11, cur: true });
    // 1 декабря 2026 00:30 по Москве — это ещё 30 ноября по UTC.
    const stateAtMidnight = { ...state, now: "2026-11-30T21:30:00.000Z" };
    expect(buildCalendarData(stateAtMidnight, null)).toMatchObject({ year: 2026, month: 12, cur: true });
  });
});

describe("календарь: месяцы", () => {
  it("февраль 2027 начинается с понедельника и занимает ровно 4 недели", () => {
    const grid = buildMonthGrid(2027, 2);
    expect(grid.weeks).toHaveLength(4);
    expect(grid.weeks[0]!.days[0]).toMatchObject({
      date: "2027-02-01",
      weekday: 0,
      inMonth: true,
      day: 1,
    });
    expect(grid.weeks[3]!.days[6]).toMatchObject({ date: "2027-02-28", inMonth: true, day: 28 });
    expect(grid.weeks.flatMap((week) => week.days).every((day) => day.inMonth)).toBe(true);
  });

  it("март 2027 разложен верно: 1 марта понедельник, 31-е в среду", () => {
    const grid = buildMonthGrid(2027, 3);
    expect(grid.weeks).toHaveLength(5);
    expect(grid.weeks[0]!.days[0]).toMatchObject({ date: "2027-03-01", weekday: 0, inMonth: true });
    const day31 = grid.weeks.flatMap((week) => week.days).find((day) => day.date === "2027-03-31");
    expect(day31).toMatchObject({ weekday: 2, inMonth: true, day: 31 });
    expect(grid.weeks[4]!.days[4]).toMatchObject({ date: "2027-04-02", inMonth: false });
  });

  it("високосный февраль 2028: 29 дней, 1-е во вторник, 29-е во вторник", () => {
    const grid = buildMonthGrid(2028, 2);
    expect(grid.weeks).toHaveLength(5);
    expect(grid.weeks[0]!.days[0]).toMatchObject({
      date: "2028-01-31",
      weekday: 0,
      inMonth: false,
    });
    expect(grid.weeks[0]!.days[1]).toMatchObject({
      date: "2028-02-01",
      weekday: 1,
      inMonth: true,
      day: 1,
    });
    const cells = grid.weeks.flatMap((week) => week.days);
    expect(cells.find((day) => day.date === "2028-02-29")).toMatchObject({
      weekday: 1,
      inMonth: true,
      day: 29,
    });
    expect(cells.find((day) => day.date === "2028-03-01")).toMatchObject({ inMonth: false });
    expect(cells.filter((day) => day.inMonth)).toHaveLength(29);
  });

  it("оплата 31-го числа в феврале стоит на последнем дне, а в марте возвращается на 31-е", () => {
    const state = stateWith(
      {
        id: "monthly-31",
        kind: "server",
        name: "monthly-31",
        price: 100,
        currency: "RUB",
        period: "month",
        paidUntil: "2027-01-31",
        paymentDay: 31,
        payment: "manual",
        ownership: "own",
        projectIds: [],
      },
      "2027-02-10T07:00:00.000Z",
    );
    const feb = buildCalendarData(state, { year: 2027, month: 2 });
    const febItems = feb.pay(feb.A, feb.B);
    expect(febItems.map((item) => item.date)).toEqual(["2027-02-28"]);
    const febGrid = buildDesktopLayout(feb, false);
    const febCell = febGrid.weeks
      .flatMap((week) => week.entries)
      .find((entry) => entry.item.name === "monthly-31" && entry.item.kind === "pay");
    expect(febCell).toBeTruthy();
    const febWeek = febGrid.weeks.find((week) =>
      week.entries.some(
        (entry) => entry.item.name === "monthly-31" && entry.item.kind === "pay",
      ),
    )!;
    const dayIndex = febWeek.days.findIndex((day) => day.date === "2027-02-28");
    expect(dayIndex).toBe(6);
    const phone = buildPhoneLayout(feb);
    const cell = phone.cells.find((candidate) => candidate.date === "2027-02-28");
    expect(cell?.items.map((item) => item.name)).toEqual(["monthly-31"]);

    const mar = buildCalendarData(state, { year: 2027, month: 3 });
    expect(mar.pay(mar.A, mar.B).map((item) => item.date)).toEqual(["2027-03-31"]);
  });

  it("телефон в текущем месяце не тащит прошлые оплаты и происшествия из других месяцев", () => {
    const base = stateWith(
      {
        id: "keep",
        kind: "server",
        name: "keep",
        price: 100,
        currency: "RUB",
        period: "month",
        paidUntil: "2026-12-15",
        paymentDay: 15,
        payment: "manual",
        ownership: "own",
        projectIds: [],
      },
      "2026-11-18T07:00:00.000Z",
    );
    const state: PultStateResponse = {
      ...base,
      paymentLog: [
        {
          id: 1,
          resourceId: "keep",
          paidAt: "2026-10-10T09:00:00.000Z",
          fromPaidUntil: "2026-09-15",
          toPaidUntil: "2026-10-15",
          paymentDay: 15,
          source: "manual",
        },
        {
          id: 2,
          resourceId: "keep",
          paidAt: "2026-11-10T09:00:00.000Z",
          fromPaidUntil: "2026-10-15",
          toPaidUntil: "2026-12-15",
          paymentDay: 15,
          source: "manual",
        },
      ],
      incidents: [
        {
          id: "inc-oct",
          kind: "server",
          title: "октябрьское падение",
          resourceId: "keep",
          startedAt: "2026-10-05T05:00:00.000Z",
          endedAt: "2026-10-05T06:00:00.000Z",
        },
      ],
    };
    const data = buildCalendarData(state, { year: 2026, month: 11 });
    expect(data.past.some((item) => item.date === "2026-10-10")).toBe(true);
    expect(data.past.some((item) => item.date === "2026-10-05")).toBe(true);
    const phone = buildPhoneLayout(data);
    expect(phone.before.map((item) => item.date)).toEqual(["2026-11-10"]);
    expect(phone.all.map((item) => item.date)).toEqual(["2026-11-10"]);
    expect(phone.cells.find((cell) => cell.date === "2026-11-10")?.items).toHaveLength(1);
  });

  it("телефон в текущем месяце оставляет активные долгие записи из прошлого месяца", () => {
    const day = buildCalendarData(mockState("day"), { year: 2026, month: 11 });
    expect(
      day.long.some((item) => item.name === "Вторая копия Taskless" && item.date === "2026-10-28"),
    ).toBe(true);
    const dayPhone = buildPhoneLayout(day);
    expect(dayPhone.before.map((item) => `${item.date}:${item.name}`)).toContain(
      "2026-10-28:Вторая копия Taskless",
    );

    const state = stateWith(
      {
        id: "overdue",
        kind: "server",
        name: "overdue",
        price: 100,
        currency: "RUB",
        period: "month",
        paidUntil: "2026-10-15",
        paymentDay: 15,
        payment: "manual",
        ownership: "own",
        projectIds: [],
      },
      "2026-11-18T07:00:00.000Z",
    );
    const data = buildCalendarData(state, { year: 2026, month: 11 });
    expect(data.pay(data.A, data.B)).toEqual([]);
    const phone = buildPhoneLayout(data);
    expect(phone.before.map((item) => item.cap)).toContain("просрочено 34\u00a0дня");
  });

  it("десктоп показывает активную долгую запись, начавшуюся до видимой сетки", () => {
    const state = stateWith(
      {
        id: "overdue",
        kind: "server",
        name: "overdue",
        price: 100,
        currency: "RUB",
        period: "month",
        paidUntil: "2026-10-15",
        paymentDay: 15,
        payment: "manual",
        ownership: "own",
        projectIds: [],
      },
      "2026-11-18T07:00:00.000Z",
    );
    const data = buildCalendarData(state, { year: 2026, month: 11 });
    expect(data.long.map((item) => item.cap)).toContain("просрочено 34\u00a0дня");
    const desktop = buildDesktopLayout(data, false);
    const entry = desktop.weeks
      .flatMap((week) => week.entries)
      .find((candidate) => candidate.item.cap === "просрочено 34\u00a0дня");
    expect(entry?.x0).not.toBeNull();
  });

  it("десктоп не подтягивает долгую запись в будущий месяц, когда сетка уже включает сегодня", () => {
    const state = stateWith(
      {
        id: "overdue",
        kind: "server",
        name: "overdue",
        price: 100,
        currency: "RUB",
        period: "month",
        paidUntil: "2026-11-15",
        paymentDay: 15,
        payment: "manual",
        ownership: "own",
        projectIds: [],
      },
      "2026-11-30T07:00:00.000Z",
    );
    const data = buildCalendarData(state, { year: 2026, month: 12 });
    expect(data.long.map((item) => item.cap)).toContain("просрочено 15\u00a0дней");
    const desktop = buildDesktopLayout(data, false);
    const entries = desktop.weeks
      .flatMap((week) => week.entries)
      .filter((candidate) => candidate.item.cap === "просрочено 15\u00a0дней");
    expect(entries.length).toBeGreaterThan(0);
    expect(entries.every((entry) => entry.x0 === null)).toBe(true);
    expect(buildPhoneLayout(data).before).toEqual([]);
  });

  it("копия, которая падает каждый день, считается от последней удачной, а не от последней ошибки", () => {
    const state = mockState("day");
    state.checks = [
      {
        id: "copy-failing",
        kind: "backup",
        target: "Копия",
        resourceId: null,
        lastSuccessAt: "2026-10-28T07:00:00.000Z",
        lastErrorAt: state.now,
        lastError: "нет места",
        manual: false,
      },
    ];
    const data = buildCalendarData(state, { year: 2026, month: 11 });
    const copy = data.long.find((item) => item.checkId === "copy-failing");
    expect(copy?.date).toBe("2026-10-28");
    expect(normalize(copy?.cap ?? "")).toBe("не проходит 21 день");
    expect(data.now.some((item) => item.checkId === "copy-failing")).toBe(false);
  });

  it("сетка занимает ширину окна: 1440 как в макете, на других семь дней помещаются", () => {
    const data = buildCalendarData(mockState("day"), { year: 2026, month: 11 });
    const frame = buildDesktopLayout(data, false);
    expect(frame.right).toBe(1440);
    expect(frame.CW).toBeCloseTo(1320 / 7);
    const framePanel = buildDesktopLayout(data, true);
    expect(framePanel.right).toBe(980);
    expect(framePanel.CW).toBeCloseTo(944 / 7);
    for (const width of [1280, 1366, 1920]) {
      const wide = buildDesktopLayout(data, false, measureText, width);
      expect(wide.L + 7 * wide.CW).toBeCloseTo(width - 60);
      const panel = buildDesktopLayout(data, true, measureText, width);
      expect(panel.L + 7 * panel.CW).toBeCloseTo(width - 460 - 12);
    }
  });

  it("много оплат в один день — каждая своей строкой в разных полосах", () => {
    const state = mockState("many");
    const data = buildCalendarData(state, { year: 2026, month: 12 });
    const layout = buildDesktopLayout(data, false);
    const entries = layout.weeks
      .flatMap((week) => week.entries)
      .filter((entry) => entry.item.date === "2026-12-14")
      .sort((a, b) => a.lane - b.lane);
    expect(entries.map((entry) => entry.item.name)).toEqual(["backup-store", "mail-box", "Почта"]);
    expect(new Set(entries.map((entry) => entry.lane)).size).toBe(3);
    expect(new Set(entries.map((entry) => entry.cy)).size).toBe(3);
    const phone = buildPhoneLayout(data);
    expect(phone.after.filter((item) => item.date === "2026-12-14").map((item) => item.name)).toEqual([
      "backup-store",
      "mail-box",
      "Почта",
    ]);
  });
});

describe("календарь: значки вида", () => {
  const NOW = "2026-11-18T07:00:00.000Z";
  const sub = (id: string, name: string, isAi: boolean | null = null) => ({
    id,
    kind: "subscription",
    name,
    isAi,
    price: null,
    currency: null,
    period: "month",
    paidUntil: "2026-11-24",
    payment: "manual",
    ownership: "own",
    projectIds: [],
  });

  it("у оплат значок AI по isAi/названию, у Figma — subscription, isAi=false главнее названия", () => {
    const resources = [
      sub("claude", "Claude Max 20x"),
      sub("figma", "Figma"),
      sub("claude-off", "Claude Max 20x Pro", false),
    ].map((item) => resourceSchema.parse(item));
    const state: PultStateResponse = {
      ...stateWith(resources[0] as unknown as Record<string, unknown>, NOW),
      resources,
    };
    const data = buildCalendarData(state, { year: 2026, month: 11 });
    const payments = data.pay(data.A, data.B);
    const iconOf = (name: string) =>
      payments.find((item) => item.name === name)?.icon;
    expect(iconOf("Claude Max 20x")).toBe("ai");
    expect(iconOf("Figma")).toBe("subscription");
    expect(iconOf("Claude Max 20x Pro")).toBe("subscription");
  });

  it("ресурс-копия (other с проверкой backup) получает db-restore, обычный other — layers", () => {
    const copy = (id: string, paidUntil: string | null) =>
      resourceSchema.parse({
        id,
        kind: "other",
        name: id,
        price: null,
        currency: null,
        period: "month",
        paidUntil,
        payment: "manual",
        ownership: "own",
        projectIds: [],
      });
    const state: PultStateResponse = {
      ...stateWith(copy("copy", "2026-11-24") as unknown as Record<string, unknown>, NOW),
      resources: [copy("copy", "2026-11-24"), copy("plain", "2026-11-24"), copy("free-copy", null)],
      checks: [
        checkSchema.parse({
          id: "copy-check",
          kind: "backup",
          target: "copy",
          resourceId: "copy",
          lastSuccessAt: "2026-11-17T07:00:00.000Z",
          lastErrorAt: null,
          lastError: null,
          manual: false,
        }),
      ],
    };
    const data = buildCalendarData(state, { year: 2026, month: 11 });
    const iconOf = (name: string) =>
      data.pay(data.A, data.B).find((item) => item.name === name)?.icon;
    expect(iconOf("copy")).toBe("db-restore");
    expect(iconOf("plain")).toBe("layers");
    expect(data.none.map((resource) => resource.name)).toEqual(["free-copy"]);
  });

  it("ширина значка входит в раскладку подписей: 22 px на значок 16 + зазор 6", () => {
    const resource = resourceSchema.parse({
      id: "srv",
      kind: "server",
      name: "srv",
      price: null,
      currency: null,
      period: "month",
      paidUntil: "2026-11-24",
      payment: "manual",
      ownership: "own",
      projectIds: [],
    });
    const state = stateWith(resource, NOW);
    const data = buildCalendarData(state, { year: 2026, month: 11 });
    const measure = (text: string) => text.length * 10;
    const layout = buildDesktopLayout(data, false, measure, 1440);
    const entry = layout.weeks
      .flatMap((week) => week.entries)
      .find((candidate) => candidate.item.name === "srv")!;
    expect(entry).toBeTruthy();
    const item = entry.item;
    const expected =
      22 +
      measure(item.name) +
      14 +
      measure(item.cap) +
      14;
    expect(entry.b - entry.x0!).toBe(expected);
  });

  it("подпись воскресенья сдвигается влево и не уходит за край экрана, короткая стоит в колонке", () => {
    const state = stateWith(
      {
        id: "srv",
        kind: "server",
        name: "srv",
        price: null,
        currency: null,
        period: "month",
        paidUntil: "2026-11-22",
        payment: "manual",
        ownership: "own",
        projectIds: [],
      },
      NOW,
    );
    const data = buildCalendarData(state, { year: 2026, month: 11 });
    const entryAt = (px: number) => {
      const layout = buildDesktopLayout(data, false, (text) => text.length * px, 1440);
      const entry = layout.weeks
        .flatMap((week) => week.entries)
        .find((candidate) => candidate.item.name === "srv")!;
      return { entry, column: layout.weekdayX[6]! };
    };
    const short = entryAt(3);
    expect(short.entry.x0).toBe(short.column);
    const long = entryAt(20);
    expect(long.entry.x0!).toBeLessThan(long.column);
    // В ширину записи входит зазор 14px после текста.
    expect(long.entry.b - 14).toBe(1440 - 12);
  });
});
