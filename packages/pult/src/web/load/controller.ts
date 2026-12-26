// TAS-1367: загрузка истории нагрузки `GET /api/load?range=...`.
// Переключение периода отменяет прошлый ответ: устаревший (медленный) ответ
// за сутки не перебивает уже показанную неделю или месяц.
import {
  loadHistorySchema,
  loadRangeSchema,
  type LoadHistory,
  type LoadRange,
} from "../../contract/index";
import { RequestTimeoutError, fetchWithTimeout } from "../http";

export type LoadSnapshot = {
  range: LoadRange;
  data: LoadHistory | null;
  loading: boolean;
  error: string | null;
};

export const LOAD_REFRESH_MS = 5 * 60 * 1000;

export type LoadFetch = (input: string, init?: RequestInit) => Promise<Response>;

export type LoadControllerOptions = {
  fetchImpl?: LoadFetch;
  initialRange?: LoadRange;
};

export const LOAD_RANGE_LABELS: ReadonlyArray<readonly [LoadRange, string]> = [
  ["day", "Сутки"],
  ["week", "Неделя"],
  ["month", "Месяц"],
];

export class LoadController {
  private snapshot: LoadSnapshot;
  private listeners = new Set<() => void>();
  private seq = 0;
  private inFlight: { range: LoadRange; seq: number; promise: Promise<void> } | null = null;
  private loadedAt: number | null = null;
  private readonly fetchImpl: LoadFetch;

  constructor(options: LoadControllerOptions = {}) {
    this.fetchImpl =
      options.fetchImpl ??
      ((input, init) => {
        if (typeof fetch !== "function") {
          return Promise.reject(new Error("fetch недоступен"));
        }
        return fetch(input, init);
      });
    this.snapshot = {
      range: loadRangeSchema.parse(options.initialRange ?? "day"),
      data: null,
      loading: false,
      error: null,
    };
  }

  getSnapshot = (): LoadSnapshot => this.snapshot;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  private emit(next: LoadSnapshot): void {
    this.snapshot = next;
    for (const listener of this.listeners) listener();
  }

  /**
   * Загрузить текущий период, если данных ещё нет или они старше 5 минут.
   * Повторное открытие вида/панели через час сразу перечитывает историю,
   * оставляя прежние точки на экране до ответа.
   */
  ensure(range: LoadRange = this.snapshot.range): Promise<void> {
    const sameRange = this.snapshot.range === range && this.snapshot.data?.range === range;
    const fresh =
      sameRange &&
      !this.snapshot.loading &&
      this.loadedAt !== null &&
      Date.now() - this.loadedAt < LOAD_REFRESH_MS;
    if (fresh) {
      return Promise.resolve();
    }
    if (this.snapshot.range === range && this.inFlight?.range === range) {
      return this.inFlight.promise;
    }
    return this.load(range);
  }

  /** Перечитать текущий период, оставив прежние данные на экране до ответа. */
  refresh(): Promise<void> {
    if (this.inFlight?.range === this.snapshot.range) {
      return this.inFlight.promise;
    }
    return this.load(this.snapshot.range);
  }

  setRange(range: LoadRange): Promise<void> {
    const next = loadRangeSchema.parse(range);
    if (next === this.snapshot.range && this.snapshot.data?.range === next && !this.snapshot.loading) {
      return Promise.resolve();
    }
    return this.load(next);
  }

  retry(): Promise<void> {
    return this.load(this.snapshot.range);
  }

  private load(range: LoadRange): Promise<void> {
    const seq = ++this.seq;
    // Прогноз от периода не зависит, поэтому прежний снимок (и прогноз, и
    // строки) остаётся на экране, пока грузится новый период.
    const keepData = this.snapshot.data;
    this.emit({ range, data: keepData, loading: true, error: null });
    const promise = this.run(seq, range, keepData);
    this.inFlight = { range, seq, promise };
    return promise;
  }

  private async run(seq: number, range: LoadRange, previous: LoadHistory | null): Promise<void> {
    let response: Response;
    try {
      response = await fetchWithTimeout(this.fetchImpl, `/api/load?range=${range}`, {
        credentials: "same-origin",
        headers: { Accept: "application/json" },
        cache: "no-store",
      });
    } catch {
      if (seq !== this.seq) return;
      this.inFlight = null;
      this.fail(range, previous, "Нет связи — историю нагрузки не удалось загрузить.");
      return;
    }
    if (seq !== this.seq) return;
    if (response.status === 401) {
      this.inFlight = null;
      this.loadedAt = null;
      this.emit({ range, data: null, loading: false, error: "Сессия истекла — войдите заново." });
      return;
    }
    if (!response.ok) {
      this.inFlight = null;
      this.fail(range, previous, `Сервер ответил ${response.status} — историю нагрузки не удалось загрузить.`);
      return;
    }
    let json: unknown;
    try {
      json = await response.json();
    } catch (error) {
      if (seq !== this.seq) return;
      this.inFlight = null;
      const timedOut =
        error instanceof RequestTimeoutError ||
        (error instanceof Error && error.name === "AbortError");
      this.fail(
        range,
        previous,
        timedOut
          ? "Нет связи — историю нагрузки не удалось загрузить."
          : "Сервер прислал нечитаемый ответ истории нагрузки.",
      );
      return;
    }
    if (seq !== this.seq) return;
    const parsed = loadHistorySchema.safeParse(json);
    if (!parsed.success || parsed.data.range !== range) {
      this.inFlight = null;
      this.fail(range, previous, "Сервер прислал историю нагрузки не того периода.");
      return;
    }
    this.inFlight = null;
    this.loadedAt = Date.now();
    this.emit({ range, data: parsed.data, loading: false, error: null });
  }

  private fail(range: LoadRange, previous: LoadHistory | null, message: string): void {
    // Прежние точки другого периода после ошибки не рисуем на новой шкале:
    // ошибка и «Повторить» остаются, данных чужого range в снимке нет.
    const sameRange = previous?.range === range;
    this.emit({ range, data: sameRange ? previous : null, loading: false, error: message });
  }
}
