// Форматирование коротких дат в настройках на двух языках. Общий
// shortDateLabel в ресурсах пока только русский, а настройки уже говорят на
// английском; порядок слов берём из словаря дат (ru — «27 декабря»,
// en — «December 27»).
import { moscowDateParts, type Locale } from "../../contract/index";
import type { Messages } from "../../i18n";

const NBSP = "\u00a0";

export function settingsShortDate(
  iso: string,
  nowIso: string,
  messages: Messages,
  locale: Locale,
): string {
  const target = moscowDateParts(iso);
  if (!target) return "";
  const now = moscowDateParts(nowIso);
  const month = messages.dates.monthNames[target.month - 1] ?? "";
  const sameYear = !now || target.year === now.year;
  if (locale === "en") {
    return sameYear ? `${month} ${target.day}` : `${month} ${target.day}, ${target.year}`;
  }
  return sameYear
    ? `${target.day}${NBSP}${month}`
    : `${target.day}${NBSP}${month}${NBSP}${target.year}`;
}

/** Адрес входящего вебхука Taskless: `/api/hooks/tlhook_…` (см. packages/api/src/rooms/bots.ts). */
export function isTasklessWebhookUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return /^\/api\/hooks\/tlhook_/.test(url.pathname);
  } catch {
    return false;
  }
}
