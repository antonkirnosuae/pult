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
  settingsSchema,
  type AlertSettings,
  type Locale,
  type Thresholds,
} from "../../contract/index";
import { dictionaries, type Messages } from "../../i18n";
import { Icon } from "../icons";
import { resolveAppLocale, useLocale, useT } from "../i18n";
import { usePanelUpdater, type PanelOpenOptions, type PanelSpec } from "../panels";
import type { PultSettings, PultStateController, PultStateResponse } from "../state";
import type { ThemePreference } from "./theme";
import { AiSettingsSection } from "./AiSettings";
import { AlertChannelSection } from "./AlertChannel";
import { InvitesSection } from "./Invites";

export type SettingsPatch = {
  thresholds?: Partial<Thresholds>;
  alerts?: Partial<AlertSettings>;
  showForeign?: boolean;
  locale?: Locale | null;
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

const THRESHOLD_ROWS: ReadonlyArray<keyof Thresholds> = [
  "serverDays",
  "domainDays",
  "otherDays",
];

// Шестой вид — `site` из контракта/спеки; в макете на этом месте было
// предложение «Дублировать на почту», которого нет в схеме настроек.
const ALERT_ROWS: ReadonlyArray<keyof AlertSettings> = [
  "payment",
  "server",
  "backup",
  "disk",
  "memory",
  "cpu",
  "modelLimit",
  "site",
];

const THEME_ROWS: ReadonlyArray<ThemePreference> = ["sys", "light", "dark"];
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
  confirmed: PultSettings | null;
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

function daysValue(days: number, messages: Messages): string {
  return messages.dates.days(days).replace(" ", NBSP);
}

function validatePatch(patch: SettingsPatch, messages: Messages): string | null {
  if (patch.thresholds) {
    for (const value of Object.values(patch.thresholds)) {
      if (typeof value !== "number" || !Number.isInteger(value) || value < MIN_THRESHOLD) {
        return messages.settings.invalidThreshold(MIN_THRESHOLD);
      }
    }
  }
  if (patch.alerts) {
    for (const value of Object.values(patch.alerts)) {
      if (typeof value !== "boolean") return messages.settings.invalidAlert;
    }
  }
  if (patch.showForeign !== undefined && typeof patch.showForeign !== "boolean") {
    return messages.settings.invalidShowForeign;
  }
  if (
    patch.locale !== undefined &&
    patch.locale !== null &&
    patch.locale !== "ru" &&
    patch.locale !== "en"
  ) {
    return messages.settings.invalidLocale;
  }
  return null;
}

// settingsSchema не знает про webhookSource/webhookConfigured: это поля
// ответа API, а не хранимых настроек. Без них снимок после любого PUT терял
// источник канала, и повторно открытые настройки показывали «Пока никуда».
function channelFields(
  raw: Record<string, unknown>,
  fallback: PultSettings,
): Pick<PultSettings, "webhookConfigured" | "webhookSource" | "webhookKind"> {
  const fields: Pick<PultSettings, "webhookConfigured" | "webhookSource" | "webhookKind"> = {};
  if (
    raw.webhookSource === "env" ||
    raw.webhookSource === "space" ||
    raw.webhookSource === null
  ) {
    fields.webhookSource = raw.webhookSource;
  } else if (fallback.webhookSource !== undefined) {
    fields.webhookSource = fallback.webhookSource;
  }
  if (
    raw.webhookKind === "taskless" ||
    raw.webhookKind === "custom" ||
    raw.webhookKind === null
  ) {
    fields.webhookKind = raw.webhookKind;
  } else if (fallback.webhookKind !== undefined) {
    fields.webhookKind = fallback.webhookKind;
  }
  if (typeof raw.webhookConfigured === "boolean") {
    fields.webhookConfigured = raw.webhookConfigured;
  } else if (fallback.webhookConfigured !== undefined) {
    fields.webhookConfigured = fallback.webhookConfigured;
  }
  return fields;
}

function mergeSettings(current: PultSettings, patch: SettingsPatch): PultSettings {
  const parsed = settingsSchema.parse({
    thresholds: { ...current.thresholds, ...(patch.thresholds ?? {}) },
    alerts: { ...current.alerts, ...(patch.alerts ?? {}) },
    showForeign: patch.showForeign ?? current.showForeign,
    locale: patch.locale !== undefined ? patch.locale : current.locale,
  });
  return {
    ...parsed,
    ...(current.webhookConfigured !== undefined
      ? { webhookConfigured: current.webhookConfigured }
      : {}),
    ...(current.webhookSource !== undefined
      ? { webhookSource: current.webhookSource }
      : {}),
    ...(current.webhookKind !== undefined
      ? { webhookKind: current.webhookKind }
      : {}),
  };
}

function parseServerSettings(payload: unknown, fallback: PultSettings): PultSettings | null {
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
    return parsed.success ? { ...parsed.data, ...channelFields(raw, fallback) } : null;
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
    locale:
      raw.locale === "ru" || raw.locale === "en" || raw.locale === null
        ? raw.locale
        : fallback.locale,
  });
  return merged.success ? { ...merged.data, ...channelFields(raw, fallback) } : null;
}

export function SettingsContent({
  controller,
  initialState,
  motion,
  setMotion,
  theme,
  setTheme,
  openPanel,
}: Omit<SettingsEnv, "openPanel" | "phone"> & {
  openPanel?: SettingsEnv["openPanel"];
}): ReactNode {
  const snapshot = useSyncExternalStore(
    controller.subscribe,
    controller.getSnapshot,
    controller.getSnapshot,
  );
  const state = snapshot.data ?? initialState ?? null;
  const settings = state?.settings ?? null;
  const t = useT();
  const activeLocale = useLocale();
  const updatePanel = usePanelUpdater();

  // Тема и живой фон — состояние браузера в оболочке App, а не сервера.
  // Держим их ещё и локально: панель живёт в стеке PanelProvider и не
  // пересоздаётся при обновлении пропсов оболочки, а переключатель должен
  // сразу показать новое положение и не залипнуть на старом значении.
  const [motionValue, setMotionValue] = useState(motion);
  const [themeValue, setThemeValue] = useState(theme);
  useEffect(() => setMotionValue(motion), [motion]);
  useEffect(() => setThemeValue(theme), [theme]);
  useEffect(() => {
    updatePanel({ title: t.settings.title });
  }, [t.settings.title, updatePanel]);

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

  const currentSettings = useCallback((): PultSettings | null => {
    return controller.getSnapshot().data?.settings ?? initialState?.settings ?? null;
  }, [controller, initialState]);

  const applySettings = useCallback(
    (next: PultSettings) => {
      controller.edit((current) => ({ ...current, settings: next }));
    },
    [controller],
  );

  const save = useCallback(
    (patch: SettingsPatch) => {
      if (coordinator.epoch !== controller.getSessionEpoch()) return;
      const current = currentSettings();
      if (!current) return;
      const invalid = validatePatch(patch, t);
      if (invalid) {
        setSettingsError(invalid);
        return;
      }
      let next: PultSettings;
      try {
        next = mergeSettings(current, patch);
      } catch {
        setSettingsError(t.settings.saveError);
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
        let parsed: PultSettings | null = null;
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
          setSettingsError(coordinator.batchFailed ? t.settings.saveError : null);
        }
      };
      coordinator.queue = coordinator.queue.then(run, run);
    },
    [applySettings, controller, coordinator, currentSettings, setSettingsError, t],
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

  const chooseLocale = (next: Locale) => {
    const current = currentSettings();
    if (!current || current.locale === next) return;
    save({ locale: next });
  };

  // Имя вошедшего и признак владельца: единственный источник — /auth/me;
  // ошибка не ломает панель и не делает гостем владельца.
  const [name, setName] = useState("");
  const [isOwner, setIsOwner] = useState(false);
  useEffect(() => {
    let alive = true;
    setIsOwner(false);
    void (async () => {
      try {
        const response = await controller.request("/auth/me", {
          credentials: "same-origin",
          headers: { Accept: "application/json" },
        });
        if (!response.ok) return;
        const payload = (await response.json()) as {
          name?: unknown;
          isOwner?: unknown;
        } | null;
        if (alive && payload) {
          if (typeof payload.name === "string") setName(payload.name);
          if (typeof payload.isOwner === "boolean") setIsOwner(payload.isOwner);
        }
      } catch {
        // имя и признак владельца не критичны для остальных настроек
      }
    })();
    return () => {
      alive = false;
    };
  }, [controller]);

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
        if (mountedRef.current) setAuthError(t.settings.logoutError);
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
      if (mountedRef.current) setAuthError(t.settings.logoutNetworkError);
    } finally {
      logoutBusyRef.current = false;
      if (mountedRef.current) setLoggingOut(false);
    }
  };

  if (!settings) return <p className="note">{t.settings.loading}</p>;

  return (
    <>
      {settingsError ? (
        <p className="note err" role="alert">
          {settingsError}
        </p>
      ) : null}

      <AiSettingsSection
        controller={controller}
        nowIso={state?.now ?? new Date().toISOString()}
        {...(openPanel ? { openPanel } : {})}
      />

      <AlertChannelSection
        controller={controller}
        nowIso={state?.now ?? new Date().toISOString()}
        settings={settings}
      />

      {isOwner ? (
        <InvitesSection
          controller={controller}
          nowIso={state?.now ?? new Date().toISOString()}
          {...(openPanel ? { openPanel } : {})}
        />
      ) : null}

      <section>
        <h3>{t.settings.thresholdsHeading}</h3>
        {THRESHOLD_ROWS.map((key) => {
          const label = t.settings.thresholdRows[key];
          const value = settings.thresholds[key];
          return (
            <div className="st" key={key}>
              <span>{label}</span>
              <button
                type="button"
                aria-label={t.settings.thresholdLess(label)}
                disabled={value <= MIN_THRESHOLD}
                onClick={() => stepThreshold(key, -1)}
              >
                <Icon name="minus" />
              </button>
              <b aria-live="polite">{daysValue(value, t)}</b>
              <button
                type="button"
                aria-label={t.settings.thresholdMore(label)}
                onClick={() => stepThreshold(key, 1)}
              >
                <Icon name="plus" />
              </button>
            </div>
          );
        })}
      </section>

      <section>
        <h3>{t.settings.alertsHeading}</h3>
        {ALERT_ROWS.map((key) => (
          <button
            className="tg"
            type="button"
            role="switch"
            aria-checked={Boolean(settings.alerts[key])}
            key={key}
            onClick={() => toggleAlert(key)}
          >
            <span>{t.settings.alertRows[key]}</span>
            <i />
          </button>
        ))}
      </section>

      <section>
        <h3>{t.common.appearance}</h3>
        <button
          className="tg"
          type="button"
          role="switch"
          aria-checked={settings.showForeign}
          onClick={toggleForeign}
        >
          <span>{t.settings.showForeign}</span>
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
          <span>{t.settings.motion}</span>
          <i />
        </button>
        <div className="st">
          <span>{t.common.language}</span>
        </div>
        <div className="seg" role="group" aria-label={t.common.language}>
          <button
            type="button"
            aria-pressed={activeLocale === "ru"}
            onClick={() => chooseLocale("ru")}
          >
            {t.common.languageRu}
          </button>
          <button
            type="button"
            aria-pressed={activeLocale === "en"}
            onClick={() => chooseLocale("en")}
          >
            {t.common.languageEn}
          </button>
        </div>
        <div className="seg" role="group" aria-label={t.settings.themeLabel}>
          {THEME_ROWS.map((value) => (
            <button
              type="button"
              key={value}
              aria-pressed={themeValue === value}
              onClick={() => {
                setThemeValue(value);
                setTheme(value);
              }}
            >
              {t.settings.themes[value]}
            </button>
          ))}
        </div>
      </section>

      <section className="ch who">
        <span>{name}</span>
        <button className="pill" type="button" disabled={loggingOut} onClick={() => void logout()}>
          {t.settings.logout}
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
  const locale = resolveAppLocale(env.controller.getSnapshot().data?.settings.locale ?? null);
  env.openPanel(
    {
      variant: "set",
      title: dictionaries[locale].settings.title,
      content: <SettingsContent {...env} />,
    },
    { replace: true },
  );
}
