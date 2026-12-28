import { describe, expect, it, vi } from "vitest";
import {
  PultStateController,
  offlineLabel,
  type PultStateResponse,
  type VisibilityDocument,
} from "./state";

function stateFixture(overrides: Partial<PultStateResponse> = {}): PultStateResponse {
  return {
    resources: [],
    projects: [],
    measurements: [],
    checks: [],
    modelLimits: [],
    incidents: [],
    payments: [],
    paymentLog: [],
    settings: {
      thresholds: { serverDays: 7, domainDays: 30, otherDays: 3 },
      alerts: {
        payment: true,
        server: true,
        site: true,
        backup: true,
        disk: true,
        modelLimit: true,
      },
      showForeign: true,
      locale: null,
    },
    now: "2026-11-18T10:00:00.000Z",
    ...overrides,
  };
}

function response(status: number, body: unknown): Response {
  return {
    status,
    ok: status >= 200 && status < 300,
    json: async () => body,
  } as unknown as Response;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function fakeDocument() {
  const listeners = new Set<() => void>();
  const doc: VisibilityDocument & { hidden: boolean } = {
    hidden: false,
    addEventListener(_type, listener) {
      listeners.add(listener);
    },
    removeEventListener(_type, listener) {
      listeners.delete(listener);
    },
  };
  return {
    doc,
    fireVisibility() {
      for (const listener of listeners) listener();
    },
    listenerCount: () => listeners.size,
  };
}

describe("загрузка /api/state", () => {
  it("грузит сразу, раз в 30 секунд и при возврате на вкладку; stop снимает таймер", async () => {
    const calls: string[] = [];
    const timer: { tick: (() => void) | null } = { tick: null };
    let intervalMs = 0;
    let cleared = false;
    const doc = fakeDocument();
    const controller = new PultStateController({
      fetchImpl: async (input) => {
        calls.push(input);
        return response(200, stateFixture());
      },
      document: doc.doc,
      now: () => 1000,
      setIntervalImpl: (handler, timeout) => {
        timer.tick = handler;
        intervalMs = timeout;
        return 1 as unknown as ReturnType<typeof setInterval>;
      },
      clearIntervalImpl: () => {
        cleared = true;
      },
    });

    controller.start();
    await flush();
    expect(calls).toEqual(["/api/state"]);
    expect(intervalMs).toBe(30_000);
    expect(controller.getSnapshot().phase).toBe("ready");

    timer.tick?.();
    await flush();
    expect(calls).toHaveLength(2);

    doc.doc.hidden = false;
    doc.fireVisibility();
    await flush();
    expect(calls).toHaveLength(3);

    doc.doc.hidden = true;
    doc.fireVisibility();
    await flush();
    expect(calls).toHaveLength(3);

    controller.stop();
    expect(cleared).toBe(true);
    expect(doc.listenerCount()).toBe(0);
  });

  it("401 переводит на экран входа", async () => {
    const controller = new PultStateController({
      fetchImpl: async () => response(401, { error: "unauthorized" }),
      document: null,
      now: () => 1000,
    });
    await controller.load();
    expect(controller.getSnapshot()).toMatchObject({ phase: "login", data: null });
  });

  it("401 на любом запросе — вход сразу; обрыв связи его не снимает, успешный опрос снимает", async () => {
    let mode: "ok" | "offline" | "500" = "ok";
    const controller = new PultStateController({
      fetchImpl: async (input) => {
        if (input !== "/api/state") return response(401, { error: "unauthorized" });
        if (mode === "offline") throw new TypeError("network");
        return mode === "500" ? response(500, {}) : response(200, stateFixture());
      },
      document: null,
      now: () => 1000,
    });
    await controller.load();
    await controller.request("/api/resources/x", { method: "PATCH" });
    expect(controller.getSnapshot().phase).toBe("login");
    expect(controller.getSnapshot().data).not.toBeNull();
    for (const next of ["offline", "500"] as const) {
      mode = next;
      await controller.load();
      expect(controller.getSnapshot().phase).toBe("login");
    }
    mode = "ok";
    await controller.load();
    expect(controller.getSnapshot().phase).toBe("ready");
  });

  it("загрузка, прерванная истёкшей сессией, не считается удачной", async () => {
    const pending = deferred<Response>();
    let call = 0;
    const controller = new PultStateController({
      fetchImpl: () => {
        call += 1;
        return call === 1 ? Promise.resolve(response(200, stateFixture())) : pending.promise;
      },
      document: null,
      now: () => 1000,
    });
    await controller.load();
    const loading = controller.load();
    controller.expireSession();
    pending.resolve(response(200, stateFixture()));
    expect(await loading).toBe(false);
    expect(controller.getSnapshot().phase).toBe("login");
  });

  it("ответ, запрошенный до правки и пришедший после, не меняет экран", async () => {
    const pending = deferred<Response>();
    let call = 0;
    const controller = new PultStateController({
      fetchImpl: () => {
        call += 1;
        return call === 1 ? Promise.resolve(response(200, stateFixture())) : pending.promise;
      },
      document: null,
      now: () => 1000,
    });
    await controller.load();
    const loading = controller.load();
    const before = stateFixture();
    const after = stateFixture({ now: "2026-11-18T10:05:00.000Z" });
    controller.edit(() => after);
    pending.resolve(response(200, before));
    await loading;
    expect(controller.getSnapshot().data).toEqual(after);
    expect(controller.getSnapshot().phase).toBe("ready");
  });

  it("старый ответ 401 после правки тоже не затирает экран", async () => {
    const pending = deferred<Response>();
    let call = 0;
    const controller = new PultStateController({
      fetchImpl: () => {
        call += 1;
        return call === 1 ? Promise.resolve(response(200, stateFixture())) : pending.promise;
      },
      document: null,
      now: () => 1000,
    });
    await controller.load();
    const loading = controller.load();
    controller.touch();
    pending.resolve(response(401, { error: "unauthorized" }));
    await loading;
    expect(controller.getSnapshot().phase).toBe("ready");
    expect(controller.getSnapshot().data).not.toBeNull();
  });

  it("при обрыве данные остаются, видна подпись «Нет связи с 12:40», восстановление её убирает", async () => {
    const failedAt = Date.parse("2026-11-18T09:40:00.000Z"); // 12:40 по Москве
    let mode: "ok" | "fail" = "ok";
    let clock = failedAt;
    const data = stateFixture();
    const controller = new PultStateController({
      fetchImpl: async () => {
        if (mode === "fail") throw new TypeError("Failed to fetch");
        return response(200, data);
      },
      document: null,
      now: () => clock,
    });

    await controller.load();
    expect(controller.getSnapshot().phase).toBe("ready");
    expect(controller.getSnapshot().data).toEqual(data);

    mode = "fail";
    clock = failedAt;
    await controller.load();
    const offline = controller.getSnapshot();
    expect(offline.phase).toBe("ready");
    expect(offline.data).toEqual(data);
    expect(offline.offlineSince).toBe(failedAt);
    expect(offlineLabel(offline.offlineSince!)).toBe("Нет связи с 12:40");

    // повторный обрыв не сдвигает время начала обрыва
    clock = failedAt + 60_000;
    await controller.load();
    expect(controller.getSnapshot().offlineSince).toBe(failedAt);

    mode = "ok";
    clock = failedAt + 120_000;
    await controller.load();
    expect(controller.getSnapshot().offlineSince).toBeNull();
    expect(controller.getSnapshot().data).toEqual(data);
  });

  it("первый обрыв без данных показывает экран недоступности, а не пустой Пульт", async () => {
    const controller = new PultStateController({
      fetchImpl: async () => {
        throw new Error("network down");
      },
      document: null,
      now: () => 5000,
    });
    await controller.load();
    expect(controller.getSnapshot()).toMatchObject({
      phase: "offline",
      data: null,
      offlineSince: 5000,
    });
  });

  it("битый ответ не затирает прежние данные", async () => {
    let call = 0;
    const data = stateFixture();
    const controller = new PultStateController({
      fetchImpl: async () => {
        call += 1;
        if (call === 1) return response(200, data);
        return response(200, { unexpected: true });
      },
      document: null,
      now: () => 1000,
    });
    await controller.load();
    await controller.load();
    expect(controller.getSnapshot().data).toEqual(data);
    expect(controller.getSnapshot().offlineSince).toBe(1000);
  });

  it("ответ мутации в формате состояния заменяет снимок целиком, только если снимок не меняли", async () => {
    const initial = stateFixture();
    const mutationState = stateFixture({ now: "2026-11-18T10:30:00.000Z" });
    let calls = 0;
    const controller = new PultStateController({
      fetchImpl: async () => {
        calls += 1;
        return response(200, stateFixture({ now: "2026-11-18T11:00:00.000Z" }));
      },
      document: null,
      now: () => 1000,
    });
    await controller.load();
    expect(calls).toBe(1);
    const version = controller.getVersion();
    const result = await controller.applyMutationResponse(version, mutationState);
    expect(result).toBe("applied");
    expect(calls).toBe(1);
    expect(controller.getSnapshot().data).toEqual(mutationState);
    expect(controller.getVersion()).not.toBe(version);
    expect(controller.getSnapshot().data).not.toEqual(initial);
  });

  it("если снимок изменили с отправки мутации — перечитывает /api/state, а не берёт старый ответ", async () => {
    const initial = stateFixture();
    const serverFresh = stateFixture({ now: "2026-11-18T11:00:00.000Z" });
    const staleMutation = stateFixture({ now: "2026-11-18T10:15:00.000Z" });
    const calls: string[] = [];
    const controller = new PultStateController({
      fetchImpl: async (input) => {
        calls.push(input);
        return response(200, serverFresh);
      },
      document: null,
      now: () => 1000,
    });
    await controller.load();
    const version = controller.getVersion();
    controller.touch();
    const result = await controller.applyMutationResponse(version, staleMutation);
    expect(result).toBe("reloaded");
    expect(calls).toEqual(["/api/state", "/api/state"]);
    expect(controller.getSnapshot().data).toEqual(serverFresh);
    expect(controller.getSnapshot().data).not.toEqual(initial);
  });

  it("частичный ответ мутации не сливается в состояние, а перечитывает /api/state", async () => {
    const initial = stateFixture({
      resources: [
        {
          id: "srv",
          kind: "server",
          name: "srv",
          required: true,
          price: 100,
          currency: "RUB",
          period: "month",
          paidUntil: "2026-11-21",
          payment: "manual",
          ownership: "own",
          projectIds: [],
          isAi: null,
        },
      ],
    });
    const fresh = stateFixture({
      resources: [{ ...initial.resources[0]!, price: 200 }],
      now: "2026-11-18T11:00:00.000Z",
    });
    const calls: string[] = [];
    const controller = new PultStateController({
      fetchImpl: async (input) => {
        calls.push(input);
        return response(200, fresh);
      },
      document: null,
      now: () => 1000,
    });
    await controller.load();
    const version = controller.getVersion();
    const result = await controller.applyMutationResponse(version, { id: "srv", price: 150 });
    expect(result).toBe("reloaded");
    expect(calls).toEqual(["/api/state", "/api/state"]);
    expect(controller.getSnapshot().data).toEqual(fresh);
    expect(controller.getSnapshot().data?.resources[0]?.price).toBe(200);
  });

  it("ошибка перечитывания после мутации возвращается как reload_failed, а не reloaded", async () => {
    const initial = stateFixture();
    let calls = 0;
    const controller = new PultStateController({
      fetchImpl: async () => {
        calls += 1;
        return calls === 1 ? response(200, initial) : response(500, { error: "boom" });
      },
      document: null,
      now: () => 1000,
    });
    await controller.load();
    const partial = await controller.applyMutationResponse(controller.getVersion(), { id: "srv" });
    expect(partial).toBe("reload_failed");

    const startedVersion = controller.getVersion();
    controller.touch();
    const stale = await controller.applyMutationResponse(startedVersion, stateFixture({ now: "2026-11-18T11:00:00.000Z" }));
    expect(stale).toBe("reload_failed");
    expect(await controller.load()).toBe(false);
  });

  it("если перечитывание после мутации обогнал более новый load, это не ошибка", async () => {
    const initial = stateFixture();
    const staleReply = deferred<Response>();
    const freshReply = deferred<Response>();
    let calls = 0;
    const controller = new PultStateController({
      fetchImpl: () => {
        calls += 1;
        if (calls === 1) return Promise.resolve(response(200, initial));
        if (calls === 2) return staleReply.promise;
        return freshReply.promise;
      },
      document: null,
      now: () => 1000,
    });
    await controller.load();
    const mutation = controller.applyMutationResponse(controller.getVersion(), { id: "srv" });
    await flush();
    expect(calls).toBe(2);
    const newer = controller.load();
    await flush();
    expect(calls).toBe(3);
    const fresh = stateFixture({ now: "2026-11-18T10:02:00.000Z" });
    freshReply.resolve(response(200, fresh));
    expect(await newer).toBe(true);
    staleReply.resolve(response(200, stateFixture({ now: "2026-11-18T10:01:00.000Z" })));
    expect(await mutation).toBe("reloaded");
    expect(controller.getSnapshot().data).toEqual(fresh);
    expect(controller.getSnapshot().phase).toBe("ready");
  });

  it("если обогнавший перечитывание load упал, мутация получает reload_failed", async () => {
    const initial = stateFixture();
    const staleReply = deferred<Response>();
    let calls = 0;
    const controller = new PultStateController({
      fetchImpl: () => {
        calls += 1;
        if (calls === 1) return Promise.resolve(response(200, initial));
        if (calls === 2) return staleReply.promise;
        return Promise.resolve(response(500, { error: "boom" }));
      },
      document: null,
      now: () => 1000,
    });
    await controller.load();
    const mutation = controller.applyMutationResponse(controller.getVersion(), { id: "srv" });
    await flush();
    expect(calls).toBe(2);
    const newer = controller.load();
    expect(await newer).toBe(false);
    staleReply.resolve(response(200, stateFixture({ now: "2026-11-18T10:02:00.000Z" })));
    expect(await mutation).toBe("reload_failed");
    expect(controller.getSnapshot().data).toEqual(initial);
    expect(controller.getSnapshot().phase).toBe("ready");
  });

  it("load(), обогнанный упавшим более новым load, возвращает false", async () => {
    const initial = stateFixture();
    const staleReply = deferred<Response>();
    let calls = 0;
    const controller = new PultStateController({
      fetchImpl: () => {
        calls += 1;
        if (calls === 1) return Promise.resolve(response(200, initial));
        if (calls === 2) return staleReply.promise;
        return Promise.resolve(response(500, { error: "boom" }));
      },
      document: null,
      now: () => 1000,
    });
    await controller.load();
    const older = controller.load();
    await flush();
    const newer = controller.load();
    expect(await newer).toBe(false);
    staleReply.resolve(response(200, stateFixture({ now: "2026-11-18T10:02:00.000Z" })));
    expect(await older).toBe(false);
    expect(controller.getSnapshot().data).toEqual(initial);
  });

  it("ответ на более старый запрос не перебивает более новый", async () => {
    const first = deferred<Response>();
    const second = deferred<Response>();
    let call = 0;
    const controller = new PultStateController({
      fetchImpl: () => {
        call += 1;
        return call === 1 ? first.promise : second.promise;
      },
      document: null,
      now: () => 1000,
    });
    const a = controller.load();
    const b = controller.load();
    const newer = stateFixture({ now: "2026-11-18T10:10:00.000Z" });
    const older = stateFixture({ now: "2026-11-18T10:00:00.000Z" });
    second.resolve(response(200, newer));
    await b;
    first.resolve(response(200, older));
    await a;
    expect(controller.getSnapshot().data).toEqual(newer);
  });

  it("зависший /api/state отменяется через 12 секунд и показывает потерю связи", async () => {
    vi.useFakeTimers();
    try {
      let aborted = false;
      let signal: AbortSignal | undefined;
      const controller = new PultStateController({
        fetchImpl: (_input, init) => {
          signal = init?.signal ?? undefined;
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              aborted = true;
              const error = new Error("aborted");
              error.name = "AbortError";
              reject(error);
            });
          });
        },
        document: null,
        now: () => 5000,
      });
      controller.start();
      await vi.advanceTimersByTimeAsync(11_999);
      expect(controller.getSnapshot().phase).toBe("loading");
      expect(aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(aborted).toBe(true);
      expect(signal?.aborted).toBe(true);
      expect(controller.getSnapshot()).toMatchObject({
        phase: "offline",
        data: null,
        offlineSince: 5000,
      });
      controller.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("зависшее чтение тела ответа тоже обрывается через 12 секунд", async () => {
    vi.useFakeTimers();
    try {
      const controller = new PultStateController({
        fetchImpl: async () =>
          ({
            status: 200,
            ok: true,
            json: () => new Promise(() => {}),
          }) as unknown as Response,
        document: null,
        now: () => 7000,
      });
      const loading = controller.load();
      await vi.advanceTimersByTimeAsync(12_000);
      expect(controller.getSnapshot()).toMatchObject({
        phase: "offline",
        data: null,
        offlineSince: 7000,
      });
      await loading;
    } finally {
      vi.useRealTimers();
    }
  });

  it("request() отменяет зависший запрос изменения через 12 секунд", async () => {
    vi.useFakeTimers();
    try {
      let aborted = false;
      const controller = new PultStateController({
        fetchImpl: (_input, init) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              aborted = true;
              reject(new Error("aborted"));
            });
          }),
        document: null,
      });
      const pending = controller.request("/api/resources", { method: "POST" });
      const caught = pending.catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(12_000);
      expect(aborted).toBe(true);
      expect(await caught).toBeInstanceOf(Error);
    } finally {
      vi.useRealTimers();
    }
  });
});
