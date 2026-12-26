// TAS-1358: панель настроек из шапки.
export { SettingsContent, openSettingsPanel } from "./SettingsPanel";
export type { SettingsEnv, SettingsPatch } from "./SettingsPanel";
export {
  THEME_STORAGE_KEY,
  applyThemePreference,
  isThemePreference,
  readThemePreference,
  resolveTheme,
  saveThemePreference,
  type ThemePreference,
} from "./theme";
