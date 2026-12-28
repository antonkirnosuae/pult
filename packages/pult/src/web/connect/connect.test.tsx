// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import {
  READY_PHRASE,
  buildMcpCommand,
  commandHeading,
  mcpEndpoint,
  programLabel,
} from "./commands";
import { CopyBlock } from "./CopyBlock";
import { McpKeyError, createMcpKey, listMcpKeys, publicMcpKey } from "./mcpKeys";

function jsonResponse(status: number, body: unknown): Response {
  return {
    status,
    ok: status >= 200 && status < 300,
    json: async () => body,
  } as unknown as Response;
}

beforeEach(() => {
  window.history.replaceState(null, "", "/");
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("сборка команды подключения ИИ", () => {
  it("адрес берётся из origin текущего сайта, а не из константы", () => {
    expect(mcpEndpoint("https://pult.example")).toBe("https://pult.example/mcp");
    expect(mcpEndpoint("https://pult.example/")).toBe("https://pult.example/mcp");
    expect(buildMcpCommand("claude", "pult_mcp_secret", "https://pult.example")).toBe(
      'claude mcp add --scope user --transport http pult https://pult.example/mcp --header "Authorization: Bearer pult_mcp_secret"',
    );
  });

  it("Codex — ~/.codex/config.toml с http_headers, Cursor — ~/.cursor/mcp.json с headers", () => {
    const codex = buildMcpCommand("codex", "pult_mcp_secret", "https://pult.example");
    expect(commandHeading("codex")).toBe("Добавьте в файл ~/.codex/config.toml");
    expect(codex).toContain("[mcp_servers.pult]");
    expect(codex).toContain('url = "https://pult.example/mcp"');
    expect(codex).toContain('http_headers = { "Authorization" = "Bearer pult_mcp_secret" }');

    const cursor = buildMcpCommand("cursor", "pult_mcp_secret", "https://pult.example");
    expect(commandHeading("cursor")).toBe("Добавьте в файл ~/.cursor/mcp.json");
    expect(JSON.parse(cursor)).toEqual({
      mcpServers: {
        pult: {
          url: "https://pult.example/mcp",
          headers: { Authorization: "Bearer pult_mcp_secret" },
        },
      },
    });
  });

  it("подписи и фраза дословно из макета", () => {
    expect(commandHeading("claude")).toBe("Выполните в терминале");
    expect(programLabel("claude")).toBe("Claude Code");
    expect(programLabel("codex")).toBe("Codex");
    expect(programLabel("cursor")).toBe("Cursor");
    expect(READY_PHRASE).toBe(
      "Подключись к Пульту и заведи в нём мои проекты, серверы, домены и подписки. Поищи в моих папках и на серверах. Чего не нашёл, спроси. Цены и даты не придумывай.",
    );
  });
});

describe("блок с кнопкой «Скопировать»", () => {
  it("после нажатия показывает «Скопировано» 2 секунды и возвращает «Скопировать»", async () => {
    vi.useFakeTimers();
    const writeText = vi.fn(async () => {});
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    render(<CopyBlock text="команда" mono ariaLabel="Скопировать команду" />);
    const button = screen.getByRole("button", { name: "Скопировать команду" });
    await act(async () => {
      fireEvent.click(button);
      await Promise.resolve();
    });
    expect(writeText).toHaveBeenCalledWith("команда");
    expect(button.textContent).toContain("Скопировано");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1999);
    });
    expect(button.textContent).toContain("Скопировано");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(button.textContent).toContain("Скопировать");
    expect(button.textContent).not.toContain("Скопировано");
  });

  it("буфер недоступен — выделяет текст и говорит «Скопируйте вручную»", async () => {
    vi.stubGlobal("navigator", {
      clipboard: { writeText: vi.fn(async () => Promise.reject(new Error("denied"))) },
    });
    const { container } = render(
      <CopyBlock text="claude mcp add ..." mono ariaLabel="Скопировать команду" />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Скопировать команду" }));
    expect((await screen.findByRole("alert")).textContent).toContain("Скопируйте вручную");
    expect(window.getSelection()?.toString()).toContain("claude mcp add");
    expect(container.querySelector(".cp p")?.textContent).toBe("claude mcp add ...");
  });
});

describe("клиент /api/mcp-keys", () => {
  it("POST отдаёт токен, а 409 limit_reached — message сервера", async () => {
    const request = vi.fn(async () =>
      jsonResponse(201, {
        id: "k1",
        name: "Claude Code",
        access: "write",
        createdAt: "2026-11-18T07:00:00.000Z",
        lastUsedAt: null,
        revokedAt: null,
        token: "pult_mcp_secret",
      }),
    );
    const created = await createMcpKey(request, { name: "Claude Code", access: "write" });
    expect(created.token).toBe("pult_mcp_secret");
    expect(publicMcpKey(created)).not.toHaveProperty("token");
    expect(request).toHaveBeenCalledWith(
      "/api/mcp-keys",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ name: "Claude Code", access: "write" }),
      }),
    );

    const limited = vi.fn(async () =>
      jsonResponse(409, {
        error: "limit_reached",
        max: 5,
        message: "Не больше 5 действующих ключей MCP. Отзовите лишний ключ.",
      }),
    );
    await expect(
      createMcpKey(limited, { name: "Codex", access: "read" }),
    ).rejects.toMatchObject({
      status: 409,
      code: "limit_reached",
      message: "Не больше 5 действующих ключей MCP. Отзовите лишний ключ.",
    });
  });

  it("GET 404 старого сервера — пустой список, сеть/5xx — ошибка", async () => {
    await expect(listMcpKeys(async () => jsonResponse(404, { error: "not_found" }))).resolves.toEqual([]);
    await expect(
      listMcpKeys(async () => jsonResponse(500, { error: "boom" })),
    ).rejects.toBeInstanceOf(McpKeyError);
  });
});
