import { afterEach, describe, expect, it, vi } from "vitest";
import {
  resourceSchema,
  resourceStatus,
  rows,
  settingsSchema,
  type Resource,
} from "../../contract/index.js";
import { openDb, type PultDb } from "../db.js";
import { getResource, listResources, upsertResource } from "../resources.repo.js";
import { listModelLimits } from "../telemetry.repo.js";
import { RECORDED_TEAMCLAUDE, RECORDED_TIMEWEB } from "./fixtures.js";
import { createLimitsPoller } from "./poller.js";

const dbs: PultDb[] = [];

afterEach(() => {
  for (const db of dbs.splice(0)) {
    try {
      db.close();
    } catch {
      // уже закрыта
    }
  }
});

function memoryDb(): PultDb {
  const db = openDb(":memory:");
  dbs.push(db);
  return db;
}

function makeResource(overrides: Partial<Record<string, unknown>>): Resource {
  return resourceSchema.parse({
    id: "r-1",
    kind: "subscription",
    name: "Ресурс",
    price: null,
    currency: null,
    period: null,
    paidUntil: null,
    payment: "manual",
    ownership: "own",
    ...overrides,
  });
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function stateOf(db: PultDb) {
  return {
    resources: listResources(db),
    modelLimits: listModelLimits(db),
    checks: [],
    measurements: [],
    incidents: [],
  };
}

describe("server/limits/poller", () => {
  it("записанные ответы TeamClaude и Timeweb: окна, сбросы, привязка по quotaAccount и баланс Timeweb", async () => {
    const db = memoryDb();
    const now = new Date("2026-11-18T07:00:00.000Z"); // 10:00 МСК
    upsertResource(
      db,
      makeResource({
        id: "sub20",
        kind: "subscription",
        name: "Claude Max 20x",
        quotaAccount: "claude-max-20x",
        paidUntil: "2026-12-24",
      }),
    );
    upsertResource(
      db,
      makeResource({
        id: "sub5",
        kind: "subscription",
        name: "Claude Max 5x",
        quotaAccount: "claude-max-5x",
        paidUntil: "2026-12-24",
      }),
    );
    upsertResource(
      db,
      makeResource({
        id: "unbound",
        kind: "subscription",
        name: "Без привязки",
        quotaAccount: "other-account",
      }),
    );
    upsertResource(
      db,
      makeResource({
        id: "tw",
        kind: "balance",
        name: "Timeweb Cloud",
        currency: "RUB",
      }),
    );

    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      if (url.endsWith("/teamclaude/quota")) {
        expect(headers.get("x-api-key")).toBe("tc-key");
        return jsonResponse(RECORDED_TEAMCLAUDE);
      }
      if (url.endsWith("/api/v1/account/finances")) {
        expect(headers.get("authorization")).toBe("Bearer tw-token");
        return jsonResponse(RECORDED_TIMEWEB);
      }
      throw new Error(`неожиданный адрес ${url}`);
    });

    const poller = createLimitsPoller({
      db,
      env: {
        PULT_TEAMCLAUDE_URL: "https://claude.example/teamclaude/quota",
        PULT_TEAMCLAUDE_API_KEY: "tc-key",
        PULT_TIMEWEB_URL: "https://api.timeweb.cloud/api/v1/account/finances",
        TIMEWEB_CLOUD_TOKEN: "tw-token",
      },
      fetch: fetchMock as unknown as typeof fetch,
      now: () => now,
      logger: { warn: vi.fn() },
    });

    await expect(poller.pollOnce()).resolves.toEqual({ teamclaude: "ok", timeweb: "ok" });
    expect(fetchMock).toHaveBeenCalledTimes(2);

    const limits20 = listModelLimits(db).filter((limit) => limit.resourceId === "sub20");
    expect(limits20.map((limit) => limit.window).sort()).toEqual(
      ["fiveHour", "weeklyFable", "weeklyShared", "weeklySonnet"].sort(),
    );
    expect(limits20.find((limit) => limit.window === "fiveHour")).toEqual({
      resourceId: "sub20",
      window: "fiveHour",
      fraction: 0.03,
      resetsAt: new Date(1790239200000).toISOString(),
      measuredAt: now.toISOString(),
    });
    expect(limits20.find((limit) => limit.window === "weeklySonnet")).toMatchObject({
      fraction: 0.27,
      resetsAt: new Date(1790414400000).toISOString(),
    });

    const limits5 = listModelLimits(db).filter((limit) => limit.resourceId === "sub5");
    expect(limits5.map((limit) => limit.window).sort()).toEqual(["fiveHour", "weeklyShared"]);
    expect(listModelLimits(db).filter((limit) => limit.resourceId === "unbound")).toEqual([]);

    const tw = getResource(db, "tw")!;
    expect(tw.currency).toBe("RUB");
    expect(tw.balance).toEqual({
      amount: 4450,
      dailySpend: 288,
      recordedAt: now.toISOString(),
      source: "timeweb",
    });
    // floor(4450 / 288) = 15 суток от 18 ноября → 3 декабря.
    expect(tw.paidUntil).toBe("2026-12-03");
  });

  it("источник молчит 23 и 25 часов: 23 часа — прежние числа и статус, 25 часов — лимит неизвестен, строки нет", async () => {
    const db = memoryDb();
    const t0 = new Date("2026-11-18T07:00:00.000Z");
    let now = t0;
    upsertResource(
      db,
      makeResource({
        id: "sub",
        kind: "subscription",
        name: "Claude Max 20x",
        quotaAccount: "claude-max-20x",
        paidUntil: "2026-12-24",
      }),
    );
    upsertResource(
      db,
      makeResource({
        id: "tw",
        kind: "balance",
        name: "Timeweb Cloud",
        currency: "RUB",
      }),
    );

    const teamClaude = {
      ...RECORDED_TEAMCLAUDE,
      accounts: RECORDED_TEAMCLAUDE.accounts.map((account, index) =>
        index === 0
          ? {
              ...account,
              buckets: {
                ...account.buckets,
                fiveHour: {
                  utilization: 0.95,
                  remaining: 0.05,
                  resetAt: Date.parse("2026-11-25T07:00:00.000Z"),
                  source: "unified5h",
                },
              },
            }
          : account,
      ),
    };

    let fail = false;
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      if (fail) throw new Error("сеть недоступна");
      const url = String(input);
      if (url.endsWith("/teamclaude/quota")) return jsonResponse(teamClaude);
      if (url.endsWith("/account/finances")) return jsonResponse(RECORDED_TIMEWEB);
      throw new Error(`неожиданный адрес ${url}`);
    });
    const poller = createLimitsPoller({
      db,
      env: {
        PULT_TEAMCLAUDE_URL: "https://claude.example/teamclaude/quota",
        PULT_TEAMCLAUDE_API_KEY: "tc-key",
        PULT_TIMEWEB_URL: "https://api.timeweb.cloud/api/v1/account/finances",
        TIMEWEB_CLOUD_TOKEN: "tw-token",
      },
      fetch: fetchMock as unknown as typeof fetch,
      now: () => now,
      logger: { warn: vi.fn() },
    });

    await expect(poller.pollOnce()).resolves.toEqual({ teamclaude: "ok", timeweb: "ok" });
    const settings = settingsSchema.parse({});
    const sub = getResource(db, "sub")!;

    now = new Date(t0.getTime() + 23 * 3_600_000);
    fail = true;
    await expect(poller.pollOnce()).resolves.toEqual({ teamclaude: "error", timeweb: "error" });

    // Прежние числа остались с временем замера.
    expect(listModelLimits(db).find((limit) => limit.resourceId === "sub")?.measuredAt).toBe(
      t0.toISOString(),
    );
    expect(getResource(db, "tw")?.balance?.recordedAt).toBe(t0.toISOString());
    expect(getResource(db, "tw")?.balance?.amount).toBe(4450);

    const state23 = stateOf(db);
    expect(resourceStatus(sub, state23, settings, now)).toBe("yellow");
    const rows23 = rows(state23, settings, now);
    expect(rows23.find((row) => row.kind === "limit")).toMatchObject({
      id: "limit:sub",
      status: "yellow",
      section: "bad",
    });
    expect(rows23.find((row) => row.id === "resource:tw")).toMatchObject({
      status: "green",
      due: "2026-12-03",
    });

    now = new Date(t0.getTime() + 25 * 3_600_000);
    await expect(poller.pollOnce()).resolves.toEqual({ teamclaude: "error", timeweb: "error" });
    const state25 = stateOf(db);
    expect(resourceStatus(sub, state25, settings, now)).toBe("green");
    const rows25 = rows(state25, settings, now);
    expect(rows25.some((row) => row.kind === "limit")).toBe(false);
    expect(rows25.find((row) => row.id === "resource:tw")).toMatchObject({
      status: "none",
      due: null,
      label: "без срока",
    });
  });

  it("расход 0: срока у баланса нет, ошибки нет", async () => {
    const db = memoryDb();
    const now = new Date("2026-11-18T07:00:00.000Z");
    upsertResource(
      db,
      makeResource({
        id: "tw",
        kind: "balance",
        name: "Timeweb Cloud",
        currency: "RUB",
      }),
    );
    const fetchMock = vi.fn(async () =>
      jsonResponse({
        finances: {
          balance: 500,
          currency: "RUB",
          hourly_cost: 12,
          hourly_fee: 0,
          monthly_cost: 0,
          monthly_fee: 0,
        },
      }),
    );
    const poller = createLimitsPoller({
      db,
      env: {
        PULT_TIMEWEB_URL: "https://api.timeweb.cloud/api/v1/account/finances",
        TIMEWEB_CLOUD_TOKEN: "tw-token",
      },
      fetch: fetchMock as unknown as typeof fetch,
      now: () => now,
      logger: { warn: vi.fn() },
    });

    await expect(poller.pollOnce()).resolves.toEqual({ teamclaude: "disabled", timeweb: "ok" });
    const tw = getResource(db, "tw")!;
    expect(tw.balance).toEqual({
      amount: 500,
      dailySpend: 0,
      recordedAt: now.toISOString(),
      source: "timeweb",
    });
    expect(tw.paidUntil).toBeNull();

    const settings = settingsSchema.parse({});
    const state = stateOf(db);
    expect(resourceStatus(tw, state, settings, now)).toBe("none");
    expect(rows(state, settings, now).find((row) => row.id === "resource:tw")).toMatchObject({
      status: "none",
      due: null,
      label: "без срока",
    });
  });

  it("нет ключей — источники молча выключены: ни запроса, ни ошибки", async () => {
    const db = memoryDb();
    const fetchMock = vi.fn();
    const warn = vi.fn();
    const poller = createLimitsPoller({
      db,
      env: {},
      fetch: fetchMock as unknown as typeof fetch,
      logger: { warn },
    });
    poller.start();
    await expect(poller.pollOnce()).resolves.toEqual({
      teamclaude: "disabled",
      timeweb: "disabled",
    });
    await poller.stop();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  it("ошибка одного источника не мешает другому, прежние данные не стираются", async () => {
    const db = memoryDb();
    const now = new Date("2026-11-18T07:00:00.000Z");
    upsertResource(
      db,
      makeResource({
        id: "sub",
        kind: "subscription",
        name: "Claude Max 20x",
        quotaAccount: "claude-max-20x",
      }),
    );
    upsertResource(db, makeResource({ id: "tw", kind: "balance", name: "Timeweb Cloud" }));

    let teamFails = false;
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/teamclaude/quota")) {
        if (teamFails) return jsonResponse({ error: "нет" }, 503);
        return jsonResponse(RECORDED_TEAMCLAUDE);
      }
      if (url.endsWith("/account/finances")) return jsonResponse(RECORDED_TIMEWEB);
      throw new Error(`неожиданный адрес ${url}`);
    });
    const warn = vi.fn();
    const poller = createLimitsPoller({
      db,
      env: {
        PULT_TEAMCLAUDE_URL: "https://claude.example/teamclaude/quota",
        PULT_TEAMCLAUDE_API_KEY: "tc-key",
        PULT_TIMEWEB_URL: "https://api.timeweb.cloud/api/v1/account/finances",
        TIMEWEB_CLOUD_TOKEN: "tw-token",
      },
      fetch: fetchMock as unknown as typeof fetch,
      now: () => now,
      logger: { warn },
    });

    await poller.pollOnce();
    expect(listModelLimits(db)).toHaveLength(4);
    teamFails = true;
    await expect(poller.pollOnce()).resolves.toEqual({ teamclaude: "error", timeweb: "ok" });
    expect(listModelLimits(db)).toHaveLength(4);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain("HTTP 503");
  });

  it("успешный ответ TeamClaude без окна или аккаунта сразу убирает исчезнувшие лимиты", async () => {
    const db = memoryDb();
    const t0 = new Date("2026-11-18T07:00:00.000Z");
    let now = t0;
    upsertResource(
      db,
      makeResource({
        id: "sub20",
        kind: "subscription",
        name: "Claude Max 20x",
        quotaAccount: "claude-max-20x",
        paidUntil: "2026-12-24",
      }),
    );
    upsertResource(
      db,
      makeResource({
        id: "sub5",
        kind: "subscription",
        name: "Claude Max 5x",
        quotaAccount: "claude-max-5x",
        paidUntil: "2026-12-24",
      }),
    );

    type Fixture = {
      accounts: Array<{ name: string; buckets: Record<string, unknown> }>;
    };
    const firstBody = JSON.parse(JSON.stringify(RECORDED_TEAMCLAUDE)) as Fixture;
    firstBody.accounts[0]!.buckets.weeklySonnet = {
      utilization: 0.95,
      remaining: 0.05,
      resetAt: Date.parse("2026-11-25T07:00:00.000Z"),
      source: "unified7dSonnet",
    };
    const secondBody = JSON.parse(JSON.stringify(RECORDED_TEAMCLAUDE)) as Fixture;
    secondBody.accounts = secondBody.accounts.filter((account) => account.name !== "claude-max-5x");
    delete secondBody.accounts.find((account) => account.name === "claude-max-20x")!.buckets
      .weeklySonnet;

    let phase = 0;
    const fetchMock = vi.fn(async () =>
      jsonResponse(phase === 0 ? firstBody : secondBody),
    );
    const poller = createLimitsPoller({
      db,
      env: {
        PULT_TEAMCLAUDE_URL: "https://claude.example/teamclaude/quota",
        PULT_TEAMCLAUDE_API_KEY: "tc-key",
      },
      fetch: fetchMock as unknown as typeof fetch,
      now: () => now,
      logger: { warn: vi.fn() },
    });

    await expect(poller.pollOnce()).resolves.toEqual({ teamclaude: "ok", timeweb: "disabled" });
    const settings = settingsSchema.parse({});
    const sub20 = getResource(db, "sub20")!;
    expect(
      listModelLimits(db).find((limit) => limit.resourceId === "sub20" && limit.window === "weeklySonnet"),
    ).toMatchObject({ fraction: 0.95 });
    expect(resourceStatus(sub20, stateOf(db), settings, now)).toBe("yellow");
    expect(rows(stateOf(db), settings, now).some((row) => row.id === "limit:sub20")).toBe(true);

    now = new Date(t0.getTime() + 10 * 60_000);
    phase = 1;
    await expect(poller.pollOnce()).resolves.toEqual({ teamclaude: "ok", timeweb: "disabled" });

    const limits20 = listModelLimits(db).filter((limit) => limit.resourceId === "sub20");
    expect(limits20.map((limit) => limit.window).sort()).toEqual(
      ["fiveHour", "weeklyFable", "weeklyShared"].sort(),
    );
    expect(listModelLimits(db).filter((limit) => limit.resourceId === "sub5")).toEqual([]);
    expect(limits20.every((limit) => limit.measuredAt === now.toISOString())).toBe(true);

    const state = stateOf(db);
    expect(resourceStatus(sub20, state, settings, now)).toBe("green");
    expect(resourceStatus(getResource(db, "sub5")!, state, settings, now)).toBe("green");
    expect(rows(state, settings, now).some((row) => row.kind === "limit")).toBe(false);
  });

  it("stop() гасит таймер и дожидается текущего опроса", async () => {
    const db = memoryDb();
    const now = new Date("2026-11-18T07:00:00.000Z");
    upsertResource(db, makeResource({ id: "tw", kind: "balance", name: "Timeweb Cloud" }));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let calls = 0;
    const fetchMock = vi.fn(async () => {
      calls += 1;
      await gate;
      return jsonResponse(RECORDED_TIMEWEB);
    });
    const poller = createLimitsPoller({
      db,
      env: { TIMEWEB_CLOUD_TOKEN: "tw-token" },
      fetch: fetchMock as unknown as typeof fetch,
      now: () => now,
      intervalMs: 20,
      logger: { warn: vi.fn() },
    });

    poller.start();
    await vi.waitFor(() => expect(calls).toBe(1));
    let settled = false;
    const stopping = poller.stop().then(() => {
      settled = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(settled).toBe(false);
    release();
    await stopping;
    expect(settled).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(calls).toBe(1);
  });

  it("параллельный вызов pollOnce не запускает второй опрос", async () => {
    const db = memoryDb();
    const now = new Date("2026-11-18T07:00:00.000Z");
    upsertResource(
      db,
      makeResource({
        id: "tw",
        kind: "balance",
        name: "Timeweb Cloud",
      }),
    );
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fetchMock = vi.fn(async () => {
      await gate;
      return jsonResponse(RECORDED_TIMEWEB);
    });
    const poller = createLimitsPoller({
      db,
      env: {
        PULT_TIMEWEB_URL: "https://api.timeweb.cloud/api/v1/account/finances",
        TIMEWEB_CLOUD_TOKEN: "tw-token",
      },
      fetch: fetchMock as unknown as typeof fetch,
      now: () => now,
      logger: { warn: vi.fn() },
    });

    const first = poller.pollOnce();
    const second = poller.pollOnce();
    expect(second).toBe(first);
    release();
    await Promise.all([first, second]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
