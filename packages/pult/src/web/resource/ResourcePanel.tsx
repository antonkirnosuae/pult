// TAS-1355: содержимое панели ресурса — просмотр, «Оплачено» и переход в правку.
// Панель только читает состояние и показывает то, что есть; отсутствующий
// показатель не превращается в ноль и не занимает строку.
import { useEffect, useRef, useState, useSyncExternalStore, type CSSProperties } from "react";
import { ANYMODEL_DEFAULT_RATE, type Check, type Locale } from "../../contract/index";
import { dictionaries } from "../../i18n/index";
import { useLocale, useT } from "../i18n";
import { Icon } from "../icons";
import type { PultStateController, PultStateResponse } from "../state";
import { usePanelsOptional, type PanelOpenOptions, type PanelSpec } from "../panels";
import {
  deriveResourceView,
  formatDuration,
  formatMoney,
  incidentHistoryTitle,
  needsServerConnect,
  payVerb,
  projectsForResource,
  resourceSubtitle,
  shortDateTimeLabel,
  shortDateLabel,
  type ResourceSubtitleInput,
  type FactView,
  type MeterView,
} from "./derive";
import { openResourceEditPanel } from "./ResourceEdit";
import {
  BalanceCollectorSection,
  ConnectSection,
  SubscriptionCollectorSection,
} from "./connect";
import { ServerLoadCharts } from "../load/ServerLoad";
import { useLoadAutoRefresh, useLoadOptional } from "../load/context";

export type ResourcePanelEnv = {
  controller: PultStateController;
  openPanel: (spec: PanelSpec, options?: PanelOpenOptions) => void;
  closePanel: (token?: number) => void;
  phone: boolean;
  initialState?: PultStateResponse | undefined;
  locale?: Locale | undefined;
};

const noopSubscribe = () => () => {};

function useControllerState(controller: PultStateController | undefined, initialState?: PultStateResponse) {
  const snapshot = useSyncExternalStore(
    controller ? controller.subscribe : noopSubscribe,
    controller ? controller.getSnapshot : () => null,
    controller ? controller.getSnapshot : () => null,
  );
  return snapshot?.data ?? initialState ?? null;
}

function meter(m: MeterView, key: string) {
  return (
    <div key={key} className={`meter ${m.warn ? "warn" : ""} ${m.dim ? "dim" : ""}`}>
      <span>{m.label}</span>
      <span>{m.valueText}</span>
      <div>
        <i style={{ width: `${Math.max(1, Math.min(100, m.percent))}%` }} />
      </div>
      {m.note ? <p>{m.note}</p> : null}
    </div>
  );
}

function checkKindLabel(check: Check, messages: ReturnType<typeof useT>["resources"]): string {
  if (check.kind === "site") return messages.checkKinds.site;
  if (check.kind === "backup") return messages.checkKinds.backup;
  if (check.kind === "connection") return messages.checkKinds.connection;
  if (check.kind === "domain") return messages.checkKinds.domain;
  return messages.checkKinds.service;
}

function checkDescription(
  check: Check,
  state: PultStateResponse,
  messages: ReturnType<typeof useT>["resources"],
  locale: Locale,
): { text: string; tone?: "red" } {
  const errorAt = check.lastErrorAt ? Date.parse(check.lastErrorAt) : null;
  const successAt = check.lastSuccessAt ? Date.parse(check.lastSuccessAt) : null;
  const failed =
    errorAt !== null &&
    Number.isFinite(errorAt) &&
    (successAt === null || !Number.isFinite(successAt) || errorAt >= successAt);
  const parts: string[] = [];
  const lastError = check.lastError?.trim();
  if (lastError) {
    const when = check.lastErrorAt ? shortDateTimeLabel(check.lastErrorAt, state.now, locale) : "";
    parts.push(messages.checks.error(failed, lastError, when));
  } else if (failed) {
    const when = check.lastErrorAt ? shortDateTimeLabel(check.lastErrorAt, state.now, locale) : "";
    parts.push(messages.checks.failed(when));
  }
  if (check.lastSuccessAt) {
    parts.push(messages.checks.success(shortDateTimeLabel(check.lastSuccessAt, state.now, locale)));
  }
  if (check.manual && check.kind === "backup") parts.push(messages.checks.manual);
  if ((check.consecutiveFailures ?? 0) > 0) {
    parts.push(messages.checks.failures(check.consecutiveFailures ?? 0));
  }
  if (check.certificateExpiresAt) {
    const expires = shortDateLabel(check.certificateExpiresAt, state.now, locale);
    if (expires) parts.push(messages.checks.certificate(expires));
  }
  if (parts.length === 0 && check.checkedAt) {
    parts.push(messages.checks.checkedAt(shortDateTimeLabel(check.checkedAt, state.now, locale)));
  }
  return { text: parts.join(", "), ...(failed ? { tone: "red" as const } : {}) };
}

function Facts({ facts }: { facts: FactView[] }) {
  return (
    <dl>
      {facts.map(([label, value]) => (
        <div key={label}>
          <dt>{label}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

function removeResourceFromState(
  state: PultStateResponse,
  resourceId: string,
  nowIso: string,
): PultStateResponse {
  return {
    ...state,
    resources: state.resources.filter((item) => item.id !== resourceId),
    measurements: state.measurements.filter((item) => item.resourceId !== resourceId),
    checks: state.checks.filter((item) => item.resourceId !== resourceId),
    modelLimits: state.modelLimits.filter((item) => item.resourceId !== resourceId),
    incidents: state.incidents.map((incident) =>
      incident.resourceId === resourceId
        ? { ...incident, resourceId: null, endedAt: incident.endedAt ?? nowIso }
        : incident,
    ),
    paymentLog: state.paymentLog.filter((item) => item.resourceId !== resourceId),
    payments: state.payments.filter((item) => item.resourceId !== resourceId),
  };
}

type PendingPaid = {
  /** Срок, который человек видел, когда нажал «Оплачено». */
  expected: string | null;
  /** Исход неизвестен: следующее нажатие только перечитывает состояние. */
  verify: boolean;
  /** Что сказать, когда срок на сервере оказался другим. */
  movedText: string;
  /** Что сказать, если перечитать снова не удалось. */
  failText: string;
};

function payloadPaidUntil(payload: unknown): string | null | undefined {
  if (!payload || typeof payload !== "object" || !("resource" in payload)) return undefined;
  const resource = (payload as { resource?: unknown }).resource;
  if (!resource || typeof resource !== "object" || !("paidUntil" in resource)) return undefined;
  const value = (resource as { paidUntil?: unknown }).paidUntil;
  return value === null || typeof value === "string" ? value : undefined;
}

export function ResourcePanelContent({
  resourceId,
  controller,
  openPanel,
  closePanel,
  phone,
  initialState,
  loadFirst = false,
}: ResourcePanelEnv & { resourceId: string; loadFirst?: boolean }) {
  const state = useControllerState(controller, initialState);
  const load = useLoadOptional();
  const locale = useLocale();
  const messages = useT().resources;
  const busyRef = useRef(false);
  const deletingRef = useRef(false);
  // Нажатие «Оплачено», исход которого человек ещё не видел подтверждённым.
  // Помнит срок, который был на экране: пока он не сверен с сервером, второй
  // POST не уходит. Фоновый опрос эту защиту не снимает, иначе повтор по
  // просьбе «попробуйте ещё раз» оплатил бы следующий период.
  const pendingPaidRef = useRef<PendingPaid | null>(null);
  const paidNoticeRef = useRef(false);
  const paidNoticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [paidNotice, setPaidNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [removed, setRemoved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [connectedService, setConnectedService] = useState<string | null>(null);
  const [connectedRate, setConnectedRate] = useState<number | null>(null);
  const [connectionsReloadKey, setConnectionsReloadKey] = useState(0);
  const panels = usePanelsOptional();
  const panelCount = panels?.stack.length ?? 0;
  const previousPanelCountRef = useRef(panelCount);
  const panelResourceKind = state?.resources.find((item) => item.id === resourceId)?.kind;

  // Панель сервера открывается из любого вида: историю нагрузки подпрашиваем
  // сразу, чтобы графики появились и без предварительного захода в «Нагрузку».
  const loadController = load?.controller ?? null;
  useEffect(() => {
    if (!loadController || !state) return;
    const resource = state.resources.find((item) => item.id === resourceId);
    const hasMeasurement = state.measurements.some((item) => item.resourceId === resourceId);
    if (resource?.kind === "server" && hasMeasurement) {
      void loadController.ensure(loadController.getSnapshot().range);
    }
  }, [loadController, resourceId, state]);
  const serverPanel =
    state?.resources.find((item) => item.id === resourceId)?.kind === "server";
  useLoadAutoRefresh(loadController, Boolean(load) && serverPanel);

  useEffect(
    () => () => {
      if (paidNoticeTimerRef.current !== null) {
        clearTimeout(paidNoticeTimerRef.current);
        paidNoticeTimerRef.current = null;
      }
    },
    [],
  );

  // Закрыли форму редактирования (например, подключили или отключили
  // сервис) — перечитываем подключения, чтобы карточка не осталась со старым
  // состоянием кнопки «Указать расход».
  useEffect(() => {
    if (panelCount < previousPanelCountRef.current) {
      setConnectionsReloadKey((value) => value + 1);
    }
    previousPanelCountRef.current = panelCount;
  }, [panelCount]);

  // У подключённого баланса расход в день может вести API (Timeweb) или поле
  // ждёт первого остатка — тогда кнопку «Указать расход» не предлагаем.
  useEffect(() => {
    if (panelResourceKind !== "balance") {
      setConnectedService(null);
      setConnectedRate(null);
      return;
    }
    let cancelled = false;
    void (async () => {
      try {
        const response = await controller.request("/api/connections", {
          credentials: "same-origin",
          headers: { Accept: "application/json" },
          cache: "no-store",
        });
        if (cancelled || !response.ok) return;
        const payload: unknown = await response.json().catch(() => null);
        if (cancelled || !payload || typeof payload !== "object") return;
        const list = (payload as { connections?: unknown }).connections;
        if (!Array.isArray(list)) return;
        const own = list.find(
          (item): item is { resourceId: string; service: string; rate?: unknown } =>
            Boolean(item) &&
            typeof item === "object" &&
            (item as { resourceId?: unknown }).resourceId === resourceId &&
            typeof (item as { service?: unknown }).service === "string",
        );
        const service = own?.service ?? null;
        setConnectedService(service);
        if (service === "anymodel") {
          const raw = own?.rate;
          setConnectedRate(
            typeof raw === "number" && Number.isFinite(raw) && raw > 0
              ? raw
              : ANYMODEL_DEFAULT_RATE,
          );
        } else {
          setConnectedRate(null);
        }
      } catch {
        // Список подключений недоступен — оставляем прежнее действие.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [connectionsReloadKey, controller, panelResourceKind, resourceId]);

  if (!state) return <p className="note">{messages.loading}</p>;
  if (removed) return null;
  const view = deriveResourceView(state, resourceId, locale);
  const resource = view.resource;
  if (!resource) return <p className="note">{messages.notFound}</p>;

  const openEdit = (focus?: "balanceDailySpend") => {
    if (deletingRef.current) return;
    openResourceEditPanel(
      { controller, openPanel, closePanel, phone, initialState: state, locale },
      resourceId,
      focus ? { focus } : {},
    );
  };

  const hasPeriod = resource.period === "month" || resource.period === "year";
  // Баланс не отмечают «Оплачено»: его срок считается от остатка и расхода,
  // и сервер всё равно пересчитает paidUntil из balanceDueDate. Чужой ресурс
  // тоже не наш: по макету «Оплачено» и просьбы указать период у него нет.
  const canPay =
    resource.ownership !== "other" &&
    resource.kind !== "balance" &&
    view.due !== null &&
    hasPeriod;
  const needsPeriod =
    resource.ownership !== "other" &&
    resource.kind !== "balance" &&
    view.due !== null &&
    !hasPeriod;

  const showPaidNotice = (until: string | null | undefined) => {
    if (!until) return;
    if (paidNoticeTimerRef.current !== null) clearTimeout(paidNoticeTimerRef.current);
    paidNoticeRef.current = true;
    setPaidNotice(until);
    paidNoticeTimerRef.current = setTimeout(() => {
      paidNoticeTimerRef.current = null;
      paidNoticeRef.current = false;
      setPaidNotice(null);
      setError((current) => (current === messages.paid.marked ? null : current));
    }, 5000);
  };

  /** Перечитать срок и решить, прошла ли оплата, начатая при `pending.expected`. */
  const settlePaid = async (pending: Omit<PendingPaid, "verify">) => {
    if (!(await controller.load())) {
      pendingPaidRef.current = { ...pending, verify: true };
      setError(pending.failText);
      return;
    }
    const fresh = controller.getSnapshot().data?.resources.find((item) => item.id === resourceId);
    const until = fresh?.paidUntil ?? null;
    if (fresh && until === pending.expected) {
      // Сервер мог принять запрос уже после этой сверки: срок помним дальше.
      pendingPaidRef.current = { ...pending, verify: false };
      setError(messages.paid.notMarked);
      return;
    }
    pendingPaidRef.current = null;
    setError(pending.movedText);
    showPaidNotice(until);
  };

  const sendPaid = async (expected: string | null) => {
    const lost = {
      expected,
      movedText: messages.paid.marked,
      failText: messages.paid.unknown,
    };
    const startedVersion = controller.getVersion();
    let response: Response;
    let payload: unknown = null;
    let bodyLost = false;
    try {
      response = await controller.request(`/api/resources/${encodeURIComponent(resourceId)}/paid`, {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ expectedPaidUntil: expected }),
      });
    } catch {
      return settlePaid(lost);
    }
    try {
      payload = await response.json();
    } catch {
      bodyLost = true;
    }
    if (response.status === 409) {
      return settlePaid({
        expected,
        movedText: messages.paid.moved,
        failText: messages.paid.movedReloadFailed,
      });
    }
    // 5xx — неопределённый исход: сервер мог провести оплату, а прокси вернуть
    // ошибку. То же с потерянным телом успешного ответа.
    if (response.status >= 500 || (response.ok && bodyLost)) return settlePaid(lost);
    pendingPaidRef.current = null;
    if (!response.ok) {
      const detail =
        payload && typeof payload === "object" && "error" in payload
          ? String((payload as { error?: unknown }).error ?? "")
          : "";
      setError(
        response.status === 400 && detail === "cannot_advance"
          ? messages.paid.specifyPeriod
          : messages.paid.failed,
      );
      return;
    }
    const result = await controller.applyMutationResponse(startedVersion, payload);
    if (result === "reload_failed") {
      const failText = messages.paid.markedReloadFailed;
      pendingPaidRef.current = {
        expected,
        movedText: messages.paid.marked,
        failText,
        verify: true,
      };
      setError(failText);
      showPaidNotice(payloadPaidUntil(payload));
      return;
    }
    const fresh = controller.getSnapshot().data?.resources.find((item) => item.id === resourceId);
    showPaidNotice(fresh ? fresh.paidUntil : payloadPaidUntil(payload));
  };

  const onPaid = async () => {
    if (busyRef.current || deletingRef.current || paidNoticeRef.current) return;
    const shown = resource.paidUntil ?? null;
    const pending = pendingPaidRef.current;
    if (pending && !pending.verify && shown !== pending.expected) {
      // Срок сдвинулся после «не отметилась»: показываем его, а не платим дальше.
      pendingPaidRef.current = null;
      setError(messages.paid.moved);
      showPaidNotice(shown);
      return;
    }
    busyRef.current = true;
    setBusy(true);
    setError(null);
    try {
      await (pending?.verify ? settlePaid(pending) : sendPaid(shown));
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const onDelete = async () => {
    if (deletingRef.current || busyRef.current) return;
    const held = projectsForResource(resource, state.projects);
    const heldText =
      held.length > 0
        ? messages.remove.held(held.join(", "))
        : messages.remove.noHeld;
    const message = messages.remove.confirm(resource.name, heldText);
    if (typeof window === "undefined" || typeof window.confirm !== "function") return;
    if (!window.confirm(message)) return;
    deletingRef.current = true;
    setDeleting(true);
    setError(null);
    try {
      const response = await controller.request(
        `/api/resources/${encodeURIComponent(resource.id)}`,
        {
          method: "DELETE",
          credentials: "same-origin",
          headers: { Accept: "application/json" },
        },
      );
      if (!response.ok) {
        setError(
          response.status === 404 ? messages.remove.notFound : messages.remove.failed,
        );
        return;
      }
      setRemoved(true);
      closePanel();
      controller.edit((current) => removeResourceFromState(current, resource.id, state.now));
    } catch {
      setError(messages.remove.network);
    } finally {
      deletingRef.current = false;
      setDeleting(false);
    }
  };

  const dueLeft = view.dueLate
    ? messages.sinceDate(shortDateLabel(view.due!, state.now, locale))
    : view.dateLabel;
  const nowMs = Date.parse(state.now);
  const showLoadCharts = Boolean(
    load?.snapshot.data &&
      resource.kind === "server" &&
      view.metrics.length > 0 &&
      (state.settings.showForeign || resource.ownership !== "other") &&
      Number.isFinite(nowMs),
  );

  const recentIds = new Set(view.recentIncidents.map((incident) => incident.id));
  const olderIncidents = view.incidents.filter(
    (incident) =>
      incident.id !== view.activeIncident?.id && !recentIds.has(incident.id),
  );

  const consoleUrl = resource.consoleUrl?.trim();
  const cabinet = consoleUrl ? (
    <a
      className="pill main"
      href={consoleUrl}
      target="_blank"
      rel="noopener noreferrer"
    >
      {payVerb(resource, locale)}
      <Icon name="external" size={16} />
    </a>
  ) : (
    <button className="pill main" type="button" disabled>
      {payVerb(resource, locale)}
      <Icon name="external" size={16} />
    </button>
  );
  const missingConsoleNote = consoleUrl ? null : (
    <p className="note" role="note">
      {messages.consoleMissing}
    </p>
  );
  const balanceConversionNote =
    resource.kind === "balance" &&
    connectedService === "anymodel" &&
    connectedRate !== null
      ? messages.connections.anymodelNote(formatMoney(connectedRate, "USD", locale))
      : null;

  const loadSection = view.metrics.length > 0 ? (
    <section>
      <h3>
        {messages.loadTitle}
        {view.measurementTime ? (
          <span className="at">{messages.measuredAt(view.measurementTime)}</span>
        ) : null}
      </h3>
      {showLoadCharts ? (
        <ServerLoadCharts
          state={state}
          resourceId={resource.id}
          nowMs={Number.isFinite(nowMs) ? nowMs : 0}
        />
      ) : (
        <>
          {load?.snapshot.error ? (
            <>
              <p className="note err" role="alert">
                {load.snapshot.error}
              </p>
              <button
                className="pill"
                type="button"
                onClick={() => void load.controller.retry()}
              >
                {messages.actions.retry}
              </button>
            </>
          ) : null}
          {view.metrics.map((item) => meter(item, `metric-${item.label}`))}
        </>
      )}
    </section>
  ) : null;

  return (
    <>
      {loadFirst ? loadSection : null}
      {view.activeIncident ? (
        <section className="when" style={{ "--tone": "var(--red)" } as CSSProperties}>
          <b>{view.activeIncidentTitle}</b>
          {view.activeIncidentText ? (
            <p>
              <span>{view.activeIncidentText}</span>
            </p>
          ) : null}
        </section>
      ) : null}
      {!view.activeIncident && view.silent ? (
        <section
          className="when"
          style={{
            "--tone": `var(--${view.silent.tone})`,
          } as CSSProperties}
        >
          <b>{view.silent.title}</b>
          {view.silent.text ? (
            <p>
              <span>{view.silent.text}</span>
            </p>
          ) : null}
        </section>
      ) : null}

      {view.due ? (
        <section
          className={`when ${view.activeIncident || view.silent ? "second" : ""}`}
          style={
            {
              "--tone": `var(--${view.dueTone === "strip" ? "strip" : view.dueTone})`,
              "--p": `${view.duePercent}%`,
            } as CSSProperties
          }
        >
          <b>{view.dueLabel}</b>
          <p>
            {dueLeft ? <span>{dueLeft}</span> : null}
            {view.priceText ? <span>{view.priceText}</span> : null}
          </p>
          {balanceConversionNote ? (
            <p className="note" role="note">
              {balanceConversionNote}
            </p>
          ) : null}
          {view.dueLate ? null : <i className="run" />}
          <div className="btns">
            {cabinet}
            {canPay ? (
              paidNotice ? (
                <button className="pill" type="button" disabled>
                  {messages.paid.until(shortDateLabel(paidNotice, state.now, locale) || paidNotice)}
                </button>
              ) : (
                <button
                  className="pill"
                  type="button"
                  disabled={deleting || busy}
                  aria-busy={busy}
                  onClick={onPaid}
                >
                  {messages.paid.markButton}
                </button>
              )
            ) : needsPeriod ? (
              <button
                className="pill"
                type="button"
                disabled={deleting || busy}
                onClick={() => openEdit()}
              >
                {messages.actions.setPeriod}
              </button>
            ) : null}
            <button
              className="pill"
              type="button"
              disabled={deleting || busy}
              onClick={() => openEdit()}
            >
              {messages.actions.edit}
            </button>
            <button
              className="pill"
              type="button"
              disabled={deleting || busy}
              aria-busy={deleting}
              onClick={() => void onDelete()}
            >
              {messages.actions.remove}
            </button>
          </div>
          {missingConsoleNote}
          {error ? (
            <p className={error === messages.paid.marked ? "note" : "note err"} role="alert">
              {error}
            </p>
          ) : null}
        </section>
      ) : (
        <section className="when plain">
          <b>{messages.noDue}</b>
          {view.priceText ? (
            <p>
              <span>{view.priceText}</span>
            </p>
          ) : null}
          {balanceConversionNote ? (
            <p className="note" role="note">
              {balanceConversionNote}
            </p>
          ) : null}
          <div className="btns">
            {cabinet}
            {resource.kind !== "balance" ? (
              <button
                className="pill"
                type="button"
                disabled={deleting || busy}
                onClick={() => openEdit()}
              >
                {messages.actions.setDueDate}
              </button>
            ) : connectedService !== null &&
              (connectedService === "timeweb" ||
                connectedService === "dataimpulse" ||
                !resource.balance) ? null : resource.balance?.unit === "GB" ? null : (
              <button
                className="pill"
                type="button"
                disabled={deleting || busy}
                onClick={() => openEdit("balanceDailySpend")}
              >
                {messages.actions.setDailySpend}
              </button>
            )}
            <button
              className="pill"
              type="button"
              disabled={deleting || busy}
              onClick={() => openEdit()}
            >
              {messages.actions.edit}
            </button>
            <button
              className="pill"
              type="button"
              disabled={deleting || busy}
              aria-busy={deleting}
              onClick={() => void onDelete()}
            >
              {messages.actions.remove}
            </button>
          </div>
          {missingConsoleNote}
          {error ? (
            <p className={error === messages.paid.marked ? "note" : "note err"} role="alert">
              {error}
            </p>
          ) : null}
        </section>
      )}

      {needsServerConnect(state, resource) ? (
        <ConnectSection
          key="connect"
          resourceId={resource.id}
          onRefresh={() => controller.load()}
          pollIntervalMs={1500}
        />
      ) : null}

      {resource.kind === "subscription" && resource.ownership !== "other" ? (
        <SubscriptionCollectorSection key="collector" resourceId={resource.id} />
      ) : null}

      {resource.kind === "balance" &&
      resource.ownership !== "other" &&
      resource.currency === "USD" &&
      resource.balance?.unit !== "GB" &&
      connectedService === null ? (
        <BalanceCollectorSection key="balance-collector" resourceId={resource.id} />
      ) : null}

      {view.holds.length > 0 || resource.note ? (
        <section>
          {view.holds.length > 0 ? (
            <>
              <h3>{view.holdsTitle}</h3>
              <ul className={`holds ${view.activeIncident ? "red" : ""}`}>
                {view.holds.map((item) => (
                  <li key={item}>{item}</li>
                ))}
              </ul>
            </>
          ) : null}
          {resource.note ? <p className="note">{resource.note}</p> : null}
        </section>
      ) : null}

      {view.limits.length > 0 ? (
        <section>
          <h3>{messages.limitTitle}</h3>
          {view.limits.map((item) => meter(item, `limit-${item.label}`))}
        </section>
      ) : null}

      {loadFirst ? null : loadSection}

      {view.recentIncidents.length > 0 ? (
        <section>
          <h3>{messages.last30Days}</h3>
          <div className="hist">
            {view.recentIncidents.map((incident) => {
              const nowMs = Date.parse(state.now);
              const started = Date.parse(incident.startedAt);
              const left =
                Number.isFinite(nowMs) && Number.isFinite(started)
                  ? Math.max(0, Math.min(100, (1 - (nowMs - started) / 86_400_000 / 30) * 100))
                  : 0;
              return <i key={incident.id} style={{ left: `${left}%` }} />;
            })}
          </div>
          {view.recentIncidents.map((incident) => {
            const date = shortDateLabel(incident.startedAt, state.now, locale);
            const duration =
              incident.endedAt && Number.isFinite(Date.parse(incident.endedAt))
                ? formatDuration(
                    Date.parse(incident.endedAt) - Date.parse(incident.startedAt),
                    locale,
                  )
                : "";
            const title = incidentHistoryTitle(incident, locale);
            const describesState =
              title.includes("не отвеча") ||
              title.includes("не проход") ||
              title.includes("не работ") ||
              /not respond|fail|not work/i.test(title);
            const text = describesState
              ? title
              : duration
                ? `${messages.incidentWasDown(duration)}${title ? `, ${title}` : ""}`
                : title;
            return (
              <p className="note" key={incident.id}>
                {date} {text}
              </p>
            );
          })}
        </section>
      ) : null}

      {olderIncidents.length > 0 ? (
        <section>
          <h3>{messages.incidentsTitle}</h3>
          <ul className="holds">
            {olderIncidents.map((incident) => (
              <li key={incident.id}>
                {shortDateTimeLabel(incident.startedAt, state.now, locale)}{" "}
                {incidentHistoryTitle(incident, locale)}
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {view.checks.length > 0 ? (
        <section>
          <h3>{messages.checksTitle}</h3>
          <dl>
            {view.checks.map((check) => {
              const description = checkDescription(check, state, messages, locale);
              return (
                <div key={check.id}>
                  <dt>{checkKindLabel(check, messages)}</dt>
                  <dd>
                    <span>{check.target}</span>
                    {description.text ? (
                      <>
                        {" "}
                        <span style={description.tone === "red" ? { color: "var(--red-ink)" } : undefined}>
                          {description.text}
                        </span>
                      </>
                    ) : null}
                  </dd>
                </div>
              );
            })}
          </dl>
        </section>
      ) : null}

      {view.facts.length > 0 ? (
        <section>
          <Facts facts={view.facts} />
        </section>
      ) : null}
    </>
  );
}

export function resourcePanelSub(resource: ResourceSubtitleInput, locale: Locale = "ru"): string {
  return resourceSubtitle(resource, locale);
}

export function resourcePanelSpec(
  env: ResourcePanelEnv,
  resource: {
    id: string;
    name: string;
    hoster?: string | null | undefined;
    location?: string | null | undefined;
    ownership?: string | undefined;
  },
  options: { loadFirst?: boolean } = {},
): PanelSpec {
  const title = resource.name || resource.id;
  const locale = env.locale ?? "ru";
  return {
    variant: "res",
    title,
    sub: resourcePanelSub(resource, locale),
    ariaLabel: dictionaries[locale].resources.panelLabel(title),
    content: (
      <ResourcePanelContent
        {...env}
        resourceId={resource.id}
        loadFirst={options.loadFirst === true}
      />
    ),
  };
}

export function openResourcePanel(
  env: ResourcePanelEnv,
  resourceId: string,
  options: { loadFirst?: boolean; replace?: boolean } = {},
): void {
  const state = env.controller.getSnapshot().data ?? env.initialState;
  const resource = state?.resources.find((item) => item.id === resourceId);
  if (!resource) return;
  env.openPanel(
    resourcePanelSpec(env, resource, options),
    options.replace ? { replace: true } : undefined,
  );
}

