// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { App } from "../App";
import { checkSchema, resourceSchema } from "../../contract/index";
import { mockState } from "./mockData";
import { CheckPanelContent, ResourceListPanel } from "./panels";

const normalize = (value: string) => value.replace(/\u00a0/g, " ");

function response(body: unknown): Response {
  return {
    status: 200,
    ok: true,
    json: async () => body,
  } as unknown as Response;
}

function stubState(state: unknown) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => response(state)),
  );
}

async function renderApp() {
  render(<App />);
  await screen.findByRole("heading", { name: "Пульт" });
}

beforeEach(() => {
  localStorage.clear();
  window.history.replaceState(null, "", "/");
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 1440 });
  Object.defineProperty(window, "innerHeight", { configurable: true, value: 900 });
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
  Element.prototype.scrollTo = vi.fn();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  window.history.replaceState(null, "", "/");
});

describe("вид «Календарь»: панели", () => {
  it("панель ручной копии в день события пишет «Вручную, сегодня»", () => {
    const base = mockState("day");
    const state = {
      ...base,
      checks: [
        ...(base.checks ?? []),
        checkSchema.parse({
          id: "manual-today",
          kind: "backup",
          target: "Копия",
          resourceId: null,
          lastSuccessAt: base.now,
          lastErrorAt: null,
          lastError: null,
          manual: true,
        }),
      ],
    };
    render(<CheckPanelContent checkId="manual-today" state={state} />);
    expect(document.body.textContent).toContain("Вручную, сегодня");
    expect(document.body.textContent).not.toContain("0 дней");
  });

  it("список «Без срока»: ресурс-копия получает db-restore, обычный other — layers", () => {
    const other = (id: string) =>
      resourceSchema.parse({
        id,
        kind: "other",
        name: id,
        price: null,
        currency: null,
        period: "month",
        paidUntil: null,
        payment: "manual",
        ownership: "own",
        projectIds: [],
      });
    const checks = [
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
    ];
    render(
      <ResourceListPanel
        resources={[other("copy"), other("plain")]}
        checks={checks}
        onOpen={() => {}}
      />,
    );
    const icon = (name: string) =>
      [...document.querySelectorAll<HTMLElement>(".li")]
        .find((row) => row.textContent?.includes(name))
        ?.querySelector(".ki svg")
        ?.getAttribute("data-icon");
    expect(icon("copy")).toBe("db-restore");
    expect(icon("plain")).toBe("layers");
  });

  it("список «Без срока» показывает значок вида у имени", () => {
    const resource = resourceSchema.parse({
      id: "srv-free",
      kind: "server",
      name: "srv-free",
      price: null,
      currency: null,
      period: "month",
      paidUntil: null,
      payment: "manual",
      ownership: "own",
      projectIds: [],
    });
    render(<ResourceListPanel resources={[resource]} onOpen={() => {}} />);
    expect(
      document.querySelector(".li span .ki svg")?.getAttribute("data-icon"),
    ).toBe("server");
  });
});

describe("вид «Календарь»: значки вида", () => {
  function subscriptionsState() {
    const base = mockState("day");
    return {
      ...base,
      resources: [
        resourceSchema.parse({
          id: "claude",
          kind: "subscription",
          name: "Claude Max 20x",
          price: 200,
          currency: "USD",
          period: "month",
          paidUntil: "2026-11-24",
          payment: "manual",
          ownership: "own",
          projectIds: [],
        }),
        resourceSchema.parse({
          id: "figma",
          kind: "subscription",
          name: "Figma",
          price: 20,
          currency: "USD",
          period: "month",
          paidUntil: "2026-11-25",
          payment: "manual",
          ownership: "own",
          projectIds: [],
        }),
        resourceSchema.parse({
          id: "claude-off",
          kind: "subscription",
          name: "Claude Max 5x",
          isAi: false,
          price: 100,
          currency: "USD",
          period: "month",
          paidUntil: "2026-11-26",
          payment: "manual",
          ownership: "own",
          projectIds: [],
        }),
      ],
      measurements: [],
      checks: [],
      incidents: [],
      paymentLog: [],
    };
  }

  it("десктоп: у имени AI, subscription и уважение isAi=false", async () => {
    stubState(subscriptionsState());
    window.history.replaceState(null, "", "/calendar/2026-11");
    await renderApp();
    const icon = (name: string) =>
      [...document.querySelectorAll<HTMLElement>(".ci")].find((row) =>
        row.querySelector(".nm")?.textContent?.includes(name),
      )?.querySelector(".nm .ki svg")
        ?.getAttribute("data-icon");
    expect(icon("Claude Max 20x")).toBe("ai");
    expect(icon("Figma")).toBe("subscription");
    expect(icon("Claude Max 5x")).toBe("subscription");
  });

  it("«Без срока» на десктопе: ресурс-копия получает db-restore, обычный other — layers", async () => {
    const base = mockState("day");
    const other = (id: string) =>
      resourceSchema.parse({
        id,
        kind: "other",
        name: id,
        price: null,
        currency: null,
        period: "month",
        paidUntil: null,
        payment: "manual",
        ownership: "own",
        projectIds: [],
      });
    const state = {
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
      paymentLog: [],
    };
    stubState(state);
    window.history.replaceState(null, "", "/calendar/2026-11");
    await renderApp();
    const tailIcon = (name: string) =>
      [...document.querySelectorAll<HTMLElement>(".tail .rest button")]
        .find((button) => button.textContent?.includes(name))
        ?.querySelector(".ki svg")
        ?.getAttribute("data-icon");
    expect(tailIcon("copy")).toBe("db-restore");
    expect(tailIcon("plain")).toBe("layers");
  });

  it("телефон: значок у имени в списке по дням", async () => {
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 390 });
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 844 });
    stubState(subscriptionsState());
    window.history.replaceState(null, "", "/calendar/2026-11");
    await renderApp();
    const icon = (name: string) =>
      [...document.querySelectorAll<HTMLElement>(".crs .cr")].find((row) =>
        row.querySelector(".nm")?.textContent?.includes(name),
      )?.querySelector(".nm .ki svg")
        ?.getAttribute("data-icon");
    expect(icon("Claude Max 20x")).toBe("ai");
    expect(icon("Figma")).toBe("subscription");
    expect(icon("Claude Max 5x")).toBe("subscription");
  });
});

describe("вид «Календарь» на десктопе", () => {
  it("показывает месяц, суммы, листает с адресом /calendar/ГГГГ-ММ и возвращается к сегодня", async () => {
    stubState(mockState("day"));
    window.history.replaceState(null, "", "/calendar/2026-11");
    await renderApp();
    expect(screen.getByRole("heading", { name: "Ноябрь 2026" })).toBeTruthy();
    const sum = normalize(document.querySelector(".sum")!.textContent ?? "");
    expect(sum).toContain("Осталось");
    expect(sum).toContain("8 389 ₽");
    expect(sum).toContain("$200");
    expect(sum).toContain("без цены 2");
    expect(screen.queryByRole("button", { name: "Сегодня" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Следующий месяц" }));
    await waitFor(() => expect(window.location.pathname).toBe("/calendar/2026-12"));
    expect(screen.getByRole("heading", { name: "Декабрь 2026" })).toBeTruthy();
    const decSum = normalize(document.querySelector(".sum")!.textContent ?? "");
    expect(decSum).toContain("За месяц");
    expect(decSum).toContain("33 029 ₽");
    expect(decSum).toContain("$300");
    expect(decSum).toContain("11 €");
    expect(decSum).toContain("без цены 3");

    fireEvent.click(screen.getByRole("button", { name: "Сегодня" }));
    await waitFor(() => expect(window.location.pathname).toBe("/calendar"));
    expect(screen.getByRole("heading", { name: "Ноябрь 2026" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Прошлый месяц" }));
    await waitFor(() => expect(window.location.pathname).toBe("/calendar/2026-10"));
    expect(screen.getByRole("heading", { name: "Октябрь 2026" })).toBeTruthy();
  });

  it("возврат по истории берёт месяц из адреса", async () => {
    stubState(mockState("day"));
    window.history.replaceState(null, "", "/calendar/2026-11");
    await renderApp();
    fireEvent.click(screen.getByRole("button", { name: "Следующий месяц" }));
    await waitFor(() => expect(window.location.pathname).toBe("/calendar/2026-12"));
    expect(screen.getByRole("heading", { name: "Декабрь 2026" })).toBeTruthy();
    window.history.replaceState(null, "", "/calendar/2026-10");
    window.dispatchEvent(new PopStateEvent("popstate"));
    await waitFor(() =>
      expect(screen.getByRole("heading", { name: "Октябрь 2026" })).toBeTruthy(),
    );
  });

  it("в оплате лежат цена и «через 3 дня» (переключаются наведением и фокусом), клик открывает панель", async () => {
    stubState(mockState("day"));
    window.history.replaceState(null, "", "/calendar/2026-11");
    await renderApp();
    const item = screen
      .getAllByRole("button", { name: /firstvds-main/ })
      .find((button) => button.querySelector(".wh"))!;
    expect(item).toBeTruthy();
    const parts = [...item.querySelectorAll(".wh > span")].map((span) =>
      normalize(span.textContent ?? ""),
    );
    expect(parts).toEqual(["2 989 ₽", "через 3 дня"]);
    expect(item.tabIndex).toBe(0);

    fireEvent.click(item);
    const dialog = await screen.findByRole("dialog", { name: /firstvds-main/ });
    expect(dialog.textContent).toContain("Через 3 дня");
    expect(dialog.textContent).toContain("21 ноября, суббота");
    expect(normalize(dialog.textContent ?? "")).toContain("2 989 ₽ в месяц");
    fireEvent.click(screen.getByRole("button", { name: "Закрыть" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("клик по оплате открывает общую панель с рабочими «Оплачено» и «Изменить»", async () => {
    stubState(mockState("day"));
    window.history.replaceState(null, "", "/calendar/2026-11");
    await renderApp();
    const item = screen
      .getAllByRole("button", { name: /firstvds-main/ })
      .find((button) => button.querySelector(".wh"))!;
    fireEvent.click(item);
    const dialog = await screen.findByRole("dialog", { name: /firstvds-main/ });
    const buttons = [...dialog.querySelectorAll<HTMLButtonElement>(".btns button")];
    expect(buttons.map((button) => normalize(button.textContent ?? "").trim())).toEqual([
      "Оплатить",
      "Оплачено",
      "Изменить",
      "Убрать",
    ]);
    expect(buttons.map((button) => button.disabled)).toEqual([true, false, false, false]);
  });

  it("баланс-прогноз пунктиром и не повторяется в следующем месяце", async () => {
    stubState(mockState("day"));
    window.history.replaceState(null, "", "/calendar/2026-11");
    await renderApp();
    const forecast = screen.getByRole("button", { name: /Timeweb Cloud/ });
    expect(forecast.className).toContain("fc");
    expect(forecast.textContent).toContain("прогноз");

    fireEvent.click(screen.getByRole("button", { name: "Следующий месяц" }));
    await waitFor(() => expect(window.location.pathname).toBe("/calendar/2026-12"));
    expect(screen.queryByRole("button", { name: /Timeweb Cloud/ })).toBeNull();
  });
});

describe("вид «Календарь» на телефоне", () => {
  beforeEach(() => {
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 390 });
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 844 });
  });

  it("маленький месяц с метками, список по дням, «Без срока» и прокрутка к дню", async () => {
    stubState(mockState("day"));
    window.history.replaceState(null, "", "/calendar/2026-11");
    await renderApp();
    expect(document.querySelector(".mini")).toBeTruthy();
    const day24 = document.querySelector<HTMLButtonElement>('.mini .md[aria-label*="24"]');
    expect(day24).toBeTruthy();
    expect(normalize(day24!.getAttribute("aria-label") ?? "")).toContain("24 ноября, записей 1");
    expect(day24!.querySelectorAll("em i")).toHaveLength(1);

    const day27 = document.querySelector<HTMLButtonElement>('.mini .md[aria-label*="27"]');
    expect(day27).toBeTruthy();
    fireEvent.click(day27!);
    const row27 = [...document.querySelectorAll<HTMLElement>(".crs .cr")].find((row) =>
      row.textContent?.includes("proxyness-zrh"),
    );
    expect(row27).toBeTruthy();
    expect(row27!.getAttribute("data-day")).toBeTruthy();
    expect(document.activeElement).toBe(row27);

    const list = document.querySelector(".crs")!.textContent ?? "";
    expect(normalize(list)).toContain("13 часов не отвечал");
    expect(normalize(list)).toContain("через 3 дня");
    expect(normalize(list)).toContain("2 989 ₽");
    expect(normalize(document.querySelector(".crs .band")!.textContent ?? "")).toContain("18 ноября");
    expect(document.querySelector(".tail .more")!.textContent).toContain("Без срока");

    const item = screen
      .getAllByRole("button", { name: /firstvds-main/ })
      .find((button) => normalize(button.textContent ?? "").includes("2 989"))!;
    fireEvent.click(item);
    expect(await screen.findByRole("dialog", { name: /firstvds-main/ })).toBeTruthy();
  });

  it("много оплат в один день: дата стоит один раз, каждая оплата своей строкой", async () => {
    stubState(mockState("many"));
    window.history.replaceState(null, "", "/calendar/2026-12");
    await renderApp();
    const rows = [...document.querySelectorAll<HTMLElement>(".crs .cr")].filter((row) =>
      ["backup-store", "mail-box", "Почта"].some((name) => row.textContent?.includes(name)),
    );
    expect(rows.map((row) => row.querySelector(".nm")?.textContent)).toEqual([
      "backup-store",
      "mail-box",
      "Почта",
    ]);
    expect(rows[0]!.querySelector(".dd")?.textContent).toContain("14");
    expect(rows[1]!.querySelector(".dd")?.textContent).toBe("");
    expect(rows[2]!.querySelector(".dd")?.textContent).toBe("");
  });

  it("«Оплат нет» не показывается рядом с просроченной строкой", async () => {
    const base = mockState("day");
    const source = base.resources.find((resource) => resource.id === "firstvds-main")!;
    const overdue = {
      ...source,
      id: "overdue",
      name: "overdue",
      price: 100,
      currency: "RUB" as const,
      period: "month" as const,
      paidUntil: "2026-11-10",
      paymentDay: 10,
      payment: "manual" as const,
      balance: null,
    };
    stubState({
      ...base,
      resources: [overdue],
      measurements: [],
      checks: [],
      incidents: [],
      paymentLog: [],
      now: "2026-11-18T07:00:00.000Z",
    });
    window.history.replaceState(null, "", "/calendar/2026-11");
    await renderApp();
    const list = normalize(document.querySelector(".crs")!.textContent ?? "");
    expect(list).toContain("просрочено");
    expect(list).not.toContain("Оплат нет");
  });

  it("просрочка с прошлого месяца остаётся в списке текущего месяца на телефоне", async () => {
    const base = mockState("day");
    const source = base.resources.find((resource) => resource.id === "firstvds-main")!;
    const overdue = {
      ...source,
      id: "overdue",
      name: "overdue",
      price: 100,
      currency: "RUB" as const,
      period: "month" as const,
      paidUntil: "2026-10-15",
      paymentDay: 15,
      payment: "manual" as const,
      balance: null,
    };
    stubState({
      ...base,
      resources: [overdue],
      measurements: [],
      checks: [],
      incidents: [],
      paymentLog: [],
      now: "2026-11-18T07:00:00.000Z",
    });
    window.history.replaceState(null, "", "/calendar/2026-11");
    await renderApp();
    const list = normalize(document.querySelector(".crs")!.textContent ?? "");
    expect(list).toContain("просрочено 34 дня");
    expect(list).not.toContain("Оплат нет");
  });

  it("пустой месяц показывает «Оплат нет» и не падает без ресурсов", async () => {
    stubState(mockState("empty"));
    window.history.replaceState(null, "", "/calendar/2026-11");
    await renderApp();
    expect(document.querySelector(".crs")!.textContent).toContain("Оплат нет");
    expect(document.querySelector(".tail")?.textContent ?? "").not.toContain("Без срока");
  });
});

describe("панель ресурса из календаря", () => {
  it("у задизейбленных кнопок .pill есть disabled-стиль без hover-подмены", () => {
    const css = readFileSync(resolve(process.cwd(), "src/web/style.css"), "utf8").replace(
      /\/\*[\s\S]*?\*\//g,
      "",
    );
    const rule = /\[data-board\]\s+\.pill:disabled\s*\{([^}]*)\}/.exec(css);
    expect(rule).toBeTruthy();
    const opacity = /opacity\s*:\s*([\d.]+)/.exec(rule![1]!);
    expect(opacity).toBeTruthy();
    expect(Number(opacity![1])).toBeLessThan(1);
    expect(css).toMatch(/\[data-board\]\s+\.pill:not\(:disabled\):hover\s*\{/);
  });

});


describe("вид «Календарь»: общая панель ресурса", () => {
  it("клик по дню открывает панель с «Оплачено» и «Изменить»; после оплаты новый срок в панели и в виде", async () => {
    const initial = mockState("day");
    const paidState = {
      ...initial,
      resources: initial.resources.map((resource) =>
        resource.id === "proxyness-zrh" ? { ...resource, paidUntil: "2026-12-27" } : resource,
      ),
    };
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/resources/proxyness-zrh/paid" && init?.method === "POST") {
        return response(paidState);
      }
      return response(initial);
    });
    vi.stubGlobal("fetch", fetchMock);
    localStorage.clear();
    window.history.replaceState(null, "", "/calendar/2026-11");
    await renderApp();
    const item = screen
      .getAllByRole("button", { name: /proxyness-zrh/ })
      .find((button) => button.classList.contains("ci"))!;
    expect(item).toBeTruthy();
    fireEvent.click(item);
    const dialog = await screen.findByRole("dialog", { name: /proxyness-zrh/ });
    const paid = [...dialog.querySelectorAll<HTMLButtonElement>(".btns button")].find(
      (button) => button.textContent?.trim() === "Оплачено",
    )!;
    const edit = [...dialog.querySelectorAll<HTMLButtonElement>(".btns button")].find(
      (button) => button.textContent?.trim() === "Изменить",
    )!;
    expect(paid.disabled).toBe(false);
    expect(edit.disabled).toBe(false);
    expect(normalize(dialog.textContent ?? "")).toContain("27 ноября");
    fireEvent.click(paid);
    await waitFor(() =>
      expect(normalize(dialog.textContent ?? "")).toContain("27 декабря"),
    );
    expect(document.querySelector('.cgrid .ci[data-k="proxyness-zrh"]')).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Следующий месяц" }));
    await waitFor(() => expect(window.location.pathname).toBe("/calendar/2026-12"));
    await waitFor(() =>
      expect(document.querySelector('.cgrid .ci[data-k="proxyness-zrh"]')).not.toBeNull(),
    );
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/resources/proxyness-zrh/paid",
      expect.objectContaining({ method: "POST" }),
    );
  });
});
