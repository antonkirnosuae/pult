// TAS-1364: живой контекст оболочки Пульта вынесен из App, чтобы общие
// панели и виды могли открывать ресурс через useResourcePanels без цикла
// импортов App ↔ resource.
import { createContext, useContext } from "react";
import type { PanelOpenOptions, PanelSpec } from "./panels";
import type { PultStateController, PultStateResponse } from "./state";

export type PultContextValue = {
  state: PultStateResponse;
  controller: PultStateController;
  phone: boolean;
  motion: boolean;
  setMotion: (value: boolean) => void;
  openPanel: (spec: PanelSpec, options?: PanelOpenOptions) => void;
  closePanel: (token?: number) => void;
};

export const PultContext = createContext<PultContextValue | null>(null);

export function usePult(): PultContextValue {
  const value = useContext(PultContext);
  if (!value) throw new Error("usePult must be used inside the Pult provider");
  return value;
}
