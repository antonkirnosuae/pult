// TAS-1355: правка всех полей ресурса. Цена и «оплачен до» могут остаться
// пустыми (null); ошибка сервера показывается у поля, введённое не теряется;
// закрытие с несохранёнными правками спрашивает.
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import {
  MONTHS_GENITIVE,
  moscowDateParts,
  resourceOwnershipSchema,
  type Currency,
  type Resource,
  type ResourceKind,
  type ResourceOwnership,
  type ResourcePeriod,
} from "../../contract/index";

type ResourcePayment = "auto" | "manual";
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
};

const MONTHS_NOMINATIVE = [
  "Январь",
  "Февраль",
  "Март",
  "Апрель",
  "Май",
  "Июнь",
  "Июль",
  "Август",
  "Сентябрь",
  "Октябрь",
  "Ноябрь",
  "Декабрь",
] as const;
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
  ownership: ResourceOwnership;
  projectIds: string[];
  breaksWithout: string;
  note: string;
  quotaAccount: string;
  balanceAmount: string;
  balanceDailySpend: string;
};

function formatPriceInput(price: number | null | undefined): string {
  if (price === null || price === undefined) return "";
  const raw = Number.isInteger(price) ? String(price) : String(price).replace(".", ",");
  const [whole = "0", fractional] = raw.split(".");
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, NBSP);
  return fractional ? `${grouped},${fractional}` : grouped;
}

function draftFromResource(resource: Resource): Draft {
  return {
    priceText: formatPriceInput(resource.price),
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
    ownership: resource.ownership,
    projectIds: [...(resource.projectIds ?? [])],
    breaksWithout: resource.breaksWithout ?? "",
    note: resource.note ?? "",
    quotaAccount: resource.quotaAccount ?? "",
    balanceAmount: resource.balance ? formatPriceInput(resource.balance.amount) : "",
    balanceDailySpend:
      resource.balance && resource.balance.dailySpend !== null
        ? formatPriceInput(resource.balance.dailySpend)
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

function monthLabel(year: number, month: number): string {
  return `${MONTHS_NOMINATIVE[month - 1]} ${year}`;
}

function fullDateLabel(iso: string | null): string {
  if (!iso) return "не указано";
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (!match) return iso;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  return `${day}${NBSP}${MONTHS_GENITIVE[month - 1]}${NBSP}${year}`;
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
): {
  payload: Record<string, unknown>;
  fieldErrors: Record<string, string>;
} {
  const fieldErrors: Record<string, string> = {};
  const price = parseDecimal(draft.priceText);
  if (Number.isNaN(price)) fieldErrors.price = "Цена должна быть числом";
  else if (price !== null && draft.currency === null) {
    fieldErrors.currency = "Выберите валюту — без неё цена не сохранится";
  }
  if (!draft.name.trim()) fieldErrors.name = "Укажите название";
  const changed = changedFields(plainFields(draft), plainFields(initial));
  // Создание всегда отправляет вид и имя; остальные поля — только если их
  // заполнили или поменяли относительно пустой формы.
  const payload: Record<string, unknown> =
    current === null
      ? { ...changed, kind: draft.kind, name: draft.name.trim() }
      : changed;

  const amountChanged = draft.balanceAmount !== initial.balanceAmount;
  const spendChanged = draft.balanceDailySpend !== initial.balanceDailySpend;
  if (!amountChanged && !spendChanged) return { payload, fieldErrors };
  const balanceAmount = parseDecimal(draft.balanceAmount);
  const balanceDaily = parseDecimal(draft.balanceDailySpend);
  if (Number.isNaN(balanceAmount)) fieldErrors.balanceAmount = "Остаток должен быть числом";
  if (Number.isNaN(balanceDaily)) fieldErrors.balanceDailySpend = "Расход должен быть числом";
  if (draft.balanceAmount.trim() === "" && draft.balanceDailySpend.trim() === "") {
    payload.balance = null;
    return { payload, fieldErrors };
  }
  if (balanceAmount === null) fieldErrors.balanceAmount = "Укажите остаток";
  if (fieldErrors.balanceAmount || fieldErrors.balanceDailySpend) return { payload, fieldErrors };
  // Новый остаток записан сейчас и руками. Сменился только расход — остаток,
  // время и источник берём текущие, а не те, что были при открытии формы.
  const currentBalance = current?.balance ?? null;
  payload.balance =
    amountChanged || !currentBalance
      ? { amount: balanceAmount, dailySpend: balanceDaily, recordedAt: nowIso, source: "manual" }
      : { ...currentBalance, dailySpend: balanceDaily };
  return { payload, fieldErrors };
}

function draftSignature(draft: Draft): string {
  return JSON.stringify(draft);
}

const FIELD_ERROR_HINTS: Record<string, string> = {
  name: "Укажите название ресурса",
  kind: "Выберите вид ресурса",
  hoster: "Проверьте хостера",
  location: "Проверьте место",
  consoleUrl: "Укажите ссылку в кабинет целиком, начиная с https://",
  siteUrl: "Укажите адрес сайта целиком, начиная с https://",
  price: "Цена должна быть неотрицательным числом",
  currency: "Выберите валюту",
  period: "Выберите период",
  paidUntil: "Выберите дату в календаре",
  payment: "Выберите способ оплаты",
  ownership: "Выберите владение",
  projectIds: "Проверьте выбранные проекты",
  quotaAccount: "Проверьте аккаунт квоты",
  balanceAmount: "Остаток должен быть неотрицательным числом",
  balanceDailySpend: "Расход в день должен быть неотрицательным числом",
};

function hasCyrillic(text: string): boolean {
  return /[а-яё]/i.test(text);
}

function russianFieldError(field: string, raw: string): string {
  if (hasCyrillic(raw)) return raw;
  if ((field === "consoleUrl" || field === "siteUrl") && /url/i.test(raw)) {
    return FIELD_ERROR_HINTS[field]!;
  }
  return FIELD_ERROR_HINTS[field] ?? "Проверьте поле и исправьте значение";
}

function russianGeneralError(raw: string): string {
  if (hasCyrillic(raw)) return raw;
  return "Проверьте заполненные поля и исправьте ошибки.";
}

function serverFieldErrors(payload: unknown): {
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
        if (raw) fieldErrors[key] = russianFieldError(key, raw);
      }
    }
    const formErrors = (details?.formErrors ?? object.formErrors) as unknown;
    if (Array.isArray(formErrors) && formErrors.length > 0) {
      general = russianGeneralError(formErrors.map(String).join("; "));
    }
    if (fieldErrors.balance) {
      delete fieldErrors.balance;
      general ??= "Сервер не принял баланс. Проверьте остаток и расход.";
    }
    if (!general && typeof object.error === "string" && object.error !== "validation") {
      if (object.error === "not_found") general = "Ресурс не найден — возможно, его уже удалили.";
      else if (object.error === "id_mismatch") general = "Нельзя сменить идентификатор ресурса.";
      else if (Object.keys(fieldErrors).length === 0) general = "Сервер не принял изменения.";
    }
  }
  if (!general && Object.keys(fieldErrors).length === 0) {
    general = "Не удалось сохранить. Попробуйте ещё раз.";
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
};

function Segmented<T extends string>({ label, value, options, onChange }: SegmentedProps<T>) {
  return (
    <div className="seg" role="group" aria-label={label}>
      {options.map(([optionValue, title]) => (
        <button
          key={optionValue}
          type="button"
          aria-pressed={value === optionValue}
          onClick={() => onChange(optionValue)}
        >
          {title}
        </button>
      ))}
    </div>
  );
}

const KIND_OPTIONS: ReadonlyArray<readonly [ResourceKind, string]> = [
  ["server", "Сервер"],
  ["domain", "Домен"],
  ["subscription", "Подписка"],
  ["balance", "Баланс"],
  ["other", "Другое"],
];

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
    isCreate ? emptyDraft() : resource ? draftFromResource(resource) : null,
  );
  const initialRef = useRef<Draft | null>(draft);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [generalError, setGeneralError] = useState<string | null>(null);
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
    const next = draftFromResource(resource);
    initialRef.current = next;
    setDraft(next);
    setMonthView(monthFromIso(next.paidUntil, todayInMoscow(state?.now)));
  }, [draft, isCreate, resource, state?.now]);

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
            retry.saved
              ? "Ресурс уже добавлен, но не удалось обновить данные с сервера. Попробуйте обновить ещё раз."
              : "Не удалось проверить, добавлен ли ресурс: нет связи. Введённые значения остались в форме.",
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
          const baseline = draftFromResource(created);
          initialRef.current = baseline;
          targetResource = created;
          creating = false;
          const patchBuilt = buildPayload(draftNow, baseline, created, nowIso);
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
          isCreatingNow
            ? "Не знаем, добавился ли ресурс. Нажмите ещё раз, мы проверим."
            : "Не удалось сохранить: нет связи. Введённые значения остались в форме.",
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
        const parsed = serverFieldErrors(payload);
        setFieldErrors(parsed.fieldErrors);
        setGeneralError(parsed.general);
        return;
      }
      if (isCreatingNow && response.status === 409) {
        setGeneralError("Такой ресурс уже есть");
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
            ? "Ресурс не найден — возможно, его уже удалили."
            : isCreatingNow
              ? response.status >= 500
                ? "Не знаем, добавился ли ресурс. Нажмите ещё раз, мы проверим."
                : "Не удалось добавить ресурс. Введённые значения остались в форме."
              : "Не удалось сохранить. Введённые значения остались в форме.",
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
          isCreatingNow
            ? "Ресурс добавлен, но не удалось обновить данные с сервера. Попробуйте обновить ещё раз — повторно добавлять его не нужно."
            : "Изменения сохранены, но не удалось обновить данные с сервера. Закройте правку и попробуйте обновить позже.",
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
    return <p className="note">Ресурс не найден.</p>;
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
    ["month", "В месяц"],
    ["year", "В год"],
    ["none", "Нет"],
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
        Цена
        <input
          name="price"
          aria-label="Цена"
          inputMode="decimal"
          placeholder="0"
          value={draft.priceText}
          onChange={(event) => update({ priceText: event.target.value })}
        />
        <FieldError message={fieldErrors.price} />
      </label>

      <Segmented
        label="Валюта"
        value={draft.currency}
        options={[
          ["RUB", "₽"],
          ["USD", "$"],
          ["EUR", "€"],
        ] as const}
        onChange={(currency) => update({ currency })}
      />
      <FieldError message={fieldErrors.currency} />

      <Segmented
        label="Период"
        value={draft.period === "none" || draft.period === "month" || draft.period === "year" ? draft.period : null}
        options={periodOptions}
        onChange={(period) => update({ period })}
      />

      <Segmented
        label="Как платится"
        value={draft.payment}
        options={[
          ["manual", "Плачу сам"],
          ["auto", "Списывается само"],
        ] as const}
        onChange={(payment) => update({ payment })}
      />

      {draft.kind !== "balance" ? (
        <div className="cal">
          <div className="calh">
            <span>Оплачен до</span>
            <b>{fullDateLabel(draft.paidUntil)}</b>
          </div>
          <FieldError message={fieldErrors.paidUntil} />
          <div className="calt">
            <button type="button" aria-label="Прошлый месяц" onClick={() => moveMonth(-1)}>
              <Icon name="chevron-left" />
            </button>
            <span>{monthLabel(monthView.year, monthView.month)}</span>
            <button type="button" aria-label="Следующий месяц" onClick={() => moveMonth(1)}>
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
              const label = `${cell.day} ${MONTHS_GENITIVE[monthView.month - 1]}`;
              return (
                <button
                  key={cell.iso}
                  type="button"
                  className={isToday ? "today" : undefined}
                  aria-pressed={selected}
                  aria-label={selected ? `${label}, нажмите, чтобы убрать срок` : label}
                  onClick={() =>
                    update({ paidUntil: selected ? null : cell.iso })
                  }
                >
                  {cell.day}
                </button>
              );
            })}
          </div>
        </div>
      ) : (
        <p className="note">Срок баланса считается из остатка и расхода в день.</p>
      )}

      <div className="extra-fields">
      <label>
        Название
        <input
          name="name"
          aria-label="Название"
          value={draft.name}
          onChange={(event) => update({ name: event.target.value })}
        />
        <FieldError message={fieldErrors.name} />
      </label>

      <label>
        Вид
        <select
          name="kind"
          aria-label="Вид"
          value={draft.kind}
          onChange={(event) => update({ kind: event.target.value as ResourceKind })}
        >
          {KIND_OPTIONS.map(([value, title]) => (
            <option key={value} value={value}>
              {title}
            </option>
          ))}
        </select>
        <FieldError message={fieldErrors.kind} />
      </label>

      <label>
        Хостер
        <input
          name="hoster"
          aria-label="Хостер"
          value={draft.hoster}
          onChange={(event) => update({ hoster: event.target.value })}
        />
        <FieldError message={fieldErrors.hoster} />
      </label>

      <label>
        Место
        <input
          name="location"
          aria-label="Место"
          value={draft.location}
          onChange={(event) => update({ location: event.target.value })}
        />
        <FieldError message={fieldErrors.location} />
      </label>

      <label>
        Ссылка в кабинет
        <input
          name="consoleUrl"
          aria-label="Ссылка в кабинет"
          type="url"
          value={draft.consoleUrl}
          onChange={(event) => update({ consoleUrl: event.target.value })}
        />
        <FieldError message={fieldErrors.consoleUrl} />
      </label>

      <label>
        Адрес сайта
        <input
          name="siteUrl"
          aria-label="Адрес сайта"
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
        <span>Обязательный ресурс</span>
        <i />
      </button>

      <Segmented
        label="Владение"
        value={draft.ownership}
        options={resourceOwnershipSchema.options.map((value) => [
          value,
          value === "other" ? "Чужой" : "Свой",
        ] as const)}
        onChange={(ownership) => update({ ownership })}
      />

      <div className="fld">
        Проекты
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
        Что встанет без него
        <textarea
          name="breaksWithout"
          aria-label="Что встанет без него"
          rows={2}
          value={draft.breaksWithout}
          onChange={(event) => update({ breaksWithout: event.target.value })}
        />
        <FieldError message={fieldErrors.breaksWithout} />
      </label>

      <label>
        Заметка
        <textarea
          name="note"
          aria-label="Заметка"
          rows={2}
          value={draft.note}
          onChange={(event) => update({ note: event.target.value })}
        />
        <FieldError message={fieldErrors.note} />
      </label>

      <label>
        Аккаунт квоты
        <input
          name="quotaAccount"
          aria-label="Аккаунт квоты"
          value={draft.quotaAccount}
          onChange={(event) => update({ quotaAccount: event.target.value })}
        />
        <FieldError message={fieldErrors.quotaAccount} />
      </label>

      <label>
        Баланс: остаток
        <input
          name="balanceAmount"
          aria-label="Баланс: остаток"
          inputMode="decimal"
          value={draft.balanceAmount}
          onChange={(event) => update({ balanceAmount: event.target.value })}
        />
        <FieldError message={fieldErrors.balanceAmount} />
      </label>

      <label>
        Баланс: расход в день
        <input
          ref={dailySpendRef}
          name="balanceDailySpend"
          aria-label="Баланс: расход в день"
          inputMode="decimal"
          value={draft.balanceDailySpend}
          onChange={(event) => update({ balanceDailySpend: event.target.value })}
        />
        <FieldError message={fieldErrors.balanceDailySpend} />
      </label>

      {!isCreate && resource?.balance && state ? (
        <p className="note">
          Остаток записан {shortDateTimeLabel(resource.balance.recordedAt, state.now)}
        </p>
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
        aria-label="Сохранить"
        disabled={saving || blocked}
        aria-busy={saving}
        onClick={() => submitHolder.current?.()}
      >
        Сохранить
      </button>
    );
  };
  return { guard, submitHolder, SaveButton };
}

function beforeEditClose(guard: EditGuard): boolean {
  if (guard.saving) return false;
  if (!guard.dirty) return true;
  if (typeof window === "undefined" || typeof window.confirm !== "function") return true;
  return window.confirm("Закрыть без сохранения изменений?");
}

export function openResourceEditPanel(
  env: ResourceEditEnv,
  resourceId: string,
  options: { replace?: boolean; focus?: "balanceDailySpend" } = {},
): void {
  const state = env.controller.getSnapshot().data ?? env.initialState;
  const resource = state?.resources.find((item) => item.id === resourceId);
  if (!resource) return;
  const { guard, submitHolder, SaveButton } = makeEditControls();
  const spec: PanelSpec = {
    variant: "edit",
    title: "Цена и срок",
    sub: resource.name || resource.id,
    ariaLabel: `Изменить ${resource.name || resource.id}`,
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
    beforeClose: () => beforeEditClose(guard),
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
  const { guard, submitHolder, SaveButton } = makeEditControls();
  const spec: PanelSpec = {
    variant: "edit",
    title: "Новый ресурс",
    sub: "Ресурс",
    ariaLabel: "Добавить ресурс",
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
    beforeClose: () => beforeEditClose(guard),
    isDirty: () => guard.dirty,
  };
  env.openPanel(spec, options.replace ? { replace: true } : undefined);
}

