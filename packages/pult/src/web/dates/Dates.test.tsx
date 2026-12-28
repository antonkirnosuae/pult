// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useMemo } from "react";
import {
  balanceDueDate,
  checkSchema,
  measurementSchema,
  resourceSchema,
  rows as buildRows,
  settingsSchema,
} from "../../contract/index";
import { DatesView } from "./Dates";
import { App } from "../App";
import { Header } from "../Header";
import { PultContext } from "../pultContext";
import { PultStateController } from "../state";
import {
  activeServerIncident,
  describeBadRow,
  formatElapsed,
  formatMoney,
  payVerb,
  pluralServers,
  rowCaption,
  rowKindIcon,
  rowLeadingIcon,
  splitBreaks,
  todayLabel,
} from "./format";
import { mockState } from "./mockData";
import type { PultStateResponse } from "../state";
import type { PanelSpec } from "../panels";

function renderDates(
  state: PultStateResponse,
  options: {
    phone?: boolean;
    compact?: boolean;
    openPanel?: ReturnType<typeof vi.fn<(spec: PanelSpec) => void>>;
    onRefresh?: () => void;
  } = {},
) {
  const openPanel = options.openPanel ?? vi.fn<(spec: PanelSpec) => void>();
  const phone = options.phone ?? false;
  function Harness() {
    const controller = useMemo(() => {
      const ctrl = new PultStateController({ document: null });
      ctrl.replaceState(state);
      return ctrl;
    }, [state]);
    return (
      <PultContext.Provider
        value={{
          state,
          controller,
          phone,
          motion: true,
          setMotion: () => {},
          openPanel,
          closePanel: () => {},
        }}
      >
        <DatesView
          state={state}
          phone={phone}
          compact={options.compact ?? false}
          openPanel={openPanel}
          {...(options.onRefresh ? { onRefresh: options.onRefresh } : {})}
        />
      </PultContext.Provider>
    );
  }
  const result = render(<Harness />);
  return { ...result, openPanel };
}

/** Первый вход: с макета «Пока пусто» нажимаем «Добавить самому» и попадаем в старую форму. */
function renderManualAdd(
  state: PultStateResponse,
  options: Parameters<typeof renderDates>[1] = {},
) {
  const result = renderDates(state, options);
  const add = screen.queryByRole("button", { name: "Добавить самому" });
  if (add) fireEvent.click(add);
  return result;
}

function jsonResponse(status: number, body: unknown): Response {
  return {
    status,
    ok: status >= 200 && status < 300,
    json: async () => body,
  } as unknown as Response;
}

beforeEach(() => {
  vi.stubGlobal("requestAnimationFrame", () => 1);
  vi.stubGlobal("cancelAnimationFrame", () => {});
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(() => null);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("вид «Сроки»: данные из rows(...)", () => {
  it("обычный день: разделы, крупная оплата под порогом и кнопка в кабинет", () => {
    const state = mockState("day");
    const { container } = renderDates(state);
    const headings = [...container.querySelectorAll(".axis h2")].map((h) => h.textContent);
    expect(headings).toEqual(["Разобраться 4", "Оплатить 12"]);

    const big = container.querySelector(".row.pay.big");
    expect(big?.textContent).toContain("firstvds-main");
    expect(big?.textContent).toContain("2\u00a0989\u00a0₽");
    expect(big?.querySelector(".act")?.textContent).toContain("Оплатить");

    const rowsNow = buildRows(state, state.settings, new Date(state.now));
    const payStatuses = rowsNow
      .filter((row) => row.section === "pay")
      .map((row) => row.status);
    const viewPayStatuses = [...container.querySelectorAll(".next .row.pay:not(.week)")].map(
      (row) => row.getAttribute("data-t"),
    );
    expect(viewPayStatuses).toEqual(payStatuses);

    const alive = container.querySelector(".alive")?.textContent;
    expect(alive).toBe("8 серверов отвечают без данных 1");
  });

  it("сервер без замеров с датой оплаты, просроченный молчащий и живой: отвечает только живой", () => {
    const base = mockState("day");
    const nowIso = "2026-11-18T07:00:00.000Z";
    const common = {
      kind: "server" as const,
      price: null,
      currency: null,
      period: "month" as const,
      payment: "manual" as const,
      ownership: "own" as const,
      projectIds: [],
    };
    const measurement = (id: string, resourceId: string, measuredAt: string) =>
      measurementSchema.parse({
        id,
        resourceId,
        measuredAt,
        cpuPercent: 1,
        memoryUsedGb: 1,
        memoryTotalGb: 2,
        diskPercent: 10,
        disks: [{ mount: "/", totalGb: 100, freeGb: 90, percent: 10 }],
        containers: null,
        startedAt: null,
        rebootPending: false,
      });
    const state: PultStateResponse = {
      ...base,
      resources: [
        resourceSchema.parse({ ...common, id: "live", name: "live", paidUntil: "2026-12-10" }),
        resourceSchema.parse({ ...common, id: "nodata", name: "nodata", paidUntil: "2026-12-08" }),
        resourceSchema.parse({ ...common, id: "silent", name: "silent", paidUntil: "2026-11-10" }),
      ],
      measurements: [
        measurement("m-live", "live", "2026-11-18T06:59:00.000Z"),
        measurement("m-silent", "silent", "2026-11-17T07:00:00.000Z"),
      ],
      checks: [],
      incidents: [],
      modelLimits: [],
      now: nowIso,
    };
    const { container } = renderDates(state);
    const alive = container.querySelector(".alive")?.textContent ?? "";
    expect(alive).toContain("1 сервер отвечает");
    expect(alive).toContain("без данных 1");
    expect(alive).not.toContain("3 сервера");
    expect(container.querySelector(".row.bad")?.textContent).toContain("silent");
  });

  it("порог доменов 60 и срок через 45 дней: строка в «Оплатить», жёлтых в шапке столько же", () => {
    const before = window.innerWidth;
    Object.defineProperty(window, "innerWidth", { value: 1440, configurable: true });
    try {
      const base = mockState("day");
      const domain = resourceSchema.parse({
        id: "far-domain",
        kind: "domain",
        name: "far-domain",
        price: 1200,
        currency: "RUB",
        period: "year",
        paidUntil: "2027-01-02",
        payment: "manual",
        ownership: "own",
        projectIds: [],
      });
      const state: PultStateResponse = {
        ...base,
        resources: [domain],
        measurements: [],
        checks: [],
        incidents: [],
        modelLimits: [],
        settings: settingsSchema.parse({
          ...base.settings,
          thresholds: { serverDays: 7, domainDays: 60, otherDays: 3 },
        }),
      };
      const now = new Date(state.now);
      expect(
        buildRows(state, state.settings, now).find((row) => row.id === "resource:far-domain")
          ?.section,
      ).toBe("pay");
      const controller = new PultStateController({ document: null });
      controller.replaceState(state);
      const { container } = render(
        <PultContext.Provider
          value={{
            state,
            controller,
            phone: false,
            motion: true,
            setMotion: () => {},
            openPanel: vi.fn(),
            closePanel: () => {},
          }}
        >
          <Header
            state={state}
            view="time"
            phone={false}
            offlineSince={null}
            onView={() => {}}
            onResources={() => {}}
            onSettings={() => {}}
          />
          <DatesView state={state} phone={false} compact={false} openPanel={vi.fn()} />
        </PultContext.Provider>,
      );
      const payRow = [...container.querySelectorAll<HTMLElement>(".next .row.pay")].find(
        (row) => row.textContent?.includes("far-domain"),
      );
      expect(payRow).toBeTruthy();
      expect(payRow!.getAttribute("data-t")).toBe("yellow");
      expect(
        container.querySelectorAll('.next .row.pay[data-t="yellow"], .row.bad[data-t="yellow"]')
          .length,
      ).toBe(1);
      expect(screen.getByRole("img", { name: "Красных 0, жёлтых 1" })).toBeTruthy();
      // Полоса упирается в правый край шкалы (30 дней * 19 px на 1440) и не вылезает.
      expect(Number.parseFloat(payRow!.style.getPropertyValue("--w"))).toBe(30 * 19);
    } finally {
      Object.defineProperty(window, "innerWidth", { value: before, configurable: true });
    }
  });

  it("порог из rows(...) меняет крупную строку, своего правила в виде нет", () => {
    const state = mockState("day");
    const narrow = {
      ...state,
      settings: settingsSchema.parse({
        ...state.settings,
        thresholds: { serverDays: 1, domainDays: 30, otherDays: 3 },
      }),
    };
    const { container, rerender } = renderDates(state);
    expect(container.querySelector(".row.pay.big")).not.toBeNull();

    rerender(
      <PultContext.Provider
        value={{
          state: narrow,
          controller: (() => {
            const ctrl = new PultStateController({ document: null });
            ctrl.replaceState(narrow);
            return ctrl;
          })(),
          phone: false,
          motion: true,
          setMotion: () => {},
          openPanel: vi.fn(),
          closePanel: () => {},
        }}
      >
        <DatesView state={narrow} phone={false} compact={false} openPanel={vi.fn()} />
      </PultContext.Provider>,
    );
    expect(container.querySelector(".row.pay.big")).toBeNull();
    expect(container.querySelector(".next .row.pay")?.getAttribute("data-t")).toBe("green");
  });

  it("тихий день: «Всё работает» и все серверы отвечают", () => {
    const state = mockState("quiet");
    const { container } = renderDates(state);
    expect(container.querySelector(".calm h2")?.textContent).toContain("Всё работает");
    expect(container.querySelector(".row.bad")).toBeNull();
    expect(container.querySelector(".alive")?.textContent).toBe(
      "8 серверов отвечают без данных 1",
    );
    expect([...container.querySelectorAll(".next h2")].map((h) => h.textContent)).toEqual([
      "Оплатить 11",
    ]);
  });

  it("плохой день: лежащий сервер крупнее, под ним список того, что встало, и срок просрочки", () => {
    const state = mockState("bad");
    const { container } = renderDates(state);
    const down = container.querySelector(".row.bad.big.down");
    expect(down?.textContent).toContain("firstvds-main");
    expect(down?.textContent).toContain("не отвечает 1\u00a0ч\u00a032\u00a0мин");
    const fell = [...container.querySelectorAll(".fell li")].map((item) => item.textContent);
    expect(fell).toEqual(["Ансамблист", "Управление Proxyness", "smurov.com", "Tacet"]);

    const overdue = container.querySelector(".row.bad.haspay");
    expect(overdue?.textContent).toContain("proxyness-ee");
    expect(overdue?.textContent).toContain("просрочено 4\u00a0дня");
    expect(overdue?.querySelector(".act")?.textContent).toContain("Оплатить");

    expect(container.querySelector(".alive")?.textContent).toBe(
      "7 серверов отвечают без данных 1",
    );
    expect([...container.querySelectorAll(".next h2")].map((h) => h.textContent)).toEqual([
      "Оплатить 11",
    ]);
    expect(container.querySelector(".next .row.pay")?.textContent).toContain("firstvds-main");
    expect(container.querySelector(".next .row.pay")?.getAttribute("data-t")).toBe("red");
    expect(container.querySelector(".row.bad .row, .row.bad")).not.toBeNull();
  });

  it("много ресурсов: дальние оплаты собраны по неделям и раскрываются", () => {
    const state = mockState("many");
    const { container } = renderDates(state);
    expect([...container.querySelectorAll(".next h2")].map((h) => h.textContent)).toEqual([
      "Оплатить 20",
    ]);
    const weeks = [...container.querySelectorAll(".row.pay.week")];
    expect(weeks.map((w) => w.querySelector(".nm")?.textContent)).toEqual([
      "через 8–14\u00a0дней",
      "через 15–21\u00a0день",
      "через 22–30\u00a0дней",
    ]);
    const before = container.querySelectorAll(".next .row.pay:not(.week)").length;
    const firstWeek = weeks[0]!.querySelector<HTMLButtonElement>(".hit")!;
    expect(firstWeek.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(firstWeek);
    expect(firstWeek.getAttribute("aria-expanded")).toBe("true");
    expect(container.querySelectorAll(".next .row.pay:not(.week)").length).toBe(before + 6);
    fireEvent.click(firstWeek);
    expect(container.querySelectorAll(".next .row.pay:not(.week)").length).toBe(before);
  });

  it("срок и дата лежат в одной ячейке .wh — дата видна при наведении и с клавиатуры", () => {
    const { container } = renderDates(mockState("day"));
    const row = [...container.querySelectorAll(".row.pay")].find((item) =>
      item.textContent?.includes("firstvds-main"),
    );
    const spans = [...(row?.querySelectorAll(".when2 .wh > span") ?? [])].map(
      (span) => span.textContent,
    );
    expect(spans).toEqual(["через 3\u00a0дня", "21\u00a0ноября, суббота"]);
    expect(row?.querySelector(".hit")?.tagName).toBe("BUTTON");
  });

  it("нет ресурсов: кадр первого запуска, команда с сервера и переключение вида", async () => {
    const installCommand =
      "curl -fsSL https://pult.example/probe/pult-probe.sh | sh -s -- https://pult.example tok";
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/resources" && init?.method === "POST") {
        return jsonResponse(201, { id: "server-1", kind: "server", name: "Сервер" });
      }
      if (url === "/api/resources/server-1/builder-key" && init?.method === "POST") {
        return jsonResponse(201, { installCommand });
      }
      return jsonResponse(404, { error: "not_found" });
    });
    vi.stubGlobal("fetch", fetchMock);
    const { container } = renderDates(mockState("empty"));
    expect(screen.getByRole("heading", { name: "Пока пусто" })).toBeTruthy();
    expect(screen.getByText("ИИ сам найдёт ваши проекты и серверы и заведёт их здесь")).toBeTruthy();
    // Автоматически сервер не создаётся — только по явному действию.
    expect(fetchMock).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Добавить самому" }));
    expect(container.querySelector("h2.huge")?.textContent).toBe("Добавить");
    fireEvent.click(screen.getByRole("button", { name: /Получить команду/ }));
    expect(await screen.findByText(installCommand)).toBeTruthy();
    expect(container.querySelector(".cmd code")?.textContent).toBe(installCommand);
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/resources",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ kind: "server", name: "Сервер" }),
      }),
    );
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/resources/server-1/builder-key",
      expect.objectContaining({ method: "POST" }),
    );
    const kinds = [...container.querySelectorAll(".kinds button")].map((b) => b.textContent);
    expect(kinds).toEqual(["Сервер", "Домен", "Подписка", "Баланс"]);

    fireEvent.click(screen.getByRole("button", { name: /Домен/ }));
    expect(container.querySelector(".next h2")?.textContent).toBe("Домен");
    expect(container.querySelector<HTMLInputElement>(".next input")?.placeholder).toBe(
      "taskless.ru",
    );
    fireEvent.click(screen.getByRole("button", { name: /Баланс/ }));
    expect(container.querySelector(".next h2")?.textContent).toBe("Баланс");
    expect(container.textContent).toContain("Хватит до");
  });

  it("первый запуск: перезагрузка с сервером-заглушкой не отзывает выданную команду, новая только по нажатию", async () => {
    const installCommand = "curl -fsSL https://pult.example/probe.sh | sh";
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url === "/api/resources/server-1/builder-key") {
        return jsonResponse(201, { installCommand });
      }
      if (url === "/api/resources") return jsonResponse(500, { error: "unexpected" });
      return jsonResponse(404, { error: "not_found" });
    });
    vi.stubGlobal("fetch", fetchMock);
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    const base = mockState("empty");
    const placeholder = resourceSchema.parse({
      id: "server-1",
      kind: "server",
      name: "Сервер",
      price: null,
      currency: null,
      period: null,
      paidUntil: null,
      payment: "manual",
      ownership: "own",
      projectIds: [],
    });
    const { container } = renderManualAdd({ ...base, resources: [placeholder] });
    expect(container.querySelector("h2.huge")?.textContent).toBe("Добавить");
    // Выпуск ключа отзывает прежний, поэтому сам по себе он не происходит.
    expect(fetchMock).not.toHaveBeenCalled();
    expect(container.textContent).toContain("новая отключит прежнюю");
    fireEvent.click(screen.getByRole("button", { name: /Получить новую команду/ }));
    expect(await screen.findByText(installCommand)).toBeTruthy();
    expect(fetchMock).not.toHaveBeenCalledWith("/api/resources", expect.anything());
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/resources/server-1/builder-key",
      expect.objectContaining({ method: "POST" }),
    );
  });

  it("неподключённый сервер рядом с другими ресурсами: команду можно получить из его карточки", async () => {
    const installCommand = "curl -fsSL https://pult.example/probe.sh | sh";
    const fetchMock = vi.fn(async (input: string | URL | Request) =>
      String(input) === "/api/resources/server-1/builder-key"
        ? jsonResponse(201, { installCommand })
        : jsonResponse(404, { error: "not_found" }),
    );
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(window, "confirm").mockReturnValue(true);
    const common = {
      price: null,
      currency: null,
      period: null,
      paidUntil: null,
      payment: "manual",
      ownership: "own",
      projectIds: [],
    };
    const { container, openPanel } = renderDates({
      ...mockState("empty"),
      resources: [
        resourceSchema.parse({ ...common, id: "server-1", kind: "server", name: "Сервер" }),
        resourceSchema.parse({ ...common, id: "domain-1", kind: "domain", name: "taskless.ru" }),
      ],
    });
    expect(container.querySelector("h2.huge")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Сервер/ }));
    render(<>{openPanel.mock.calls[0]![0].content}</>);
    expect(fetchMock).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: /Получить новую команду/ }));
    expect(await screen.findByText(installCommand)).toBeTruthy();
  });

  it("первый запуск: переключение вида не теряет выданную команду", async () => {
    const installCommand = "curl -fsSL https://pult.example/probe.sh | sh";
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) =>
        String(input) === "/api/resources"
          ? jsonResponse(201, { id: "server-1" })
          : jsonResponse(201, { installCommand }),
      ),
    );
    renderManualAdd(mockState("empty"));
    fireEvent.click(screen.getByRole("button", { name: /Получить команду/ }));
    expect(await screen.findByText(installCommand)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Домен/ }));
    fireEvent.click(screen.getByRole("button", { name: "Сервер" }));
    expect(screen.getByText(installCommand)).toBeTruthy();
  });

  it("первый запуск: повтор после ошибки builder-key переиспользует созданный ресурс", async () => {
    const installCommand = "curl -fsSL https://pult.example/probe.sh | sh";
    let keyCalls = 0;
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/resources" && init?.method === "POST") {
        return jsonResponse(201, { id: "server-1", kind: "server", name: "Сервер" });
      }
      if (url === "/api/resources/server-1/builder-key" && init?.method === "POST") {
        keyCalls += 1;
        if (keyCalls === 1) return jsonResponse(500, { error: "boom" });
        return jsonResponse(201, { installCommand });
      }
      return jsonResponse(404, { error: "not_found" });
    });
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(window, "confirm").mockReturnValue(true);
    renderManualAdd(mockState("empty"));
    fireEvent.click(screen.getByRole("button", { name: /Получить команду/ }));
    expect((await screen.findByRole("alert")).textContent).toContain(
      "Не удалось получить команду подключения",
    );
    fireEvent.click(screen.getByRole("button", { name: /Повторить/ }));
    expect(await screen.findByText(installCommand)).toBeTruthy();
    const resourceCalls = fetchMock.mock.calls.filter(
      ([url]) => String(url) === "/api/resources",
    );
    expect(resourceCalls).toHaveLength(1);
    expect(keyCalls).toBe(2);
  });

  it("первый запуск: потерянный ответ на создание сервера не заводит дубль при повторе", async () => {
    const installCommand = "curl -fsSL https://pult.example/probe.sh | sh";
    const empty = mockState("empty");
    let current = empty;
    let resourcePosts = 0;
    let stateGets = 0;
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/state") {
        stateGets += 1;
        return jsonResponse(200, current);
      }
      if (url === "/api/resources" && init?.method === "POST") {
        resourcePosts += 1;
        current = {
          ...current,
          resources: [
            resourceSchema.parse({
              id: "server-1",
              kind: "server",
              name: "Сервер",
              price: null,
              currency: null,
              period: null,
              paidUntil: null,
              payment: "manual",
              ownership: "own",
              projectIds: [],
            }),
          ],
        };
        throw new TypeError("Failed to fetch");
      }
      if (url === "/api/resources/server-1/builder-key" && init?.method === "POST") {
        return jsonResponse(201, { installCommand });
      }
      return jsonResponse(404, { error: "not_found" });
    });
    vi.stubGlobal("fetch", fetchMock);
    const onRefresh = vi.fn();
    renderManualAdd(empty, { onRefresh });
    fireEvent.click(screen.getByRole("button", { name: /Получить команду/ }));
    expect((await screen.findByRole("alert")).textContent).toContain(
      "Не удалось получить команду подключения",
    );
    expect(resourcePosts).toBe(1);

    fireEvent.click(screen.getByRole("button", { name: /Повторить/ }));
    expect(await screen.findByText(installCommand)).toBeTruthy();
    await waitFor(() => expect(stateGets).toBe(1));
    expect(resourcePosts).toBe(1);
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/resources/server-1/builder-key",
      expect.objectContaining({ method: "POST" }),
    );
  });

  it("первый запуск: 504 после создания сервера не заводит дубль при повторе", async () => {
    const installCommand = "curl -fsSL https://pult.example/probe.sh | sh";
    const empty = mockState("empty");
    let current = empty;
    let resourcePosts = 0;
    let stateGets = 0;
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/state") {
        stateGets += 1;
        return jsonResponse(200, current);
      }
      if (url === "/api/resources" && init?.method === "POST") {
        resourcePosts += 1;
        current = {
          ...current,
          resources: [
            resourceSchema.parse({
              id: "server-1",
              kind: "server",
              name: "Сервер",
              price: null,
              currency: null,
              period: null,
              paidUntil: null,
              payment: "manual",
              ownership: "own",
              projectIds: [],
            }),
          ],
        };
        return jsonResponse(504, { error: "bad_gateway" });
      }
      if (url === "/api/resources/server-1/builder-key" && init?.method === "POST") {
        return jsonResponse(201, { installCommand });
      }
      return jsonResponse(404, { error: "not_found" });
    });
    vi.stubGlobal("fetch", fetchMock);
    const onRefresh = vi.fn();
    renderManualAdd(empty, { onRefresh });
    fireEvent.click(screen.getByRole("button", { name: /Получить команду/ }));
    expect((await screen.findByRole("alert")).textContent).toContain(
      "Не удалось получить команду подключения",
    );
    expect(resourcePosts).toBe(1);

    fireEvent.click(screen.getByRole("button", { name: /Повторить/ }));
    expect(await screen.findByText(installCommand)).toBeTruthy();
    await waitFor(() => expect(stateGets).toBe(1));
    expect(resourcePosts).toBe(1);
  });

  it("первый запуск: «Добавить» отправляет POST /api/resources с полями формы", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/resources" && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as { kind?: string; name?: string };
        if (body.kind === "server") return jsonResponse(201, { id: "server-1" });
        return jsonResponse(201, { id: "taskless-ru", ...body });
      }
      if (url === "/api/resources/server-1/builder-key") {
        return jsonResponse(201, { installCommand: "curl -fsSL https://pult.example/probe.sh | sh" });
      }
      return jsonResponse(404, { error: "not_found" });
    });
    vi.stubGlobal("fetch", fetchMock);
    const onRefresh = vi.fn();
    const { container } = renderManualAdd(mockState("empty"), { onRefresh });

    fireEvent.click(screen.getByRole("button", { name: /Домен/ }));
    expect(fetchMock).not.toHaveBeenCalled();
    const inputs = [...container.querySelectorAll<HTMLInputElement>(".next input")];
    fireEvent.change(inputs[0]!, { target: { value: "taskless.ru" } });
    fireEvent.change(inputs[1]!, { target: { value: "2026-11-21" } });
    fireEvent.change(inputs[2]!, { target: { value: "2 989 ₽" } });
    fireEvent.click(screen.getByRole("button", { name: "Добавить" }));

    await waitFor(() => expect(onRefresh).toHaveBeenCalledTimes(1));
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/resources",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          kind: "domain",
          name: "taskless.ru",
          period: "year",
          paidUntil: "2026-11-21",
          price: 2989,
          currency: "RUB",
        }),
      }),
    );
  });

  it("первый запуск: потерянный ответ на создание не заводит дубль при повторе", async () => {
    const empty = mockState("empty");
    let current = empty;
    const posts: Array<Record<string, unknown>> = [];
    let stateGets = 0;
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/state") {
        stateGets += 1;
        return jsonResponse(200, current);
      }
      if (url === "/api/resources" && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        posts.push(body);
        current = {
          ...current,
          resources: [
            resourceSchema.parse({
              id: "taskless-ru",
              kind: body.kind,
              name: body.name,
              period: body.period ?? null,
              paidUntil: body.paidUntil ?? null,
              price: body.price ?? null,
              currency: body.currency ?? null,
              payment: "manual",
              ownership: "own",
              projectIds: [],
            }),
          ],
        };
        throw new TypeError("Failed to fetch");
      }
      return jsonResponse(404, { error: "not_found" });
    });
    vi.stubGlobal("fetch", fetchMock);
    const onRefresh = vi.fn();
    const { container } = renderManualAdd(empty, { onRefresh });
    fireEvent.click(screen.getByRole("button", { name: /Домен/ }));
    const inputs = [...container.querySelectorAll<HTMLInputElement>(".next input")];
    fireEvent.change(inputs[0]!, { target: { value: "taskless.ru" } });
    fireEvent.click(screen.getByRole("button", { name: "Добавить" }));
    expect((await screen.findByRole("alert")).textContent).toContain(
      "Не знаем, добавился ли ресурс. Нажмите ещё раз, мы проверим.",
    );
    expect(posts).toHaveLength(1);

    fireEvent.click(screen.getByRole("button", { name: "Добавить" }));
    await waitFor(() => expect(stateGets).toBe(1));
    await waitFor(() =>
      expect((container.querySelector(".next input") as HTMLInputElement).value).toBe(""),
    );
    expect(posts).toHaveLength(1);
  });

  it("первый запуск: 504 после создания ресурса не заводит дубль при повторе", async () => {
    const empty = mockState("empty");
    let current = empty;
    const posts: Array<Record<string, unknown>> = [];
    let stateGets = 0;
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/state") {
        stateGets += 1;
        return jsonResponse(200, current);
      }
      if (url === "/api/resources" && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        posts.push(body);
        current = {
          ...current,
          resources: [
            resourceSchema.parse({
              id: "taskless-ru",
              kind: body.kind,
              name: body.name,
              period: body.period ?? null,
              paidUntil: body.paidUntil ?? null,
              price: body.price ?? null,
              currency: body.currency ?? null,
              payment: "manual",
              ownership: "own",
              projectIds: [],
            }),
          ],
        };
        return jsonResponse(504, { error: "bad_gateway" });
      }
      return jsonResponse(404, { error: "not_found" });
    });
    vi.stubGlobal("fetch", fetchMock);
    const onRefresh = vi.fn();
    const { container } = renderManualAdd(empty, { onRefresh });
    fireEvent.click(screen.getByRole("button", { name: /Домен/ }));
    const inputs = [...container.querySelectorAll<HTMLInputElement>(".next input")];
    fireEvent.change(inputs[0]!, { target: { value: "taskless.ru" } });
    fireEvent.click(screen.getByRole("button", { name: "Добавить" }));
    expect((await screen.findByRole("alert")).textContent).toContain(
      "Не знаем, добавился ли ресурс. Нажмите ещё раз, мы проверим.",
    );
    expect(posts).toHaveLength(1);

    fireEvent.click(screen.getByRole("button", { name: "Добавить" }));
    await waitFor(() => expect(stateGets).toBe(1));
    await waitFor(() =>
      expect((container.querySelector(".next input") as HTMLInputElement).value).toBe(""),
    );
    expect(posts).toHaveLength(1);
  });

  it("первый запуск: зависший POST обрывается через 12 секунд, форма снова доступна", async () => {
    vi.useFakeTimers();
    try {
      let aborted = false;
      const fetchMock = vi.fn((input: string | URL | Request, init?: RequestInit) => {
        if (String(input) === "/api/resources" && init?.method === "POST") {
          return new Promise<Response>((_resolve, reject) => {
            init.signal?.addEventListener("abort", () => {
              aborted = true;
              reject(new Error("aborted"));
            });
          });
        }
        return Promise.resolve(jsonResponse(404, { error: "not_found" }));
      });
      vi.stubGlobal("fetch", fetchMock);
      const { container } = renderManualAdd(mockState("empty"));
      fireEvent.click(screen.getByRole("button", { name: /Домен/ }));
      const inputs = [...container.querySelectorAll<HTMLInputElement>(".next input")];
      fireEvent.change(inputs[0]!, { target: { value: "taskless.ru" } });
      fireEvent.click(screen.getByRole("button", { name: "Добавить" }));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(screen.getByRole("button", { name: "Добавляем…" })).toHaveProperty("disabled", true);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(12_000);
      });
      expect(aborted).toBe(true);
      expect(screen.getByRole("alert").textContent).toContain(
        "Не знаем, добавился ли ресурс. Нажмите ещё раз, мы проверим.",
      );
      expect(screen.getByRole("button", { name: "Добавить" })).toHaveProperty("disabled", false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("первый запуск: остаток баланса уходит остатком, а не ценой, и срок совпадает с введённым", async () => {
    const fetchMock = vi.fn(async (_input: string | URL | Request, _init?: RequestInit) =>
      jsonResponse(201, { id: "deepgram" }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const onRefresh = vi.fn();
    const state = mockState("empty");
    const { container } = renderManualAdd(state, { onRefresh });
    fireEvent.click(screen.getByRole("button", { name: /Баланс/ }));
    const inputs = [...container.querySelectorAll<HTMLInputElement>(".next input")];
    fireEvent.change(inputs[0]!, { target: { value: "Deepgram" } });
    fireEvent.change(inputs[2]!, { target: { value: "5 000 ₽" } });

    fireEvent.change(inputs[1]!, { target: { value: state.now.slice(0, 10) } });
    fireEvent.click(screen.getByRole("button", { name: "Добавить" }));
    expect(screen.getByRole("alert").textContent).toContain("позже сегодняшней");
    expect(fetchMock).not.toHaveBeenCalled();

    fireEvent.change(inputs[1]!, { target: { value: "2026-12-25" } });
    fireEvent.click(screen.getByRole("button", { name: "Добавить" }));
    await waitFor(() => expect(onRefresh).toHaveBeenCalledTimes(1));
    const body = JSON.parse(String(fetchMock.mock.calls[0]![1]!.body));
    expect(body).not.toHaveProperty("price");
    expect(body.balance).toMatchObject({
      amount: 5000,
      recordedAt: state.now,
      source: "manual",
    });
    expect(balanceDueDate(body.balance)).toBe("2026-12-25");
  });

  it("первый запуск: пустое название и отказ сервера видны человеку", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/resources" && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as { kind?: string };
        if (body.kind === "server") return jsonResponse(201, { id: "server-1" });
        return jsonResponse(400, { error: "validation" });
      }
      if (url === "/api/resources/server-1/builder-key") {
        return jsonResponse(201, { installCommand: "curl -fsSL https://pult.example/probe.sh | sh" });
      }
      return jsonResponse(404, { error: "not_found" });
    });
    vi.stubGlobal("fetch", fetchMock);
    renderManualAdd(mockState("empty"));

    fireEvent.click(screen.getByRole("button", { name: /Домен/ }));
    fireEvent.click(screen.getByRole("button", { name: "Добавить" }));
    expect((await screen.findByRole("alert")).textContent).toContain("Укажите название");

    const nameInput = screen.getByPlaceholderText("taskless.ru");
    fireEvent.change(nameInput, { target: { value: "taskless.ru" } });
    fireEvent.click(screen.getByRole("button", { name: "Добавить" }));
    expect((await screen.findByRole("alert")).textContent).toContain("Проверьте поля формы");
  });

  it("первый запуск: отказ буфера показывает сообщение, а не глотается", async () => {
    const installCommand = "curl -fsSL https://pult.example/probe.sh | sh";
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        const url = String(input);
        if (url === "/api/resources") return jsonResponse(201, { id: "server-1" });
        return jsonResponse(201, { installCommand });
      }),
    );
    vi.stubGlobal("navigator", {
      clipboard: { writeText: vi.fn(async () => Promise.reject(new Error("denied"))) },
    });
    renderManualAdd(mockState("empty"));
    fireEvent.click(screen.getByRole("button", { name: /Получить команду/ }));
    await screen.findByText(installCommand);
    fireEvent.click(screen.getByRole("button", { name: /Скопировать/ }));
    expect((await screen.findByRole("alert")).textContent).toContain(
      "Не удалось скопировать — выделите команду вручную.",
    );
  });

  it("есть ресурсы, но все скрыты showForeign: не первый запуск, тихий экран", () => {
    const base = mockState("day");
    const state: PultStateResponse = {
      ...base,
      resources: base.resources.filter((resource) => resource.ownership === "other"),
      checks: [],
      measurements: [],
      incidents: [],
      settings: { ...base.settings, showForeign: false },
    };
    const { container } = renderDates(state);
    expect(container.querySelector("h2.huge")).toBeNull();
    expect(container.querySelector(".calm h2")?.textContent).toContain(
      "Проблем не видно, данных пока нет",
    );
    expect(container.textContent).not.toContain("Всё работает");
    expect(container.querySelector(".alive")?.textContent).toBe("0 серверов отвечают");
  });

  it("телефон: своя раскладка, полоса «сегодня» и шторки-списки", () => {
    const { container, openPanel } = renderDates(mockState("day"), { phone: true });
    expect(container.querySelector(".band")?.textContent).toBe("18\u00a0ноября");
    expect(container.querySelector(".line")).toBeNull();
    const more = [...container.querySelectorAll(".more")].map((b) => b.textContent);
    expect(more).toEqual(["Без срока 4", "Дальше 5"]);
    fireEvent.click(screen.getByRole("button", { name: /Без срока/ }));
    expect(openPanel).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Без срока" }),
      { replace: true },
    );
  });

  it("длинное имя из 40 знаков остаётся целиком в разметке и открывает панель", () => {
    const name = "очень-длинное-имя-ресурса-из-40-знаков";
    const resource = resourceSchema.parse({
      id: name,
      kind: "server",
      name,
      price: 100,
      currency: "RUB",
      period: "month",
      paidUntil: "2026-11-21",
      payment: "manual",
      ownership: "own",
      projectIds: [],
    });
    const state: PultStateResponse = {
      ...mockState("day"),
      resources: [resource],
      measurements: [],
      checks: [],
      incidents: [],
    };
    const { container, openPanel } = renderDates(state, { phone: true });
    const row = container.querySelector(".row.pay");
    expect(row?.querySelector(".nm")?.textContent).toBe(name);
    expect(row?.querySelector(".nm")?.getAttribute("title")).toBe(name);
    fireEvent.click(row!.querySelector(".hit")!);
    expect(openPanel).toHaveBeenCalledWith(
      expect.objectContaining({ title: name }),
      { replace: true },
    );
  });

  it("открытая панель на десктопе сжимает полосы, имена и сроки остаются в разметке", () => {
    const { container } = renderDates(mockState("day"), { compact: true });
    expect(container.querySelector(".row.pay.big .nm")?.textContent).toBe("firstvds-main");
    expect(container.querySelector(".row.pay.big .wh")?.textContent).toContain("через 3\u00a0дня");
    expect(container.querySelector(".row.pay.big .act")).toBeNull();
  });

  it("на 1280 с панелью полоса слева укорачивается под имя, на 1440 остаётся по шкале", () => {
    const before = window.innerWidth;
    const barWidth = (width: number, compact: boolean) => {
      Object.defineProperty(window, "innerWidth", { value: width, configurable: true });
      const { container, unmount } = renderDates(mockState("day"), { compact });
      const row = container.querySelector<HTMLElement>('.row.bad[data-k="Копия Ансамблиста"]')!;
      expect(row.classList.contains("out")).toBe(true);
      const result = Number.parseFloat(row.style.getPropertyValue("--w"));
      unmount();
      return result;
    };
    try {
      // Колонка на 1280 с панелью — 26 % от 804 px, на имя и отступы нужно больше половины.
      const narrow = barWidth(1280, true);
      expect(narrow).toBeGreaterThan(0);
      expect(narrow).toBeLessThan(804 * 0.26 - 26 - 100);
      expect(barWidth(1440, false)).toBe(9 * 19);
    } finally {
      Object.defineProperty(window, "innerWidth", { value: before, configurable: true });
    }
  });

  it("CSS: длинная строка слева занимает пустое поле, имя обрезается только многоточием", () => {
    const css = readFileSync(resolve(process.cwd(), "src/web/style.css"), "utf8").replace(
      /\/\*[\s\S]*?\*\//g,
      "",
    );
    expect(css).toMatch(
      /\.time:not\(\.compact\)\s+\.past\s+\.row\.out:not\(\.haspay\)\s+\.hit\{[^}]*margin-left\s*:\s*-54px/,
    );
    expect(css).toMatch(/\.desktop\s+\.hit>\.nm\{[^}]*display\s*:\s*block/);
  });

  it("оплата без consoleUrl открывает общую панель, с consoleUrl ведёт в кабинет", () => {
    const base = mockState("day");
    const { container, openPanel } = renderDates(base);
    const button = container.querySelector(".row.pay.big .act")!;
    expect(button.tagName).toBe("BUTTON");
    fireEvent.click(button);
    expect(openPanel).toHaveBeenCalledTimes(1);
    const spec = openPanel.mock.calls[0]![0];
    expect(spec.title).toBe("firstvds-main");
    const panel = render(<>{spec.content}</>);
    expect(panel.container.textContent).toContain("Оплачено");
    expect(panel.container.textContent).toContain("Изменить");
    expect(panel.container.textContent).toContain("Ссылка в кабинет не указана");
    expect(within(panel.container).getByRole("note").textContent).toContain(
      "добавьте её в карточке ресурса",
    );
    const pay = within(panel.container).getByRole("button", {
      name: /Оплатить/,
    }) as HTMLButtonElement;
    expect(pay.disabled).toBe(true);
    panel.unmount();

    const withUrl = {
      ...base,
      resources: base.resources.map((resource) =>
        resource.id === "firstvds-main"
          ? { ...resource, consoleUrl: "https://panel.example.com/1" }
          : resource,
      ),
    };
    const linked = renderDates(withUrl);
    const link = linked.container.querySelector(".row.pay.big .act")!;
    expect(link.tagName).toBe("A");
    expect(link.getAttribute("href")).toBe("https://panel.example.com/1");
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toBe("noopener noreferrer");
  });

  it("счётчик отвечающих серверов не считает упавшее соединение и службу", () => {
    const base = mockState("day");
    const state: PultStateResponse = {
      ...base,
      checks: [
        ...base.checks,
        checkSchema.parse({
          id: "connection:ci-runners:probe",
          kind: "connection",
          target: "ci-runners",
          resourceId: "ci-runners",
          lastSuccessAt: "2026-11-18T06:00:00+03:00",
          lastErrorAt: "2026-11-18T09:00:00+03:00",
        }),
        checkSchema.parse({
          id: "unit:proxyness-aeza:probe",
          kind: "unit",
          target: "proxy",
          resourceId: "proxyness-aeza",
          lastSuccessAt: null,
          lastErrorAt: "2026-11-18T09:00:00+03:00",
        }),
      ],
    };
    const rowsNow = buildRows(state, state.settings, new Date(state.now));
    expect(
      rowsNow.find((row) => row.kind === "resource" && row.resourceId === "ci-runners")?.label,
    ).toBe("нет соединения");
    expect(
      rowsNow.find((row) => row.kind === "resource" && row.resourceId === "proxyness-aeza")?.label,
    ).toBe("служба не работает");
    const { container } = renderDates(state);
    expect(container.querySelector(".alive")?.textContent).toBe(
      "6 серверов отвечают без данных 1",
    );
  });

  it("шторка делит breaksWithout по запятой так же, как список «Легли вместе»", () => {
    const resource = resourceSchema.parse({
      id: "r",
      kind: "server",
      name: "r",
      price: null,
      currency: null,
      period: "month",
      paidUntil: "2026-11-21",
      payment: "manual",
      ownership: "own",
      projectIds: [],
      breaksWithout: "Ансамблист, Tacet",
    });
    const state: PultStateResponse = {
      ...mockState("day"),
      resources: [resource],
      measurements: [],
      checks: [],
      incidents: [],
    };
    const { container, openPanel } = renderDates(state);
    fireEvent.click(container.querySelector(".row .hit")!);
    const spec = openPanel.mock.calls[0]![0];
    const panel = render(<>{spec.content}</>);
    const items = [...panel.container.querySelectorAll(".holds li")].map((li) => li.textContent);
    expect(items).toEqual(["Ансамблист", "Tacet"]);
    panel.unmount();
  });
});

describe("подписи вида «Сроки»", () => {
  it("деньги, валюта, чужие, баланс и без цены", () => {
    expect(formatMoney(2989, "RUB")).toBe("2\u00a0989\u00a0₽");
    expect(formatMoney(200, "USD")).toBe("$200");
    expect(formatMoney(5, "EUR")).toBe("5\u00a0€");
    expect(formatMoney(19.99 + 9.99, "USD")).toBe("$29,98");
    expect(formatMoney(5.5, "EUR")).toBe("5,50\u00a0€");
    const base = mockState("day");
    const byName = new Map(base.resources.map((resource) => [resource.name, resource]));
    const rowsNow = buildRows(base, base.settings, new Date(base.now));
    const row = (name: string) => rowsNow.find((item) => item.name === name)!;
    expect(rowCaption(row("Timeweb Cloud"))).toBe("чужой");
    expect(rowCaption(row("Ключ Anthropic"))).toBe("баланс");
    expect(rowCaption(row("proxyness-zrh"))).toBe(`без\u00a0цены`);
    expect(payVerb(row("Ключ Anthropic"))).toBe("Пополнить");
    expect(payVerb(row("ansamblist.ru"))).toBe("Продлить");
    expect(payVerb(row("firstvds-main"))).toBe("Оплатить");
    expect(byName.get("firstvds-main")?.price).toBe(2989);
  });

  it("склонения, дата сегодня, длительность и фолбэки", () => {
    expect(pluralServers(1)).toBe("сервер отвечает");
    expect(pluralServers(2)).toBe("сервера отвечают");
    expect(pluralServers(5)).toBe("серверов отвечают");
    expect(pluralServers(11)).toBe("серверов отвечают");
    expect(pluralServers(21)).toBe("сервер отвечает");
    expect(todayLabel(new Date("2026-11-18T07:00:00.000Z"))).toBe("18\u00a0ноября");
    const now = new Date("2026-11-16T07:00:00.000Z");
    expect(formatElapsed("2026-11-16T08:28:00+03:00", now)).toBe("1\u00a0ч\u00a032\u00a0мин");
    expect(formatElapsed("2026-11-16T09:45:00+03:00", now)).toBe("15\u00a0мин");
    expect(formatElapsed("2026-11-14T10:00:00+03:00", now)).toBe("2\u00a0д");
    expect(formatElapsed("не дата", now)).toBeNull();
  });

  it("в день события копия пишет «сегодня», а не «0 дней назад»", () => {
    const base = mockState("day");
    const now = new Date(base.now);
    const manualState: PultStateResponse = {
      ...base,
      checks: (base.checks ?? []).map((check) =>
        check.id === "copy-ansamblist" ? { ...check, lastSuccessAt: base.now } : check,
      ),
    };
    const manualRow = buildRows(manualState, manualState.settings, now).find(
      (row) => row.id === "backup:copy-ansamblist",
    )!;
    expect(describeBadRow(manualRow, manualState, now).say).toBe("вручную, сегодня");

    const redState: PultStateResponse = {
      ...base,
      checks: (base.checks ?? []).map((check) =>
        check.id === "copy-taskless" ? { ...check, lastSuccessAt: base.now } : check,
      ),
    };
    const redRow = buildRows(redState, redState.settings, now).find(
      (row) => row.id === "backup:copy-taskless",
    )!;
    expect(describeBadRow(redRow, redState, now).say).toBe("не проходит");
  });

  it("describeBadRow: копия без lastSuccessAt и без check не падает, breaks из запятых", () => {
    const base = mockState("day");
    const rowsNow = buildRows(base, base.settings, new Date(base.now));
    const manual = rowsNow.find((row) => row.kind === "backup" && row.status === "yellow")!;
    const now = new Date(base.now);
    const described = describeBadRow(manual, { ...base, checks: [] }, now);
    expect(described.say).toBe("копии нет по расписанию");
    expect(described.days).toBe(0);
    const resource = resourceSchema.parse({
      id: "r",
      kind: "server",
      name: "r",
      price: null,
      currency: null,
      period: null,
      paidUntil: null,
      payment: "manual",
      ownership: "own",
      projectIds: [],
      breaksWithout: "Ансамблист, Tacet",
    });
    expect(splitBreaks(resource, base, { ...rowsNow[0]!, resourceId: "r", projectIds: [] })).toEqual([
      "Ансамблист",
      "Tacet",
    ]);
    const semicolon = resourceSchema.parse({
      ...resource,
      breaksWithout: "Ансамблист; Tacet",
    });
    expect(splitBreaks(semicolon, base, { ...rowsNow[0]!, resourceId: "r", projectIds: [] })).toEqual([
      "Ансамблист",
      "Tacet",
    ]);
    const mixed = resourceSchema.parse({
      ...resource,
      breaksWithout: "A, B\nC",
    });
    expect(splitBreaks(mixed, base, { ...rowsNow[0]!, resourceId: "r", projectIds: [] })).toEqual([
      "A",
      "B",
      "C",
    ]);
    const incident = activeServerIncident(
      "firstvds-main",
      mockState("bad"),
      new Date(mockState("bad").now),
    );
    expect(incident?.id).toBe("inc-firstvds-main");
    expect(activeServerIncident("нет", base, now)).toBeUndefined();
  });
});

describe("строки сверх макета", () => {
  it("домен, сертификат и упавшая служба стоят в списке и получают иконку", () => {
    const base = mockState("day");
    const now = new Date(base.now);
    const server = resourceSchema.parse({
      id: "unit-srv",
      kind: "server",
      name: "unit-srv",
      price: null,
      currency: null,
      period: "month",
      paidUntil: "2026-12-30",
      payment: "manual",
      ownership: "own",
      projectIds: [],
    });
    const domain = resourceSchema.parse({
      id: "dom-check",
      kind: "domain",
      name: "taskless.ru",
      siteUrl: "https://taskless.ru",
      price: null,
      currency: null,
      period: "year",
      paidUntil: "2027-05-21",
      payment: "manual",
      ownership: "own",
      projectIds: [],
    });
    const state: PultStateResponse = {
      ...base,
      resources: [server, domain],
      measurements: [],
      modelLimits: [],
      incidents: [],
      checks: [
        checkSchema.parse({
          id: "unit-c",
          kind: "unit",
          target: "очередь",
          resourceId: "unit-srv",
          lastSuccessAt: "2026-11-18T06:00:00+03:00",
          lastErrorAt: "2026-11-18T09:00:00+03:00",
        }),
        checkSchema.parse({
          id: "domain-check",
          kind: "domain",
          target: "taskless.ru",
          resourceId: "dom-check",
          lastSuccessAt: "2026-11-15T10:00:00+03:00",
          lastErrorAt: "2026-11-18T09:00:00+03:00",
          consecutiveFailures: 3,
        }),
        checkSchema.parse({
          id: "site-cert",
          kind: "site",
          target: "https://taskless.ru",
          resourceId: "dom-check",
          lastSuccessAt: "2026-11-18T09:00:00+03:00",
          lastErrorAt: null,
          certificateExpiresAt: "2026-11-28T09:00:00+03:00",
        }),
      ],
    };
    const rowsNow = buildRows(state, state.settings, now);
    expect(rowsNow.find((row) => row.kind === "domain")?.label).toBe("домен не проверен");
    expect(rowsNow.find((row) => row.kind === "certificate")?.label).toBe(
      "сертификат истекает",
    );
    expect(
      rowsNow.find((row) => row.kind === "resource" && row.resourceId === "unit-srv")?.label,
    ).toBe("служба не работает");

    const { container } = renderDates(state);
    const rowByText = (text: string) =>
      [...container.querySelectorAll(".row.bad")].find((row) =>
        row.textContent?.includes(text),
      );
    const service = rowByText("служба не работает");
    const domainRow = rowByText("домен не проверен");
    const cert = rowByText("сертификат истекает");
    expect(service?.querySelector(".cap .ic svg")?.getAttribute("data-icon")).toBe("wrench");
    expect(service?.querySelector(".nm .ki")).toBeNull();
    expect(domainRow?.querySelector(".cap .ic svg")).toBeNull();
    expect(domainRow?.querySelector(".nm .ki svg")?.getAttribute("data-icon")).toBe("globe");
    expect(cert?.querySelector(".cap .ic svg")?.getAttribute("data-icon")).toBe("shield");
    expect(cert?.querySelector(".nm .ki")).toBeNull();
    expect(
      rowKindIcon(
        rowsNow.find((row) => row.kind === "resource" && row.resourceId === "dom-check")!,
      ),
    ).toBeNull();
  });
});


describe("вид «Сроки»: общая панель ресурса", () => {
  it("клик по строке открывает панель с «Оплачено» и «Изменить»; после оплаты новый срок в панели и в виде", async () => {
    const base = mockState("day");
    const resource = base.resources.find((item) => item.id === "firstvds-main")!;
    const initial: PultStateResponse = {
      ...base,
      resources: base.resources.map((item) =>
        item.id === resource.id ? { ...item, paidUntil: "2026-11-18" } : item,
      ),
    };
    const paidState: PultStateResponse = {
      ...initial,
      resources: initial.resources.map((item) =>
        item.id === resource.id ? { ...item, paidUntil: "2026-12-18" } : item,
      ),
    };
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/resources/firstvds-main/paid" && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as { expectedPaidUntil?: string | null };
        expect(body.expectedPaidUntil).toBe("2026-11-18");
        return jsonResponse(200, paidState);
      }
      return jsonResponse(200, initial);
    });
    vi.stubGlobal("fetch", fetchMock);
    localStorage.clear();
    window.history.replaceState(null, "", "/");
    render(<App />);
    await screen.findByRole("heading", { name: "Пульт" });
    const row = screen
      .getAllByRole("button")
      .find((button) => button.closest(".row.pay")?.textContent?.includes("firstvds-main"))!;
    fireEvent.click(row);
    const dialog = await screen.findByRole("dialog", { name: /firstvds-main/ });
    const paid = within(dialog).getByRole("button", { name: "Оплачено" }) as HTMLButtonElement;
    const edit = within(dialog).getByRole("button", { name: "Изменить" }) as HTMLButtonElement;
    expect(paid.disabled).toBe(false);
    expect(edit.disabled).toBe(false);
    fireEvent.click(paid);
    await waitFor(() =>
      expect(dialog.textContent?.replace(/\u00a0/g, " ")).toContain("Через 30 дней"),
    );
    const viewRow = [...document.querySelectorAll(".row.pay")].find((node) =>
      node.textContent?.includes("firstvds-main"),
    );
    expect(viewRow?.textContent?.replace(/\u00a0/g, " ")).toContain("через 30 дней");
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/resources/firstvds-main/paid",
      expect.objectContaining({ method: "POST" }),
    );
  });

  it("первый запуск: правка цены после потерянного создания уходит PATCH, а не вторым POST", async () => {
    const empty = mockState("empty");
    let current = empty;
    const posts: Array<Record<string, unknown>> = [];
    const patches: Array<Record<string, unknown>> = [];
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/state") return jsonResponse(200, current);
      if (url === "/api/resources" && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        posts.push(body);
        current = {
          ...current,
          resources: [
            resourceSchema.parse({
              id: "taskless-ru",
              kind: body.kind,
              name: body.name,
              period: body.period ?? null,
              paidUntil: body.paidUntil ?? null,
              price: body.price ?? null,
              currency: body.currency ?? null,
              payment: "manual",
              ownership: "own",
              projectIds: [],
            }),
          ],
        };
        throw new TypeError("Failed to fetch");
      }
      if (url === "/api/resources/taskless-ru" && init?.method === "PATCH") {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        patches.push(body);
        const old = current.resources.find((item) => item.id === "taskless-ru")!;
        const updated = resourceSchema.parse({ ...old, ...body });
        current = { ...current, resources: [updated] };
        return jsonResponse(200, updated);
      }
      return jsonResponse(404, { error: "not_found" });
    });
    vi.stubGlobal("fetch", fetchMock);
    const onRefresh = vi.fn();
    const { container } = renderManualAdd(empty, { onRefresh });
    fireEvent.click(screen.getByRole("button", { name: /Домен/ }));
    const inputs = [...container.querySelectorAll<HTMLInputElement>(".next input")];
    fireEvent.change(inputs[0]!, { target: { value: "taskless.ru" } });
    fireEvent.change(inputs[2]!, { target: { value: "100 ₽" } });
    fireEvent.click(screen.getByRole("button", { name: "Добавить" }));
    expect((await screen.findByRole("alert")).textContent).toContain(
      "Не знаем, добавился ли ресурс. Нажмите ещё раз, мы проверим.",
    );
    expect(posts).toHaveLength(1);

    fireEvent.change(inputs[2]!, { target: { value: "200 ₽" } });
    fireEvent.click(screen.getByRole("button", { name: "Добавить" }));
    await waitFor(() => expect(patches).toHaveLength(1));
    expect(posts).toHaveLength(1);
    expect(patches[0]).toMatchObject({ price: 200, currency: "RUB" });
  });

  it("первый запуск: повтор с другим именем создаёт новый ресурс, найденный не трогает", async () => {
    const empty = mockState("empty");
    let current = empty;
    const posts: Array<Record<string, unknown>> = [];
    const patches: Array<Record<string, unknown>> = [];
    let firstPost = true;
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/state") return jsonResponse(200, current);
      if (url === "/api/resources" && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        posts.push(body);
        if (firstPost) {
          firstPost = false;
          current = {
            ...current,
            resources: [
              resourceSchema.parse({
                id: "taskless-ru",
                kind: body.kind,
                name: body.name,
                period: body.period ?? null,
                paidUntil: body.paidUntil ?? null,
                price: body.price ?? null,
                currency: body.currency ?? null,
                payment: "manual",
                ownership: "own",
                projectIds: [],
              }),
            ],
          };
          throw new TypeError("Failed to fetch");
        }
        return jsonResponse(201, { id: "other-ru", kind: body.kind, name: body.name });
      }
      if (init?.method === "PATCH") {
        patches.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        return jsonResponse(200, {});
      }
      return jsonResponse(404, { error: "not_found" });
    });
    vi.stubGlobal("fetch", fetchMock);
    const onRefresh = vi.fn();
    const { container } = renderManualAdd(empty, { onRefresh });
    fireEvent.click(screen.getByRole("button", { name: /Домен/ }));
    const inputs = [...container.querySelectorAll<HTMLInputElement>(".next input")];
    fireEvent.change(inputs[0]!, { target: { value: "taskless.ru" } });
    fireEvent.click(screen.getByRole("button", { name: "Добавить" }));
    expect((await screen.findByRole("alert")).textContent).toContain(
      "Не знаем, добавился ли ресурс. Нажмите ещё раз, мы проверим.",
    );
    expect(posts).toHaveLength(1);

    fireEvent.change(inputs[0]!, { target: { value: "other.ru" } });
    fireEvent.click(screen.getByRole("button", { name: "Добавить" }));
    await waitFor(() => expect(posts).toHaveLength(2));
    expect(posts[1]).toMatchObject({ kind: "domain", name: "other.ru" });
    expect(patches).toHaveLength(0);
  });
});

describe("значки вида в «Сроках»", () => {
  it("широкий экран: справа от линии значки колонкой поверх полосы, слева — у имени; подписи для экранных читалок", () => {
    const { container } = renderDates(mockState("day"));
    expect(container.querySelector(".dates-body")?.classList.contains("colm")).toBe(true);
    const payRow = (name: string) =>
      [...container.querySelectorAll<HTMLElement>(".next .row.pay")].find((row) =>
        row.querySelector(".nm")?.textContent?.startsWith(name),
      )!;
    const server = payRow("firstvds-main");
    expect(server.querySelector(".nm .ki svg")?.getAttribute("data-icon")).toBe("server");
    expect(within(server).getByRole("img", { name: "Сервер" })).toBeTruthy();
    const ai = payRow("Claude Max 20x");
    expect(ai.querySelector(".nm .ki svg")?.getAttribute("data-icon")).toBe("ai");
    expect(within(ai).getByRole("img", { name: "Подписка на ИИ" })).toBeTruthy();
    const balance = payRow("Timeweb Cloud");
    expect(balance.querySelector(".nm .ki svg")?.getAttribute("data-icon")).toBe("wallet");
    const badCopy = [...container.querySelectorAll<HTMLElement>(".past .row.bad")].find(
      (row) => row.querySelector(".nm")?.textContent?.includes("Вторая копия Taskless"),
    )!;
    expect(badCopy.getAttribute("data-t")).toBe("red");
    expect(badCopy.querySelector(".nm .ki svg")?.getAttribute("data-icon")).toBe("db-restore");
    expect(within(badCopy).getByRole("img", { name: "Резервная копия" })).toBeTruthy();
  });

  it("телефон: значок у имени, колонки у линии нет", () => {
    const { container } = renderDates(mockState("day"), { phone: true });
    expect(container.querySelector(".dates-body")?.classList.contains("colm")).toBe(false);
    const row = [...container.querySelectorAll<HTMLElement>(".row.pay")].find((item) =>
      item.querySelector(".nm")?.textContent?.startsWith("Claude Max 20x"),
    )!;
    expect(row.querySelector(".nm .ki svg")?.getAttribute("data-icon")).toBe("ai");
  });

  it("ai/subscription по isAi и названию: явный выбор главнее названия", () => {
    const base = mockState("day");
    const now = new Date(base.now);
    const resource = (id: string, name: string, isAi: boolean | null = null) =>
      resourceSchema.parse({
        id,
        kind: "subscription",
        name,
        isAi,
        price: null,
        currency: null,
        period: "month",
        paidUntil: "2026-11-24",
        payment: "manual",
        ownership: "own",
        projectIds: [],
      });
    const state: PultStateResponse = {
      ...base,
      resources: [
        resource("claude", "Claude Max 20x", null),
        resource("figma", "Figma", null),
        resource("claude-off", "Claude Max 20x Pro", false),
      ],
      measurements: [],
      checks: [],
      incidents: [],
    };
    const rows = buildRows(state, state.settings, now);
    const iconOf = (name: string) => {
      const row = rows.find((item) => item.name === name)!;
      return rowLeadingIcon(row, state);
    };
    expect(iconOf("Claude Max 20x")).toBe("ai");
    expect(iconOf("Figma")).toBe("subscription");
    expect(iconOf("Claude Max 20x Pro")).toBe("subscription");

    const { container } = renderDates(state);
    const rowIcon = (name: string) =>
      [...container.querySelectorAll<HTMLElement>(".next .row.pay")]
        .find((row) => row.querySelector(".nm")?.textContent === name)
        ?.querySelector(".nm .ki svg")
        ?.getAttribute("data-icon");
    expect(rowIcon("Claude Max 20x")).toBe("ai");
    expect(rowIcon("Figma")).toBe("subscription");
    expect(rowIcon("Claude Max 20x Pro")).toBe("subscription");
    const figmaRow = [...container.querySelectorAll<HTMLElement>(".next .row.pay")].find(
      (row) => row.querySelector(".nm")?.textContent === "Figma",
    )!;
    expect(within(figmaRow).getByRole("img", { name: "Другая подписка" })).toBeTruthy();
  });

  it("ресурс-копия (other с проверкой backup) получает db-restore, обычный other — layers", () => {
    const base = mockState("day");
    const other = (id: string) =>
      resourceSchema.parse({
        id,
        kind: "other",
        name: id,
        price: null,
        currency: null,
        period: "month",
        paidUntil: "2026-11-24",
        payment: "manual",
        ownership: "own",
        projectIds: [],
      });
    const state: PultStateResponse = {
      ...base,
      resources: [other("copy"), other("plain")],
      measurements: [],
      checks: [
        checkSchema.parse({
          id: "copy-check",
          kind: "backup",
          target: "copy",
          resourceId: "copy",
          lastSuccessAt: "2026-11-17T07:00:00.000Z",
          lastErrorAt: null,
          lastError: null,
          manual: false,
        }),
      ],
      incidents: [],
    };
    const now = new Date(state.now);
    const rows = buildRows(state, state.settings, now);
    const byName = (name: string) =>
      rows.find((row) => row.kind === "resource" && row.name === name)!;
    expect(rowLeadingIcon(byName("copy"), state)).toBe("db-restore");
    expect(rowLeadingIcon(byName("plain"), state)).toBe("layers");

    const { container } = renderDates(state);
    const icon = (name: string) =>
      [...container.querySelectorAll<HTMLElement>(".row")]
        .find((row) => row.querySelector(".nm")?.textContent?.includes(name))
        ?.querySelector(".nm .ki svg")
        ?.getAttribute("data-icon");
    expect(icon("copy")).toBe("db-restore");
    expect(icon("plain")).toBe("layers");
  });

  it("ширина значка учтена в расчёте «имя внутри полосы или за ней»", () => {
    const before = window.innerWidth;
    Object.defineProperty(window, "innerWidth", { value: 1440, configurable: true });
    try {
      const base = mockState("day");
      const name = "server-fifteen"; // 14 знаков: без ширины значка имя ещё влезало в полосу
      const resource = resourceSchema.parse({
        id: name,
        kind: "server",
        name,
        price: null,
        currency: null,
        period: "month",
        paidUntil: "2026-11-26",
        payment: "manual",
        ownership: "own",
        projectIds: [],
      });
      const state: PultStateResponse = {
        ...base,
        resources: [resource],
        measurements: [],
        checks: [],
        incidents: [],
      };
      const { container } = renderDates(state);
      const pay = container.querySelector<HTMLElement>(".next .row.pay")!;
      expect(pay.querySelector(".nm")?.textContent).toBe(name);
      expect(pay.classList.contains("out")).toBe(true);
      expect(pay.classList.contains("in")).toBe(false);
    } finally {
      Object.defineProperty(window, "innerWidth", { value: before, configurable: true });
    }
  });

  it("ширина значка учтена и у строки слева от линии", () => {
    const before = window.innerWidth;
    Object.defineProperty(window, "innerWidth", { value: 1440, configurable: true });
    try {
      const base = mockState("day");
      const name = "bad-server-1"; // 12 знаков
      const resource = resourceSchema.parse({
        id: name,
        kind: "server",
        name,
        price: null,
        currency: null,
        period: "month",
        paidUntil: "2026-11-10",
        payment: "manual",
        ownership: "own",
        projectIds: [],
      });
      const state: PultStateResponse = {
        ...base,
        resources: [resource],
        measurements: [],
        checks: [],
        incidents: [],
      };
      const { container } = renderDates(state);
      const row = container.querySelector<HTMLElement>(".row.bad")!;
      expect(row.querySelector(".nm .ki svg")?.getAttribute("data-icon")).toBe("server");
      expect(row.classList.contains("out")).toBe(true);
      expect(row.classList.contains("in")).toBe(false);
    } finally {
      Object.defineProperty(window, "innerWidth", { value: before, configurable: true });
    }
  });

  it("в окне «Добавить» у подписки стоит значок subscription", () => {
    const { container } = renderManualAdd(mockState("empty"));
    expect(
      container
        .querySelector('button[data-v="subscription"] svg')
        ?.getAttribute("data-icon"),
    ).toBe("subscription");
  });

  it("CSS: значок серый, красный только у красных строк слева от линии", () => {
    const css = readFileSync(resolve(process.cwd(), "src/web/style.css"), "utf8").replace(
      /\/\*[\s\S]*?\*\//g,
      "",
    );
    expect(css).toMatch(/\.ki\{[^}]*color\s*:\s*var\(--mute\)/);
    expect(css).toMatch(/\[data-t=red\]\.bad\s+\.ki[^{]*\{[^}]*color\s*:\s*var\(--red-ink\)/);
    expect(css).toMatch(/\.colm\s+\.next\s+\.row\s+\.ki\{[^}]*position\s*:\s*absolute/);
  });
});
