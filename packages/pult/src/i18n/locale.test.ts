import { afterEach, describe, expect, it, vi } from "vitest";
import {
  LOCALE_STORAGE_KEY,
  browserLanguages,
  parseAcceptLanguage,
  prefersRussian,
  resolveLocale,
} from "./locale.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("i18n/locale: выбор языка", () => {
  it("явный locale из настроек главнее списка языков браузера", () => {
    expect(resolveLocale("en", ["ru", "en"])).toBe("en");
    expect(resolveLocale("ru", ["en-US"])).toBe("ru");
    expect(resolveLocale("en", ["ru-RU"])).toBe("en");
    expect(resolveLocale("ru", [])).toBe("ru");
  });

  it("при locale null выбирает по списку браузера: русский есть → ru, иначе en, пустой список → ru", () => {
    const cases: Array<{
      languages: string[];
      expected: "ru" | "en";
      label: string;
    }> = [
      { languages: ["ru", "en"], expected: "ru", label: "[ru,en]" },
      { languages: ["en-US"], expected: "en", label: "[en-US]" },
      { languages: ["de"], expected: "en", label: "[de]" },
      { languages: [], expected: "ru", label: "[]" },
    ];
    for (const item of cases) {
      expect(resolveLocale(null, item.languages), item.label).toBe(item.expected);
      expect(resolveLocale(undefined, item.languages), item.label).toBe(item.expected);
    }
  });

  it("серверный Accept-Language разбирается той же функцией: q=0 отбрасывается, пустой заголовок → ru", () => {
    expect(parseAcceptLanguage("ru-RU,ru;q=0.9,en;q=0.8")).toEqual([
      "ru-ru",
      "ru",
      "en",
    ]);
    expect(parseAcceptLanguage("ru;q=0, en-US;q=0.9, de")).toEqual(["en-us", "de"]);
    expect(parseAcceptLanguage("")).toEqual([]);
    expect(parseAcceptLanguage(null)).toEqual([]);

    expect(resolveLocale(null, "ru-RU,ru;q=0.9,en;q=0.8")).toBe("ru");
    expect(resolveLocale(null, "en-US,en;q=0.9")).toBe("en");
    expect(resolveLocale(null, "de-DE,de;q=0.9")).toBe("en");
    expect(resolveLocale(null, "")).toBe("ru");
    expect(resolveLocale("en", "ru-RU,ru;q=0.9")).toBe("en");
    expect(resolveLocale(null, "en-US,ru;q=0")).toBe("en");
  });

  it("Accept-Language с весами q выбирает первый поддерживаемый язык, а не «ru есть в списке → ru»", () => {
    expect(resolveLocale(null, "en-US,en;q=0.9,ru;q=0.8")).toBe("en");
    expect(resolveLocale(null, "ru;q=0.5,en;q=0.9")).toBe("en");
    expect(resolveLocale(null, "en;q=0.8,ru;q=0.8")).toBe("en");
    expect(resolveLocale(null, "ru;q=0.8,en;q=0.8")).toBe("ru");
    expect(resolveLocale(null, "de;q=1,ru;q=0.8")).toBe("ru");
    expect(prefersRussian("en-US,en;q=0.9,ru;q=0.8")).toBe(false);
  });

  it("Accept-Language, где все теги отклонены q=0, даёт en, а пустой/отсутствующий — ru", () => {
    expect(parseAcceptLanguage("ru;q=0")).toEqual([]);
    expect(parseAcceptLanguage("ru;q=0, de;q=0")).toEqual([]);
    expect(resolveLocale(null, "ru;q=0")).toBe("en");
    expect(resolveLocale(null, "ru;q=0, de;q=0")).toBe("en");
    expect(resolveLocale(null, "ru;q=0, en;q=0.9")).toBe("en");
    expect(resolveLocale(undefined, "ru;q=0")).toBe("en");
    expect(resolveLocale("ru", "ru;q=0")).toBe("ru");
    expect(prefersRussian("ru;q=0")).toBe(false);
    // Пустой или отсутствующий заголовок — по-прежнему русский по умолчанию.
    expect(prefersRussian("")).toBe(true);
    expect(prefersRussian(null)).toBe(true);
    expect(prefersRussian(" , ")).toBe(true);
    expect(resolveLocale(null, null)).toBe("ru");
    expect(resolveLocale(null, " , ")).toBe("ru");
  });

  it("browserLanguages вне браузера возвращает [] даже при глобальном navigator из Node 22+", () => {
    // В Node 22+/26 navigator существует и отдаёт en-US, но окна и документа нет.
    vi.stubGlobal("navigator", { languages: ["en-US"], language: "en-US" });
    expect(browserLanguages()).toEqual([]);
    expect(resolveLocale(null, browserLanguages())).toBe("ru");
  });

  it("browserLanguages в браузере читает navigator.languages, а без него — navigator.language", () => {
    vi.stubGlobal("window", {});
    vi.stubGlobal("document", {});
    vi.stubGlobal("navigator", { languages: ["ru-RU", "en-US"], language: "ru-RU" });
    expect(browserLanguages()).toEqual(["ru-RU", "en-US"]);
    expect(resolveLocale(null, browserLanguages())).toBe("ru");

    vi.stubGlobal("navigator", { languages: [], language: "en-US" });
    expect(browserLanguages()).toEqual(["en-US"]);
    expect(resolveLocale(null, browserLanguages())).toBe("en");
  });

  it("prefersRussian: русский тег с регионом/подчёркиванием считается русским, пустой список → true", () => {
    expect(prefersRussian(["ru-RU"])).toBe(true);
    expect(prefersRussian(["RU_ru"])).toBe(true);
    expect(prefersRussian(["en-US", "ru"])).toBe(true);
    expect(prefersRussian(["en-US"])).toBe(false);
    expect(prefersRussian([])).toBe(true);
    expect(prefersRussian(null)).toBe(true);
  });

  it("ключ localStorage — pult.locale", () => {
    expect(LOCALE_STORAGE_KEY).toBe("pult.locale");
  });
});
