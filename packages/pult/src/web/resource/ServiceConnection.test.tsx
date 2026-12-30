// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import {
  connectionServiceEnabled,
  connectionServiceSchema,
  type ConnectionPollReason,
  type ConnectionService,
} from "../../contract/index";
import { I18nProvider } from "../i18n";
import { PanelHost, PanelProvider, usePanels } from "../panels";
import { PultStateController, type PultStateResponse } from "../state";
import { resourceFixtureState } from "./fixture";
import { openResourceEditPanel } from "./index";

type ConnectionView = {
  service: ConnectionService;
  resourceId: string;
  updatedAt: string;
  polledAt: string | null;
  pollResult: string | null;
  pollReason: ConnectionPollReason | null;
  rate?: number;
};

function response(status: number, body: unknown): Response {
  return {
    status,
    ok: status >= 200 && status < 300,
    json: async () => body,
  } as unknown as Response;
}

function balanceState(overrides: Partial<PultStateResponse["resources"][number]> = {}): PultStateResponse {
  const base = resourceFixtureState("server");
  return {
    ...base,
    resources: [
      {
        ...base.resources[0]!,
        id: "bal-1",
        kind: "balance",
        name: "OpenRouter balance",
        price: null,
        currency: "USD",
        period: null,
        paidUntil: null,
        hoster: "FirstVDS",
        location: "Moscow",
        note: null,
        balance: {
          amount: 100,
          dailySpend: 2,
          recordedAt: base.now,
          source: "manual",
        },
        ...overrides,
      },
    ],
    projects: [],
    measurements: [],
    checks: [],
    modelLimits: [],
    incidents: [],
  };
}

function subscriptionState(
  overrides: Partial<PultStateResponse["resources"][number]> = {},
): PultStateResponse {
  const base = resourceFixtureState("server");
  return {
    ...base,
    resources: [
      {
        ...base.resources[0]!,
        id: "sub-1",
        kind: "subscription",
        name: "MobileProxy",
        price: 100,
        currency: "RUB",
        period: "month",
        paidUntil: "2026-12-15",
        hoster: null,
        location: null,
        note: null,
        balance: null,
        ...overrides,
      },
    ],
    projects: [],
    measurements: [],
    checks: [],
    modelLimits: [],
    incidents: [],
  };
}

function connection(
  service: ConnectionService,
  overrides: Partial<ConnectionView> = {},
): ConnectionView {
  return {
    service,
    resourceId: "bal-1",
    updatedAt: "2026-11-18T07:00:00.000Z",
    polledAt: null,
    pollResult: null,
    pollReason: null,
    ...overrides,
  };
}

async function withServiceDisabled<T>(
  service: ConnectionService,
  fn: () => Promise<T>,
): Promise<T> {
  const previous = connectionServiceEnabled[service];
  connectionServiceEnabled[service] = false;
  try {
    return await fn();
  } finally {
    connectionServiceEnabled[service] = previous;
  }
}

async function withServiceEnabled<T>(
  service: ConnectionService,
  fn: () => Promise<T>,
): Promise<T> {
  const previous = connectionServiceEnabled[service];
  connectionServiceEnabled[service] = true;
  try {
    return await fn();
  } finally {
    connectionServiceEnabled[service] = previous;
  }
}

function setup(
  state: PultStateResponse,
  fetchImpl: (input: string, init?: RequestInit) => Promise<Response>,
  locale: "ru" | "en" = "ru",
) {
  const controller = new PultStateController({
    fetchImpl,
    document: null,
    now: () => Date.parse(state.now),
  });
  controller.replaceState(state);
  let panels: ReturnType<typeof usePanels> | null = null;
  function Capture() {
    panels = usePanels();
    return null;
  }
  const utils = render(
    <I18nProvider locale={locale}>
      <PanelProvider phone={false}>
        <div data-board className="board desktop">
          <div className="host">
            <Capture />
            <PanelHost />
          </div>
        </div>
      </PanelProvider>
    </I18nProvider>,
  );
  const api = panels!;
  const env = {
    controller,
    phone: false,
    openPanel: (...args: Parameters<typeof api.openPanel>) => api.openPanel(...args),
    closePanel: (...args: Parameters<typeof api.closePanel>) => api.closePanel(...args),
    initialState: state,
    locale,
  };
  act(() => openResourceEditPanel(env, state.resources[0]!.id));
  return { ...utils, controller };
}

function cyrillicIn(root: ParentNode): string[] {
  const bad: string[] = [];
  const text = root.textContent ?? "";
  if (/[а-яё]/i.test(text)) bad.push(`text: ${text}`);
  for (const element of root.querySelectorAll("[aria-label], [title], [placeholder]")) {
    for (const attr of ["aria-label", "title", "placeholder"]) {
      const value = element.getAttribute(attr);
      if (value && /[а-яё]/i.test(value)) bad.push(`${attr}: ${value}`);
    }
  }
  return bad;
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
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  window.history.replaceState(null, "", "/");
});

describe("подключение сервиса к балансу", () => {
  it("баланс без подключения: сервис, ключ, подсказки; после сохранения поле очищено и ключа нет в состоянии", async () => {
    const state = balanceState();
    const key = "test-secret-key-123";
    const calls: Array<{ method: string; url: string; body: unknown }> = [];
    const fetchImpl = vi.fn(async (input: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      if (input === "/api/state") return response(200, state);
      if (input === "/api/connections" && method === "GET") {
        return response(200, { available: true, connections: [] });
      }
      if (input.startsWith("/api/connections/") && method === "PUT") {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        calls.push({ method, url: input, body });
        return response(
          200,
          connection("openrouter", {
            resourceId: String(body.resourceId),
            updatedAt: state.now,
          }),
        );
      }
      return response(404, { error: "not_found" });
    });
    const { controller } = setup(state, fetchImpl);

    expect(await screen.findByRole("button", { name: "Подключить" })).toBeTruthy();
    expect(screen.getByRole("combobox", { name: "Сервис" })).toBeTruthy();
    const keyInput = screen.getByLabelText("Ключ сервиса") as HTMLInputElement;
    expect(keyInput.type).toBe("password");
    expect(screen.getByRole("link", { name: "Открыть ключи OpenRouter" }).getAttribute("href")).toBe(
      "https://openrouter.ai/keys",
    );
    expect(document.body.textContent).toContain("не выпускает ключи только на чтение");
    expect(document.body.textContent).toContain("management key или ключ администратора");
    expect((screen.getByLabelText("Баланс: остаток") as HTMLInputElement).disabled).toBe(false);

    fireEvent.change(screen.getByRole("combobox", { name: "Сервис" }), {
      target: { value: "deepseek" },
    });
    expect(screen.getByRole("link", { name: "Открыть ключи DeepSeek" })).toBeTruthy();
    expect(document.body.textContent).toContain("DeepSeek не выпускает ключи только на чтение");
    fireEvent.change(screen.getByRole("combobox", { name: "Сервис" }), {
      target: { value: "openrouter" },
    });

    fireEvent.change(keyInput, { target: { value: key } });
    fireEvent.click(screen.getByRole("button", { name: "Подключить" }));
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]).toEqual({
      method: "PUT",
      url: "/api/connections/openrouter",
      body: { resourceId: "bal-1", key },
    });
    await waitFor(() => expect(keyInput.value).toBe(""));
    expect(document.body.innerHTML).not.toContain(key);
    expect(JSON.stringify(controller.getSnapshot())).not.toContain(key);
    expect(JSON.stringify(localStorage)).not.toContain(key);
    expect(screen.getByText("Ещё не обновлялось")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Заменить ключ" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Отключить" })).toBeTruthy();
    expect((screen.getByLabelText("Баланс: остаток") as HTMLInputElement).disabled).toBe(true);
    expect((screen.getByLabelText("Баланс: расход в день") as HTMLInputElement).disabled).toBe(false);
  });

  it("выключенный сервис не предлагается в карточке", async () => {
    await withServiceDisabled("deepgram", async () => {
      const state = balanceState();
      const fetchImpl = vi.fn(async (input: string) => {
        if (input === "/api/state") return response(200, state);
        if (input === "/api/connections") {
          return response(200, { available: true, connections: [] });
        }
        return response(404, { error: "not_found" });
      });
      setup(state, fetchImpl);
      const select = (await screen.findByRole("combobox", {
        name: "Сервис",
      })) as HTMLSelectElement;
      const enabled = connectionServiceSchema.options.filter(
        (service) => connectionServiceEnabled[service],
      );
      expect(Array.from(select.options).map((option) => option.value)).toEqual(enabled);
      expect(enabled).not.toContain("deepgram");
      expect(Array.from(select.options).map((option) => option.textContent)).not.toContain(
        "Deepgram",
      );
    });
  });

  it("fal выключен флагом: не предлагается в карточке", async () => {
    await withServiceDisabled("fal", async () => {
      const state = balanceState();
      const fetchImpl = vi.fn(async (input: string) => {
        if (input === "/api/state") return response(200, state);
        if (input === "/api/connections") {
          return response(200, { available: true, connections: [] });
        }
        return response(404, { error: "not_found" });
      });
      setup(state, fetchImpl);
      const select = (await screen.findByRole("combobox", {
        name: "Сервис",
      })) as HTMLSelectElement;
      const enabled = connectionServiceSchema.options.filter(
        (service) => connectionServiceEnabled[service],
      );
      expect(Array.from(select.options).map((option) => option.value)).toEqual(enabled);
      expect(enabled).not.toContain("fal");
      expect(Array.from(select.options).map((option) => option.textContent)).not.toContain(
        "fal.ai",
      );
    });
  });

  it("ProxyAPI выключен флагом: не предлагается в карточке", async () => {
    await withServiceDisabled("proxyapi", async () => {
      const state = balanceState();
      const fetchImpl = vi.fn(async (input: string) => {
        if (input === "/api/state") return response(200, state);
        if (input === "/api/connections") {
          return response(200, { available: true, connections: [] });
        }
        return response(404, { error: "not_found" });
      });
      setup(state, fetchImpl);
      const select = (await screen.findByRole("combobox", {
        name: "Сервис",
      })) as HTMLSelectElement;
      const enabled = connectionServiceSchema.options.filter(
        (service) => connectionServiceEnabled[service],
      );
      expect(Array.from(select.options).map((option) => option.value)).toEqual(enabled);
      expect(enabled).not.toContain("proxyapi");
      expect(Array.from(select.options).map((option) => option.textContent)).not.toContain(
        "ProxyAPI",
      );
    });
  });

  it("2Captcha выключен флагом: не предлагается в карточке", async () => {
    await withServiceDisabled("twocaptcha", async () => {
      const state = balanceState();
      const fetchImpl = vi.fn(async (input: string) => {
        if (input === "/api/state") return response(200, state);
        if (input === "/api/connections") {
          return response(200, { available: true, connections: [] });
        }
        return response(404, { error: "not_found" });
      });
      setup(state, fetchImpl);
      const select = (await screen.findByRole("combobox", {
        name: "Сервис",
      })) as HTMLSelectElement;
      const enabled = connectionServiceSchema.options.filter(
        (service) => connectionServiceEnabled[service],
      );
      expect(Array.from(select.options).map((option) => option.value)).toEqual(enabled);
      expect(enabled).not.toContain("twocaptcha");
      expect(Array.from(select.options).map((option) => option.textContent)).not.toContain(
        "2Captcha",
      );
    });
  });

  it("сохранённое подключение выключенного сервиса не отвергает весь список в вебе", async () => {
    await withServiceDisabled("deepgram", async () => {
      const state = balanceState();
      const disabledConnection = connection("deepgram");
      const enabledConnection = connection("openrouter", {
        resourceId: "bal-other",
        polledAt: state.now,
        pollResult: "ok",
        pollReason: "ok",
      });
      const fetchImpl = vi.fn(async (input: string) => {
        if (input === "/api/state") return response(200, state);
        if (input === "/api/connections") {
          return response(200, {
            available: true,
            connections: [disabledConnection, enabledConnection],
          });
        }
        return response(404, { error: "not_found" });
      });
      setup(state, fetchImpl);
      expect(await screen.findByRole("button", { name: "Подключить" })).toBeTruthy();
      expect(screen.queryByText("Не удалось загрузить подключение.")).toBeNull();
      expect(screen.queryByRole("button", { name: "Отключить" })).toBeNull();
    });
  });

  it("при подключённом сервисе расход вводится и сохраняется, источник и время остатка не меняются", async () => {
    const recordedAt = "2026-11-18T06:00:00.000Z";
    const state = balanceState({
      balance: { amount: 100, dailySpend: 2, recordedAt, source: "openrouter" },
    });
    const connected = connection("openrouter", {
      polledAt: state.now,
      pollResult: "ok",
      pollReason: "ok",
    });
    const patches: Array<Record<string, unknown>> = [];
    const fetchImpl = vi.fn(async (input: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      if (input === "/api/state") return response(200, state);
      if (input === "/api/connections" && method === "GET") {
        return response(200, { available: true, connections: [connected] });
      }
      if (input === "/api/resources/bal-1" && method === "PATCH") {
        patches.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return response(200, state);
      }
      return response(404, { error: "not_found" });
    });
    setup(state, fetchImpl);

    expect(await screen.findByRole("button", { name: "Отключить" })).toBeTruthy();
    const amount = screen.getByLabelText("Баланс: остаток") as HTMLInputElement;
    const spend = screen.getByLabelText("Баланс: расход в день") as HTMLInputElement;
    expect(amount.disabled).toBe(true);
    expect(spend.disabled).toBe(false);
    const currency = screen.getByRole("group", { name: "Валюта" });
    for (const button of within(currency).getAllByRole("button")) {
      expect((button as HTMLButtonElement).disabled).toBe(true);
    }

    fireEvent.change(spend, { target: { value: "5" } });
    fireEvent.click(screen.getByRole("button", { name: "Сохранить" }));
    await waitFor(() => expect(patches).toHaveLength(1));
    expect(patches[0]).toEqual({
      balance: { amount: 100, dailySpend: 5, recordedAt, source: "openrouter" },
    });
  });

  it("Enter в поле ключа подключает или заменяет ключ и не отправляет форму ресурса", async () => {
    const state = balanceState();
    const calls: Array<{ method: string; url: string; body?: unknown }> = [];
    const fetchImpl = vi.fn(async (input: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      if (input === "/api/state") return response(200, state);
      if (input === "/api/connections" && method === "GET") {
        return response(200, { available: true, connections: [] });
      }
      if (input.startsWith("/api/connections/") && method === "PUT") {
        calls.push({
          method,
          url: input,
          body: JSON.parse(String(init?.body)) as Record<string, unknown>,
        });
        return response(200, connection("openrouter", { updatedAt: state.now }));
      }
      if (input.startsWith("/api/resources/") && method === "PATCH") {
        calls.push({ method, url: input });
        return response(200, state);
      }
      return response(404, { error: "not_found" });
    });
    setup(state, fetchImpl);

    const keyInput = (await screen.findByLabelText("Ключ сервиса")) as HTMLInputElement;
    fireEvent.change(keyInput, { target: { value: "test-key-enter-1" } });
    expect(fireEvent.keyDown(keyInput, { key: "Enter" })).toBe(false);
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]).toEqual({
      method: "PUT",
      url: "/api/connections/openrouter",
      body: { resourceId: "bal-1", key: "test-key-enter-1" },
    });
    await waitFor(() => expect(keyInput.value).toBe(""));

    fireEvent.change(keyInput, { target: { value: "test-key-enter-2" } });
    expect(fireEvent.keyDown(keyInput, { key: "Enter" })).toBe(false);
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[1]).toEqual({
      method: "PUT",
      url: "/api/connections/openrouter",
      body: { resourceId: "bal-1", key: "test-key-enter-2" },
    });
    expect(calls.some((call) => call.method === "PATCH")).toBe(false);
  });

  it("набранный, но не сохранённый остаток не уходит ручным после подключения сервиса", async () => {
    const state = balanceState();
    const patches: Array<Record<string, unknown>> = [];
    const fetchImpl = vi.fn(async (input: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      if (input === "/api/state") return response(200, state);
      if (input === "/api/connections" && method === "GET") {
        return response(200, { available: true, connections: [] });
      }
      if (input === "/api/connections/openrouter" && method === "PUT") {
        return response(200, connection("openrouter", { updatedAt: state.now }));
      }
      if (input === "/api/resources/bal-1" && method === "PATCH") {
        patches.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return response(200, state);
      }
      return response(404, { error: "not_found" });
    });
    setup(state, fetchImpl);

    expect(await screen.findByRole("button", { name: "Подключить" })).toBeTruthy();
    const amount = screen.getByLabelText("Баланс: остаток") as HTMLInputElement;
    fireEvent.change(amount, { target: { value: "250" } });
    fireEvent.change(screen.getByLabelText("Заметка"), { target: { value: "новая заметка" } });
    fireEvent.change(screen.getByLabelText("Ключ сервиса"), { target: { value: "test-key-1" } });
    fireEvent.click(screen.getByRole("button", { name: "Подключить" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Отключить" })).toBeTruthy());
    expect(amount.disabled).toBe(true);
    expect(amount.value).not.toBe("250");

    fireEvent.click(screen.getByRole("button", { name: "Сохранить" }));
    await waitFor(() => expect(patches).toHaveLength(1));
    expect(patches[0]).toEqual({ note: "новая заметка" });
  });

  it("после отключения остаток показывает значение с сервера, и ввод прежнего числа сохраняется", async () => {
    const state = balanceState();
    const connected = connection("openrouter", {
      polledAt: state.now,
      pollResult: "ok",
      pollReason: "ok",
    });
    const fresh = balanceState({
      balance: {
        amount: 80,
        dailySpend: 2,
        recordedAt: "2026-11-18T06:30:00.000Z",
        source: "openrouter",
      },
    });
    let currentState = state;
    const patches: Array<Record<string, unknown>> = [];
    const fetchImpl = vi.fn(async (input: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      if (input === "/api/state") return response(200, currentState);
      if (input === "/api/connections" && method === "GET") {
        return response(200, { available: true, connections: [connected] });
      }
      if (input === "/api/connections/openrouter" && method === "DELETE") {
        currentState = fresh;
        return response(204, null);
      }
      if (input === "/api/resources/bal-1" && method === "PATCH") {
        patches.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return response(200, fresh);
      }
      return response(404, { error: "not_found" });
    });
    setup(state, fetchImpl);
    expect(await screen.findByRole("button", { name: "Отключить" })).toBeTruthy();
    const amount = screen.getByLabelText("Баланс: остаток") as HTMLInputElement;
    expect(amount.value).toBe("100");

    fireEvent.click(screen.getByRole("button", { name: "Отключить" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Подключить" })).toBeTruthy());
    await waitFor(() => expect(amount.value).toBe("80"));
    expect(amount.disabled).toBe(false);

    fireEvent.change(amount, { target: { value: "100" } });
    fireEvent.click(screen.getByRole("button", { name: "Сохранить" }));
    await waitFor(() => expect(patches).toHaveLength(1));
    expect(patches[0]).toEqual({
      balance: { amount: 100, dailySpend: 2, recordedAt: fresh.now, source: "manual" },
    });
  });

  it("после подключения и замены ключа карточка перечитывает ресурс с сервера", async () => {
    const state = balanceState();
    const polled = balanceState({
      balance: {
        amount: 80,
        dailySpend: 2,
        recordedAt: state.now,
        source: "openrouter",
      },
    });
    const replaced = balanceState({
      balance: {
        amount: 60,
        dailySpend: 2,
        recordedAt: state.now,
        source: "openrouter",
      },
    });
    let currentState = state;
    let saves = 0;
    const fetchImpl = vi.fn(async (input: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      if (input === "/api/state") return response(200, currentState);
      if (input === "/api/connections" && method === "GET") {
        return response(200, { available: true, connections: [] });
      }
      if (input === "/api/connections/openrouter" && method === "PUT") {
        saves += 1;
        currentState = saves === 1 ? polled : replaced;
        return response(200, connection("openrouter", { updatedAt: state.now }));
      }
      return response(404, { error: "not_found" });
    });
    setup(state, fetchImpl);
    expect(await screen.findByRole("button", { name: "Подключить" })).toBeTruthy();
    const amount = screen.getByLabelText("Баланс: остаток") as HTMLInputElement;
    expect(amount.value).toBe("100");
    fireEvent.change(screen.getByLabelText("Ключ сервиса"), {
      target: { value: "test-key-reload-1" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Подключить" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Заменить ключ" })).toBeTruthy());
    await waitFor(() => expect(amount.value).toBe("80"));

    fireEvent.change(screen.getByLabelText("Ключ сервиса"), {
      target: { value: "test-key-reload-2" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Заменить ключ" }));
    await waitFor(() => expect(amount.value).toBe("60"));
  });

  it("занятый другим балансом сервис: сообщение и подключить нельзя; ru/en", async () => {
    const base = balanceState();
    const state: PultStateResponse = {
      ...base,
      resources: [
        ...base.resources,
        {
          ...base.resources[0]!,
          id: "bal-2",
          name: "Second balance",
          kind: "balance",
        },
      ],
    };
    const taken = connection("openrouter", { resourceId: "bal-2" });
    const fetchImpl = vi.fn(async (input: string, _init?: RequestInit) => {
      if (input === "/api/state") return response(200, state);
      if (input === "/api/connections") {
        return response(200, { available: true, connections: [taken] });
      }
      return response(404, { error: "not_found" });
    });

    const ru = setup(state, fetchImpl, "ru");
    expect(await screen.findByText(/уже подключён к другому балансу/)).toBeTruthy();
    const ruButton = screen.getByRole("button", { name: "Подключить" }) as HTMLButtonElement;
    expect(ruButton.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("Ключ сервиса"), { target: { value: "test-key" } });
    expect(fireEvent.keyDown(screen.getByLabelText("Ключ сервиса"), { key: "Enter" })).toBe(false);
    expect(screen.getAllByText(/уже подключён к другому балансу/)).toHaveLength(1);
    expect(
      fetchImpl.mock.calls.some(
        ([url, init]) => url === "/api/connections/openrouter" && init?.method === "PUT",
      ),
    ).toBe(false);
    fireEvent.change(screen.getByRole("combobox", { name: "Сервис" }), {
      target: { value: "deepseek" },
    });
    expect((screen.getByRole("button", { name: "Подключить" }) as HTMLButtonElement).disabled).toBe(false);
    ru.unmount();

    const en = setup(state, fetchImpl, "en");
    expect(await screen.findByText(/already connected to another balance/)).toBeTruthy();
    expect((screen.getByRole("button", { name: "Connect" }) as HTMLButtonElement).disabled).toBe(true);
    expect(cyrillicIn(document.body)).toEqual([]);
    en.unmount();
  });

  it("сервис на ресурсе, который перестал быть балансом, не считается занятым", async () => {
    const base = balanceState();
    const state: PultStateResponse = {
      ...base,
      resources: [
        ...base.resources,
        {
          ...base.resources[0]!,
          id: "bal-2",
          name: "Former balance",
          kind: "server",
        },
      ],
    };
    const stale = connection("openrouter", { resourceId: "bal-2" });
    const fetchImpl = vi.fn(async (input: string, _init?: RequestInit) => {
      if (input === "/api/state") return response(200, state);
      if (input === "/api/connections") {
        return response(200, { available: true, connections: [stale] });
      }
      return response(404, { error: "not_found" });
    });
    setup(state, fetchImpl);
    expect(await screen.findByRole("button", { name: "Подключить" })).toBeTruthy();
    expect(screen.queryByText(/уже подключён к другому балансу/)).toBeNull();
    expect((screen.getByRole("button", { name: "Подключить" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("у баланса без остатка после подключения расход заблокирован, и ноль не записывается", async () => {
    const state = balanceState({ balance: null });
    const connected = connection("openrouter", {
      polledAt: state.now,
      pollResult: "ok",
      pollReason: "ok",
    });
    const patches: Array<Record<string, unknown>> = [];
    const fetchImpl = vi.fn(async (input: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      if (input === "/api/state") return response(200, state);
      if (input === "/api/connections" && method === "GET") {
        return response(200, { available: true, connections: [connected] });
      }
      if (input === "/api/resources/bal-1" && method === "PATCH") {
        patches.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return response(200, state);
      }
      return response(404, { error: "not_found" });
    });
    setup(state, fetchImpl);
    expect(await screen.findByRole("button", { name: "Отключить" })).toBeTruthy();
    const amount = screen.getByLabelText("Баланс: остаток") as HTMLInputElement;
    const spend = screen.getByLabelText("Баланс: расход в день") as HTMLInputElement;
    expect(amount.disabled).toBe(true);
    expect(amount.value).toBe("");
    expect(spend.disabled).toBe(true);
    expect(
      screen.getByText("Расход можно указать после первого обновления остатка"),
    ).toBeTruthy();

    fireEvent.change(screen.getByLabelText("Заметка"), { target: { value: "новая заметка" } });
    fireEvent.click(screen.getByRole("button", { name: "Сохранить" }));
    await waitFor(() => expect(patches).toHaveLength(1));
    expect(patches[0]).toEqual({ note: "новая заметка" });
    expect(JSON.stringify(patches[0])).not.toContain('"balance"');
  });

  it("расход, набранный до подключения, не уходит ручным балансом без остатка; подсказка на ru/en", async () => {
    const state = balanceState({ balance: null });
    const patches: Array<Record<string, unknown>> = [];
    let connectedNow = false;
    const fetchImpl = vi.fn(async (input: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      if (input === "/api/state") return response(200, state);
      if (input === "/api/connections" && method === "GET") {
        return response(200, {
          available: true,
          connections: connectedNow
            ? [
                connection("openrouter", {
                  polledAt: state.now,
                  pollResult: "ok",
                  pollReason: "ok",
                }),
              ]
            : [],
        });
      }
      if (input === "/api/connections/openrouter" && method === "PUT") {
        connectedNow = true;
        return response(200, connection("openrouter", { updatedAt: state.now }));
      }
      if (input === "/api/resources/bal-1" && method === "PATCH") {
        patches.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return response(200, state);
      }
      return response(404, { error: "not_found" });
    });
    const ru = setup(state, fetchImpl);
    expect(await screen.findByRole("button", { name: "Подключить" })).toBeTruthy();
    const spend = screen.getByLabelText("Баланс: расход в день") as HTMLInputElement;
    expect(spend.disabled).toBe(false);
    fireEvent.change(spend, { target: { value: "5" } });
    fireEvent.change(screen.getByLabelText("Заметка"), {
      target: { value: "после подключения" },
    });
    fireEvent.change(screen.getByLabelText("Ключ сервиса"), {
      target: { value: "test-key-no-balance" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Подключить" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Отключить" })).toBeTruthy());
    expect(spend.disabled).toBe(true);
    expect(
      screen.getByText("Расход можно указать после первого обновления остатка"),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Сохранить" }));
    await waitFor(() => expect(patches).toHaveLength(1));
    expect(patches[0]).toEqual({ note: "после подключения" });
    ru.unmount();

    const en = setup(state, fetchImpl, "en");
    expect(await screen.findByRole("button", { name: "Disconnect" })).toBeTruthy();
    expect(
      screen.getByText(
        "You can set the daily spend after the balance is updated for the first time.",
      ),
    ).toBeTruthy();
    expect((screen.getByLabelText("Balance: daily spend") as HTMLInputElement).disabled).toBe(true);
    en.unmount();
  });

  it("серверный отказ service_taken показывается понятным текстом", async () => {
    const state = balanceState();
    const fetchImpl = vi.fn(async (input: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      if (input === "/api/state") return response(200, state);
      if (input === "/api/connections" && method === "GET") {
        return response(200, { available: true, connections: [] });
      }
      if (input === "/api/connections/openrouter" && method === "PUT") {
        return response(409, { error: "service_taken" });
      }
      return response(404, { error: "not_found" });
    });
    setup(state, fetchImpl);
    expect(await screen.findByRole("button", { name: "Подключить" })).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Ключ сервиса"), { target: { value: "test-key" } });
    fireEvent.click(screen.getByRole("button", { name: "Подключить" }));
    expect(await screen.findByText(/уже подключён к другому балансу/)).toBeTruthy();
  });

  it("неизвестный pollReason показывается как unknown и не ломает блок; ru/en", async () => {
    const state = balanceState();
    const future = {
      ...connection("openrouter", { polledAt: state.now, pollResult: "ok" }),
      pollReason: "future_reason",
    };
    const fetchImpl = vi.fn(async (input: string) => {
      if (input === "/api/state") return response(200, state);
      if (input === "/api/connections") {
        return response(200, { available: true, connections: [future] });
      }
      return response(404, { error: "not_found" });
    });

    const ru = setup(state, fetchImpl, "ru");
    expect(await screen.findByText(/Не удалось обновить остаток/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Заменить ключ" })).toBeTruthy();
    ru.unmount();

    const en = setup(state, fetchImpl, "en");
    expect(await screen.findByText(/Could not update the balance/)).toBeTruthy();
    expect(cyrillicIn(document.body)).toEqual([]);
    en.unmount();
  });

  it("подсказка OpenRouter про management key или ключ администратора есть на английском без русских букв", async () => {
    const state = balanceState();
    const fetchImpl = vi.fn(async (input: string) => {
      if (input === "/api/state") return response(200, state);
      if (input === "/api/connections") {
        return response(200, { available: true, connections: [] });
      }
      return response(404, { error: "not_found" });
    });
    setup(state, fetchImpl, "en");
    expect(await screen.findByRole("button", { name: "Connect" })).toBeTruthy();
    expect(document.body.textContent).toContain("management key or an administrator key");
    expect(cyrillicIn(document.body)).toEqual([]);
  });

  it("показывает обновление и причины сбоя по коду, а не по русскому тексту сервера; на английском без русских букв", async () => {
    const cases: Array<{
      reason: ConnectionPollReason;
      ru: string;
      en: string;
    }> = [
      { reason: "unauthorized", ru: "Ключ не подошёл", en: "The key was rejected" },
      { reason: "unreachable", ru: "Сервис не ответил", en: "The service did not respond" },
      {
        reason: "bad_response",
        ru: "Ответ сервиса не распознан",
        en: "The service response could not be recognized",
      },
    ];
    for (const item of cases) {
      const state = balanceState();
      const stored = connection("openrouter", {
        polledAt: state.now,
        pollResult: "HTTP 401: ключ не принят body-secret-marker",
        pollReason: item.reason,
      });
      const fetchImpl = vi.fn(async (input: string) => {
        if (input === "/api/state") return response(200, state);
        if (input === "/api/connections") {
          return response(200, { available: true, connections: [stored] });
        }
        return response(404, { error: "not_found" });
      });
      const ru = setup(state, fetchImpl, "ru");
      expect(await screen.findByText(new RegExp(item.ru))).toBeTruthy();
      expect(document.body.textContent).not.toContain("body-secret-marker");
      expect(document.body.textContent).toContain("Последняя попытка");
      ru.unmount();

      const en = setup(state, fetchImpl, "en");
      expect(await screen.findByText(new RegExp(item.en))).toBeTruthy();
      expect(cyrillicIn(document.body)).toEqual([]);
      en.unmount();
    }

    const state = balanceState();
    const ok = connection("openrouter", {
      polledAt: state.now,
      pollResult: "ok",
      pollReason: "ok",
    });
    const fetchImpl = vi.fn(async (input: string) => {
      if (input === "/api/state") return response(200, state);
      if (input === "/api/connections") {
        return response(200, { available: true, connections: [ok] });
      }
      return response(404, { error: "not_found" });
    });
    setup(state, fetchImpl, "ru");
    expect(await screen.findByText(/Обновлено/)).toBeTruthy();
  });

  it("замена ключа и отключение: после отключения остаток снова вводится вручную", async () => {
    const state = balanceState();
    const connected = connection("openrouter", {
      polledAt: state.now,
      pollResult: "ok",
      pollReason: "ok",
    });
    const calls: Array<{ method: string; url: string; body?: unknown }> = [];
    const fetchImpl = vi.fn(async (input: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      if (input === "/api/state") return response(200, state);
      if (input === "/api/connections" && method === "GET") {
        return response(200, { available: true, connections: [connected] });
      }
      if (input === "/api/connections/openrouter" && method === "PUT") {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        calls.push({ method, url: input, body });
        return response(
          200,
          connection("openrouter", {
            updatedAt: state.now,
            polledAt: state.now,
            pollResult: "ok",
            pollReason: "ok",
          }),
        );
      }
      if (input === "/api/connections/openrouter" && method === "DELETE") {
        calls.push({ method, url: input });
        return response(204, null);
      }
      if (input === "/api/resources/bal-1" && method === "PATCH") {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        calls.push({ method, url: input, body });
        return response(200, state);
      }
      return response(404, { error: "not_found" });
    });
    setup(state, fetchImpl);

    expect(await screen.findByRole("button", { name: "Отключить" })).toBeTruthy();
    const amount = screen.getByLabelText("Баланс: остаток") as HTMLInputElement;
    expect(amount.disabled).toBe(true);

    const keyInput = screen.getByLabelText("Ключ сервиса") as HTMLInputElement;
    fireEvent.change(keyInput, { target: { value: "test-new-key-456" } });
    fireEvent.click(screen.getByRole("button", { name: "Заменить ключ" }));
    await waitFor(() =>
      expect(calls.some((call) => call.method === "PUT" && call.url === "/api/connections/openrouter")).toBe(true),
    );
    await waitFor(() => expect(keyInput.value).toBe(""));
    expect((screen.getByLabelText("Баланс: остаток") as HTMLInputElement).disabled).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "Отключить" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Подключить" })).toBeTruthy());
    expect((screen.getByLabelText("Баланс: остаток") as HTMLInputElement).disabled).toBe(false);
    expect(calls).toEqual(
      expect.arrayContaining([{ method: "DELETE", url: "/api/connections/openrouter" }]),
    );

    const enabledAmount = screen.getByLabelText("Баланс: остаток") as HTMLInputElement;
    fireEvent.change(enabledAmount, { target: { value: "250" } });
    fireEvent.click(screen.getByRole("button", { name: "Сохранить" }));
    await waitFor(() => expect(calls.some((call) => call.method === "PATCH")).toBe(true));
    const patch = calls.find((call) => call.method === "PATCH");
    expect(patch?.body).toEqual({
      balance: { amount: 250, dailySpend: 2, recordedAt: state.now, source: "manual" },
    });
  });

  it("ошибки загрузки и сохранения видны человеку, а у не-баланса подключения нет", async () => {
    const state = balanceState();
    let listCalls = 0;
    const fetchImpl = vi.fn(async (input: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      if (input === "/api/state") return response(200, state);
      if (input === "/api/connections" && method === "GET") {
        listCalls += 1;
        if (listCalls === 1) return response(500, { error: "boom" });
        return response(200, { available: true, connections: [] });
      }
      if (input === "/api/connections/openrouter" && method === "PUT") {
        return response(503, { error: "secrets_unavailable" });
      }
      return response(404, { error: "not_found" });
    });
    setup(state, fetchImpl);
    expect(await screen.findByText("Не удалось загрузить подключение.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Повторить" }));
    expect(await screen.findByRole("button", { name: "Подключить" })).toBeTruthy();

    fireEvent.change(screen.getByLabelText("Ключ сервиса"), { target: { value: "test-key" } });
    fireEvent.click(screen.getByRole("button", { name: "Подключить" }));
    expect(
      await screen.findByText(
        "Хранение ключей выключено: на сервере не задан главный ключ PULT_SECRETS_KEY.",
      ),
    ).toBeTruthy();
  });

  it("старый сервер без поля pollReason читается как обновлённое подключение", async () => {
    const state = balanceState();
    const legacy = {
      service: "openrouter",
      resourceId: "bal-1",
      updatedAt: state.now,
      polledAt: state.now,
      pollResult: "ok",
    };
    const fetchImpl = vi.fn(async (input: string) => {
      if (input === "/api/state") return response(200, state);
      if (input === "/api/connections") {
        return response(200, { available: true, connections: [legacy] });
      }
      return response(404, { error: "not_found" });
    });
    setup(state, fetchImpl);
    expect(await screen.findByText(/Обновлено/)).toBeTruthy();
  });

  it("у ресурса не вида баланс блока подключения нет", async () => {
    const state = resourceFixtureState("server");
    const fetchImpl = vi.fn(async (input: string) => {
      if (input === "/api/state") return response(200, state);
      return response(200, { available: true, connections: [] });
    });
    setup(state, fetchImpl);
    expect(screen.getByRole("button", { name: "Сохранить" })).toBeTruthy();
    expect(screen.queryByText("Подключение сервиса")).toBeNull();
    // Вид в форме ещё не сохранён: сервер по-прежнему видит сервер, а не баланс.
    fireEvent.change(screen.getByRole("combobox", { name: "Вид" }), {
      target: { value: "balance" },
    });
    expect(screen.queryByText("Подключение сервиса")).toBeNull();
    expect(fetchImpl.mock.calls.some(([url]) => url === "/api/connections")).toBe(false);
  });

  it("Timeweb: где взять токен и предупреждение о доступе; расход в день не вводится вручную после подключения; ru/en", async () => {
    const state = balanceState();
    const calls: Array<{ method: string; url: string; body?: unknown }> = [];
    let connected = false;
    const fetchImpl = vi.fn(async (input: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      if (input === "/api/state") return response(200, state);
      if (input === "/api/connections" && method === "GET") {
        return response(200, {
          available: true,
          connections: connected
            ? [
                connection("timeweb", {
                  updatedAt: state.now,
                  polledAt: state.now,
                  pollResult: "ok",
                  pollReason: "ok",
                }),
              ]
            : [],
        });
      }
      if (input === "/api/connections/timeweb" && method === "PUT") {
        calls.push({
          method,
          url: input,
          body: JSON.parse(String(init?.body)) as Record<string, unknown>,
        });
        connected = true;
        return response(200, connection("timeweb", { updatedAt: state.now }));
      }
      if (input === "/api/connections/timeweb" && method === "DELETE") {
        calls.push({ method, url: input });
        connected = false;
        return response(204, null);
      }
      return response(404, { error: "not_found" });
    });

    const ru = setup(state, fetchImpl, "ru");
    expect(await screen.findByRole("button", { name: "Подключить" })).toBeTruthy();
    fireEvent.change(screen.getByRole("combobox", { name: "Сервис" }), {
      target: { value: "timeweb" },
    });
    expect(screen.getByRole("link", { name: "Открыть токены Timeweb Cloud" }).getAttribute("href")).toBe(
      "https://timeweb.cloud/my/api-keys",
    );
    expect(document.body.textContent).toContain("разделе API-токены");
    expect(document.body.textContent).toContain("только на чтение");
    expect(document.body.textContent).toContain("полный доступ");
    const amount = screen.getByLabelText("Баланс: остаток") as HTMLInputElement;
    const spend = screen.getByLabelText("Баланс: расход в день") as HTMLInputElement;
    expect(amount.disabled).toBe(false);
    expect(spend.disabled).toBe(false);

    fireEvent.change(screen.getByLabelText("Ключ сервиса"), {
      target: { value: "test-timeweb-key" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Подключить" }));
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]).toEqual({
      method: "PUT",
      url: "/api/connections/timeweb",
      body: { resourceId: "bal-1", key: "test-timeweb-key" },
    });
    await waitFor(() => expect(screen.getByRole("button", { name: "Отключить" })).toBeTruthy());
    expect(amount.disabled).toBe(true);
    expect(spend.disabled).toBe(true);
    expect(document.body.textContent).toContain("Остаток и расход в день обновляются по API");

    fireEvent.click(screen.getByRole("button", { name: "Отключить" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Подключить" })).toBeTruthy());
    expect(spend.disabled).toBe(false);
    ru.unmount();

    const en = setup(state, fetchImpl, "en");
    expect(await screen.findByRole("button", { name: "Connect" })).toBeTruthy();
    fireEvent.change(screen.getByRole("combobox", { name: "Service" }), {
      target: { value: "timeweb" },
    });
    expect(screen.getByRole("link", { name: "Open Timeweb Cloud tokens" }).getAttribute("href")).toBe(
      "https://timeweb.cloud/my/api-keys",
    );
    expect(document.body.textContent).toContain("API tokens section");
    expect(document.body.textContent).toContain("read-only token");
    expect(document.body.textContent).toContain("full access");
    expect(cyrillicIn(document.body)).toEqual([]);
    en.unmount();
  });

  it("задержанный GET /api/connections: ручной расход OpenRouter остаётся и уходит в PATCH", async () => {
    const recordedAt = "2026-11-18T06:00:00.000Z";
    const state = balanceState({
      balance: { amount: 100, dailySpend: 2, recordedAt, source: "openrouter" },
    });
    let resolveConnections!: (value: Response) => void;
    const connections = new Promise<Response>((resolve) => {
      resolveConnections = resolve;
    });
    const patches: Array<Record<string, unknown>> = [];
    const fetchImpl = vi.fn(async (input: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      if (input === "/api/state") return response(200, state);
      if (input === "/api/connections" && method === "GET") return connections;
      if (input === "/api/resources/bal-1" && method === "PATCH") {
        patches.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return response(200, state);
      }
      return response(404, { error: "not_found" });
    });
    setup(state, fetchImpl);

    const spend = screen.getByLabelText("Баланс: расход в день") as HTMLInputElement;
    fireEvent.change(spend, { target: { value: "7" } });
    resolveConnections(
      response(200, {
        available: true,
        connections: [
          connection("openrouter", {
            polledAt: state.now,
            pollResult: "ok",
            pollReason: "ok",
          }),
        ],
      }),
    );
    expect(await screen.findByRole("button", { name: "Отключить" })).toBeTruthy();
    expect(spend.value).toBe("7");

    fireEvent.click(screen.getByRole("button", { name: "Сохранить" }));
    await waitFor(() => expect(patches).toHaveLength(1));
    expect(patches[0]).toEqual({
      balance: { amount: 100, dailySpend: 7, recordedAt, source: "openrouter" },
    });
  });

  it("задержанный GET /api/connections: расход Timeweb заменяется серверным", async () => {
    const recordedAt = "2026-11-18T06:00:00.000Z";
    const state = balanceState({
      balance: { amount: 100, dailySpend: 2, recordedAt, source: "timeweb" },
    });
    let resolveConnections!: (value: Response) => void;
    const connections = new Promise<Response>((resolve) => {
      resolveConnections = resolve;
    });
    const fetchImpl = vi.fn(async (input: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      if (input === "/api/state") return response(200, state);
      if (input === "/api/connections" && method === "GET") return connections;
      return response(404, { error: "not_found" });
    });
    setup(state, fetchImpl);

    const spend = screen.getByLabelText("Баланс: расход в день") as HTMLInputElement;
    fireEvent.change(spend, { target: { value: "7" } });
    resolveConnections(
      response(200, {
        available: true,
        connections: [
          connection("timeweb", {
            polledAt: state.now,
            pollResult: "ok",
            pollReason: "ok",
          }),
        ],
      }),
    );
    expect(await screen.findByRole("button", { name: "Отключить" })).toBeTruthy();
    expect(spend.value).toBe("2");
    expect(spend.disabled).toBe(true);
  });

  it("карточка открыта у подключённого баланса без остатка: после первого опроса расход уходит со свежим остатком", async () => {
    const state = balanceState({ balance: null });
    const fresh = balanceState({
      balance: {
        amount: 250,
        dailySpend: 2,
        recordedAt: "2026-11-18T06:30:00.000Z",
        source: "openrouter",
      },
    });
    const connected = connection("openrouter", {
      polledAt: state.now,
      pollResult: "ok",
      pollReason: "ok",
    });
    const patches: Array<Record<string, unknown>> = [];
    const fetchImpl = vi.fn(async (input: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      if (input === "/api/state") return response(200, state);
      if (input === "/api/connections" && method === "GET") {
        return response(200, { available: true, connections: [connected] });
      }
      if (input === "/api/resources/bal-1" && method === "PATCH") {
        patches.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return response(200, fresh);
      }
      return response(404, { error: "not_found" });
    });
    const { controller } = setup(state, fetchImpl);
    expect(await screen.findByRole("button", { name: "Отключить" })).toBeTruthy();
    const spend = screen.getByLabelText("Баланс: расход в день") as HTMLInputElement;
    expect(spend.disabled).toBe(true);
    expect((screen.getByLabelText("Баланс: остаток") as HTMLInputElement).value).toBe("");

    act(() => {
      controller.replaceState(fresh);
    });
    await waitFor(() => expect(spend.disabled).toBe(false));
    fireEvent.change(spend, { target: { value: "5" } });
    fireEvent.click(screen.getByRole("button", { name: "Сохранить" }));
    await waitFor(() => expect(patches).toHaveLength(1));
    expect(patches[0]).toEqual({
      balance: {
        amount: 250,
        dailySpend: 5,
        recordedAt: "2026-11-18T06:30:00.000Z",
        source: "openrouter",
      },
    });
  });

  it("DataImpulse: поля логина и пароля вместо ключа; после сохранения очищены, секретов нет в состоянии", async () => {
    const state = balanceState({ currency: null, balance: null });
    const credentials = {
      login: "proxy-user__country-de",
      password: "super-secret-password",
    };
    const calls: Array<{ method: string; url: string; body: unknown }> = [];
    const fetchImpl = vi.fn(async (input: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      if (input === "/api/state") return response(200, state);
      if (input === "/api/connections" && method === "GET") {
        return response(200, { available: true, connections: [] });
      }
      if (input === "/api/connections/dataimpulse" && method === "PUT") {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        calls.push({ method, url: input, body });
        return response(
          200,
          connection("dataimpulse", {
            updatedAt: state.now,
            polledAt: state.now,
            pollResult: "ok",
            pollReason: "ok",
          }),
        );
      }
      return response(404, { error: "not_found" });
    });
    const { controller } = setup(state, fetchImpl);

    expect(await screen.findByRole("combobox", { name: "Сервис" })).toBeTruthy();
    fireEvent.change(screen.getByRole("combobox", { name: "Сервис" }), {
      target: { value: "dataimpulse" },
    });
    expect(screen.getByRole("link", { name: "Открыть кабинет DataImpulse" }).getAttribute("href")).toBe(
      "https://dataimpulse.com/",
    );
    expect(screen.queryByLabelText("Ключ сервиса")).toBeNull();
    const login = screen.getByLabelText("Логин DataImpulse") as HTMLInputElement;
    const password = screen.getByLabelText("Пароль DataImpulse") as HTMLInputElement;
    expect(password.type).toBe("password");

    fireEvent.change(login, { target: { value: "   " } });
    fireEvent.change(password, { target: { value: credentials.password } });
    fireEvent.click(screen.getByRole("button", { name: "Подключить" }));
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain(
        "Введите логин и пароль DataImpulse",
      );
    });
    expect(calls).toHaveLength(0);

    fireEvent.change(login, { target: { value: credentials.login } });
    fireEvent.click(screen.getByRole("button", { name: "Подключить" }));
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]).toEqual({
      method: "PUT",
      url: "/api/connections/dataimpulse",
      body: { resourceId: "bal-1", ...credentials },
    });
    await waitFor(() => expect(login.value).toBe(""));
    expect(password.value).toBe("");
    expect(document.body.innerHTML).not.toContain(credentials.password);
    expect(JSON.stringify(controller.getSnapshot())).not.toContain(credentials.password);
    expect(JSON.stringify(localStorage)).not.toContain(credentials.password);
  });

  it("UpCloud: только USD-баланс, поля логина и пароля, подсказка про субаккаунт и секреты очищаются (ru/en)", async () => {
    expect(connectionServiceEnabled.upcloud).toBe(false);
    await withServiceEnabled("upcloud", async () => {
      const state = balanceState({ currency: "USD", balance: null });
      const credentials = {
        login: "sub-user__team",
        password: "test-upcloud-password",
      };
      const calls: Array<{ method: string; url: string; body: unknown }> = [];
      const fetchImpl = vi.fn(async (input: string, init?: RequestInit) => {
        const method = init?.method ?? "GET";
        if (input === "/api/state") return response(200, state);
        if (input === "/api/connections" && method === "GET") {
          return response(200, { available: true, connections: [] });
        }
        if (input === "/api/connections/upcloud" && method === "PUT") {
          const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
          calls.push({ method, url: input, body });
          return response(
            200,
            connection("upcloud", {
              updatedAt: state.now,
              polledAt: state.now,
              pollResult: "ok",
              pollReason: "ok",
            }),
          );
        }
        return response(404, { error: "not_found" });
      });
      const { controller } = setup(state, fetchImpl);

      expect(await screen.findByRole("combobox", { name: "Сервис" })).toBeTruthy();
      fireEvent.change(screen.getByRole("combobox", { name: "Сервис" }), {
        target: { value: "upcloud" },
      });
      expect(
        screen.getByRole("link", { name: "Открыть консоль UpCloud" }).getAttribute("href"),
      ).toBe("https://hub.upcloud.com/");
      expect(screen.queryByLabelText("Ключ сервиса")).toBeNull();
      expect(
        screen.getAllByText(/отдельный субаккаунт с включённым API и без прав на серверы и панель/).length,
      ).toBeGreaterThan(0);
      const login = screen.getByLabelText("Логин UpCloud") as HTMLInputElement;
      const password = screen.getByLabelText("Пароль UpCloud") as HTMLInputElement;
      expect(password.type).toBe("password");

      fireEvent.change(login, { target: { value: "   " } });
      fireEvent.change(password, { target: { value: credentials.password } });
      fireEvent.click(screen.getByRole("button", { name: "Подключить" }));
      await waitFor(() => {
        expect(screen.getByRole("alert").textContent).toContain(
          "Введите логин и пароль UpCloud",
        );
      });
      expect(calls).toHaveLength(0);

      fireEvent.change(login, { target: { value: credentials.login } });
      fireEvent.click(screen.getByRole("button", { name: "Подключить" }));
      await waitFor(() => expect(calls).toHaveLength(1));
      expect(calls[0]).toEqual({
        method: "PUT",
        url: "/api/connections/upcloud",
        body: { resourceId: "bal-1", ...credentials },
      });
      await waitFor(() => expect(login.value).toBe(""));
      expect(password.value).toBe("");
      expect(document.body.innerHTML).not.toContain(credentials.password);
      expect(JSON.stringify(controller.getSnapshot())).not.toContain(credentials.password);
      expect(JSON.stringify(localStorage)).not.toContain(credentials.password);

      cleanup();
      setup(balanceState({ currency: "USD", balance: null }), fetchImpl, "en");
      expect(await screen.findByRole("combobox", { name: "Service" })).toBeTruthy();
      fireEvent.change(screen.getByRole("combobox", { name: "Service" }), {
        target: { value: "upcloud" },
      });
      expect(
        screen.getAllByText(
          /separate subaccount with API enabled and no access to servers or the panel/,
        ).length,
      ).toBeGreaterThan(0);
      expect(screen.getByLabelText("UpCloud login")).toBeTruthy();

      cleanup();
      setup(balanceState({ currency: "RUB", balance: null }), fetchImpl, "ru");
      expect(await screen.findByRole("combobox", { name: "Сервис" })).toBeTruthy();
      expect(
        Array.from(
          (screen.getByRole("combobox", { name: "Сервис" }) as HTMLSelectElement).options,
        ).map((option) => option.value),
      ).not.toContain("upcloud");
    });
  });

  it("валюта заблокирована только у вида «баланс»; у подключённого баланса до первого опроса валюта не требуется", async () => {
    const state = balanceState({ price: 100, currency: null, balance: null });
    const connected = connection("openrouter", {
      polledAt: null,
      pollResult: null,
      pollReason: null,
    });
    const patches: Array<Record<string, unknown>> = [];
    const fetchImpl = vi.fn(async (input: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      if (input === "/api/state") return response(200, state);
      if (input === "/api/connections" && method === "GET") {
        return response(200, { available: true, connections: [connected] });
      }
      if (input === "/api/resources/bal-1" && method === "PATCH") {
        patches.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return response(200, { ...state.resources[0], note: "проверка" });
      }
      return response(404, { error: "not_found" });
    });
    setup(state, fetchImpl);
    expect(await screen.findByRole("button", { name: "Отключить" })).toBeTruthy();

    const currency = screen.getByRole("group", { name: "Валюта" });
    for (const button of within(currency).getAllByRole("button")) {
      expect((button as HTMLButtonElement).disabled).toBe(true);
    }

    fireEvent.change(screen.getByRole("combobox", { name: "Вид" }), {
      target: { value: "server" },
    });
    for (const button of within(currency).getAllByRole("button")) {
      expect((button as HTMLButtonElement).disabled).toBe(false);
    }

    fireEvent.change(screen.getByRole("combobox", { name: "Вид" }), {
      target: { value: "balance" },
    });
    for (const button of within(currency).getAllByRole("button")) {
      expect((button as HTMLButtonElement).disabled).toBe(true);
    }

    fireEvent.change(screen.getByLabelText("Заметка"), { target: { value: "проверка" } });
    fireEvent.click(screen.getByRole("button", { name: "Сохранить" }));
    await waitFor(() => expect(patches).toHaveLength(1));
    expect(patches[0]).toEqual({ note: "проверка" });
    expect(screen.queryByText("Выберите валюту")).toBeNull();
  });
})

describe("подключение сервиса к подписке", () => {
  it("карточка подписки показывает блок подключения; выключенный mobileproxy не предлагается", async () => {
    const state = subscriptionState();
    const fetchImpl = vi.fn(async (input: string) => {
      if (input === "/api/state") return response(200, state);
      if (input === "/api/connections") {
        return response(200, { available: true, connections: [] });
      }
      return response(404, { error: "not_found" });
    });
    setup(state, fetchImpl);
    expect(await screen.findByText("Подключение сервиса")).toBeTruthy();
    const select = (await screen.findByRole("combobox", {
      name: "Сервис",
    })) as HTMLSelectElement;
    expect(Array.from(select.options).map((option) => option.value)).not.toContain("mobileproxy");
  });

  it("подписка предлагает mobileproxy, когда он включён, и подключает ключ к подписке", async () => {
    await withServiceEnabled("mobileproxy" as ConnectionService, async () => {
      const state = subscriptionState();
      const key = "test-secret-key-123";
      const calls: Array<{ method: string; url: string; body: unknown }> = [];
      const fetchImpl = vi.fn(async (input: string, init?: RequestInit) => {
        const method = init?.method ?? "GET";
        if (input === "/api/state") return response(200, state);
        if (input === "/api/connections" && method === "GET") {
          return response(200, { available: true, connections: [] });
        }
        if (input === "/api/connections/mobileproxy" && method === "PUT") {
          const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
          calls.push({ method, url: input, body });
          return response(
            200,
            connection("mobileproxy" as ConnectionService, {
              resourceId: "sub-1",
              updatedAt: state.now,
            }),
          );
        }
        return response(404, { error: "not_found" });
      });
      setup(state, fetchImpl);

      expect(await screen.findByText("Подключение сервиса")).toBeTruthy();
      const select = (await screen.findByRole("combobox", {
        name: "Сервис",
      })) as HTMLSelectElement;
      expect(Array.from(select.options).map((option) => option.value)).toEqual(["mobileproxy"]);
      fireEvent.change(screen.getByLabelText("Ключ сервиса"), { target: { value: key } });
      fireEvent.click(screen.getByRole("button", { name: "Подключить" }));
      await waitFor(() => expect(calls).toHaveLength(1));
      expect(calls[0]).toEqual({
        method: "PUT",
        url: "/api/connections/mobileproxy",
        body: { resourceId: "sub-1", key },
      });
      await waitFor(() => expect(screen.getByRole("button", { name: "Отключить" })).toBeTruthy());
      expect(document.body.innerHTML).not.toContain(key);
    });
  });

});

describe("подключение AnyModel: пересчёт из токенов и курс", () => {
  it("пометка о пересчёте с курсом, смена курса без ключа; ru и en", async () => {
    const state = balanceState({
      balance: {
        amount: 0.1,
        dailySpend: null,
        recordedAt: "2026-11-18T06:00:00.000Z",
        source: "anymodel",
      },
    });
    const calls: Array<{ method: string; url: string; body: Record<string, unknown> }> = [];
    let current = connection("anymodel" as ConnectionService, {
      rate: 0.05,
      polledAt: state.now,
      pollResult: "ok",
      pollReason: "ok",
    });
    const fetchImpl = vi.fn(async (input: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      if (input === "/api/state") return response(200, state);
      if (input === "/api/connections" && method === "GET") {
        return response(200, { available: true, connections: [current] });
      }
      if (input === "/api/connections/anymodel" && method === "PUT") {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        calls.push({ method, url: input, body });
        current = connection("anymodel" as ConnectionService, {
          rate: Number(body.rate),
          polledAt: state.now,
          pollResult: "ok",
          pollReason: "ok",
        });
        return response(200, current);
      }
      return response(404, { error: "not_found" });
    });
    const ru = setup(state, fetchImpl, "ru");
    const noteRu = await screen.findByText(
      "Сумма — пересчёт из токенов AnyModel по курсу $0,05 за 1 млн токенов.",
    );
    expect(noteRu).toBeTruthy();
    const rateInput = screen.getByLabelText("Курс, долларов за 1 млн токенов") as HTMLInputElement;
    expect(rateInput.value).toBe("0.05");

    fireEvent.change(rateInput, { target: { value: "0" } });
    fireEvent.click(screen.getByRole("button", { name: "Сохранить курс" }));
    expect(await screen.findByText("Курс должен быть положительным числом.")).toBeTruthy();
    expect(calls).toHaveLength(0);

    fireEvent.change(rateInput, { target: { value: "0,1" } });
    fireEvent.click(screen.getByRole("button", { name: "Сохранить курс" }));
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]).toEqual({
      method: "PUT",
      url: "/api/connections/anymodel",
      body: { resourceId: "bal-1", rate: 0.1 },
    });
    expect(calls[0]!.body).not.toHaveProperty("key");
    expect(
      await screen.findByText(
        "Сумма — пересчёт из токенов AnyModel по курсу $0,10 за 1 млн токенов.",
      ),
    ).toBeTruthy();
    expect((screen.getByLabelText("Ключ сервиса") as HTMLInputElement).value).toBe("");
    ru.unmount();

    const en = setup(state, fetchImpl, "en");
    expect(
      await screen.findByText(
        "The amount is converted from AnyModel tokens at $0.10 per 1M tokens.",
      ),
    ).toBeTruthy();
    expect(cyrillicIn(document.body)).toEqual([]);
    en.unmount();
  });

  it("подключение anymodel шлёт ключ и курс по умолчанию, поле key очищается и не сохраняется", async () => {
    const state = balanceState();
    const key = "test-anymodel-key-123";
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fetchImpl = vi.fn(async (input: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      if (input === "/api/state") return response(200, state);
      if (input === "/api/connections" && method === "GET") {
        return response(200, { available: true, connections: [] });
      }
      if (input === "/api/connections/anymodel" && method === "PUT") {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        calls.push({ url: input, body });
        return response(
          200,
          connection("anymodel" as ConnectionService, {
            rate: Number(body.rate),
            updatedAt: state.now,
          }),
        );
      }
      return response(404, { error: "not_found" });
    });
    const { controller } = setup(state, fetchImpl);
    expect(await screen.findByRole("button", { name: "Подключить" })).toBeTruthy();
    const select = screen.getByRole("combobox", { name: "Сервис" }) as HTMLSelectElement;
    expect(Array.from(select.options).map((option) => option.value)).toContain("anymodel");
    fireEvent.change(select, { target: { value: "anymodel" } });
    expect(
      screen.getByText(
        "Сумма — пересчёт из токенов AnyModel по курсу $0,05 за 1 млн токенов.",
      ),
    ).toBeTruthy();
    const rateInput = screen.getByLabelText("Курс, долларов за 1 млн токенов") as HTMLInputElement;
    expect(rateInput.value).toBe("0.05");
    const keyInput = screen.getByLabelText("Ключ сервиса") as HTMLInputElement;
    expect(keyInput.type).toBe("password");
    expect((screen.getByLabelText("Баланс: остаток") as HTMLInputElement).disabled).toBe(false);

    fireEvent.change(keyInput, { target: { value: key } });
    fireEvent.click(screen.getByRole("button", { name: "Подключить" }));
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]).toEqual({
      url: "/api/connections/anymodel",
      body: { resourceId: "bal-1", key, rate: 0.05 },
    });
    await waitFor(() => expect(keyInput.value).toBe(""));
    expect(document.body.innerHTML).not.toContain(key);
    expect(JSON.stringify(controller.getSnapshot())).not.toContain(key);
    expect(JSON.stringify(localStorage)).not.toContain(key);
    expect(await screen.findByRole("button", { name: "Отключить" })).toBeTruthy();
  });

  it("для рублёвого баланса anymodel не предлагается", async () => {
    const state = balanceState({ currency: "RUB" });
    const fetchImpl = vi.fn(async (input: string) => {
      if (input === "/api/state") return response(200, state);
      if (input === "/api/connections") {
        return response(200, { available: true, connections: [] });
      }
      return response(404, { error: "not_found" });
    });
    setup(state, fetchImpl);
    const select = (await screen.findByRole("combobox", {
      name: "Сервис",
    })) as HTMLSelectElement;
    expect(Array.from(select.options).map((option) => option.value)).not.toContain("anymodel");
  });
});
