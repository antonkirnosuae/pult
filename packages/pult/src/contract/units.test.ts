import { describe, expect, it } from "vitest";
import {
  BYTES_PER_GIB,
  bytesToGigabytes,
  formatGigabytes,
  isBalanceFresh,
  monthlyTotals,
  resourceDueDate,
  resourceSchema,
  totals,
  withBalanceDue,
  type Resource,
} from "./index.js";

const NOW = new Date("2026-11-18T10:00:00+03:00");

function balanceResource(
  balance: Record<string, unknown>,
  overrides: Record<string, unknown> = {},
): Resource {
  return resourceSchema.parse({
    id: "bal-1",
    kind: "balance",
    name: "DataImpulse",
    price: null,
    currency: "RUB",
    period: null,
    paidUntil: "2026-11-21",
    payment: "manual",
    ownership: "own",
    balance: {
      amount: 100,
      dailySpend: 10,
      recordedAt: NOW.toISOString(),
      ...balance,
    },
    ...overrides,
  });
}

describe("contract/units: гигабайты трафика", () => {
  it("байты переводятся в гигабайты (1024^3) и округляются до двух знаков", () => {
    expect(bytesToGigabytes(0)).toBe(0);
    expect(bytesToGigabytes(BYTES_PER_GIB)).toBe(1);
    expect(bytesToGigabytes(2.5 * BYTES_PER_GIB)).toBe(2.5);
    expect(bytesToGigabytes(5_000_000_000)).toBe(4.66);
    expect(bytesToGigabytes(1.5 * BYTES_PER_GIB)).toBe(1.5);
    for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => bytesToGigabytes(bad)).toThrow(RangeError);
    }
  });

  it("ГБ показываются с двумя знаками и единицей на обоих языках", () => {
    expect(formatGigabytes(12.34, "ru")).toBe("12,34\u00a0ГБ");
    expect(formatGigabytes(1, "ru")).toBe("1,00\u00a0ГБ");
    expect(formatGigabytes(1234.5, "ru")).toBe("1\u00a0234,50\u00a0ГБ");
    expect(formatGigabytes(12.34, "en")).toBe("12.34\u00a0GB");
    expect(formatGigabytes(1234.5, "en")).toBe("1,234.50\u00a0GB");
  });

  it("старый баланс без unit читается без изменений и срок считается как раньше", () => {
    const raw = {
      amount: 4450,
      dailySpend: 635.7,
      recordedAt: "2026-11-18T10:00:00+03:00",
      source: "manual",
    };
    const resource = balanceResource(raw, { paidUntil: null });
    expect(resource.balance).toEqual(raw);
    expect("unit" in (resource.balance as object)).toBe(false);
    expect(resourceDueDate(resource, NOW)).toBe("2026-11-25");
    expect(withBalanceDue({ ...resource, paidUntil: null }, NOW).paidUntil).toBe("2026-11-25");
  });

  it("остаток в ГБ не входит в денежные суммы и не даёт прогноза срока; свежесть API-источника та же", () => {
    const gigabytes = balanceResource(
      {
        amount: 500,
        dailySpend: 10,
        source: "dataimpulse",
        unit: "GB",
      },
      { currency: "RUB", paidUntil: "2026-11-21" },
    );
    expect(gigabytes.balance?.unit).toBe("GB");
    expect(isBalanceFresh(gigabytes.balance!, NOW)).toBe(true);
    expect(resourceDueDate(gigabytes, NOW)).toBeNull();
    expect(withBalanceDue(gigabytes, NOW).paidUntil).toBeNull();
    expect(totals([gigabytes])).toEqual({
      byCurrency: { RUB: 0, USD: 0, EUR: 0 },
      withoutPrice: 0,
    });
    expect(monthlyTotals([gigabytes])).toEqual({
      byCurrency: { RUB: 0, USD: 0, EUR: 0 },
      withoutPrice: 0,
    });
  });
});
