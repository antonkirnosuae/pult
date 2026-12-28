// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import { App } from "./App";
import {
  I18nProvider,
  LOCALE_STORAGE_KEY,
  initialLocale,
  readStoredLocale,
  saveLocale,
  useT,
} from "./i18n";

function Probe() {
  const t = useT();
  return <span>{t.common.language}</span>;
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

describe("веб: i18n", () => {
  it("язык хранится в localStorage pult.locale и меняет html lang вместе с языком", () => {
    expect(readStoredLocale()).toBeNull();
    localStorage.setItem(LOCALE_STORAGE_KEY, "de");
    expect(readStoredLocale()).toBeNull();
    saveLocale("en");
    expect(localStorage.getItem("pult.locale")).toBe("en");
    expect(readStoredLocale()).toBe("en");

    const { rerender } = render(
      <I18nProvider locale="ru">
        <Probe />
      </I18nProvider>,
    );
    expect(screen.getByText("Язык")).toBeTruthy();
    expect(document.documentElement.lang).toBe("ru");

    rerender(
      <I18nProvider locale="en">
        <Probe />
      </I18nProvider>,
    );
    expect(screen.getByText("Language")).toBeTruthy();
    expect(document.documentElement.lang).toBe("en");
  });

  it("заблокированный localStorage не роняет чтение и запись языка", () => {
    const original = Object.getOwnPropertyDescriptor(window, "localStorage");
    Object.defineProperty(window, "localStorage", {
      configurable: true,
      get() {
        throw new DOMException("The operation is insecure.", "SecurityError");
      },
    });
    try {
      expect(readStoredLocale()).toBeNull();
      expect(() => saveLocale("en")).not.toThrow();
    } finally {
      if (original) {
        Object.defineProperty(window, "localStorage", original);
      } else {
        delete (window as unknown as { localStorage?: Storage }).localStorage;
      }
    }
  });

  it("initialLocale: сохранённый pult.locale главнее браузера, без него — языки браузера", () => {
    vi.stubGlobal("navigator", { languages: ["ru-RU"], language: "ru-RU" });
    expect(initialLocale()).toBe("ru");
    vi.stubGlobal("navigator", { languages: ["en-US"], language: "en-US" });
    expect(initialLocale()).toBe("en");
    localStorage.setItem(LOCALE_STORAGE_KEY, "en");
    vi.stubGlobal("navigator", { languages: ["ru-RU"], language: "ru-RU" });
    expect(initialLocale()).toBe("en");
  });

  it("первый кадр до /api/state берёт язык из pult.locale", async () => {
    localStorage.setItem("pult.locale", "en");
    // Браузер русский, но сохранённый выбор en должен победить уже на первом кадре.
    vi.stubGlobal("navigator", { languages: ["ru-RU", "ru"], language: "ru-RU" });
    const pending = new Promise<Response>(() => {});
    vi.stubGlobal("fetch", vi.fn(() => pending));
    await act(async () => {
      render(<App />);
    });
    expect(document.documentElement.lang).toBe("en");
  });
});
