import { settingsSchema, type Settings } from "../contract/index.js";
import type { PultDb } from "./db.js";

const SETTINGS_ROW_ID = 1;

export type SettingsView = Settings & {
  /** Наружу отдаём только факт наличия адреса, сам адрес — секрет. */
  webhookConfigured: boolean;
};

/** Настройки хранятся одной записью (id = 1); без записи — значения по умолчанию. */
export function getSettings(db: PultDb): Settings {
  const row = db.raw.prepare("SELECT data FROM settings WHERE id = ?").get(SETTINGS_ROW_ID) as
    | { data: string }
    | undefined;
  if (!row) return settingsSchema.parse({});
  return settingsSchema.parse(JSON.parse(row.data) as unknown);
}

export function putSettings(db: PultDb, input: Settings): Settings {
  const parsed = settingsSchema.parse(input);
  db.raw
    .prepare(
      `INSERT INTO settings (id, data) VALUES (?, ?)
       ON CONFLICT(id) DO UPDATE SET data = excluded.data`,
    )
    .run(SETTINGS_ROW_ID, JSON.stringify(parsed));
  return parsed;
}

/** Адрес вебхука пространства (не для отдачи наружу). */
export function getWebhookUrl(db: PultDb): string | null {
  const row = db.raw
    .prepare("SELECT webhook_url FROM settings WHERE id = ?")
    .get(SETTINGS_ROW_ID) as { webhook_url?: unknown } | undefined;
  return typeof row?.webhook_url === "string" && row.webhook_url.trim() !== ""
    ? row.webhook_url
    : null;
}

export function setWebhookUrl(db: PultDb, url: string | null): string | null {
  const value = url === null ? null : url.trim() === "" ? null : url.trim();
  const existing = db.raw
    .prepare("SELECT id FROM settings WHERE id = ?")
    .get(SETTINGS_ROW_ID) as { id?: number } | undefined;
  if (existing) {
    db.raw
      .prepare("UPDATE settings SET webhook_url = ? WHERE id = ?")
      .run(value, SETTINGS_ROW_ID);
  } else {
    db.raw
      .prepare("INSERT INTO settings (id, data, webhook_url) VALUES (?, ?, ?)")
      .run(SETTINGS_ROW_ID, JSON.stringify(settingsSchema.parse({})), value);
  }
  return value;
}

/** Настройки для ответа API: без адреса вебхука, только «задан / не задан». */
export function getSettingsView(db: PultDb): SettingsView {
  return { ...getSettings(db), webhookConfigured: getWebhookUrl(db) !== null };
}
