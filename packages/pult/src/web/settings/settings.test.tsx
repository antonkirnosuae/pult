// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import {
  resourceSchema,
  settingsSchema,
  type Resource,
  type Settings,
} from "../../contract/index";
import { App } from "../App";
import { PultStateController, type PultStateResponse } from "../state";
import {
  SettingsContent,
  THEME_STORAGE_KEY,
  applyThemePreference,
  readThemePreference,
  resolveTheme,
  saveThemePreference,
  type SettingsPatch,
} from "./index";

const NOW = "2026-11-18T07:00:00.000Z";

function settings(overrides: Partial<Settings> = {}): Settings {
  return settingsSchema.parse({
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
    ...overrides,
  });
}

function state(overrides: Partial<PultStateResponse> = {}): PultStateResponse {
  return {
    resources: [],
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

function resource(overrides: Partial<Resource> = {}): Resource {
  return resourceSchema.parse({
    id: "srv",
    kind: "server",
    name: "srv",
    price: null,
    currency: null,
    period: "month",
    paidUntil: "2026-11-23",
    payment: "manual",
    ownership: "own",
    projectIds: [],
    ...overrides,
  });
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

function mergeForTest(current: Settings, patch: SettingsPatch): Settings {
  return settingsSchema.parse({
    thresholds: { ...current.thresholds, ...(patch.thresholds ?? {}) },
    alerts: { ...current.alerts, ...(patch.alerts ?? {}) },
    showForeign: patch.showForeign ?? current.showForeign,
    locale: patch.locale !== undefined ? patch.locale : current.locale,
  });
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
  options: {
    fetchImpl?: (input: string, init?: RequestInit) => Promise<Response>;
    motion?: boolean;
    setMotion?: (value: boolean) => void;
    theme?: "sys" | "light" | "dark";
    setTheme?: (value: "sys" | "light" | "dark") => void;
  } = {},
) {
  const fetchImpl =
    options.fetchImpl ??
    (async (input: string) => {
      if (input === "/auth/me") return jsonResponse(200, { name: "Илья" });
      return jsonResponse(404, { error: "not_found" });
    });
  const controller = makeController(initial, fetchImpl);
  const setMotion = options.setMotion ?? vi.fn();
  const setTheme = options.setTheme ?? vi.fn();
  const result = render(
    <SettingsContent
      controller={controller}
      initialState={initial}
      motion={options.motion ?? true}
      setMotion={setMotion}
      theme={options.theme ?? "sys"}
      setTheme={setTheme}
    />,
  );
  return { ...result, controller, setMotion, setTheme, fetchImpl };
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
  document.documentElement.dataset.theme = "light";
  document.documentElement.lang = "ru";
  vi.stubGlobal("requestAnimationFrame", () => 1);
  vi.stubGlobal("cancelAnimationFrame", () => {});
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(() => null);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  window.history.replaceState(null, "", "/");
  delete document.documentElement.dataset.theme;
  document.documentElement.lang = "ru";
});

describe("настройки: пороги", () => {
  it("порог серверов 7 → 3 сразу красит строку через 5 дней из жёлтого в зелёный без перезагрузки", async () => {
    const initial = state({
      resources: [resource({ id: "srv", name: "srv", paidUntil: "2026-11-23" })],
    });
    let serverSettings = initial.settings;
    const puts: SettingsPatch[] = [];
    const fetchMock = vi.fn(async (input: string, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url === "/api/state") {
        return jsonResponse(200, { ...initial, settings: serverSettings });
      }
      if (url === "/auth/me") return jsonResponse(200, { name: "Илья" });
      if (url === "/api/settings" && method === "PUT") {
        const patch = JSON.parse(String(init?.body)) as SettingsPatch;
        puts.push(patch);
        serverSettings = mergeForTest(serverSettings, patch);
        return jsonResponse(200, serverSettings);
      }
      return jsonResponse(404, { error: "not_found" });
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<App />);
    expect(await screen.findByRole("heading", { name: "Пульт" })).toBeTruthy();
    const row = () =>
      [...document.querySelectorAll(".row.pay")].find((item) =>
        item.textContent?.includes("srv"),
      );
    expect(row()?.getAttribute("data-t")).toBe("yellow");

    fireEvent.click(screen.getByRole("button", { name: "Настройки" }));
    const dialog = screen.getByRole("dialog", { name: "Настройки" });
    const less = within(dialog).getByRole("button", { name: "Серверы: меньше" });
    for (let i = 0; i < 4; i += 1) fireEvent.click(less);

    await waitFor(() => expect(serverSettings.thresholds.serverDays).toBe(3));
    await waitFor(() => expect(row()?.getAttribute("data-t")).toBe("green"));
    const serverRow = [...dialog.querySelectorAll(".st")].find((item) =>
      item.textContent?.includes("Серверы"),
    );
    expect(serverRow?.querySelector("b")?.textContent).toMatch(/^3\s*дня$/);
    expect(puts.at(-1)).toEqual({ thresholds: { serverDays: 3 } });
  });

  it("порог больше 60 не подрезается: «больше»/«меньше» шагают от серверного значения", async () => {
    const initial = state({
      settings: settings({
        thresholds: { serverDays: 7, domainDays: 90, otherDays: 3 },
      }),
    });
    let serverSettings = initial.settings;
    const fetchImpl = vi.fn(async (input: string, init?: RequestInit) => {
      if (input === "/auth/me") return jsonResponse(200, { name: "Илья" });
      if (input === "/api/settings" && init?.method === "PUT") {
        const patch = JSON.parse(String(init?.body)) as SettingsPatch;
        serverSettings = mergeForTest(serverSettings, patch);
        return jsonResponse(200, serverSettings);
      }
      return jsonResponse(404, { error: "not_found" });
    });
    renderSettings(initial, { fetchImpl });
    expect(screen.getByText(/90\s*дней/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Домены: больше" }));
    await waitFor(() => expect(serverSettings.thresholds.domainDays).toBe(91));
    await waitFor(() => expect(screen.getByText(/91\s*день/)).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "Домены: меньше" }));
    await waitFor(() => expect(serverSettings.thresholds.domainDays).toBe(90));
    await waitFor(() => expect(screen.getByText(/90\s*дней/)).toBeTruthy());
  });

  it("ниже 1 порог не уменьшается и не отправляется", async () => {
    const initial = state({
      settings: settings({
        thresholds: { serverDays: 1, domainDays: 30, otherDays: 3 },
      }),
    });
    const puts: SettingsPatch[] = [];
    renderSettings(initial, {
      fetchImpl: async (input, init) => {
        if (input === "/auth/me") return jsonResponse(200, { name: "Илья" });
        if (input === "/api/settings" && init?.method === "PUT") {
          puts.push(JSON.parse(String(init.body)) as SettingsPatch);
        }
        return jsonResponse(200, initial.settings);
      },
    });
    const less = screen.getByRole("button", { name: "Серверы: меньше" }) as HTMLButtonElement;
    expect(less.disabled).toBe(true);
    fireEvent.click(less);
    expect(puts).toEqual([]);
    expect(screen.getByText(/1\s*день/)).toBeTruthy();
  });
});

describe("настройки: быстрые нажатия и ошибки", () => {
  it("быстрые нажатия: PUT уходят по очереди, в базе и на экране остаётся последнее значение", async () => {
    const initial = state({ settings: settings({ showForeign: true }) });
    const first = deferred<Response>();
    const second = deferred<Response>();
    const bodies: SettingsPatch[] = [];
    const applied: boolean[] = [];
    let serverSettings = initial.settings;
    const fetchImpl = vi.fn((input: string, init?: RequestInit) => {
      if (input === "/auth/me") return Promise.resolve(jsonResponse(200, { name: "Илья" }));
      if (input === "/api/settings" && init?.method === "PUT") {
        const patch = JSON.parse(String(init.body)) as SettingsPatch;
        bodies.push(patch);
        // Сервер применяет патч в момент прихода запроса; порядок прихода
        // фиксируем, чтобы поймать параллельную отправку.
        serverSettings = mergeForTest(serverSettings, patch);
        applied.push(serverSettings.showForeign);
        return bodies.length === 1 ? first.promise : second.promise;
      }
      return Promise.resolve(jsonResponse(404, { error: "not_found" }));
    });
    const { controller } = renderSettings(initial, { fetchImpl });
    const toggle = () =>
      screen.getByRole("switch", { name: "Чужие ресурсы" }) as HTMLButtonElement;
    fireEvent.click(toggle());
    fireEvent.click(toggle());
    await act(async () => {
      await Promise.resolve();
    });
    // Второй PUT не уходит, пока не завершился первый: иначе сервер может
    // обработать их в обратном порядке и оставить предпоследнее значение.
    expect(bodies).toEqual([{ showForeign: false }]);
    expect(toggle().getAttribute("aria-checked")).toBe("true");

    await act(async () => {
      first.resolve(jsonResponse(200, { ...initial.settings, showForeign: false }));
      await Promise.resolve();
    });
    await waitFor(() => expect(bodies).toHaveLength(2));
    expect(bodies).toEqual([{ showForeign: false }, { showForeign: true }]);
    await act(async () => {
      second.resolve(jsonResponse(200, serverSettings));
      await Promise.resolve();
    });
    await waitFor(() => expect(toggle().getAttribute("aria-checked")).toBe("true"));
    expect(controller.getSnapshot().data?.settings.showForeign).toBe(true);
    expect(serverSettings.showForeign).toBe(true);
    expect(applied).toEqual([false, true]);
  });

  it("закрытая панель: старый упавший PUT не обгоняет новый и не затирает новую настройку", async () => {
    const initial = state();
    let serverSettings = initial.settings;
    const first = deferred<Response>();
    const second = deferred<Response>();
    const bodies: SettingsPatch[] = [];
    const fetchImpl = vi.fn((input: string, init?: RequestInit) => {
      if (input === "/auth/me") return Promise.resolve(jsonResponse(200, { name: "Илья" }));
      if (input === "/api/settings" && init?.method === "PUT") {
        const patch = JSON.parse(String(init.body)) as SettingsPatch;
        bodies.push(patch);
        if (bodies.length === 1) return first.promise;
        serverSettings = mergeForTest(serverSettings, patch);
        return second.promise;
      }
      return Promise.resolve(jsonResponse(404, { error: "not_found" }));
    });
    const controller = makeController(initial, fetchImpl);
    const view1 = render(
      <SettingsContent
        controller={controller}
        initialState={initial}
        motion={true}
        setMotion={vi.fn()}
        theme="sys"
        setTheme={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole("switch", { name: "Оплата" }));
    await act(async () => {
      await Promise.resolve();
    });
    expect(bodies).toEqual([{ alerts: { payment: false } }]);
    view1.unmount();

    render(
      <SettingsContent
        controller={controller}
        initialState={initial}
        motion={true}
        setMotion={vi.fn()}
        theme="sys"
        setTheme={vi.fn()}
      />,
    );
    const site = () =>
      screen.getByRole("switch", { name: "Сайт не отвечает" }) as HTMLButtonElement;
    fireEvent.click(site());
    await act(async () => {
      await Promise.resolve();
    });
    // Очередь общая на контроллер: новый PUT ждёт ответа старого, даже если
    // старую панель уже закрыли.
    expect(bodies).toHaveLength(1);
    expect(site().getAttribute("aria-checked")).toBe("false");

    // Старый PUT падает уже после клика в новой панели.
    await act(async () => {
      first.resolve(jsonResponse(500, { error: "boom" }));
      await Promise.resolve();
    });
    await waitFor(() => expect(bodies).toHaveLength(2));
    expect(bodies[1]).toEqual({ alerts: { site: false } });
    await act(async () => {
      second.resolve(jsonResponse(200, serverSettings));
      await Promise.resolve();
    });
    await waitFor(() =>
      expect(controller.getSnapshot().data?.settings.alerts.site).toBe(false),
    );
    expect(controller.getSnapshot().data?.settings.alerts.payment).toBe(true);
    expect(site().getAttribute("aria-checked")).toBe("false");
    expect(serverSettings.alerts.site).toBe(false);
    // Первая правка не сохранилась и откатилась — об этом нужно сказать,
    // даже если следом успешно сохранилась другая настройка.
    expect(await screen.findByRole("alert")).toHaveProperty(
      "textContent",
      "Не удалось сохранить настройки — вернули прежнее значение.",
    );
  });

  it("если первая из двух быстрых правок упала, а вторая сохранилась, ошибка видна", async () => {
    const initial = state();
    let serverSettings = initial.settings;
    const first = deferred<Response>();
    const second = deferred<Response>();
    const bodies: SettingsPatch[] = [];
    const fetchImpl = vi.fn((input: string, init?: RequestInit) => {
      if (input === "/auth/me") return Promise.resolve(jsonResponse(200, { name: "Илья" }));
      if (input === "/api/settings" && init?.method === "PUT") {
        const patch = JSON.parse(String(init.body)) as SettingsPatch;
        bodies.push(patch);
        if (bodies.length === 1) return first.promise;
        serverSettings = mergeForTest(serverSettings, patch);
        return second.promise;
      }
      return Promise.resolve(jsonResponse(404, { error: "not_found" }));
    });
    renderSettings(initial, { fetchImpl });
    fireEvent.click(screen.getByRole("switch", { name: "Оплата" }));
    fireEvent.click(screen.getByRole("switch", { name: "Сайт не отвечает" }));
    await waitFor(() => expect(bodies).toEqual([{ alerts: { payment: false } }]));
    await act(async () => {
      first.resolve(jsonResponse(500, { error: "boom" }));
      await Promise.resolve();
    });
    await waitFor(() => expect(bodies).toHaveLength(2));
    expect(bodies[1]).toEqual({ alerts: { site: false } });
    await act(async () => {
      second.resolve(jsonResponse(200, serverSettings));
      await Promise.resolve();
    });
    expect(await screen.findByRole("alert")).toHaveProperty(
      "textContent",
      "Не удалось сохранить настройки — вернули прежнее значение.",
    );
    await waitFor(() =>
      expect(
        screen.getByRole("switch", { name: "Сайт не отвечает" }).getAttribute("aria-checked"),
      ).toBe("false"),
    );
    expect(
      screen.getByRole("switch", { name: "Оплата" }).getAttribute("aria-checked"),
    ).toBe("true");
    expect(serverSettings.alerts.payment).toBe(true);
    expect(serverSettings.alerts.site).toBe(false);
  });

  it("после ошибки сохранения, выхода и нового входа старая ошибка не показана", async () => {
    const initial = state();
    const fetchImpl = vi.fn(async (input: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      if (input === "/auth/me") return jsonResponse(200, { name: "Илья" });
      if (input === "/api/settings" && method === "PUT") {
        return jsonResponse(500, { error: "boom" });
      }
      if (input === "/auth/logout" && method === "POST") {
        return { status: 204, ok: true, json: async () => null } as unknown as Response;
      }
      return jsonResponse(404, { error: "not_found" });
    });
    const view = renderSettings(initial, { fetchImpl });
    fireEvent.click(screen.getByRole("switch", { name: "Оплата" }));
    expect(await screen.findByRole("alert")).toHaveProperty(
      "textContent",
      "Не удалось сохранить настройки — вернули прежнее значение.",
    );
    fireEvent.click(screen.getByRole("button", { name: "Выйти" }));
    await waitFor(() => expect(view.controller.getSnapshot().phase).toBe("login"));
    view.unmount();

    // Новый вход: тот же контроллер, но другая сессия и другие настройки.
    const next = state({ settings: settings({ showForeign: false }) });
    act(() => view.controller.replaceState(next));
    render(
      <SettingsContent
        controller={view.controller}
        initialState={next}
        motion={true}
        setMotion={vi.fn()}
        theme="sys"
        setTheme={vi.fn()}
      />,
    );
    expect(screen.queryByRole("alert")).toBeNull();
    expect(
      screen.getByRole("switch", { name: "Чужие ресурсы" }).getAttribute("aria-checked"),
    ).toBe("false");
  });

  it("незавершённый PUT прошлой сессии не откатывает настройки нового пользователя", async () => {
    const initial = state({ settings: settings({ showForeign: true }) });
    const pending = deferred<Response>();
    const bodies: SettingsPatch[] = [];
    const fetchImpl = vi.fn((input: string, init?: RequestInit) => {
      if (input === "/auth/me") return Promise.resolve(jsonResponse(200, { name: "Илья" }));
      if (input === "/api/settings" && init?.method === "PUT") {
        bodies.push(JSON.parse(String(init.body)) as SettingsPatch);
        return pending.promise;
      }
      return Promise.resolve(jsonResponse(404, { error: "not_found" }));
    });
    const view = renderSettings(initial, { fetchImpl });
    fireEvent.click(screen.getByRole("switch", { name: "Чужие ресурсы" }));
    await waitFor(() => expect(bodies).toEqual([{ showForeign: false }]));

    // Сессия закончилась (выход), затем вошёл другой пользователь с другими
    // настройками, а PUT прошлой сессии всё ещё висит.
    act(() => view.controller.logout());
    const next = state({ settings: settings({ showForeign: false }) });
    act(() => view.controller.replaceState(next));
    view.unmount();
    await act(async () => {
      pending.resolve(jsonResponse(500, { error: "boom" }));
      await Promise.resolve();
    });

    expect(view.controller.getSnapshot().phase).toBe("ready");
    expect(view.controller.getSnapshot().data?.settings.showForeign).toBe(false);
    render(
      <SettingsContent
        controller={view.controller}
        initialState={next}
        motion={true}
        setMotion={vi.fn()}
        theme="sys"
        setTheme={vi.fn()}
      />,
    );
    expect(screen.queryByRole("alert")).toBeNull();
    expect(
      screen.getByRole("switch", { name: "Чужие ресурсы" }).getAttribute("aria-checked"),
    ).toBe("false");
  });

  it("ошибка сохранения из закрытой панели возвращает прежнее и видна после открытия заново", async () => {
    const initial = state({ settings: settings({ showForeign: true }) });
    const pending = deferred<Response>();
    const fetchImpl = vi.fn((input: string, init?: RequestInit) => {
      if (input === "/auth/me") return Promise.resolve(jsonResponse(200, { name: "Илья" }));
      if (input === "/api/settings" && init?.method === "PUT") return pending.promise;
      return Promise.resolve(jsonResponse(404, { error: "not_found" }));
    });
    const controller = makeController(initial, fetchImpl);
    const view1 = render(
      <SettingsContent
        controller={controller}
        initialState={initial}
        motion={true}
        setMotion={vi.fn()}
        theme="sys"
        setTheme={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole("switch", { name: "Чужие ресурсы" }));
    expect(controller.getSnapshot().data?.settings.showForeign).toBe(false);
    view1.unmount();

    await act(async () => {
      pending.resolve(jsonResponse(500, { error: "boom" }));
      await Promise.resolve();
    });
    expect(controller.getSnapshot().data?.settings.showForeign).toBe(true);

    render(
      <SettingsContent
        controller={controller}
        initialState={initial}
        motion={true}
        setMotion={vi.fn()}
        theme="sys"
        setTheme={vi.fn()}
      />,
    );
    expect(await screen.findByRole("alert")).toHaveProperty(
      "textContent",
      "Не удалось сохранить настройки — вернули прежнее значение.",
    );
    expect(
      screen.getByRole("switch", { name: "Чужие ресурсы" }).getAttribute("aria-checked"),
    ).toBe("true");
  });

  it("не сохранилось — возвращает прежнее значение и говорит об этом", async () => {
    const initial = state({ settings: settings({ showForeign: true }) });
    renderSettings(initial, {
      fetchImpl: async (input, init) => {
        if (input === "/auth/me") return jsonResponse(200, { name: "Илья" });
        if (input === "/api/settings" && init?.method === "PUT") {
          return jsonResponse(500, { error: "boom" });
        }
        return jsonResponse(404, { error: "not_found" });
      },
    });
    const toggle = () =>
      screen.getByRole("switch", { name: "Чужие ресурсы" }) as HTMLButtonElement;
    fireEvent.click(toggle());
    expect(toggle().getAttribute("aria-checked")).toBe("false");
    expect(await screen.findByRole("alert")).toHaveProperty(
      "textContent",
      "Не удалось сохранить настройки — вернули прежнее значение.",
    );
    expect(toggle().getAttribute("aria-checked")).toBe("true");
  });
});

describe("настройки: тревоги", () => {
  it("виды тревог сохраняются на сервере", async () => {
    const initial = state();
    let serverSettings = initial.settings;
    const fetchImpl = vi.fn(async (input: string, init?: RequestInit) => {
      if (input === "/auth/me") return jsonResponse(200, { name: "Илья" });
      if (input === "/api/settings" && init?.method === "PUT") {
        const patch = JSON.parse(String(init?.body)) as SettingsPatch;
        serverSettings = mergeForTest(serverSettings, patch);
        return jsonResponse(200, serverSettings);
      }
      return jsonResponse(404, { error: "not_found" });
    });
    renderSettings(initial, { fetchImpl });
    for (const label of [
      "Оплата",
      "Сервер не отвечает",
      "Копия не прошла",
      "Место на диске",
      "Лимит модели",
      "Сайт не отвечает",
    ]) {
      expect(screen.getByRole("switch", { name: label })).toBeTruthy();
    }
    const site = screen.getByRole("switch", { name: "Сайт не отвечает" });
    fireEvent.click(site);
    await waitFor(() => expect(serverSettings.alerts.site).toBe(false));
    expect(site.getAttribute("aria-checked")).toBe("false");
  });

  it("тревоги «Память» и «Процессор» переключаются и сохраняются на сервере", async () => {
    const initial = state();
    let serverSettings = initial.settings;
    const bodies: SettingsPatch[] = [];
    const fetchImpl = vi.fn(async (input: string, init?: RequestInit) => {
      if (input === "/auth/me") return jsonResponse(200, { name: "Илья" });
      if (input === "/api/settings" && init?.method === "PUT") {
        const patch = JSON.parse(String(init?.body)) as SettingsPatch;
        bodies.push(patch);
        serverSettings = mergeForTest(serverSettings, patch);
        return jsonResponse(200, serverSettings);
      }
      return jsonResponse(404, { error: "not_found" });
    });
    renderSettings(initial, { fetchImpl });
    const memory = screen.getByRole("switch", { name: "Память" });
    const cpu = screen.getByRole("switch", { name: "Процессор" });
    expect(memory.getAttribute("aria-checked")).toBe("true");
    expect(cpu.getAttribute("aria-checked")).toBe("false");

    fireEvent.click(memory);
    await waitFor(() => expect(serverSettings.alerts.memory).toBe(false));
    expect(memory.getAttribute("aria-checked")).toBe("false");

    fireEvent.click(cpu);
    await waitFor(() => expect(serverSettings.alerts.cpu).toBe(true));
    expect(cpu.getAttribute("aria-checked")).toBe("true");
    expect(bodies).toEqual([{ alerts: { memory: false } }, { alerts: { cpu: true } }]);
  });

});

describe("настройки: кто вошёл и выход", () => {
  it("показывает имя из /auth/me, «Выйти» удаляет сессию и переводит на вход", async () => {
    const initial = state();
    const calls: Array<{ url: string; method: string }> = [];
    const fetchImpl = vi.fn(async (input: string, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      calls.push({ url, method });
      if (url === "/auth/me") return jsonResponse(200, { name: "Илья" });
      if (url === "/auth/logout" && method === "POST") {
        return { status: 204, ok: true, json: async () => null } as unknown as Response;
      }
      return jsonResponse(404, { error: "not_found" });
    });
    const { controller } = renderSettings(initial, { fetchImpl });
    expect(await screen.findByText("Илья")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Выйти" }));
    await waitFor(() =>
      expect(calls.some((call) => call.url === "/auth/logout" && call.method === "POST")).toBe(true),
    );
    await waitFor(() => expect(controller.getSnapshot().phase).toBe("login"));
    expect(controller.getSnapshot().data).toBeNull();
    expect(window.location.pathname).toBe("/login");
  });

  it("ошибка выхода не выкидывает из сессии и видна человеку", async () => {
    const initial = state();
    const { controller } = renderSettings(initial, {
      fetchImpl: async (input) => {
        if (input === "/auth/me") return jsonResponse(200, { name: "Илья" });
        if (input === "/auth/logout") return jsonResponse(500, { error: "boom" });
        return jsonResponse(404, { error: "not_found" });
      },
    });
    await screen.findByText("Илья");
    fireEvent.click(screen.getByRole("button", { name: "Выйти" }));
    expect(await screen.findByRole("alert")).toHaveProperty(
      "textContent",
      "Не удалось выйти. Попробуйте ещё раз.",
    );
    expect(controller.getSnapshot().phase).toBe("ready");
    expect(controller.getSnapshot().data).not.toBeNull();
  });
});

describe("настройки: тема и живой фон в браузере", () => {
  it("тема читается, сохраняется и применяется; «как в системе» следует системной", () => {
    expect(readThemePreference()).toBe("sys");
    localStorage.setItem(THEME_STORAGE_KEY, "dark");
    expect(readThemePreference()).toBe("dark");
    expect(resolveTheme("sys", true)).toBe("dark");
    expect(resolveTheme("sys", false)).toBe("light");
    expect(resolveTheme("light", true)).toBe("light");
    applyThemePreference("dark", document, false);
    expect(document.documentElement.dataset.theme).toBe("dark");
    saveThemePreference("light");
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("light");
    applyThemePreference("sys", document, true);
    expect(document.documentElement.dataset.theme).toBe("dark");
  });

  it("заблокированный localStorage не роняет чтение и запись темы", () => {
    const original = Object.getOwnPropertyDescriptor(window, "localStorage");
    Object.defineProperty(window, "localStorage", {
      configurable: true,
      get() {
        throw new DOMException("The operation is insecure.", "SecurityError");
      },
    });
    try {
      expect(readThemePreference()).toBe("sys");
      expect(() => saveThemePreference("dark")).not.toThrow();
      expect(() => applyThemePreference("dark")).not.toThrow();
      expect(document.documentElement.dataset.theme).toBe("dark");
    } finally {
      if (original) {
        Object.defineProperty(window, "localStorage", original);
      } else {
        delete (window as unknown as { localStorage?: Storage }).localStorage;
      }
    }
  });

  it("после перезагрузки выбранная тема стоит с первого кадра, без вспышки другой", () => {
    localStorage.setItem(THEME_STORAGE_KEY, "dark");
    const pending = deferred<Response>();
    vi.stubGlobal("fetch", vi.fn(() => pending.promise));
    render(<App />);
    // Загрузка /api/state ещё не завершилась — тема уже тёмная на первом кадре.
    expect(document.documentElement.dataset.theme).toBe("dark");
  });

  it("панель меняет тему и живой фон, хранит их в браузере и не залипает", async () => {
    const initial = state({ resources: [resource()] });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string) => {
        if (input === "/api/state") return jsonResponse(200, initial);
        if (input === "/auth/me") return jsonResponse(200, { name: "Илья" });
        return jsonResponse(404, { error: "not_found" });
      }),
    );
    render(<App />);
    expect(await screen.findByRole("heading", { name: "Пульт" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Настройки" }));
    const dialog = screen.getByRole("dialog", { name: "Настройки" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Тёмная" }));
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("dark");
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(within(dialog).getByRole("button", { name: "Тёмная" }).getAttribute("aria-pressed")).toBe(
      "true",
    );

    const motion = within(dialog).getByRole("switch", { name: "Движение струн" });
    fireEvent.click(motion);
    expect(localStorage.getItem("pult.motion")).toBe("0");
    expect(motion.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(motion);
    expect(localStorage.getItem("pult.motion")).toBe("1");
    expect(motion.getAttribute("aria-checked")).toBe("true");

    fireEvent.click(within(dialog).getByRole("button", { name: "Как в системе" }));
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("sys");
    expect(document.documentElement.dataset.theme).toBe("light");
  });
});

describe("настройки: язык", () => {
  it("English в настройках: PUT /api/settings с locale en, html lang en без перезагрузки и localStorage", async () => {
    const initial = state({ settings: settings({ locale: "ru" }) });
    let serverSettings = initial.settings;
    const puts: SettingsPatch[] = [];
    const pending = deferred<Response>();
    const fetchMock = vi.fn(async (input: string, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url === "/api/state") return jsonResponse(200, { ...initial, settings: serverSettings });
      if (url === "/auth/me") return jsonResponse(200, { name: "Илья" });
      if (url === "/api/settings" && method === "PUT") {
        const patch = JSON.parse(String(init?.body)) as SettingsPatch;
        puts.push(patch);
        serverSettings = mergeForTest(serverSettings, patch);
        return pending.promise;
      }
      return jsonResponse(404, { error: "not_found" });
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<App />);
    expect(await screen.findByRole("heading", { name: "Пульт" })).toBeTruthy();
    await waitFor(() => expect(document.documentElement.lang).toBe("ru"));
    expect(localStorage.getItem("pult.locale")).toBe("ru");

    fireEvent.click(screen.getByRole("button", { name: "Настройки" }));
    let dialog = screen.getByRole("dialog", { name: "Настройки" });
    const english = within(dialog).getByRole("button", { name: "English" });
    expect(english.getAttribute("aria-pressed")).toBe("false");
    expect(within(dialog).getByRole("button", { name: "Русский" }).getAttribute("aria-pressed")).toBe(
      "true",
    );

    fireEvent.click(english);
    // Язык меняется сразу, не дожидаясь ответа PUT и без перезагрузки.
    await waitFor(() => expect(document.documentElement.lang).toBe("en"));
    expect(puts).toEqual([{ locale: "en" }]);
    expect(localStorage.getItem("pult.locale")).toBe("en");
    dialog = await screen.findByRole("dialog", { name: "Settings" });
    expect(within(dialog).getByRole("heading", { name: "Appearance" })).toBeTruthy();
    expect(within(dialog).getByText("Language")).toBeTruthy();
    expect(within(dialog).getByRole("button", { name: "English" }).getAttribute("aria-pressed")).toBe(
      "true",
    );
    expect(serverSettings.locale).toBe("en");

    await act(async () => {
      pending.resolve(jsonResponse(200, serverSettings));
      await Promise.resolve();
    });
    await waitFor(() => expect(document.documentElement.lang).toBe("en"));
    expect(localStorage.getItem("pult.locale")).toBe("en");
  });

  it("ошибка сохранения языка возвращает прежний язык и html lang", async () => {
    const initial = state({ settings: settings({ locale: "ru" }) });
    const puts: SettingsPatch[] = [];
    const pending = deferred<Response>();
    const fetchMock = vi.fn(async (input: string, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url === "/api/state") return jsonResponse(200, initial);
      if (url === "/auth/me") return jsonResponse(200, { name: "Илья" });
      if (url === "/api/settings" && method === "PUT") {
        puts.push(JSON.parse(String(init?.body)) as SettingsPatch);
        return pending.promise;
      }
      return jsonResponse(404, { error: "not_found" });
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<App />);
    expect(await screen.findByRole("heading", { name: "Пульт" })).toBeTruthy();
    await waitFor(() => expect(document.documentElement.lang).toBe("ru"));

    fireEvent.click(screen.getByRole("button", { name: "Настройки" }));
    const dialog = screen.getByRole("dialog", { name: "Настройки" });
    fireEvent.click(within(dialog).getByRole("button", { name: "English" }));
    await waitFor(() => expect(puts).toEqual([{ locale: "en" }]));
    // Оптимистично язык уже переключился и запомнился до ответа сервера.
    await waitFor(() => expect(document.documentElement.lang).toBe("en"));
    expect(localStorage.getItem("pult.locale")).toBe("en");
    expect(within(dialog).getByRole("button", { name: "English" }).getAttribute("aria-pressed")).toBe(
      "true",
    );

    await act(async () => {
      pending.resolve(jsonResponse(500, { error: "boom" }));
      await Promise.resolve();
    });
    expect(await within(dialog).findByRole("alert")).toBeTruthy();
    await waitFor(() => expect(document.documentElement.lang).toBe("ru"));
    expect(localStorage.getItem("pult.locale")).toBe("ru");
    expect(within(dialog).getByRole("button", { name: "Русский" }).getAttribute("aria-pressed")).toBe(
      "true",
    );
    expect(within(dialog).getByRole("button", { name: "English" }).getAttribute("aria-pressed")).toBe(
      "false",
    );
  });
});
