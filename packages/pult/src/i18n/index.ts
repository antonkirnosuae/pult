import { en } from "./en/index.js";
import { ru } from "./ru/index.js";
import type { Locale, Messages } from "./types.js";

export * from "./types.js";
export {
  LOCALE_STORAGE_KEY,
  browserLanguages,
  isLocale,
  parseAcceptLanguage,
  prefersRussian,
  resolveLocale,
} from "./locale.js";

export const dictionaries: Record<Locale, Messages> = { ru, en };
