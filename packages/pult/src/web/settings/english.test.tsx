// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { settingsSchema, type Settings } from "../../contract/index";
import { App } from "../App";
import { I18nProvider } from "../i18n";
import { PultStateController, type PultStateResponse } from "../state";
import { SettingsContent } from "./index";

const NOW = "2026-12-28T10:00:00.000Z";
const CYRILLIC = /[А-Яа-яЁё]/;

type ChannelOverrides = Settings & {
  webhookConfigured?: boolean;
  webhookSource?: "env" | "space" | null;
  webhookKind?: "taskless" | "custom" | null;
};

function makeSettings(overrides: Partial<ChannelOverrides> = {}): ChannelOverrides {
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
      locale: "en",
    }),
    ...overrides,
  };
}

function makeState(settings: ChannelOverrides = makeSettings()): PultStateResponse {
  return {
    resources: [],
    projects: [],
    measurements: [],
    checks: [],
    modelLimits: [],
    incidents: [],
    payments: [],
    paymentLog: [],
    settings,
    now: NOW,
  };
}

function jsonResponse(status: number, body: unknown): Response {
  return {
    status,
    ok: status >= 200 && status < 300,
    json: async () => body,
  } as unknown as Response;
}

function cyrillicLeaks(root: Element): string[] {
  const leaks: string[] = [];
  const check = (value: string | null | undefined, where: string) => {
    // Язык в списке называется на самом себе: «Русский» в английском словаре намеренно.
    if (value && CYRILLIC.test(value) && value.trim() !== "Русский") {
      leaks.push(`${where}: ${value}`);
    }
  };
  const all = [root, ...root.querySelectorAll("*")];
  for (const element of all) {
    for (const attr of ["aria-label", "title", "placeholder"]) {
      check(element.getAttribute(attr), `${element.tagName.toLowerCase()}[${attr}]`);
    }
  }
  const walker = root.ownerDocument.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let node = walker.nextNode();
  while (node) {
    check(node.textContent, `${node.parentElement?.tagName.toLowerCase() ?? "text"}`);
    node = walker.nextNode();
  }
  return leaks;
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
  locale: "ru" | "en" = "en",
) {
  const controller = makeController(initial, fetchImpl);
  return {
    controller,
    ...render(
      <I18nProvider locale={locale}>
        <SettingsContent
          controller={controller}
          initialState={initial}
          motion
          setMotion={vi.fn()}
          theme="sys"
          setTheme={vi.fn()}
        />
      </I18nProvider>,
    ),
  };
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
  document.documentElement.dataset.theme = "light";
  document.documentElement.lang = "en";
  vi.stubGlobal("requestAnimationFrame", () => 1);
  vi.stubGlobal("cancelAnimationFrame", () => {});
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(() => null);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  sessionStorage.clear();
  window.history.replaceState(null, "", "/");
  delete document.documentElement.dataset.theme;
  document.documentElement.lang = "ru";
});

describe("настройки на английском", () => {
  it("владелец и гость: ни одной русской буквы в тексте, aria-label, title и placeholder; гость не видит приглашений", async () => {
    const makeFetch = (isOwner: boolean) =>
      vi.fn(async (input: string) => {
        const url = String(input);
        if (url === "/auth/me") return jsonResponse(200, { name: "Ilya", isOwner });
        if (url === "/api/telegram") return jsonResponse(200, { available: false, link: null });
        if (url === "/api/alerts") return jsonResponse(200, { alerts: [] });
        if (url === "/api/mcp-keys") return jsonResponse(200, []);
        if (url === "/api/invites") {
          return jsonResponse(200, [
            {
              id: "inv-live",
              label: "Lena",
              createdAt: "2026-12-28T10:00:00.000Z",
              expiresAt: "2027-01-04T10:00:00.000Z",
              usedBySub: null,
              usedByName: null,
              usedAt: null,
              revokedAt: null,
            },
            {
              id: "inv-used",
              label: "Lena",
              createdAt: "2026-12-20T10:00:00.000Z",
              expiresAt: "2026-12-27T10:00:00.000Z",
              usedBySub: "sub-kirill",
              usedByName: "Kirill",
              usedAt: "2026-12-27T12:00:00.000Z",
              revokedAt: null,
            },
          ]);
        }
        return jsonResponse(404, { error: "not_found" });
      });

    const guest = renderSettings(makeState(), makeFetch(false));
    await screen.findByText("Where to send alerts");
    expect(screen.queryByRole("heading", { name: "Invitations" })).toBeNull();
    expect(cyrillicLeaks(document.body)).toEqual([]);
    guest.unmount();

    renderSettings(makeState(), makeFetch(true));
    expect(await screen.findByRole("heading", { name: "Invitations" })).toBeTruthy();
    expect(await screen.findByText("Link is valid for another 7 days")).toBeTruthy();
    expect(screen.getByText("Using since December 27")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Revoke invitation for Lena" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Servers: less" })).toBeTruthy();
    expect(screen.getByRole("switch", { name: "Payment" })).toBeTruthy();
    expect(cyrillicLeaks(document.body)).toEqual([]);
  });

  it("подключение ИИ для трёх программ на английском: команда, новая сессия и просьба без кириллицы", async () => {
    const programs: Array<{ label: "Claude Code" | "Codex" | "Cursor"; heading: string }> = [
      { label: "Claude Code", heading: "Run in your terminal" },
      { label: "Codex", heading: "Add to ~/.codex/config.toml" },
      { label: "Cursor", heading: "Add to ~/.cursor/mcp.json" },
    ];
    for (const program of programs) {
      const base = makeState();
      const token = "pult_mcp_english_secret";
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
          const url = String(input);
          const method = init?.method ?? "GET";
          if (url === "/api/state") return jsonResponse(200, base);
          if (url === "/auth/me") return jsonResponse(200, { name: "Ilya", isOwner: false });
          if (url === "/api/telegram") return jsonResponse(200, { available: false, link: null });
          if (url === "/api/alerts") return jsonResponse(200, { alerts: [] });
          if (url === "/api/mcp-keys" && method === "GET") return jsonResponse(200, []);
          if (url === "/api/mcp-keys" && method === "POST") {
            return jsonResponse(201, {
              id: "k-en",
              name: program.label,
              access: "write",
              createdAt: NOW,
              lastUsedAt: null,
              revokedAt: null,
              token,
            });
          }
          return jsonResponse(404, { error: "not_found" });
        }),
      );
      render(<App />);
      fireEvent.click(await screen.findByRole("button", { name: "Settings" }));
      const settings = await screen.findByRole("dialog", { name: "Settings" });
      expect(cyrillicLeaks(settings)).toEqual([]);
      fireEvent.click(within(settings).getByRole("button", { name: "Connect AI" }));
      const ai = await screen.findByRole("dialog", { name: "Connect AI" });
      fireEvent.click(within(ai).getByRole("button", { name: program.label }));
      fireEvent.click(within(ai).getByRole("button", { name: "Show command" }));
      await waitFor(() => expect(ai.textContent).toContain(token));
      expect(within(ai).getByRole("heading", { name: program.heading })).toBeTruthy();
      expect(within(ai).getByRole("heading", { name: "Open a new session and tell your AI" })).toBeTruthy();
      expect(ai.textContent).toContain(
        "Connect to Pult and set up my projects, servers, domains, and subscriptions in it.",
      );
      expect(ai.textContent).toContain("Don't make up prices or dates.");
      expect(ai.textContent).toContain("The command contains your key. Pult will only show it this once.");
      expect(cyrillicLeaks(ai)).toEqual([]);
      cleanup();
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    }
  });
});

describe("тревоги в Taskless", () => {
  it("гость без канала при выключенном Telegram подключает Taskless, затем чужой https; подсказка про /api/hooks/tlhook_…, адреса нет на экране", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const responses: unknown[] = [];
    const fetchImpl = vi.fn(async (input: string, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url === "/auth/me") return jsonResponse(200, { name: "Друг", isOwner: false });
      if (url === "/api/telegram") return jsonResponse(200, { available: false, link: null });
      if (url === "/api/alerts") return jsonResponse(200, { alerts: [] });
      if (url === "/api/mcp-keys") return jsonResponse(200, []);
      if (url === "/api/settings" && method === "PUT") {
        const body = JSON.parse(String(init?.body)) as { webhookUrl?: string | null };
        requests.push(body);
        if (body.webhookUrl === null) {
          const response = {
            ...makeSettings(),
            webhookConfigured: false,
            webhookSource: null,
            webhookKind: null,
          };
          responses.push(response);
          return jsonResponse(200, response);
        }
        const taskless = /\/api\/hooks\/tlhook_/.test(body.webhookUrl ?? "");
        const response = {
          ...makeSettings(),
          webhookConfigured: true,
          webhookSource: "space",
          webhookKind: taskless ? "taskless" : "custom",
        };
        responses.push(response);
        return jsonResponse(200, response);
      }
      return jsonResponse(404, { error: "not_found" });
    });
    renderSettings(makeState(), fetchImpl, "ru");
    const section = () =>
      screen.getByRole("heading", { name: "Куда писать о проблемах" }).closest("section") as HTMLElement;

    await within(section()).findByRole("button", { name: "Подключить Taskless" });
    fireEvent.click(within(section()).getByRole("button", { name: "Подключить Taskless" }));
    const hint = within(section()).getByText(/\/api\/hooks\/tlhook_/);
    expect(hint.textContent).toContain("/api/hooks/tlhook_…");
    expect(within(section()).getByLabelText("Адрес вебхука")).toBeTruthy();

    const taskless = "https://taskless.ru/api/hooks/tlhook_secret_abc";
    fireEvent.change(within(section()).getByLabelText("Адрес вебхука"), {
      target: { value: taskless },
    });
    fireEvent.click(within(section()).getByRole("button", { name: "Сохранить" }));
    expect(await within(section()).findByText("Канал в Taskless")).toBeTruthy();
    expect(section().textContent).not.toContain("tlhook_secret_abc");
    expect(section().querySelector("input")).toBeNull();

    fireEvent.click(within(section()).getByRole("button", { name: "Отключить" }));
    expect(await within(section()).findByRole("button", { name: "Подключить Taskless" })).toBeTruthy();
    fireEvent.click(within(section()).getByRole("button", { name: "Подключить Taskless" }));
    fireEvent.change(within(section()).getByLabelText("Адрес вебхука"), {
      target: { value: "https://hooks.example/secret-path" },
    });
    fireEvent.click(within(section()).getByRole("button", { name: "Сохранить" }));
    expect(await within(section()).findByText("Свой адрес")).toBeTruthy();
    expect(section().textContent).not.toContain("secret-path");
    expect(requests).toEqual([
      { webhookUrl: taskless },
      { webhookUrl: null },
      { webhookUrl: "https://hooks.example/secret-path" },
    ]);
    expect(JSON.stringify(responses)).not.toContain(taskless);
    expect(JSON.stringify(responses)).not.toContain("secret-path");
  });

  it("на английском: Connect Taskless, подсказка и строки Taskless channel / Custom URL без кириллицы", async () => {
    const fetchImpl = vi.fn(async (input: string, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url === "/auth/me") return jsonResponse(200, { name: "Ilya", isOwner: false });
      if (url === "/api/telegram") return jsonResponse(200, { available: false, link: null });
      if (url === "/api/alerts") return jsonResponse(200, { alerts: [] });
      if (url === "/api/mcp-keys") return jsonResponse(200, []);
      if (url === "/api/settings" && method === "PUT") {
        const body = JSON.parse(String(init?.body)) as { webhookUrl?: string | null };
        if (body.webhookUrl === null) {
          return jsonResponse(200, {
            ...makeSettings(),
            webhookConfigured: false,
            webhookSource: null,
            webhookKind: null,
          });
        }
        const taskless = /\/api\/hooks\/tlhook_/.test(body.webhookUrl ?? "");
        return jsonResponse(200, {
          ...makeSettings(),
          webhookConfigured: true,
          webhookSource: "space",
          webhookKind: taskless ? "taskless" : "custom",
        });
      }
      return jsonResponse(404, { error: "not_found" });
    });
    renderSettings(makeState(), fetchImpl, "en");
    const section = () =>
      screen.getByRole("heading", { name: "Where to send alerts" }).closest("section") as HTMLElement;
    fireEvent.click(
      await within(section()).findByRole("button", { name: "Connect Taskless" }),
    );
    expect(within(section()).getByLabelText("Webhook URL")).toBeTruthy();
    expect(within(section()).getByText(/\/api\/hooks\/tlhook_/)).toBeTruthy();
    expect(cyrillicLeaks(section())).toEqual([]);
    fireEvent.change(within(section()).getByLabelText("Webhook URL"), {
      target: { value: "https://taskless.ru/api/hooks/tlhook_abc" },
    });
    fireEvent.click(within(section()).getByRole("button", { name: "Save" }));
    expect(await within(section()).findByText("Taskless channel")).toBeTruthy();
    expect(cyrillicLeaks(section())).toEqual([]);
    fireEvent.click(within(section()).getByRole("button", { name: "Disconnect" }));
    fireEvent.click(await within(section()).findByRole("button", { name: "Connect Taskless" }));
    fireEvent.change(within(section()).getByLabelText("Webhook URL"), {
      target: { value: "https://hooks.example/hook" },
    });
    fireEvent.click(within(section()).getByRole("button", { name: "Save" }));
    expect(await within(section()).findByText("Custom URL")).toBeTruthy();
    expect(cyrillicLeaks(section())).toEqual([]);
  });
});
