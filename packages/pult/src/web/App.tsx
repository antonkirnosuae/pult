// TAS-1352: оболочка веба Пульта. Виды и содержимое панелей делают соседние
// задачи — здесь шапка, маршрут вида, вход, загрузка состояния, живые линии и
// стек панелей; под виды оставлены пустые места.
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { Header, ViewSwitch, type ViewName } from "./Header";
import { InviteLinkScreen, LoginScreen, ReloginNotice, type LoginPhase } from "./Login";
import { LoadController, LoadProvider, LoadView } from "./load";
import {
  PanelHost,
  PanelProvider,
  usePanels,
  withoutPanelToken,
  type PanelSpec,
} from "./panels";
import { DatesView, isFirstRunState } from "./dates/Dates";
import {
  PultStateController,
  type PultSnapshot,
  type PultStateResponse,
} from "./state";
import { StrandMotionContext } from "./Strand";
import { CalendarView } from "./calendar/Calendar";
import { LinksView } from "./links/Links";
import { ResourcesView } from "./resources";
import { captureFlip, playFlip, resetFlip, type FlipSnapshot } from "./flip";
import { calendarMonthPath, parseCalendarMonth, type CalendarMonthParam } from "./calendar/model";
import { PultContext, usePult, type PultContextValue } from "./pultContext";
import {
  applyThemePreference,
  openSettingsPanel,
  readThemePreference,
  saveThemePreference,
  type ThemePreference,
} from "./settings";
import { type Locale } from "../i18n";
import { I18nProvider, initialLocale, resolveAppLocale, saveLocale } from "./i18n";

export { usePult } from "./pultContext";

export type RouteView = ViewName | "resources";

export const VIEW_STORAGE_KEY = "pult.view";
export const MOTION_STORAGE_KEY = "pult.motion";

export function pathForView(view: RouteView): string {
  if (view === "links") return "/links";
  if (view === "cal") return "/calendar";
  if (view === "load") return "/load";
  if (view === "resources") return "/resources";
  return "/";
}

const CALENDAR_MONTH_PATH = /^\/calendar\/\d{4}-(0[1-9]|1[0-2])$/;
const INVITE_PATH = /^\/invite\/([^/]+)$/;

/** Код из адреса `/invite/<код>` (декодированный) или null. */
export function parseInviteCode(pathname: string): string | null {
  const match = INVITE_PATH.exec(pathname);
  if (!match) return null;
  try {
    return decodeURIComponent(match[1]!);
  } catch {
    return match[1]!;
  }
}

export function parseViewPath(pathname: string): RouteView | null {
  if (pathname === "/" || pathname === "") return "time";
  if (pathname === "/links") return "links";
  if (pathname === "/calendar" || CALENDAR_MONTH_PATH.test(pathname)) return "cal";
  if (pathname === "/load") return "load";
  if (pathname === "/resources") return "resources";
  return null;
}

export function readSavedView(): ViewName {
  try {
    const value = localStorage.getItem(VIEW_STORAGE_KEY);
    if (value === "time" || value === "links" || value === "cal" || value === "load") {
      return value;
    }
  } catch {
    // localStorage может быть недоступен
  }
  return "time";
}

function saveView(view: ViewName): void {
  try {
    localStorage.setItem(VIEW_STORAGE_KEY, view);
  } catch {
    // личная привычка: если хранилище закрыто, просто не запоминаем
  }
}

function readMotion(): boolean {
  try {
    const value = localStorage.getItem(MOTION_STORAGE_KEY);
    if (value === "0" || value === "off" || value === "false") return false;
  } catch {
    // по умолчанию живой фон включён
  }
  return true;
}

function saveMotion(value: boolean): void {
  try {
    localStorage.setItem(MOTION_STORAGE_KEY, value ? "1" : "0");
  } catch {
    // не критично
  }
}

export function loginPhaseFromSearch(search: string): LoginPhase {
  const params = new URLSearchParams(search);
  const why = params.get("why");
  if (why === "wrong") return "wrong";
  if (why === "invite") return "invite";
  if (why === "old") return "old";
  if (why === "off") return "off";
  if (params.get("check") === "1") return "check";
  return "in";
}

function useViewport(): { width: number; height: number } {
  const read = () => ({
    width: typeof window === "undefined" ? 1440 : window.innerWidth,
    height: typeof window === "undefined" ? 900 : window.innerHeight,
  });
  const [size, setSize] = useState(read);
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onResize = () => setSize(read());
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);
  return size;
}

function usePultController(enabled: boolean): {
  controller: PultStateController;
  snapshot: PultSnapshot;
} {
  const [controller] = useState(() => new PultStateController());
  const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
  useEffect(() => {
    if (!enabled) return;
    controller.start();
    return () => controller.stop();
  }, [controller, enabled]);
  return { controller, snapshot };
}

function useRoute(): {
  view: RouteView;
  pathname: string;
  search: string;
  lastView: ViewName;
  goToView: (view: RouteView, replace?: boolean) => void;
  navigatePath: (target: string, replace?: boolean) => void;
} {
  const lastViewRef = useRef<ViewName>("time");
  const initial = useMemo(() => {
    if (typeof window === "undefined") {
      return { view: "time" as RouteView, pathname: "/", search: "" };
    }
    const pathname = window.location.pathname;
    const search = window.location.search;
    if (pathname === "/login") {
      return { view: readSavedView(), pathname, search };
    }
    if (parseInviteCode(pathname) !== null) {
      return { view: "time" as RouteView, pathname, search };
    }
    const direct = parseViewPath(pathname);
    if (direct && direct !== "time") {
      if (direct !== "resources") {
        saveView(direct);
        lastViewRef.current = direct;
      }
      return { view: direct, pathname, search };
    }
    const saved = readSavedView();
    if (direct === "time" && saved !== "time") {
      lastViewRef.current = saved;
      const target = pathForView(saved);
      try {
        window.history.replaceState(withoutPanelToken(window.history.state), "", target);
      } catch {
        // history может быть недоступна в тестовом окружении
      }
      return { view: saved, pathname: target, search };
    }
    if (!direct) {
      lastViewRef.current = saved;
      const target = pathForView(saved);
      try {
        window.history.replaceState(withoutPanelToken(window.history.state), "", target);
      } catch {
        // ignore
      }
      return { view: saved, pathname: target, search };
    }
    return { view: "time" as RouteView, pathname, search };
  }, []);

  const [view, setView] = useState<RouteView>(initial.view);
  const [location, setLocation] = useState({
    pathname: initial.pathname,
    search: initial.search,
  });
  const viewRef = useRef(view);
  viewRef.current = view;

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onPopState = () => {
      const pathname = window.location.pathname;
      const search = window.location.search;
      setLocation({ pathname, search });
      if (pathname === "/login" || parseInviteCode(pathname) !== null) return;
      const direct = parseViewPath(pathname);
      if (direct) {
        if (direct !== "resources") {
          saveView(direct);
          lastViewRef.current = direct;
        }
        setView(direct);
      }
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  const goToView = useCallback((next: RouteView, replace = false) => {
    if (next === viewRef.current) return;
    if (next !== "resources") {
      saveView(next);
      lastViewRef.current = next;
    }
    const target = pathForView(next);
    if (typeof window !== "undefined") {
      try {
        const state = withoutPanelToken(window.history.state);
        if (replace) window.history.replaceState(state, "", target);
        else window.history.pushState(state, "", target);
      } catch {
        // ignore
      }
      setLocation({ pathname: target, search: window.location.search });
    }
    setView(next);
  }, []);

  const navigatePath = useCallback((target: string, replace = false) => {
    let pathname = target;
    let search = "";
    if (typeof window !== "undefined") {
      try {
        const url = new URL(target, window.location.origin);
        pathname = url.pathname;
        search = url.search;
        const state = withoutPanelToken(window.history.state);
        if (replace) window.history.replaceState(state, "", target);
        else window.history.pushState(state, "", target);
      } catch {
        // history может быть недоступна в тестовом окружении
      }
    }
    setLocation({ pathname, search });
    const direct = parseViewPath(pathname);
    if (direct) {
      if (direct !== "resources") {
        saveView(direct);
        lastViewRef.current = direct;
      }
      setView(direct);
    }
  }, []);

  return {
    view,
    pathname: location.pathname,
    search: location.search,
    lastView: lastViewRef.current,
    goToView,
    navigatePath,
  };
}

function ViewSlot({
  view,
  pathname,
  compact,
  offlineSince,
  onCalendarMonth,
  onBackFromResources,
}: {
  view: RouteView;
  pathname: string;
  compact: boolean;
  offlineSince: number | null;
  onCalendarMonth: (month: CalendarMonthParam | null) => void;
  onBackFromResources: () => void;
}) {
  const { state, controller, phone, openPanel } = usePult();
  const onRefresh = useCallback(() => controller.load(), [controller]);
  if (view === "time") {
    return (
      <DatesView
        state={state}
        phone={phone}
        compact={compact}
        openPanel={openPanel}
        onRefresh={onRefresh}
      />
    );
  }
  if (view === "links") {
    return <LinksView state={state} phone={phone} compact={compact} openPanel={openPanel} />;
  }
  if (view === "cal") {
    return (
      <CalendarView
        state={state}
        phone={phone}
        compact={compact}
        month={parseCalendarMonth(pathname)}
        onMonthChange={onCalendarMonth}
        openPanel={openPanel}
      />
    );
  }
  if (view === "load") {
    return <LoadView state={state} phone={phone} compact={compact} openPanel={openPanel} />;
  }
  if (view === "resources") {
    return (
      <ResourcesView
        state={state}
        phone={phone}
        offlineSince={offlineSince}
        onBack={onBackFromResources}
      />
    );
  }
  return <div className="view-slot" data-view={view} />;
}

function Shell({
  controller,
  snapshot,
  phone,
  motion,
  setMotion,
  theme,
  setTheme,
  view,
  lastView,
  goToView,
  pathname,
  onCalendarMonth,
}: {
  controller: PultStateController;
  snapshot: PultSnapshot;
  phone: boolean;
  motion: boolean;
  setMotion: (value: boolean) => void;
  theme: ThemePreference;
  setTheme: (value: ThemePreference) => void;
  view: RouteView;
  lastView: ViewName;
  goToView: (view: RouteView) => void;
  pathname: string;
  onCalendarMonth: (month: CalendarMonthParam | null) => void;
}) {
  const panels = usePanels();
  const state = snapshot.data;
  const loadController = useMemo(
    () =>
      new LoadController({
        fetchImpl: (input, init) => controller.request(input, init),
      }),
    [controller],
  );
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const prevViewRef = useRef<RouteView>(view);
  const pendingFlipRef = useRef<FlipSnapshot | null>(null);
  if (view !== prevViewRef.current) {
    pendingFlipRef.current = captureFlip(scrollRef.current);
    prevViewRef.current = view;
  }
  useLayoutEffect(() => {
    const previous = pendingFlipRef.current;
    pendingFlipRef.current = null;
    const scroll = scrollRef.current;
    if (scroll) scroll.scrollTop = 0;
    if (previous) playFlip(scroll, previous);
  }, [view]);
  useEffect(() => () => resetFlip(), []);
  if (!state) return null;

  const contextValue: PultContextValue = {
    state,
    controller,
    phone,
    motion,
    setMotion,
    openPanel: panels.openPanel,
    closePanel: panels.closePanel,
  };

  const compact = !phone && panels.stack.length > 0;
  // Первый запуск: шапка как в макете — без счёта, видов и поиска на
  // телефоне, но с настройками. Обычные экраны рисуют полную шапку.
  const firstRun = view === "time" && isFirstRunState(state);
  return (
    <LoadProvider controller={loadController}>
      <PultContext.Provider value={contextValue}>
        <StrandMotionContext.Provider value={motion}>
          <div
            ref={scrollRef}
            className={`scroll ${view === "resources" ? "all" : `main ${view}`} ${compact ? "compact" : ""} ${firstRun ? "first-run" : ""}`}
            {...(phone && panels.stack.length > 0 ? { inert: true } : {})}
          >
            {view === "resources" ? null : (
              <Header
                state={state}
                view={view}
                phone={phone}
                offlineSince={snapshot.offlineSince}
                firstRun={firstRun}
                onView={(next) => goToView(next)}
                onResources={() => goToView("resources")}
                onSettings={() =>
                  openSettingsPanel({
                    controller,
                    openPanel: panels.openPanel,
                    phone,
                    initialState: state,
                    motion,
                    setMotion,
                    theme,
                    setTheme,
                  })
                }
              />
            )}
            <ViewSlot
              view={view}
              pathname={pathname}
              compact={compact}
              offlineSince={snapshot.offlineSince}
              onCalendarMonth={onCalendarMonth}
              onBackFromResources={() => goToView(lastView)}
            />
          </div>
          {phone && view !== "resources" && !firstRun ? (
            <nav
              className="dock"
              {...(panels.stack.length > 0 ? { inert: true } : {})}
            >
              <ViewSwitch view={view} onView={(next) => goToView(next)} />
            </nav>
          ) : null}
          <PanelHost />
        </StrandMotionContext.Provider>
      </PultContext.Provider>
    </LoadProvider>
  );
}

function AppContent({
  width,
  height,
  phone,
}: {
  width: number;
  height: number;
  phone: boolean;
}) {
  const panels = usePanels();
  const { closeAll } = panels;
  const { view, pathname, search, lastView, goToView, navigatePath } = useRoute();
  const inviteCode = parseInviteCode(pathname);
  const { controller, snapshot } = usePultController(inviteCode === null);
  const [motion, setMotionState] = useState(readMotion);
  const [theme, setThemeState] = useState<ThemePreference>(() => readThemePreference());
  const initialLocaleRef = useRef<Locale>(initialLocale());
  const locale: Locale = snapshot.data
    ? resolveAppLocale(snapshot.data.settings.locale ?? null)
    : initialLocaleRef.current;
  const [loginOverride, setLoginOverride] = useState<LoginPhase | null>(null);
  const loginTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const setMotion = useCallback((value: boolean) => {
    setMotionState(value);
    saveMotion(value);
  }, []);

  const setTheme = useCallback((value: ThemePreference) => {
    setThemeState(value);
    saveThemePreference(value);
  }, []);

  useEffect(() => {
    initialLocaleRef.current = locale;
    saveLocale(locale);
  }, [locale]);

  // Тема применяется до первой отрисовки React (инлайн-скрипт index.html уже
  // поставил data-theme до загрузки бандла), а «как в системе» слушает смену
  // системной темы.
  useLayoutEffect(() => {
    if (typeof window === "undefined") return;
    const media =
      typeof window.matchMedia === "function"
        ? window.matchMedia("(prefers-color-scheme: dark)")
        : null;
    applyThemePreference(theme, document, media?.matches ?? false);
    if (theme !== "sys" || !media) return;
    const onChange = () => applyThemePreference(theme, document, media.matches);
    if (typeof media.addEventListener === "function") {
      media.addEventListener("change", onChange);
      return () => media.removeEventListener("change", onChange);
    }
    if (typeof media.addListener === "function") {
      media.addListener(onChange);
      return () => media.removeListener(onChange);
    }
    return undefined;
  }, [theme]);

  // Переход по виду при открытой панели закрывает её и заменяет запись
  // истории панели, а не плодит запись с тем же токеном: закрытие панели
  // не должно откатывать выбранный вид.
  const navigate = useCallback(
    (next: RouteView) => {
      if (next === view) return;
      const hadPanels = panels.stack.length > 0;
      if (hadPanels && !closeAll()) return;
      goToView(next, hadPanels);
    },
    [closeAll, goToView, panels.stack.length, view],
  );

  const onCalendarMonth = useCallback(
    (next: CalendarMonthParam | null) => {
      const target = next ? calendarMonthPath(next.year, next.month) : "/calendar";
      if (typeof window !== "undefined" && window.location.pathname === target) return;
      navigatePath(target);
    },
    [navigatePath],
  );

  useEffect(
    () => () => {
      if (loginTimerRef.current !== null) clearTimeout(loginTimerRef.current);
    },
    [],
  );

  useEffect(() => {
    setLoginOverride(null);
  }, [pathname, search]);

  const onLogin = useCallback(() => {
    if (loginOverride === "check") return;
    setLoginOverride("check");
    if (loginTimerRef.current !== null) clearTimeout(loginTimerRef.current);
    loginTimerRef.current = setTimeout(() => {
      loginTimerRef.current = null;
      if (typeof window !== "undefined") window.location.assign("/auth/login");
    }, 150);
  }, [loginOverride]);

  const loginScreen = pathname === "/login";
  const loginPhase: LoginPhase = loginOverride
    ? loginOverride
    : loginScreen
      ? loginPhaseFromSearch(search)
      : snapshot.phase === "loading"
        ? "check"
        : snapshot.phase === "login"
          ? "in"
          : snapshot.phase === "offline"
            ? "off"
            : "in";
  // 401 посреди правки: изменённую форму не выбрасываем — страница остаётся,
  // вход предлагаем поверх и в новой вкладке: переход в этой же стёр бы
  // введённое. Вернулись после входа — опрос оживит страницу вместе с формой.
  const overlayLogin =
    !loginScreen &&
    snapshot.phase === "login" &&
    snapshot.data !== null &&
    (panels.hasDirtyChanges() || controller.hasPageInput());
  const showLogin =
    !overlayLogin &&
    (loginScreen ||
      snapshot.phase === "loading" ||
      snapshot.phase === "login" ||
      snapshot.phase === "offline");

  return (
    <I18nProvider locale={locale}>
      <StrandMotionContext.Provider value={motion}>
        <div data-board className={`board ${phone ? "phone" : "desktop"}`}>
          <div className="host">
          {inviteCode !== null ? (
            <InviteLinkScreen
              key={inviteCode}
              code={inviteCode}
              phone={phone}
              width={width}
              height={height}
            />
          ) : showLogin ? (
            <LoginScreen
              phase={loginPhase}
              phone={phone}
              width={width}
              height={height}
              onLogin={onLogin}
            />
          ) : (
            <>
              <Shell
                controller={controller}
                snapshot={snapshot}
                phone={phone}
                motion={motion}
                setMotion={setMotion}
                theme={theme}
                setTheme={setTheme}
                view={view}
                lastView={lastView}
                goToView={navigate}
                pathname={pathname}
                onCalendarMonth={onCalendarMonth}
              />
              {overlayLogin ? (
                <ReloginNotice />
              ) : null}
            </>
          )}
          </div>
        </div>
      </StrandMotionContext.Provider>
    </I18nProvider>
  );
}

export function App() {
  const { width, height } = useViewport();
  const phone = width <= 700;
  return (
    <PanelProvider phone={phone}>
      <AppContent width={width} height={height} phone={phone} />
    </PanelProvider>
  );
}
