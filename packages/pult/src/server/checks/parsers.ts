import { domainToASCII } from "node:url";

const CALENDAR_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

function validCalendarDate(value: string): string | null {
  const match = CALENDAR_DATE.exec(value);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    return null;
  }
  return value;
}

/** Дата `YYYY-MM-DD` из начала ISO-строки (или просто даты), если она существует. */
function datePrefix(raw: string): string | null {
  const value = raw.trim();
  if (value.length < 10) return null;
  return validCalendarDate(value.slice(0, 10));
}

/**
 * Срок регистрации из ответа whois доменов `.ru` (TCI): строка
 * `paid-till: 2027-05-21T19:46:15Z`. Мусор и отсутствие поля — `null`.
 */
export function parseWhoisPaidTill(text: string): string | null {
  if (typeof text !== "string") return null;
  const match = /^\s*paid-till:\s*(\S+)\s*$/im.exec(text);
  if (!match) return null;
  return datePrefix(match[1]!);
}

export type RdapEvent = {
  eventAction?: unknown;
  eventDate?: unknown;
};

/**
 * Срок регистрации из ответа RDAP: событие `expiration` в `events[]`.
 * Принимает разобранный объект или сырой JSON-текст; мусор — `null`.
 */
export function parseRdapExpiration(data: unknown): string | null {
  let parsed: unknown = data;
  if (typeof data === "string") {
    try {
      parsed = JSON.parse(data) as unknown;
    } catch {
      return null;
    }
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const events = (parsed as { events?: unknown }).events;
  if (!Array.isArray(events)) return null;
  for (const event of events) {
    if (event === null || typeof event !== "object" || Array.isArray(event)) continue;
    const item = event as RdapEvent;
    const action = typeof item.eventAction === "string" ? item.eventAction.trim().toLowerCase() : "";
    if (action !== "expiration" && action !== "expires") continue;
    if (typeof item.eventDate !== "string") continue;
    const date = datePrefix(item.eventDate);
    if (date !== null) return date;
  }
  return null;
}

/**
 * Зоны TCI (`.ru`, `.su`, `.рф`): срок отдаёт whois на порту 43, остальные
 * зоны — RDAP. Кириллицу переводим в punycode: `.рф` — это `.xn--p1ai`.
 */
export function isRuZone(domain: string): boolean {
  const trimmed = domain.trim().toLowerCase().replace(/\.+$/, "");
  const ascii = domainToASCII(trimmed) || trimmed;
  return [".ru", ".su", ".xn--p1ai", ".рф"].some((zone) => ascii.endsWith(zone));
}
