// TAS-345: TasklessIcon рендерится по пользовательским настройкам (стиль/анимация).
// Сами настройки — app-уровневые (серверная синхронизация + uiPrefs) и ОСТАЮТСЯ в
// приложении (web/src/lib/iconPrefs). Пакет @taskless/icons НЕ знает про api/uiPrefs:
// берёт значения из этого контекста, а приложение кормит его на рутовом уровне
// (<IconPrefsProvider value={useIconPrefs()}>). Без провайдера — дефолты.
import { createContext, useContext, type ReactNode } from "react";

export type IconStyle = "solid" | "single" | "full";

export interface IconRenderPrefs {
  style: IconStyle;
  animate: boolean;
  animateHover: boolean;
}

// Дефолты синхронны с web/src/lib/iconPrefs DEFAULTS (style/animate/animateHover).
const DEFAULTS: IconRenderPrefs = { style: "solid", animate: true, animateHover: true };

const Ctx = createContext<IconRenderPrefs>(DEFAULTS);

export function IconPrefsProvider({ value, children }: { value: IconRenderPrefs; children: ReactNode }) {
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useIconRenderPrefs(): IconRenderPrefs {
  return useContext(Ctx);
}
