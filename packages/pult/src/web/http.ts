// TAS-1375: предел ожидания любого запроса веба — 12 секунд, включая чтение
// тела ответа. Предел короче интервала опроса (30 с), поэтому истёкший запрос
// становится обычной потерей связи, а схема seq/revision не меняется.
export const REQUEST_TIMEOUT_MS = 12_000;

export type WebFetch = (input: string, init?: RequestInit) => Promise<Response>;

export class RequestTimeoutError extends Error {
  constructor() {
    super("Превышено время ожидания ответа");
    this.name = "RequestTimeoutError";
  }
}

type AbortRace = {
  controller: AbortController;
  timeout: Promise<never>;
  cleanup: () => void;
};

function createAbortRace(
  timeoutMs: number,
  externalSignal: AbortSignal | null | undefined,
): AbortRace {
  const controller = new AbortController();
  let rejectTimeout!: (error: Error) => void;
  const timeout = new Promise<never>((_resolve, reject) => {
    rejectTimeout = reject;
  });
  // Если тело ответа так и не прочитали, таймаут всё равно сработает:
  // не оставляем необработанный reject.
  timeout.catch(() => {});

  let timer: ReturnType<typeof setTimeout> | null = null;
  let settled = false;
  const abortWith = (error: Error) => {
    if (settled) return;
    settled = true;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    if (!controller.signal.aborted) controller.abort();
    rejectTimeout(error);
  };

  timer = setTimeout(() => abortWith(new RequestTimeoutError()), timeoutMs);
  const onExternalAbort = () => {
    const error = new Error("Запрос отменён");
    error.name = "AbortError";
    abortWith(error);
  };
  if (externalSignal) {
    if (externalSignal.aborted) {
      onExternalAbort();
    } else {
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }

  const cleanup = () => {
    settled = true;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    externalSignal?.removeEventListener("abort", onExternalAbort);
  };

  return { controller, timeout, cleanup };
}

function wrapResponse(response: Response, timeout: Promise<never>, cleanup: () => void): Response {
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    cleanup();
  };
  const read = <T>(reader: () => Promise<T>) => async (): Promise<T> => {
    try {
      return await Promise.race([Promise.resolve().then(reader), timeout]);
    } finally {
      finish();
    }
  };
  return new Proxy(response, {
    get(target, prop) {
      if (prop === "json") return read(() => target.json());
      if (prop === "text") return read(() => target.text());
      if (prop === "arrayBuffer") return read(() => target.arrayBuffer());
      if (prop === "blob") return read(() => target.blob());
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/** Запрос с пределом на ожидание ответа и на чтение его тела. */
export async function fetchWithTimeout(
  fetchImpl: WebFetch,
  input: string,
  init: RequestInit = {},
  timeoutMs = REQUEST_TIMEOUT_MS,
): Promise<Response> {
  const { controller, timeout, cleanup } = createAbortRace(timeoutMs, init.signal);
  let response: Response;
  try {
    response = await Promise.race([
      fetchImpl(input, { ...init, signal: controller.signal }),
      timeout,
    ]);
  } catch (error) {
    cleanup();
    throw error;
  }
  return wrapResponse(response, timeout, cleanup);
}
