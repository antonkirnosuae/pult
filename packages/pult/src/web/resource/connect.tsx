// TAS-1364: подключение сервера вынесено из вида «Сроки» в общую панель
// ресурса, чтобы раздел «Подключить сервер» работал из всех трёх видов.
// TAS-1357: ключ виден один раз, новый ключ отменяет старый (предупреждаем и
// спрашиваем до запроса), --docker добавляется только по включённому
// переключателю, а после выдачи команды ждём первый замер.
import { useCallback, useEffect, useRef, useState } from "react";
import type { Locale, Resource } from "../../contract/index";
import { dictionaries } from "../../i18n/index";
import { useLocale, useT } from "../i18n";
import { Icon } from "../icons";
import { fetchWithTimeout } from "../http";
import { findCreatedResource, type PendingResourceCreate } from "./pendingCreate";

export type CreatedResource = { id?: unknown };
export type BuilderKeyResponse = { installCommand?: unknown; token?: unknown };

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string) {
    super(code || `HTTP ${status}`);
    this.status = status;
    this.code = code;
  }
}

export async function postJson<T>(
  url: string,
  body?: unknown,
  locale: Locale = "ru",
): Promise<T> {
  if (typeof fetch !== "function") {
    throw new Error(dictionaries[locale].resources.connect.networkUnavailable);
  }
  const init: RequestInit = {
    method: "POST",
    credentials: "same-origin",
    headers:
      body === undefined
        ? { Accept: "application/json" }
        : { "Content-Type": "application/json", Accept: "application/json" },
  };
  if (body !== undefined) init.body = JSON.stringify(body);
  const response = await fetchWithTimeout((input, requestInit) => fetch(input, requestInit), url, init);
  if (!response.ok) {
    let code = "";
    try {
      const data = (await response.json()) as { error?: unknown };
      if (typeof data?.error === "string") code = data.error;
    } catch {
      // тело ответа не JSON — достаточно статуса
    }
    throw new ApiError(response.status, code);
  }
  return (await response.json()) as T;
}

export function apiErrorMessage(
  error: unknown,
  fallback: string,
  locale: Locale = "ru",
): string {
  const messages = dictionaries[locale].resources.connect;
  if (error instanceof ApiError) {
    if (error.status === 401) return messages.sessionExpired;
    if (error.status === 409) return messages.conflict;
    if (error.status === 400) return messages.checkFields;
    if (error.code === "forbidden_origin") return messages.forbiddenOrigin;
  }
  return fallback;
}

export type ServerConnectOptions = {
  /** Как часто перечитывать состояние в ожидании первого замера. */
  pollIntervalMs?: number;
  /** Текущие ресурсы из уже загруженного состояния — база для поиска созданного. */
  getResources?: () => readonly Resource[] | null;
  /** Перечитать состояние и вернуть ресурсы; null — перечитать не удалось. */
  reloadResources?: () => Promise<readonly Resource[] | null>;
  /** Серверный сборщик замеров, сборщик оплат подписки или остатка баланса. */
  variant?: "server" | "subscription" | "balance";
};

export type ServerConnectState = {
  variant: "server" | "subscription" | "balance";
  hasResource: boolean;
  command: string | null;
  /** Отдельный сырой ключ, если сервер вернул его помимо команды. */
  keyToken: string | null;
  /** Команда с учётом переключателя «Считать контейнеры». */
  displayCommand: string | null;
  provisioning: boolean;
  error: string | null;
  copyState: "idle" | "copied" | "error";
  docker: boolean;
  setDocker: (value: boolean) => void;
  provision: () => Promise<void>;
  copy: () => Promise<void>;
};

export const NEW_KEY_WARNING = dictionaries.ru.resources.connect.newKeyWarning;

export function useServerConnect(
  initialResourceId: string | null,
  onRefresh?: () => unknown,
  options?: ServerConnectOptions,
): ServerConnectState {
  const locale = useLocale();
  const messages = dictionaries[locale].resources.connect;
  const variant = options?.variant ?? "server";
  const newKeyWarning =
    variant === "subscription"
      ? messages.subscriptionNewKeyWarning
      : variant === "balance"
        ? messages.balanceNewKeyWarning
        : messages.newKeyWarning;
  const getCommandFailed =
    variant === "server" ? messages.getCommandFailed : messages.subscriptionGetKeyFailed;
  const [resourceId, setResourceId] = useState(initialResourceId);
  const [command, setCommand] = useState<string | null>(null);
  const [keyToken, setKeyToken] = useState<string | null>(null);
  const [provisioning, setProvisioning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copyState, setCopyState] = useState<"idle" | "copied" | "error">("idle");
  const [docker, setDockerState] = useState(false);
  const resourceIdRef = useRef(initialResourceId);
  // Ответ на создание ресурса потерян: перед повтором перечитываем состояние и
  // не шлём второй POST, если сервер уже создал ресурс-заглушку.
  const pendingCreateRef = useRef<PendingResourceCreate | null>(null);
  const runningRef = useRef(false);
  const mountedRef = useRef(true);
  const onRefreshRef = useRef(onRefresh);
  onRefreshRef.current = onRefresh;
  const getResourcesRef = useRef(options?.getResources);
  getResourcesRef.current = options?.getResources;
  const reloadResourcesRef = useRef(options?.reloadResources);
  reloadResourcesRef.current = options?.reloadResources;
  const pollIntervalMs = options?.pollIntervalMs ?? 2000;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Пока команда выдана и замер не пришёл, сами перечитываем состояние:
  // экран должен смениться без перезагрузки, не дожидаясь общего опроса.
  useEffect(() => {
    if (!command) return;
    if (!onRefreshRef.current) return;
    // Новый запрос состояния отменяет предыдущий. Пока прошлый не ответил,
    // следующий не шлём: иначе на медленной связи ответ не применится никогда.
    let waiting = false;
    const timer = setInterval(() => {
      if (waiting) return;
      waiting = true;
      void Promise.resolve(onRefreshRef.current?.())
        .catch(() => {})
        .finally(() => {
          waiting = false;
        });
    }, pollIntervalMs);
    return () => clearInterval(timer);
  }, [command, pollIntervalMs]);

  const setDocker = useCallback((value: boolean) => {
    setDockerState(value);
    setCopyState("idle");
  }, []);

  const displayCommand = command ? (docker ? `${command} --docker` : command) : null;

  const provision = useCallback(async () => {
    if (runningRef.current) return;
    // Повторный выпуск для уже существующего ресурса отзывает прежний ключ:
    // предупреждаем и просим подтверждение ДО запроса.
    if (resourceIdRef.current) {
      if (typeof window === "undefined" || typeof window.confirm !== "function") return;
      if (!window.confirm(newKeyWarning)) return;
    }
    runningRef.current = true;
    setProvisioning(true);
    setError(null);
    try {
      let id = resourceIdRef.current;
      if (!id) {
        const pending = pendingCreateRef.current;
        if (pending) {
          const resources = reloadResourcesRef.current
            ? await reloadResourcesRef.current().catch(() => null)
            : null;
          if (!resources) {
            if (mountedRef.current) {
              setCommand(null);
              setError(messages.createCheckFailed);
            }
            return;
          }
          const created = findCreatedResource(resources, pending);
          pendingCreateRef.current = null;
          if (created) {
            id = created.id;
            resourceIdRef.current = id;
            if (mountedRef.current) setResourceId(id);
            onRefreshRef.current?.();
          }
        }
        if (!id) {
          const pendingCreate: PendingResourceCreate = {
            kind: "server",
            name: messages.serverName,
            hoster: null,
            baselineIds: new Set((getResourcesRef.current?.() ?? []).map((item) => item.id)),
          };
          let resource: CreatedResource;
          try {
            resource = await postJson<CreatedResource>(
              "/api/resources",
              {
                kind: "server",
                name: messages.serverName,
              },
              locale,
            );
          } catch (cause: unknown) {
            // 5xx — такой же неопределённый исход, как обрыв связи: сервер мог
            // создать ресурс, а прокси вернуть ошибку. Явные 4xx — отказ.
            if (!(cause instanceof ApiError) || cause.status >= 500) {
              pendingCreateRef.current = pendingCreate;
            }
            throw cause;
          }
          if (typeof resource?.id !== "string" || resource.id.length === 0) {
            pendingCreateRef.current = pendingCreate;
            throw new Error("missing resource id");
          }
          id = resource.id;
          resourceIdRef.current = id;
          pendingCreateRef.current = null;
          if (mountedRef.current) setResourceId(id);
          onRefreshRef.current?.();
        }
      }
      const key = await postJson<BuilderKeyResponse>(
        `/api/resources/${encodeURIComponent(id)}/builder-key`,
        undefined,
        locale,
      );
      const installCommand =
        typeof key?.installCommand === "string" && key.installCommand.length > 0
          ? key.installCommand
          : null;
      const token =
        typeof key?.token === "string" && key.token.length > 0 ? key.token : null;
      // Сборщикам оплат и остатка нужен сам ключ: команда установки
      // серверного сборщика им не подходит.
      const display =
        variant === "balance" || variant === "subscription"
          ? token ?? installCommand
          : installCommand ?? token;
      if (display === null) {
        throw new Error("missing install command");
      }
      if (!mountedRef.current) return;
      setCommand(display);
      setKeyToken(token !== null && token !== display ? token : null);
      setCopyState("idle");
    } catch (cause: unknown) {
      if (!mountedRef.current) return;
      setCommand(null);
      setKeyToken(null);
      setError(apiErrorMessage(cause, getCommandFailed, locale));
    } finally {
      runningRef.current = false;
      if (mountedRef.current) setProvisioning(false);
    }
  }, [getCommandFailed, locale, newKeyWarning]);

  const copy = async () => {
    if (!displayCommand) return;
    try {
      if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) {
        throw new Error("clipboard unavailable");
      }
      await navigator.clipboard.writeText(displayCommand);
      if (mountedRef.current) setCopyState("copied");
    } catch {
      if (mountedRef.current) setCopyState("error");
    }
  };

  return {
    variant,
    hasResource: resourceId !== null,
    command,
    keyToken,
    displayCommand,
    provisioning,
    error,
    copyState,
    docker,
    setDocker,
    provision,
    copy,
  };
}

function ConnectOptions({ connect }: { connect: ServerConnectState }) {
  const messages = useT().resources.connect;
  const { docker, setDocker } = connect;
  return (
    <div className="connect-docker">
      <button
        className="tg"
        type="button"
        role="switch"
        aria-checked={docker}
        onClick={() => setDocker(!docker)}
      >
        <span>{messages.countContainers}</span>
        <i />
      </button>
      <p className="note">{messages.rootRightsNote}</p>
    </div>
  );
}

export function ServerConnect({ connect }: { connect: ServerConnectState }) {
  const messages = useT().resources.connect;
  const actions = useT().resources.actions;
  const {
    variant,
    hasResource,
    command,
    keyToken,
    displayCommand,
    provisioning,
    error,
    copyState,
    provision,
    copy,
  } = connect;
  const isSubscription = variant === "subscription";
  const isBalance = variant === "balance";
  const isCollector = isSubscription || isBalance;
  const newKeyWarning = isBalance
    ? messages.balanceNewKeyWarning
    : isSubscription
      ? messages.subscriptionNewKeyWarning
      : messages.newKeyWarning;
  if (error) {
    return (
      <>
        <p className="note" role="alert">
          {error}
        </p>
        <button
          className="pill main"
          type="button"
          disabled={provisioning}
          onClick={() => void provision()}
        >
          <Icon name="refresh" size={16} />
          {actions.retry}
        </button>
        {isCollector ? null : <ConnectOptions connect={connect} />}
      </>
    );
  }
  if (!displayCommand && !provisioning) {
    return (
      <>
        <p className="note">
          {isBalance
            ? messages.balanceHasResourceNote(newKeyWarning)
            : isSubscription
              ? messages.subscriptionHasResourceNote(newKeyWarning)
              : hasResource
                ? messages.hasResourceNote(newKeyWarning)
                : messages.createNote}
        </p>
        <button className="pill main" type="button" onClick={() => void provision()}>
          <Icon name={isCollector ? "copy" : "server"} size={16} />
          {isCollector
            ? messages.subscriptionGetKey
            : hasResource
              ? messages.getNewCommand
              : messages.getCommand}
        </button>
        {isCollector ? null : <ConnectOptions connect={connect} />}
      </>
    );
  }
  return (
    <>
      <div className="cmd">
        <code>{displayCommand ?? messages.gettingCommand}</code>
      </div>
      <button
        className="pill main"
        type="button"
        onClick={() => void copy()}
        disabled={!displayCommand || provisioning}
      >
        <Icon name="copy" size={16} />
        {copyState === "copied" ? messages.copied : messages.copy}
      </button>
      {copyState === "error" ? (
        <p className="note" role="alert">
          {messages.copyFailed}
        </p>
      ) : null}
      {copyState === "copied" ? (
        <p className="note" role="status">
          {messages.copiedNote}
        </p>
      ) : null}
      {isCollector && keyToken ? (
        <p className="note" role="note">
          {messages.subscriptionKeyLabel} <code>{keyToken}</code>
        </p>
      ) : null}
      {isCollector ? null : (
        <p className="wait">
          <i className="pulse" />
          {messages.waitingServer}
        </p>
      )}
      <p className="note" role="note">
        {isCollector ? messages.subscriptionKeyOnceNote : messages.keyOnceNote}
      </p>
      {isCollector ? null : <ConnectOptions connect={connect} />}
    </>
  );
}

/** Подключение из карточки: свой сервер, от которого ещё не было замеров. */
export function ConnectSection({
  resourceId,
  onRefresh,
  pollIntervalMs,
}: {
  resourceId: string;
  onRefresh?: () => unknown;
  pollIntervalMs?: number;
}) {
  const messages = useT().resources.connect;
  const connect = useServerConnect(resourceId, onRefresh, {
    ...(pollIntervalMs === undefined ? {} : { pollIntervalMs }),
  });
  return (
    <section className="connect">
      <h3>{messages.sectionTitle}</h3>
      <ServerConnect connect={connect} />
    </section>
  );
}

/** Ключ сборщика оплат в карточке подписки: показывается один раз, новый отзывает старый. */
export function SubscriptionCollectorSection({
  resourceId,
}: {
  resourceId: string;
}) {
  const messages = useT().resources.connect;
  const connect = useServerConnect(resourceId, undefined, { variant: "subscription" });
  return (
    <section className="connect">
      <h3>{messages.subscriptionSectionTitle}</h3>
      <ServerConnect connect={connect} />
    </section>
  );
}

/** Ключ сборщика остатка в карточке долларового баланса. */
export function BalanceCollectorSection({
  resourceId,
}: {
  resourceId: string;
}) {
  const messages = useT().resources.connect;
  const connect = useServerConnect(resourceId, undefined, { variant: "balance" });
  return (
    <section className="connect">
      <h3>{messages.balanceSectionTitle}</h3>
      <ServerConnect connect={connect} />
    </section>
  );
}
