// TAS-1396: раздел «Куда писать о проблемах». Источник тревог один:
// вебхук владельца из окружения → Telegram → свой адрес в настройках.
// Подключение Telegram открывает окно синхронно в обработчике нажатия
// (иначе Safari на айфоне блокирует) и опрашивает привязку раз в 3 секунды,
// пока панель открыта и ссылка не истекла. Сам адрес вебхука наружу не
// возвращается и нигде не хранится — только факт и источник.
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import {
  moscowDateParts,
  moscowTimeLabel,
  type Settings,
} from "../../contract/index";
import { Icon } from "../icons";
import { shortDateLabel } from "../resource/derive";
import type { PultStateController } from "../state";
import { payloadReason } from "./errorReason";

export type WebhookSource = "env" | "space" | null;

type ChannelSettings = Settings & {
  webhookConfigured?: boolean;
  webhookSource?: WebhookSource;
};

export type TelegramLinkView = {
  username: string | null;
  linkedAt: string;
};

type TelegramView = {
  available: boolean;
  link: TelegramLinkView | null;
};

type PendingLink = {
  url: string;
  expiresAt: string;
  openFailed: boolean;
};

export const TELEGRAM_POLL_INTERVAL_MS = 3000;
export const EMPTY_CHANNEL_TEXT =
  "Пока никуда. О проблемах и сроках узнаете только на сайте.";

function parseTelegramLink(value: unknown): TelegramLinkView | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  if (typeof raw.linkedAt !== "string" || raw.linkedAt.length === 0) return null;
  const username =
    typeof raw.username === "string" && raw.username.trim().length > 0
      ? raw.username.trim()
      : null;
  return { username, linkedAt: raw.linkedAt };
}

function parseTelegramPayload(payload: unknown): TelegramView {
  if (!payload || typeof payload !== "object") return { available: false, link: null };
  const raw = payload as Record<string, unknown>;
  return {
    available: raw.available === true,
    link: parseTelegramLink(raw.link),
  };
}

export function webhookSourceFromSettings(settings: ChannelSettings): WebhookSource {
  if (settings.webhookSource === "env" || settings.webhookSource === "space") {
    return settings.webhookSource;
  }
  if (settings.webhookSource === null) return null;
  return settings.webhookConfigured === true ? "space" : null;
}

function webhookSourceFromPayload(payload: unknown): WebhookSource | undefined {
  if (!payload || typeof payload !== "object") return undefined;
  const raw = payload as Record<string, unknown>;
  if (
    raw.webhookSource === "env" ||
    raw.webhookSource === "space" ||
    raw.webhookSource === null
  ) {
    return raw.webhookSource;
  }
  if (typeof raw.webhookConfigured === "boolean") {
    return raw.webhookConfigured ? "space" : null;
  }
  return undefined;
}

function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

/** «Дошло сегодня в 09:00» по Москве; в другой день — с датой. */
export function deliveredAlertLabel(sentAt: string, nowIso: string): string | null {
  const time = moscowTimeLabel(sentAt);
  const sent = moscowDateParts(sentAt);
  if (!time || !sent) return null;
  const now = moscowDateParts(nowIso);
  if (
    now &&
    sent.year === now.year &&
    sent.month === now.month &&
    sent.day === now.day
  ) {
    return `Дошло сегодня в ${time}`;
  }
  const date = shortDateLabel(sentAt, nowIso);
  return date ? `Дошло ${date} в ${time}` : `Дошло в ${time}`;
}

/** Время последней доставленной тревоги (`status: "sent"` и `sentAt`). */
export function latestDeliveredAlertAt(alerts: unknown): string | null {
  if (!Array.isArray(alerts)) return null;
  let latest: string | null = null;
  let latestMs = -Infinity;
  for (const item of alerts) {
    if (!item || typeof item !== "object") continue;
    const raw = item as Record<string, unknown>;
    if (raw.status !== "sent" || typeof raw.sentAt !== "string") continue;
    const ms = Date.parse(raw.sentAt);
    if (!Number.isFinite(ms)) continue;
    if (ms > latestMs) {
      latestMs = ms;
      latest = raw.sentAt;
    }
  }
  return latest;
}

function telegramTitle(link: TelegramLinkView): string {
  const username = link.username?.trim();
  if (!username) return "Telegram";
  return `Telegram, @${username.replace(/^@/, "")}`;
}

function telegramLinkedLabel(link: TelegramLinkView, nowIso: string): string {
  const date = shortDateLabel(link.linkedAt, nowIso);
  return date ? `Подключён ${date}` : "Подключён";
}

export function AlertChannelSection({
  controller,
  nowIso,
  settings,
}: {
  controller: PultStateController;
  nowIso: string;
  settings: ChannelSettings;
}): ReactNode {
  const [webhookSource, setWebhookSource] = useState<WebhookSource>(() =>
    webhookSourceFromSettings(settings),
  );
  const [telegramLoaded, setTelegramLoaded] = useState(false);
  const [available, setAvailable] = useState(false);
  const [link, setLink] = useState<TelegramLinkView | null>(null);
  const [pending, setPending] = useState<PendingLink | null>(null);
  const [lastDeliveredAt, setLastDeliveredAt] = useState<string | null>(null);
  const [linking, setLinking] = useState(false);
  const [editingWebhook, setEditingWebhook] = useState(false);
  const [webhookInput, setWebhookInput] = useState("");
  const [webhookBusy, setWebhookBusy] = useState(false);
  const [disconnectBusy, setDisconnectBusy] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testSent, setTestSent] = useState(false);
  const [testError, setTestError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [webhookError, setWebhookError] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const pollTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const linkBusyRef = useRef(false);
  const webhookBusyRef = useRef(false);
  const disconnectBusyRef = useRef(false);
  const testBusyRef = useRef(false);

  const stopPolling = useCallback(() => {
    if (pollTimerRef.current !== null) {
      clearInterval(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  }, []);

  // Снимок контроллера — единственный источник при перемонтировании панели:
  // держим локальный источник в синхроне с ним, а после собственного PUT
  // обновляем и снимок, чтобы закрытие/открытие настроек не показывало старое.
  useEffect(() => {
    setWebhookSource(webhookSourceFromSettings(settings));
  }, [settings]);

  const applyWebhookSource = useCallback(
    (next: WebhookSource) => {
      setWebhookSource(next);
      controller.edit((current) => ({
        ...current,
        settings: {
          ...current.settings,
          webhookSource: next,
          webhookConfigured: next !== null,
        },
      }));
    },
    [controller],
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      stopPolling();
    };
  }, [stopPolling]);

  // Начальное состояние Telegram: доступность и текущая привязка.
  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const response = await controller.request("/api/telegram", {
          credentials: "same-origin",
          headers: { Accept: "application/json" },
        });
        if (!alive) return;
        if (!response.ok) {
          setAvailable(false);
          setLink(null);
          return;
        }
        let payload: unknown = null;
        try {
          payload = await response.json();
        } catch {
          payload = null;
        }
        if (!alive) return;
        const parsed = parseTelegramPayload(payload);
        setAvailable(parsed.available);
        setLink(parsed.link);
      } catch {
        if (alive) {
          setAvailable(false);
          setLink(null);
        }
      } finally {
        if (alive) setTelegramLoaded(true);
      }
    })();
    return () => {
      alive = false;
    };
  }, [controller]);

  // Подпись последней доставленной тревоги: ошибка просто оставляет её пустой.
  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const response = await controller.request("/api/alerts", {
          credentials: "same-origin",
          headers: { Accept: "application/json" },
        });
        if (!alive || !response.ok) return;
        let payload: unknown = null;
        try {
          payload = await response.json();
        } catch {
          payload = null;
        }
        if (!alive || !payload || typeof payload !== "object") return;
        const latest = latestDeliveredAlertAt(
          (payload as { alerts?: unknown }).alerts,
        );
        if (alive) setLastDeliveredAt(latest);
      } catch {
        // подпись не критична для раздела
      }
    })();
    return () => {
      alive = false;
    };
  }, [controller]);

  const startPolling = useCallback(
    (expiresAt: string) => {
      stopPolling();
      const expiresMs = Date.parse(expiresAt);
      let inFlight = false;
      const tick = async () => {
        if (inFlight) return;
        if (Number.isFinite(expiresMs) && Date.now() >= expiresMs) {
          stopPolling();
          if (mountedRef.current) {
            setPending((current) =>
              current && current.expiresAt === expiresAt ? null : current,
            );
          }
          return;
        }
        inFlight = true;
        try {
          const response = await controller.request("/api/telegram", {
            credentials: "same-origin",
            headers: { Accept: "application/json" },
          });
          if (!mountedRef.current || !response.ok) return;
          let payload: unknown = null;
          try {
            payload = await response.json();
          } catch {
            payload = null;
          }
          if (!mountedRef.current) return;
          const parsed = parseTelegramPayload(payload);
          setAvailable(parsed.available);
          if (parsed.link) {
            setLink(parsed.link);
            setPending(null);
            setTestSent(false);
            setTestError(null);
            setActionError(null);
            stopPolling();
          }
        } catch {
          // Сеть моргнула — следующий тик повторит.
        } finally {
          inFlight = false;
        }
      };
      pollTimerRef.current = setInterval(() => {
        void tick();
      }, TELEGRAM_POLL_INTERVAL_MS);
    },
    [controller, stopPolling],
  );

  const connectTelegram = () => {
    if (linkBusyRef.current) return;
    linkBusyRef.current = true;
    setActionError(null);
    // Окно открываем до await: Safari блокирует window.open из асинхронного
    // обработчика. Ссылку подставим, когда придёт ответ сервера.
    let popup: Window | null = null;
    try {
      if (typeof window !== "undefined" && typeof window.open === "function") {
        popup = window.open("", "_blank");
      }
    } catch {
      popup = null;
    }
    if (popup) {
      try {
        popup.opener = null;
      } catch {
        // окно уже недоступно
      }
    }
    const closePopup = () => {
      try {
        popup?.close?.();
      } catch {
        // ignore
      }
    };
    setLinking(true);
    void (async () => {
      try {
        const response = await controller.request("/api/telegram/link", {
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
          closePopup();
          if (!mountedRef.current) return;
          const code = payloadReason(payload);
          setActionError(
            response.status === 503 || code === "telegram_unavailable"
              ? "Telegram недоступен. Попробуйте позже."
              : "Не удалось подключить Telegram. Попробуйте ещё раз.",
          );
          return;
        }
        const raw =
          payload && typeof payload === "object"
            ? (payload as Record<string, unknown>)
            : {};
        const url = typeof raw.url === "string" ? raw.url : "";
        const expiresAt = typeof raw.expiresAt === "string" ? raw.expiresAt : "";
        if (!url || !expiresAt) {
          closePopup();
          if (mountedRef.current) {
            setActionError("Не удалось подключить Telegram. Попробуйте ещё раз.");
          }
          return;
        }
        let opened = false;
        if (popup) {
          try {
            if (popup.location && typeof popup.location.assign === "function") {
              popup.location.assign(url);
            } else {
              popup.location.href = url;
            }
            opened = true;
          } catch {
            closePopup();
            popup = null;
          }
        }
        if (!opened) closePopup();
        if (!mountedRef.current) {
          closePopup();
          return;
        }
        setPending({ url, expiresAt, openFailed: !opened });
        startPolling(expiresAt);
      } catch {
        closePopup();
        if (mountedRef.current) {
          setActionError("Не удалось подключить Telegram: нет связи.");
        }
      } finally {
        linkBusyRef.current = false;
        if (mountedRef.current) setLinking(false);
      }
    })();
  };

  const disconnectTelegram = async () => {
    if (disconnectBusyRef.current) return;
    disconnectBusyRef.current = true;
    setDisconnectBusy(true);
    setActionError(null);
    setTestError(null);
    setTestSent(false);
    try {
      const response = await controller.request("/api/telegram", {
        method: "DELETE",
        credentials: "same-origin",
        headers: { Accept: "application/json" },
      });
      if (!mountedRef.current) return;
      if (!response.ok && response.status !== 404) {
        setActionError("Не удалось отключить Telegram. Попробуйте ещё раз.");
        return;
      }
      stopPolling();
      setPending(null);
      setLink(null);
    } catch {
      if (mountedRef.current) {
        setActionError("Не удалось отключить Telegram: нет связи.");
      }
    } finally {
      disconnectBusyRef.current = false;
      if (mountedRef.current) setDisconnectBusy(false);
    }
  };

  const saveWebhook = async () => {
    if (webhookBusyRef.current) return;
    const value = webhookInput.trim();
    if (!isHttpUrl(value)) {
      setWebhookError("Адрес должен начинаться с http:// или https://");
      return;
    }
    webhookBusyRef.current = true;
    setWebhookBusy(true);
    setWebhookError(null);
    setActionError(null);
    try {
      const response = await controller.request("/api/settings", {
        method: "PUT",
        credentials: "same-origin",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({ webhookUrl: value }),
      });
      let payload: unknown = null;
      try {
        payload = await response.json();
      } catch {
        payload = null;
      }
      if (!mountedRef.current) return;
      if (!response.ok) {
        const reason = payloadReason(payload);
        setWebhookError(
          reason && reason !== "validation"
            ? reason
            : "Не удалось сохранить адрес. Проверьте, что это ссылка http:// или https://.",
        );
        return;
      }
      const next = webhookSourceFromPayload(payload);
      applyWebhookSource(next ?? "space");
      setWebhookInput("");
      setEditingWebhook(false);
      setTestSent(false);
      setTestError(null);
    } catch {
      if (mountedRef.current) setWebhookError("Не удалось сохранить адрес: нет связи.");
    } finally {
      webhookBusyRef.current = false;
      if (mountedRef.current) setWebhookBusy(false);
    }
  };

  const disconnectWebhook = async () => {
    if (webhookBusyRef.current) return;
    webhookBusyRef.current = true;
    setWebhookBusy(true);
    setActionError(null);
    setTestError(null);
    setTestSent(false);
    try {
      const response = await controller.request("/api/settings", {
        method: "PUT",
        credentials: "same-origin",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({ webhookUrl: null }),
      });
      let payload: unknown = null;
      try {
        payload = await response.json();
      } catch {
        payload = null;
      }
      if (!mountedRef.current) return;
      if (!response.ok) {
        setActionError("Не удалось отключить адрес. Попробуйте ещё раз.");
        return;
      }
      const next = webhookSourceFromPayload(payload);
      applyWebhookSource(next ?? null);
    } catch {
      if (mountedRef.current) {
        setActionError("Не удалось отключить адрес: нет связи.");
      }
    } finally {
      webhookBusyRef.current = false;
      if (mountedRef.current) setWebhookBusy(false);
    }
  };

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
      if (!mountedRef.current) return;
      if (!response.ok) {
        setTestError(payloadReason(payload) ?? `сервер ответил ${response.status}`);
        return;
      }
      const result =
        payload && typeof payload === "object"
          ? (payload as Record<string, unknown>)
          : {};
      if (result.delivered === true || result.ok === true) {
        setTestSent(true);
        return;
      }
      const reason =
        typeof result.error === "string" && result.error.trim()
          ? result.error.trim()
          : "сообщение не дошло";
      setTestError(reason);
    } catch {
      if (mountedRef.current) setTestError("Нет связи");
    } finally {
      testBusyRef.current = false;
      if (mountedRef.current) setTesting(false);
    }
  };

  const testButton = (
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
          Дошло
        </>
      ) : (
        "Проверить"
      )}
    </button>
  );

  const deliveredLabel = lastDeliveredAt
    ? deliveredAlertLabel(lastDeliveredAt, nowIso)
    : null;

  let body: ReactNode;
  if (editingWebhook) {
    body = (
      <>
        <div className="form settings-channel-form">
          <label>
            Адрес вебхука
            <input
              type="text"
              inputMode="url"
              autoComplete="off"
              maxLength={2048}
              value={webhookInput}
              onChange={(event) => {
                setWebhookInput(event.target.value);
                setWebhookError(null);
              }}
            />
          </label>
        </div>
        {webhookError ? (
          <p className="note err" role="alert">
            {webhookError}
          </p>
        ) : null}
        <div className="btns">
          <button
            className="pill main"
            type="button"
            disabled={webhookBusy}
            aria-busy={webhookBusy}
            onClick={() => void saveWebhook()}
          >
            Сохранить
          </button>
          <button
            className="pill"
            type="button"
            disabled={webhookBusy}
            onClick={() => {
              setEditingWebhook(false);
              setWebhookInput("");
              setWebhookError(null);
            }}
          >
            Отмена
          </button>
        </div>
      </>
    );
  } else if (webhookSource === "env") {
    body = (
      <ChannelRow
        title="Канал «Пульт» в Taskless"
        subtitle={deliveredLabel}
        actions={testButton}
        testError={testError}
      />
    );
  } else if (!telegramLoaded) {
    body = <p className="note">Загрузка…</p>;
  } else if (link) {
    body = (
      <ChannelRow
        title={telegramTitle(link)}
        subtitle={telegramLinkedLabel(link, nowIso)}
        actions={
          <>
            {testButton}
            <button
              className="pill"
              type="button"
              disabled={disconnectBusy}
              aria-busy={disconnectBusy}
              onClick={() => void disconnectTelegram()}
            >
              Отключить
            </button>
          </>
        }
        testError={testError}
      />
    );
  } else if (webhookSource === "space") {
    body = (
      <ChannelRow
        title="Свой адрес"
        subtitle={deliveredLabel}
        actions={
          <>
            {testButton}
            <button
              className="pill"
              type="button"
              disabled={webhookBusy}
              aria-busy={webhookBusy}
              onClick={() => void disconnectWebhook()}
            >
              Отключить
            </button>
          </>
        }
        testError={testError}
      />
    );
  } else if (pending) {
    body = (
      <>
        <p className="settings-channel-text">Нажмите „Старт“ в боте</p>
        {pending.openFailed ? (
          <p className="settings-channel-fallback">
            <a
              className="pill"
              href={pending.url}
              target="_blank"
              rel="noopener noreferrer"
            >
              Открыть бота
            </a>
          </p>
        ) : null}
      </>
    );
  } else {
    body = (
      <>
        <p className="settings-channel-text">{EMPTY_CHANNEL_TEXT}</p>
        <div className="btns">
          {available ? (
            <button
              className="pill"
              type="button"
              disabled={linking}
              aria-busy={linking}
              onClick={connectTelegram}
            >
              Подключить Telegram
            </button>
          ) : null}
          <button
            className="pill"
            type="button"
            onClick={() => {
              setEditingWebhook(true);
              setWebhookInput("");
              setWebhookError(null);
              setActionError(null);
            }}
          >
            Другой адрес
          </button>
        </div>
      </>
    );
  }

  return (
    <section className="settings-channel">
      <h3>Куда писать о проблемах</h3>
      {body}
      {actionError ? (
        <p className="note err" role="alert">
          {actionError}
        </p>
      ) : null}
    </section>
  );
}

function ChannelRow({
  title,
  subtitle,
  actions,
  testError,
}: {
  title: string;
  subtitle: string | null;
  actions: ReactNode;
  testError: string | null;
}) {
  return (
    <>
      <div className="ch rw2 settings-channel-row">
        <span>
          {title}
          {subtitle ? <small>{subtitle}</small> : null}
        </span>
        <div className="settings-row-actions">{actions}</div>
      </div>
      {testError ? (
        <p className="note err" role="alert">
          {testError}
        </p>
      ) : null}
    </>
  );
}
