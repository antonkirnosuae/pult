// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import { App } from "./App";

const CYRILLIC = /[А-Яа-яЁё]/;

function response(status: number, body: unknown): Response {
  return {
    status,
    ok: status >= 200 && status < 300,
    json: async () => body,
  } as unknown as Response;
}

function cyrillicLeaks(root: Element): string[] {
  const leaks: string[] = [];
  const check = (value: string | null | undefined, where: string) => {
    if (value && CYRILLIC.test(value)) leaks.push(`${where}: ${value}`);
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

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  window.history.replaceState(null, "", "/");
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 1440 });
  Object.defineProperty(window, "innerHeight", { configurable: true, value: 900 });
  // До входа язык берётся из браузера: ни pult.locale, ни настроек сервера нет.
  vi.stubGlobal("navigator", { languages: ["en-US", "en"], language: "en-US" });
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
  sessionStorage.clear();
  window.history.replaceState(null, "", "/");
  delete document.documentElement.dataset.theme;
  document.documentElement.lang = "ru";
});

function runLandingScripts(file: string): string {
  const html = readFileSync(resolve(process.cwd(), "public/landing", file), "utf8");
  document.documentElement.lang = /<html[^>]*\blang="([^"]+)"/.exec(html)?.[1] ?? "";
  for (const match of html.matchAll(/<script>([\s\S]*?)<\/script>/g)) {
    new Function(match[1]!)();
  }
  return html;
}

describe("вход и приглашение на английском", () => {
  it("оба шаблона лендинга сохраняют свой язык в pult.locale и не обещают русский интерфейс", () => {
    localStorage.clear();
    const en = runLandingScripts("en.html");
    expect(en).not.toContain("in Russian for now");
    expect(localStorage.getItem("pult.locale")).toBe("en");

    localStorage.clear();
    const ru = runLandingScripts("index.html");
    expect(ru).not.toContain("in Russian for now");
    expect(localStorage.getItem("pult.locale")).toBe("ru");
  });

  it("английский лендинг запоминает pult.locale и при русском браузере открывает вход на английском", async () => {
    const html = runLandingScripts("en.html");
    expect(html).not.toContain("in Russian for now");
    expect(localStorage.getItem("pult.locale")).toBe("en");

    // Браузер русский, но язык лендинга уже запомнен под pult.locale.
    vi.stubGlobal("navigator", { languages: ["ru-RU", "ru"], language: "ru-RU" });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => response(401, { error: "unauthorized" })),
    );
    render(<App />);
    expect(await screen.findByRole("button", { name: "Sign in with Taskless" })).toBeTruthy();
    expect(document.documentElement.lang).toBe("en");
    expect(cyrillicLeaks(document.body)).toEqual([]);
  });

  it("язык из браузера и каждая причина ошибки входа без русских букв", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => response(401, { error: "unauthorized" })),
    );
    const first = render(<App />);
    expect(await screen.findByRole("button", { name: "Sign in with Taskless" })).toBeTruthy();
    expect(document.documentElement.lang).toBe("en");
    expect(document.title).toBe("Pult");
    expect(cyrillicLeaks(document.body)).toEqual([]);
    first.unmount();

    const phases: Array<{
      search: string;
      heading: string;
      action: string;
      extra?: string;
    }> = [
      { search: "?why=wrong", heading: "No access", action: "Switch account", extra: "Only the owner can open Pult" },
      {
        search: "?why=invite",
        heading: "Invitation required",
        action: "Switch account",
        extra: "Ask the person who invited you for a link",
      },
      {
        search: "?why=old",
        heading: "This link no longer works",
        action: "Sign in with Taskless",
        extra: "It has already been opened or 7 days have passed",
      },
      { search: "?why=off", heading: "Taskless is not responding", action: "Try again", extra: "Sign-in is unavailable for now" },
    ];
    for (const phase of phases) {
      window.history.replaceState(null, "", `/login${phase.search}`);
      const view = render(<App />);
      expect(screen.getByRole("heading", { name: phase.heading })).toBeTruthy();
      if (phase.extra) expect(screen.getByText(phase.extra)).toBeTruthy();
      expect(
        screen.getByRole(phase.action === "Sign in with Taskless" ? "link" : "button", {
          name: phase.action,
        }),
      ).toBeTruthy();
      expect(cyrillicLeaks(document.body)).toEqual([]);
      view.unmount();
    }

    window.history.replaceState(null, "", "/login?check=1");
    const check = render(<App />);
    expect(screen.getByRole("status").textContent).toContain("Checking sign-in");
    expect(cyrillicLeaks(document.body)).toEqual([]);
    check.unmount();
  });

  it("живое приглашение: имя как есть → «Ilya invites you to Pult»; просроченное — «This link no longer works»; без кириллицы", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string) => {
        if (input === "/auth/invite/abc_123") {
          return response(200, { status: "ok", inviter: "Ilya" });
        }
        return response(404, { error: "not_found" });
      }),
    );
    window.history.replaceState(null, "", "/invite/abc_123");
    const live = render(<App />);
    expect(await screen.findByRole("heading", { name: "Ilya invites you to Pult" })).toBeTruthy();
    expect(screen.getByText("Servers, domains, and payments in one place")).toBeTruthy();
    expect(screen.getByText("If you don't have an account, you'll create one there.")).toBeTruthy();
    expect(
      screen.getByRole("link", { name: "Sign in with Taskless" }).getAttribute("href"),
    ).toBe("/auth/login?invite=abc_123");
    expect(cyrillicLeaks(document.body)).toEqual([]);
    live.unmount();

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string) =>
        input === "/auth/invite/dead-code"
          ? response(200, { status: "dead" })
          : response(404, { error: "not_found" }),
      ),
    );
    window.history.replaceState(null, "", "/invite/dead-code");
    const dead = render(<App />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(await screen.findByRole("heading", { name: "This link no longer works" })).toBeTruthy();
    expect(screen.getByText("It has already been opened or 7 days have passed")).toBeTruthy();
    expect(screen.getByText("If you already use Pult, just sign in.")).toBeTruthy();
    expect(cyrillicLeaks(document.body)).toEqual([]);
    dead.unmount();
  });
});
