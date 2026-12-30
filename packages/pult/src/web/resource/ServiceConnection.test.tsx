// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ConnectionPollReason, ConnectionService } from "../../contract/index";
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
    expect((screen.getByLabelText("Баланс: расход в день") as HTMLInputElement).disabled).toBe(true);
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
});
