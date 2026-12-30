// TAS-1352: Panel — на десктопе дровер сбоку, на телефоне шторка снизу.
// Стек панелей живёт в истории браузера: вторая шторка поверх первой,
// закрытие смахиванием/Esc/кнопкой/«назад» по одной, фокус внутри и возврат
// на элемент, который открыл панель.
import {
  createContext,
  Fragment,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { Icon } from "./icons";
import { useT } from "./i18n";

export type PanelSpec = {
  /** Класс-модификатор, например "edit" для шторки правки. */
  variant?: string;
  title: string;
  sub?: string;
  content?: ReactNode;
  footer?: ReactNode;
  ariaLabel?: string;
  /** На телефоне закрыть нижние шторки, пока открыта эта (как в макете k1-m). */
  cover?: boolean;
  /** Спрашивает/отменяет закрытие (несохранённые правки) до анимации. */
  beforeClose?: () => boolean;
  /** Есть ли несохранённые изменения — без вопроса человеку. */
  isDirty?: () => boolean;
};

export type PanelOpenOptions = {
  /** Клик со страницы: заменить весь стек одной новой панелью. */
  replace?: boolean;
};

type PanelEntry = {
  token: number;
  spec: PanelSpec;
  returnFocus: HTMLElement | null;
  returnFocusId: string | null;
};

type PanelsContextValue = {
  stack: PanelEntry[];
  phone: boolean;
  closingToken: number | null;
  openPanel: (spec: PanelSpec, options?: PanelOpenOptions) => void;
  /** Обновить заголовок/футер уже открытой панели, не меняя стек. */
  updatePanel: (token: number, patch: Partial<PanelSpec>) => void;
  closePanel: (token?: number) => void;
  closeAll: () => boolean;
  hasDirtyChanges: () => boolean;
};

const PanelsContext = createContext<PanelsContextValue | null>(null);
const PanelTokenContext = createContext<number | null>(null);

/** Токен панели, внутри которой отрисована форма: по нему закрывается своя. */
export function usePanelToken(): number | null {
  return useContext(PanelTokenContext);
}

// TAS-1352: запись истории вида не должна тащить токен панели — иначе
// закрытие панели через history.back() откатит уже выбранный вид.
export function withoutPanelToken(state: unknown): unknown {
  if (!state || typeof state !== "object") return state;
  const next = { ...(state as Record<string, unknown>) };
  delete next.pultPanel;
  return next;
}

export function usePanels(): PanelsContextValue {
  const value = useContext(PanelsContext);
  if (!value) throw new Error("usePanels outside PanelProvider");
  return value;
}

/** Как usePanels, но вне PanelProvider возвращает null (для тестов/харнессов). */
export function usePanelsOptional(): PanelsContextValue | null {
  return useContext(PanelsContext);
}

/** Обновить текущую панель, если она есть; вне PanelProvider — тихий no-op. */
export function usePanelUpdater(): (patch: Partial<PanelSpec>) => void {
  const value = useContext(PanelsContext);
  const token = useContext(PanelTokenContext);
  const valueRef = useRef(value);
  const tokenRef = useRef(token);
  valueRef.current = value;
  tokenRef.current = token;
  return useCallback((patch: Partial<PanelSpec>) => {
    const current = valueRef.current;
    const currentToken = tokenRef.current;
    if (current && currentToken !== null) current.updatePanel(currentToken, patch);
  }, []);
}

function reducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function allowClosingTo(entries: PanelEntry[], target: number): boolean {
  for (let index = entries.length - 1; index >= target; index -= 1) {
    const entry = entries[index]!;
    if (entry.spec.beforeClose && !entry.spec.beforeClose()) return false;
  }
  return true;
}

function restoreHistoryToTop(entries: PanelEntry[]): void {
  const top = entries[entries.length - 1];
  if (!top || typeof history === "undefined") return;
  try {
    history.pushState({ ...(history.state ?? {}), pultPanel: top.token }, "");
  } catch {
    // history может быть недоступна в тестовом окружении
  }
}

function focusElement(element: HTMLElement | null): void {
  if (!element || !element.isConnected) return;
  try {
    element.focus({ preventScroll: true });
  } catch {
    element.focus();
  }
}

// TAS-1352: повторный клик/тап по тому же триггеру не открывает ту же панель
// второй раз поверх уже открытой.
function samePanel(a: PanelSpec, b: PanelSpec): boolean {
  return (
    a.title === b.title &&
    a.sub === b.sub &&
    a.variant === b.variant &&
    a.ariaLabel === b.ariaLabel
  );
}

export function PanelProvider({
  phone,
  children,
}: {
  phone: boolean;
  children: ReactNode;
}) {
  const [stack, setStackState] = useState<PanelEntry[]>([]);
  const [closingToken, setClosingToken] = useState<number | null>(null);
  const stackRef = useRef<PanelEntry[]>([]);
  const tokenRef = useRef(0);
  const closingRef = useRef<number | null>(null);
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const popTargetRef = useRef<number | null>(null);
  const requestCloseRef = useRef<(source: "ui" | "pop") => void>(() => {});
  const requestPopCloseRef = useRef<(target: number) => void>(() => {});
  const pendingFocusRef = useRef<(() => void) | null>(null);
  const previousCountRef = useRef(0);
  const previousTopTokenRef = useRef<number | null>(null);
  const historyRewriteRef = useRef<{ entries: PanelEntry[] } | null>(null);

  const setStack = useCallback((next: PanelEntry[]) => {
    stackRef.current = next;
    setStackState(next);
  }, []);

  const finishHistoryRewrite = useCallback(() => {
    const pending = historyRewriteRef.current;
    if (!pending) return;
    historyRewriteRef.current = null;
    if (typeof history === "undefined") return;
    for (const entry of pending.entries) {
      try {
        history.pushState({ ...(history.state ?? {}), pultPanel: entry.token }, "");
      } catch {
        // history может быть недоступна в тестовом окружении
      }
    }
  }, []);

  const startHistoryRewrite = useCallback(
    (entries: PanelEntry[], oldCount: number) => {
      if (typeof history === "undefined") return;
      if (oldCount <= 0) {
        for (const entry of entries) {
          history.pushState({ ...(history.state ?? {}), pultPanel: entry.token }, "");
        }
        return;
      }
      historyRewriteRef.current = { entries };
      try {
        history.go(-oldCount);
      } catch {
        finishHistoryRewrite();
      }
    },
    [finishHistoryRewrite],
  );

  const finalizeClose = useCallback(
    (token: number, consumeHistory: boolean) => {
      if (closeTimerRef.current !== null) {
        clearTimeout(closeTimerRef.current);
        closeTimerRef.current = null;
      }
      closingRef.current = null;
      setClosingToken(null);
      const current = stackRef.current;
      const index = current.findIndex((entry) => entry.token === token);
      if (index < 0) return;
      const entry = current[index]!;
      const isTop = index === current.length - 1;
      // Закрывается именно панель формы по её token: если поверх успели
      // открыть другую, нижняя уходит, верхняя остаётся.
      const next = current.filter((item) => item.token !== token);
      setStack(next);
      if (consumeHistory && typeof history !== "undefined") {
        if ((history.state as { pultPanel?: number } | null)?.pultPanel === token) {
          try {
            history.back();
          } catch {
            // ignore
          }
        } else if (!isTop) {
          startHistoryRewrite(next, current.length);
        }
      }
      if (isTop) {
        // Возвращаем фокус на место после коммита: если нижняя панель была
        // inert или перемонтировалась, синхронный focus() браузер бы отверг.
        pendingFocusRef.current = () => {
          if (entry.returnFocus && entry.returnFocus.isConnected) {
            focusElement(entry.returnFocus);
            return;
          }
          if (entry.returnFocusId) {
            const byId = document.getElementById(entry.returnFocusId);
            if (byId) {
              focusElement(byId);
              return;
            }
          }
          if (next.length > 0) {
            const remaining = document.querySelector<HTMLElement>(
              `[data-pult-panel="${next[next.length - 1]!.token}"]`,
            );
            focusElement(remaining);
          }
        };
      }
      // Пока шла анимация, история могла откатиться ещё на одну запись —
      // доводим стек до её состояния, а не теряем этот popstate.
      const target = popTargetRef.current;
      if (target !== null) {
        if (next.length > target) {
          requestPopCloseRef.current(target);
        } else {
          popTargetRef.current = null;
        }
      }
    },
    [setStack, startHistoryRewrite],
  );

  const requestPopClose = useCallback(
    (target: number) => {
      if (closingRef.current !== null) {
        popTargetRef.current = target;
        return;
      }
      const current = stackRef.current;
      if (current.length <= target) {
        popTargetRef.current = null;
        return;
      }
      popTargetRef.current = target;
      const top = current[current.length - 1]!;
      const finish = () => finalizeClose(top.token, false);
      if (reducedMotion()) {
        finish();
        return;
      }
      closingRef.current = top.token;
      setClosingToken(top.token);
      closeTimerRef.current = setTimeout(() => {
        closeTimerRef.current = null;
        finish();
      }, 190);
    },
    [finalizeClose],
  );
  requestPopCloseRef.current = requestPopClose;

  const requestCloseToken = useCallback(
    (token: number, source: "ui" | "pop") => {
      if (closingRef.current !== null) return;
      const current = stackRef.current;
      const entry = current.find((item) => item.token === token);
      if (!entry) return;
      if (entry.spec.beforeClose && !entry.spec.beforeClose()) return;
      const finish = () => finalizeClose(token, source === "ui");
      if (reducedMotion()) {
        finish();
        return;
      }
      closingRef.current = token;
      setClosingToken(token);
      closeTimerRef.current = setTimeout(() => {
        closeTimerRef.current = null;
        finish();
      }, 190);
    },
    [finalizeClose],
  );

  const requestCloseTop = useCallback(
    (source: "ui" | "pop") => {
      const current = stackRef.current;
      const top = current[current.length - 1];
      if (!top) return;
      requestCloseToken(top.token, source);
    },
    [requestCloseToken],
  );
  requestCloseRef.current = requestCloseTop;

  const openPanel = useCallback(
    (spec: PanelSpec, options: PanelOpenOptions = {}) => {
      if (closingRef.current !== null) return;
      const current = stackRef.current;
      const existingIndex = current.findIndex((entry) => samePanel(entry.spec, spec));
      if (existingIndex >= 0) {
        if (existingIndex === current.length - 1) return;
        // Клик по строке страницы, чья панель уже открыта ниже, возвращает
        // к ней, а не плодит дубль.
        if (!options.replace) return;
        if (!allowClosingTo(current, existingIndex + 1)) return;
        const removed = current.slice(existingIndex + 1);
        const next = current.slice(0, existingIndex + 1);
        setStack(next);
        if (removed.length > 0 && typeof history !== "undefined") {
          try {
            history.go(-removed.length);
          } catch {
            // history может быть недоступна в тестовом окружении
          }
        }
        return;
      }
      if (options.replace && !allowClosingTo(current, 0)) return;
      const token = ++tokenRef.current;
      const active = typeof document !== "undefined" ? document.activeElement : null;
      const returnFocus = active instanceof HTMLElement ? active : null;
      const returnFocusId = returnFocus?.id || null;
      const entry: PanelEntry = { token, spec, returnFocus, returnFocusId };
      if (options.replace && current.length > 0) {
        setStack([entry]);
        if (typeof history !== "undefined") {
          if (current.length === 1) {
            try {
              history.replaceState({ ...(history.state ?? {}), pultPanel: token }, "");
            } catch {
              // history может быть недоступна в тестовом окружении
            }
          } else {
            startHistoryRewrite([entry], current.length);
          }
        }
        return;
      }
      const next = [...current, entry];
      setStack(next);
      if (typeof history !== "undefined") {
        try {
          history.pushState({ ...(history.state ?? {}), pultPanel: token }, "");
        } catch {
          // history может быть недоступна в тестовом окружении
        }
      }
    },
    [setStack, startHistoryRewrite],
  );

  const closePanel = useCallback(
    (token?: number) => {
      if (token === undefined) {
        requestCloseTop("ui");
        return;
      }
      requestCloseToken(token, "ui");
    },
    [requestCloseToken, requestCloseTop],
  );

  const updatePanel = useCallback(
    (token: number, patch: Partial<PanelSpec>) => {
      const current = stackRef.current;
      if (!current.some((entry) => entry.token === token)) return;
      const next = current.map((entry) =>
        entry.token === token ? { ...entry, spec: { ...entry.spec, ...patch } } : entry,
      );
      setStack(next);
    },
    [setStack],
  );

  const closeAll = useCallback(() => {
    if (stackRef.current.length === 0) return false;
    for (let index = stackRef.current.length - 1; index >= 0; index -= 1) {
      const entry = stackRef.current[index]!;
      if (entry.spec.beforeClose && !entry.spec.beforeClose()) return false;
    }
    if (closeTimerRef.current !== null) {
      clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
    closingRef.current = null;
    setClosingToken(null);
    popTargetRef.current = null;
    pendingFocusRef.current = null;
    setStack([]);
    return true;
  }, [setStack]);

  const hasDirtyChanges = useCallback(
    () => stackRef.current.some((entry) => entry.spec.isDirty?.() === true),
    [],
  );

  // После перезагрузки страницы стек пуст: токен панели в history.state
  // остался от прошлой жизни и не должен съесть первый же history.back().
  useEffect(() => {
    if (typeof history === "undefined") return;
    const state = history.state as { pultPanel?: number } | null;
    if (!state || typeof state !== "object" || !("pultPanel" in state)) return;
    try {
      history.replaceState(withoutPanelToken(state), "");
    } catch {
      // history может быть недоступна в тестовом окружении
    }
  }, []);

  // «Назад» браузера закрывает по одной панели. Цель — сколько панелей
  // должно остаться по записи истории; второй быстрый «назад» не теряется,
  // а закрывает следующую панель после текущей анимации.
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onPopState = (event: PopStateEvent) => {
      if (historyRewriteRef.current) {
        const pendingState = event.state as { pultPanel?: number } | null;
        if (
          pendingState &&
          pendingState.pultPanel !== undefined &&
          pendingState.pultPanel !== null
        ) {
          try {
            history.back();
          } catch {
            finishHistoryRewrite();
          }
          return;
        }
        finishHistoryRewrite();
        return;
      }
      const current = stackRef.current;
      const state = event.state as { pultPanel?: number } | null;
      const token = state?.pultPanel;
      if (token !== undefined && token !== null) {
        const index = current.findIndex((entry) => entry.token === token);
        if (index < 0 || token === closingRef.current) {
          // «Вперёд» на уже закрытую (или закрывающуюся) панель: история ушла
          // вперёд стека — возвращаем её на запись текущей панели или базы,
          // иначе следующий «назад» не закроет оставшуюся панель.
          history.back();
          return;
        }
        const target = index + 1;
        if (target >= current.length) return;
        if (!allowClosingTo(current, target)) {
          restoreHistoryToTop(current);
          return;
        }
        requestPopCloseRef.current(target);
        return;
      }
      if (current.length === 0) return;
      if (!allowClosingTo(current, 0)) {
        restoreHistoryToTop(current);
        return;
      }
      requestPopCloseRef.current(0);
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, [finishHistoryRewrite]);

  // Esc закрывает верхнюю панель; Tab не выпускает фокус наружу.
  useEffect(() => {
    if (typeof document === "undefined") return;
    const onKeyDown = (event: KeyboardEvent) => {
      const current = stackRef.current;
      if (current.length === 0) return;
      if (event.key === "Escape") {
        event.preventDefault();
        requestCloseRef.current("ui");
        return;
      }
      if (event.key !== "Tab") return;
      const top = current[current.length - 1]!;
      const box = document.querySelector<HTMLElement>(`[data-pult-panel="${top.token}"]`);
      if (!box) return;
      const focusables = Array.from(
        box.querySelectorAll<HTMLElement>(
          'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])',
        ),
      ).filter((element) => element.tabIndex !== -1 && !element.hasAttribute("disabled"));
      if (focusables.length === 0) {
        event.preventDefault();
        focusElement(box);
        return;
      }
      // Ссылка входа из плашки «Сессия закончилась» лежит вне панели, но с
      // клавиатуры до неё нужно дойти: она последняя в круге.
      const relogin = document.querySelector<HTMLElement>("[data-relogin]");
      const first = focusables[0]!;
      const last = relogin ?? focusables[focusables.length - 1]!;
      const active = document.activeElement;
      if (relogin && !event.shiftKey && active === focusables[focusables.length - 1]) {
        event.preventDefault();
        focusElement(relogin);
        return;
      }
      if (relogin && event.shiftKey && active === relogin) {
        event.preventDefault();
        focusElement(focusables[focusables.length - 1]!);
        return;
      }
      if (event.shiftKey) {
        if (active === first || active === box || !box.contains(active)) {
          event.preventDefault();
          focusElement(last);
        }
      } else if (active === last || !box.contains(active)) {
        event.preventDefault();
        focusElement(first);
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, []);

  // Новая или заменившая стек панель забирает фокус внутрь себя.
  useEffect(() => {
    const count = stack.length;
    const top = stack[count - 1];
    const openedOrReplaced =
      count > previousCountRef.current ||
      (top !== undefined && top.token !== previousTopTokenRef.current);
    if (top && openedOrReplaced) {
      const box = document.querySelector<HTMLElement>(`[data-pult-panel="${top.token}"]`);
      // Поле, которое панель сама сфокусировала при открытии (например,
      // «Расход в день» у баланса), не перебиваем фокусом на контейнер.
      if (box && !box.contains(document.activeElement)) focusElement(box);
    }
    previousCountRef.current = count;
    previousTopTokenRef.current = top?.token ?? null;
  }, [stack]);

  // Возврат фокуса после закрытия — после коммита стека, чтобы нижняя панель
  // уже потеряла inert и её кнопки снова принимали фокус.
  useEffect(() => {
    const restore = pendingFocusRef.current;
    if (!restore) return;
    pendingFocusRef.current = null;
    restore();
  }, [stack]);

  useEffect(
    () => () => {
      if (closeTimerRef.current !== null) clearTimeout(closeTimerRef.current);
    },
    [],
  );

  const value: PanelsContextValue = {
    stack,
    phone,
    closingToken,
    openPanel,
    updatePanel,
    closePanel,
    closeAll,
    hasDirtyChanges,
  };

  return <PanelsContext.Provider value={value}>{children}</PanelsContext.Provider>;
}

export function PanelHost() {
  const { stack, phone, closingToken, closePanel } = usePanels();
  const t = useT();
  const dragRef = useRef<{
    pointerId: number;
    y0: number;
    dy: number;
    sheet: HTMLElement;
  } | null>(null);
  const lastOpenAtRef = useRef(0);
  const previousCountRef = useRef(0);

  // Второй тап двойного нажатия по триггеру попадает уже в появившуюся шторку
  // или вуаль: не считаем его намеренным закрытием.
  useLayoutEffect(() => {
    if (stack.length > previousCountRef.current) lastOpenAtRef.current = Date.now();
    previousCountRef.current = stack.length;
  }, [stack.length]);

  if (stack.length === 0) return null;

  const onPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!phone) return;
    if (event.target instanceof Element && event.target.closest("button")) return;
    const target = event.target instanceof Element ? event.target : null;
    const handle = target?.closest(".grab, .shead");
    if (!handle) return;
    const sheet = handle.closest(".sheet") as HTMLElement | null;
    if (!sheet) return;
    dragRef.current = {
      pointerId: event.pointerId,
      y0: event.clientY,
      dy: 0,
      sheet,
    };
    try {
      (handle as HTMLElement).setPointerCapture(event.pointerId);
    } catch {
      // указатель мог быть уже отпущен
    }
  };

  const onPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    drag.dy = Math.max(0, event.clientY - drag.y0);
    drag.sheet.style.transform = `translateY(${drag.dy}px)`;
    drag.sheet.style.animation = "none";
  };

  const finishDrag = (event: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    dragRef.current = null;
    const shouldClose = drag.dy > 80;
    drag.sheet.style.transform = "";
    drag.sheet.style.animation = "";
    if (shouldClose) closePanel();
  };

  const coverBelow = phone && stack[stack.length - 1]?.spec.cover === true;

  const renderPanel = (entry: PanelEntry, index: number) => {
    const top = index === stack.length - 1;
    const spec = entry.spec;
    const closing = closingToken === entry.token;
    const hidden = !top && (!phone || coverBelow);
    const classes = [
      phone ? "sheet" : "panel",
      spec.variant ?? "",
      closing ? "out" : "in",
    ]
      .filter(Boolean)
      .join(" ");
    return (
      <div
        key={entry.token}
        className={classes}
        role="dialog"
        aria-modal={phone}
        aria-label={spec.ariaLabel ?? spec.title}
        tabIndex={-1}
        data-pult-panel={entry.token}
        hidden={hidden}
        {...(top ? {} : { inert: true })}
        onPointerDown={phone ? onPointerDown : undefined}
        onPointerMove={phone ? onPointerMove : undefined}
        onPointerUp={phone ? finishDrag : undefined}
        onPointerCancel={phone ? finishDrag : undefined}
      >
        <PanelTokenContext.Provider value={entry.token}>
          {phone ? <div className="grab" /> : null}
          <div className="shead">
            {stack.length > 1 ? (
              <button className="back" type="button" aria-label={t.common.back} onClick={() => closePanel()}>
                <Icon name="arrow-left" size={20} />
              </button>
            ) : null}
            <div>
              <h2>{spec.title}</h2>
              {spec.sub ? <p>{spec.sub}</p> : null}
            </div>
            {phone || stack.length === 1 ? (
              <button className="x" type="button" aria-label={t.common.close} onClick={() => closePanel()}>
                <Icon name="x" size={20} />
              </button>
            ) : null}
          </div>
          <div className="sbody">{spec.content ?? null}</div>
          {spec.footer ? <div className="sfoot">{spec.footer}</div> : null}
        </PanelTokenContext.Provider>
      </div>
    );
  };

  // Весь стек рисуется одним деревом и на телефоне, и на десктопе: так форма
  // не перемонтируется при смене ширины через порог 700 px.
  return (
    <>
      {stack.map((entry, index) => {
        const isFirst = index === 0;
        const isLast = index === stack.length - 1;
        const hiddenBelow = coverBelow && !isLast;
        const showVeil =
          phone && !hiddenBelow && (coverBelow ? isLast : isFirst || isLast);
        const veilClosing = closingToken === entry.token && stack.length === 1;
        return (
          <Fragment key={entry.token}>
            {showVeil ? (
              <div
                className={`veil ${veilClosing ? "out" : "in"}`}
                onClick={(event) => {
                  if (event.detail > 1 || Date.now() - lastOpenAtRef.current < 400) return;
                  closePanel();
                }}
              />
            ) : null}
            {renderPanel(entry, index)}
          </Fragment>
        );
      })}
    </>
  );
}
