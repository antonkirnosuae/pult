import { describe, expect, it } from "vitest";
import * as contract from "./index.js";
import {
  advance,
  dateLabel,
  daysLabel,
  dueLabel,
  fitsPaymentDay,
  monthsLabel,
  occurrences,
  resourceSchema,
  type Resource,
} from "./index.js";

const NOW = new Date("2026-11-18T10:00:00+03:00"); // 18 ноября 2026, 10:00 МСК

function addDays(isoDate: string, days: number): string {
  const [year, month, day] = isoDate.split("-").map(Number) as [number, number, number];
  const date = new Date(Date.UTC(year, month - 1, day) + days * 86_400_000);
  const y = String(date.getUTCFullYear()).padStart(4, "0");
  const m = String(date.getUTCMonth() + 1).padStart(2, "0");
  const d = String(date.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function makeResource(overrides: Partial<Record<string, unknown>> = {}): Resource {
  return resourceSchema.parse({
    id: "r1",
    kind: "server",
    name: "r1",
    price: 100,
    currency: "RUB",
    period: "month",
    paidUntil: "2026-11-21",
    payment: "auto",
    ownership: "own",
    ...overrides,
  });
}

describe("contract/dates: подписи сроков", () => {
  it("сегодня, завтра, через N дней, просрочка", () => {
    expect(dueLabel("2026-11-18", NOW)).toBe("сегодня");
    expect(dueLabel("2026-11-19", NOW)).toBe("завтра");
    expect(dueLabel("2026-11-21", NOW)).toBe("через 3 дня");
    expect(dueLabel("2026-11-14", NOW)).toBe("просрочено 4 дня");
    expect(dueLabel("2026-11-17", NOW)).toBe("просрочено 1 день");
    expect(dueLabel("2026-11-21", new Date("2026-11-18T10:00:00Z"))).toBe("через 3 дня");
  });

  it("до 60 дней в днях, дальше полными месяцами календаря", () => {
    expect(dueLabel(addDays("2026-11-18", 60), NOW)).toBe("через 60 дней");
    const label61 = dueLabel(addDays("2026-11-18", 61), NOW);
    expect(["через 1 месяц", "через 2 месяца"]).toContain(label61);
    // 18 ноября 2026 + 176 дней = 13 мая 2027; полных месяцев от 18 ноября — 5.
    expect(addDays("2026-11-18", 176)).toBe("2027-05-13");
    expect(dueLabel("2027-05-13", NOW)).toBe("через 5 месяцев");
  });

  it("склонения 1, 2, 5, 11, 21, 22", () => {
    expect(dueLabel(addDays("2026-11-18", -1), NOW)).toBe("просрочено 1 день");
    expect(dueLabel(addDays("2026-11-18", 2), NOW)).toBe("через 2 дня");
    expect(dueLabel(addDays("2026-11-18", 5), NOW)).toBe("через 5 дней");
    expect(dueLabel(addDays("2026-11-18", 11), NOW)).toBe("через 11 дней");
    expect(dueLabel(addDays("2026-11-18", 21), NOW)).toBe("через 21 день");
    expect(dueLabel(addDays("2026-11-18", 22), NOW)).toBe("через 22 дня");
  });

  it("день считается по Europe/Moscow при любом поясе машины", () => {
    // 21:30 UTC — уже 00:30 следующего дня по Москве.
    const lateUtc = new Date("2026-11-18T21:30:00Z");
    expect(dueLabel("2026-11-19", lateUtc)).toBe("сегодня");
    expect(dueLabel("2026-11-18", lateUtc)).toBe("просрочено 1 день");
    // 20:59 UTC — ещё 23:59 того же дня по Москве.
    const almostMidnight = new Date("2026-11-18T20:59:00Z");
    expect(dueLabel("2026-11-18", almostMidnight)).toBe("сегодня");
    expect(dueLabel("2026-11-19", almostMidnight)).toBe("завтра");
    expect(dateLabel("2026-11-21", lateUtc)).toBe("21 ноября, суббота");
  });

  it("dateLabel: дата и день недели в текущем году, год без дня недели в другом", () => {
    expect(dateLabel("2026-11-21", NOW)).toBe("21 ноября, суббота");
    expect(dateLabel("2026-11-18", NOW)).toBe("18 ноября, среда");
    expect(dateLabel("2027-05-13", NOW)).toBe("13 мая 2027");
    expect(dateLabel("2025-12-31", NOW)).toBe("31 декабря 2025");
  });
});

describe("contract/dates: языки", () => {
  it("дни и месяцы на обоих языках для 0, 1, 2, 5, 11, 21, 22", () => {
    const ruDays: Record<number, string> = {
      0: "0 дней",
      1: "1 день",
      2: "2 дня",
      5: "5 дней",
      11: "11 дней",
      21: "21 день",
      22: "22 дня",
    };
    for (const [n, expected] of Object.entries(ruDays)) {
      expect(daysLabel(Number(n))).toBe(expected);
      expect(daysLabel(Number(n), "ru")).toBe(expected);
    }
    for (const n of [0, 2, 5, 11, 21, 22]) {
      expect(daysLabel(n, "en")).toBe(`${n} days`);
    }
    expect(daysLabel(1, "en")).toBe("1 day");
    expect(daysLabel(1, "en")).not.toBe("1 days");

    expect(monthsLabel(1, "ru")).toBe("1 месяц");
    expect(monthsLabel(2, "ru")).toBe("2 месяца");
    expect(monthsLabel(5, "ru")).toBe("5 месяцев");
    expect(monthsLabel(11, "ru")).toBe("11 месяцев");
    expect(monthsLabel(21, "ru")).toBe("21 месяц");
    expect(monthsLabel(0, "en")).toBe("0 months");
    expect(monthsLabel(1, "en")).toBe("1 month");
    expect(monthsLabel(2, "en")).toBe("2 months");
    expect(monthsLabel(21, "en")).toBe("21 months");
  });

  it("dueLabel: русский прежний до символа, английский in N days / N days overdue", () => {
    expect(dueLabel("2026-11-18", NOW)).toBe("сегодня");
    expect(dueLabel("2026-11-19", NOW)).toBe("завтра");
    expect(dueLabel("2026-11-21", NOW)).toBe("через 3 дня");
    expect(dueLabel("2026-11-18", NOW, "ru")).toBe("сегодня");
    expect(dueLabel("2026-11-19", NOW, "ru")).toBe("завтра");
    expect(dueLabel("2026-11-21", NOW, "ru")).toBe("через 3 дня");
    expect(dueLabel("2026-11-14", NOW, "ru")).toBe("просрочено 4 дня");
    expect(dueLabel("2027-05-13", NOW, "ru")).toBe("через 5 месяцев");

    expect(dueLabel("2026-11-18", NOW, "en")).toBe("today");
    expect(dueLabel("2026-11-19", NOW, "en")).toBe("tomorrow");
    for (const n of [2, 5, 11, 21]) {
      expect(dueLabel(addDays("2026-11-18", n), NOW, "en")).toBe(`in ${n} days`);
    }
    expect(dueLabel(addDays("2026-11-18", 1), NOW, "en")).toBe("tomorrow");
    for (const n of [1, 2, 3, 5, 11, 21]) {
      expect(dueLabel(addDays("2026-11-18", -n), NOW, "en")).toBe(
        `${n} ${n === 1 ? "day" : "days"} overdue`,
      );
    }
    expect(dueLabel("2026-11-15", NOW, "en")).toBe("3 days overdue");
    expect(dueLabel("2027-05-13", NOW, "en")).toBe("in 5 months");
    expect(dueLabel(addDays("2026-11-18", 61), NOW, "en")).toMatch(/^in \d+ months$/);
  });

  it("dateLabel: русский прежний, английский January 6 и день недели/год", () => {
    expect(dateLabel("2026-11-21", NOW)).toBe("21 ноября, суббота");
    expect(dateLabel("2027-05-13", NOW)).toBe("13 мая 2027");
    expect(dateLabel("2026-11-21", NOW, "ru")).toBe("21 ноября, суббота");
    expect(dateLabel("2027-05-13", NOW, "ru")).toBe("13 мая 2027");

    expect(dateLabel("2026-01-06", NOW, "en")).toBe("January 6, Tuesday");
    expect(dateLabel("2026-11-21", NOW, "en")).toBe("November 21, Saturday");
    expect(dateLabel("2027-01-06", NOW, "en")).toBe("January 6, 2027");
    expect(dateLabel("2027-05-13", NOW, "en")).toBe("May 13, 2027");
  });

  it("сутки по Москве на обоих языках при любом поясе машины", () => {
    const lateUtc = new Date("2026-11-18T21:30:00Z");
    expect(dueLabel("2026-11-19", lateUtc, "ru")).toBe("сегодня");
    expect(dueLabel("2026-11-19", lateUtc, "en")).toBe("today");
    expect(dueLabel("2026-11-18", lateUtc, "en")).toBe("1 day overdue");
    expect(dateLabel("2026-11-21", lateUtc, "en")).toBe("November 21, Saturday");
    const almostMidnight = new Date("2026-11-18T20:59:00Z");
    expect(dueLabel("2026-11-18", almostMidnight, "en")).toBe("today");
    expect(dueLabel("2026-11-19", almostMidnight, "en")).toBe("tomorrow");
  });
});

describe("contract/dates: Оплачено и повторы", () => {
  it("31 января → 28 февраля → 31 марта, день оплаты хранится отдельно", () => {
    const january = makeResource({ paidUntil: "2026-01-31", paymentDay: null });
    const february = advance(january);
    expect(february.paidUntil).toBe("2026-02-28");
    expect(february.paymentDay).toBe(31);

    const march = advance(february);
    expect(march.paidUntil).toBe("2026-03-31");
    expect(march.paymentDay).toBe(31);
  });

  it("advance двигает от прежнего срока, а не от сегодня; год и високосный февраль", () => {
    const yearly = makeResource({ paidUntil: "2024-02-29", period: "year", paymentDay: 29 });
    expect(advance(yearly).paidUntil).toBe("2025-02-28");
    expect(advance(advance(yearly)).paidUntil).toBe("2026-02-28");
    expect(advance(advance(advance(yearly))).paidUntil).toBe("2027-02-28");
    expect(advance(advance(advance(advance(yearly)))).paidUntil).toBe("2028-02-29");

    const noPeriod = makeResource({ paidUntil: "2026-01-31", period: "none" });
    expect(advance(noPeriod).paidUntil).toBe("2026-01-31");
    const noDue = makeResource({ paidUntil: null });
    expect(advance(noDue).paidUntil).toBeNull();
  });

  it("occurrences: месяц с возвратом 31-го и год", () => {
    const monthly = makeResource({ paidUntil: "2026-01-31", paymentDay: 31 });
    expect(occurrences(monthly, "2026-01-01", "2026-04-30")).toEqual([
      "2026-01-31",
      "2026-02-28",
      "2026-03-31",
      "2026-04-30",
    ]);
    const yearly = makeResource({ paidUntil: "2026-05-13", period: "year" });
    expect(occurrences(yearly, "2026-01-01", "2028-12-31")).toEqual([
      "2026-05-13",
      "2027-05-13",
      "2028-05-13",
    ]);
  });

  it("occurrences: балансы не повторяются, период none не повторяется, пустые диапазоны", () => {
    const balance = makeResource({ kind: "balance", paidUntil: "2026-11-25", period: "month" });
    expect(occurrences(balance, "2026-11-01", "2026-12-31")).toEqual(["2026-11-25"]);
    expect(occurrences(balance, "2026-12-01", "2026-12-31")).toEqual([]);

    const once = makeResource({ paidUntil: "2026-11-25", period: "none" });
    expect(occurrences(once, "2026-11-01", "2026-12-31")).toEqual(["2026-11-25"]);

    expect(occurrences(monthlyForTest(), "2026-12-01", "2026-11-01")).toEqual([]);
    expect(occurrences(monthlyForTest(), "2026-01-01", "2026-01-30")).toEqual([]);
    expect(occurrences(makeResource({ paidUntil: null }), "2026-01-01", "2026-12-31")).toEqual([]);
  });
});

describe("contract/dates: день оплаты", () => {
  it("fitsPaymentDay: короткий месяц и отсутствие дня оплаты", () => {
    expect(fitsPaymentDay("2026-02-28", 31)).toBe(true);
    expect(fitsPaymentDay("2026-02-27", 31)).toBe(false);
    expect(fitsPaymentDay("2026-11-21", 21)).toBe(true);
    expect(fitsPaymentDay("2026-11-21", null)).toBe(true);
    expect(fitsPaymentDay(null, 31)).toBe(true);
  });
});

function monthlyForTest(): Resource {
  return makeResource({ paidUntil: "2026-11-25" });
}

describe("contract/dates: склонения", () => {
  it("pluralRu доступен из публичного контракта", () => {
    expect(typeof contract.pluralRu).toBe("function");
    expect(contract.pluralRu(1, "час", "часа", "часов")).toBe("час");
    expect(contract.pluralRu(2, "час", "часа", "часов")).toBe("часа");
    expect(contract.pluralRu(5, "час", "часа", "часов")).toBe("часов");
  });
});
