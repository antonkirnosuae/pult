import { describe, expect, it } from "vitest";
import { localizeCheckError } from "./localize.js";

function hasCyrillic(text: string): boolean {
  return /[а-яё]/i.test(text);
}

describe("server/localize: причины ошибок проверок", () => {
  it("реальные ошибки сборщика pult-probe.sh переводятся на английский без кириллицы, русские не меняются", () => {
    const cases: Array<[string, string]> = [
      ["неверный срок в конфиге", "invalid interval in config"],
      ["файл не найден", "file not found"],
      ["у сборщика нет доступа к каталогу копий", "probe has no access to the backup directory"],
      ["файл пустой", "file is empty"],
      ["файл старше 24 ч", "file is older than 24 h"],
      ["каталог копий не отвечает", "backup directory is not responding"],
      ["systemctl недоступен", "systemctl is unavailable"],
      ["systemctl не отвечает", "systemctl is not responding"],
      ["служба worker: failed/failed", "service worker: failed/failed"],
      ["служба worker: failed/нет кода", "service worker: failed/no exit code"],
      ["служба worker: нет данных/нет кода", "service worker: no data/no exit code"],
      ["служба worker: not-found", "service worker: not-found"],
      ["служба worker не работает: inactive", "service worker is not running: inactive"],
      ["служба worker: выполняется", "service worker: transitioning"],
      ["служба worker: ещё не запускалась", "service worker: has not run yet"],
      ["неверный адрес", "invalid address"],
      ["неверный порт", "invalid port"],
      ["соединение не открылось", "connection could not be opened"],
    ];
    for (const [ru, en] of cases) {
      expect(localizeCheckError(ru, "ru"), ru).toBe(ru);
      const translated = localizeCheckError(ru, "en");
      expect(translated, ru).toBe(en);
      expect(hasCyrillic(translated ?? ""), ru).toBe(false);
    }
    expect(localizeCheckError("boom", "en")).toBe("boom");
    expect(localizeCheckError(null, "en")).toBeNull();
  });

  it("RDAP со строчным префиксом rdap: и старые сохранённые whois/rdap-ошибки переводятся, двойной whois: схлопывается", () => {
    const cases: Array<[string, string]> = [
      ["rdap: RDAP ответил HTTP 403", "rdap: RDAP responded HTTP 403"],
      ["rdap: не удалось получить срок", "rdap: could not get expiration"],
      ["RDAP: не удалось получить срок", "RDAP: could not get expiration"],
      ["rdap: срок не найден в ответе", "rdap: expiration not found in response"],
      ["таймаут 10000 мс", "timed out after 10000 ms"],
      ["whois: таймаут 10000 мс", "whois: timed out after 10000 ms"],
      ["whois: whois: таймаут 10000 мс", "whois: timed out after 10000 ms"],
      ["whois: соединение оборвано", "whois: connection interrupted"],
    ];
    for (const [ru, en] of cases) {
      const translated = localizeCheckError(ru, "en");
      expect(translated, ru).toBe(en);
      expect(hasCyrillic(translated ?? ""), ru).toBe(false);
    }
  });
});
