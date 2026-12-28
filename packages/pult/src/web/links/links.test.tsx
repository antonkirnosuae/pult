// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useLayoutEffect, useRef } from "react";
import {
  resourceSchema,
  settingsSchema,
  type Check,
  type Measurement,
  type Project,
  type Resource,
} from "../../contract/index";
import { App } from "../App";
import { PanelHost, PanelProvider, usePanels } from "../panels";
import { PultContext } from "../pultContext";
import { PultStateController, type PultStateResponse } from "../state";
import { LinksView } from "./Links";
import { buildLinksModel, parseStateNow } from "./model";
import { buildLinksMockState, buildLinksStressState } from "./mockData";

const NOW = "2026-11-18T10:00:00+03:00";

function jsonResponse(status: number, body: unknown): Response {
  return {
    status,
    ok: status >= 200 && status < 300,
    json: async () => body,
  } as unknown as Response;
}

function resource(overrides: Partial<Record<string, unknown>> = {}): Resource {
  return resourceSchema.parse({
    id: "r",
    kind: "server",
    name: "r",
    price: null,
    currency: null,
    period: null,
    paidUntil: "2026-12-20",
    payment: "manual",
    ownership: "own",
    projectIds: [],
    ...overrides,
  });
}

function project(id: string, name: string, order: number): Project {
  return { id, name, order };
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
    settings: settingsSchema.parse({
      thresholds: { serverDays: 7, domainDays: 30, otherDays: 3 },
      showForeign: true,
    }),
    now: NOW,
    ...overrides,
  };
}

function LinksHarness({
  data,
  phone = false,
}: {
  data: PultStateResponse;
  phone?: boolean;
}) {
  const panels = usePanels();
  const compact = !phone && panels.stack.length > 0;
  const controllerRef = useRef<PultStateController | null>(null);
  if (!controllerRef.current) {
    const ctrl = new PultStateController({ document: null });
    ctrl.replaceState(data);
    controllerRef.current = ctrl;
  }
  useLayoutEffect(() => {
    const ctrl = controllerRef.current!;
    if (ctrl.getSnapshot().data !== data) ctrl.replaceState(data);
  }, [data]);
  return (
    <PultContext.Provider
      value={{
        state: data,
        controller: controllerRef.current,
        phone,
        motion: true,
        setMotion: () => {},
        openPanel: panels.openPanel,
        closePanel: panels.closePanel,
      }}
    >
      <div data-board className={`board ${phone ? "phone" : "desktop"}`}>
        <div className="host">
          <div className={`scroll main links ${compact ? "compact" : ""}`}>
            <LinksView
              state={data}
              phone={phone}
              compact={compact}
              openPanel={panels.openPanel}
            />
          </div>
          <PanelHost />
        </div>
      </div>
    </PultContext.Provider>
  );
}

function renderLinks(data: PultStateResponse, phone = false) {
  return render(
    <PanelProvider phone={phone}>
      <LinksHarness data={data} phone={phone} />
    </PanelProvider>,
  );
}

beforeEach(() => {
  window.history.replaceState(null, "", "/links");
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
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  window.history.replaceState(null, "", "/");
});

describe("модель вида «Связи»", () => {
  it("строит строки из resourceStatus, проекты из projectStatus и не теряет сирот", () => {
    const data = state({
      projects: [project("p1", "Первый", 0), project("p2", "Второй", 1), project("empty", "Пустой", 2)],
      resources: [
        resource({ id: "a", name: "a", paidUntil: "2026-11-20", projectIds: ["p1"] }),
        resource({ id: "b", name: "b", paidUntil: "2026-12-10", projectIds: ["p1", "p2"] }),
        resource({ id: "c", name: "c", kind: "domain", paidUntil: "2026-11-17", projectIds: ["p2"] }),
        resource({ id: "free", name: "free", paidUntil: null, projectIds: [] }),
        resource({ id: "ghost", name: "ghost", paidUntil: null, projectIds: ["missing"] }),
      ],
    });
    const model = buildLinksModel(data, parseStateNow(data.now));

    expect(model.rows.map((row) => row.id)).toEqual(["a", "b", "c"]);
    expect(model.rows.map((row) => row.status)).toEqual(["yellow", "green", "red"]);
    expect(model.free.map((row) => row.id)).toEqual(["free", "ghost"]);

    const p1 = model.projects.find((item) => item.id === "p1")!;
    const p2 = model.projects.find((item) => item.id === "p2")!;
    const empty = model.projects.find((item) => item.id === "empty")!;
    expect(p1.status).toBe("yellow");
    expect(p2.status).toBe("red");
    expect(empty).toMatchObject({ status: "none", rows: [] });
  });

  it("цвет линии — resourceStatus: диск красит сервер, копия красит ресурс", () => {
    const measurement: Measurement = {
      id: "m1",
      resourceId: "srv-disk",
      measuredAt: "2026-11-18T09:59:00+03:00",
      cpuPercent: 1,
      memoryUsedGb: 1,
      memoryTotalGb: 2,
      diskPercent: 86,
      startedAt: null,
      rebootPending: false,
    };
    const check: Check = {
      id: "copy",
      kind: "backup",
      target: "Копия",
      resourceId: "srv-copy",
      lastSuccessAt: "2026-11-10T06:30:00+03:00",
      lastErrorAt: null,
      manual: true,
    };
    const data = state({
      projects: [project("p1", "Проект", 0)],
      resources: [
        resource({ id: "srv-disk", name: "srv-disk", paidUntil: "2026-12-20", projectIds: ["p1"] }),
        resource({ id: "srv-copy", name: "srv-copy", paidUntil: "2026-12-20", projectIds: ["p1"] }),
      ],
      measurements: [measurement],
      checks: [check],
    });
    const model = buildLinksModel(data, parseStateNow(data.now));
    expect(model.rows.find((row) => row.id === "srv-disk")).toMatchObject({
      status: "yellow",
      tone: "yellow",
      say: "через 32 дня",
    });
    expect(model.rows.find((row) => row.id === "srv-copy")).toMatchObject({
      status: "yellow",
      tone: "yellow",
      say: "вручную, 8 дней назад",
    });
  });

  it("копия в день события пишет «сегодня», а не «0 дней назад»", () => {
    const manual = state({
      projects: [project("p1", "Проект", 0)],
      resources: [resource({ id: "srv-manual", name: "srv-manual", paidUntil: "2026-12-20", projectIds: ["p1"] })],
      checks: [
        {
          id: "copy-today",
          kind: "backup",
          target: "Копия",
          resourceId: "srv-manual",
          lastSuccessAt: NOW,
          lastErrorAt: null,
          manual: true,
        },
      ],
    });
    const manualModel = buildLinksModel(manual, parseStateNow(manual.now));
    expect(manualModel.rows.find((row) => row.id === "srv-manual")).toMatchObject({
      status: "yellow",
      say: "вручную, сегодня",
    });

    const red = state({
      projects: [project("p1", "Проект", 0)],
      resources: [resource({ id: "srv-red", name: "srv-red", paidUntil: "2026-12-20", projectIds: ["p1"] })],
      checks: [
        {
          id: "copy-red-today",
          kind: "backup",
          target: "Копия",
          resourceId: "srv-red",
          lastSuccessAt: NOW,
          lastErrorAt: NOW,
          manual: false,
        },
      ],
    });
    const redModel = buildLinksModel(red, parseStateNow(red.now));
    expect(redModel.rows.find((row) => row.id === "srv-red")).toMatchObject({
      status: "red",
      say: "не проходит",
    });
  });

  it("копия без срока встаёт перед оплатами своего проекта, как в макете", () => {
    const data = state({
      projects: [project("tl", "Taskless", 0)],
      resources: [
        resource({ id: "taskless.ru", name: "taskless.ru", kind: "domain", paidUntil: "2026-12-01", projectIds: ["tl"] }),
        resource({ id: "copy", name: "Вторая копия Taskless", kind: "other", paidUntil: null, projectIds: ["tl"] }),
      ],
      checks: [
        {
          id: "copy-check",
          kind: "backup",
          target: "Вторая копия Taskless",
          resourceId: "copy",
          lastSuccessAt: "2026-10-28T06:30:00+03:00",
          lastErrorAt: "2026-11-18T06:30:00+03:00",
          manual: false,
        },
      ],
    });
    const model = buildLinksModel(data, parseStateNow(data.now));
    expect(model.rows.map((row) => row.id)).toEqual(["copy", "taskless.ru"]);
  });

  it("плохой день: упавший ресурс даёт пометки проектам и длительность", () => {
    const day = buildLinksModel(
      buildLinksMockState("day"),
      parseStateNow(buildLinksMockState("day").now),
    );
    const badState = buildLinksMockState("bad");
    const bad = buildLinksModel(badState, parseStateNow(badState.now));

    const dayFirst = day.rows.find((row) => row.id === "firstvds-main")!;
    expect(dayFirst).toMatchObject({ status: "yellow", say: "через 3 дня", hoverDate: true });
    expect(day.rows.find((row) => row.id === "Hunt-gaming-laptop")).toMatchObject({
      status: "yellow",
      say: "молчит 7 дней",
      tone: "yellow",
    });
    expect(day.rows.find((row) => row.id === "Вторая копия Taskless")).toMatchObject({
      status: "red",
      say: "не проходит 21 день",
    });
    expect(day.rows.find((row) => row.id === "Копия Ансамблиста")).toMatchObject({
      status: "yellow",
      say: "вручную, 9 дней назад",
    });
    expect(day.rows.find((row) => row.id === "taskless-old")?.status).toBe("none");

    expect(bad.rows.find((row) => row.id === "firstvds-main")).toMatchObject({
      status: "red",
      down: true,
      say: "не отвечает 1\u00a0ч\u00a032\u00a0мин",
    });
    expect(bad.rows.find((row) => row.id === "proxyness-ee")).toMatchObject({
      status: "red",
      say: "просрочено 4 дня",
    });
    expect(bad.projects.find((item) => item.id === "ans")).toMatchObject({
      status: "red",
      fell: "лежит",
      phoneNote: "лежит",
    });
    expect(bad.projects.find((item) => item.id === "px")?.fell).toBe("без управления");
    expect(bad.projects.find((item) => item.id === "alex")?.fell).toBe("без копии");
  });

  it("fellFor: имя проекта не матчится подстрокой, а точный кусок главнее пометок", () => {
    const downIncident = {
      id: "i1",
      kind: "server" as const,
      title: "Не отвечает",
      resourceId: "srv",
      startedAt: "2026-11-18T09:00:00+03:00",
      endedAt: null,
    };
    const data = state({
      projects: [project("proxy", "Proxy", 0), project("px", "Proxyness", 1)],
      resources: [
        resource({
          id: "srv",
          name: "srv",
          projectIds: ["proxy", "px"],
          breaksWithout: "Ансамблист, Управление Proxyness, smurov.com, Tacet",
        }),
      ],
      incidents: [downIncident],
    });
    const model = buildLinksModel(data, parseStateNow(data.now));
    expect(model.projects.find((item) => item.id === "proxy")?.fell).toBe("лежит");
    expect(model.projects.find((item) => item.id === "px")?.fell).toBe("без управления");

    const exactData = state({
      projects: [project("tl", "Taskless", 0)],
      resources: [
        resource({
          id: "srv",
          name: "srv",
          projectIds: ["tl"],
          breaksWithout: "Taskless\nкопия Taskless\nУправление Taskless",
        }),
      ],
      incidents: [downIncident],
    });
    const exact = buildLinksModel(exactData, parseStateNow(exactData.now));
    expect(exact.projects.find((item) => item.id === "tl")?.fell).toBe("лежит");
  });

  it("CSS: на 1280 с панелью в «Связях» срок скрыт, имя важнее", () => {
    const css = readFileSync(resolve(process.cwd(), "src/web/style.css"), "utf8").replace(
      /\/\*[\s\S]*?\*\//g,
      "",
    );
    expect(css).toMatch(/\.links\.compact\s+\.grl\s+\.cap\{[^}]*display\s*:\s*none/);
  });

  it("длительность простоя по-английски с предлогом for: not responding for …", () => {
    const data = state({
      settings: settingsSchema.parse({
        thresholds: { serverDays: 7, domainDays: 30, otherDays: 3 },
        showForeign: true,
        locale: "en",
      }),
      projects: [project("p1", "First", 0)],
      resources: [resource({ id: "day1", name: "day1", projectIds: ["p1"], paidUntil: null })],
      incidents: [
        {
          id: "i1",
          kind: "server",
          title: "day1 is not responding",
          resourceId: "day1",
          startedAt: "2026-11-18T04:28:00.000Z",
          endedAt: null,
        },
      ],
    });
    const model = buildLinksModel(data, parseStateNow(data.now), "en");
    expect(model.rows.find((row) => row.id === "day1")?.say.replace(/\u00a0/g, " ")).toBe(
      "not responding for 2 h 32 min",
    );
  });

  it("длительность простоя в общем формате «Сроков»: 25 ч → 1 д 1 ч, 50 ч → 2 д 2 ч", () => {
    const data = state({
      projects: [project("p1", "Первый", 0)],
      resources: [
        resource({ id: "day1", name: "day1", projectIds: ["p1"] }),
        resource({ id: "day2", name: "day2", projectIds: ["p1"] }),
      ],
      incidents: [
        {
          id: "i1",
          kind: "server",
          title: "Первый не отвечает",
          resourceId: "day1",
          startedAt: "2026-11-17T06:00:00.000Z",
          endedAt: null,
        },
        {
          id: "i2",
          kind: "server",
          title: "Второй не отвечает",
          resourceId: "day2",
          startedAt: "2026-11-16T05:00:00.000Z",
          endedAt: null,
        },
      ],
    });
    const model = buildLinksModel(data, parseStateNow(data.now));
    expect(model.rows.find((row) => row.id === "day1")?.say).toBe(
      "не отвечает 1\u00a0д\u00a01\u00a0ч",
    );
    expect(model.rows.find((row) => row.id === "day2")?.say).toBe(
      "не отвечает 2\u00a0д\u00a02\u00a0ч",
    );
  });

  it("40 ресурсов и 20 проектов строятся без потерь", () => {
    const stress = buildLinksStressState(40, 20);
    const model = buildLinksModel(stress, parseStateNow(stress.now));
    expect(model.rows).toHaveLength(40);
    expect(model.projects).toHaveLength(20);
    expect(model.projects.every((item) => item.rows.length > 0)).toBe(true);
  });

  it("два упавших сервера разных проектов дают «лежит» обоим проектам", () => {
    const data = state({
      projects: [project("p1", "Первый", 0), project("p2", "Второй", 1)],
      resources: [
        resource({ id: "s1", name: "s1", projectIds: ["p1"] }),
        resource({ id: "s2", name: "s2", projectIds: ["p2"] }),
      ],
      incidents: [
        {
          id: "i1",
          kind: "server",
          title: "Первый не отвечает",
          resourceId: "s1",
          startedAt: "2026-11-18T09:00:00+03:00",
          endedAt: null,
        },
        {
          id: "i2",
          kind: "server",
          title: "Второй не отвечает",
          resourceId: "s2",
          startedAt: "2026-11-18T09:30:00+03:00",
          endedAt: null,
        },
      ],
    });
    const model = buildLinksModel(data, parseStateNow(data.now));
    expect(model.down.map((row) => row.id)).toEqual(["s1", "s2"]);
    expect(model.projects.find((item) => item.id === "p1")?.fell).toBe("лежит");
    expect(model.projects.find((item) => item.id === "p2")?.fell).toBe("лежит");
  });

  it("красные connection/unit-проверки опускают сервер, а просрочка — нет", () => {
    const data = state({
      projects: [project("p1", "Первый", 0), project("p2", "Второй", 1)],
      resources: [
        resource({ id: "conn", name: "conn", projectIds: ["p1"] }),
        resource({ id: "unit", name: "unit", projectIds: ["p2"] }),
        resource({
          id: "late",
          name: "late",
          paidUntil: "2026-11-17",
          projectIds: ["p1"],
        }),
      ],
      checks: [
        {
          id: "c1",
          kind: "connection",
          target: "ssh",
          resourceId: "conn",
          lastSuccessAt: "2026-11-18T09:00:00+03:00",
          lastErrorAt: "2026-11-18T09:30:00+03:00",
          manual: false,
        },
        {
          id: "c2",
          kind: "unit",
          target: "nginx",
          resourceId: "unit",
          lastSuccessAt: "2026-11-18T09:00:00+03:00",
          lastErrorAt: "2026-11-18T09:30:00+03:00",
          manual: false,
        },
      ],
    });
    const model = buildLinksModel(data, parseStateNow(data.now));
    expect(model.rows.find((row) => row.id === "conn")).toMatchObject({
      status: "red",
      down: true,
      say: "нет соединения",
      size: "big",
    });
    expect(model.rows.find((row) => row.id === "unit")).toMatchObject({
      status: "red",
      down: true,
      say: "служба не работает",
      size: "big",
    });
    expect(model.rows.find((row) => row.id === "late")).toMatchObject({
      status: "red",
      down: false,
      say: "просрочено 1 день",
    });
    expect(model.projects.find((item) => item.id === "p1")?.fell).toBe("лежит");
    expect(model.projects.find((item) => item.id === "p2")?.fell).toBe("лежит");
  });
});

describe("подсветка связей", () => {
  function fixture(): PultStateResponse {
    return state({
      projects: [project("p1", "Первый", 0), project("p2", "Второй", 1)],
      resources: [
        resource({ id: "a", name: "a", paidUntil: "2026-12-20", projectIds: ["p1"] }),
        resource({ id: "b", name: "b", paidUntil: "2026-12-20", projectIds: ["p1", "p2"] }),
        resource({ id: "c", name: "c", paidUntil: "2026-12-20", projectIds: ["p2"] }),
        resource({ id: "free", name: "free", paidUntil: null, projectIds: [] }),
      ],
    });
  }

  it("мышь: подсвечены ровно связанные строки и проекты, уход гасит подсветку", () => {
    const { container } = renderLinks(fixture());
    const root = container.querySelector(".links-view")!;
    const rowA = container.querySelector('[data-link-row="a"]')!;
    const rowB = container.querySelector('[data-link-row="b"]')!;
    const projectP1 = container.querySelector('[data-link-project="p1"]')!;
    const projectP2 = container.querySelector('[data-link-project="p2"]')!;

    fireEvent.pointerOver(rowA);
    expect(container.querySelector(".gr")!.classList.contains("hl")).toBe(true);
    expect(rowA.classList.contains("lit")).toBe(true);
    expect(projectP1.classList.contains("lit")).toBe(true);
    expect(projectP2.classList.contains("lit")).toBe(false);
    expect(rowB.classList.contains("lit")).toBe(false);
    expect(container.querySelectorAll(".gr .lit")).toHaveLength(2);

    fireEvent.pointerOver(root);
    expect(container.querySelector(".gr")!.classList.contains("hl")).toBe(false);
    expect(container.querySelectorAll(".gr .lit")).toHaveLength(0);

    fireEvent.pointerOver(projectP2);
    expect(projectP2.classList.contains("lit")).toBe(true);
    expect(rowB.classList.contains("lit")).toBe(true);
    expect(rowA.classList.contains("lit")).toBe(false);
    expect(container.querySelectorAll(".gr .lit")).toHaveLength(3);

    fireEvent.pointerLeave(root);
    expect(container.querySelectorAll(".gr .lit")).toHaveLength(0);
  });

  it("клавиатура: фокус на ресурсе и проекте подсвечивает связи, blur снимает", () => {
    const { container } = renderLinks(fixture());
    const rowB = container.querySelector('[data-link-row="b"]')!;
    const rowA = container.querySelector('[data-link-row="a"]')!;
    const rowC = container.querySelector('[data-link-row="c"]')!;
    const projectP1 = container.querySelector('[data-link-project="p1"]')!;
    const projectP2 = container.querySelector('[data-link-project="p2"]')!;

    fireEvent.focus(rowB);
    expect(rowB.classList.contains("lit")).toBe(true);
    expect(projectP1.classList.contains("lit")).toBe(true);
    expect(projectP2.classList.contains("lit")).toBe(true);
    expect(rowA.classList.contains("lit")).toBe(false);
    expect(rowC.classList.contains("lit")).toBe(false);
    expect(container.querySelectorAll(".gr .lit")).toHaveLength(3);

    fireEvent.focus(projectP1);
    expect(projectP1.classList.contains("lit")).toBe(true);
    expect(rowA.classList.contains("lit")).toBe(true);
    expect(rowB.classList.contains("lit")).toBe(true);
    expect(rowC.classList.contains("lit")).toBe(false);
    expect(container.querySelectorAll(".gr .lit")).toHaveLength(3);

    fireEvent.blur(projectP1, { relatedTarget: null });
    expect(container.querySelector(".gr")!.classList.contains("hl")).toBe(false);
    expect(container.querySelectorAll(".gr .lit")).toHaveLength(0);
  });
});

describe("нажатия и панели", () => {
  it("нажатие на ресурс открывает общую панель оболочки", () => {
    renderLinks(buildLinksMockState("day"));
    const row = document.querySelector<HTMLElement>('[data-link-row="firstvds-main"]')!;
    fireEvent.click(row);
    const dialog = screen.getByRole("dialog", { name: /firstvds-main/ });
    expect(dialog).toBeTruthy();
    expect(within(dialog).getByText("Без него встанут")).toBeTruthy();
    expect(within(dialog).getByText("Через 3 дня")).toBeTruthy();
  });

  it("телефон: колонки общих ресурсов, проекты, панель проекта и «Без проекта»", () => {
    const { container } = renderLinks(buildLinksMockState("day"), true);
    expect(container.querySelectorAll(".mcol")).toHaveLength(4);
    expect(container.querySelectorAll(".mrow")).toHaveLength(7);

    const project = container.querySelector<HTMLElement>('[data-link-project-row="tl"]')!;
    fireEvent.click(project);
    const dialog = screen.getByRole("dialog", { name: /Taskless/ });
    expect(within(dialog).getByText("Вторая копия Taskless")).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: /Вторая копия Taskless/ }));
    expect(screen.getByRole("dialog", { name: /Вторая копия Taskless/ })).toBeTruthy();

    cleanup();
    const second = renderLinks(buildLinksMockState("day"), true);
    fireEvent.click(second.getByRole("button", { name: /Без проекта/ }));
    const freeDialog = screen.getByRole("dialog", { name: /Без проекта/ });
    expect(within(freeDialog).getByText("GLM для кода")).toBeTruthy();
    expect(within(freeDialog).getByText("Deepgram")).toBeTruthy();
  });

  it("проект без ресурсов остаётся в правой колонке", () => {
    const data = state({
      projects: [project("p1", "Первый", 0), project("empty", "Пустой", 1)],
      resources: [resource({ id: "a", name: "a", paidUntil: "2026-12-20", projectIds: ["p1"] })],
    });
    const { container } = renderLinks(data);
    const empty = container.querySelector<HTMLElement>('[data-link-project="empty"]');
    expect(empty).toBeTruthy();
    expect(empty!.textContent).toContain("Пустой");
  });

  it("пусто: без ресурсов и проектов вид не падает", () => {
    const { container } = renderLinks(state());
    expect(container.querySelectorAll(".grl button")).toHaveLength(0);
    expect(container.querySelectorAll(".pj")).toHaveLength(0);
    expect(container.querySelector(".tail.one")).toBeTruthy();
  });

  it("телефон: ширина колонок и отступ строк считаются от числа общих ресурсов", () => {
    const data = state({
      projects: [project("p1", "Первый", 0), project("p2", "Второй", 1)],
      resources: [
        resource({ id: "a", name: "a", projectIds: ["p1", "p2"] }),
        resource({ id: "b", name: "b", projectIds: ["p1", "p2"] }),
        resource({ id: "c", name: "c", projectIds: ["p1"] }),
      ],
    });
    const { container } = renderLinks(data, true);
    expect(container.querySelectorAll(".mcol")).toHaveLength(2);
    expect(container.querySelector<HTMLElement>(".mh")!.style.width).toBe("96px");
    expect(container.querySelector<HTMLElement>(".mrows")!.style.marginRight).toBe("-96px");
  });

  it("панель показывает контейнеры из замера и не выдумывает их старому замеру", () => {
    const measurement: Measurement = {
      id: "m1",
      resourceId: "a",
      measuredAt: "2026-11-18T09:59:00+03:00",
      cpuPercent: 1,
      memoryUsedGb: 1,
      memoryTotalGb: 2,
      diskPercent: 10,
      containers: 17,
      startedAt: null,
      rebootPending: false,
    };
    const data = state({
      projects: [project("p1", "Первый", 0)],
      resources: [resource({ id: "a", name: "a", projectIds: ["p1"] })],
      measurements: [measurement],
    });
    const view = renderLinks(data);
    fireEvent.click(view.container.querySelector('[data-link-row="a"]')!);
    const dialog = screen.getByRole("dialog", { name: /Ресурс a/ });
    expect(within(dialog).getByText("Внутри")).toBeTruthy();
    expect(within(dialog).getByText("17 контейнеров")).toBeTruthy();

    cleanup();
    const old = renderLinks({
      ...data,
      measurements: [{ ...measurement, containers: null }],
    });
    fireEvent.click(old.container.querySelector('[data-link-row="a"]')!);
    const oldDialog = screen.getByRole("dialog", { name: /Ресурс a/ });
    expect(within(oldDialog).queryByText("Внутри")).toBeNull();
  });

  it("кнопки оплаты работают: «Оплачено» и «Изменить» активны", () => {
    renderLinks(buildLinksMockState("day"));
    fireEvent.click(document.querySelector('[data-link-row="firstvds-main"]')!);
    const dialog = screen.getByRole("dialog", { name: /firstvds-main/ });
    const pay = within(dialog).getByRole("button", { name: /Оплатить/ }) as HTMLButtonElement;
    const paid = within(dialog).getByRole("button", { name: "Оплачено" }) as HTMLButtonElement;
    const edit = within(dialog).getByRole("button", { name: "Изменить" }) as HTMLButtonElement;
    expect(pay.disabled).toBe(true);
    expect(paid.disabled).toBe(false);
    expect(edit.disabled).toBe(false);
    expect(within(dialog).queryByText(/Оплата и правка/)).toBeNull();
  });

  it("открытая панель ресурса читает живое состояние после опроса", () => {
    const measurement: Measurement = {
      id: "m1",
      resourceId: "a",
      measuredAt: "2026-11-18T09:59:00+03:00",
      cpuPercent: 1,
      memoryUsedGb: 1,
      memoryTotalGb: 2,
      diskPercent: 10,
      containers: 1,
      startedAt: null,
      rebootPending: false,
    };
    const first = state({
      projects: [project("p1", "Первый", 0)],
      resources: [resource({ id: "a", name: "a", projectIds: ["p1"] })],
      measurements: [measurement],
    });
    const view = renderLinks(first);
    fireEvent.click(view.container.querySelector('[data-link-row="a"]')!);
    let dialog = screen.getByRole("dialog", { name: /Ресурс a/ });
    const diskValue = () =>
      [...dialog.querySelectorAll(".meter")][0]?.querySelectorAll("span")[1]?.textContent ?? "";
    expect(diskValue()).toBe("10\u00a0%");

    const second = {
      ...first,
      measurements: [
        {
          ...measurement,
          measuredAt: "2026-11-18T09:59:30+03:00",
          diskPercent: 90,
        },
      ],
    };
    view.rerender(
      <PanelProvider phone={false}>
        <LinksHarness data={second} phone={false} />
      </PanelProvider>,
    );
    dialog = screen.getByRole("dialog", { name: /Ресурс a/ });
    expect(diskValue()).toBe("90\u00a0%");

    const third = {
      ...second,
      incidents: [
        {
          id: "i1",
          kind: "server" as const,
          title: "Не отвечает",
          resourceId: "a",
          startedAt: "2026-11-18T09:00:00+03:00",
          endedAt: null,
        },
      ],
    };
    view.rerender(
      <PanelProvider phone={false}>
        <LinksHarness data={third} phone={false} />
      </PanelProvider>,
    );
    dialog = screen.getByRole("dialog", { name: /Ресурс a/ });
    expect(within(dialog).getByText("Не отвечает")).toBeTruthy();
  });

  it("открытая панель проекта читает живое состояние после опроса", () => {
    const first = state({
      projects: [project("p1", "Первый", 0)],
      resources: [resource({ id: "a", name: "a", projectIds: ["p1"] })],
    });
    const view = renderLinks(first, true);
    fireEvent.click(view.container.querySelector('[data-link-project-row="p1"]')!);
    let dialog = screen.getByRole("dialog", { name: /Первый/ });
    expect(within(dialog).getByText("через 32 дня")).toBeTruthy();

    const second = {
      ...first,
      resources: [
        resource({
          id: "a",
          name: "a",
          paidUntil: "2026-11-19",
          projectIds: ["p1"],
        }),
      ],
    };
    view.rerender(
      <PanelProvider phone>
        <LinksHarness data={second} phone />
      </PanelProvider>,
    );
    dialog = screen.getByRole("dialog", { name: /Первый/ });
    expect(within(dialog).getByText("завтра")).toBeTruthy();
    expect(within(dialog).queryByText("через 32 дня")).toBeNull();
  });
});


describe("вид «Связи»: общая панель ресурса", () => {
  it("клик по строке открывает панель с «Оплачено» и «Изменить»; после оплаты новый срок в панели и в виде", async () => {
    const initial = buildLinksMockState("day");
    const paidState: PultStateResponse = {
      ...initial,
      resources: initial.resources.map((item) =>
        item.id === "firstvds-main" ? { ...item, paidUntil: "2026-12-21" } : item,
      ),
    };
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/resources/firstvds-main/paid" && init?.method === "POST") {
        return jsonResponse(200, paidState);
      }
      return jsonResponse(200, initial);
    });
    vi.stubGlobal("fetch", fetchMock);
    localStorage.clear();
    window.history.replaceState(null, "", "/links");
    render(<App />);
    await screen.findByRole("heading", { name: "Пульт" });
    fireEvent.click(document.querySelector('[data-link-row="firstvds-main"]')!);
    const dialog = await screen.findByRole("dialog", { name: /firstvds-main/ });
    const paid = within(dialog).getByRole("button", { name: "Оплачено" }) as HTMLButtonElement;
    const edit = within(dialog).getByRole("button", { name: "Изменить" }) as HTMLButtonElement;
    expect(paid.disabled).toBe(false);
    expect(edit.disabled).toBe(false);
    fireEvent.click(paid);
    await waitFor(() =>
      expect(dialog.textContent?.replace(/\u00a0/g, " ")).toContain("Через 33 дня"),
    );
    const row = document.querySelector('[data-link-row="firstvds-main"]');
    expect(row?.textContent?.replace(/\u00a0/g, " ")).toContain("через 33 дня");
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/resources/firstvds-main/paid",
      expect.objectContaining({ method: "POST" }),
    );
  });

  it("неподключённый сервер открывает «Подключить сервер» из «Связей» и не запрашивает ключ сам", async () => {
    const common = {
      price: null,
      currency: null,
      period: null,
      paidUntil: null,
      payment: "manual",
      ownership: "own",
      projectIds: [],
    };
    const data = state({
      projects: [project("p1", "Первый", 0)],
      resources: [
        resource({ ...common, id: "server-1", kind: "server", name: "Сервер", projectIds: ["p1"] }),
        resource({ ...common, id: "domain-1", kind: "domain", name: "taskless.ru", projectIds: ["p1"] }),
      ],
    });
    const installCommand = "curl -fsSL https://pult.example/probe.sh | sh";
    const fetchMock = vi.fn(async (input: string | URL | Request) =>
      String(input) === "/api/resources/server-1/builder-key"
        ? jsonResponse(201, { installCommand })
        : jsonResponse(404, { error: "not_found" }),
    );
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(window, "confirm").mockReturnValue(true);
    renderLinks(data);
    fireEvent.click(document.querySelector('[data-link-row="server-1"]')!);
    const dialog = screen.getByRole("dialog", { name: /Сервер/ });
    expect(within(dialog).getByText("Подключить сервер")).toBeTruthy();
    expect(fetchMock).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: /Получить новую команду/ }));
    expect(await within(dialog).findByText(installCommand)).toBeTruthy();
  });
});

describe("значки вида в «Связях»", () => {
  it("десктоп: значки у имени по видам, AI по isAi/названию и подписи для экранных читалок", () => {
    const data = state({
      projects: [project("p1", "Проект", 0)],
      resources: [
        resource({ id: "srv", name: "srv", projectIds: ["p1"], paidUntil: "2026-12-20" }),
        resource({ id: "dom", name: "dom", kind: "domain", projectIds: ["p1"], paidUntil: "2026-12-20" }),
        resource({
          id: "ai",
          name: "Claude Max 20x",
          kind: "subscription",
          projectIds: ["p1"],
          paidUntil: "2026-12-20",
        }),
        resource({
          id: "cal",
          name: "Figma",
          kind: "subscription",
          projectIds: ["p1"],
          paidUntil: "2026-12-20",
        }),
        resource({
          id: "off",
          name: "Claude Max 5x",
          kind: "subscription",
          isAi: false,
          projectIds: ["p1"],
          paidUntil: "2026-12-20",
        }),
        resource({ id: "bal", name: "bal", kind: "balance", projectIds: ["p1"], paidUntil: "2026-12-20" }),
        resource({ id: "oth", name: "oth", kind: "other", projectIds: ["p1"], paidUntil: "2026-12-20" }),
        resource({
          id: "free",
          name: "free",
          kind: "domain",
          projectIds: [],
          paidUntil: null,
        }),
      ],
    });
    const { container } = renderLinks(data);
    const icon = (id: string) =>
      container
        .querySelector(`[data-link-row="${id}"] .nm .ki svg`)
        ?.getAttribute("data-icon");
    expect(icon("srv")).toBe("server");
    expect(icon("dom")).toBe("globe");
    expect(icon("ai")).toBe("ai");
    expect(icon("cal")).toBe("subscription");
    expect(icon("off")).toBe("subscription");
    expect(icon("bal")).toBe("wallet");
    expect(icon("oth")).toBe("layers");
    expect(
      within(container.querySelector<HTMLElement>('[data-link-row="ai"]')!).getByRole("img", {
        name: "Подписка на ИИ",
      }),
    ).toBeTruthy();
    expect(
      container.querySelector(".tail .rest button .ki svg")?.getAttribute("data-icon"),
    ).toBe("globe");
    const mock = buildLinksMockState("day");
    const model = buildLinksModel(mock, parseStateNow(mock.now));
    expect(model.rows.find((row) => row.id === "Вторая копия Taskless")?.icon).toBe(
      "db-restore",
    );
    expect(model.rows.find((row) => row.id === "Копия Ансамблиста")?.icon).toBe(
      "db-restore",
    );
  });

  it("телефон: значок у имени в колонке и в списке «Без проекта»", () => {
    const data = state({
      projects: [project("p1", "Проект", 0), project("p2", "Второй", 1)],
      resources: [
        resource({ id: "shared", name: "shared", projectIds: ["p1", "p2"] }),
        resource({ id: "free", name: "free", kind: "domain", projectIds: [] }),
      ],
    });
    const { container } = renderLinks(data, true);
    expect(
      container.querySelector(".mcol .ki svg")?.getAttribute("data-icon"),
    ).toBe("server");
    fireEvent.click(screen.getByRole("button", { name: /Без проекта/ }));
    const dialog = screen.getByRole("dialog", { name: /Без проекта/ });
    expect(
      dialog.querySelector(".li span .ki svg")?.getAttribute("data-icon"),
    ).toBe("globe");
  });
});
