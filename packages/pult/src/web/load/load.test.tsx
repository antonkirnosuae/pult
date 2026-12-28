// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import {
  loadHistorySchema,
  measurementSchema,
  resourceSchema,
  settingsSchema,
  type LoadHistory,
  type LoadRange,
  type Measurement,
  type Resource,
} from "../../contract/index";
import { PanelHost, PanelProvider, usePanels } from "../panels";
import { PultContext, type PultContextValue } from "../pultContext";
import { ResourcePanelContent } from "../resource/ResourcePanel";
import { PultStateController, type PultStateResponse } from "../state";
import { mockState } from "../dates/mockData";
import { LOAD_REFRESH_MS, LoadProvider } from "./context";
import { LoadController } from "./controller";
import { LoadTicks } from "./charts";
import { LoadView } from "./Load";
import { buildLoadRows, loadTicks } from "./model";

const NOW = "2026-11-18T07:00:00.000Z"; // 10:00 МСК
const FRESH = "2026-11-18T06:59:00.000Z"; // 09:59 МСК
const OLD = "2026-11-18T06:40:00.000Z"; // 09:40 МСК

function server(id: string, overrides: Partial<Resource> = {}): Resource {
  return resourceSchema.parse({
    id,
    kind: "server",
    name: id,
    price: null,
    currency: null,
    period: null,
    paidUntil: null,
    payment: "manual",
    ownership: "own",
    projectIds: [],
    ...overrides,
  });
}

function measurement(
  resourceId: string,
  overrides: Partial<Measurement> = {},
): Measurement {
  return measurementSchema.parse({
    id: `m-${resourceId}-${overrides.measuredAt ?? FRESH}`,
    resourceId,
    measuredAt: FRESH,
    cpuPercent: 10,
    memoryUsedGb: 5,
    memoryTotalGb: 10,
    diskPercent: 20,
    cpuCount: 2,
    diskTotalGb: 100,
    diskFreeGb: 80,
    disks: [{ mount: "/", totalGb: 100, freeGb: 80, percent: 20 }],
    containers: null,
    startedAt: null,
    rebootPending: false,
    ...overrides,
  });
}

function state(overrides: Partial<PultStateResponse> = {}): PultStateResponse {
  return {
    resources: [],
    projects: [],
    measurements: [],
    checks: [],
    modelLimits: [],
    incidents: [],
    payments: [],
    paymentLog: [],
    settings: settingsSchema.parse({}),
    now: NOW,
    ...overrides,
  };
}

function history(
  range: LoadRange,
  servers: Record<string, LoadHistory["servers"][string]> = {},
  forecast: LoadHistory["forecast"] = {},
): LoadHistory {
  return loadHistorySchema.parse({ range, servers, forecast });
}

function jsonResponse(status: number, body: unknown): Response {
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

function makeController(data: PultStateResponse): PultStateController {
  const controller = new PultStateController({
    fetchImpl: async (input: string) =>
      input === "/api/state" ? jsonResponse(200, data) : jsonResponse(404, { error: "not_found" }),
    document: null,
    now: () => Date.parse(data.now),
  });
  controller.replaceState(data);
  return controller;
}

function contextValue(
  data: PultStateResponse,
  controller: PultStateController,
  phone = false,
): PultContextValue {
  return {
    state: data,
    controller,
    phone,
    motion: true,
    setMotion: () => {},
    openPanel: () => {},
    closePanel: () => {},
  };
}

function renderLoad(
  data: PultStateResponse,
  loadFetch: (input: string, init?: RequestInit) => Promise<Response>,
  options: { phone?: boolean; compact?: boolean; load?: LoadController } = {},
) {
  const controller = makeController(data);
  const load = options.load ?? new LoadController({ fetchImpl: loadFetch });
  const phone = options.phone ?? false;
  const compact = options.compact ?? false;
  const utils = render(
    <PanelProvider phone={phone}>
      <PultContext.Provider value={contextValue(data, controller, phone)}>
        <LoadProvider controller={load}>
          <div data-board className={`board ${phone ? "phone" : "desktop"}`}>
            <div className="host">
              <div className={`scroll main load ${compact ? "compact" : ""}`}>
                <LoadView
                  state={data}
                  phone={phone}
                  compact={compact}
                  openPanel={() => {}}
                />
              </div>
            </div>
          </div>
        </LoadProvider>
      </PultContext.Provider>
    </PanelProvider>,
  );
  return { ...utils, controller, load };
}

beforeEach(() => {
  localStorage.clear();
  window.history.replaceState(null, "", "/");
  window.matchMedia = ((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => true,
  })) as unknown as typeof window.matchMedia;
  vi.stubGlobal("requestAnimationFrame", () => 1);
  vi.stubGlobal("cancelAnimationFrame", () => {});
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(() => null);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  window.history.replaceState(null, "", "/");
});

describe("вид «Нагрузка»: модель", () => {
  it("тест порядка строк: сервера с диском 91 %, памятью 95 % и спокойный", () => {
    const diskFull = server("disk-91");
    const memoryFull = server("memory-95");
    const calm = server("calm");
    const data = state({
      resources: [calm, memoryFull, diskFull],
      measurements: [
        measurement("disk-91", {
          diskPercent: 91,
          diskFreeGb: 9,
          disks: [{ mount: "/", totalGb: 100, freeGb: 9, percent: 91 }],
          memoryUsedGb: 3,
        }),
        measurement("memory-95", {
          diskPercent: 20,
          diskFreeGb: 80,
          disks: [{ mount: "/", totalGb: 100, freeGb: 80, percent: 20 }],
          memoryUsedGb: 9.5,
        }),
        measurement("calm"),
      ],
    });
    const rows = buildLoadRows(data, history("day"));
    expect(rows.map((row) => row.id)).toEqual(["memory-95", "disk-91", "calm"]);
    expect(rows[0]!.reason).toContain("память 95");
    expect(rows[1]!.reason).toContain("занято 91");

    const { container } = renderLoad(data, async () => jsonResponse(200, history("day")));
    const names = [...container.querySelectorAll(".next .lr .nm")].map((node) => node.textContent);
    expect(names.at(-1)).toBe("calm");
    const firstTwo = [...container.querySelectorAll(".next .lr")]
      .slice(0, 2)
      .map((row) => row.textContent?.replace(/\u00a0/g, " ") ?? "");
    expect(firstTwo.some((text) => text.includes("занято 91 %"))).toBe(true);
    expect(firstTwo.some((text) => text.includes("память 95 %"))).toBe(true);
  });

  it("тест переключения сутки → неделя при медленном ответе на сутки", async () => {
    const srv = server("slow");
    const data = state({
      resources: [srv],
      measurements: [measurement("slow", { diskPercent: 40, diskFreeGb: 60 })],
    });
    const dayHistory = history(
      "day",
      { slow: [{ at: "2026-11-18T06:50:00.000Z", cpuAvg: 10, cpuMax: 12, memoryPercent: 50, disks: [{ mount: "/", percent: 40 }] }] },
      { slow: [{ mount: "/", days: 30 }] },
    );
    const weekHistory = history(
      "week",
      { slow: [{ at: "2026-11-18T06:00:00.000Z", cpuAvg: 20, cpuMax: 25, memoryPercent: 50, disks: [{ mount: "/", percent: 40 }] }] },
      { slow: [{ mount: "/", days: 7 }] },
    );
    const dayResponse = deferred<Response>();
    const calls: string[] = [];
    const fetchImpl = vi.fn((input: string) => {
      calls.push(input);
      if (input === "/api/load?range=day") return dayResponse.promise;
      if (input === "/api/load?range=week") return Promise.resolve(jsonResponse(200, weekHistory));
      return Promise.resolve(jsonResponse(404, { error: "not_found" }));
    });
    renderLoad(data, fetchImpl);
    await waitFor(() => expect(calls).toContain("/api/load?range=day"));

    fireEvent.click(screen.getByRole("button", { name: "Неделя" }));
    await waitFor(() => expect(calls).toContain("/api/load?range=week"));
    expect(await screen.findByText(/на 7\s*дней/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Неделя" }).getAttribute("aria-pressed")).toBe("true");

    // Поздний ответ за сутки пришёл после недели — он не перебивает её.
    dayResponse.resolve(jsonResponse(200, dayHistory));
    await Promise.resolve();
    await waitFor(() => expect(screen.getByText(/на 7\s*дней/)).toBeTruthy());
    expect(screen.queryByText(/на 30\s*дней/)).toBeNull();
    expect(screen.getByRole("button", { name: "Неделя" }).getAttribute("aria-pressed")).toBe("true");
  });

  it("замер старше 5 минут: показывает время последнего замера и приглушает цифры", async () => {
    const data = state({
      resources: [server("old")],
      measurements: [measurement("old", { measuredAt: OLD, cpuPercent: 12 })],
    });
    const { container } = renderLoad(data, async () => jsonResponse(200, history("day")));
    const row = container.querySelector(".next .lr.stale");
    expect(row).toBeTruthy();
    const text = (row?.textContent ?? "").replace(/\u00a0/g, " ");
    expect(text).toContain("последний замер в 09:40");
    expect(row?.querySelector(".nums")).toBeTruthy();
  });

  it("нет замеров: «сборщик не подключён» и кнопка подключения", async () => {
    const data = state({ resources: [server("new-server")] });
    const { container } = renderLoad(data, async () => jsonResponse(200, history("day")));
    const off = container.querySelector(".lr.off");
    expect(off?.textContent).toContain("сборщик не подключён");
    expect(screen.getByRole("button", { name: "Подключить" })).toBeTruthy();
  });
});

describe("вид «Нагрузка»: диски и панель", () => {
  it("несколько дисков: в строке самый заполненный, остальные в панели сервера", async () => {
    const data = state({
      resources: [server("two-disks")],
      measurements: [
        measurement("two-disks", {
          diskPercent: 60,
          diskFreeGb: 40,
          disks: [
            { mount: "/", totalGb: 100, freeGb: 40, percent: 60 },
            { mount: "/mnt/backup", totalGb: 1000, freeGb: 90, percent: 91 },
          ],
        }),
      ],
    });
    const day = history(
      "day",
      {
        "two-disks": [
          {
            at: "2026-11-18T06:50:00.000Z",
            cpuAvg: 10,
            cpuMax: 12,
            memoryPercent: 50,
            disks: [
              { mount: "/", percent: 60 },
              { mount: "/mnt/backup", percent: 91 },
            ],
          },
        ],
      },
      { "two-disks": [{ mount: "/", days: 40 }, { mount: "/mnt/backup", days: 10 }] },
    );
    const { container, load } = renderLoad(data, async () => jsonResponse(200, day));
    await waitFor(() => expect(load.getSnapshot().data).not.toBeNull());
    await waitFor(() =>
      expect(
        (container.querySelector(".next .lr")?.textContent ?? "").replace(/\u00a0/g, " "),
      ).toContain("на 10 дней"),
    );
    const rowText = (container.querySelector(".next .lr")?.textContent ?? "").replace(/\u00a0/g, " ");
    expect(rowText).toContain("/mnt/backup");
    expect(rowText).toContain("на 10 дней");
    expect(rowText).not.toContain("занято 91");
    expect(rowText).not.toContain("на 40 дней");

    const controller = makeController(data);
    const panelLoad = new LoadController({ fetchImpl: async () => jsonResponse(200, day) });
    const panel = render(
      <PanelProvider phone={false}>
        <PultContext.Provider value={contextValue(data, controller)}>
          <LoadProvider controller={panelLoad}>
            <div data-board className="board desktop">
              <div className="host">
                <ResourcePanelContent
                  resourceId="two-disks"
                  controller={controller}
                  phone={false}
                  openPanel={() => {}}
                  closePanel={() => {}}
                  initialState={data}
                />
              </div>
            </div>
          </LoadProvider>
        </PultContext.Provider>
      </PanelProvider>,
    );
    await waitFor(() => expect(panel.container.querySelector(".lsec")).toBeTruthy());
    const panelText = (panel.container.textContent ?? "").replace(/\u00a0/g, " ");
    expect(panelText).toContain("/mnt/backup");
    expect(panelText).toContain("91 %");
    expect(panelText).toContain("на 10 дней");
  });

  it("ошибка смены периода в панели: текст, «Повторить», прежние точки не рисуются", async () => {
    const srv = server("srv");
    const data = state({
      resources: [srv],
      measurements: [measurement("srv", { diskPercent: 40, diskFreeGb: 60 })],
    });
    const day = history(
      "day",
      {
        srv: [
          {
            at: "2026-11-18T06:50:00.000Z",
            cpuAvg: 10,
            cpuMax: 12,
            memoryPercent: 50,
            disks: [{ mount: "/", percent: 40 }],
          },
        ],
      },
      { srv: [{ mount: "/", days: 12 }] },
    );
    const fetchImpl = vi.fn((input: string) => {
      if (input === "/api/load?range=day") return Promise.resolve(jsonResponse(200, day));
      return Promise.resolve(jsonResponse(500, { error: "boom" }));
    });
    const controller = makeController(data);
    const load = new LoadController({ fetchImpl });
    const panel = render(
      <PanelProvider phone={false}>
        <PultContext.Provider value={contextValue(data, controller)}>
          <LoadProvider controller={load}>
            <ResourcePanelContent
              resourceId="srv"
              controller={controller}
              phone={false}
              openPanel={() => {}}
              closePanel={() => {}}
              initialState={data}
            />
          </LoadProvider>
        </PultContext.Provider>
      </PanelProvider>,
    );
    await waitFor(() => expect(panel.container.querySelector(".lsec .lc .ct")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "Неделя" }));
    await waitFor(() =>
      expect(panel.container.querySelector('[role="alert"]')?.textContent).toContain(
        "Сервер ответил 500",
      ),
    );
    expect(screen.getByRole("button", { name: "Повторить" })).toBeTruthy();
    expect(panel.container.querySelector(".lsec .lc .ct")).toBeNull();
  });

  it("ошибка обновления того же периода в панели: текст и «Повторить» при прежних точках", async () => {
    const srv = server("srv");
    const data = state({
      resources: [srv],
      measurements: [measurement("srv", { diskPercent: 40, diskFreeGb: 60 })],
    });
    const day = history(
      "day",
      {
        srv: [
          {
            at: "2026-11-18T06:50:00.000Z",
            cpuAvg: 10,
            cpuMax: 12,
            memoryPercent: 50,
            disks: [{ mount: "/", percent: 40 }],
          },
        ],
      },
      { srv: [{ mount: "/", days: 12 }] },
    );
    let calls = 0;
    const fetchImpl = vi.fn((input: string) => {
      if (input !== "/api/load?range=day") {
        return Promise.resolve(jsonResponse(404, { error: "not_found" }));
      }
      calls += 1;
      return calls === 1
        ? Promise.resolve(jsonResponse(200, day))
        : Promise.resolve(jsonResponse(500, { error: "boom" }));
    });
    const controller = makeController(data);
    const load = new LoadController({ fetchImpl });
    const panel = render(
      <PanelProvider phone={false}>
        <PultContext.Provider value={contextValue(data, controller)}>
          <LoadProvider controller={load}>
            <ResourcePanelContent
              resourceId="srv"
              controller={controller}
              phone={false}
              openPanel={() => {}}
              closePanel={() => {}}
              initialState={data}
            />
          </LoadProvider>
        </PultContext.Provider>
      </PanelProvider>,
    );
    await waitFor(() => expect(panel.container.querySelector(".lsec .lc .ct")).toBeTruthy());
    await act(async () => {
      await load.refresh();
    });
    await waitFor(() =>
      expect(panel.container.querySelector('[role="alert"]')?.textContent).toContain(
        "Сервер ответил 500",
      ),
    );
    expect(screen.getByRole("button", { name: "Повторить" })).toBeTruthy();
    expect(panel.container.querySelector(".lsec .lc .ct")).toBeTruthy();
  });

  it("прогноз null — строки прогноза нет", async () => {
    const data = state({
      resources: [server("no-forecast")],
      measurements: [measurement("no-forecast", { diskPercent: 30, diskFreeGb: 70 })],
    });
    const day = history(
      "day",
      { "no-forecast": [] },
      { "no-forecast": [{ mount: "/", days: null }] },
    );
    const { container, load } = renderLoad(data, async () => jsonResponse(200, day));
    await waitFor(() => expect(load.getSnapshot().data).not.toBeNull());
    const text = (container.textContent ?? "").replace(/\u00a0/g, " ");
    expect(text).not.toContain("хватит");
  });
});

describe("вид «Нагрузка»: загрузка, обновление и смена периода", () => {
  it("вид различает загрузку истории и убирает пометку после ответа", async () => {
    const data = state({
      resources: [server("srv")],
      measurements: [measurement("srv")],
    });
    const pending = deferred<Response>();
    renderLoad(data, () => pending.promise);
    expect(screen.getByRole("status").textContent).toContain("Загружаем историю нагрузки");
    pending.resolve(jsonResponse(200, history("day")));
    await waitFor(() => expect(screen.queryByRole("status")).toBeNull());
  });

  it("история перечитывается раз в 5 минут, новые точки показаны; после закрытия вида запросов нет", async () => {
    vi.useFakeTimers();
    const data = state({
      resources: [server("srv")],
      measurements: [measurement("srv")],
    });
    const mk = (at: string, cpu: number) =>
      history(
        "day",
        {
          srv: [
            {
              at,
              cpuAvg: cpu,
              cpuMax: cpu,
              memoryPercent: 50,
              disks: [{ mount: "/", percent: 20 }],
            },
          ],
        },
      );
    let calls = 0;
    const fetchImpl = vi.fn(async (input: string) => {
      if (input !== "/api/load?range=day") return jsonResponse(404, { error: "not_found" });
      calls += 1;
      return jsonResponse(
        200,
        calls === 1 ? mk("2026-11-18T06:50:00.000Z", 10) : mk("2026-11-18T06:55:00.000Z", 90),
      );
    });
    const { container, unmount } = renderLoad(data, fetchImpl);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(calls).toBe(1);
    const before = container.querySelector('[data-chart="srv"] .ln')?.getAttribute("d") ?? "";
    expect(before).not.toBe("");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(LOAD_REFRESH_MS);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(calls).toBe(2);
    const after = container.querySelector('[data-chart="srv"] .ln')?.getAttribute("d") ?? "";
    expect(after).not.toBe(before);
    unmount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(LOAD_REFRESH_MS * 2);
    });
    expect(calls).toBe(2);
  });

  it("при возвращении на вкладку история перечитывается", async () => {
    const data = state({
      resources: [server("srv")],
      measurements: [measurement("srv")],
    });
    let calls = 0;
    const fetchImpl = vi.fn(async (input: string) => {
      if (input !== "/api/load?range=day") return jsonResponse(404, { error: "not_found" });
      calls += 1;
      return jsonResponse(200, history("day"));
    });
    const descriptor = Object.getOwnPropertyDescriptor(document, "visibilityState");
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => "visible",
    });
    try {
      renderLoad(data, fetchImpl);
      await waitFor(() => expect(calls).toBe(1));
      await act(async () => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
      await waitFor(() => expect(calls).toBe(2));
    } finally {
      if (descriptor) Object.defineProperty(document, "visibilityState", descriptor);
    }
  });

  it("открытая панель сервера перечитывает историю раз в 5 минут, после закрытия — нет", async () => {
    vi.useFakeTimers();
    const data = state({
      resources: [server("srv")],
      measurements: [measurement("srv")],
    });
    let calls = 0;
    const fetchImpl = vi.fn(async (input: string) => {
      if (input !== "/api/load?range=day") return jsonResponse(404, { error: "not_found" });
      calls += 1;
      return jsonResponse(200, history("day", {}, { srv: [{ mount: "/", days: calls }] }));
    });
    const controller = makeController(data);
    const load = new LoadController({ fetchImpl });
    const panel = render(
      <PanelProvider phone={false}>
        <PultContext.Provider value={contextValue(data, controller)}>
          <LoadProvider controller={load}>
            <ResourcePanelContent
              resourceId="srv"
              controller={controller}
              phone={false}
              openPanel={() => {}}
              closePanel={() => {}}
              initialState={data}
            />
          </LoadProvider>
        </PultContext.Provider>
      </PanelProvider>,
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(calls).toBe(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(LOAD_REFRESH_MS);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(calls).toBe(2);
    panel.unmount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(LOAD_REFRESH_MS * 2);
    });
    expect(calls).toBe(2);
  });

  it("открытие вида через час сразу перечитывает историю и держит старые точки до ответа", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
    const data = state({
      resources: [server("srv")],
      measurements: [measurement("srv")],
    });
    const mk = (at: string, cpu: number) =>
      history("day", {
        srv: [
          {
            at,
            cpuAvg: cpu,
            cpuMax: cpu,
            memoryPercent: 50,
            disks: [{ mount: "/", percent: 20 }],
          },
        ],
      });
    let calls = 0;
    let second: ReturnType<typeof deferred<Response>> | null = null;
    const fetchImpl = vi.fn((input: string) => {
      if (input !== "/api/load?range=day") {
        return Promise.resolve(jsonResponse(404, { error: "not_found" }));
      }
      calls += 1;
      if (calls === 1) {
        return Promise.resolve(jsonResponse(200, mk("2026-11-18T06:50:00.000Z", 10)));
      }
      second = deferred<Response>();
      return second.promise;
    });
    const load = new LoadController({ fetchImpl });
    const first = renderLoad(data, fetchImpl, { load });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(calls).toBe(1);
    const oldPath =
      first.container.querySelector('[data-chart="srv"] .ln')?.getAttribute("d") ?? "";
    expect(oldPath).not.toBe("");
    first.unmount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
    });
    const reopened = renderLoad(data, fetchImpl, { load });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(calls).toBe(2);
    expect(
      reopened.container.querySelector('[data-chart="srv"] .ln')?.getAttribute("d"),
    ).toBe(oldPath);
    second!.resolve(jsonResponse(200, mk("2026-11-18T06:55:00.000Z", 90)));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    const newPath =
      reopened.container.querySelector('[data-chart="srv"] .ln')?.getAttribute("d") ?? "";
    expect(newPath).not.toBe(oldPath);
  });

  it("открытие панели сервера через час сразу перечитывает историю и держит старые точки до ответа", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
    const data = state({
      resources: [server("srv")],
      measurements: [measurement("srv")],
    });
    const mk = (at: string, cpu: number) =>
      history("day", {
        srv: [
          {
            at,
            cpuAvg: cpu,
            cpuMax: cpu,
            memoryPercent: 50,
            disks: [{ mount: "/", percent: 20 }],
          },
        ],
      });
    let calls = 0;
    let second: ReturnType<typeof deferred<Response>> | null = null;
    const fetchImpl = vi.fn((input: string) => {
      if (input !== "/api/load?range=day") {
        return Promise.resolve(jsonResponse(404, { error: "not_found" }));
      }
      calls += 1;
      if (calls === 1) {
        return Promise.resolve(jsonResponse(200, mk("2026-11-18T06:50:00.000Z", 10)));
      }
      second = deferred<Response>();
      return second.promise;
    });
    const controller = makeController(data);
    const load = new LoadController({ fetchImpl });
    const renderPanel = () =>
      render(
        <PanelProvider phone={false}>
          <PultContext.Provider value={contextValue(data, controller)}>
            <LoadProvider controller={load}>
              <ResourcePanelContent
                resourceId="srv"
                controller={controller}
                phone={false}
                openPanel={() => {}}
                closePanel={() => {}}
                initialState={data}
              />
            </LoadProvider>
          </PultContext.Provider>
        </PanelProvider>,
      );
    const first = renderPanel();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(calls).toBe(1);
    const oldPath =
      first.container.querySelector(".lsec .ct .ln")?.getAttribute("d") ?? "";
    expect(oldPath).not.toBe("");
    first.unmount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
    });
    const reopened = renderPanel();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(calls).toBe(2);
    expect(reopened.container.querySelector(".lsec .ct .ln")?.getAttribute("d")).toBe(
      oldPath,
    );
    second!.resolve(jsonResponse(200, mk("2026-11-18T06:55:00.000Z", 90)));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    const newPath =
      reopened.container.querySelector(".lsec .ct .ln")?.getAttribute("d") ?? "";
    expect(newPath).not.toBe(oldPath);
  });

  it("при смене периода на время загрузки недели прогноз и порядок строк не меняются", async () => {
    const hot = server("hot");
    const calm = server("calm");
    const data = state({
      resources: [calm, hot],
      measurements: [
        measurement("hot", { diskPercent: 20, diskFreeGb: 80 }),
        measurement("calm"),
      ],
    });
    const day = history(
      "day",
      {},
      { hot: [{ mount: "/", days: 12 }], calm: [] },
    );
    const week = deferred<Response>();
    const fetchImpl = vi.fn((input: string) => {
      if (input === "/api/load?range=day") return Promise.resolve(jsonResponse(200, day));
      if (input === "/api/load?range=week") return week.promise;
      return Promise.resolve(jsonResponse(404, { error: "not_found" }));
    });
    const { container, load } = renderLoad(data, fetchImpl);
    await waitFor(() => expect(load.getSnapshot().data).not.toBeNull());
    await waitFor(() => expect(container.textContent).toContain("на 12"));
    const orderBefore = [...container.querySelectorAll(".next .lr .nm")].map(
      (node) => node.textContent,
    );
    fireEvent.click(screen.getByRole("button", { name: "Неделя" }));
    expect(load.getSnapshot().loading).toBe(true);
    const orderDuring = [...container.querySelectorAll(".next .lr .nm")].map(
      (node) => node.textContent,
    );
    expect(orderDuring).toEqual(orderBefore);
    expect(screen.getByText(/на 12\s*дней/)).toBeTruthy();
    week.resolve(jsonResponse(200, history("week", {}, { hot: [{ mount: "/", days: 7 }] })));
    await waitFor(() => expect(load.getSnapshot().loading).toBe(false));
  });
});

describe("вид «Нагрузка»: шкала времени, причина и проценты", () => {
  it("недельные тики берут день недели по Москве: 2026-11-18T22:00:00Z → последняя «чт»", () => {
    const ticks = loadTicks("week", Date.parse("2026-11-18T22:00:00.000Z"));
    expect(ticks).toHaveLength(7);
    expect(ticks.at(-1)?.label).toBe("чт");
    expect(ticks[0]!.fraction).toBeCloseTo(23 / 168, 5);
    expect(ticks.at(-1)!.fraction).toBeCloseTo(167 / 168, 5);
  });

  it("тики суток стоят на ровных 0:00, 6:00, 12:00, 18:00 по Москве", () => {
    const ticks = loadTicks("day", Date.parse(NOW));
    expect(ticks.map((tick) => tick.label)).toEqual(["12:00", "18:00", "0:00", "6:00"]);
    expect(ticks.map((tick) => tick.fraction)).toEqual([
      2 / 24,
      8 / 24,
      14 / 24,
      20 / 24,
    ]);
  });

  it("тики месяца стоят на начале московских суток", () => {
    const ticks = loadTicks("month", Date.parse(NOW));
    expect(ticks.map((tick) => tick.label)).toEqual([
      "21 октября",
      "28 октября",
      "4 ноября",
      "11 ноября",
    ]);
    expect(ticks.map((tick) => tick.fraction)).toEqual([
      38 / 720,
      206 / 720,
      374 / 720,
      542 / 720,
    ]);
  });

  it("в строке одна причина по приоритету: прогноз → память → занято", () => {
    const srv = server("srv");
    const data = state({
      resources: [srv],
      measurements: [
        measurement("srv", {
          disks: [{ mount: "/", totalGb: 100, freeGb: 9, percent: 91 }],
          memoryUsedGb: 9.5,
          memoryTotalGb: 10,
        }),
      ],
    });
    const withForecast = buildLoadRows(
      data,
      history("day", {}, { srv: [{ mount: "/", days: 12 }] }),
      new Date(NOW),
    );
    expect(withForecast[0]!.reason).toBe("хватит на 12\u00a0дней");
    expect(withForecast[0]!.reason).not.toContain(",");
    const noForecast = buildLoadRows(data, history("day"), new Date(NOW));
    expect(noForecast[0]!.reason).toBe("память 95\u00a0%");
    const diskOnly = state({
      resources: [srv],
      measurements: [
        measurement("srv", {
          disks: [{ mount: "/", totalGb: 100, freeGb: 9, percent: 91 }],
          memoryUsedGb: 3,
          memoryTotalGb: 10,
        }),
      ],
    });
    expect(buildLoadRows(diskOnly, history("day"), new Date(NOW))[0]!.reason).toBe(
      "занято 91\u00a0%",
    );
  });

  it("проценты в строках целые: 12,4 % → 12 %", async () => {
    const srv = server("srv");
    const data = state({
      resources: [srv],
      measurements: [
        measurement("srv", {
          memoryUsedGb: 1.24,
          memoryTotalGb: 10,
          cpuPercent: 12.4,
          disks: [{ mount: "/", totalGb: 100, freeGb: 87.6, percent: 12.4 }],
        }),
      ],
    });
    const warnData = state({
      resources: [srv],
      measurements: [measurement("srv", { memoryUsedGb: 9.24, memoryTotalGb: 10 })],
    });
    expect(buildLoadRows(warnData, history("day"), new Date(NOW))[0]!.reason).toBe(
      "память 92\u00a0%",
    );
    const { container } = renderLoad(data, async () => jsonResponse(200, history("day")));
    const text = (container.querySelector(".next .lr")?.textContent ?? "").replace(/\u00a0/g, " ");
    expect(text).toContain("12 %");
    expect(text).not.toContain("12,4");
  });

  it("гигабайт нет, а процент известен — показываем свободный процент, иначе «нет данных»", async () => {
    const percentOnly = measurement("srv", { diskPercent: 86 });
    delete percentOnly.diskTotalGb;
    delete percentOnly.diskFreeGb;
    delete percentOnly.disks;
    const data = state({
      resources: [server("srv")],
      measurements: [percentOnly],
    });
    const row = buildLoadRows(data, history("day"), new Date(NOW))[0]!;
    expect(row.freeGb).toBeNull();
    expect(row.leftPercent).toBe(14);

    const desktop = renderLoad(data, async () => jsonResponse(200, history("day")));
    await waitFor(() =>
      expect(desktop.container.querySelector(".next .lr .fr")?.textContent).toBe(
        "14\u00a0%",
      ),
    );
    cleanup();

    const phone = renderLoad(data, async () => jsonResponse(200, history("day")), {
      phone: true,
    });
    fireEvent.click(screen.getByRole("button", { name: "Место" }));
    expect(phone.container.querySelector(".phs .ph .fr")?.textContent).toBe("14\u00a0%");
    cleanup();

    const unknown = state({
      resources: [server("srv")],
      measurements: [measurement("srv", { disks: null })],
    });
    const unknownView = renderLoad(unknown, async () => jsonResponse(200, history("day")));
    await waitFor(() =>
      expect(unknownView.container.querySelector(".next .lr .fr")?.textContent).toBe(
        "нет данных",
      ),
    );
  });

  it("данные макета «Нагрузки» приходят с настоящими diskTotalGb, diskFreeGb и disks", () => {
    const state = mockState("day");
    const first = state.measurements.find((item) => item.resourceId === "firstvds-main")!;
    expect(first.diskTotalGb).toBe(120);
    expect(first.diskFreeGb).toBeCloseTo(16.8, 5);
    expect(first.disks).toEqual([{ mount: "/", totalGb: 120, freeGb: 16.8, percent: 86 }]);
  });

  it("CSS: на 1280/1366 колонки «Нагрузки» не шире 360, зазор до панели 16, текст с многоточием", () => {
    const css = readFileSync(resolve(process.cwd(), "src/web/style.css"), "utf8").replace(
      /\/\*[\s\S]*?\*\//g,
      "",
    );
    expect(css).toMatch(
      /\.load\.compact\s+\.axis\{[^}]*grid-template-columns\s*:\s*min\(360px,42vw\)\s+0\s+minmax\(0,1fr\)[^}]*padding-right\s*:\s*476px/,
    );
    expect(css).toMatch(
      /\.load:not\(\.compact\)\s+\.axis\{[^}]*grid-template-columns\s*:\s*min\(360px,42vw\)\s+0\s+minmax\(0,1fr\)/,
    );
    expect(css).toMatch(/\.desktop\s+\.hit>\.nm\{[^}]*display\s*:\s*block/);
    expect(css).toMatch(/\.load:not\(\.compact\)\s+\.ldh\s+\.seg\s+button\{[^}]*padding\s*:\s*0\s+8px/);
  });
});

describe("вид «Нагрузка»: телефон, панель, чужие и CSS", () => {
  it("телефон: ряда периода нет, подпись называет действующий период", async () => {
    const data = state({
      resources: [server("srv")],
      measurements: [measurement("srv")],
    });
    const { container, load } = renderLoad(
      data,
      async (input: string) => {
        const range: LoadRange = input.includes("range=week") ? "week" : "day";
        return jsonResponse(200, history(range, {}, { srv: [{ mount: "/", days: 12 }] }));
      },
      { phone: true },
    );
    await waitFor(() => expect(load.getSnapshot().data).not.toBeNull());
    expect(screen.queryByRole("group", { name: "Период" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Память" }));
    expect((container.querySelector(".pcap")?.textContent ?? "").replace(/\u00a0/g, " ")).toContain(
      "за сутки",
    );
    await act(async () => {
      await load.setRange("week");
    });
    expect((container.querySelector(".pcap")?.textContent ?? "").replace(/\u00a0/g, " ")).toContain(
      "за неделю",
    );
  });

  it("при открытой панели (compact) переключатель периода в виде скрыт", async () => {
    const data = state({
      resources: [server("srv")],
      measurements: [measurement("srv")],
    });
    const { container } = renderLoad(data, async () => jsonResponse(200, history("day")), {
      compact: true,
    });
    await waitFor(() => expect(container.querySelector(".axis")).toBeTruthy());
    expect(screen.queryByRole("group", { name: "Период" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Неделя" })).toBeNull();
  });

  it("панель, открытая из «Нагрузки», начинается с блока «Нагрузка»", async () => {
    const srv = server("srv");
    const data = state({
      resources: [srv],
      measurements: [measurement("srv", { diskPercent: 40, diskFreeGb: 60 })],
    });
    const day = history("day", {}, { srv: [{ mount: "/", days: 12 }] });
    const controller = makeController(data);
    const panelLoad = new LoadController({ fetchImpl: async () => jsonResponse(200, day) });
    function Harness() {
      const panels = usePanels();
      return (
        <PultContext.Provider
          value={{
            ...contextValue(data, controller),
            openPanel: panels.openPanel,
            closePanel: panels.closePanel,
          }}
        >
          <LoadProvider controller={panelLoad}>
            <div data-board className="board desktop">
              <div className="host">
                <div className="scroll main load">
                  <LoadView
                    state={data}
                    phone={false}
                    compact={false}
                    openPanel={panels.openPanel}
                  />
                </div>
              </div>
            </div>
            <PanelHost />
          </LoadProvider>
        </PultContext.Provider>
      );
    }
    const panel = render(
      <PanelProvider phone={false}>
        <Harness />
      </PanelProvider>,
    );
    const row = panel.container.querySelector<HTMLButtonElement>('[data-load-row="srv"]');
    expect(row).toBeTruthy();
    fireEvent.click(row!);
    await waitFor(() => expect(panel.container.querySelector(".panel .lsec")).toBeTruthy());
    const first = panel.container.querySelector(".panel .sbody section");
    expect(first?.querySelector("h3")?.textContent).toContain("Нагрузка");

    // Из остальных видов порядок прежний: срок и оплата остаются выше нагрузки.
    panel.unmount();
    const controller2 = makeController(data);
    const plain = render(
      <PanelProvider phone={false}>
        <PultContext.Provider value={contextValue(data, controller2)}>
          <LoadProvider controller={new LoadController({ fetchImpl: async () => jsonResponse(200, day) })}>
            <ResourcePanelContent
              resourceId="srv"
              controller={controller2}
              phone={false}
              openPanel={() => {}}
              closePanel={() => {}}
              initialState={data}
            />
          </LoadProvider>
        </PultContext.Provider>
      </PanelProvider>,
    );
    await waitFor(() => expect(plain.container.querySelector(".lsec")).toBeTruthy());
    const plainFirst = plain.container.querySelector("section");
    expect(plainFirst?.querySelector("h3")?.textContent ?? "").not.toContain("Нагрузка");
  });

  it("полоса чужого сервера светлее: --tone var(--soft)", () => {
    const data = state({
      resources: [server("alien", { ownership: "other" })],
      measurements: [measurement("alien")],
    });
    const { container } = renderLoad(data, async () => jsonResponse(200, history("day")));
    const row = container.querySelector<HTMLElement>(".next .lr.alien");
    expect(row?.style.getPropertyValue("--tone")).toBe("var(--soft)");
  });

  it("CSS: метки времени по центру, крайние правила сдвига убраны", () => {
    const css = readFileSync(resolve(process.cwd(), "src/web/style.css"), "utf8").replace(
      /\/\*[\s\S]*?\*\//g,
      "",
    );
    expect(css).toMatch(/\.tk span\{[^}]*transform\s*:\s*translateX\(-50%\)/);
    expect(css).not.toMatch(/\.tk\s+span:(first|last)-child/);
  });

  it("метка у края шкалы, которая не помещается, не показывается", () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
      width: 504,
      height: 20,
      top: 0,
      left: 0,
      right: 504,
      bottom: 20,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    } as DOMRect);
    const { container } = render(
      <LoadTicks range="week" nowMs={Date.parse("2026-11-18T22:00:00.000Z")} />,
    );
    const labels = [...container.querySelectorAll(".tk span")].map(
      (node) => node.textContent,
    );
    expect(labels).toContain("пт");
    expect(labels).not.toContain("чт");
  });

  it("CSS: на телефоне полоса места чужого сервера --strip2, не --soft", () => {
    const css = readFileSync(resolve(process.cwd(), "src/web/style.css"), "utf8").replace(
      /\/\*[\s\S]*?\*\//g,
      "",
    );
    expect(css).toMatch(/\.mb2 i\{[^}]*background:var\(--strip2\)/);
    expect(css).not.toMatch(/\.ph\.alien[^{]*\.mb2 i\{[^}]*background:var\(--soft\)/);
  });

  it("CSS: подпись места стоит за концом полосы", () => {
    const css = readFileSync(resolve(process.cwd(), "src/web/style.css"), "utf8").replace(
      /\/\*[\s\S]*?\*\//g,
      "",
    );
    const inLabel = /\.load\s+\.lr\.in\s+\.nm\s*\{([^}]*)\}/.exec(css);
    expect(inLabel?.[1]).toMatch(/width\s*:\s*calc\(var\(--w\)\s*-\s*16px\)/);
    expect(inLabel?.[1]).not.toMatch(/width\s*:\s*auto/);
  });

  it("CSS: .off не задевает имя в .ph.off на телефоне", () => {
    const css = readFileSync(resolve(process.cwd(), "src/web/style.css"), "utf8").replace(
      /\/\*[\s\S]*?\*\//g,
      "",
    );
    expect(css).not.toMatch(/(^|[},])\s*\.off\s+\.nm\s*\{/);
    expect(css).toMatch(/\.lr\.off\s+\.nm\s*\{/);
  });
});

describe("вид «Нагрузка»: указатель на графике", () => {
  function renderPointer() {
    const data = state({ resources: [server("srv")], measurements: [measurement("srv")] });
    const point = (at: string, cpu: number) => ({
      at,
      cpuAvg: cpu,
      cpuMax: cpu,
      memoryPercent: 50,
      disks: [{ mount: "/", percent: 20 }],
    });
    // Замеры начались в 22:00 МСК, с 02:00 до 08:00 перерыв.
    const day = history("day", {
      srv: [
        point("2026-11-17T19:00:00.000Z", 40),
        point("2026-11-17T23:00:00.000Z", 40),
        point("2026-11-18T05:00:00.000Z", 40),
      ],
    });
    return renderLoad(data, async () => jsonResponse(200, day));
  }

  async function pointAt(fraction: number) {
    const view = renderPointer();
    await waitFor(() => expect(view.container.querySelector(".lch .ln, .lch .pt")).not.toBeNull());
    const chart = view.container.querySelector<HTMLElement>(".lch")!;
    chart.getBoundingClientRect = () => ({ left: 0, width: 1000 }) as DOMRect;
    fireEvent(
      view.container.querySelector(".past")!,
      new MouseEvent("pointermove", { bubbles: true, clientX: fraction * 1000 }),
    );
    return {
      value: view.container.querySelector<HTMLElement>(".lch .gv"),
      time: view.container.querySelector<HTMLElement>(".lch .tm"),
    };
  }

  it("значение и время стоят под курсором", async () => {
    const { value, time } = await pointAt(0.5);
    expect(value?.style.left).toBe("50%");
    expect(value?.textContent).toBe("40\u00a0%");
    expect(time?.style.left).toBe("50%");
    expect(time?.textContent).toBe("22:00");
  });

  it("до первого замера надписи нет, время остаётся", async () => {
    const { value, time } = await pointAt(0.2);
    expect(value).toBeNull();
    expect(time?.textContent).toBeTruthy();
  });

  it("внутри перерыва — «нет замеров» у курсора", async () => {
    const { value } = await pointAt(0.8);
    expect(value?.textContent).toBe("нет замеров");
    expect(value?.style.left).toBe("80%");
  });

  it("у края шкалы время не уходит за экран", async () => {
    expect((await pointAt(0.02)).time?.className).toContain("tm l");
    cleanup();
    expect((await pointAt(0.98)).time?.className).toContain("tm r");
  });
});

describe("LoadController: предел ожидания", () => {
  it("зависший /api/load обрывается через 12 секунд и показывает потерю связи", async () => {
    vi.useFakeTimers();
    try {
      let aborted = false;
      const controller = new LoadController({
        fetchImpl: (_input, init) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              aborted = true;
              reject(new Error("aborted"));
            });
          }),
      });
      const pending = controller.refresh();
      await vi.advanceTimersByTimeAsync(12_000);
      expect(aborted).toBe(true);
      expect(controller.getSnapshot().loading).toBe(false);
      expect(controller.getSnapshot().error).toContain("Нет связи");
      await pending;
    } finally {
      vi.useRealTimers();
    }
  });

  it("зависшее чтение тела /api/load тоже обрывается через 12 секунд", async () => {
    vi.useFakeTimers();
    try {
      const controller = new LoadController({
        fetchImpl: async () =>
          ({
            status: 200,
            ok: true,
            json: () => new Promise(() => {}),
          }) as unknown as Response,
      });
      const pending = controller.refresh();
      await vi.advanceTimersByTimeAsync(12_000);
      expect(controller.getSnapshot().loading).toBe(false);
      expect(controller.getSnapshot().error).toContain("Нет связи");
      await pending;
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("вид «Нагрузка»: подпись последнего замера", () => {
  const normalize = (value: string) => value.replace(/\u00a0/g, " ");

  it("английский: дата без at, только время — с at", () => {
    const oldData = state({
      resources: [server("old")],
      measurements: [measurement("old", { measuredAt: "2026-11-11T07:00:00.000Z" })],
    });
    const oldRow = buildLoadRows(oldData, null, new Date(NOW), "en")[0]!;
    expect(normalize(oldRow.reason)).toBe("last reading November 11, 10:00");

    const todayData = state({
      resources: [server("old")],
      measurements: [measurement("old", { measuredAt: OLD })],
    });
    const todayRow = buildLoadRows(todayData, null, new Date(NOW), "en")[0]!;
    expect(normalize(todayRow.reason)).toBe("last reading at 09:40");
  });

  it("русский: полная дата по-прежнему с «в»", () => {
    const oldData = state({
      resources: [server("old")],
      measurements: [measurement("old", { measuredAt: "2026-11-11T07:00:00.000Z" })],
    });
    const oldRow = buildLoadRows(oldData, null, new Date(NOW), "ru")[0]!;
    expect(normalize(oldRow.reason)).toBe("последний замер в 11 ноября, 10:00");
  });

  it("CSS: подпись последнего замера не сжимается до многоточия", () => {
    const css = readFileSync(resolve(process.cwd(), "src/web/style.css"), "utf8").replace(
      /\/\*[\s\S]*?\*\//g,
      "",
    );
    expect(css).toMatch(
      /\.load\s+\.lr\s+\.hit>\.when2\.sy\{[^}]*flex\s*:\s*0\s+0\s+auto/,
    );
  });
});
