import { describe, expect, it } from "vitest";
import { forecastDiskDays } from "./forecast.js";

const DAY = 86_400_000;
const NOW = new Date("2026-11-18T10:00:00.000Z");

function sample(daysAgo: number, usedGb: number, totalGb = 100) {
  return {
    at: new Date(NOW.getTime() - daysAgo * DAY).toISOString(),
    usedGb,
    totalGb,
  };
}

describe("contract/forecast: прямая по занятым гигабайтам за 7 дней", () => {
  it("рост 2 ГБ в день при 20 ГБ свободных → 10 полных дней", () => {
    // 7 дней назад занято 66 ГБ, сейчас 80 ГБ, всего 100 ГБ (свободно 20).
    expect(forecastDiskDays([sample(7, 66), sample(0, 80)], NOW)).toBe(10);
  });

  it("данные покрывают только 2 дня → null", () => {
    expect(forecastDiskDays([sample(2, 70), sample(0, 80)], NOW)).toBeNull();
  });

  it("место не убывает (стоит на месте или освобождается) → null", () => {
    expect(forecastDiskDays([sample(7, 70), sample(0, 70)], NOW)).toBeNull();
    expect(forecastDiskDays([sample(7, 80), sample(0, 70)], NOW)).toBeNull();
  });

  it("больше 60 дней → null, ровно 60 дней → 60", () => {
    // 0.5 ГБ/день: остаток 50 ГБ = 100 дней; остаток 30 ГБ = 60 дней.
    expect(forecastDiskDays([sample(7, 46.5), sample(0, 50)], NOW)).toBeNull();
    expect(forecastDiskDays([sample(7, 66.5), sample(0, 70)], NOW)).toBe(60);
  });

  it("пусто, нет объёма/дат, будущие замеры и старше 7 дней → null", () => {
    expect(forecastDiskDays([], NOW)).toBeNull();
    expect(forecastDiskDays([sample(0, 80, 0)], NOW)).toBeNull();
    expect(forecastDiskDays([{ at: "битая дата", usedGb: 50, totalGb: 100 }, sample(0, 80)], NOW)).toBeNull();
    expect(
      forecastDiskDays(
        [
          { at: new Date(NOW.getTime() + DAY).toISOString(), usedGb: 60, totalGb: 100 },
          sample(0, 80),
        ],
        NOW,
      ),
    ).toBeNull();
    // Покрытие считается только внутри последних 7 дней: остаются 6 дней, рост 8/6 ГБ/день → 15 дней.
    expect(forecastDiskDays([sample(10, 60), sample(6, 72), sample(0, 80)], NOW)).toBe(15);
    expect(forecastDiskDays([sample(10, 60), sample(0, 80)], NOW)).toBeNull();
  });

  it("диск уже заполнен → 0 дней; неравномерные замеры дают прямую", () => {
    expect(forecastDiskDays([sample(6, 95), sample(3, 102.5), sample(0, 110)], NOW)).toBe(0);
    // Точки на прямой y = 60 + 2x (x — дни от сейчас): 0 дней назад 60, 3 дня 54, 7 дней 46.
    expect(forecastDiskDays([sample(7, 46), sample(3, 54), sample(0, 60)], NOW)).toBe(20);
  });
});
