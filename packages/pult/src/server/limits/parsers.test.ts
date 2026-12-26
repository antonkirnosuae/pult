import { describe, expect, it } from "vitest";
import { parseTeamClaudeQuota, TEAMCLAUDE_WINDOWS } from "./teamclaude.js";
import { parseTimewebFinances } from "./timeweb.js";
import { RECORDED_TEAMCLAUDE, RECORDED_TIMEWEB } from "./fixtures.js";

describe("server/limits: записанные ответы", () => {
  it("TeamClaude: окна и время сброса разобраны; ответ без одного из окон не роняет остальные", () => {
    expect(TEAMCLAUDE_WINDOWS).toEqual([
      "fiveHour",
      "weeklyShared",
      "weeklySonnet",
      "weeklyFable",
    ]);
    const accounts = parseTeamClaudeQuota(RECORDED_TEAMCLAUDE);
    expect(accounts.map((account) => account.name)).toEqual([
      "claude-max-20x",
      "claude-max-5x",
      "only-fable",
    ]);

    const full = accounts[0]!;
    expect(full.windows).toEqual([
      {
        window: "fiveHour",
        utilization: 0.03,
        resetAt: new Date(1790239200000).toISOString(),
      },
      {
        window: "weeklyShared",
        utilization: 0.01,
        resetAt: new Date(1790414400000).toISOString(),
      },
      {
        window: "weeklySonnet",
        utilization: 0.27,
        resetAt: new Date(1790414400000).toISOString(),
      },
      {
        window: "weeklyFable",
        utilization: 0.04,
        resetAt: new Date(1790414400000).toISOString(),
      },
    ]);

    const partial = accounts[1]!;
    expect(partial.windows.map((window) => window.window)).toEqual(["fiveHour", "weeklyShared"]);
    expect(partial.windows[0]).toEqual({
      window: "fiveHour",
      utilization: 0.07,
      resetAt: new Date(1790229840000).toISOString(),
    });

    expect(accounts[2]!.windows).toEqual([
      { window: "weeklyFable", utilization: 0.5, resetAt: null },
    ]);
  });

  it("TeamClaude: битый корень — ошибка источника, а кривое окно пропускается", () => {
    expect(() => parseTeamClaudeQuota({})).toThrow(/TeamClaude: в ответе нет accounts/);
    expect(() => parseTeamClaudeQuota(null)).toThrow(/TeamClaude: в ответе нет accounts/);
    const accounts = parseTeamClaudeQuota({
      accounts: [
        {
          name: "acc",
          buckets: {
            fiveHour: { utilization: "много", resetAt: "2026-11-18T10:00:00Z" },
            weeklyShared: { utilization: 0.4, resetAt: "2026-11-20T10:00:00Z" },
          },
        },
      ],
    });
    expect(accounts).toEqual([
      {
        name: "acc",
        windows: [
          {
            window: "weeklyShared",
            utilization: 0.4,
            resetAt: "2026-11-20T10:00:00.000Z",
          },
        ],
      },
    ]);
  });

  it("Timeweb: баланс и расход в день из записанного ответа", () => {
    expect(parseTimewebFinances(RECORDED_TIMEWEB)).toEqual({
      balance: 4450,
      currency: "RUB",
      dailySpend: 288,
    });
  });

  it("Timeweb: плата со скидкой важнее стоимости, месячный fallback делится на 30, ноль — не ошибка", () => {
    const withDiscount = parseTimewebFinances({
      finances: { balance: 100, currency: "rub", hourly_cost: 12, hourly_fee: 10 },
    });
    expect(withDiscount).toEqual({ balance: 100, currency: "RUB", dailySpend: 240 });

    const monthly = parseTimewebFinances({
      finances: { balance: 300, currency: "RUB", monthly_cost: 900 },
    });
    expect(monthly.dailySpend).toBe(30);

    const zero = parseTimewebFinances({
      finances: { balance: 500, currency: "RUB", hourly_cost: 12, hourly_fee: 0, monthly_cost: 0 },
    });
    expect(zero.dailySpend).toBe(0);

    expect(() => parseTimewebFinances({})).toThrow(/finances/);
    expect(() => parseTimewebFinances({ finances: { currency: "RUB" } })).toThrow(/balance/);
  });
});
