import { describe, expect, it } from "vitest";
import { formatMoney, monthlyTotals, resourceSchema, totals, type Resource } from "./index.js";

function makeResource(overrides: Partial<Record<string, unknown>> = {}): Resource {
  return resourceSchema.parse({
    id: "r1",
    kind: "server",
    name: "r1",
    price: 100,
    currency: "RUB",
    period: "month",
    paidUntil: "2026-12-10",
    payment: "auto",
    ownership: "own",
    ...overrides,
  });
}

function mockDecemberResources(): Resource[] {
  const base: Array<Partial<Record<string, unknown>>> = [
    { id: "firstvds-main", kind: "server", price: 2989, currency: "RUB", paidUntil: "2026-11-21" },
    { id: "ci-runners", kind: "server", price: 5400, currency: "RUB", paidUntil: "2026-11-29" },
    { id: "swarm-box", kind: "server", price: 24640, currency: "RUB", paidUntil: "2026-12-11" },
    { id: "proxyness-aeza", kind: "server", price: 5, currency: "EUR", paidUntil: "2026-12-02" },
    { id: "proxyness-zrh", kind: "server", price: null, currency: null, paidUntil: "2026-11-27" },
    { id: "proxyness-ee", kind: "server", price: 6, currency: "EUR", paidUntil: "2026-12-12" },
    { id: "Claude Max 20x", kind: "subscription", price: 200, currency: "USD", paidUntil: "2026-11-24" },
    { id: "Claude Max 5x", kind: "subscription", price: 100, currency: "USD", paidUntil: "2026-12-06" },
    { id: "Kimi Code", kind: "subscription", price: null, currency: null, paidUntil: "2026-12-03" },
    { id: "SuperGrok Heavy", kind: "subscription", price: null, currency: null, paidUntil: "2026-11-30" },
    { id: "GLM для кода", kind: "subscription", price: null, currency: null, paidUntil: null },
    { id: "taskless-next", kind: "server", price: null, currency: null, paidUntil: null },
    { id: "Hunt-gaming-laptop", kind: "server", price: null, currency: null, paidUntil: null },
    { id: "ansamblist.ru", kind: "domain", price: null, currency: null, period: "year", paidUntil: "2027-05-13" },
    { id: "taskless.ru", kind: "domain", price: null, currency: null, period: "year", paidUntil: "2027-05-21" },
    { id: "smurov.com", kind: "domain", price: null, currency: null, period: "year", paidUntil: "2027-12-11" },
    // чужие и балансы не должны попадать в суммы
    { id: "alexgpt-prod", kind: "server", price: 5000, currency: "RUB", paidUntil: "2026-12-05", ownership: "other" },
    { id: "alex-gpt.com", kind: "domain", price: 700, currency: "USD", period: "year", paidUntil: "2026-12-19", ownership: "other" },
    { id: "Timeweb Cloud", kind: "balance", price: 999, currency: "RUB", paidUntil: "2026-11-25", ownership: "other" },
    { id: "Ключ Anthropic", kind: "balance", price: null, currency: null, paidUntil: "2026-12-07" },
    { id: "Deepgram", kind: "balance", price: 112, currency: "USD", paidUntil: "2026-12-18" },
  ];
  return base.map((item) =>
    makeResource({
      name: String(item.id),
      ...item,
    }),
  );
}

describe("contract/money: formatMoney на двух языках", () => {
  it("русский вывод прежний до символа для 0, 1, 2, 5, 11, 21, 690 и $20", () => {
    expect(formatMoney(0, "RUB")).toBe("0\u00a0₽");
    expect(formatMoney(1, "RUB")).toBe("1\u00a0₽");
    expect(formatMoney(2, "RUB")).toBe("2\u00a0₽");
    expect(formatMoney(5, "RUB")).toBe("5\u00a0₽");
    expect(formatMoney(11, "RUB")).toBe("11\u00a0₽");
    expect(formatMoney(21, "RUB")).toBe("21\u00a0₽");
    expect(formatMoney(690, "RUB")).toBe("690\u00a0₽");
    expect(formatMoney(2989, "RUB")).toBe("2\u00a0989\u00a0₽");
    expect(formatMoney(20, "USD")).toBe("$20");
    expect(formatMoney(5, "EUR")).toBe("5\u00a0€");
    expect(formatMoney(19.99 + 9.99, "USD")).toBe("$29,98");
    expect(formatMoney(5.5, "EUR")).toBe("5,50\u00a0€");
    expect(formatMoney(-5, "RUB")).toBe("-5\u00a0₽");
  });

  it("английский: $20, 690 ₽ и локальные разделители", () => {
    expect(formatMoney(0, "RUB", "en")).toBe("0\u00a0₽");
    expect(formatMoney(1, "RUB", "en")).toBe("1\u00a0₽");
    expect(formatMoney(2, "RUB", "en")).toBe("2\u00a0₽");
    expect(formatMoney(5, "RUB", "en")).toBe("5\u00a0₽");
    expect(formatMoney(11, "RUB", "en")).toBe("11\u00a0₽");
    expect(formatMoney(21, "RUB", "en")).toBe("21\u00a0₽");
    expect(formatMoney(690, "RUB", "en")).toBe("690\u00a0₽");
    expect(formatMoney(2989, "RUB", "en")).toBe("2,989\u00a0₽");
    expect(formatMoney(20, "USD", "en")).toBe("$20");
    expect(formatMoney(5, "EUR", "en")).toBe("5\u00a0€");
    expect(formatMoney(19.99 + 9.99, "USD", "en")).toBe("$29.98");
    expect(formatMoney(5.5, "EUR", "en")).toBe("5.50\u00a0€");
    expect(formatMoney(-5, "RUB", "en")).toBe("-5\u00a0₽");
  });
});

describe("contract/money: monthlyTotals", () => {
  it("1 200 ₽ в год, 500 ₽ в месяц, разовые 900 ₽: в месяц 600 ₽", () => {
    const resources = [
      makeResource({ id: "yearly", price: 1200, currency: "RUB", period: "year" }),
      makeResource({ id: "monthly", price: 500, currency: "RUB", period: "month" }),
      makeResource({ id: "once", price: 900, currency: "RUB", period: "none" }),
    ];
    expect(monthlyTotals(resources)).toEqual({
      byCurrency: { RUB: 600, USD: 0, EUR: 0 },
      withoutPrice: 0,
    });
  });

  it("без цены считается, чужие и балансы не входят, валюты не складываются", () => {
    const resources = [
      makeResource({ id: "year-usd", price: 120, currency: "USD", period: "year" }),
      makeResource({ id: "month-eur", price: 10, currency: "EUR", period: "month" }),
      makeResource({ id: "no-price", price: null, currency: null, period: "month" }),
      makeResource({
        id: "foreign",
        price: 999,
        currency: "RUB",
        period: "month",
        ownership: "other",
      }),
      makeResource({ id: "balance", kind: "balance", price: 500, currency: "RUB", period: "none" }),
    ];
    expect(monthlyTotals(resources)).toEqual({
      byCurrency: { RUB: 0, USD: 10, EUR: 10 },
      withoutPrice: 1,
    });
  });

  it("пустой список", () => {
    expect(monthlyTotals([])).toEqual({
      byCurrency: { RUB: 0, USD: 0, EUR: 0 },
      withoutPrice: 0,
    });
  });
});

describe("contract/money: totals", () => {
  it("декабрь 2026 по данным макета: 33 029 ₽, 300 $, 11 €, без цены 3", () => {
    const resources = mockDecemberResources();
    const result = totals(resources, "2026-12-01", "2026-12-31");
    expect(result).toEqual({
      byCurrency: { RUB: 33029, USD: 300, EUR: 11 },
      withoutPrice: 3,
    });
  });

  it("чужие ресурсы и балансы не входят, валюты не складываются", () => {
    const own = makeResource({ id: "own", price: 10, currency: "RUB", paidUntil: "2026-12-10" });
    const foreign = makeResource({
      id: "foreign",
      price: 999,
      currency: "RUB",
      paidUntil: "2026-12-10",
      ownership: "other",
    });
    const balance = makeResource({
      id: "bal",
      kind: "balance",
      price: 500,
      currency: "USD",
      paidUntil: "2026-12-10",
    });
    const eur = makeResource({ id: "eur", price: 20, currency: "EUR", paidUntil: "2026-12-11" });

    expect(totals([own, foreign, balance, eur], "2026-12-01", "2026-12-31")).toEqual({
      byCurrency: { RUB: 10, USD: 0, EUR: 20 },
      withoutPrice: 0,
    });
    expect(totals([own, foreign, balance, eur])).toEqual({
      byCurrency: { RUB: 10, USD: 0, EUR: 20 },
      withoutPrice: 0,
    });
  });

  it("без диапазона считает каждый ресурс один раз; без цены — ресурсы, а не повторы", () => {
    const noPrice = makeResource({ id: "no-price", price: null, currency: null, paidUntil: "2026-12-03" });
    const monthly = makeResource({ id: "monthly", price: 100, currency: "RUB", paidUntil: "2026-12-05" });
    const state = [noPrice, monthly];

    expect(totals(state)).toEqual({
      byCurrency: { RUB: 100, USD: 0, EUR: 0 },
      withoutPrice: 1,
    });
    // Три месяца повторов: без цены всё равно один ресурс.
    expect(totals(state, "2026-12-01", "2027-02-28")).toEqual({
      byCurrency: { RUB: 300, USD: 0, EUR: 0 },
      withoutPrice: 1,
    });
  });

  it("пустой список и неизвестная валюта", () => {
    expect(totals([])).toEqual({
      byCurrency: { RUB: 0, USD: 0, EUR: 0 },
      withoutPrice: 0,
    });
    const noCurrency = makeResource({
      id: "no-currency",
      price: 100,
      currency: null,
      paidUntil: "2026-12-10",
    });
    expect(totals([noCurrency], "2026-12-01", "2026-12-31")).toEqual({
      byCurrency: { RUB: 0, USD: 0, EUR: 0 },
      withoutPrice: 1,
    });
  });

  it("границы месяца считаются по Москве", () => {
    const november = makeResource({
      id: "edge",
      price: 50,
      currency: "RUB",
      period: "none",
      paidUntil: "2026-11-30",
    });
    // 2026-11-30T22:30Z — это уже 1 декабря 01:30 по Москве, поэтому ноябрьский платёж не входит.
    expect(
      totals([november], new Date("2026-11-30T22:30:00Z"), new Date("2026-12-31T20:59:00Z")),
    ).toEqual({
      byCurrency: { RUB: 0, USD: 0, EUR: 0 },
      withoutPrice: 0,
    });

    const january = makeResource({
      id: "edge-jan",
      price: 50,
      currency: "RUB",
      period: "none",
      paidUntil: "2027-01-01",
    });
    // 2026-12-31T21:30Z — это уже 1 января 00:30 по Москве, поэтому платёж входит.
    expect(
      totals([january], "2026-12-01", new Date("2026-12-31T21:30:00Z")),
    ).toEqual({
      byCurrency: { RUB: 50, USD: 0, EUR: 0 },
      withoutPrice: 0,
    });
  });
});
