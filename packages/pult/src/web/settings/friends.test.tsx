// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import {
  resourceSchema,
  settingsSchema,
  type Resource,
  type Settings,
} from "../../contract/index";
import { App } from "../App";
import { PultStateController, type PultStateResponse } from "../state";
import { SettingsContent } from "./index";
import {
  EMPTY_CHANNEL_TEXT,
  latestDeliveredAlertAt,
  webhookSourceFromSettings,
} from "./AlertChannel";
import { inviteNoteText } from "./InvitePanel";

const NOW = "2026-12-28T10:00:00.000Z";

function settings(
  overrides: Partial<Settings & { webhookConfigured?: boolean; webhookSource?: "env" | "space" | null }> = {},
): Settings & { webhookConfigured?: boolean; webhookSource?: "env" | "space" | null } {
  return {
    ...settingsSchema.parse({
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
      locale: "ru",
    }),
    ...overrides,
  };
}

function resource(overrides: Partial<Resource> = {}): Resource {
  return resourceSchema.parse({
    id: "srv",
    kind: "server",
    name: "srv",
    price: null,
    currency: null,
    period: "month",
    paidUntil: "2026-12-31",
    payment: "manual",
    ownership: "own",
    projectIds: [],
    ...overrides,
  });
}

function state(overrides: Partial<PultStateResponse> = {}): PultStateResponse {
  return {
    resources: [resource()],
    projects: [],
    measurements: [],
    checks: [],
    modelLimits: [],
    incidents: [],
    payments: [],
    paymentLog: [],
    settings: settings(),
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

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeController(
  initial: PultStateResponse,
  fetchImpl: (input: string, init?: RequestInit) => Promise<Response>,
): PultStateController {
  const controller = new PultStateController({
    fetchImpl,
    document: null,
    now: () => Date.parse(initial.now),
  });
  controller.replaceState(initial);
  return controller;
}

function renderSettings(
  initial: PultStateResponse,
  fetchImpl: (input: string, init?: RequestInit) => Promise<Response>,
) {
  const controller = makeController(initial, fetchImpl);
  const result = render(
    <SettingsContent
      controller={controller}
      initialState={initial}
      motion
      setMotion={vi.fn()}
      theme="sys"
      setTheme={vi.fn()}
    />,
  );
  return { ...result, controller };
}

function channelSection(): HTMLElement {
  const heading = screen.getByRole("heading", { name: "Куда писать о проблемах" });
  const section = heading.closest("section");
  if (!section) throw new Error("нет раздела канала тревог");
  return section;
}

async function openAppSettings(fetchMock: ReturnType<typeof vi.fn>): Promise<HTMLElement> {
  vi.stubGlobal("fetch", fetchMock);
  render(<App />);
  fireEvent.click(await screen.findByRole("button", { name: "Настройки" }));
  return await screen.findByRole("dialog", { name: "Настройки" });
}

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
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
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(() => null);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  sessionStorage.clear();
  window.history.replaceState(null, "", "/");
});

describe("настройки: «Приглашения» по isOwner", () => {
  it("критерий 1: isOwner=false — раздела нет и /api/invites не уходит; isOwner=true — раздел и строки", async () => {
    let owner = false;
    const invitesCalls: string[] = [];
    const invites = [
      {
        id: "inv-acc",
        label: "Лена",
        createdAt: "2026-12-20T10:00:00.000Z",
        expiresAt: "2026-12-27T10:00:00.000Z",
        usedBySub: "sub-kirill",
        usedByName: "Кирилл",
        usedAt: "2026-12-27T12:00:00.000Z",
        revokedAt: null,
      },
      {
        id: "inv-wait",
        label: "Лена",
        createdAt: "2026-12-28T10:00:00.000Z",
        expiresAt: "2027-01-03T10:00:00.000Z",
        usedBySub: null,
        usedByName: null,
        usedAt: null,
        revokedAt: null,
      },
      {
        id: "inv-expired",
        label: "Просроченная",
        createdAt: "2026-12-01T10:00:00.000Z",
        expiresAt: "2026-12-20T10:00:00.000Z",
        usedBySub: null,
        usedByName: null,
        usedAt: null,
        revokedAt: null,
      },
      {
        id: "inv-revoked",
        label: "Отозванная",
        createdAt: "2026-12-20T10:00:00.000Z",
        expiresAt: "2027-01-03T10:00:00.000Z",
        usedBySub: null,
        usedByName: null,
        usedAt: null,
        revokedAt: "2026-12-28T09:00:00.000Z",
      },
    ];
    const fetchImpl = vi.fn(async (input: string, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url === "/auth/me") return jsonResponse(200, { name: "Илья", isOwner: owner });
      if (url === "/api/telegram") return jsonResponse(200, { available: true, link: null });
      if (url === "/api/alerts") return jsonResponse(200, { alerts: [] });
      if (url === "/api/mcp-keys") return jsonResponse(200, []);
      if (url === "/api/invites" && method === "GET") {
        invitesCalls.push(url);
        return jsonResponse(200, invites);
      }
      return jsonResponse(404, { error: "not_found" });
    });

    const guest = renderSettings(state(), fetchImpl);
    await screen.findByText(EMPTY_CHANNEL_TEXT);
    expect(screen.queryByRole("heading", { name: "Приглашения" })).toBeNull();
    expect(invitesCalls).toEqual([]);
    guest.unmount();

    owner = true;
    renderSettings(state(), fetchImpl);
    expect(await screen.findByRole("heading", { name: "Приглашения" })).toBeTruthy();
    expect(await screen.findByText("Кирилл")).toBeTruthy();
    expect(screen.getByText("Пользуется с 27 декабря")).toBeTruthy();
    expect(screen.getByText("Лена")).toBeTruthy();
    expect(screen.getByText("Ссылка действует ещё 6 дней")).toBeTruthy();
    expect(screen.queryByText("Просроченная")).toBeNull();
    expect(screen.queryByText("Отозванная")).toBeNull();
    expect(invitesCalls).toEqual(["/api/invites"]);
  });

  it("«Отозвать» спрашивает подтверждение как ключ ИИ и удаляет только после согласия", async () => {
    const deletes: string[] = [];
    const fetchImpl = vi.fn(async (input: string, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url === "/auth/me") return jsonResponse(200, { name: "Илья", isOwner: true });
      if (url === "/api/telegram") return jsonResponse(200, { available: true, link: null });
      if (url === "/api/alerts") return jsonResponse(200, { alerts: [] });
      if (url === "/api/mcp-keys") return jsonResponse(200, []);
      if (url === "/api/invites" && method === "GET") {
        return jsonResponse(200, [
          {
            id: "inv-wait",
            label: "Лена",
            createdAt: "2026-12-28T10:00:00.000Z",
            expiresAt: "2027-01-03T10:00:00.000Z",
            usedBySub: null,
            usedByName: null,
            usedAt: null,
            revokedAt: null,
          },
        ]);
      }
      if (url === "/api/invites/inv-wait" && method === "DELETE") {
        deletes.push(url);
        return { status: 204, ok: true, json: async () => null } as unknown as Response;
      }
      return jsonResponse(404, { error: "not_found" });
    });
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    renderSettings(state(), fetchImpl);
    const revokeButton = await screen.findByRole("button", {
      name: "Отозвать приглашение для Лены",
    });
    expect(revokeButton.textContent).toBe("Отозвать");
    fireEvent.click(revokeButton);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(confirm.mock.calls[0]![0]).toContain("Отозвать приглашение");
    expect(deletes).toEqual([]);
    expect(screen.getByText("Лена")).toBeTruthy();

    confirm.mockReturnValue(true);
    fireEvent.click(revokeButton);
    await waitFor(() => expect(deletes).toEqual(["/api/invites/inv-wait"]));
    await waitFor(() => expect(screen.queryByText("Лена")).toBeNull());
  });
});

describe("настройки: «Куда писать о проблемах»", () => {
  it("критерий 2: третий опрос после подключения даёт Telegram, строка меняется без перезагрузки; окно открыто сразу с opener=null", async () => {
    vi.useFakeTimers();
    try {
      const expiresAt = new Date(Date.now() + 15 * 60_000).toISOString();
      let getCalls = 0;
      let postCalls = 0;
      const fetchImpl = vi.fn(async (input: string, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (url === "/api/telegram" && method === "GET") {
          getCalls += 1;
          if (getCalls === 1) return jsonResponse(200, { available: true, link: null });
          if (getCalls - 1 === 3) {
            return jsonResponse(200, {
              available: true,
              link: { username: "kirill_dev", linkedAt: "2026-12-27T12:00:00.000Z" },
            });
          }
          return jsonResponse(200, { available: true, link: null });
        }
        if (url === "/api/telegram/link" && method === "POST") {
          postCalls += 1;
          return jsonResponse(201, {
            url: "https://t.me/pult_bot?start=code",
            expiresAt,
          });
        }
        if (url === "/auth/me") return jsonResponse(200, { name: "Друг", isOwner: false });
        if (url === "/api/alerts") return jsonResponse(200, { alerts: [] });
        if (url === "/api/mcp-keys") return jsonResponse(200, []);
        return jsonResponse(404, { error: "not_found" });
      });
      const popup = {
        opener: {} as unknown,
        location: { href: "", assign: vi.fn() },
        close: vi.fn(),
      };
      const open = vi.spyOn(window, "open").mockReturnValue(popup as unknown as Window);
      renderSettings(state(), fetchImpl);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      const section = channelSection();
      const connect = within(section).getByRole("button", { name: "Подключить Telegram" });
      fireEvent.click(connect);
      // window.open — синхронно в обработчике нажатия, opener обнулён сразу.
      expect(open).toHaveBeenCalledTimes(1);
      expect(popup.opener).toBeNull();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(popup.location.assign).toHaveBeenCalledWith(
        "https://t.me/pult_bot?start=code",
      );
      expect(within(section).getByText("Нажмите „Старт“ в боте")).toBeTruthy();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(3000);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3000);
      });
      expect(within(section).queryByText(/Telegram, @/)).toBeNull();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3000);
      });
      expect(within(section).getByText("Telegram, @kirill_dev")).toBeTruthy();
      expect(within(section).getByText("Подключён 27 декабря")).toBeTruthy();
      expect(postCalls).toBe(1);
      expect(getCalls).toBe(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it("критерий 2: закрыли панель до привязки — опрос прекращается", async () => {
    vi.useFakeTimers();
    try {
      let getCalls = 0;
      const expiresAt = new Date(Date.now() + 15 * 60_000).toISOString();
      const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (url === "/api/state") return jsonResponse(200, state());
        if (url === "/auth/me") return jsonResponse(200, { name: "Друг", isOwner: false });
        if (url === "/api/telegram" && method === "GET") {
          getCalls += 1;
          return jsonResponse(200, { available: true, link: null });
        }
        if (url === "/api/telegram/link" && method === "POST") {
          return jsonResponse(201, {
            url: "https://t.me/pult_bot?start=code",
            expiresAt,
          });
        }
        if (url === "/api/alerts") return jsonResponse(200, { alerts: [] });
        if (url === "/api/mcp-keys") return jsonResponse(200, []);
        return jsonResponse(404, { error: "not_found" });
      });
      const popup = {
        opener: {} as unknown,
        location: { href: "", assign: vi.fn() },
        close: vi.fn(),
      };
      vi.spyOn(window, "open").mockReturnValue(popup as unknown as Window);
      vi.stubGlobal("fetch", fetchMock);
      render(<App />);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      fireEvent.click(screen.getByRole("button", { name: "Настройки" }));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      const dialog = screen.getByRole("dialog", { name: "Настройки" });
      fireEvent.click(within(dialog).getByRole("button", { name: "Подключить Telegram" }));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(within(dialog).getByText("Нажмите „Старт“ в боте")).toBeTruthy();
      const callsBeforeClose = getCalls;

      fireEvent.click(within(dialog).getByRole("button", { name: "Закрыть" }));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(500);
      });
      expect(screen.queryByRole("dialog", { name: "Настройки" })).toBeNull();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(9000);
      });
      expect(getCalls).toBe(callsBeforeClose);
    } finally {
      vi.useRealTimers();
    }
  });

  it("критерий 3: «Проверить» занята во время запроса, затем «Дошло» или причина из error; подпись последней доставленной", async () => {
    const pending = deferred<Response>();
    let testCalls = 0;
    const fetchImpl = vi.fn(async (input: string, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url === "/auth/me") return jsonResponse(200, { name: "Илья", isOwner: false });
      if (url === "/api/telegram") return jsonResponse(200, { available: true, link: null });
      if (url === "/api/alerts" && method === "GET") {
        return jsonResponse(200, {
          alerts: [
            { status: "sent", sentAt: "2026-12-28T05:00:00.000Z" },
            { status: "failed", sentAt: "2026-12-28T07:00:00.000Z" },
            { status: "sent", sentAt: "2026-12-28T06:00:00.000Z" },
          ],
        });
      }
      if (url === "/api/alerts/test" && method === "POST") {
        testCalls += 1;
        if (testCalls === 1) return pending.promise;
        return jsonResponse(200, { delivered: true, ok: true });
      }
      if (url === "/api/mcp-keys") return jsonResponse(200, []);
      return jsonResponse(404, { error: "not_found" });
    });
    renderSettings(
      state({ settings: settings({ webhookConfigured: true, webhookSource: "env" }) }),
      fetchImpl,
    );
    const section = channelSection();
    expect(within(section).getByText("Канал в Taskless")).toBeTruthy();
    expect(await within(section).findByText("Дошло сегодня в 09:00")).toBeTruthy();
    expect(within(section).queryByRole("button", { name: "Отключить" })).toBeNull();
    const testButton = within(section).getByRole("button", { name: "Проверить" });
    fireEvent.click(testButton);
    fireEvent.click(testButton);
    expect(testButton.hasAttribute("disabled")).toBe(true);
    expect(testButton.getAttribute("aria-busy")).toBe("true");
    expect(testCalls).toBe(1);

    await act(async () => {
      pending.resolve(
        jsonResponse(200, { delivered: false, ok: false, error: "вебхук ответил 500" }),
      );
      await Promise.resolve();
    });
    expect((await within(section).findByRole("alert")).textContent).toBe("вебхук ответил 500");

    fireEvent.click(within(section).getByRole("button", { name: "Проверить" }));
    expect(await within(section).findByRole("button", { name: "Дошло" })).toBeTruthy();
    expect(testCalls).toBe(2);
  });

  function webhookFetchMock(initialSource: "env" | "space" | null) {
    return vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url === "/api/state") {
        return jsonResponse(
          200,
          state({
            settings: settings({
              webhookConfigured: initialSource !== null,
              webhookSource: initialSource,
            }),
          }),
        );
      }
      if (url === "/auth/me") return jsonResponse(200, { name: "Друг", isOwner: false });
      if (url === "/api/telegram") return jsonResponse(200, { available: false, link: null });
      if (url === "/api/alerts") return jsonResponse(200, { alerts: [] });
      if (url === "/api/mcp-keys") return jsonResponse(200, []);
      if (url === "/api/settings" && method === "PUT") {
        const body = JSON.parse(String(init?.body)) as { webhookUrl?: string | null };
        const configured = body.webhookUrl !== null;
        return jsonResponse(200, {
          ...settings(),
          webhookConfigured: configured,
          webhookSource: configured ? "space" : null,
        });
      }
      return jsonResponse(404, { error: "not_found" });
    });
  }

  it("после сохранения своего адреса повторное открытие настроек показывает «Свой адрес»", async () => {
    const dialog = await openAppSettings(webhookFetchMock(null));
    fireEvent.click(within(dialog).getByRole("button", { name: "Подключить Taskless" }));
    fireEvent.change(within(dialog).getByLabelText("Адрес вебхука"), {
      target: { value: "https://hooks.example/hook" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Сохранить" }));
    expect(await within(dialog).findByText("Свой адрес")).toBeTruthy();

    fireEvent.click(within(dialog).getByRole("button", { name: "Закрыть" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Настройки" })).toBeNull());
    fireEvent.click(await screen.findByRole("button", { name: "Настройки" }));
    const reopened = await screen.findByRole("dialog", { name: "Настройки" });
    expect(await within(reopened).findByText("Свой адрес")).toBeTruthy();
  });

  it("после отключения своего адреса повторное открытие настроек показывает «Пока никуда»", async () => {
    const dialog = await openAppSettings(webhookFetchMock("space"));
    expect(await within(dialog).findByText("Свой адрес")).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Отключить" }));
    expect(await within(dialog).findByText(EMPTY_CHANNEL_TEXT)).toBeTruthy();

    fireEvent.click(within(dialog).getByRole("button", { name: "Закрыть" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Настройки" })).toBeNull());
    fireEvent.click(await screen.findByRole("button", { name: "Настройки" }));
    const reopened = await screen.findByRole("dialog", { name: "Настройки" });
    expect(await within(reopened).findByText(EMPTY_CHANNEL_TEXT)).toBeTruthy();
    expect(within(reopened).queryByText("Свой адрес")).toBeNull();
  });

  it("правка порога у владельца с env-каналом не теряет источник после повторного открытия настроек", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url === "/api/state") {
        return jsonResponse(
          200,
          state({ settings: settings({ webhookConfigured: true, webhookSource: "env" }) }),
        );
      }
      if (url === "/auth/me") return jsonResponse(200, { name: "Илья", isOwner: true });
      if (url === "/api/telegram") return jsonResponse(200, { available: false, link: null });
      if (url === "/api/alerts") return jsonResponse(200, { alerts: [] });
      if (url === "/api/mcp-keys") return jsonResponse(200, []);
      if (url === "/api/invites" && method === "GET") return jsonResponse(200, []);
      if (url === "/api/settings" && method === "PUT") {
        const patch = JSON.parse(String(init?.body)) as {
          thresholds?: Record<string, number>;
        };
        const base = settings({ webhookConfigured: true, webhookSource: "env" });
        return jsonResponse(200, {
          ...base,
          thresholds: { ...base.thresholds, ...(patch.thresholds ?? {}) },
        });
      }
      return jsonResponse(404, { error: "not_found" });
    });
    const dialog = await openAppSettings(fetchMock);
    expect(await within(dialog).findByText("Канал в Taskless")).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Серверы: больше" }));
    await waitFor(() =>
      expect(
        fetchMock.mock.calls.some(
          ([input, init]) =>
            String(input) === "/api/settings" &&
            (init as RequestInit | undefined)?.method === "PUT",
        ),
      ).toBe(true),
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(within(dialog).getByText("Канал в Taskless")).toBeTruthy();

    fireEvent.click(within(dialog).getByRole("button", { name: "Закрыть" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Настройки" })).toBeNull());
    fireEvent.click(await screen.findByRole("button", { name: "Настройки" }));
    const reopened = await screen.findByRole("dialog", { name: "Настройки" });
    expect(await within(reopened).findByText("Канал в Taskless")).toBeTruthy();
  });

  it("кнопка «Проверить» одна у владельца с env-каналом, у гостя без канала её нет; старый раздел «О чём писать»", async () => {
    const makeFetch = (isOwner: boolean) =>
      vi.fn(async (input: string, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (url === "/auth/me") return jsonResponse(200, { name: "Илья", isOwner });
        if (url === "/api/telegram") return jsonResponse(200, { available: false, link: null });
        if (url === "/api/alerts") return jsonResponse(200, { alerts: [] });
        if (url === "/api/mcp-keys") return jsonResponse(200, []);
        if (url === "/api/invites" && method === "GET") return jsonResponse(200, []);
        return jsonResponse(404, { error: "not_found" });
      });

    const owner = renderSettings(
      state({ settings: settings({ webhookConfigured: true, webhookSource: "env" }) }),
      makeFetch(true),
    );
    const section = channelSection();
    expect(within(section).getByRole("button", { name: "Проверить" })).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "Проверить" })).toHaveLength(1);
    expect(screen.getByRole("heading", { name: "О чём писать" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Тревоги в Taskless" })).toBeNull();
    expect(screen.queryByText("Канал «Пульт»")).toBeNull();
    owner.unmount();

    renderSettings(state({ settings: settings() }), makeFetch(false));
    await screen.findByText(EMPTY_CHANNEL_TEXT);
    expect(screen.queryByRole("button", { name: "Проверить" })).toBeNull();
  });

  it("причина ошибки из error/message доходит до человека в вебхуке и приглашении", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url === "/api/state") return jsonResponse(200, state({ settings: settings() }));
      if (url === "/auth/me") return jsonResponse(200, { name: "Илья", isOwner: true });
      if (url === "/api/telegram") return jsonResponse(200, { available: false, link: null });
      if (url === "/api/alerts") return jsonResponse(200, { alerts: [] });
      if (url === "/api/mcp-keys") return jsonResponse(200, []);
      if (url === "/api/invites" && method === "GET") return jsonResponse(200, []);
      if (url === "/api/invites" && method === "POST") {
        return jsonResponse(400, { error: "Приглашения временно закрыты" });
      }
      if (url === "/api/settings" && method === "PUT") {
        return jsonResponse(400, { message: "Адрес не принят" });
      }
      return jsonResponse(404, { error: "not_found" });
    });
    const dialog = await openAppSettings(fetchMock);
    const section = within(dialog).getByRole("heading", { name: "Куда писать о проблемах" })
      .closest("section") as HTMLElement;
    await within(section).findByText(EMPTY_CHANNEL_TEXT);
    fireEvent.click(within(section).getByRole("button", { name: "Подключить Taskless" }));
    fireEvent.change(within(section).getByLabelText("Адрес вебхука"), {
      target: { value: "https://hooks.example/hook" },
    });
    fireEvent.click(within(section).getByRole("button", { name: "Сохранить" }));
    expect((await within(section).findByRole("alert")).textContent).toBe("Адрес не принят");

    fireEvent.click(await within(dialog).findByRole("button", { name: "Пригласить" }));
    const panel = await screen.findByRole("dialog", { name: "Пригласить" });
    fireEvent.click(within(panel).getByRole("button", { name: "Показать ссылку" }));
    expect((await within(panel).findByRole("alert")).textContent).toBe(
      "Приглашения временно закрыты",
    );
  });

  it("Telegram недоступен — только «Подключить Taskless»; адрес не возвращается на экран, «Отключить» шлёт null", async () => {
    const puts: Array<Record<string, unknown>> = [];
    const fetchImpl = vi.fn(async (input: string, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url === "/auth/me") return jsonResponse(200, { name: "Друг", isOwner: false });
      if (url === "/api/telegram") return jsonResponse(200, { available: false, link: null });
      if (url === "/api/alerts") return jsonResponse(200, { alerts: [] });
      if (url === "/api/mcp-keys") return jsonResponse(200, []);
      if (url === "/api/settings" && method === "PUT") {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        puts.push(body);
        if (body.webhookUrl === null) {
          return jsonResponse(200, {
            ...settings(),
            webhookConfigured: false,
            webhookSource: null,
          });
        }
        return jsonResponse(200, {
          ...settings(),
          webhookConfigured: true,
          webhookSource: "space",
        });
      }
      return jsonResponse(404, { error: "not_found" });
    });
    renderSettings(state(), fetchImpl);
    const section = channelSection();
    expect(await within(section).findByText(EMPTY_CHANNEL_TEXT)).toBeTruthy();
    expect(within(section).queryByRole("button", { name: "Подключить Telegram" })).toBeNull();
    fireEvent.click(within(section).getByRole("button", { name: "Подключить Taskless" }));
    const input = within(section).getByLabelText("Адрес вебхука");
    fireEvent.change(input, { target: { value: "ftp://bad.example/hook" } });
    fireEvent.click(within(section).getByRole("button", { name: "Сохранить" }));
    expect((await within(section).findByRole("alert")).textContent).toContain("http");
    expect(puts).toEqual([]);

    fireEvent.change(input, { target: { value: "https://hooks.example/secret-path" } });
    fireEvent.click(within(section).getByRole("button", { name: "Сохранить" }));
    await waitFor(() =>
      expect(puts).toEqual([{ webhookUrl: "https://hooks.example/secret-path" }]),
    );
    expect(await within(section).findByText("Свой адрес")).toBeTruthy();
    expect(within(section).getByRole("button", { name: "Проверить" })).toBeTruthy();
    expect(section.textContent).not.toContain("secret-path");
    expect(section.querySelector("input")).toBeNull();

    fireEvent.click(within(section).getByRole("button", { name: "Отключить" }));
    await waitFor(() => expect(puts).toEqual([{ webhookUrl: "https://hooks.example/secret-path" }, { webhookUrl: null }]));
    expect(await within(section).findByText(EMPTY_CHANNEL_TEXT)).toBeTruthy();
    expect(within(section).queryByText("Свой адрес")).toBeNull();
  });
});

describe("настройки: приглашение со ссылкой", () => {
  it("критерий 5: создать приглашение, «Готово», открыть настройки заново — строка есть, полной ссылки нет", async () => {
    const invites: Array<Record<string, unknown>> = [];
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url === "/api/state") return jsonResponse(200, state({ settings: settings() }));
      if (url === "/auth/me") return jsonResponse(200, { name: "Илья", isOwner: true });
      if (url === "/api/telegram") return jsonResponse(200, { available: false, link: null });
      if (url === "/api/alerts") return jsonResponse(200, { alerts: [] });
      if (url === "/api/mcp-keys") return jsonResponse(200, []);
      if (url === "/api/invites" && method === "GET") return jsonResponse(200, invites);
      if (url === "/api/invites" && method === "POST") {
        const body = JSON.parse(String(init?.body)) as { label?: string };
        const invite = {
          id: "inv-new",
          label: body.label ? body.label : null,
          createdAt: NOW,
          expiresAt: "2027-01-04T10:00:00.000Z",
          usedBySub: null,
          usedByName: null,
          usedAt: null,
          revokedAt: null,
        };
        invites.push(invite);
        return jsonResponse(201, {
          id: invite.id,
          label: invite.label,
          code: "SECRET_INVITE_CODE",
          url: "https://pult.example/invite/SECRET_INVITE_CODE",
          createdAt: invite.createdAt,
          expiresAt: invite.expiresAt,
        });
      }
      return jsonResponse(404, { error: "not_found" });
    });
    const dialog = await openAppSettings(fetchMock);
    fireEvent.click(within(dialog).getByRole("button", { name: "Пригласить" }));
    const panel = await screen.findByRole("dialog", { name: "Пригласить" });
    fireEvent.change(within(panel).getByLabelText("Кому"), { target: { value: "Лена" } });
    fireEvent.click(within(panel).getByRole("button", { name: "Показать ссылку" }));
    expect(
      await within(panel).findByText("https://pult.example/invite/SECRET_INVITE_CODE"),
    ).toBeTruthy();
    expect(
      within(panel).getByText(
        "Для одного человека, действует 7 дней. Лена получит свой пустой Пульт и не увидит ваш.",
      ),
    ).toBeTruthy();
    expect(
      fetchMock.mock.calls.some(
        ([input, init]) =>
          String(input) === "/api/invites" &&
          (init as RequestInit | undefined)?.method === "POST" &&
          (init as RequestInit | undefined)?.body === JSON.stringify({ label: "Лена" }),
      ),
    ).toBe(true);

    fireEvent.click(within(panel).getByRole("button", { name: "Готово" }));
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Пригласить" })).toBeNull(),
    );
    expect(within(dialog).getByText("Лена")).toBeTruthy();
    expect(within(dialog).getByText("Ссылка действует ещё 7 дней")).toBeTruthy();
    expect(document.body.textContent).not.toContain("SECRET_INVITE_CODE");

    fireEvent.click(within(dialog).getByRole("button", { name: "Закрыть" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Настройки" })).toBeNull());
    fireEvent.click(await screen.findByRole("button", { name: "Настройки" }));
    const reopened = await screen.findByRole("dialog", { name: "Настройки" });
    expect(await within(reopened).findByText("Лена")).toBeTruthy();
    expect(document.body.textContent).not.toContain("SECRET_INVITE_CODE");
    expect(JSON.stringify(localStorage)).not.toContain("SECRET_INVITE_CODE");
    expect(JSON.stringify(sessionStorage)).not.toContain("SECRET_INVITE_CODE");
  });

  it("вспомогательные подписи: пустое имя, источник вебхука, последняя доставленная тревога", () => {
    expect(inviteNoteText("")).toBe("Человек получит свой пустой Пульт и не увидит ваш.");
    expect(inviteNoteText("  Лена ")).toBe(
      "Для одного человека, действует 7 дней. Лена получит свой пустой Пульт и не увидит ваш.",
    );
    expect(webhookSourceFromSettings(settings({ webhookSource: "env" }))).toBe("env");
    expect(webhookSourceFromSettings(settings({ webhookSource: "space" }))).toBe("space");
    expect(webhookSourceFromSettings(settings({ webhookConfigured: true }))).toBe("space");
    expect(webhookSourceFromSettings(settings())).toBeNull();
    expect(
      latestDeliveredAlertAt([
        { status: "sent", sentAt: "2026-12-28T05:00:00.000Z" },
        { status: "failed", sentAt: "2026-12-28T07:00:00.000Z" },
        { status: "sent", sentAt: "2026-12-28T06:00:00.000Z" },
      ]),
    ).toBe("2026-12-28T06:00:00.000Z");
    expect(latestDeliveredAlertAt([])).toBeNull();
  });
});
