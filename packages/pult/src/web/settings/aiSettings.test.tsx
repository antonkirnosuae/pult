// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { App } from "../App";
import { mockState } from "../dates/mockData";
import type { McpKey } from "../connect";

function jsonResponse(status: number, body: unknown): Response {
  return {
    status,
    ok: status >= 200 && status < 300,
    json: async () => body,
  } as unknown as Response;
}

function publicKey(overrides: Partial<McpKey> = {}): McpKey {
  return {
    id: "k1",
    name: "Claude Code",
    access: "write",
    createdAt: "2026-11-18T07:00:00.000Z",
    lastUsedAt: null,
    revokedAt: null,
    ...overrides,
  };
}

async function openSettings(): Promise<HTMLElement> {
  fireEvent.click(await screen.findByRole("button", { name: "Настройки" }));
  return screen.findByRole("dialog", { name: "Настройки" });
}

beforeEach(() => {
  vi.stubGlobal("navigator", { languages: ["ru-RU", "ru"], language: "ru-RU" });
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
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  window.history.replaceState(null, "", "/");
});

describe("настройки: раздел «ИИ»", () => {
  it("критерий 3: ключ «только чтение» создаётся с access=read, после «Готово» виден в списке, полного ключа нет на экране и в хранилищах", async () => {
    const base = mockState("day");
    const token = "pult_mcp_settings_secret";
    let keys: McpKey[] = [];
    const posts: Array<Record<string, unknown>> = [];
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url === "/api/state") return jsonResponse(200, base);
      if (url === "/auth/me") return jsonResponse(200, { name: "Илья" });
      if (url === "/api/mcp-keys" && method === "GET") return jsonResponse(200, keys);
      if (url === "/api/mcp-keys" && method === "POST") {
        const body = JSON.parse(String(init?.body)) as { name: string; access: "read" | "write" };
        posts.push(body);
        const created = {
          ...publicKey({ id: "k-read", name: body.name, access: body.access }),
          token,
        };
        keys = [...keys, publicKey(created)];
        return jsonResponse(201, created);
      }
      return jsonResponse(404, { error: "not_found" });
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<App />);
    const settings = await openSettings();
    expect([...settings.querySelectorAll(".sbody h3")][0]?.textContent).toBe("ИИ");

    fireEvent.click(within(settings).getByRole("button", { name: "Подключить ИИ" }));
    const ai = await screen.findByRole("dialog", { name: "Подключить ИИ" });
    const toggle = within(ai).getByRole("switch", { name: "Может добавлять и менять" });
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    expect(within(ai).getByText("Удалять ИИ не может в любом случае.")).toBeTruthy();
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-checked")).toBe("false");

    fireEvent.click(within(ai).getByRole("button", { name: "Показать команду" }));
    await waitFor(() => expect(ai.textContent).toContain(token));
    expect(posts).toEqual([{ name: "Claude Code", access: "read" }]);
    expect(ai.textContent).toContain("Claude Code, только читает");
    expect(ai.textContent).toContain(`${window.location.origin}/mcp`);
    expect(ai.textContent).toContain("Выполните в терминале");
    expect(ai.textContent).toContain("Откройте новую сессию и напишите своему ИИ");
    expect(ai.textContent).toContain("В команде ваш ключ. Пульт покажет его только сейчас.");

    fireEvent.click(within(ai).getByRole("button", { name: "Готово" }));
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Подключить ИИ" })).toBeNull(),
    );
    expect(within(settings).getByText("Только читает. Ещё не подключался")).toBeTruthy();
    expect(document.body.textContent).not.toContain(token);
    expect(JSON.stringify(localStorage)).not.toContain(token);
    expect(JSON.stringify(sessionStorage)).not.toContain(token);
    expect(window.location.href).not.toContain(token);
    expect(JSON.stringify(window.history.state ?? {})).not.toContain(token);

    // Закрыли и открыли настройки заново — список приходит с сервера.
    fireEvent.click(within(settings).getByRole("button", { name: "Закрыть" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Настройки" })).toBeNull());
    const reopened = await openSettings();
    expect(await within(reopened).findByText("Только читает. Ещё не подключался")).toBeTruthy();
    expect(document.body.textContent).not.toContain(token);
  });

  it("действующий ключ: имя, права и «Был сегодня в 14:20»", async () => {
    const base = mockState("day");
    const key = publicKey({
      id: "k-today",
      name: "Claude Code на ноутбуке",
      access: "write",
      lastUsedAt: "2026-11-18T11:20:00.000Z",
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        const url = String(input);
        if (url === "/api/state") return jsonResponse(200, base);
        if (url === "/auth/me") return jsonResponse(200, { name: "Илья" });
        if (url === "/api/mcp-keys") return jsonResponse(200, [key]);
        return jsonResponse(404, { error: "not_found" });
      }),
    );
    render(<App />);
    const settings = await openSettings();
    expect(
      await within(settings).findByText("Читает и меняет. Был сегодня в 14:20"),
    ).toBeTruthy();
    expect(within(settings).getByText("Claude Code на ноутбуке")).toBeTruthy();
  });

  it("«Отозвать» спрашивает подтверждение как удаление ресурса и удаляет только после согласия", async () => {
    const base = mockState("day");
    const key = publicKey();
    let keys: McpKey[] = [key];
    const deletes: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (url === "/api/state") return jsonResponse(200, base);
        if (url === "/auth/me") return jsonResponse(200, { name: "Илья" });
        if (url === "/api/mcp-keys" && method === "GET") return jsonResponse(200, keys);
        if (url === "/api/mcp-keys/k1" && method === "DELETE") {
          deletes.push(url);
          keys = [];
          return { status: 204, ok: true, json: async () => null } as unknown as Response;
        }
        return jsonResponse(404, { error: "not_found" });
      }),
    );
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    render(<App />);
    const settings = await openSettings();
    const revoke = await within(settings).findByRole("button", {
      name: "Отозвать ключ Claude Code",
    });
    fireEvent.click(revoke);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(confirm.mock.calls[0]![0]).toContain("Отозвать ключ «Claude Code»?");
    expect(deletes).toHaveLength(0);
    expect(within(settings).getByText("Claude Code")).toBeTruthy();

    confirm.mockReturnValue(true);
    fireEvent.click(revoke);
    await waitFor(() => expect(deletes).toEqual(["/api/mcp-keys/k1"]));
    await waitFor(() => expect(within(settings).queryByText("Claude Code")).toBeNull());
  });

  it("во время отзыва одного ключа кнопки отзыва остальных заблокированы, а после — снова работают", async () => {
    const base = mockState("day");
    const first = publicKey({ id: "k1", name: "Claude Code" });
    const second = publicKey({ id: "k2", name: "Codex" });
    let keys: McpKey[] = [first, second];
    const deletes: string[] = [];
    let releaseDelete!: () => void;
    const deleteGate = new Promise<void>((resolve) => {
      releaseDelete = resolve;
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (url === "/api/state") return jsonResponse(200, base);
        if (url === "/auth/me") return jsonResponse(200, { name: "Илья" });
        if (url === "/api/mcp-keys" && method === "GET") return jsonResponse(200, keys);
        if (url.startsWith("/api/mcp-keys/") && method === "DELETE") {
          deletes.push(url);
          if (url === "/api/mcp-keys/k1") await deleteGate;
          const id = url.slice("/api/mcp-keys/".length);
          keys = keys.filter((key) => key.id !== id);
          return { status: 204, ok: true, json: async () => null } as unknown as Response;
        }
        return jsonResponse(404, { error: "not_found" });
      }),
    );
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    render(<App />);
    const settings = await openSettings();
    const revokeFirst = await within(settings).findByRole("button", {
      name: "Отозвать ключ Claude Code",
    });
    const revokeSecond = within(settings).getByRole("button", {
      name: "Отозвать ключ Codex",
    });

    fireEvent.click(revokeFirst);
    await waitFor(() => expect(deletes).toEqual(["/api/mcp-keys/k1"]));
    expect(revokeFirst.hasAttribute("disabled")).toBe(true);
    expect(revokeSecond.hasAttribute("disabled")).toBe(true);

    // Клик по заблокированной кнопке второго ключа не открывает confirm.
    fireEvent.click(revokeSecond);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(deletes).toHaveLength(1);

    releaseDelete();
    await waitFor(() => expect(within(settings).queryByText("Claude Code")).toBeNull());
    expect(revokeSecond.hasAttribute("disabled")).toBe(false);
    fireEvent.click(revokeSecond);
    await waitFor(() =>
      expect(deletes).toEqual(["/api/mcp-keys/k1", "/api/mcp-keys/k2"]),
    );
    await waitFor(() => expect(within(settings).queryByText("Codex")).toBeNull());
  });

  it("критерий 4: 409 limit_reached в настройках показывает message сервера, экран не падает", async () => {
    const base = mockState("day");
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (url === "/api/state") return jsonResponse(200, base);
        if (url === "/auth/me") return jsonResponse(200, { name: "Илья" });
        if (url === "/api/mcp-keys" && method === "GET") return jsonResponse(200, []);
        if (url === "/api/mcp-keys" && method === "POST") {
          return jsonResponse(409, {
            error: "limit_reached",
            max: 5,
            message: "Не больше 5 действующих ключей MCP. Отзовите лишний ключ.",
          });
        }
        return jsonResponse(404, { error: "not_found" });
      }),
    );
    render(<App />);
    const settings = await openSettings();
    fireEvent.click(within(settings).getByRole("button", { name: "Подключить ИИ" }));
    const ai = await screen.findByRole("dialog", { name: "Подключить ИИ" });
    fireEvent.click(within(ai).getByRole("button", { name: "Показать команду" }));
    expect((await within(ai).findByRole("alert")).textContent).toContain(
      "Не больше 5 действующих ключей MCP. Отзовите лишний ключ.",
    );
    expect(await within(ai).findByRole("button", { name: "Попробовать снова" })).toBeTruthy();
    expect(screen.getByRole("dialog", { name: "Подключить ИИ" })).toBeTruthy();
  });

  it("закрытая панель «Подключить ИИ» ключ больше не показывает", async () => {
    const base = mockState("day");
    const token = "pult_mcp_once_only";
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (url === "/api/state") return jsonResponse(200, base);
        if (url === "/auth/me") return jsonResponse(200, { name: "Илья" });
        if (url === "/api/mcp-keys" && method === "GET") return jsonResponse(200, []);
        if (url === "/api/mcp-keys" && method === "POST") {
          return jsonResponse(201, { ...publicKey(), token });
        }
        return jsonResponse(404, { error: "not_found" });
      }),
    );
    render(<App />);
    const settings = await openSettings();
    fireEvent.click(within(settings).getByRole("button", { name: "Подключить ИИ" }));
    const ai = await screen.findByRole("dialog", { name: "Подключить ИИ" });
    fireEvent.click(within(ai).getByRole("button", { name: "Показать команду" }));
    await waitFor(() => expect(ai.textContent).toContain(token));
    fireEvent.click(within(ai).getByRole("button", { name: "Назад" }));
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Подключить ИИ" })).toBeNull(),
    );
    expect(document.body.textContent).not.toContain(token);
    fireEvent.click(within(settings).getByRole("button", { name: "Подключить ИИ" }));
    const reopened = await screen.findByRole("dialog", { name: "Подключить ИИ" });
    expect(reopened.textContent).not.toContain(token);
    expect(within(reopened).getByRole("button", { name: "Показать команду" })).toBeTruthy();
  });
});
