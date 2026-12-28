// TAS-1389: память ключа первого входа. Живёт у контроллера вкладки (WeakMap):
// переживает закрытие шага и переключение вида, но не перезагрузку страницы и
// не протекает между независимыми рендерами/тестами. Сам ключ — только в
// памяти; в sessionStorage лежит лишь отметка «в этой вкладке ключ уже
// создавали», чтобы после перезагрузки показать «Показать команду».
import { DEFAULT_CONNECT_PROGRAM, type ConnectProgram } from "../connect";
import type { PultStateController } from "../state";

export type FirstRunKeyStatus = "idle" | "creating" | "ready" | "error" | "manual";

export type FirstRunKeyStore = {
  epoch: number;
  status: FirstRunKeyStatus;
  program: ConnectProgram;
  token: string | null;
  createdName: string | null;
  error: string | null;
};

const stores = new WeakMap<PultStateController, FirstRunKeyStore>();
const listeners = new WeakMap<PultStateController, Set<() => void>>();
const MARKER_KEY = "pult.firstRunKeyCreated";

function clearCreatedKeyMarker(): void {
  try {
    sessionStorage.removeItem(MARKER_KEY);
  } catch {
    // хранилище может быть недоступно
  }
}

export function firstRunKeyStore(controller: PultStateController): FirstRunKeyStore {
  const epoch = controller.getSessionEpoch();
  let store = stores.get(controller);
  if (!store || store.epoch !== epoch) {
    if (store) clearCreatedKeyMarker();
    store = {
      epoch,
      status: "idle",
      program: DEFAULT_CONNECT_PROGRAM,
      token: null,
      createdName: null,
      error: null,
    };
    stores.set(controller, store);
  }
  return store;
}

/** Подписка на изменения памяти ключа: переживает размонтирование экрана. */
export function subscribeFirstRunKey(
  controller: PultStateController,
  listener: () => void,
): () => void {
  let set = listeners.get(controller);
  if (!set) {
    set = new Set();
    listeners.set(controller, set);
  }
  set.add(listener);
  return () => {
    set?.delete(listener);
  };
}

/**
 * Меняет память ключа и будит все смонтированные экраны шага. Если передан
 * `epoch` сессии, к которой относится патч, а сессия уже сменилась (выход,
 * 401, вход другим пользователем), патч отбрасывается и возвращается `false`:
 * ответ старого запроса не должен попасть в память новой сессии.
 */
export function updateFirstRunKey(
  controller: PultStateController,
  patch: Partial<FirstRunKeyStore>,
  epoch?: number,
): boolean {
  if (epoch !== undefined && epoch !== controller.getSessionEpoch()) return false;
  const store = firstRunKeyStore(controller);
  Object.assign(store, patch);
  for (const listener of listeners.get(controller) ?? []) listener();
  return true;
}

function hasCreatedKeyMarker(): boolean {
  try {
    return sessionStorage.getItem(MARKER_KEY) === "1";
  } catch {
    return false;
  }
}

export function markFirstRunKeyCreated(): void {
  try {
    sessionStorage.setItem(MARKER_KEY, "1");
  } catch {
    // хранилище может быть недоступно — тогда после перезагрузки просто
    // создадим новый ключ
  }
}

/** Перезагружена ли страница (Navigation Timing, с запасным legacy-полем). */
export function isReloadNavigation(): boolean {
  if (typeof performance === "undefined") return false;
  try {
    const entries =
      typeof performance.getEntriesByType === "function"
        ? (performance.getEntriesByType("navigation") as PerformanceNavigationTiming[])
        : [];
    const type = entries[0]?.type;
    if (type) return type === "reload";
    const legacy = (performance as unknown as { navigation?: { type?: number } }).navigation;
    return legacy?.type === 1;
  } catch {
    return false;
  }
}

/** После перезагрузки старый ключ не восстановить — просим показать новый. */
export function needsManualCommandAfterReload(): boolean {
  return isReloadNavigation() && hasCreatedKeyMarker();
}
