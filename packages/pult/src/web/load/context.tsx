// TAS-1367: живой контроллер истории нагрузки для вида «Нагрузка» и панели
// сервера. В изолированных тестах панели провайдера может не быть — тогда
// `useLoadOptional` возвращает null, и панель показывает прежние показатели.
import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { LOAD_REFRESH_MS, type LoadController, type LoadSnapshot } from "./controller";

export { LOAD_REFRESH_MS };

export type LoadContextValue = {
  controller: LoadController;
  snapshot: LoadSnapshot;
};

const LoadContext = createContext<LoadContextValue | null>(null);

export function LoadProvider({
  controller,
  children,
}: {
  controller: LoadController;
  children: ReactNode;
}) {
  const snapshot = useSyncExternalStore(
    controller.subscribe,
    controller.getSnapshot,
    controller.getSnapshot,
  );
  const value = useMemo(
    () => ({ controller, snapshot }),
    [controller, snapshot],
  );
  return <LoadContext.Provider value={value}>{children}</LoadContext.Provider>;
}

export function useLoadOptional(): LoadContextValue | null {
  return useContext(LoadContext);
}

/**
 * Пока открыт вид «Нагрузка» или панель сервера, история перечитывается раз
 * в 5 минут и при возвращении на вкладку. Закрытие вида/панели снимает и
 * таймер, и подписку.
 */
export function useLoadAutoRefresh(
  controller: LoadController | null,
  active: boolean,
): void {
  useEffect(() => {
    if (!controller || !active) return;
    const refresh = () => {
      void controller.refresh();
    };
    const timer = setInterval(refresh, LOAD_REFRESH_MS);
    const onVisibility = () => {
      if (typeof document !== "undefined" && document.visibilityState === "visible") {
        refresh();
      }
    };
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibility);
    }
    return () => {
      clearInterval(timer);
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibility);
      }
    };
  }, [controller, active]);
}
