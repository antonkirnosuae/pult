// TAS-1355: удобный хук для соседних видов: открыть панель ресурса/правку
// через оболочку из usePult(). Сами компоненты читают живое состояние из
// контроллера, поэтому ответ «Оплачено»/правки сразу обновляет открытую панель.
import { useMemo } from "react";
import { useLocale } from "../i18n";
import { usePult } from "../pultContext";
import { openResourcePanel } from "./ResourcePanel";
import { openResourceCreatePanel, openResourceEditPanel } from "./ResourceEdit";

export function useResourcePanels() {
  const { controller, phone, openPanel, closePanel, state } = usePult();
  const locale = useLocale();
  return useMemo(() => {
    const env = { controller, phone, openPanel, closePanel, initialState: state, locale };
    return {
      openResource: (
        resourceId: string,
        options?: { loadFirst?: boolean; replace?: boolean },
      ) => openResourcePanel(env, resourceId, options),
      openEdit: (resourceId: string, options?: { replace?: boolean; focus?: "balanceDailySpend" }) =>
        openResourceEditPanel(env, resourceId, options),
      openCreate: (options?: { replace?: boolean }) => openResourceCreatePanel(env, options),
    };
  }, [controller, phone, openPanel, closePanel, state, locale]);
}
