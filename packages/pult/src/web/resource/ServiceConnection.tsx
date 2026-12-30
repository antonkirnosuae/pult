// PULT-63: подключение сервиса к балансу в карточке ресурса. Ключ вводит
// человек в вебе, после сохранения поле очищается; в ответах сервера и в
// состоянии браузера ключ не хранится.
import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  ANYMODEL_DEFAULT_RATE,
  connectionPollReasonSchema,
  connectionServiceEnabled,
  connectionServiceSchema,
  connectionServiceSupportsCurrency,
  connectionServiceSupportsKind,
  enabledConnectionServicesForKind,
  formatMoney,
  type ConnectionPollReason,
  type ConnectionService,
  type Currency,
  type ResourceKind,
} from "../../contract/index";
import type { Messages, ResourcesMessages } from "../../i18n/index";
import { useLocale, useT } from "../i18n";
import type { PultStateController } from "../state";
import { shortDateTimeLabel } from "./derive";

export type ConnectionView = {
  service: ConnectionService;
  resourceId: string;
  updatedAt: string;
  polledAt: string | null;
  pollResult: string | null;
  pollReason: ConnectionPollReason | null;
  rate?: number;
};

type ConnectionsResponse = {
  available: boolean;
  connections: ConnectionView[];
};

function enabledServices(): readonly ConnectionService[] {
  return connectionServiceSchema.options.filter(
    (service) => connectionServiceEnabled[service],
  );
}

const SERVICE_KEYS_URL: Record<ConnectionService, string> = {
  openrouter: "https://openrouter.ai/keys",
  deepseek: "https://platform.deepseek.com/api_keys",
  timeweb: "https://timeweb.cloud/my/api-keys",
  deepgram: "https://console.deepgram.com/",
  fal: "https://fal.ai/dashboard/keys",
  proxyapi: "https://console.proxyapi.ru/",
  twocaptcha: "https://2captcha.com/setting",
  dataimpulse: "https://dataimpulse.com/",
  mobileproxy: "https://mobileproxy.space/",
  apify: "https://console.apify.com/settings/integrations",
  anymodel: "https://anymodel.org/",
  upcloud: "https://hub.upcloud.com/",
};

function isService(value: unknown): value is ConnectionService {
  return (
    typeof value === "string" &&
    (enabledServices() as readonly string[]).includes(value)
  );
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function isPollReason(value: unknown): value is ConnectionPollReason {
  return (
    typeof value === "string" &&
    (connectionPollReasonSchema.options as readonly string[]).includes(value)
  );
}

/**
 * Разбор записи подключения. Старый сервер (до PULT-63) не присылал
 * `pollReason` — читаем его как null, чтобы новый веб работал со старым API.
 */
function normalizeConnection(value: unknown): ConnectionView | null {
  if (!value || typeof value !== "object") return null;
  const item = value as Record<string, unknown>;
  if (
    !isService(item.service) ||
    typeof item.resourceId !== "string" ||
    typeof item.updatedAt !== "string" ||
    !isNullableString(item.polledAt) ||
    !isNullableString(item.pollResult)
  ) {
    return null;
  }
  const pollReason: ConnectionPollReason | null =
    item.pollReason === undefined || item.pollReason === null
      ? null
      : isPollReason(item.pollReason)
        ? item.pollReason
        : "unknown";
  let rate: number | undefined;
  if (item.rate !== undefined && item.rate !== null) {
    if (typeof item.rate !== "number" || !Number.isFinite(item.rate) || item.rate <= 0) {
      return null;
    }
    rate = item.rate;
  }
  return {
    service: item.service,
    resourceId: item.resourceId,
    updatedAt: item.updatedAt,
    polledAt: item.polledAt,
    pollResult: item.pollResult,
    pollReason,
    ...(rate === undefined ? {} : { rate }),
  };
}

function parseConnectionsResponse(value: unknown): ConnectionsResponse | null {
  if (!value || typeof value !== "object") return null;
  const payload = value as Record<string, unknown>;
  if (typeof payload.available !== "boolean" || !Array.isArray(payload.connections)) {
    return null;
  }
  const connections: ConnectionView[] = [];
  for (const raw of payload.connections) {
    // Сервер мог прислать сохранённое подключение выключенного сервиса или
    // сервиса, которого этот веб ещё не знает: пропускаем запись, а не
    // отвергаем весь список подключений.
    const service =
      raw && typeof raw === "object" && !Array.isArray(raw)
        ? (raw as Record<string, unknown>).service
        : undefined;
    if (!isService(service)) continue;
    const item = normalizeConnection(raw);
    if (!item) return null;
    connections.push(item);
  }
  return { available: payload.available, connections };
}

function effectiveReason(connection: ConnectionView): ConnectionPollReason {
  if (connection.pollReason !== null) return connection.pollReason;
  if (connection.pollResult === "ok") return "ok";
  return "unknown";
}

function saveErrorMessage(
  status: number,
  payload: unknown,
  messages: ResourcesMessages,
  errors: Messages["errors"],
): string {
  const detail =
    payload && typeof payload === "object" && "error" in payload
      ? String((payload as { error?: unknown }).error ?? "")
      : "";
  if (status === 503 || detail === "secrets_unavailable") return errors.secretsUnavailable;
  if (status === 409 && detail === "resource_taken") return messages.connections.resourceTaken;
  if (status === 409 && detail === "service_taken") return messages.connections.serviceTakenByOther;
  if (status === 400 && detail === "not_balance") return messages.connections.notBalance;
  if (status === 400 && detail === "not_supported") return messages.connections.notSupported;
  if (status === 400 && detail === "not_usd") return messages.connections.notUsd;
  if (status === 404) return messages.connections.notFound;
  if (status === 400) return messages.connections.keyInvalid;
  return messages.connections.saveFailed;
}

function parseRate(value: string): number | null {
  const normalized = value.replace(/[\s\u00a0]/g, "").replace(",", ".");
  if (!/^(?:\d+\.?\d*|\.\d+)$/.test(normalized)) return null;
  const number = Number(normalized);
  return Number.isFinite(number) && number > 0 ? number : null;
}

export function ServiceConnectionSection({
  resourceId,
  resourceKind = "balance",
  resourceCurrency,
  controller,
  now,
  onConnectionChange,
}: {
  resourceId: string;
  resourceKind?: ResourceKind;
  resourceCurrency?: Currency | null;
  controller: PultStateController;
  now: string | undefined;
  onConnectionChange: (service: ConnectionService | null, refresh?: boolean) => void;
}): ReactNode {
  const locale = useLocale();
  const messages = useT().resources;
  const errors = useT().errors;
  const text = messages.connections;
  const [phase, setPhase] = useState<"loading" | "ready" | "error">("loading");
  const [available, setAvailable] = useState(true);
  const [connections, setConnections] = useState<ConnectionView[]>([]);
  const [reloadKey, setReloadKey] = useState(0);
  const allowedServices = enabledConnectionServicesForKind(
    resourceKind === "subscription" ? "subscription" : "balance",
  ).filter(
    (service) =>
      resourceCurrency === undefined ||
      connectionServiceSupportsCurrency(service, resourceCurrency),
  );
  const [selectedService, setSelectedService] = useState<ConnectionService>(
    () => allowedServices[0] ?? "openrouter",
  );
  const effectiveService = allowedServices.includes(selectedService)
    ? selectedService
    : allowedServices[0] ?? selectedService;
  const isUpCloud = effectiveService === "upcloud";
  const needsCredentials = effectiveService === "dataimpulse" || isUpCloud;
  const [keyValue, setKeyValue] = useState("");
  const [loginValue, setLoginValue] = useState("");
  const [passwordValue, setPasswordValue] = useState("");
  const [rateValue, setRateValue] = useState(String(ANYMODEL_DEFAULT_RATE));
  const [busy, setBusy] = useState<"save" | "disconnect" | "rate" | null>(null);
  const busyRef = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const connection = connections.find((item) => item.resourceId === resourceId) ?? null;
  const resources = controller.getSnapshot().data?.resources ?? [];
  const takenByOther =
    connection === null && allowedServices.length > 0
      ? connections.find((item) => {
          if (item.service !== effectiveService || item.resourceId === resourceId) return false;
          const other = resources.find((candidate) => candidate.id === item.resourceId);
          return Boolean(other && connectionServiceSupportsKind(effectiveService, other.kind));
        }) ?? null
      : null;

  useEffect(() => {
    let cancelled = false;
    setPhase("loading");
    void (async () => {
      try {
        const response = await controller.request("/api/connections", {
          credentials: "same-origin",
          headers: { Accept: "application/json" },
          cache: "no-store",
        });
        if (cancelled) return;
        if (response.status === 401) return;
        if (!response.ok) {
          setPhase("error");
          return;
        }
        const payload: unknown = await response.json().catch(() => null);
        if (cancelled) return;
        const parsed = parseConnectionsResponse(payload);
        if (!parsed) {
          setPhase("error");
          return;
        }
        setAvailable(parsed.available);
        setConnections(parsed.connections);
        setPhase("ready");
        onConnectionChange(
          parsed.connections.find((item) => item.resourceId === resourceId)?.service ?? null,
        );
      } catch {
        if (!cancelled) setPhase("error");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [controller, onConnectionChange, reloadKey, resourceId]);

  useEffect(() => {
    if (connection) setSelectedService(connection.service);
  }, [connection?.service]);

  useEffect(() => {
    if (effectiveService !== "anymodel") return;
    setRateValue(String(connection?.rate ?? ANYMODEL_DEFAULT_RATE));
  }, [effectiveService, connection?.service, connection?.rate]);

  const onSaveKey = async () => {
    if (busyRef.current) return;
    if (takenByOther) {
      // Сообщение о занятом сервисе уже показано над полем ключа.
      setError(null);
      return;
    }
    const key = keyValue.trim();
    const login = loginValue.trim();
    const password = passwordValue.trim();
    if (needsCredentials ? !login || !password : !key) {
      setError(
        needsCredentials
          ? isUpCloud
            ? text.upcloudCredentialsRequired
            : text.credentialsRequired
          : text.keyRequired,
      );
      return;
    }
    let rate: number | undefined;
    if (effectiveService === "anymodel") {
      const parsedRate = parseRate(rateValue);
      if (parsedRate === null) {
        setError(text.rateInvalid);
        return;
      }
      rate = parsedRate;
    }
    busyRef.current = true;
    setBusy("save");
    setError(null);
    setNotice(null);
    try {
      const response = await controller.request(
        `/api/connections/${encodeURIComponent(effectiveService)}`,
        {
          method: "PUT",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json", Accept: "application/json" },
          body: JSON.stringify(
            needsCredentials
              ? { resourceId, login, password }
              : { resourceId, key, ...(rate === undefined ? {} : { rate }) },
          ),
        },
      );
      if (response.status === 401) return;
      const payload: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        setError(saveErrorMessage(response.status, payload, messages, errors));
        return;
      }
      // Ключ больше не нужен в форме и не показывается обратно.
      setKeyValue("");
      setLoginValue("");
      setPasswordValue("");
      const saved = normalizeConnection(payload);
      if (!saved) {
        setReloadKey((value) => value + 1);
        setError(text.saveFailed);
        return;
      }
      setConnections((current) => [
        ...current.filter(
          (item) =>
            item.service !== saved.service && item.resourceId !== saved.resourceId,
        ),
        saved,
      ]);
      setNotice(text.saved);
      onConnectionChange(saved.service, true);
    } catch {
      setError(text.saveNetwork);
    } finally {
      busyRef.current = false;
      setBusy(null);
    }
  };

  const onSaveRate = async () => {
    if (!connection || busyRef.current) return;
    const parsedRate = parseRate(rateValue);
    if (parsedRate === null) {
      setError(text.rateInvalid);
      return;
    }
    busyRef.current = true;
    setBusy("rate");
    setError(null);
    setNotice(null);
    try {
      const response = await controller.request(
        `/api/connections/${encodeURIComponent(connection.service)}`,
        {
          method: "PUT",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json", Accept: "application/json" },
          body: JSON.stringify({ resourceId, rate: parsedRate }),
        },
      );
      if (response.status === 401) return;
      const payload: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        setError(
          response.status === 400 ? text.rateInvalid : text.rateSaveFailed,
        );
        return;
      }
      const saved = normalizeConnection(payload);
      if (!saved) {
        setReloadKey((value) => value + 1);
        setError(text.rateSaveFailed);
        return;
      }
      setConnections((current) => [
        ...current.filter(
          (item) => item.service !== saved.service && item.resourceId !== saved.resourceId,
        ),
        saved,
      ]);
      setNotice(text.rateSaved);
      onConnectionChange(saved.service);
    } catch {
      setError(text.rateSaveNetwork);
    } finally {
      busyRef.current = false;
      setBusy(null);
    }
  };

  const onDisconnect = async () => {
    if (!connection || busyRef.current) return;
    const service = connection.service;
    busyRef.current = true;
    setBusy("disconnect");
    setError(null);
    setNotice(null);
    try {
      const response = await controller.request(
        `/api/connections/${encodeURIComponent(service)}`,
        {
          method: "DELETE",
          credentials: "same-origin",
          headers: { Accept: "application/json" },
        },
      );
      if (response.status === 401) return;
      if (!response.ok && response.status !== 404) {
        setError(text.disconnectFailed);
        return;
      }
      setConnections((current) => current.filter((item) => item.service !== service));
      setKeyValue("");
      setLoginValue("");
      setPasswordValue("");
      onConnectionChange(null, true);
    } catch {
      setError(text.disconnectNetwork);
    } finally {
      busyRef.current = false;
      setBusy(null);
    }
  };

  const header = <h3>{text.title}</h3>;

  if (phase === "loading") {
    return (
      <div className="fld service-connection">
        {header}
        <p className="note">{text.loading}</p>
      </div>
    );
  }

  if (phase === "error") {
    return (
      <div className="fld service-connection">
        {header}
        <p className="note err" role="alert">
          {text.loadFailed}
        </p>
        <button
          className="pill"
          type="button"
          onClick={() => setReloadKey((value) => value + 1)}
        >
          {messages.actions.retry}
        </button>
      </div>
    );
  }

  const serviceIds = allowedServices;
  const serviceInfo = text.services[effectiveService];
  const reason: ConnectionPollReason = connection ? effectiveReason(connection) : "ok";
  const when = connection?.polledAt
    ? shortDateTimeLabel(connection.polledAt, now ?? new Date().toISOString(), locale)
    : null;

  return (
    <div className="fld service-connection">
      {header}
      {!available ? (
        <p className="note err" role="alert">
          {text.unavailable}
        </p>
      ) : null}

      <label>
        {text.service}
        <select
          name="connectionService"
          aria-label={text.service}
          value={effectiveService}
          disabled={connection !== null || !available || serviceIds.length === 0}
          onChange={(event) => setSelectedService(event.target.value as ConnectionService)}
        >
          {serviceIds.map((service) => (
            <option key={service} value={service}>
              {text.serviceOptions[service]}
            </option>
          ))}
        </select>
      </label>
      {connection ? <p className="note">{text.serviceLocked}</p> : null}
      {serviceIds.length === 0 ? <p className="note">{text.noServices}</p> : null}

      {takenByOther ? (
        <p className="note err" role="alert">
          {text.serviceTakenByOther}
        </p>
      ) : null}

      {connection ? (
        <div className="conn-status" role={reason === "ok" ? "status" : "alert"}>
          {when === null ? (
            <p className="note">{text.notUpdated}</p>
          ) : reason === "ok" ? (
            <p className="note">{text.updatedAt(when)}</p>
          ) : (
            <>
              <p className="note err">{text.reasons[reason]}</p>
              <p className="note">{text.lastAttemptAt(when)}</p>
            </>
          )}
        </div>
      ) : null}

      <p className="note">{serviceInfo.where}</p>
      <p className="note">
        <a
          href={SERVICE_KEYS_URL[effectiveService]}
          target="_blank"
          rel="noopener noreferrer"
        >
          {serviceInfo.link}
        </a>
      </p>
      <p className="note">{serviceInfo.access}</p>

      {effectiveService === "anymodel" ? (
        <>
          <p className="note" role="note">
            {text.anymodelNote(
              formatMoney(connection?.rate ?? ANYMODEL_DEFAULT_RATE, "USD", locale),
            )}
          </p>
          <label>
            {text.rate}
            <input
              name="connectionRate"
              aria-label={text.rate}
              type="text"
              inputMode="decimal"
              autoComplete="off"
              value={rateValue}
              disabled={!available || busy !== null}
              onChange={(event) => setRateValue(event.target.value)}
              onKeyDown={(event) => {
                if (event.key !== "Enter") return;
                event.preventDefault();
                event.stopPropagation();
                if (connection) void onSaveRate();
                else void onSaveKey();
              }}
            />
          </label>
        </>
      ) : null}

      {needsCredentials ? (
        <>
          <p className="note">
            {isUpCloud ? text.upcloudCredentialsHint : text.credentialsHint}
          </p>
          <label>
            {isUpCloud ? text.upcloudLogin : text.login}
            <input
              name="connectionLogin"
              aria-label={isUpCloud ? text.upcloudLogin : text.login}
              type="text"
              autoComplete="off"
              value={loginValue}
              disabled={!available || busy !== null}
              onChange={(event) => setLoginValue(event.target.value)}
              onKeyDown={(event) => {
                if (event.key !== "Enter") return;
                event.preventDefault();
                event.stopPropagation();
                void onSaveKey();
              }}
            />
          </label>
          <label>
            {isUpCloud ? text.upcloudPassword : text.password}
            <input
              name="connectionPassword"
              aria-label={isUpCloud ? text.upcloudPassword : text.password}
              type="password"
              autoComplete="off"
              value={passwordValue}
              disabled={!available || busy !== null}
              onChange={(event) => setPasswordValue(event.target.value)}
              onKeyDown={(event) => {
                if (event.key !== "Enter") return;
                event.preventDefault();
                event.stopPropagation();
                void onSaveKey();
              }}
            />
          </label>
        </>
      ) : (
        <>
          <p className="note">{text.keyHint}</p>
          <label>
            {text.key}
            <input
              name="connectionKey"
              aria-label={text.key}
              type="password"
              autoComplete="off"
              placeholder={text.keyPlaceholder}
              value={keyValue}
              disabled={!available || busy !== null}
              onChange={(event) => setKeyValue(event.target.value)}
              onKeyDown={(event) => {
                if (event.key !== "Enter") return;
                // Enter в поле ключа подключает/заменяет ключ, а не отправляет
                // форму ресурса целиком.
                event.preventDefault();
                event.stopPropagation();
                void onSaveKey();
              }}
            />
          </label>
        </>
      )}

      <div className="conn-actions">
        <button
          className="pill main"
          type="button"
          disabled={
            !available || busy !== null || takenByOther !== null || serviceIds.length === 0
          }
          aria-busy={busy === "save"}
          onClick={() => void onSaveKey()}
        >
          {connection ? text.replaceKey : text.connect}
        </button>
        {connection && effectiveService === "anymodel" ? (
          <button
            className="pill"
            type="button"
            disabled={!available || busy !== null || takenByOther !== null}
            aria-busy={busy === "rate"}
            onClick={() => void onSaveRate()}
          >
            {text.rateSave}
          </button>
        ) : null}
        {connection ? (
          <button
            className="pill"
            type="button"
            disabled={busy !== null}
            aria-busy={busy === "disconnect"}
            onClick={() => void onDisconnect()}
          >
            {text.disconnect}
          </button>
        ) : null}
      </div>

      {notice ? (
        <p className="note" role="status">
          {notice}
        </p>
      ) : null}
      {error ? (
        <p className="note err" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}

