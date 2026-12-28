// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import {
  checkSchema,
  incidentSchema,
  loadHistorySchema,
  measurementSchema,
  projectSchema,
  resourceSchema,
  settingsSchema,
} from "../contract/index";
import { App } from "./App";
import { rows as buildRows } from "../contract/index";
import { buildCalendarData, monthShortLabel, monthTitle } from "./calendar/model";
import { describeBadRow } from "./dates/format";
import { buildMonthGrid } from "./calendar/layout";
import * as calendarModel from "./calendar/model";
import { ApiError, apiErrorMessage, isPlaceholderServer } from "./resource";
import { formatShortDuration, shortDateLabel } from "./resource/derive";
import { dictionaries } from "../i18n";
import type { PultStateResponse } from "./state";

const NOW = "2026-11-18T07:00:00.000Z";
const CYRILLIC = /[А-Яа-яЁё]/;

function latinState(overrides: Partial<PultStateResponse> = {}): PultStateResponse {
  const settings = settingsSchema.parse({ locale: "en", showForeign: true });
  return {
    resources: [
      resourceSchema.parse({
        id: "srv-live",
        kind: "server",
        name: "edge-1",
        hoster: "Vendor",
        price: 1000,
        currency: "RUB",
        period: "month",
        paidUntil: "2026-11-21",
        payment: "manual",
        ownership: "own",
        projectIds: ["alpha"],
        breaksWithout: "Checkout",
      }),
      resourceSchema.parse({
        id: "srv-down",
        kind: "server",
        name: "edge-2",
        price: 500,
        currency: "USD",
        period: "month",
        paidUntil: "2026-12-20",
        payment: "manual",
        ownership: "own",
        projectIds: ["beta"],
      }),
      resourceSchema.parse({
        id: "domain-site",
        kind: "domain",
        name: "example.com",
        siteUrl: "https://example.com",
        price: 20,
        currency: "USD",
        period: "year",
        paidUntil: "2026-12-10",
        payment: "manual",
        ownership: "own",
        projectIds: ["alpha"],
      }),
      resourceSchema.parse({
        id: "sub-nodue",
        kind: "subscription",
        name: "model-plan",
        price: null,
        currency: null,
        period: "month",
        paidUntil: null,
        payment: "manual",
        ownership: "own",
        projectIds: ["beta"],
      }),
    ],
    projects: [
      projectSchema.parse({ id: "alpha", name: "Alpha", order: 0 }),
      projectSchema.parse({ id: "beta", name: "Beta", order: 1 }),
    ],
    measurements: [
      measurementSchema.parse({
        id: "m-live",
        resourceId: "srv-live",
        measuredAt: "2026-11-18T06:59:00.000Z",
        cpuPercent: 12,
        memoryUsedGb: 4,
        memoryTotalGb: 8,
        diskPercent: 86,
        disks: [{ mount: "/", totalGb: 100, freeGb: 14, percent: 86 }],
        startedAt: null,
        rebootPending: false,
      }),
      measurementSchema.parse({
        id: "m-down",
        resourceId: "srv-down",
        measuredAt: "2026-11-18T06:58:00.000Z",
        cpuPercent: 20,
        memoryUsedGb: 2,
        memoryTotalGb: 8,
        diskPercent: 30,
        disks: [{ mount: "/", totalGb: 100, freeGb: 70, percent: 30 }],
        startedAt: null,
        rebootPending: false,
      }),
    ],
    checks: [
      checkSchema.parse({
        id: "backup-red",
        kind: "backup",
        target: "Backup A",
        resourceId: "srv-live",
        lastSuccessAt: "2026-11-15T06:30:00.000Z",
        lastErrorAt: "2026-11-18T06:30:00.000Z",
      }),
      checkSchema.parse({
        id: "backup-manual",
        kind: "backup",
        target: "Backup B",
        resourceId: null,
        lastSuccessAt: "2026-11-18T06:30:00.000Z",
        lastErrorAt: null,
        manual: true,
      }),
      checkSchema.parse({
        id: "site-cert",
        kind: "site",
        target: "https://example.com",
        resourceId: "domain-site",
        lastSuccessAt: "2026-11-18T06:30:00.000Z",
        lastErrorAt: null,
        certificateExpiresAt: "2026-11-25T06:30:00.000Z",
      }),
    ],
    modelLimits: [],
    incidents: [
      incidentSchema.parse({
        id: "inc-down",
        kind: "server",
        title: "host maintenance",
        resourceId: "srv-down",
        startedAt: "2026-11-18T05:28:00.000Z",
        endedAt: null,
      }),
    ],
    payments: [],
    paymentLog: [
      {
        id: 1,
        resourceId: "srv-live",
        paidAt: "2026-11-10T09:00:00.000Z",
        fromPaidUntil: "2026-10-21",
        toPaidUntil: "2026-11-21",
        paymentDay: 21,
        source: "manual",
      },
    ],
    settings,
    now: NOW,
    ...overrides,
  };
}

function jsonResponse(status: number, body: unknown): Response {
  return {
    status,
    ok: status >= 200 && status < 300,
    json: async () => body,
  } as unknown as Response;
}

function emptyLatinState(): PultStateResponse {
  return latinState({
    resources: [],
    projects: [],
    measurements: [],
    checks: [],
    incidents: [],
    paymentLog: [],
  });
}

function createdKey(token: string) {
  return {
    id: `mcpk-${token}`,
    name: "Claude Code",
    access: "write",
    createdAt: "2026-11-18T07:00:00.000Z",
    lastUsedAt: null,
    revokedAt: null,
    token,
  };
}

function stubConnectAi(empty: PultStateResponse, post: () => Response) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/state") return jsonResponse(200, empty);
      if (url === "/api/mcp-keys" && init?.method === "POST") return post();
      if (url === "/auth/me") return jsonResponse(200, { name: "Ilya" });
      return jsonResponse(404, { error: "not_found" });
    }),
  );
}

function stubApi(state: PultStateResponse) {
  const history = loadHistorySchema.parse({
    range: "day",
    servers: {
      "srv-live": [
        {
          at: "2026-11-18T06:45:00.000Z",
          cpuAvg: 11,
          cpuMax: 15,
          memoryPercent: 50,
          disks: [{ mount: "/", percent: 86 }],
        },
      ],
    },
    forecast: { "srv-live": [{ mount: "/", days: 10 }] },
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string) => {
      if (input.startsWith("/api/load")) return jsonResponse(200, history);
      if (input === "/api/state") return jsonResponse(200, state);
      return jsonResponse(404, { error: "not_found" });
    }),
  );
}

function cyrillicLeaks(root: ParentNode = document.body): string[] {
  const leaks: string[] = [];
  const text = root.textContent ?? "";
  if (CYRILLIC.test(text)) leaks.push(`text: ${text.match(new RegExp(`.{0,24}${CYRILLIC.source}.{0,24}`))?.[0]}`);
  for (const element of Array.from(root.querySelectorAll("[aria-label],[title],[placeholder]"))) {
    for (const attr of ["aria-label", "title", "placeholder"]) {
      const value = element.getAttribute(attr);
      if (value && CYRILLIC.test(value)) leaks.push(`${attr}="${value}"`);
    }
  }
  return leaks;
}

async function expectEnglishScreen(path: string, state: PultStateResponse, readyText: RegExp) {
  window.history.replaceState(null, "", path);
  stubApi(state);
  const { unmount } = render(<App />);
  await screen.findByRole("heading", { name: "Pult" });
  await waitFor(() => expect(document.body.textContent ?? "").toMatch(readyText));
  expect(cyrillicLeaks()).toEqual([]);
  unmount();
  cleanup();
}

beforeEach(() => {
  localStorage.clear();
  window.history.replaceState(null, "", "/");
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 1440 });
  Object.defineProperty(window, "innerHeight", { configurable: true, value: 900 });
  window.matchMedia = ((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => true,
  })) as unknown as typeof window.matchMedia;
  vi.stubGlobal("requestAnimationFrame", () => 1);
  vi.stubGlobal("cancelAnimationFrame", () => {});
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(() => null);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  window.history.replaceState(null, "", "/");
});

describe("пульт на английском: основные экраны", () => {
  it("Сроки: ни одной кириллицы в тексте, aria-label, title и placeholder", async () => {
    await expectEnglishScreen("/", latinState(), /Due dates|Deadlines|To fix|To pay/);
  });

  it("Связи: ни одной кириллицы в тексте, aria-label, title и placeholder", async () => {
    await expectEnglishScreen("/links", latinState(), /Alpha|Beta|No project/);
  });

  it("Календарь: ни одной кириллицы в тексте, aria-label, title и placeholder", async () => {
    await expectEnglishScreen("/calendar/2026-11", latinState(), /November 2026/);
  });

  it("Нагрузка: ни одной кириллицы в тексте, aria-label, title и placeholder", async () => {
    await expectEnglishScreen("/load", latinState(), /edge-1/);
  });

  it("пустой первый экран на английском и ручная форма без кириллицы", async () => {
    const empty = emptyLatinState();
    window.history.replaceState(null, "", "/");
    stubApi(empty);
    render(<App />);
    await screen.findByRole("heading", { name: "Nothing here yet" });
    expect(document.body.textContent ?? "").toContain("Connect AI");
    expect(document.body.textContent ?? "").toContain("Add manually");
    expect(cyrillicLeaks()).toEqual([]);

    fireEvent.click(screen.getByRole("button", { name: "Add manually" }));
    // Вкладка по умолчанию — Server: под переведённым заголовком не должно
    // оставаться русского ServerConnect.
    expect(screen.getByRole("heading", { name: "Paste on the server" })).toBeTruthy();
    expect(document.body.textContent ?? "").toContain("Get command");
    expect(document.body.textContent ?? "").toContain("Count containers");
    expect(cyrillicLeaks()).toEqual([]);

    fireEvent.click(screen.getByRole("button", { name: "Domain" }));
    expect(document.body.textContent ?? "").toContain("Paid until");
    expect(cyrillicLeaks()).toEqual([]);
  });

  it("ручная форма: ошибки 409 и 400 на английском", async () => {
    const empty = emptyLatinState();
    let status = 409;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url === "/api/state") return jsonResponse(200, empty);
        if (url === "/api/resources" && init?.method === "POST") {
          return jsonResponse(status, {
            error: status === 409 ? "conflict" : "validation_error",
          });
        }
        if (url === "/auth/me") return jsonResponse(200, { name: "Ilya" });
        return jsonResponse(404, { error: "not_found" });
      }),
    );
    render(<App />);
    await screen.findByRole("heading", { name: "Nothing here yet" });
    fireEvent.click(screen.getByRole("button", { name: "Add manually" }));
    fireEvent.click(screen.getByRole("button", { name: "Domain" }));
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "example.com" } });

    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    expect((await screen.findByRole("alert")).textContent).toContain(
      "This resource already exists",
    );
    expect(cyrillicLeaks()).toEqual([]);

    status = 400;
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toContain("Check the form fields"),
    );
    expect(cyrillicLeaks()).toEqual([]);
  });

  it("ручная форма: 401 и forbidden_origin на английском", () => {
    expect(apiErrorMessage(new ApiError(401, ""), "fallback", "en")).toBe(
      "Session expired — sign in again",
    );
    expect(apiErrorMessage(new ApiError(403, "forbidden_origin"), "fallback", "en")).toBe(
      "Request rejected by the server",
    );
  });

  it("ручная форма Server на английском создаёт ресурс с английским именем", async () => {
    const empty = emptyLatinState();
    let createdBody: unknown = null;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url === "/api/state") return jsonResponse(200, empty);
        if (url === "/api/resources" && init?.method === "POST") {
          createdBody = JSON.parse(String(init.body));
          return jsonResponse(201, { id: "srv-new", kind: "server", name: "Server" });
        }
        if (url === "/api/resources/srv-new/builder-key" && init?.method === "POST") {
          return jsonResponse(201, { installCommand: "curl -fsSL https://pult.example/probe.sh | sh" });
        }
        if (url === "/auth/me") return jsonResponse(200, { name: "Ilya" });
        return jsonResponse(404, { error: "not_found" });
      }),
    );
    render(<App />);
    await screen.findByRole("heading", { name: "Nothing here yet" });
    fireEvent.click(screen.getByRole("button", { name: "Add manually" }));
    fireEvent.click(screen.getByRole("button", { name: "Get command" }));
    expect(
      await screen.findByText("curl -fsSL https://pult.example/probe.sh | sh"),
    ).toBeTruthy();
    expect(createdBody).toEqual({ kind: "server", name: "Server" });
    expect(cyrillicLeaks()).toEqual([]);
  });

  it("сервер-заглушка узнаётся и по русскому, и по английскому имени", () => {
    const empty = emptyLatinState();
    for (const name of ["Сервер", "Server"]) {
      const resource = resourceSchema.parse({
        id: `srv-${name}`,
        kind: "server",
        name,
        price: null,
        currency: null,
        period: null,
        paidUntil: null,
        payment: "manual",
        ownership: "own",
        projectIds: [],
      });
      expect(isPlaceholderServer({ ...empty, resources: [resource] }, resource)).toBe(true);
    }
  });

  it("Connect AI: готовый экран на английском без кириллицы", async () => {
    const empty = emptyLatinState();
    stubConnectAi(empty, () => jsonResponse(201, createdKey("pult_mcp_secret")));
    render(<App />);
    await screen.findByRole("heading", { name: "Nothing here yet" });
    fireEvent.click(screen.getByRole("button", { name: "Connect AI" }));
    await waitFor(() =>
      expect(document.querySelector(".cp p.mono")?.textContent ?? "").toContain(
        "pult_mcp_secret",
      ),
    );
    const text = document.body.textContent ?? "";
    expect(text).toContain("Run in your terminal");
    expect(text).toContain("The command contains your key. Pult will only show it this once.");
    expect(text).toContain("Open a new session and tell your AI");
    expect(text).toContain("Connect to Pult and set up my projects");
    expect(screen.getByRole("group", { name: "Program" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Copy command" })).toBeTruthy();
    expect(cyrillicLeaks()).toEqual([]);
  });

  it("Connect AI: 403 показывает английскую ошибку", async () => {
    const empty = emptyLatinState();
    stubConnectAi(empty, () => jsonResponse(403, { error: "forbidden" }));
    render(<App />);
    await screen.findByRole("heading", { name: "Nothing here yet" });
    fireEvent.click(screen.getByRole("button", { name: "Connect AI" }));
    expect((await screen.findByRole("alert")).textContent).toContain(
      "You don't have permission to do this",
    );
    expect(cyrillicLeaks()).toEqual([]);
  });

  it("Connect AI: 409 limit_reached на английском", async () => {
    const empty = emptyLatinState();
    stubConnectAi(empty, () =>
      jsonResponse(409, {
        error: "limit_reached",
        max: 5,
        message: "Не больше 5 действующих ключей MCP. Отзовите лишний ключ.",
      }),
    );
    render(<App />);
    await screen.findByRole("heading", { name: "Nothing here yet" });
    fireEvent.click(screen.getByRole("button", { name: "Connect AI" }));
    expect((await screen.findByRole("alert")).textContent).toContain(
      "At most 5 active MCP keys. Revoke an extra key.",
    );
    expect(cyrillicLeaks()).toEqual([]);
  });

  it("после /api/state с locale: null запомненный язык лендинга главнее русского браузера", async () => {
    localStorage.setItem("pult.locale", "en");
    vi.stubGlobal("navigator", { languages: ["ru-RU", "ru"], language: "ru-RU" });
    const state = latinState({
      settings: settingsSchema.parse({ locale: null, showForeign: true }),
    });
    window.history.replaceState(null, "", "/");
    stubApi(state);
    render(<App />);
    await screen.findByRole("heading", { name: "Pult" });
    await waitFor(() => expect(document.documentElement.lang).toBe("en"));
    await waitFor(() =>
      expect(document.body.textContent ?? "").toMatch(/Due dates|Deadlines|To fix|To pay/),
    );
    expect(cyrillicLeaks()).toEqual([]);
  });

  it("шторка настроек при settings.locale=null берёт язык из pult.locale, а не из браузера", async () => {
    const state = latinState({
      settings: settingsSchema.parse({ locale: null, showForeign: true }),
    });
    window.history.replaceState(null, "", "/");

    localStorage.setItem("pult.locale", "en");
    vi.stubGlobal("navigator", { languages: ["ru-RU", "ru"], language: "ru-RU" });
    stubApi(state);
    const first = render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "Settings" }));
    const enDialog = await screen.findByRole("dialog", { name: "Settings" });
    expect(within(enDialog).getByRole("heading", { name: "Settings" })).toBeTruthy();
    first.unmount();
    cleanup();

    localStorage.setItem("pult.locale", "ru");
    vi.stubGlobal("navigator", { languages: ["en-US", "en"], language: "en-US" });
    stubApi(state);
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "Настройки" }));
    expect(await screen.findByRole("dialog", { name: "Настройки" })).toBeTruthy();
  });

  it("длительность отказа по-английски с for, serversAnswer и язык в списке", () => {
    const state = latinState();
    const list = buildRows(state, state.settings, new Date(NOW), "en");
    const down = list.find((row) => row.kind === "resource" && row.resourceId === "srv-down")!;
    expect(describeBadRow(down, state, new Date(NOW), "en").say.replace(/\u00a0/g, " ")).toBe(
      "not responding for 1 h 32 min",
    );
    expect(dictionaries.en.dates.serversAnswer(1)).toBe("server responding");
    expect(dictionaries.en.dates.serversAnswer(2)).toBe("servers responding");
    expect(dictionaries.en.common.languageRu).toBe("Русский");
    expect(dictionaries.ru.common.languageRu).toBe("Русский");
  });

  it("нагрузка: пик недели и месяца на английском с предлогом at", () => {
    expect(dictionaries.en.load.peak("15%", "November 18, 12:00")).toBe(
      "Peak 15% at November 18, 12:00",
    );
    expect(dictionaries.en.load.peakInDay("15%", "12:00")).toBe("Peak 15% at 12:00");
    expect(dictionaries.ru.load.peak("15%", "18 ноября, 12:00")).toBe(
      "Пик 15% 18 ноября, 12:00",
    );
  });

  it("общие хелперы дат и длительностей из resource/derive понимают язык", () => {
    expect(shortDateLabel("2026-11-16T09:00:00.000Z", NOW, "en").replace(/\u00a0/g, " ")).toBe(
      "November 16",
    );
    expect(formatShortDuration(90 * 60_000, "en").replace(/\u00a0/g, " ")).toBe("1 h 30 min");
    expect(shortDateLabel("2026-11-16T09:00:00.000Z", NOW).replace(/\u00a0/g, " ")).toBe(
      "16 ноября",
    );
  });

  it("календарь: месяц и дни через Intl, неделя с понедельника в обоих языках", () => {
    const state = latinState();
    const title = monthTitle as (year: number, month: number, locale?: string) => string;
    expect(title(2026, 11, "en")).toBe("November 2026");
    expect(title(2026, 11, "ru")).toBe("Ноябрь 2026");
    const short = monthShortLabel as (day: number, locale?: string) => string;
    const november = Math.floor(Date.UTC(2026, 10, 15) / 86_400_000);
    expect(short(november, "en")).toBe("Nov");
    expect(short(november, "ru")).toBe("ноя");
    const weekdayHeaders = (
      calendarModel as unknown as { weekdayHeaders?: (locale: string) => string[] }
    ).weekdayHeaders;
    expect(weekdayHeaders).toBeTypeOf("function");
    expect(weekdayHeaders?.("en")).toEqual(["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"]);
    expect(weekdayHeaders?.("ru")?.[0]).toBe("пн");
    for (const locale of ["ru", "en"] as const) {
      const grid = buildMonthGrid(2027, 3, undefined, locale) as ReturnType<typeof buildMonthGrid>;
      expect(grid.weeks[0]!.days[0]).toMatchObject({ date: "2027-03-01", weekday: 0 });
      expect(grid.weeks[0]!.days[0]!.label).toMatch(/1/);
    }
    const build = buildCalendarData as (
      state: PultStateResponse,
      month: { year: number; month: number },
      now: Date | undefined,
      locale: string,
    ) => ReturnType<typeof buildCalendarData> & { locale?: string };
    const en = build(state, { year: 2026, month: 11 }, undefined, "en");
    expect(en.locale).toBe("en");
    expect(en.pay(en.A, en.B)[0]?.hover).not.toMatch(CYRILLIC);
  });

  it("английские подписи единообразны: no price, not yours, no due date; русские не тронуты", () => {
    expect(dictionaries.en.calendar.withoutPrice(2)).toBe("no price 2");
    expect(dictionaries.en.resources.withoutPrice(2)).toBe("no price 2");
    expect(dictionaries.en.resources.captions.foreign).toBe("not yours");
    expect(dictionaries.en.resources.subtitle.foreign).toBe("not yours");
    expect(dictionaries.en.resources.edit.ownershipOptions.other).toBe("Not yours");
    expect(dictionaries.en.links.foreign).toBe("not yours");
    expect(dictionaries.en.links.noDate).toBe("no due date");
    expect(dictionaries.en.links.phoneNoDate).toBe("no due date");
    expect(dictionaries.en.dates.noDate).toBe("no due date");
    expect(dictionaries.en.dates.noDueTitle).toBe("No due date");
    expect(dictionaries.en.calendar.noDateTitle).toBe("No due date");
    expect(dictionaries.en.resources.captions.noDue).toBe("no due date");

    expect(dictionaries.ru.dates.noDueTitle).toBe("Без срока");
    expect(dictionaries.ru.calendar.noDateTitle).toBe("Без срока");
    expect(dictionaries.ru.resources.withoutPrice(2)).toBe("без цены 2");
    expect(dictionaries.ru.resources.captions.foreign).toBe("чужой");
    expect(dictionaries.ru.dates.noDate).toBe("без срока");
  });
});
