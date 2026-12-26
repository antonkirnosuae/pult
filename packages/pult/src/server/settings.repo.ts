import { settingsSchema, type Settings } from "../contract/index.js";
import type { PultDb } from "./db.js";

const SETTINGS_ROW_ID = 1;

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
