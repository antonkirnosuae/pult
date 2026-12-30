import { describe, expect, it } from "vitest";
import { parseTeamClaudeQuota, TEAMCLAUDE_WINDOWS } from "./teamclaude.js";
import { parseTimewebFinances } from "./timeweb.js";
import { parseOpenRouterCredits } from "./openrouter.js";
import { parseDeepSeekBalance } from "./deepseek.js";
import {
  MAX_DEEPGRAM_PROJECTS,
  parseDeepgramBalances,
  parseDeepgramProjects,
} from "./deepgram.js";
import { parseFalCredits } from "./fal.js";
import { parseProxyApiBalance } from "./proxyapi.js";
import { parseTwoCaptchaBalance, ServiceKeyError } from "./twocaptcha.js";
import {
  parseMobileProxyBalance,
  parseMobileProxyExpiry,
} from "./mobileproxy.js";
import { parseApifyPaidUntil } from "./apify.js";
import {
  dataImpulseAuthorization,
  normalizeDataImpulseLogin,
  parseDataImpulseCredentials,
  parseDataImpulseStats,
} from "./dataimpulse.js";
import {
  parseUpCloudAccount,
  parseUpCloudCredentials,
  upCloudAuthorization,
} from "./upcloud.js";
import {
  RECORDED_APIFY_LIMITS,
  RECORDED_DATAIMPULSE,
  RECORDED_DEEPGRAM_BALANCES,
  RECORDED_DEEPGRAM_PROJECTS,
  RECORDED_DEEPSEEK,
  RECORDED_FAL,
  RECORDED_MOBILPROXY_BALANCE,
  RECORDED_MOBILPROXY_PROXY,
  RECORDED_OPENROUTER,
  RECORDED_PROXYAPI,
  RECORDED_TEAMCLAUDE,
  RECORDED_TIMEWEB,
  RECORDED_TWOCAPTCHA,
  RECORDED_UPCLOUD,
} from "./fixtures.js";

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

    const missing = parseTimewebFinances({
      finances: { balance: 500, currency: "RUB" },
    });
    expect(missing.dailySpend).toBeNull();

    expect(() => parseTimewebFinances({})).toThrow(/finances/);
    expect(() => parseTimewebFinances({ finances: { currency: "RUB" } })).toThrow(/balance/);
  });

  it("OpenRouter: остаток = total_credits - total_usage, ноль при перерасходе, кривые поля — ошибка", () => {
    expect(parseOpenRouterCredits(RECORDED_OPENROUTER)).toEqual({
      amount: 6.75,
      currency: "USD",
    });
    expect(
      parseOpenRouterCredits({ data: { total_credits: "10", total_usage: "3" } }),
    ).toEqual({ amount: 7, currency: "USD" });
    expect(
      parseOpenRouterCredits({ data: { total_credits: 2, total_usage: 3 } }),
    ).toEqual({ amount: 0, currency: "USD" });
    for (const bad of [
      {},
      { data: {} },
      { data: { total_credits: "bad", total_usage: 0 } },
      { data: { total_credits: 10, total_usage: "bad" } },
      { data: { total_credits: Number.NaN, total_usage: 0 } },
      { data: { total_credits: true, total_usage: 0 } },
      { data: { total_credits: -1, total_usage: 0 } },
    ]) {
      expect(() => parseOpenRouterCredits(bad)).toThrow(/OpenRouter/);
    }
  });

  it("DeepSeek: берём только USD из balance_infos, чужую валюту и мусор не пересчитываем", () => {
    expect(parseDeepSeekBalance(RECORDED_DEEPSEEK)).toEqual({
      amount: 8,
      currency: "USD",
    });
    expect(
      parseDeepSeekBalance({
        balance_infos: [{ currency: "usd", total_balance: 9.5 }],
      }),
    ).toEqual({ amount: 9.5, currency: "USD" });
    for (const bad of [
      {},
      { balance_infos: [] },
      { balance_infos: [{ currency: "CNY", total_balance: "100.00" }] },
      { balance_infos: [{ currency: "USD", total_balance: "bad" }] },
      { balance_infos: [{ currency: "USD", total_balance: true }] },
      { balance_infos: [{ currency: "USD", total_balance: "-1" }] },
    ]) {
      expect(() => parseDeepSeekBalance(bad)).toThrow(/DeepSeek/);
    }
  });

  it("Deepgram: проекты только буквы/цифры/дефис, пустой список и сверх предела — ошибка", () => {
    expect(parseDeepgramProjects(RECORDED_DEEPGRAM_PROJECTS)).toEqual([
      "project-1",
      "project-2",
    ]);
    expect(
      parseDeepgramProjects({
        projects: Array.from({ length: MAX_DEEPGRAM_PROJECTS }, (_, index) => ({
          project_id: `project-${index + 1}`,
        })),
      }),
    ).toHaveLength(MAX_DEEPGRAM_PROJECTS);
    for (const bad of [
      {},
      { projects: [] },
      {
        projects: Array.from({ length: MAX_DEEPGRAM_PROJECTS + 1 }, (_, index) => ({
          project_id: `project-${index + 1}`,
        })),
      },
      { projects: [{ project_id: "../other" }] },
      { projects: [{ project_id: "a/b" }] },
      { projects: [{ project_id: "a?b" }] },
      { projects: [{ project_id: "" }] },
      { projects: [{ project_id: 42 }] },
    ]) {
      expect(() => parseDeepgramProjects(bad)).toThrow(/Deepgram/);
    }
  });

  it("Deepgram: остаток — сумма amount в USD, чужие единицы и пустой список — ошибка", () => {
    expect(parseDeepgramBalances(RECORDED_DEEPGRAM_BALANCES)).toEqual({
      amount: 3.75,
      currency: "USD",
    });
    expect(
      parseDeepgramBalances({ balances: [{ amount: "1.25", units: "USD" }] }),
    ).toEqual({ amount: 1.25, currency: "USD" });
    for (const bad of [
      {},
      { balances: [] },
      { balances: [{ amount: 1.5, units: "eur" }] },
      { balances: [{ amount: 1.5, units: "usd" }, { amount: 1, units: "eur" }] },
      { balances: [{ amount: "bad", units: "usd" }] },
      { balances: [{ amount: true, units: "usd" }] },
      { balances: [{ amount: -1, units: "usd" }] },
      { balances: [{ units: "usd" }] },
      { balances: [null] },
    ]) {
      expect(() => parseDeepgramBalances(bad)).toThrow(/Deepgram/);
    }
  });

  it("fal: credits.current_balance в USD; нет credits или другая валюта — ошибка", () => {
    expect(parseFalCredits(RECORDED_FAL)).toEqual({ amount: 9.5, currency: "USD" });
    expect(
      parseFalCredits({ credits: { current_balance: "3.25", currency: "usd" } }),
    ).toEqual({ amount: 3.25, currency: "USD" });
    for (const bad of [
      {},
      { username: "test" },
      { credits: { current_balance: 9.5 } },
      { credits: { current_balance: 9.5, currency: "EUR" } },
      { credits: { current_balance: "bad", currency: "USD" } },
      { credits: { current_balance: true, currency: "USD" } },
      { credits: { current_balance: -1, currency: "USD" } },
    ]) {
      expect(() => parseFalCredits(bad)).toThrow(/Fal/);
    }
  });

  it("ProxyAPI: balance в рублях; ответ с budget отвергается всегда, даже рядом с balance", () => {
    expect(parseProxyApiBalance(RECORDED_PROXYAPI)).toEqual({
      amount: 499.3,
      currency: "RUB",
    });
    for (const bad of [
      {},
      { budget: 100 },
      { balance: "12.5", budget: 999 },
      { balance: 12.5, budget: null },
      { balance: null },
      { balance: "bad" },
      { balance: true },
      { balance: -1 },
      null,
      [],
    ]) {
      expect(() => parseProxyApiBalance(bad)).toThrow(/ProxyAPI/);
    }
  });

  it("2Captcha: errorId 0 и balance в USD; отказ ключа только по кодам ключа, остальные — временная ошибка", () => {
    expect(parseTwoCaptchaBalance(RECORDED_TWOCAPTCHA)).toEqual({
      amount: 5.12,
      currency: "USD",
    });
    expect(parseTwoCaptchaBalance({ errorId: 0, balance: "1.5" })).toEqual({
      amount: 1.5,
      currency: "USD",
    });
    for (const errorCode of ["ERROR_WRONG_USER_KEY", "ERROR_KEY_DOES_NOT_EXIST"]) {
      expect(() => parseTwoCaptchaBalance({ errorId: 1, errorCode })).toThrow(ServiceKeyError);
    }
    for (const body of [
      { errorId: 1, errorCode: "ERROR_TOO_MANY_REQUESTS" },
      { errorId: 1, errorCode: "ERROR_ZERO_BALANCE" },
      { errorId: 1 },
    ]) {
      let caught: unknown;
      try {
        parseTwoCaptchaBalance(body);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(Error);
      expect(caught).not.toBeInstanceOf(ServiceKeyError);
      expect((caught as Error).message).toContain("2Captcha");
    }
    for (const bad of [
      {},
      { errorId: 0 },
      { errorId: "0", balance: 5 },
      { errorId: 0, balance: "bad" },
      { errorId: 0, balance: true },
      { errorId: 0, balance: -1 },
      null,
    ]) {
      expect(() => parseTwoCaptchaBalance(bad)).toThrow(/2Captcha/);
    }
  });


  it("MobileProxy: баланс и самая ранняя дата proxy_exp; формат даты только с YYYY-MM-DD, пустой список без срока", () => {
    expect(parseMobileProxyBalance(RECORDED_MOBILPROXY_BALANCE)).toEqual({ amount: 1500.5 });
    expect(parseMobileProxyBalance({ status: "ok", balance: "12.5" })).toEqual({ amount: 12.5 });
    for (const bad of [
      null,
      [],
      {},
      { status: "err", balance: 10 },
      { status: "ok" },
      { status: "ok", balance: "bad" },
      { status: "ok", balance: true },
      { status: "ok", balance: -1 },
      { status: "ok", balance: Number.NaN },
      { status: "ok", balance: Number.POSITIVE_INFINITY },
    ]) {
      expect(() => parseMobileProxyBalance(bad)).toThrow(/MobileProxy/);
    }

    expect(parseMobileProxyExpiry(RECORDED_MOBILPROXY_PROXY)).toBe("2027-02-01");
    expect(
      parseMobileProxyExpiry({ status: "ok", list: [{ proxy_exp: "2027-02-01" }] }),
    ).toBe("2027-02-01");
    expect(parseMobileProxyExpiry({ status: "ok", list: [] })).toBeNull();
    for (const bad of [
      null,
      [],
      {},
      { status: "err", list: [] },
      { status: "ok" },
      { status: "ok", list: [null] },
      { status: "ok", list: [{}] },
      { status: "ok", list: [{ proxy_exp: 42 }] },
      { status: "ok", list: [{ proxy_exp: "01.02.2027" }] },
      { status: "ok", list: [{ proxy_exp: "2027-2-1" }] },
      { status: "ok", list: [{ proxy_exp: "2027-02-31" }] },
      { status: "ok", list: [{ proxy_exp: "2027-13-01" }] },
      {
        status: "ok",
        list: [
          { proxy_exp: "2027-02-01" },
          { proxy_exp: "bad", proxy_login: "secret-login-marker", proxy_pass: "secret-pass-marker" },
        ],
      },
    ]) {
      let caught: unknown;
      try {
        parseMobileProxyExpiry(bad);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(Error);
      expect((caught as Error).message).toMatch(/MobileProxy/);
      expect((caught as Error).message).not.toContain("secret-login-marker");
      expect((caught as Error).message).not.toContain("secret-pass-marker");
    }
  });

  it("Apify: paidUntil — дата из data.monthlyUsageCycle.endAt (ISO 8601); битый и пустой ответ — ошибка", () => {
    expect(parseApifyPaidUntil(RECORDED_APIFY_LIMITS)).toBe("2026-11-30");
    expect(
      parseApifyPaidUntil({
        data: { monthlyUsageCycle: { endAt: "2026-12-31T21:00:00+03:00" } },
      }),
    ).toBe("2026-12-31");
    expect(
      parseApifyPaidUntil({
        data: { monthlyUsageCycle: { endAt: "2027-01-15" } },
      }),
    ).toBe("2027-01-15");
    for (const bad of [
      null,
      [],
      {},
      { data: null },
      { data: {} },
      { data: { monthlyUsageCycle: null } },
      { data: { monthlyUsageCycle: {} } },
      { data: { monthlyUsageCycle: { endAt: "" } } },
      { data: { monthlyUsageCycle: { endAt: 42 } } },
      { data: { monthlyUsageCycle: { endAt: "30.11.2026" } } },
      { data: { monthlyUsageCycle: { endAt: "2026-11-31T00:00:00.000Z" } } },
      { data: { monthlyUsageCycle: { endAt: "2026-13-01T00:00:00.000Z" } } },
      { data: { monthlyUsageCycle: { endAt: "2026-11-30T25:00:00.000Z" } } },
      { data: { monthlyUsageCycle: { endAt: "2026-11-30 23:59:59" } } },
    ]) {
      expect(() => parseApifyPaidUntil(bad)).toThrow(/Apify/);
    }
  });

  it("DataImpulse: статус ok и traffic_left в байтах → гигабайты с двумя знаками; ошибки и отрицательный остаток", () => {
    expect(parseDataImpulseStats(RECORDED_DATAIMPULSE)).toEqual({ amountGb: 2.5 });
    expect(parseDataImpulseStats({ status: "ok", traffic_left: 1_073_741_824 })).toEqual({
      amountGb: 1,
    });
    expect(parseDataImpulseStats({ status: "ok", traffic_left: "1073741824" })).toEqual({
      amountGb: 1,
    });
    expect(parseDataImpulseStats({ status: "ok", traffic_left: 0 })).toEqual({ amountGb: 0 });
    expect(parseDataImpulseStats({ status: "ok", traffic_left: 5_000_000_000 })).toEqual({
      amountGb: 4.66,
    });
    for (const bad of [
      null,
      [],
      {},
      { status: "error", traffic_left: 1024 },
      { status: "OK", traffic_left: 1024 },
      { status: "ok" },
      { status: "ok", traffic_left: null },
      { status: "ok", traffic_left: -1 },
      { status: "ok", traffic_left: "bad" },
      { status: "ok", traffic_left: true },
      { status: "ok", traffic_left: Number.NaN },
      { status: "ok", traffic_left: Number.POSITIVE_INFINITY },
    ]) {
      expect(() => parseDataImpulseStats(bad)).toThrow(/DataImpulse/);
    }
  });

  it("DataImpulse: логин обрезается по __ и уходит в Basic вместе с паролем; битые сохранённые данные не разбираются", () => {
    expect(normalizeDataImpulseLogin(" proxy-user__country-de ")).toBe("proxy-user");
    expect(normalizeDataImpulseLogin("proxy-user")).toBe("proxy-user");
    expect(normalizeDataImpulseLogin("__only-tail")).toBe("");
    expect(
      parseDataImpulseCredentials(
        JSON.stringify({ login: " proxy-user__country-de ", password: "p:a" }),
      ),
    ).toEqual({ login: "proxy-user", password: "p:a" });
    expect(
      dataImpulseAuthorization({ login: "proxy-user__country-de", password: "p:a" }),
    ).toBe(`Basic ${Buffer.from("proxy-user:p:a").toString("base64")}`);
    for (const bad of [
      "not-json",
      "null",
      "[]",
      "{}",
      JSON.stringify({ login: "proxy", password: "" }),
      JSON.stringify({ login: "__only-tail", password: "p" }),
      JSON.stringify({ login: 1, password: "p" }),
    ]) {
      expect(parseDataImpulseCredentials(bad), bad).toBeNull();
    }
  });

  it("UpCloud: credits в центах доллара делятся на 100, строгий разбор и Basic без обрезки логина", () => {
    expect(parseUpCloudAccount(RECORDED_UPCLOUD)).toEqual({ amount: 12.345, currency: "USD" });
    expect(parseUpCloudAccount({ account: { credits: 0 } })).toEqual({ amount: 0, currency: "USD" });
    for (const bad of [
      {},
      { account: null },
      { account: [] },
      { account: {} },
      { account: { credits: "1234.5" } },
      { account: { credits: null } },
      { account: { credits: true } },
      { account: { credits: -1 } },
      { account: { credits: Number.NaN } },
      { account: { credits: Number.POSITIVE_INFINITY } },
      [{ account: { credits: 100 } }],
    ]) {
      expect(() => parseUpCloudAccount(bad)).toThrow(/UpCloud/);
    }
    const credentials = { login: "sub-user__team", password: "test-upcloud-pass" };
    expect(parseUpCloudCredentials(JSON.stringify(credentials))).toEqual(credentials);
    for (const bad of [
      "not-json",
      "null",
      "[]",
      "{}",
      JSON.stringify({ login: "", password: "x" }),
      JSON.stringify({ login: "sub:user", password: "x" }),
      JSON.stringify({ login: "sub", password: "" }),
      JSON.stringify({ login: "sub" }),
      JSON.stringify({ login: 1, password: "x" }),
    ]) {
      expect(parseUpCloudCredentials(bad), bad).toBeNull();
    }
    expect(upCloudAuthorization(credentials)).toBe(
      `Basic ${Buffer.from("sub-user__team:test-upcloud-pass").toString("base64")}`,
    );
  });
});
