// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { resourceSchema } from "../../contract/index";
import { App } from "../App";
import { PultContext, type PultContextValue } from "../pultContext";
import { PultStateController } from "../state";
import { FirstRunAi } from "./FirstRunAi";
import { firstRunKeyStore } from "./firstRunKey";
import { mockState } from "./mockData";

function jsonResponse(status: number, body: unknown): Response {
  return {
    status,
    ok: status >= 200 && status < 300,
    json: async () => body,
  } as unknown as Response;
}

function createdKey(token: string, name = "Claude Code", access: "read" | "write" = "write") {
  return {
    id: `mcpk-${token}`,
    name,
    access,
    createdAt: "2026-11-18T07:00:00.000Z",
    lastUsedAt: null,
    revokedAt: null,
    token,
  };
}

function commandText(): string {
  return document.querySelector(".cp p.mono")?.textContent ?? "";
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
  sessionStorage.clear();
  window.history.replaceState(null, "", "/");
});

describe("первый вход: пустой Пульт и подключение ИИ", () => {
  it("критерий 1: ключ создаётся один раз, программы меняют только команду, закрытие и открытие шага не шлют новый POST", async () => {
    const empty = mockState("empty");
    const token = "pult_mcp_one_and_only";
    const posts: Array<Record<string, unknown>> = [];
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/state") return jsonResponse(200, empty);
      if (url === "/api/mcp-keys" && init?.method === "POST") {
        posts.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        return jsonResponse(201, createdKey(token));
      }
      if (url === "/auth/me") return jsonResponse(200, { name: "Илья" });
      return jsonResponse(404, { error: "not_found" });
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<App />);

    expect(await screen.findByRole("heading", { name: "Пока пусто" })).toBeTruthy();
    expect(screen.getByText("ИИ сам найдёт ваши проекты и серверы и заведёт их здесь")).toBeTruthy();
    expect(posts).toHaveLength(0);

    fireEvent.click(screen.getByRole("button", { name: "Подключить ИИ" }));
    await waitFor(() => expect(commandText()).toContain(token));
    expect(posts).toEqual([{ name: "Claude Code", access: "write" }]);
    expect(commandText()).toContain(`${window.location.origin}/mcp`);

    fireEvent.click(screen.getByRole("button", { name: "Codex" }));
    await waitFor(() => expect(commandText()).toContain("[mcp_servers.pult]"));
    expect(commandText()).toContain(token);
    expect(commandText()).toContain(`${window.location.origin}/mcp`);
    expect(screen.getByText("Добавьте в файл ~/.codex/config.toml")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Cursor" }));
    await waitFor(() => expect(commandText()).toContain('"mcpServers"'));
    expect(commandText()).toContain(token);
    expect(commandText()).toContain(`${window.location.origin}/mcp`);
    expect(screen.getByText("Добавьте в файл ~/.cursor/mcp.json")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Claude Code" }));
    await waitFor(() => expect(commandText()).toContain("claude mcp add"));
    expect(commandText()).toContain(token);
    expect(posts).toHaveLength(1);

    // Закрываем шаг переходом в «Ресурсы» и открываем снова.
    fireEvent.click(screen.getByRole("button", { name: /Ресурсы/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Назад" }));
    expect(await screen.findByRole("heading", { name: "Пока пусто" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Подключить ИИ" }));
    await waitFor(() => expect(commandText()).toContain(token));
    expect(posts).toHaveLength(1);
  });

  it("критерий 2: пока шаг открыт, состояние опрашивается раз в 5 секунд; появился ресурс — обычный экран и опрос остановлен", async () => {
    vi.useFakeTimers();
    try {
      const empty = mockState("empty");
      const withResource = {
        ...empty,
        resources: [
          resourceSchema.parse({
            id: "srv-1",
            kind: "server",
            name: "Новый сервер",
            price: 500,
            currency: "RUB",
            period: "month",
            paidUntil: "2026-11-25",
            payment: "manual",
            ownership: "own",
            projectIds: [],
          }),
        ],
      };
      let current = empty;
      let stateCalls = 0;
      const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url === "/api/state") {
          stateCalls += 1;
          return jsonResponse(200, current);
        }
        if (url === "/api/mcp-keys" && init?.method === "POST") {
          return jsonResponse(201, createdKey("pult_mcp_poll"));
        }
        if (url === "/auth/me") return jsonResponse(200, { name: "Илья" });
        return jsonResponse(404, { error: "not_found" });
      });
      vi.stubGlobal("fetch", fetchMock);
      render(<App />);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(screen.getByRole("heading", { name: "Пока пусто" })).toBeTruthy();

      fireEvent.click(screen.getByRole("button", { name: "Подключить ИИ" }));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(commandText()).toContain("pult_mcp_poll");
      const beforePoll = stateCalls;

      current = withResource;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5000);
      });
      expect(screen.queryByRole("heading", { name: "Пока пусто" })).toBeNull();
      expect(document.querySelector(".dates-body")).toBeTruthy();
      expect(stateCalls).toBeGreaterThan(beforePoll);
      const afterNormal = stateCalls;

      // Ещё 10 секунд: частый 5-секундный опрос снят, а общий 30-секундный
      // ещё не наступил — новых запросов состояния нет.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10000);
      });
      expect(stateCalls).toBe(afterNormal);
    } finally {
      vi.useRealTimers();
    }
  });

  it("уход и возврат на шаг во время создания ключа не залипает на «Создаём ключ…»", async () => {
    const empty = mockState("empty");
    const token = "pult_mcp_after_remount";
    const posts: Array<Record<string, unknown>> = [];
    let releasePost!: () => void;
    const postGate = new Promise<void>((resolve) => {
      releasePost = resolve;
    });
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/state") return jsonResponse(200, empty);
      if (url === "/api/mcp-keys" && init?.method === "POST") {
        posts.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        await postGate;
        return jsonResponse(201, createdKey(token));
      }
      if (url === "/auth/me") return jsonResponse(200, { name: "Илья" });
      return jsonResponse(404, { error: "not_found" });
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<App />);
    expect(await screen.findByRole("heading", { name: "Пока пусто" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Подключить ИИ" }));
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(await screen.findByText("Создаём ключ…")).toBeTruthy();

    // Уходим на «Ресурсы» и возвращаемся, пока POST ещё не завершился.
    fireEvent.click(screen.getByRole("button", { name: /Ресурсы/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Назад" }));
    expect(await screen.findByRole("heading", { name: "Пока пусто" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Подключить ИИ" }));
    expect(await screen.findByText("Создаём ключ…")).toBeTruthy();

    // Старый запрос завершается уже на новом экземпляре шага.
    releasePost();
    await waitFor(() => expect(commandText()).toContain(token));
    expect(screen.queryByText("Создаём ключ…")).toBeNull();
    expect(posts).toHaveLength(1);
  });

  it("смена сессии во время создания ключа: успешный ответ прошлой сессии не попадает в память новой", async () => {
    const empty = mockState("empty");
    const oldToken = "pult_mcp_old_session";
    const newToken = "pult_mcp_new_session";
    let releaseOld!: () => void;
    let releaseNew!: () => void;
    const oldGate = new Promise<void>((resolve) => {
      releaseOld = resolve;
    });
    const newGate = new Promise<void>((resolve) => {
      releaseNew = resolve;
    });
    let posts = 0;
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/mcp-keys" && init?.method === "POST") {
        posts += 1;
        if (posts === 1) {
          await oldGate;
          return jsonResponse(201, createdKey(oldToken));
        }
        await newGate;
        return jsonResponse(201, createdKey(newToken));
      }
      return jsonResponse(404, { error: "not_found" });
    });
    const controller = new PultStateController({
      fetchImpl: fetchMock,
      document: null,
      now: () => Date.parse(empty.now),
    });
    controller.replaceState(empty);
    const contextValue: PultContextValue = {
      state: empty,
      controller,
      phone: false,
      motion: true,
      setMotion: () => {},
      openPanel: () => {},
      closePanel: () => {},
    };
    const view = render(
      <PultContext.Provider value={contextValue}>
        <FirstRunAi />
      </PultContext.Provider>,
    );
    await waitFor(() => expect(posts).toBe(1));
    expect(await screen.findByText("Создаём ключ…")).toBeTruthy();

    // Прошлая сессия завершилась (выход) и вошёл другой пользователь.
    act(() => {
      controller.logout();
      controller.replaceState(empty);
    });
    view.unmount();
    expect(firstRunKeyStore(controller).status).toBe("idle");
    render(
      <PultContext.Provider value={contextValue}>
        <FirstRunAi />
      </PultContext.Provider>,
    );
    await waitFor(() => expect(posts).toBe(2));
    expect(await screen.findByText("Создаём ключ…")).toBeTruthy();

    // Старый POST завершается успехом уже в сессии нового пользователя.
    await act(async () => {
      releaseOld();
      await oldGate;
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(screen.getByText("Создаём ключ…")).toBeTruthy();
    expect(commandText()).not.toContain(oldToken);
    expect(firstRunKeyStore(controller).status).toBe("creating");
    expect(firstRunKeyStore(controller).token).toBeNull();
    expect(sessionStorage.getItem("pult.firstRunKeyCreated")).toBeNull();

    // Новый POST создаёт ключ новой сессии.
    await act(async () => {
      releaseNew();
      await newGate;
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await waitFor(() => expect(commandText()).toContain(newToken));
  });

  it("смена сессии во время создания ключа: ошибка прошлой сессии не попадает в память новой", async () => {
    const empty = mockState("empty");
    const newToken = "pult_mcp_new_after_old_error";
    let releaseOld!: () => void;
    let releaseNew!: () => void;
    const oldGate = new Promise<void>((resolve) => {
      releaseOld = resolve;
    });
    const newGate = new Promise<void>((resolve) => {
      releaseNew = resolve;
    });
    let posts = 0;
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/mcp-keys" && init?.method === "POST") {
        posts += 1;
        if (posts === 1) {
          await oldGate;
          return jsonResponse(409, {
            error: "limit_reached",
            max: 5,
            message: "Не больше 5 действующих ключей MCP. Отзовите лишний ключ.",
          });
        }
        await newGate;
        return jsonResponse(201, createdKey(newToken));
      }
      return jsonResponse(404, { error: "not_found" });
    });
    const controller = new PultStateController({
      fetchImpl: fetchMock,
      document: null,
      now: () => Date.parse(empty.now),
    });
    controller.replaceState(empty);
    const contextValue: PultContextValue = {
      state: empty,
      controller,
      phone: false,
      motion: true,
      setMotion: () => {},
      openPanel: () => {},
      closePanel: () => {},
    };
    const view = render(
      <PultContext.Provider value={contextValue}>
        <FirstRunAi />
      </PultContext.Provider>,
    );
    await waitFor(() => expect(posts).toBe(1));
    expect(await screen.findByText("Создаём ключ…")).toBeTruthy();

    act(() => {
      controller.logout();
      controller.replaceState(empty);
    });
    view.unmount();
    render(
      <PultContext.Provider value={contextValue}>
        <FirstRunAi />
      </PultContext.Provider>,
    );
    await waitFor(() => expect(posts).toBe(2));
    expect(await screen.findByText("Создаём ключ…")).toBeTruthy();

    // Старый POST завершается ошибкой уже в сессии нового пользователя.
    await act(async () => {
      releaseOld();
      await oldGate;
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByText("Создаём ключ…")).toBeTruthy();
    expect(firstRunKeyStore(controller).status).toBe("creating");
    expect(firstRunKeyStore(controller).error).toBeNull();

    await act(async () => {
      releaseNew();
      await newGate;
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await waitFor(() => expect(commandText()).toContain(newToken));
  });

  it("критерий 4: 409 limit_reached показывает message сервера и даёт повторить", async () => {
    const empty = mockState("empty");
    const posts: Array<Record<string, unknown>> = [];
    let limited = true;
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/state") return jsonResponse(200, empty);
      if (url === "/api/mcp-keys" && init?.method === "POST") {
        posts.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        if (limited) {
          return jsonResponse(409, {
            error: "limit_reached",
            max: 5,
            message: "Не больше 5 действующих ключей MCP. Отзовите лишний ключ.",
          });
        }
        return jsonResponse(201, createdKey("pult_mcp_after_limit"));
      }
      if (url === "/auth/me") return jsonResponse(200, { name: "Илья" });
      return jsonResponse(404, { error: "not_found" });
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<App />);
    expect(await screen.findByRole("heading", { name: "Пока пусто" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Подключить ИИ" }));
    expect((await screen.findByRole("alert")).textContent).toContain(
      "Не больше 5 действующих ключей MCP. Отзовите лишний ключ.",
    );
    expect(screen.getByRole("button", { name: "Попробовать снова" })).toBeTruthy();

    limited = false;
    fireEvent.click(screen.getByRole("button", { name: "Попробовать снова" }));
    await waitFor(() => expect(commandText()).toContain("pult_mcp_after_limit"));
    expect(posts).toHaveLength(2);
  });

  it("после перезагрузки старый ключ не восстановить — «Показать команду» создаёт новый", async () => {
    const empty = mockState("empty");
    const token = "pult_mcp_after_reload";
    let posts = 0;
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/state") return jsonResponse(200, empty);
      if (url === "/api/mcp-keys" && init?.method === "POST") {
        posts += 1;
        return jsonResponse(201, createdKey(token));
      }
      if (url === "/auth/me") return jsonResponse(200, { name: "Илья" });
      return jsonResponse(404, { error: "not_found" });
    });
    vi.stubGlobal("fetch", fetchMock);
    sessionStorage.setItem("pult.firstRunKeyCreated", "1");
    const original = performance.getEntriesByType;
    Object.defineProperty(performance, "getEntriesByType", {
      configurable: true,
      value: (type: string) =>
        type === "navigation"
          ? [{ type: "reload" }]
          : typeof original === "function"
            ? original.call(performance, type)
            : [],
    });
    try {
      render(<App />);
      expect(await screen.findByRole("heading", { name: "Пока пусто" })).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "Подключить ИИ" }));
      const button = await screen.findByRole("button", { name: "Показать команду" });
      expect(posts).toBe(0);
      expect(commandText()).toBe("");
      fireEvent.click(button);
      await waitFor(() => expect(commandText()).toContain(token));
      expect(posts).toBe(1);
    } finally {
      Object.defineProperty(performance, "getEntriesByType", {
        configurable: true,
        value: original,
      });
    }
  });

  it("проект без ресурсов — уже не первый запуск, показываем обычный экран", async () => {
    const empty = mockState("empty");
    const withProject = {
      ...empty,
      projects: [{ id: "p1", name: "Мой проект", order: 0 }],
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) =>
        String(input) === "/api/state"
          ? jsonResponse(200, withProject)
          : jsonResponse(404, { error: "not_found" }),
      ),
    );
    render(<App />);
    await waitFor(() => expect(document.querySelector(".dates-body")).toBeTruthy());
    expect(screen.queryByRole("heading", { name: "Пока пусто" })).toBeNull();
  });
});
