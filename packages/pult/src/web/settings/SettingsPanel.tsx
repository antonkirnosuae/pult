// TAS-1358: панель настроек из шапки. Пороги, тревоги и чужие ресурсы живут
// на сервере (`PUT /api/settings`), тема и живой фон — в браузере. Сохраняется
// сразу, без кнопки: экран обновляется оптимистично, устаревшие ответы
// отбрасываются по номеру запроса, а ошибка возвращает подтверждённое сервером
// значение и говорит об этом человеку.
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import {
  daysLabel,
  settingsSchema,
  type AlertSettings,
  type Settings,
  type Thresholds,
} from "../../contract/index";
import { Icon } from "../icons";
import type { PanelOpenOptions, PanelSpec } from "../panels";
import type { PultStateController, PultStateResponse } from "../state";
import type { ThemePreference } from "./theme";

export type SettingsPatch = {
  thresholds?: Partial<Thresholds>;
  alerts?: Partial<AlertSettings>;
  showForeign?: boolean;
};

export type SettingsEnv = {
  controller: PultStateController;
  openPanel: (spec: PanelSpec, options?: PanelOpenOptions) => void;
  phone: boolean;
  initialState?: PultStateResponse | undefined;
  motion: boolean;
  setMotion: (value: boolean) => void;
  theme: ThemePreference;
  setTheme: (value: ThemePreference) => void;
};

const noopSubscribe = () => () => {};

const THRESHOLD_ROWS: ReadonlyArray<readonly [keyof Thresholds, string]> = [
  ["serverDays", "Серверы"],
  ["domainDays", "Домены"],
  ["otherDays", "Остальное"],
];

// Шестой вид — `site` из контракта/спеки; в макете на этом месте было
// предложение «Дублировать на почту», которого нет в схеме настроек.
const ALERT_ROWS: ReadonlyArray<readonly [keyof AlertSettings, string]> = [
  ["payment", "Оплата"],
  ["server", "Сервер не отвечает"],
  ["backup", "Копия не прошла"],
  ["disk", "Место на диске"],
  ["memory", "Память"],
  ["cpu", "Процессор"],
  ["modelLimit", "Лимит модели"],
  ["site", "Сайт не отвечает"],
];

const THEME_ROWS: ReadonlyArray<readonly [ThemePreference, string]> = [
  ["sys", "Как в системе"],
  ["light", "Светлая"],
  ["dark", "Тёмная"],
];

const SAVE_ERROR = "Не удалось сохранить настройки — вернули прежнее значение.";
// Предел снизу — из контракта (thresholdsSchema: .int().min(1)); потолка в
// контракте и на сервере нет, поэтому не подрезаем серверные значения.
const MIN_THRESHOLD = 1;
const NBSP = "\u00a0";

// Очередь и подтверждённое состояние сохранений живут выше экземпляра панели:
// панель закрывают и открывают заново, а незавершённый PUT прошлого экземпляра
// не должен ни обгоняться новым PUT, ни откатывать уже сохранённую новую
// настройку. Координатор привязан к контроллеру состояния и ревизии сессии
// (WeakMap — без утечек): после выхода и нового входа начинается чистый
// координатор, чужие ошибки и незавершённые запросы прошлой сессии не видны.
type SettingsSaveCoordinator = {
  epoch: number;
  seq: number;
  latestSeq: number;
  latestResponseSeq: number;
  pending: Set<number>;
  queue: Promise<void>;
  confirmed: Settings | null;
  batchFailed: boolean;
  error: string | null;
  listeners: Set<() => void>;
};

const coordinators = new WeakMap<PultStateController, SettingsSaveCoordinator>();

function coordinatorFor(controller: PultStateController): SettingsSaveCoordinator {
  const epoch = controller.getSessionEpoch();
  let coordinator = coordinators.get(controller);
  if (!coordinator || coordinator.epoch !== epoch) {
    coordinator = {
      epoch,
      seq: 0,
      latestSeq: 0,
      latestResponseSeq: 0,
      pending: new Set(),
      queue: Promise.resolve(),
      confirmed: null,
      batchFailed: false,
      error: null,
      listeners: new Set(),
    };
    coordinators.set(controller, coordinator);
  }
  return coordinator;
}

function setCoordinatorError(
  coordinator: SettingsSaveCoordinator,
  error: string | null,
): void {
  if (coordinator.error === error) return;
  coordinator.error = error;
  for (const listener of coordinator.listeners) listener();
}

function daysValue(days: number): string {
  return daysLabel(days).replace(" ", NBSP);
}

function validatePatch(patch: SettingsPatch): string | null {
  if (patch.thresholds) {
    for (const value of Object.values(patch.thresholds)) {
      if (typeof value !== "number" || !Number.isInteger(value) || value < MIN_THRESHOLD) {
        return `Порог должен быть целым числом не меньше ${MIN_THRESHOLD}.`;
      }
    }
  }
  if (patch.alerts) {
    for (const value of Object.values(patch.alerts)) {
      if (typeof value !== "boolean") return "Недопустимое значение тревоги.";
    }
  }
  if (patch.showForeign !== undefined && typeof patch.showForeign !== "boolean") {
    return "Недопустимое значение показа чужих ресурсов.";
  }
  return null;
}

function mergeSettings(current: Settings, patch: SettingsPatch): Settings {
  return settingsSchema.parse({
    thresholds: { ...current.thresholds, ...(patch.thresholds ?? {}) },
    alerts: { ...current.alerts, ...(patch.alerts ?? {}) },
    showForeign: patch.showForeign ?? current.showForeign,
  });
}

function parseServerSettings(payload: unknown, fallback: Settings): Settings | null {
  if (!payload || typeof payload !== "object") return null;
  const raw = payload as Record<string, unknown>;
  const full =
    typeof raw.thresholds === "object" &&
    raw.thresholds !== null &&
    typeof raw.alerts === "object" &&
    raw.alerts !== null &&
    typeof raw.showForeign === "boolean";
  if (full) {
    const parsed = settingsSchema.safeParse(payload);
    return parsed.success ? parsed.data : null;
  }
  // Частичный ответ (на случай старой ручки) докладываем к подтверждённому
  // состоянию, чтобы не потерять уже сохранённые поля.
  const merged = settingsSchema.safeParse({
    thresholds: {
      ...fallback.thresholds,
      ...(typeof raw.thresholds === "object" && raw.thresholds !== null
        ? (raw.thresholds as Partial<Thresholds>)
        : {}),
    },
    alerts: {
      ...fallback.alerts,
      ...(typeof raw.alerts === "object" && raw.alerts !== null
        ? (raw.alerts as Partial<AlertSettings>)
        : {}),
    },
    showForeign: typeof raw.showForeign === "boolean" ? raw.showForeign : fallback.showForeign,
  });
  return merged.success ? merged.data : null;
}

function errorReason(payload: unknown, status: number): string {
  if (payload && typeof payload === "object") {
    const object = payload as Record<string, unknown>;
    if (typeof object.error === "string" && object.error.trim()) return object.error;
    if (typeof object.message === "string" && object.message.trim()) return object.message;
  }
  return `сервер ответил ${status}`;
}

export function SettingsContent({
  controller,
  initialState,
  motion,
  setMotion,
  theme,
  setTheme,
}: Omit<SettingsEnv, "openPanel" | "phone">): ReactNode {
  const snapshot = useSyncExternalStore(
    controller.subscribe,
    controller.getSnapshot,
    controller.getSnapshot,
  );
  const state = snapshot.data ?? initialState ?? null;
  const settings = state?.settings ?? null;

  // Тема и живой фон — состояние браузера в оболочке App, а не сервера.
  // Держим их ещё и локально: панель живёт в стеке PanelProvider и не
  // пересоздаётся при обновлении пропсов оболочки, а переключатель должен
  // сразу показать новое положение и не залипнуть на старом значении.
  const [motionValue, setMotionValue] = useState(motion);
  const [themeValue, setThemeValue] = useState(theme);
  useEffect(() => setMotionValue(motion), [motion]);
  useEffect(() => setThemeValue(theme), [theme]);

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Настроечные PUT идут строго по очереди: следующий патч уходит только после
  // ответа предыдущего. Так сервер применяет быстрые клики в порядке нажатий и
  // не может оставить предпоследнее значение из-за обратного порядка прихода
  // запросов. Экран обновляется оптимистично, а по номеру запроса и
  // подтверждённому состоянию откатывается только при ошибке. Состояние
  // очереди общее для всех экземпляров панели на одном контроллере.
  const coordinator = coordinatorFor(controller);
  const subscribeError = useCallback(
    (listener: () => void) => {
      coordinator.listeners.add(listener);
      return () => {
        coordinator.listeners.delete(listener);
      };
    },
    [coordinator],
  );
  const getError = useCallback(() => coordinator.error, [coordinator]);
  const settingsError = useSyncExternalStore(subscribeError, getError, getError);
  const setSettingsError = useCallback(
    (error: string | null) => setCoordinatorError(coordinator, error),
    [coordinator],
  );

  const currentSettings = useCallback((): Settings | null => {
    return controller.getSnapshot().data?.settings ?? initialState?.settings ?? null;
  }, [controller, initialState]);

  const applySettings = useCallback(
    (next: Settings) => {
      controller.edit((current) => ({ ...current, settings: next }));
    },
    [controller],
  );

  const save = useCallback(
    (patch: SettingsPatch) => {
      if (coordinator.epoch !== controller.getSessionEpoch()) return;
      const current = currentSettings();
      if (!current) return;
      const invalid = validatePatch(patch);
      if (invalid) {
        setSettingsError(invalid);
        return;
      }
      let next: Settings;
      try {
        next = mergeSettings(current, patch);
      } catch {
        setSettingsError(SAVE_ERROR);
        return;
      }
      if (coordinator.pending.size === 0) {
        coordinator.confirmed = current;
        coordinator.batchFailed = false;
      }
      const seq = ++coordinator.seq;
      coordinator.latestSeq = seq;
      coordinator.pending.add(seq);
      setSettingsError(null);
      applySettings(next);

      const isCurrentSession = () =>
        coordinator.epoch === controller.getSessionEpoch() &&
        coordinators.get(controller) === coordinator;

      const run = async () => {
        // После выхода/нового входа запросы прошлой сессии не отправляем и
        // их ответы не применяем: иначе чужой патч или откат затрут сессию.
        if (!isCurrentSession()) return;
        let parsed: Settings | null = null;
        try {
          const response = await controller.request("/api/settings", {
            method: "PUT",
            credentials: "same-origin",
            headers: { "Content-Type": "application/json", Accept: "application/json" },
            body: JSON.stringify(patch),
          });
          if (response.ok) {
            let payload: unknown = null;
            try {
              payload = await response.json();
            } catch {
              payload = null;
            }
            parsed = parseServerSettings(payload, coordinator.confirmed ?? current);
          }
        } catch {
          parsed = null;
        }
        if (!isCurrentSession()) return;

        coordinator.pending.delete(seq);
        if (parsed) {
          if (seq > coordinator.latestResponseSeq) {
            coordinator.latestResponseSeq = seq;
            coordinator.confirmed = parsed;
          }
          if (seq === coordinator.latestSeq) {
            applySettings(parsed);
          }
        } else {
          // Любая упавшая правка в пачке — повод сказать о ней, даже если
          // следом успешно сохранилась другая настройка.
          coordinator.batchFailed = true;
        }

        if (coordinator.pending.size === 0) {
          if (coordinator.confirmed) applySettings(coordinator.confirmed);
          setSettingsError(coordinator.batchFailed ? SAVE_ERROR : null);
        }
      };
      coordinator.queue = coordinator.queue.then(run, run);
    },
    [applySettings, controller, coordinator, currentSettings, setSettingsError],
  );

  const stepThreshold = (key: keyof Thresholds, delta: number) => {
    const current = currentSettings();
    if (!current) return;
    const value = current.thresholds[key];
    const next = Math.max(MIN_THRESHOLD, value + delta);
    if (!Number.isFinite(next) || next === value) return;
    save({ thresholds: { [key]: next } });
  };

  const toggleAlert = (key: keyof AlertSettings) => {
    const current = currentSettings();
    if (!current) return;
    save({ alerts: { [key]: !current.alerts[key] } });
  };

  const toggleForeign = () => {
    const current = currentSettings();
    if (!current) return;
    save({ showForeign: !current.showForeign });
  };

  // Имя вошедшего: единственный источник — /auth/me; ошибка не ломает панель.
  const [name, setName] = useState("");
  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const response = await controller.request("/auth/me", {
          credentials: "same-origin",
          headers: { Accept: "application/json" },
        });
        if (!response.ok) return;
        const payload = (await response.json()) as { name?: unknown } | null;
        if (alive && payload && typeof payload.name === "string") setName(payload.name);
      } catch {
        // имя не критично для настроек
      }
    })();
    return () => {
      alive = false;
    };
  }, [controller]);

  // Проверочное сообщение: «Отправлено» = дошло, иначе показываем причину.
  const testBusyRef = useRef(false);
  const [testing, setTesting] = useState(false);
  const [testSent, setTestSent] = useState(false);
  const [testError, setTestError] = useState<string | null>(null);
  const runTest = async () => {
    if (testBusyRef.current) return;
    testBusyRef.current = true;
    setTesting(true);
    setTestSent(false);
    setTestError(null);
    try {
      const response = await controller.request("/api/alerts/test", {
        method: "POST",
        credentials: "same-origin",
        headers: { Accept: "application/json" },
      });
      let payload: unknown = null;
      try {
        payload = await response.json();
      } catch {
        payload = null;
      }
      if (!response.ok) {
        if (mountedRef.current) {
          setTestError(`Не удалось отправить: ${errorReason(payload, response.status)}`);
        }
        return;
      }
      const result = payload && typeof payload === "object" ? (payload as Record<string, unknown>) : {};
      const delivered = result.delivered === true || result.ok === true;
      if (delivered) {
        if (mountedRef.current) setTestSent(true);
        return;
      }
      const reason =
        typeof result.error === "string" && result.error.trim()
          ? result.error
          : "сообщение не дошло";
      if (mountedRef.current) setTestError(`Не дошло: ${reason}`);
    } catch {
      if (mountedRef.current) setTestError("Не удалось отправить: нет связи");
    } finally {
      testBusyRef.current = false;
      if (mountedRef.current) setTesting(false);
    }
  };

  // Выход: сервер удаляет сессию, клиент сразу показывает экран входа.
  const logoutBusyRef = useRef(false);
  const [loggingOut, setLoggingOut] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);
  const logout = async () => {
    if (logoutBusyRef.current) return;
    logoutBusyRef.current = true;
    setLoggingOut(true);
    setAuthError(null);
    try {
      const response = await controller.request("/auth/logout", {
        method: "POST",
        credentials: "same-origin",
        headers: { Accept: "application/json" },
      });
      if (!response.ok && response.status !== 401) {
        if (mountedRef.current) setAuthError("Не удалось выйти. Попробуйте ещё раз.");
        return;
      }
      controller.logout();
      if (typeof window !== "undefined") {
        try {
          window.history.replaceState(null, "", "/login");
        } catch {
          // history может быть недоступна в тестовом окружении
        }
      }
    } catch {
      if (mountedRef.current) setAuthError("Не удалось выйти: нет связи.");
    } finally {
      logoutBusyRef.current = false;
      if (mountedRef.current) setLoggingOut(false);
    }
  };

  if (!settings) return <p className="note">Загрузка…</p>;

  return (
    <>
      {settingsError ? (
        <p className="note err" role="alert">
          {settingsError}
        </p>
      ) : null}

      <section>
        <h3>Предупреждать об оплате за</h3>
        {THRESHOLD_ROWS.map(([key, label]) => {
          const value = settings.thresholds[key];
          return (
            <div className="st" key={key}>
              <span>{label}</span>
              <button
                type="button"
                aria-label={`${label}: меньше`}
                disabled={value <= MIN_THRESHOLD}
                onClick={() => stepThreshold(key, -1)}
              >
                <Icon name="minus" />
              </button>
              <b aria-live="polite">{daysValue(value)}</b>
              <button
                type="button"
                aria-label={`${label}: больше`}
                onClick={() => stepThreshold(key, 1)}
              >
                <Icon name="plus" />
              </button>
            </div>
          );
        })}
      </section>

      <section>
        <h3>Тревоги в Taskless</h3>
        <div className="ch">
          <span>Канал «Пульт»</span>
          <button
            className="pill"
            type="button"
            disabled={testing}
            aria-busy={testing}
            onClick={() => void runTest()}
          >
            {testSent ? (
              <>
                <Icon name="check" size={16} />
                Отправлено
              </>
            ) : (
              "Проверить"
            )}
          </button>
        </div>
        {testError ? (
          <p className="note err" role="alert">
            {testError}
          </p>
        ) : null}
        {ALERT_ROWS.map(([key, label]) => (
          <button
            className="tg"
            type="button"
            role="switch"
            aria-checked={Boolean(settings.alerts[key])}
            key={key}
            onClick={() => toggleAlert(key)}
          >
            <span>{label}</span>
            <i />
          </button>
        ))}
      </section>

      <section>
        <h3>Вид</h3>
        <button
          className="tg"
          type="button"
          role="switch"
          aria-checked={settings.showForeign}
          onClick={toggleForeign}
        >
          <span>Чужие ресурсы</span>
          <i />
        </button>
        <button
          className="tg"
          type="button"
          role="switch"
          aria-checked={motionValue}
          onClick={() => {
            const next = !motionValue;
            setMotionValue(next);
            setMotion(next);
          }}
        >
          <span>Движение струн</span>
          <i />
        </button>
        <div className="seg" role="group" aria-label="Тема">
          {THEME_ROWS.map(([value, label]) => (
            <button
              type="button"
              key={value}
              aria-pressed={themeValue === value}
              onClick={() => {
                setThemeValue(value);
                setTheme(value);
              }}
            >
              {label}
            </button>
          ))}
        </div>
      </section>

      <section className="ch who">
        <span>{name}</span>
        <button className="pill" type="button" disabled={loggingOut} onClick={() => void logout()}>
          Выйти
        </button>
      </section>
      {authError ? (
        <p className="note err" role="alert">
          {authError}
        </p>
      ) : null}
    </>
  );
}

export function openSettingsPanel(env: SettingsEnv): void {
  env.openPanel({
    variant: "set",
    title: "Настройки",
    content: <SettingsContent {...env} />,
  });
}
