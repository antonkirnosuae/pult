// TAS-1352: загрузка /api/state раз в 30 секунд и при возврате на вкладку.
// Контроллер не зависит от React: его можно проверять в node-тестах.
import {
  moscowTimeLabel,
  type Check,
  type Incident,
  type Measurement,
  type ModelLimit,
  type Outage,
  type Project,
  type Resource,
  type Settings,
} from "../contract/index";
import { fetchWithTimeout } from "./http";
import { dictionaries } from "../i18n";
import type { Locale } from "../contract/index";

export type StatePayment = {
  resourceId: string;
  date: string;
};

export type PaymentLogEntry = {
  id: number;
  resourceId: string;
  paidAt: string;
  fromPaidUntil: string | null;
  toPaidUntil: string;
  paymentDay: number | null;
  source: "manual" | "auto";
  /** Сумма оплаты; старые записи до миграции 14 без поля/null. */
  amount?: number | null;
};

export type WebhookKind = "taskless" | "custom";

export type PultSettings = Settings & {
  webhookConfigured?: boolean;
  webhookSource?: "env" | "space" | null;
  /** Признак адреса Taskless; сам адрес сервер наружу не отдаёт. */
  webhookKind?: WebhookKind | null;
};

export type PultStateResponse = {
  resources: Resource[];
  projects: Project[];
  measurements: Measurement[];
  checks: Check[];
  modelLimits: ModelLimit[];
  incidents: Incident[];
  payments: StatePayment[];
  paymentLog: PaymentLogEntry[];
  settings: PultSettings;
  outages?: readonly Outage[];
  now: string;
};

export type PultPhase = "loading" | "ready" | "login" | "offline";

export type PultSnapshot = {
  phase: PultPhase;
  data: PultStateResponse | null;
  /** Когда впервые пропала связь (мс), показывается как «Нет связи с ЧЧ:ММ». */
  offlineSince: number | null;
  lastSuccessAt: number | null;
};

export type VisibilityDocument = {
  readonly hidden: boolean;
  addEventListener(type: "visibilitychange", listener: () => void): void;
  removeEventListener(type: "visibilitychange", listener: () => void): void;
};

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export type PultStateControllerOptions = {
  fetchImpl?: FetchLike;
  now?: () => number;
  document?: VisibilityDocument | null;
  intervalMs?: number;
  setIntervalImpl?: (handler: () => void, timeout: number) => ReturnType<typeof setInterval>;
  clearIntervalImpl?: (handle: ReturnType<typeof setInterval>) => void;
};

export const STATE_POLL_INTERVAL_MS = 30_000;

function defaultDocument(): VisibilityDocument | null {
  if (typeof document === "undefined") return null;
  return document as unknown as VisibilityDocument;
}

function isStateResponse(value: unknown): value is PultStateResponse {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  return (
    Array.isArray(candidate.resources) &&
    Array.isArray(candidate.projects) &&
    Array.isArray(candidate.measurements) &&
    Array.isArray(candidate.checks) &&
    Array.isArray(candidate.modelLimits) &&
    Array.isArray(candidate.incidents) &&
    Array.isArray(candidate.payments) &&
    Array.isArray(candidate.paymentLog) &&
    typeof candidate.settings === "object" &&
    candidate.settings !== null &&
    typeof candidate.now === "string"
  );
}

/** Время обрыва по Москве в формате ЧЧ:ММ. */
export function formatMoscowTime(ms: number): string {
  const label = moscowTimeLabel(ms);
  if (label) return label;
  const date = new Date(ms);
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

export function offlineLabel(offlineSince: number, locale: Locale = "ru"): string {
  return dictionaries[locale].common.offlineSince(formatMoscowTime(offlineSince));
}

export class PultStateController {
  private snapshot: PultSnapshot = {
    phase: "loading",
    data: null,
    offlineSince: null,
    lastSuccessAt: null,
  };
  private listeners = new Set<() => void>();
  private seq = 0;
  /** Последний запущенный load: обогнанный запрос ждёт его исхода, а не врёт об успехе. */
  private latestLoad: { seq: number; promise: Promise<"loaded" | "failed" | "superseded"> } | null = null;
  /** Растёт при каждой локальной правке: старый ответ её не затирает. */
  private revision = 0;
  /** Растёт при каждом изменении данных: по нему мутация понимает, что её обогнали. */
  private version = 0;
  /** Ревизия сессии входа: по ней клиент сбрасывает кэши, пережившие выход. */
  private sessionEpoch = 0;
  private pageInput: (() => boolean) | null = null;
  private started = false;
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly fetchImpl: FetchLike;
  private readonly now: () => number;
  private readonly doc: VisibilityDocument | null;
  private readonly intervalMs: number;
  private readonly setIntervalImpl: (handler: () => void, timeout: number) => ReturnType<typeof setInterval>;
  private readonly clearIntervalImpl: (handle: ReturnType<typeof setInterval>) => void;
  private readonly onVisibility = () => {
    if (!this.doc?.hidden) void this.load();
  };

  constructor(options: PultStateControllerOptions = {}) {
    this.fetchImpl =
      options.fetchImpl ??
      ((input, init) => {
        if (typeof fetch !== "function") {
          return Promise.reject(new Error(dictionaries.ru.errors.fetchUnavailable));
        }
        return fetch(input, init);
      });
    this.now = options.now ?? (() => Date.now());
    this.doc = options.document === undefined ? defaultDocument() : options.document;
    this.intervalMs = options.intervalMs ?? STATE_POLL_INTERVAL_MS;
    this.setIntervalImpl =
      options.setIntervalImpl ??
      ((handler, timeout) => globalThis.setInterval(handler, timeout));
    this.clearIntervalImpl =
      options.clearIntervalImpl ?? ((handle) => globalThis.clearInterval(handle));
  }

  getSnapshot = (): PultSnapshot => this.snapshot;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  private emit(next: PultSnapshot): void {
    this.snapshot = next;
    for (const listener of this.listeners) listener();
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.doc?.addEventListener("visibilitychange", this.onVisibility);
    this.timer = this.setIntervalImpl(() => void this.load(), this.intervalMs);
    void this.load();
  }

  stop(): void {
    if (!this.started) return;
    this.started = false;
    if (this.timer !== null) {
      this.clearIntervalImpl(this.timer);
      this.timer = null;
    }
    this.doc?.removeEventListener("visibilitychange", this.onVisibility);
  }

  /** Версия данных: снимок до и после мутации сравнивается по ней. */
  getVersion(): number {
    return this.version;
  }

  /** Запрос с тем же fetch, что и опрос состояния (удобно для мутаций и тестов). */
  async request(input: string, init?: RequestInit): Promise<Response> {
    const response = await fetchWithTimeout(this.fetchImpl, input, init);
    // 401 на любом запросе — та же истёкшая сессия: вход показываем сразу,
    // а не через полминуты со следующим опросом.
    if (response.status === 401) this.expireSession();
    return response;
  }

  /**
   * Сессия истекла. Снимок не обнуляем: App решит, показывать ли вход поверх
   * изменённой формы (введённое не должно пропасть). Без такой формы App
   * показывает только экран входа. Ответы, запрошенные раньше, отбрасываем.
   */
  expireSession(): void {
    if (this.snapshot.phase === "login") return;
    this.sessionEpoch += 1;
    this.seq += 1;
    // Прерванная загрузка — неудачная: иначе проверка после потерянного ответа
    // поверит старому снимку и повтор создаст дубль.
    this.latestLoad = { seq: this.seq, promise: Promise.resolve("failed") };
    this.emit({ ...this.snapshot, phase: "login", offlineSince: null });
  }

  /** Форма вне панелей сообщает, есть ли в ней несохранённое. */
  watchPageInput(isDirty: () => boolean): () => void {
    this.pageInput = isDirty;
    return () => {
      if (this.pageInput === isDirty) this.pageInput = null;
    };
  }

  hasPageInput(): boolean {
    return this.pageInput?.() === true;
  }

  /** Ревизия сессии: растёт при выходе, 401 и входе после экрана входа. */
  getSessionEpoch(): number {
    return this.sessionEpoch;
  }

  /**
   * Локально завершить вход: экран входа, прежние данные не показываем.
   * Сессию на сервере к этому моменту уже удалил `POST /auth/logout`.
   */
  logout(): void {
    this.sessionEpoch += 1;
    this.revision += 1;
    this.seq += 1;
    this.latestLoad = null;
    this.emit({
      phase: "login",
      data: null,
      offlineSince: null,
      lastSuccessAt: this.snapshot.lastSuccessAt,
    });
  }

  /** Локальная правка: применяет изменение и защищает его от старых ответов. */
  edit(update: PultStateResponse | ((current: PultStateResponse) => PultStateResponse)): void {
    this.revision += 1;
    this.version += 1;
    const data = this.snapshot.data;
    if (!data) {
      this.emit({ ...this.snapshot });
      return;
    }
    const next = typeof update === "function" ? update(data) : update;
    this.emit({ ...this.snapshot, data: next });
  }

  /** Пометить правку, не меняя снимок: ответы, запрошенные раньше, отбрасываются. */
  touch(): void {
    this.revision += 1;
    this.version += 1;
  }

  /**
   * Заменить состояние целиком (ответ мутации или свежий `/api/state`).
   * Частичных слияний нет: снимок либо заменяется полностью, либо остаётся.
   */
  replaceState(next: PultStateResponse): void {
    if (!isStateResponse(next)) return;
    if (this.snapshot.phase === "login") this.sessionEpoch += 1;
    this.revision += 1;
    this.version += 1;
    this.emit({
      phase: "ready",
      data: next,
      offlineSince: null,
      lastSuccessAt: this.now(),
    });
  }

  /**
   * Ответ мутации: если с её отправки состояние никто не менял — берём
   * переданное полное состояние; если формат не полного состояния или
   * состояние уже изменилось — перечитываем `/api/state` (без частичных слияний).
   */
  async applyMutationResponse(
    startedVersion: number,
    payload: unknown,
  ): Promise<"applied" | "reloaded" | "reload_failed"> {
    if (isStateResponse(payload)) {
      if (this.version === startedVersion) {
        this.replaceState(payload);
        return "applied";
      }
      return this.reloadAfterMutation();
    }
    return this.reloadAfterMutation();
  }

  private async reloadAfterMutation(): Promise<"reloaded" | "reload_failed"> {
    // «superseded» — параллельный load() или локальная правка уже обновляют
    // снимок: это не ошибка перечитывания, алерт человеку показывать не нужно.
    return (await this.loadOutcome()) === "failed" ? "reload_failed" : "reloaded";
  }

  /**
   * Обновить состояние. `false` — только если обновление действительно не
   * удалось (включая случай, когда обогнавший load тоже упал).
   */
  async load(): Promise<boolean> {
    return (await this.loadOutcome()) !== "failed";
  }

  private async loadOutcome(): Promise<"loaded" | "failed" | "superseded"> {
    const seq = ++this.seq;
    const revision = this.revision;
    const promise = this.runLoad(seq, revision);
    this.latestLoad = { seq, promise };
    return promise;
  }

  /**
   * Исход более нового load, который обогнал этот. Его провал обязан дойти
   * до вызывающего, а успех означает лишь, что ответ этого запроса устарел.
   */
  private async newerLoadOutcome(seq: number): Promise<"loaded" | "failed" | "superseded"> {
    const latest = this.latestLoad;
    if (latest && latest.seq > seq) {
      return (await latest.promise) === "failed" ? "failed" : "superseded";
    }
    return "superseded";
  }

  private async runLoad(seq: number, revision: number): Promise<"loaded" | "failed" | "superseded"> {
    let response: Response;
    try {
      response = await fetchWithTimeout(this.fetchImpl, "/api/state", {
        credentials: "same-origin",
        headers: { Accept: "application/json" },
        cache: "no-store",
      });
    } catch {
      if (seq !== this.seq) return this.newerLoadOutcome(seq);
      if (revision !== this.revision) return "superseded";
      this.fail(seq, revision);
      return "failed";
    }
    if (seq !== this.seq) return this.newerLoadOutcome(seq);
    if (revision !== this.revision) return "superseded";
    if (response.status === 401) {
      this.expireSession();
      return "failed";
    }
    if (!response.ok) {
      this.fail(seq, revision);
      return "failed";
    }
    let json: unknown;
    try {
      json = await response.json();
    } catch {
      if (seq !== this.seq) return this.newerLoadOutcome(seq);
      if (revision !== this.revision) return "superseded";
      this.fail(seq, revision);
      return "failed";
    }
    if (seq !== this.seq) return this.newerLoadOutcome(seq);
    if (revision !== this.revision) return "superseded";
    if (!isStateResponse(json)) {
      this.fail(seq, revision);
      return "failed";
    }
    if (this.snapshot.phase === "login") this.sessionEpoch += 1;
    this.version += 1;
    this.emit({
      phase: "ready",
      data: json,
      offlineSince: null,
      lastSuccessAt: this.now(),
    });
    return "loaded";
  }

  private fail(seq: number, revision: number): void {
    if (seq !== this.seq || revision !== this.revision) return;
    const current = this.snapshot;
    // Обрыв связи не продлевает истёкшую сессию: вход остаётся на экране.
    if (current.phase === "login" && current.data) return;
    if (current.data) {
      this.emit({
        ...current,
        phase: "ready",
        offlineSince: current.offlineSince ?? this.now(),
      });
    } else {
      this.emit({ ...current, phase: "offline", offlineSince: this.now() });
    }
  }
}
