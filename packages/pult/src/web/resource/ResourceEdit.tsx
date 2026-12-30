// TAS-1355: правка всех полей ресурса. Цена и «оплачен до» могут остаться
// пустыми (null); ошибка сервера показывается у поля, введённое не теряется;
// закрытие с несохранёнными правками спрашивает.
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import {
  connectionServiceSupportsKind,
  isAiSubscription,
  moscowDateParts,
  resourceOwnershipSchema,
  type ConnectionService,
  type Currency,
  type Locale,
  type Resource,
  type ResourceKind,
  type ResourceOwnership,
  type ResourcePeriod,
} from "../../contract/index";
import { dictionaries, type ResourcesMessages } from "../../i18n/index";

type ResourcePayment = "auto" | "manual";
import { useLocale, useT } from "../i18n";
import { Icon } from "../icons";
import type { PultStateController, PultStateResponse } from "../state";
import { usePanelToken } from "../panels";
import type { PanelOpenOptions, PanelSpec } from "../panels";
import { NBSP, shortDateTimeLabel } from "./derive";
import {
  findCreatedResource,
  normalizeHoster,
  type PendingResourceCreate,
} from "./pendingCreate";
import { ServiceConnectionSection } from "./ServiceConnection";

export type EditGuard = {
  dirty: boolean;
  saving: boolean;
  blocked: boolean;
  subscribe: (listener: () => void) => () => void;
  updateSaving: (saving: boolean) => void;
  updateBlocked: (blocked: boolean) => void;
};

export type SubmitHolder = {
  current: (() => void) | null;
};

export type ResourceEditEnv = {
  controller: PultStateController;
  openPanel: (spec: PanelSpec, options?: PanelOpenOptions) => void;
  closePanel: (token?: number) => void;
  phone: boolean;
  initialState?: PultStateResponse | undefined;
  locale?: Locale | undefined;
};

const DAY_MS = 86_400_000;

type Draft = {
  priceText: string;
  currency: Currency | null;
  period: ResourcePeriod;
  paidUntil: string | null;
  payment: ResourcePayment;
  kind: ResourceKind;
  name: string;
  hoster: string;
  location: string;
  consoleUrl: string;
  siteUrl: string;
  required: boolean;
  isAi: boolean | null;
  ownership: ResourceOwnership;
  projectIds: string[];
  breaksWithout: string;
  note: string;
  quotaAccount: string;
  balanceAmount: string;
  balanceDailySpend: string;
};

function formatPriceInput(price: number | null | undefined, locale: Locale = "ru"): string {
  if (price === null || price === undefined) return "";
  const decimal = locale === "en" ? "." : ",";
  const raw = Number.isInteger(price) ? String(price) : String(price).replace(".", decimal);
  const [whole = "0", fractional] = raw.split(".");
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, NBSP);
  return fractional ? `${grouped}${decimal}${fractional}` : grouped;
}

function draftFromResource(resource: Resource, locale: Locale = "ru"): Draft {
  return {
    priceText: formatPriceInput(resource.price, locale),
    currency: resource.currency ?? null,
    period: resource.period ?? null,
    paidUntil: resource.paidUntil ?? null,
    payment: resource.payment,
    kind: resource.kind,
    name: resource.name,
    hoster: resource.hoster ?? "",
    location: resource.location ?? "",
    consoleUrl: resource.consoleUrl ?? "",
    siteUrl: resource.siteUrl ?? "",
    required: resource.required !== false,
    isAi: resource.isAi ?? null,
    ownership: resource.ownership,
    projectIds: [...(resource.projectIds ?? [])],
    breaksWithout: resource.breaksWithout ?? "",
    note: resource.note ?? "",
    quotaAccount: resource.quotaAccount ?? "",
    balanceAmount: resource.balance ? formatPriceInput(resource.balance.amount, locale) : "",
    balanceDailySpend:
      resource.balance && resource.balance.dailySpend !== null
        ? formatPriceInput(resource.balance.dailySpend, locale)
        : "",
  };
}

/** TAS-1357: пустая форма создания; вид по умолчанию — сервер. */
function emptyDraft(kind: ResourceKind = "server"): Draft {
  return {
    priceText: "",
    currency: null,
    period: null,
    paidUntil: null,
    payment: "manual",
    kind,
    name: "",
    hoster: "",
    location: "",
    consoleUrl: "",
    siteUrl: "",
    required: true,
    isAi: null,
    ownership: "own",
    projectIds: [],
    breaksWithout: "",
    note: "",
    quotaAccount: "",
    balanceAmount: "",
    balanceDailySpend: "",
  };
}

function parseDecimal(value: string): number | null {
  const normalized = value.replace(/[\s\u00a0]/g, "").replace(",", ".");
  if (normalized === "") return null;
  const number = Number(normalized);
  if (!Number.isFinite(number) || number < 0) return Number.NaN;
  return number;
}

function monthLabel(year: number, month: number, messages: ResourcesMessages): string {
  return messages.dates.monthYear(month - 1, year);
}

function fullDateLabel(iso: string | null, messages: ResourcesMessages): string {
  if (!iso) return messages.dates.notSet;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (!match) return iso;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  return messages.dates.full(day, month - 1, year);
}

function dayNumber(year: number, month: number, day: number): number {
  return Date.UTC(year, month - 1, day) / DAY_MS;
}

function isoFromDayNumber(day: number): string {
  const date = new Date(day * DAY_MS);
  const y = String(date.getUTCFullYear()).padStart(4, "0");
  const m = String(date.getUTCMonth() + 1).padStart(2, "0");
  const d = String(date.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function monthFromIso(iso: string | null | undefined, fallback: Date): { year: number; month: number } {
  if (iso) {
    const match = /^(\d{4})-(\d{2})-\d{2}$/.exec(iso);
    if (match) return { year: Number(match[1]), month: Number(match[2]) };
  }
  return { year: fallback.getUTCFullYear(), month: fallback.getUTCMonth() + 1 };
}

function todayInMoscow(nowIso: string | undefined): Date {
  const parts = moscowDateParts(nowIso ?? new Date()) ??
    (nowIso ? moscowDateParts(new Date()) : null);
  if (parts) return new Date(Date.UTC(parts.year, parts.month - 1, parts.day));
  const fallback = new Date();
  return new Date(Date.UTC(fallback.getFullYear(), fallback.getMonth(), fallback.getDate()));
}

/**
 * Тело PATCH: только поля, которые человек изменил. Пока форма открыта, опрос
 * мог обновить баланс, а другое устройство — отметить оплату: нетронутое поле
 * из формы затёрло бы их старым значением.
 */
function changedFields(
  payload: Record<string, unknown>,
  initial: Record<string, unknown>,
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(payload).filter(
      ([key, value]) => JSON.stringify(value) !== JSON.stringify(initial[key]),
    ),
  );
}

function plainFields(draft: Draft): Record<string, unknown> {
  return {
    kind: draft.kind,
    name: draft.name.trim(),
    hoster: draft.hoster.trim() || null,
    location: draft.location.trim() || null,
    consoleUrl: draft.consoleUrl.trim() || null,
    siteUrl: draft.siteUrl.trim() || null,
    required: draft.required,
    isAi: draft.isAi,
    price: parseDecimal(draft.priceText),
    currency: draft.currency,
    period: draft.period,
    paidUntil: draft.paidUntil,
    payment: draft.payment,
    ownership: draft.ownership,
    projectIds: [...draft.projectIds],
    breaksWithout: draft.breaksWithout.trim() || null,
    note: draft.note.trim() || null,
    quotaAccount: draft.quotaAccount.trim() || null,
  };
}

function buildPayload(
  draft: Draft,
  initial: Draft,
  current: Resource | null,
  nowIso: string,
  messages: ResourcesMessages,
  balanceConnected: boolean,
): {
  payload: Record<string, unknown>;
  fieldErrors: Record<string, string>;
} {
  const errors = messages.edit.payloadErrors;
  const fieldErrors: Record<string, string> = {};
  const price = parseDecimal(draft.priceText);
  if (Number.isNaN(price)) fieldErrors.price = errors.priceNumber;
  else if (
    price !== null &&
    draft.currency === null &&
    !(balanceConnected && draft.kind === "balance")
  ) {
    // У подключённого баланса валюта заблокирована (её задаёт сервис),
    // поэтому требовать её из формы нельзя — в том числе до первого опроса.
    fieldErrors.currency = errors.currencyRequired;
  }
  if (!draft.name.trim()) fieldErrors.name = errors.nameRequired;
  const changed = changedFields(plainFields(draft), plainFields(initial));
  // Создание всегда отправляет вид и имя; остальные поля — только если их
  // заполнили или поменяли относительно пустой формы.
  const payload: Record<string, unknown> =
    current === null
      ? { ...changed, kind: draft.kind, name: draft.name.trim() }
      : changed;

  const currentBalance = current?.balance ?? null;
  const amountChanged = draft.balanceAmount !== initial.balanceAmount;
  const spendChanged = draft.balanceDailySpend !== initial.balanceDailySpend;
  if (!amountChanged && !spendChanged) return { payload, fieldErrors };
  // Пока сервис подключён, остаток приходит только из API. Если он уже есть,
  // отправляем свежий остаток с расходом из формы (даже когда карточка была
  // открыта до первого опроса и поле остатка пустое); до первого опроса
  // баланс не пишем — выдуманный ноль сразу поднимает тревогу и не устаревает.
  if (balanceConnected) {
    if (!currentBalance) return { payload, fieldErrors };
    const balanceDaily = parseDecimal(draft.balanceDailySpend);
    if (Number.isNaN(balanceDaily)) {
      fieldErrors.balanceDailySpend = errors.balanceDailyNumber;
      return { payload, fieldErrors };
    }
    payload.balance = { ...currentBalance, dailySpend: balanceDaily };
    return { payload, fieldErrors };
  }
  const balanceAmount = parseDecimal(draft.balanceAmount);
  const balanceDaily = parseDecimal(draft.balanceDailySpend);
  if (Number.isNaN(balanceAmount)) fieldErrors.balanceAmount = errors.balanceAmountNumber;
  if (Number.isNaN(balanceDaily)) fieldErrors.balanceDailySpend = errors.balanceDailyNumber;
  if (draft.balanceAmount.trim() === "" && draft.balanceDailySpend.trim() === "") {
    payload.balance = null;
    return { payload, fieldErrors };
  }
  if (balanceAmount === null) {
    fieldErrors.balanceAmount = errors.balanceAmountRequired;
    return { payload, fieldErrors };
  }
  if (fieldErrors.balanceAmount || fieldErrors.balanceDailySpend) return { payload, fieldErrors };
  // Новый остаток записан сейчас и руками. Сменился только расход — остаток,
  // время и источник берём текущие, а не те, что были при открытии формы.
  payload.balance =
    amountChanged || !currentBalance
      ? {
          amount: balanceAmount,
          dailySpend: balanceDaily,
          recordedAt: nowIso,
          source: "manual",
          // Ручная правка остатка трафика остаётся в гигабайтах, а не
          // превращается в денежный баланс после отключения сервиса.
          ...(currentBalance?.unit === "GB" ? { unit: currentBalance.unit } : {}),
        }
      : { ...currentBalance, dailySpend: balanceDaily };
  return { payload, fieldErrors };
}

function draftSignature(draft: Draft): string {
  return JSON.stringify(draft);
}

function hasCyrillic(text: string): boolean {
  return /[а-яё]/i.test(text);
}

function localizedFieldError(
  field: string,
  raw: string,
  messages: ResourcesMessages,
  locale: Locale,
): string {
  const hints = messages.edit.hints as Record<string, string>;
  if (locale === "ru" && hasCyrillic(raw)) return raw;
  if ((field === "consoleUrl" || field === "siteUrl") && /url/i.test(raw)) {
    return hints[field]!;
  }
  const hint = hints[field];
  if (hint) return hint;
  if (locale === "en" && raw && !hasCyrillic(raw)) return raw;
  return messages.edit.fieldFallback;
}

function localizedGeneralError(
  raw: string,
  messages: ResourcesMessages,
  locale: Locale,
): string {
  if (locale === "ru" && hasCyrillic(raw)) return raw;
  if (locale === "en" && raw && !hasCyrillic(raw)) return raw;
  return messages.edit.generalFallback;
}

function serverFieldErrors(
  payload: unknown,
  messages: ResourcesMessages,
  locale: Locale,
): {
  fieldErrors: Record<string, string>;
  general: string | null;
} {
  const fieldErrors: Record<string, string> = {};
  let general: string | null = null;
  if (payload && typeof payload === "object") {
    const object = payload as Record<string, unknown>;
    const details = object.details as Record<string, unknown> | undefined;
    const flat = (details?.fieldErrors ?? object.fieldErrors) as
      | Record<string, unknown>
      | undefined;
    if (flat && typeof flat === "object") {
      for (const [key, value] of Object.entries(flat)) {
        const raw =
          Array.isArray(value) && value.length > 0
            ? value.map(String).join("; ")
            : typeof value === "string" && value
              ? value
              : "";
        if (raw) fieldErrors[key] = localizedFieldError(key, raw, messages, locale);
      }
    }
    const formErrors = (details?.formErrors ?? object.formErrors) as unknown;
    if (Array.isArray(formErrors) && formErrors.length > 0) {
      general = localizedGeneralError(formErrors.map(String).join("; "), messages, locale);
    }
    if (fieldErrors.balance) {
      delete fieldErrors.balance;
      general ??= messages.edit.balanceRejected;
    }
    if (!general && typeof object.error === "string" && object.error !== "validation") {
      if (object.error === "not_found") general = messages.edit.notFound;
      else if (object.error === "id_mismatch") general = messages.edit.idMismatch;
      else if (Object.keys(fieldErrors).length === 0) general = messages.edit.serverRejected;
    }
  }
  if (!general && Object.keys(fieldErrors).length === 0) {
    general = messages.edit.saveFailed;
  }
  return { fieldErrors, general };
}

function FieldError({ message }: { message?: string | undefined }) {
  if (!message) return null;
  return (
    <span className="field-err" role="alert" tabIndex={-1}>
      {message}
    </span>
  );
}

type SegmentedProps<T extends string> = {
  label: string;
  value: T | null;
  options: ReadonlyArray<readonly [T, string]>;
  onChange: (value: T) => void;
  disabled?: boolean;
};

function Segmented<T extends string>({
  label,
  value,
  options,
  onChange,
  disabled = false,
}: SegmentedProps<T>) {
  return (
    <div className="seg" role="group" aria-label={label}>
      {options.map(([optionValue, title]) => (
        <button
          key={optionValue}
          type="button"
          aria-pressed={value === optionValue}
          disabled={disabled}
          onClick={() => onChange(optionValue)}
        >
          {title}
        </button>
      ))}
    </div>
  );
}

export function ResourceEditContent({
  resourceId,
  controller,
  closePanel,
  initialState,
  guard,
  submitHolder,
  autoFocusField,
}: Omit<ResourceEditEnv, "openPanel" | "phone"> & {
  /** null — создание нового ресурса с пустыми полями. */
  resourceId: string | null;
  guard: EditGuard;
  submitHolder: SubmitHolder;
  autoFocusField?: "balanceDailySpend" | undefined;
}): ReactNode {
  const locale = useLocale();
  const messages = useT().resources;
  const editMessages = messages.edit;
  const snapshot = useSyncExternalStore(
    controller.subscribe,
    controller.getSnapshot,
    controller.getSnapshot,
  );
  const state = snapshot.data ?? initialState ?? null;
  const sessionExpired = snapshot.phase === "login";
  const panelToken = usePanelToken();
  const closeThis = () => closePanel(panelToken ?? undefined);
  const [editId, setEditId] = useState<string | null>(resourceId);
  const isCreate = editId === null;
  const resource = isCreate
    ? null
    : state?.resources.find((item) => item.id === editId) ?? null;
  const [draft, setDraft] = useState<Draft | null>(() =>
    isCreate ? emptyDraft() : resource ? draftFromResource(resource, locale) : null,
  );
  const initialRef = useRef<Draft | null>(draft);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [generalError, setGeneralError] = useState<string | null>(null);
  const [connectedService, setConnectedService] = useState<ConnectionService | null>(null);
  const connectedServiceRef = useRef<ConnectionService | null>(null);
  const balanceConnected = connectedService !== null;
  const balanceSpendLocked =
    connectedService === "timeweb" || connectedService === "dataimpulse";
  const paidUntilLocked =
    draft?.kind === "subscription" &&
    connectedService !== null &&
    connectionServiceSupportsKind(connectedService, "subscription");
  // При подключении/отключении сервиса поля остатка и расхода берут актуальные
  // значения ресурса; базу сравнения тоже сдвигаем, чтобы набранное, но не
  // сохранённое ручное число не ушло как ручной остаток, а после отключения
  // прежнее число снова считалось изменением. Расход из ответа API ведёт
  // только Timeweb, поэтому ручной расход OpenRouter/DeepSeek при смене
  // подключения не трогаем (в том числе когда ответ списка подключений
  // приходит после ввода).
  const handleConnectionChange = useCallback(
    (service: ConnectionService | null, refresh = false) => {
      const previousService = connectedServiceRef.current;
      const changed = previousService !== service;
      const touchSpend =
        previousService === "timeweb" ||
        service === "timeweb" ||
        previousService === "dataimpulse" ||
        service === "dataimpulse";
      connectedServiceRef.current = service;
      setConnectedService(service);
      if (!changed && !refresh) return;
      const applyResource = (data: PultStateResponse | null) => {
        const currentResource = editId
          ? data?.resources.find((item) => item.id === editId) ?? null
          : null;
        const actualAmount = currentResource?.balance
          ? formatPriceInput(currentResource.balance.amount, locale)
          : "";
        const actualSpend =
          currentResource?.balance && currentResource.balance.dailySpend !== null
            ? formatPriceInput(currentResource.balance.dailySpend, locale)
            : "";
        setDraft((currentDraft) =>
          currentDraft
            ? {
                ...currentDraft,
                balanceAmount: actualAmount,
                ...(touchSpend ? { balanceDailySpend: actualSpend } : {}),
              }
            : currentDraft,
        );
        if (initialRef.current) {
          initialRef.current = {
            ...initialRef.current,
            balanceAmount: actualAmount,
            ...(touchSpend ? { balanceDailySpend: actualSpend } : {}),
          };
        }
      };
      // Сразу подставляем текущее значение, чтобы набранное не ушло в
      // сохранение, а после действия с ключом перечитываем ресурс с сервера.
      applyResource(controller.getSnapshot().data ?? initialState ?? null);
      if (refresh) {
        void controller.load().then(() => {
          applyResource(controller.getSnapshot().data ?? initialState ?? null);
        });
      }
      if (service !== null || touchSpend) {
        setFieldErrors((current) => {
          const removeAmount = service !== null && current.balanceAmount;
          const removeSpend = touchSpend && current.balanceDailySpend;
          if (!removeAmount && !removeSpend) return current;
          const next = { ...current };
          if (removeAmount) delete next.balanceAmount;
          if (removeSpend) delete next.balanceDailySpend;
          return next;
        });
      }
    },
    [controller, editId, initialState, locale],
  );
  const savingRef = useRef(false);
  const changeSaving = (value: boolean) => {
    savingRef.current = value;
    guard.updateSaving(value);
  };
  const formRef = useRef<HTMLFormElement | null>(null);
  const errorRef = useRef<HTMLParagraphElement | null>(null);
  const dailySpendRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    guard.updateBlocked(sessionExpired);
  }, [guard, sessionExpired]);

  const today = useMemo(() => todayInMoscow(state?.now), [state?.now]);
  const [monthView, setMonthView] = useState(() =>
    monthFromIso(draft?.paidUntil ?? resource?.paidUntil, today),
  );

  const dirty = draft !== null && initialRef.current !== null && draftSignature(draft) !== draftSignature(initialRef.current);
  guard.dirty = dirty;

  // Ответ на создание потерян или не подтверждён: перед повтором перечитываем
  // состояние и не заводим дубль, если ресурс уже создан. Помним, что ушло в
  // первом запросе, чтобы отличить повтор без правок от правки найденного.
  const createRetryRef = useRef<{
    pending: PendingResourceCreate;
    draftKey: string;
    saved: boolean;
  } | null>(null);

  useEffect(() => {
    if (isCreate || draft || !resource) return;
    const next = draftFromResource(resource, locale);
    initialRef.current = next;
    setDraft(next);
    setMonthView(monthFromIso(next.paidUntil, todayInMoscow(state?.now)));
  }, [draft, isCreate, locale, resource, state?.now]);

  useEffect(() => {
    if (autoFocusField !== "balanceDailySpend") return;
    const input = dailySpendRef.current;
    if (!input) return;
    try {
      input.scrollIntoView?.({ block: "center" });
    } catch {
      // в jsdom scrollIntoView недоступен
    }
    try {
      input.focus({ preventScroll: true });
    } catch {
      input.focus();
    }
  }, [autoFocusField, draft !== null]);

  useEffect(() => {
    if (!generalError && Object.keys(fieldErrors).length === 0) return;
    const target = generalError
      ? errorRef.current
      : formRef.current?.querySelector<HTMLElement>(".field-err");
    if (!target) return;
    try {
      target.scrollIntoView?.({ block: "center" });
    } catch {
      // в jsdom scrollIntoView может отсутствовать
    }
    try {
      target.focus({ preventScroll: true });
    } catch {
      target.focus();
    }
  }, [generalError, fieldErrors]);

  // submitHolder должен переживать StrictMode-перемонтирование: присваиваем
  // в эффекте, а не в рендере, чтобы cleanup не оставил кнопку «Сохранить» пустой.
  const submit = async () => {
    if (savingRef.current || !draft || sessionExpired) return;
    const draftNow = draft;
    const nowIso = state?.now ?? new Date().toISOString();

    const built = buildPayload(
      draftNow,
      initialRef.current ?? draftNow,
      isCreate ? null : resource,
      nowIso,
      messages,
      balanceConnected,
    );
    if (Object.keys(built.fieldErrors).length > 0) {
      setFieldErrors(built.fieldErrors);
      setGeneralError(null);
      return;
    }
    setFieldErrors({});
    setGeneralError(null);
    if (!isCreate && !createRetryRef.current && Object.keys(built.payload).length === 0) {
      guard.dirty = false;
      closeThis();
      return;
    }

    const pendingCreate: PendingResourceCreate | null = isCreate
      ? {
          kind: draftNow.kind,
          name: draftNow.name.trim(),
          hoster: normalizeHoster(draftNow.hoster),
          baselineIds: new Set(),
        }
      : null;
    const draftKey = draftSignature(draftNow);
    changeSaving(true);
    try {
      let targetResource: Resource | null = isCreate ? null : resource;
      let creating = isCreate;
      let payloadToSend = built.payload;
      const retry = isCreate ? createRetryRef.current : null;

      if (retry) {
        const reloaded = await controller.load();
        if (!reloaded) {
          setGeneralError(
            retry.saved ? editMessages.retryReloadAdded : editMessages.retryReloadCheck,
          );
          return;
        }
        const fresh = controller.getSnapshot().data;
        const created = fresh ? findCreatedResource(fresh.resources, retry.pending) : null;
        createRetryRef.current = null;
        if (created) {
          if (draftKey === retry.draftKey) {
            guard.dirty = false;
            changeSaving(false);
            closeThis();
            return;
          }
          // Введённое отличается от ушедшего в первом запросе: форму не
          // закрываем как успех, а переводим в правку найденного и шлём PATCH.
          setEditId(created.id);
          const baseline = draftFromResource(created, locale);
          initialRef.current = baseline;
          targetResource = created;
          creating = false;
          const patchBuilt = buildPayload(
            draftNow,
            baseline,
            created,
            nowIso,
            messages,
            balanceConnected,
          );
          if (Object.keys(patchBuilt.fieldErrors).length > 0) {
            setFieldErrors(patchBuilt.fieldErrors);
            setGeneralError(null);
            return;
          }
          if (Object.keys(patchBuilt.payload).length === 0) {
            guard.dirty = false;
            changeSaving(false);
            closeThis();
            return;
          }
          payloadToSend = patchBuilt.payload;
        } else if (retry.saved) {
          guard.dirty = false;
          changeSaving(false);
          closeThis();
          return;
        }
      }

      const isCreatingNow = creating && pendingCreate !== null;
      const baselineIds = new Set(
        (controller.getSnapshot().data?.resources ?? []).map((item) => item.id),
      );
      const startedVersion = controller.getVersion();
      if (isCreatingNow && pendingCreate) pendingCreate.baselineIds = baselineIds;
      let response: Response;
      try {
        const url = isCreatingNow
          ? "/api/resources"
          : `/api/resources/${encodeURIComponent(targetResource!.id)}`;
        response = await controller.request(url, {
          method: isCreatingNow ? "POST" : "PATCH",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json", Accept: "application/json" },
          body: JSON.stringify(payloadToSend),
        });
      } catch {
        if (isCreatingNow && pendingCreate) {
          createRetryRef.current = { pending: pendingCreate, draftKey, saved: false };
        }
        setGeneralError(
          isCreatingNow ? editMessages.createUnknown : editMessages.saveNetwork,
        );
        return;
      }
      let payload: unknown = null;
      try {
        payload = await response.json();
      } catch {
        payload = null;
      }
      if (response.status === 400) {
        const parsed = serverFieldErrors(payload, messages, locale);
        setFieldErrors(parsed.fieldErrors);
        setGeneralError(parsed.general);
        return;
      }
      if (isCreatingNow && response.status === 409) {
        setGeneralError(editMessages.conflict);
        return;
      }
      // Сессия истекла: об этом скажет плашка входа, форма ждёт.
      if (response.status === 401) return;
      if (!response.ok) {
        // 5xx — неопределённый исход: ресурс мог создаться до ответа прокси.
        // Повтор сначала перечитает состояние, чтобы не завести дубль.
        if (isCreatingNow && pendingCreate && response.status >= 500) {
          createRetryRef.current = { pending: pendingCreate, draftKey, saved: false };
        }
        setGeneralError(
          !isCreatingNow && response.status === 404
            ? editMessages.notFound
            : isCreatingNow
              ? response.status >= 500
                ? editMessages.createUnknown
                : editMessages.createFailed
              : editMessages.saveValuesKept,
        );
        return;
      }
      if (isCreatingNow && pendingCreate) {
        createRetryRef.current = { pending: pendingCreate, draftKey, saved: true };
      } else if (!isCreatingNow) {
        createRetryRef.current = null;
      }
      const result = await controller.applyMutationResponse(startedVersion, payload);
      initialRef.current = draftNow;
      guard.dirty = false;
      if (result === "reload_failed") {
        setGeneralError(
          isCreatingNow ? editMessages.createReloadFailed : editMessages.editReloadFailed,
        );
        return;
      }
      changeSaving(false);
      closeThis();
      return;
    } finally {
      changeSaving(false);
    }
  };

  useEffect(() => {
    submitHolder.current = submit;
    return () => {
      submitHolder.current = null;
    };
  });

  if (!draft || (!isCreate && !resource)) {
    return <p className="note">{messages.notFound}</p>;
  }

  const update = (patch: Partial<Draft>) => {
    setDraft((current) => (current ? { ...current, ...patch } : current));
  };

  const currentYear = today.getUTCFullYear();
  const currentMonth = today.getUTCMonth() + 1;
  const currentDay = today.getUTCDate();
  const firstDay = dayNumber(monthView.year, monthView.month, 1);
  const daysInMonth = new Date(Date.UTC(monthView.year, monthView.month, 0)).getUTCDate();
  const offset = (new Date(firstDay * DAY_MS).getUTCDay() + 6) % 7;
  const cells: Array<{ day: number; iso: string } | null> = [];
  for (let i = 0; i < offset; i += 1) cells.push(null);
  for (let day = 1; day <= daysInMonth; day += 1) {
    cells.push({
      day,
      iso: isoFromDayNumber(dayNumber(monthView.year, monthView.month, day)),
    });
  }
  const moveMonth = (delta: number) => {
    const nextIndex = monthView.year * 12 + (monthView.month - 1) + delta;
    const year = Math.floor(nextIndex / 12);
    const month = ((nextIndex % 12) + 12) % 12 + 1;
    setMonthView({ year, month });
  };
  const periodOptions: Array<readonly ["month" | "year" | "none", string]> = [
    ["month", editMessages.periodOptions.month],
    ["year", editMessages.periodOptions.year],
    ["none", editMessages.periodOptions.none],
  ];
  const kindOptions: ReadonlyArray<readonly [ResourceKind, string]> = [
    ["server", editMessages.kindOptions.server],
    ["domain", editMessages.kindOptions.domain],
    ["subscription", editMessages.kindOptions.subscription],
    ["balance", editMessages.kindOptions.balance],
    ["other", editMessages.kindOptions.other],
  ];
  const projects = state?.projects ?? [];

  return (
    <form
      ref={formRef}
      id="resource-edit-form"
      className="form"
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      {generalError ? (
        <p className="note err" role="alert" ref={errorRef} tabIndex={-1}>
          {generalError}
        </p>
      ) : null}

      <label>
        {editMessages.price}
        <input
          name="price"
          aria-label={editMessages.price}
          inputMode="decimal"
          placeholder="0"
          value={draft.priceText}
          onChange={(event) => update({ priceText: event.target.value })}
        />
        <FieldError message={fieldErrors.price} />
      </label>

      <Segmented
        label={editMessages.currency}
        value={draft.currency}
        options={[
          ["RUB", "₽"],
          ["USD", "$"],
          ["EUR", "€"],
        ] as const}
        onChange={(currency) => update({ currency })}
        disabled={balanceConnected && draft.kind === "balance"}
      />
      <FieldError message={fieldErrors.currency} />

      <Segmented
        label={editMessages.period}
        value={draft.period === "none" || draft.period === "month" || draft.period === "year" ? draft.period : null}
        options={periodOptions}
        onChange={(period) => update({ period })}
      />

      <Segmented
        label={editMessages.payment}
        value={draft.payment}
        options={[
          ["manual", editMessages.paymentOptions.manual],
          ["auto", editMessages.paymentOptions.auto],
        ] as const}
        onChange={(payment) => update({ payment })}
      />

      {draft.kind !== "balance" ? (
        <div className="cal">
          <div className="calh">
            <span>{editMessages.paidUntil}</span>
            <b>{fullDateLabel(draft.paidUntil, messages)}</b>
          </div>
          <FieldError message={fieldErrors.paidUntil} />
          <div className="calt">
            <button
              type="button"
              aria-label={editMessages.prevMonth}
              disabled={paidUntilLocked}
              onClick={() => moveMonth(-1)}
            >
              <Icon name="chevron-left" />
            </button>
            <span>{monthLabel(monthView.year, monthView.month, messages)}</span>
            <button
              type="button"
              aria-label={editMessages.nextMonth}
              disabled={paidUntilLocked}
              onClick={() => moveMonth(1)}
            >
              <Icon name="chevron-right" />
            </button>
          </div>
          <div className="grid">
            {cells.map((cell, index) => {
              if (!cell) return <span key={`empty-${index}`} />;
              const isToday =
                monthView.year === currentYear &&
                monthView.month === currentMonth &&
                cell.day === currentDay;
              const selected = draft.paidUntil === cell.iso;
              const label = messages.dates.day(cell.day, monthView.month - 1);
              return (
                <button
                  key={cell.iso}
                  type="button"
                  className={isToday ? "today" : undefined}
                  aria-pressed={selected}
                  aria-label={selected ? messages.dates.dayClear(label) : label}
                  disabled={paidUntilLocked}
                  onClick={() =>
                    update({ paidUntil: selected ? null : cell.iso })
                  }
                >
                  {cell.day}
                </button>
              );
            })}
          </div>
          {paidUntilLocked ? (
            <p className="note">{editMessages.paidUntilLocked}</p>
          ) : null}
        </div>
      ) : (
        <p className="note">{editMessages.balanceNote}</p>
      )}

      <div className="extra-fields">
      <label>
        {editMessages.name}
        <input
          name="name"
          aria-label={editMessages.name}
          value={draft.name}
          onChange={(event) => update({ name: event.target.value })}
        />
        <FieldError message={fieldErrors.name} />
      </label>

      <label>
        {editMessages.kind}
        <select
          name="kind"
          aria-label={editMessages.kind}
          value={draft.kind}
          onChange={(event) => update({ kind: event.target.value as ResourceKind })}
        >
          {kindOptions.map(([value, title]) => (
            <option key={value} value={value}>
              {title}
            </option>
          ))}
        </select>
        <FieldError message={fieldErrors.kind} />
      </label>

      {draft.kind === "subscription" ? (
        <button
          className="tg"
          type="button"
          role="switch"
          aria-checked={
            draft.isAi ??
            isAiSubscription({ kind: "subscription", name: draft.name, isAi: null })
          }
          onClick={() =>
            update({
              isAi: !(
                draft.isAi ??
                isAiSubscription({ kind: "subscription", name: draft.name, isAi: null })
              ),
            })
          }
        >
          <span>{editMessages.isAi}</span>
          <i />
        </button>
      ) : null}

      <label>
        {editMessages.hoster}
        <input
          name="hoster"
          aria-label={editMessages.hoster}
          value={draft.hoster}
          onChange={(event) => update({ hoster: event.target.value })}
        />
        <FieldError message={fieldErrors.hoster} />
      </label>

      <label>
        {editMessages.location}
        <input
          name="location"
          aria-label={editMessages.location}
          value={draft.location}
          onChange={(event) => update({ location: event.target.value })}
        />
        <FieldError message={fieldErrors.location} />
      </label>

      <label>
        {editMessages.consoleUrl}
        <input
          name="consoleUrl"
          aria-label={editMessages.consoleUrl}
          type="url"
          value={draft.consoleUrl}
          onChange={(event) => update({ consoleUrl: event.target.value })}
        />
        <FieldError message={fieldErrors.consoleUrl} />
      </label>

      <label>
        {editMessages.siteUrl}
        <input
          name="siteUrl"
          aria-label={editMessages.siteUrl}
          type="url"
          value={draft.siteUrl}
          onChange={(event) => update({ siteUrl: event.target.value })}
        />
        <FieldError message={fieldErrors.siteUrl} />
      </label>

      <button
        className="tg"
        type="button"
        role="switch"
        aria-checked={draft.required}
        onClick={() => update({ required: !draft.required })}
      >
        <span>{editMessages.required}</span>
        <i />
      </button>

      <Segmented
        label={editMessages.ownership}
        value={draft.ownership}
        options={resourceOwnershipSchema.options.map((value) => [
          value,
          value === "other" ? editMessages.ownershipOptions.other : editMessages.ownershipOptions.own,
        ] as const)}
        onChange={(ownership) => update({ ownership })}
      />

      <div className="fld">
        {editMessages.projects}
        <div className="checks">
          {projects.map((project) => (
            <label key={project.id} className="check">
              <input
                type="checkbox"
                name={`project-${project.id}`}
                checked={draft.projectIds.includes(project.id)}
                onChange={(event) => {
                  const checked = event.target.checked;
                  update({
                    projectIds: checked
                      ? [...draft.projectIds.filter((id) => id !== project.id), project.id]
                      : draft.projectIds.filter((id) => id !== project.id),
                  });
                }}
              />
              {project.name}
            </label>
          ))}
        </div>
        <FieldError message={fieldErrors.projectIds} />
      </div>

      <label>
        {editMessages.breaksWithout}
        <textarea
          name="breaksWithout"
          aria-label={editMessages.breaksWithout}
          rows={2}
          value={draft.breaksWithout}
          onChange={(event) => update({ breaksWithout: event.target.value })}
        />
        <FieldError message={fieldErrors.breaksWithout} />
      </label>

      <label>
        {editMessages.note}
        <textarea
          name="note"
          aria-label={editMessages.note}
          rows={2}
          value={draft.note}
          onChange={(event) => update({ note: event.target.value })}
        />
        <FieldError message={fieldErrors.note} />
      </label>

      <label>
        {editMessages.quotaAccount}
        <input
          name="quotaAccount"
          aria-label={editMessages.quotaAccount}
          value={draft.quotaAccount}
          onChange={(event) => update({ quotaAccount: event.target.value })}
        />
        <FieldError message={fieldErrors.quotaAccount} />
      </label>

      <label>
        {editMessages.balanceAmount}
        <input
          name="balanceAmount"
          aria-label={editMessages.balanceAmount}
          inputMode="decimal"
          value={draft.balanceAmount}
          disabled={balanceConnected}
          onChange={(event) => update({ balanceAmount: event.target.value })}
        />
        <FieldError message={fieldErrors.balanceAmount} />
      </label>

      <label>
        {editMessages.balanceDailySpend}
        <input
          ref={dailySpendRef}
          name="balanceDailySpend"
          aria-label={editMessages.balanceDailySpend}
          inputMode="decimal"
          value={draft.balanceDailySpend}
          disabled={balanceSpendLocked || (balanceConnected && !resource?.balance)}
          onChange={(event) => update({ balanceDailySpend: event.target.value })}
        />
        <FieldError message={fieldErrors.balanceDailySpend} />
      </label>

      {balanceConnected ? (
        <p className="note">
          {balanceSpendLocked
            ? connectedService === "dataimpulse"
              ? messages.connections.volumeLocked
              : messages.connections.balanceAndSpendLocked
            : !resource?.balance
              ? messages.connections.spendAfterBalance
              : messages.connections.balanceLocked}
        </p>
      ) : null}

      {!isCreate && resource?.balance && state ? (
        <p className="note">
          {editMessages.balanceRecorded(
            shortDateTimeLabel(resource.balance.recordedAt, state.now, locale),
          )}
        </p>
      ) : null}

      {!isCreate &&
      resource &&
      (resource.kind === "balance" || resource.kind === "subscription") &&
      draft.kind === resource.kind ? (
        <ServiceConnectionSection
          resourceId={resource.id}
          resourceKind={resource.kind}
          resourceCurrency={resource.currency}
          controller={controller}
          now={state?.now}
          onConnectionChange={handleConnectionChange}
        />
      ) : null}
      </div>
    </form>
  );
}

function makeEditControls() {
  const listeners = new Set<() => void>();
  const guard: EditGuard = {
    dirty: false,
    saving: false,
    blocked: false,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    updateSaving: (saving) => {
      if (guard.saving === saving) return;
      guard.saving = saving;
      for (const listener of listeners) listener();
    },
    updateBlocked: (blocked) => {
      if (guard.blocked === blocked) return;
      guard.blocked = blocked;
      for (const listener of listeners) listener();
    },
  };
  const submitHolder: SubmitHolder = { current: null };
  const SaveButton = () => {
    const saveLabel = useT().resources.actions.save;
    const saving = useSyncExternalStore(
      guard.subscribe,
      () => guard.saving,
      () => guard.saving,
    );
    const blocked = useSyncExternalStore(
      guard.subscribe,
      () => guard.blocked,
      () => guard.blocked,
    );
    return (
      <button
        className="pill main wide"
        type="button"
        aria-label={saveLabel}
        disabled={saving || blocked}
        aria-busy={saving}
        onClick={() => submitHolder.current?.()}
      >
        {saveLabel}
      </button>
    );
  };
  return { guard, submitHolder, SaveButton };
}

function beforeEditClose(guard: EditGuard, messages: ResourcesMessages): boolean {
  if (guard.saving) return false;
  if (!guard.dirty) return true;
  if (typeof window === "undefined" || typeof window.confirm !== "function") return true;
  return window.confirm(messages.actions.closeConfirm);
}

export function openResourceEditPanel(
  env: ResourceEditEnv,
  resourceId: string,
  options: { replace?: boolean; focus?: "balanceDailySpend" } = {},
): void {
  const state = env.controller.getSnapshot().data ?? env.initialState;
  const resource = state?.resources.find((item) => item.id === resourceId);
  if (!resource) return;
  const locale = env.locale ?? "ru";
  const messages = dictionaries[locale].resources;
  const { guard, submitHolder, SaveButton } = makeEditControls();
  const spec: PanelSpec = {
    variant: "edit",
    title: messages.edit.title,
    sub: resource.name || resource.id,
    ariaLabel: messages.edit.editLabel(resource.name || resource.id),
    content: (
      <ResourceEditContent
        resourceId={resourceId}
        controller={env.controller}
        closePanel={env.closePanel}
        initialState={state ?? undefined}
        guard={guard}
        submitHolder={submitHolder}
        autoFocusField={options.focus}
      />
    ),
    footer: <SaveButton />,
    beforeClose: () => beforeEditClose(guard, messages),
    isDirty: () => guard.dirty,
  };
  env.openPanel(spec, options.replace ? { replace: true } : undefined);
}

/** TAS-1357: «Добавить» открывает ту же форму, что правка, с пустыми полями. */
export function openResourceCreatePanel(
  env: ResourceEditEnv,
  options: { replace?: boolean } = {},
): void {
  const state = env.controller.getSnapshot().data ?? env.initialState;
  const locale = env.locale ?? "ru";
  const messages = dictionaries[locale].resources;
  const { guard, submitHolder, SaveButton } = makeEditControls();
  const spec: PanelSpec = {
    variant: "edit",
    title: messages.edit.createTitle,
    sub: messages.edit.createSub,
    ariaLabel: messages.edit.createLabel,
    content: (
      <ResourceEditContent
        resourceId={null}
        controller={env.controller}
        closePanel={env.closePanel}
        initialState={state ?? undefined}
        guard={guard}
        submitHolder={submitHolder}
      />
    ),
    footer: <SaveButton />,
    beforeClose: () => beforeEditClose(guard, messages),
    isDirty: () => guard.dirty,
  };
  env.openPanel(spec, options.replace ? { replace: true } : undefined);
}

