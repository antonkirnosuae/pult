// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// TAS-1433: экран вместо белой страницы живёт прямо в index.html — проверяем
// настоящий документ, а не копию скрипта.
const html = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), "index.html"),
  "utf8",
);

const cleanups: Array<() => void> = [];

function bootPage(): HTMLElement {
  const page = new DOMParser().parseFromString(html, "text/html");
  document.body.innerHTML = page.body.innerHTML;
  const add = vi.spyOn(window, "addEventListener");
  for (const script of page.querySelectorAll("script:not([src])")) {
    new Function(script.textContent ?? "")();
  }
  for (const [type, listener, options] of add.mock.calls) {
    cleanups.push(() => window.removeEventListener(type, listener as EventListener, options));
  }
  add.mockRestore();
  return document.getElementById("boot")!;
}

function failScript(): void {
  const script = document.createElement("script");
  document.body.append(script);
  // Ошибка загрузки не всплывает: её видно только на стадии перехвата.
  script.dispatchEvent(new Event("error"));
}

describe("экран вместо белой страницы", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("matchMedia", () => ({ matches: false }));
    localStorage.clear();
  });
  afterEach(() => {
    for (const cleanup of cleanups.splice(0)) cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
  });

  it("скрипт не загрузился: текст и кнопка на сохранённом языке", () => {
    for (const [locale, title, button] of [
      ["ru", "Пульт не загрузился", "Обновить"],
      ["en", "Pult didn’t load", "Reload"],
    ] as const) {
      localStorage.setItem("pult.locale", locale);
      const boot = bootPage();
      expect(boot.className).toBe("");
      failScript();
      vi.advanceTimersByTime(100);
      expect(boot.className).toBe("on");
      expect(boot.querySelector("h1")?.textContent).toBe(title);
      expect(boot.querySelector("button")?.textContent).toBe(button);
    }
  });

  it("скрипт завис: экран появляется через 15 секунд", () => {
    const boot = bootPage();
    vi.advanceTimersByTime(14_999);
    expect(boot.className).toBe("");
    vi.advanceTimersByTime(1);
    expect(boot.className).toBe("on");
  });

  it("приложение нарисовалось: ошибки и время экран не показывают", () => {
    const boot = bootPage();
    document.getElementById("root")!.append(document.createElement("div"));
    failScript();
    vi.advanceTimersByTime(20_000);
    expect(boot.className).toBe("");
  });
});
