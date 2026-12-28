// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { StrictMode, useSyncExternalStore } from "react";
import { resourceSchema, settingsSchema } from "../../contract/index";
import { App } from "../App";
import { PanelHost, PanelProvider, usePanels } from "../panels";
import { PultContext } from "../pultContext";
import { PultStateController, type PultStateResponse } from "../state";
import { mockState } from "../dates/mockData";
import { ResourcesView } from "./ResourcesView";
import { buildResourcesModel } from "./model";
import { I18nProvider } from "../i18n";

function jsonResponse(status: number, body: unknown): Response {
  return {
    status,
    ok: status >= 200 && status < 300,
    json: async () => body,
  } as unknown as Response;
}

function emptyResponse(status: number): Response {
  return {
    status,
    ok: status >= 200 && status < 300,
    json: async () => {
      throw new Error("no body");
    },
  } as unknown as Response;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function baseState(overrides: Partial<PultStateResponse> = {}): PultStateResponse {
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
      alerts: {
        payment: true,
        server: true,
        site: true,
        backup: true,
        disk: true,
        modelLimit: true,
      },
      showForeign: true,
      locale: "ru",
    }),
    now: "2026-11-18T07:00:00.000Z",
    ...overrides,
  };
}

function resource(overrides: Record<string, unknown> = {}) {
  return resourceSchema.parse({
    id: "srv",
    kind: "server",
    name: "srv",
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

function renderResources(
  state: PultStateResponse,
  fetchImpl?: (input: string, init?: RequestInit) => Promise<Response>,
  strict = false,
  offlineSince: number | null = null,
  locale: "ru" | "en" = "ru",
) {
  const controller = new PultStateController({
    fetchImpl: fetchImpl ?? (async () => jsonResponse(200, state)),
    document: null,
    now: () => Date.parse(state.now),
  });
  controller.replaceState(state);
  let panelsApi: ReturnType<typeof usePanels> | null = null;
  function Body() {
    const panels = usePanels();
    panelsApi = panels;
    const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
    const current = snapshot.data ?? state;
    return (
      <PultContext.Provider
        value={{
          state: current,
          controller,
          phone: false,
          motion: true,
          setMotion: () => {},
          openPanel: panels.openPanel,
          closePanel: panels.closePanel,
        }}
      >
        <div className="scroll main all">
          <ResourcesView
            state={current}
            phone={false}
            offlineSince={offlineSince}
            onBack={() => {}}
          />
        </div>
        <PanelHost />
      </PultContext.Provider>
    );
  }
  const tree = (
    <I18nProvider locale={locale}>
      <PanelProvider phone={false}>
        <div data-board className="board desktop">
          <div className="host">
            <Body />
          </div>
        </div>
      </PanelProvider>
    </I18nProvider>
  );
  const result = render(strict ? <StrictMode>{tree}</StrictMode> : tree);
  return { ...result, controller, getPanels: () => panelsApi! };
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
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  window.history.replaceState(null, "", "/");
});

describe("модель вида «Ресурсы»", () => {
  it("группирует по видам, сортирует по сроку, считает суммы из totals и без цены", () => {
    const state = mockState("many");
    const model = buildResourcesModel(state, "", new Date(state.now));
    expect(model.visible).toHaveLength(34);
    expect(model.groups.map((group) => [group.title, group.items.length])).toEqual([
      ["Серверы", 15],
      ["Домены", 6],
      ["Подписки", 9],
      ["Балансы", 4],
    ]);
    expect(model.groups[0]!.items[0]!.resource.name).toBe("firstvds-main");
    expect(model.groups[0]!.items[0]!.dueText).toBe("через 3\u00a0дня");
    expect(model.groups[0]!.items[0]!.dateText).toBe("21\u00a0ноября, суббота");
    expect(model.amounts).toEqual([
      { currency: "RUB", value: 36239 },
      { currency: "USD", value: 324 },
      { currency: "EUR", value: 20 },
    ]);
    expect(model.totals.withoutPrice).toBe(13);
    // Чужие в суммы не входят и при выключенном показе пропадают из списка.
    const hiddenForeign = buildResourcesModel(
      { ...state, settings: { ...state.settings, showForeign: false } },
      "",
      new Date(state.now),
    );
    expect(hiddenForeign.visible).toHaveLength(31);
    expect(hiddenForeign.amounts).toEqual(model.amounts);
  });

  it("«В месяц» делит годовую цену на 12 и не берёт разовые", () => {
    const state = baseState({
      resources: [
        resource({
          id: "yearly",
          name: "yearly",
          kind: "domain",
          price: 1200,
          currency: "RUB",
          period: "year",
          paidUntil: "2027-01-02",
        }),
        resource({
          id: "monthly",
          name: "monthly",
          price: 500,
          currency: "RUB",
          period: "month",
          paidUntil: "2026-12-01",
        }),
        resource({
          id: "once",
          name: "once",
          price: 900,
          currency: "RUB",
          period: "none",
        }),
      ],
    });
    const model = buildResourcesModel(state, "", new Date(state.now));
    expect(model.amounts).toEqual([{ currency: "RUB", value: 600 }]);
    expect(model.totals.withoutPrice).toBe(0);
  });

  it("ищет по имени, хостеру и проекту, не зависит от регистра и пробелов", () => {
    const state = baseState({
      projects: [
        { id: "ans", name: "Ансамблист", order: 0 },
        { id: "tl", name: "Taskless", order: 1 },
      ],
      resources: [
        resource({ id: "one", name: "firstvds-main", hoster: "FirstVDS", projectIds: ["ans"] }),
        resource({ id: "two", name: "taskless.ru", kind: "domain", hoster: "RU-CENTER", projectIds: ["tl"] }),
        resource({ id: "three", name: "Kimi Code", kind: "subscription", hoster: "Подписка" }),
      ],
    });
    const names = (query: string) =>
      buildResourcesModel(state, query, new Date(state.now)).groups.flatMap((group) =>
        group.items.map((item) => item.resource.name),
      );
    expect(names("  FIRST ")).toEqual(["firstvds-main"]);
    expect(names("ru-center")).toEqual(["taskless.ru"]);
    expect(names("ансамбл")).toEqual(["firstvds-main"]);
    expect(names("нет такого")).toEqual([]);
  });

  it("без срока показывает «чужой», «без оплаты» или «без срока»", () => {
    const state = baseState({
      resources: [
        resource({ id: "alien", name: "alien", ownership: "other" }),
        resource({ id: "free", name: "free", period: "none" }),
        resource({ id: "none", name: "none" }),
      ],
    });
    const items = buildResourcesModel(state, "", new Date(state.now)).groups[0]!.items;
    const caption = (name: string) => items.find((item) => item.resource.name === name)!.caption;
    expect(caption("alien")).toBe("чужой");
    expect(caption("free")).toBe("без оплаты");
    expect(caption("none")).toBe("без срока");
  });
});

describe("вид «Ресурсы»: список, поиск и панель", () => {
  it("длинное имя ресурса обрезается по CSS и не распирает строку списка на 390px", () => {
    const longName = "очень-длинное-имя-ресурса-из-40-знаков";
    const state = baseState({
      resources: [resource({ id: "long", name: longName, ownership: "own" })],
    });
    renderResources(state);
    expect(screen.getByRole("button", { name: new RegExp(longName) })).toBeTruthy();
    const css = readFileSync(resolve(process.cwd(), "src/web/style.css"), "utf8").replace(
      /\/\*[\s\S]*?\*\//g,
      "",
    );
    const nameRule = /\[data-board\]\s+\.li>span:first-child\s*\{([^}]*)\}/.exec(css);
    expect(nameRule).toBeTruthy();
    expect(nameRule![1]).toMatch(/min-width\s*:\s*0/);
    expect(nameRule![1]).toMatch(/overflow\s*:\s*hidden/);
    expect(nameRule![1]).toMatch(/text-overflow\s*:\s*ellipsis/);
    expect(nameRule![1]).toMatch(/white-space\s*:\s*nowrap/);
    expect(css).toMatch(/\[data-board\]\s+\.li\s*\{[^}]*min-width\s*:\s*0/);
  });

  it("CSS: на телефоне «Добавить» прижата к правому краю шапки", () => {
    const css = readFileSync(resolve(process.cwd(), "src/web/style.css"), "utf8").replace(
      /\/\*[\s\S]*?\*\//g,
      "",
    );
    expect(css).toMatch(/\.phone\s+\.all\s+\.top\s+\.pill\{[^}]*margin-left\s*:\s*auto/);
  });

  it("показывает шапку, поиск, суммы по валютам и отдельно без цены", () => {
    const state = mockState("many");
    const { container } = renderResources(state);
    expect(container.querySelector("header.top h1")?.textContent).toBe("Ресурсы 34");
    expect(screen.getByRole("button", { name: "Назад" })).toBeTruthy();
    expect(screen.getByRole("button", { name: /Добавить/ })).toBeTruthy();
    expect(screen.getByLabelText("Найти ресурс")).toBeTruthy();
    const sum = container.querySelector(".sum")?.textContent?.replace(/\u00a0/g, " ");
    expect(sum).toContain("В месяц");
    expect(sum).toContain("36 239 ₽");
    expect(sum).toContain("$324");
    expect(sum).toContain("20 €");
    expect(sum).toContain("без цены 13");
    expect([...container.querySelectorAll(".groups h2")].map((h) => h.textContent)).toEqual([
      "Серверы 15",
      "Домены 6",
      "Подписки 9",
      "Балансы 4",
    ]);
  });

  it("на странице «Ресурсы» видно «Нет связи с ЧЧ:ММ»", () => {
    const state = baseState({ resources: [resource({ id: "srv-1", name: "Мой сервер" })] });
    renderResources(state, undefined, false, Date.parse("2026-11-18T09:40:00.000Z"));
    expect(screen.getByRole("status").textContent).toBe("Нет связи с 12:40");
  });

  it("«Назад» возвращает в прежний вид, а из прямой ссылки — в «Сроки»", async () => {
    const data = baseState({
      resources: [
        resource({
          id: "srv-1",
          name: "Мой сервер",
          price: 100,
          currency: "RUB",
          period: "month",
          paidUntil: "2026-12-01",
        }),
      ],
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string) => {
        if (String(input) === "/api/state") return jsonResponse(200, data);
        return jsonResponse(404, { error: "not_found" });
      }),
    );

    window.history.replaceState(null, "", "/links");
    render(<App />);
    expect(await screen.findByRole("heading", { name: "Пульт" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Ресурсы/ }));
    await waitFor(() => expect(window.location.pathname).toBe("/resources"));
    expect(await screen.findByRole("heading", { name: /Ресурсы/ })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Назад" }));
    await waitFor(() => expect(window.location.pathname).toBe("/links"));
    cleanup();

    localStorage.setItem("pult.view", "links");
    window.history.replaceState(null, "", "/resources");
    render(<App />);
    expect(await screen.findByRole("heading", { name: /Ресурсы/ })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Назад" }));
    await waitFor(() => expect(window.location.pathname).toBe("/"));
  });

  it("поиск фильтрует группы по имени, хостеру и проекту; пустой результат говорит об этом", () => {
    const state = baseState({
      projects: [{ id: "ans", name: "Ансамблист", order: 0 }],
      resources: [
        resource({ id: "firstvds-main", name: "firstvds-main", hoster: "FirstVDS", projectIds: ["ans"] }),
        resource({ id: "other", name: "other", hoster: "Hostkey" }),
      ],
    });
    const { container } = renderResources(state);
    const input = screen.getByLabelText("Найти ресурс") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "FirstVDS" } });
    expect(container.querySelectorAll(".li")).toHaveLength(1);
    expect(container.querySelector(".li")?.textContent).toContain("firstvds-main");
    expect(container.querySelector(".li")?.textContent).toContain("без срока");
    fireEvent.change(input, { target: { value: "Ансамблист" } });
    expect(container.querySelectorAll(".li")).toHaveLength(1);
    expect(container.textContent).toContain("firstvds-main");
    fireEvent.change(input, { target: { value: "нет такого" } });
    expect(container.querySelectorAll(".li")).toHaveLength(0);
    expect(container.querySelector(".none")?.textContent).toBe("Ничего не нашлось");
  });

  it("клик по ресурсу открывает панель поверх, после закрытия список и прокрутка на месте", async () => {
    const state = baseState({
      resources: [resource({ id: "srv-1", name: "Мой сервер", price: 100, currency: "RUB", period: "month" })],
    });
    const { container } = renderResources(state);
    const scroll = container.querySelector(".scroll") as HTMLElement;
    scroll.scrollTop = 120;
    fireEvent.click(container.querySelector(".li")!);
    const dialog = await screen.findByRole("dialog", { name: /Мой сервер/ });
    expect(within(dialog).getByRole("button", { name: "Изменить" })).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Закрыть" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(container.querySelector(".li")?.textContent).toContain("Мой сервер");
    expect(scroll.scrollTop).toBe(120);
  });
});

describe("добавление ресурса", () => {
  it("«Добавить» открывает ту же форму с пустыми полями; обязательны только вид и имя", async () => {
    let current = baseState();
    const posts: Array<Record<string, unknown>> = [];
    const pending = deferred<Response>();
    const fetchMock = vi.fn(async (input: string, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/state") return jsonResponse(200, current);
      if (url === "/api/resources" && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        posts.push(body);
        const created = resource({
          id: "new-server",
          kind: body.kind,
          name: body.name,
        });
        current = { ...current, resources: [created] };
        return pending.promise;
      }
      return jsonResponse(404, { error: "not_found" });
    });
    vi.stubGlobal("fetch", fetchMock);
    const { controller } = renderResources(current, fetchMock);

    fireEvent.click(screen.getByRole("button", { name: /Добавить/ }));
    const dialog = await screen.findByRole("dialog", { name: "Добавить ресурс" });
    expect((within(dialog).getByLabelText("Название") as HTMLInputElement).value).toBe("");
    expect((within(dialog).getByLabelText("Вид") as HTMLSelectElement).value).toBe("server");
    expect((within(dialog).getByLabelText("Цена") as HTMLInputElement).value).toBe("");

    // Без имени запрос не уходит.
    fireEvent.click(within(dialog).getByRole("button", { name: "Сохранить" }));
    expect(await within(dialog).findByRole("alert")).toBeTruthy();
    expect(posts).toHaveLength(0);

    fireEvent.change(within(dialog).getByLabelText("Название"), {
      target: { value: "Новый сервер" },
    });
    const save = within(dialog).getByRole("button", { name: "Сохранить" });
    const form = dialog.querySelector("#resource-edit-form")!;
    // Двойное нажатие/повторная отправка: второй вызов не создаёт второй ресурс.
    fireEvent.click(save);
    fireEvent.submit(form);
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]).toEqual({ kind: "server", name: "Новый сервер" });

    pending.resolve(jsonResponse(201, { id: "new-server", kind: "server", name: "Новый сервер" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(controller.getSnapshot().data?.resources.map((item) => item.name)).toEqual([
      "Новый сервер",
    ]);
    expect(screen.getByRole("button", { name: /Новый сервер/ })).toBeTruthy();
    expect(document.body.textContent).toContain("Ресурсы 1");
    expect(document.body.textContent).toContain("без цены 1");
  });

  it("в StrictMode первый клик «Сохранить» на нетронутой форме показывает ошибку валидации", async () => {
    const current = baseState();
    const fetchMock = vi.fn(async (input: string, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/state") return jsonResponse(200, current);
      if (url === "/api/resources" && init?.method === "POST") {
        return jsonResponse(201, {});
      }
      return jsonResponse(404, { error: "not_found" });
    });
    vi.stubGlobal("fetch", fetchMock);
    renderResources(current, fetchMock, true);

    fireEvent.click(screen.getByRole("button", { name: /Добавить/ }));
    const dialog = await screen.findByRole("dialog", { name: "Добавить ресурс" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Сохранить" }));
    expect(await within(dialog).findByText("Укажите название")).toBeTruthy();
    expect(
      fetchMock.mock.calls.filter(
        ([input, init]) => String(input) === "/api/resources" && init?.method === "POST",
      ),
    ).toHaveLength(0);
  });

  it("после успешного POST со сбоем перечитывания повторное «Сохранить» не создаёт дубликат", async () => {
    let current = baseState();
    const posts: Array<Record<string, unknown>> = [];
    let stateGets = 0;
    let failState = true;
    const fetchMock = vi.fn(async (input: string, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/state") {
        stateGets += 1;
        if (failState) return jsonResponse(500, { error: "boom" });
        return jsonResponse(200, current);
      }
      if (url === "/api/resources" && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        posts.push(body);
        const created = resource({
          id: "new-server",
          kind: body.kind,
          name: body.name,
        });
        current = { ...current, resources: [created] };
        return jsonResponse(201, created);
      }
      return jsonResponse(404, { error: "not_found" });
    });
    vi.stubGlobal("fetch", fetchMock);
    const { controller } = renderResources(current, fetchMock);

    fireEvent.click(screen.getByRole("button", { name: /Добавить/ }));
    const dialog = await screen.findByRole("dialog", { name: "Добавить ресурс" });
    fireEvent.change(within(dialog).getByLabelText("Название"), {
      target: { value: "Новый сервер" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Сохранить" }));
    await waitFor(() => {
      expect(within(dialog).getByRole("alert").textContent).toContain(
        "не удалось обновить данные",
      );
    });
    expect(posts).toHaveLength(1);
    expect(stateGets).toBe(1);

    // Повторное нажатие после сбоя перечитывания: только GET /api/state,
    // без второго POST.
    fireEvent.click(within(dialog).getByRole("button", { name: "Сохранить" }));
    await waitFor(() => expect(stateGets).toBe(2));
    expect(posts).toHaveLength(1);
    expect(within(dialog).getByRole("alert").textContent).toContain("уже добавлен");

    failState = false;
    fireEvent.click(within(dialog).getByRole("button", { name: "Сохранить" }));
    await waitFor(() => expect(stateGets).toBe(3));
    expect(posts).toHaveLength(1);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(controller.getSnapshot().data?.resources.map((item) => item.name)).toEqual([
      "Новый сервер",
    ]);
  });

  it("ответ на создание потерян: повтор перечитывает состояние, находит ресурс и не шлёт второй POST", async () => {
    let current = baseState();
    const posts: Array<Record<string, unknown>> = [];
    let stateGets = 0;
    const fetchMock = vi.fn(async (input: string, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/state") {
        stateGets += 1;
        return jsonResponse(200, current);
      }
      if (url === "/api/resources" && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        posts.push(body);
        const created = resource({
          id: "new-server",
          kind: body.kind,
          name: body.name,
        });
        current = { ...current, resources: [created] };
        throw new TypeError("Failed to fetch");
      }
      return jsonResponse(404, { error: "not_found" });
    });
    vi.stubGlobal("fetch", fetchMock);
    const { controller } = renderResources(current, fetchMock);

    fireEvent.click(screen.getByRole("button", { name: /Добавить/ }));
    const dialog = await screen.findByRole("dialog", { name: "Добавить ресурс" });
    fireEvent.change(within(dialog).getByLabelText("Название"), {
      target: { value: "Новый сервер" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Сохранить" }));
    await waitFor(() => {
      expect(within(dialog).getByRole("alert").textContent).toContain(
        "Не знаем, добавился ли ресурс. Нажмите ещё раз, мы проверим.",
      );
    });
    expect(posts).toHaveLength(1);
    expect(stateGets).toBe(0);

    fireEvent.click(within(dialog).getByRole("button", { name: "Сохранить" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(stateGets).toBe(1);
    expect(posts).toHaveLength(1);
    expect(controller.getSnapshot().data?.resources.map((item) => item.name)).toEqual([
      "Новый сервер",
    ]);
  });

  it("504 после создания: повтор перечитывает состояние, находит ресурс и не шлёт второй POST", async () => {
    let current = baseState();
    const posts: Array<Record<string, unknown>> = [];
    let stateGets = 0;
    const fetchMock = vi.fn(async (input: string, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/state") {
        stateGets += 1;
        return jsonResponse(200, current);
      }
      if (url === "/api/resources" && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        posts.push(body);
        const created = resource({
          id: "new-server",
          kind: body.kind,
          name: body.name,
        });
        current = { ...current, resources: [created] };
        return jsonResponse(504, { error: "bad_gateway" });
      }
      return jsonResponse(404, { error: "not_found" });
    });
    vi.stubGlobal("fetch", fetchMock);
    const { controller } = renderResources(current, fetchMock);

    fireEvent.click(screen.getByRole("button", { name: /Добавить/ }));
    const dialog = await screen.findByRole("dialog", { name: "Добавить ресурс" });
    fireEvent.change(within(dialog).getByLabelText("Название"), {
      target: { value: "Новый сервер" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Сохранить" }));
    await waitFor(() => {
      expect(within(dialog).getByRole("alert").textContent).toContain(
        "Не знаем, добавился ли ресурс. Нажмите ещё раз, мы проверим.",
      );
    });
    expect(posts).toHaveLength(1);
    expect(stateGets).toBe(0);

    fireEvent.click(within(dialog).getByRole("button", { name: "Сохранить" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(stateGets).toBe(1);
    expect(posts).toHaveLength(1);
    expect(controller.getSnapshot().data?.resources.map((item) => item.name)).toEqual([
      "Новый сервер",
    ]);
  });

  it("ответ на создание потерян, ресурса нет: повтор перечитывает состояние и шлёт POST снова", async () => {
    let current = baseState();
    const posts: Array<Record<string, unknown>> = [];
    let stateGets = 0;
    let postLost = true;
    const fetchMock = vi.fn(async (input: string, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/state") {
        stateGets += 1;
        return jsonResponse(200, current);
      }
      if (url === "/api/resources" && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        posts.push(body);
        if (postLost) {
          postLost = false;
          throw new TypeError("Failed to fetch");
        }
        const created = resource({
          id: "new-server",
          kind: body.kind,
          name: body.name,
        });
        current = { ...current, resources: [created] };
        return jsonResponse(201, created);
      }
      return jsonResponse(404, { error: "not_found" });
    });
    vi.stubGlobal("fetch", fetchMock);
    const { controller } = renderResources(current, fetchMock);

    fireEvent.click(screen.getByRole("button", { name: /Добавить/ }));
    const dialog = await screen.findByRole("dialog", { name: "Добавить ресурс" });
    fireEvent.change(within(dialog).getByLabelText("Название"), {
      target: { value: "Новый сервер" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Сохранить" }));
    await waitFor(() => {
      expect(within(dialog).getByRole("alert").textContent).toContain(
        "Не знаем, добавился ли ресурс. Нажмите ещё раз, мы проверим.",
      );
    });
    expect(posts).toHaveLength(1);

    fireEvent.click(within(dialog).getByRole("button", { name: "Сохранить" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(stateGets).toBe(2);
    expect(posts).toHaveLength(2);
    expect(controller.getSnapshot().data?.resources.map((item) => item.name)).toEqual([
      "Новый сервер",
    ]);
  });

  it("ответ на создание потерян и перечитать не удалось: повтор не шлёт второй POST", async () => {
    const current = baseState();
    const posts: Array<Record<string, unknown>> = [];
    let stateGets = 0;
    const fetchMock = vi.fn(async (input: string, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/state") {
        stateGets += 1;
        return jsonResponse(500, { error: "boom" });
      }
      if (url === "/api/resources" && init?.method === "POST") {
        posts.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        throw new TypeError("Failed to fetch");
      }
      return jsonResponse(404, { error: "not_found" });
    });
    vi.stubGlobal("fetch", fetchMock);
    renderResources(current, fetchMock);

    fireEvent.click(screen.getByRole("button", { name: /Добавить/ }));
    const dialog = await screen.findByRole("dialog", { name: "Добавить ресурс" });
    fireEvent.change(within(dialog).getByLabelText("Название"), {
      target: { value: "Новый сервер" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Сохранить" }));
    await waitFor(() => {
      expect(within(dialog).getByRole("alert").textContent).toContain(
        "Не знаем, добавился ли ресурс. Нажмите ещё раз, мы проверим.",
      );
    });
    expect(posts).toHaveLength(1);

    fireEvent.click(within(dialog).getByRole("button", { name: "Сохранить" }));
    await waitFor(() => expect(stateGets).toBe(1));
    expect(within(dialog).getByRole("alert").textContent).toContain("Не удалось проверить");
    expect(posts).toHaveLength(1);
  });
});

describe("подключение сервера", () => {
  it("показывает раздел своему серверу без замеров при любых имени/цене/сроке; после замера раздел исчезает", async () => {
    const server = resource({
      id: "my-server",
      name: "Мой сервер",
      hoster: "FirstVDS",
      price: 5000,
      currency: "RUB",
      period: "month",
      paidUntil: "2026-12-01",
    });
    const initial = baseState({ resources: [server] });
    let current = initial;
    const fetchMock = vi.fn(async (input: string, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/state") return jsonResponse(200, current);
      if (url === "/api/resources/my-server/builder-key" && init?.method === "POST") {
        return jsonResponse(201, { installCommand: "curl -fsSL https://pult.test/probe.sh | sh -s -- https://pult.test tok" });
      }
      return jsonResponse(404, { error: "not_found" });
    });
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(window, "confirm").mockReturnValue(true);
    const { container } = renderResources(initial, fetchMock);

    fireEvent.click(container.querySelector(".li")!);
    const dialog = await screen.findByRole("dialog", { name: /Мой сервер/ });
    expect(within(dialog).getByText("Подключить сервер")).toBeTruthy();
    expect(fetchMock).not.toHaveBeenCalledWith(
      expect.stringContaining("/builder-key"),
      expect.anything(),
    );
    fireEvent.click(within(dialog).getByRole("button", { name: /Получить новую команду/ }));
    const command = "curl -fsSL https://pult.test/probe.sh | sh -s -- https://pult.test tok";
    expect(await within(dialog).findByText(command)).toBeTruthy();
    expect(within(dialog).getByText(/Ключ виден один раз/)).toBeTruthy();

    // Переключатель контейнеров выключен по умолчанию; --docker только при включении.
    const toggle = within(dialog).getByRole("switch", { name: "Считать контейнеры" });
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(within(dialog).getByText("Даёт сборщику права уровня root на этом сервере")).toBeTruthy();
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    expect(within(dialog).getByText(`${command} --docker`)).toBeTruthy();
    fireEvent.click(toggle);
    expect(within(dialog).getByText(command)).toBeTruthy();

    // Первый замер приходит опросом: раздел исчезает, показатели появляются без перезагрузки.
    current = {
      ...initial,
      measurements: [
        {
          id: "m-1",
          resourceId: "my-server",
          measuredAt: "2026-11-18T06:59:00.000Z",
          cpuPercent: 3,
          memoryUsedGb: 1,
          memoryTotalGb: 2,
          diskPercent: 20,
          containers: 2,
          startedAt: "2026-11-01T00:00:00.000Z",
          rebootPending: false,
        },
      ],
    };
    await waitFor(
      () => {
        expect(within(dialog).queryByText("Подключить сервер")).toBeNull();
        expect(within(dialog).getByText("Нагрузка")).toBeTruthy();
      },
      { timeout: 3500 },
    );
  });

  it("медленный ответ состояния не перебивается следующим опросом: замер появляется", async () => {
    const server = resource({ id: "my-server", name: "Мой сервер" });
    const initial = baseState({ resources: [server] });
    const answers: Array<(value: Response) => void> = [];
    const fetchMock = vi.fn(async (input: string, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/state") {
        return new Promise<Response>((resolve) => {
          answers.push(resolve);
        });
      }
      if (url === "/api/resources/my-server/builder-key" && init?.method === "POST") {
        return jsonResponse(201, { installCommand: "curl -fsSL https://pult.test/probe.sh | sh" });
      }
      return jsonResponse(404, { error: "not_found" });
    });
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(window, "confirm").mockReturnValue(true);
    const { container } = renderResources(initial, fetchMock);

    fireEvent.click(container.querySelector(".li")!);
    const dialog = await screen.findByRole("dialog", { name: /Мой сервер/ });
    fireEvent.click(within(dialog).getByRole("button", { name: /Получить новую команду/ }));
    await within(dialog).findByText("curl -fsSL https://pult.test/probe.sh | sh");
    await waitFor(() => expect(answers).toHaveLength(1), { timeout: 2500 });

    // Проходит ещё один интервал опроса, а первый запрос всё ещё в пути.
    await new Promise((resolve) => setTimeout(resolve, 1800));
    expect(answers).toHaveLength(1);

    answers[0]!(
      jsonResponse(200, {
        ...initial,
        measurements: [
          {
            id: "m-1",
            resourceId: "my-server",
            measuredAt: "2026-11-18T06:59:00.000Z",
            cpuPercent: 3,
            memoryUsedGb: 1,
            memoryTotalGb: 2,
            diskPercent: 20,
            containers: null,
            startedAt: null,
            rebootPending: false,
          },
        ],
      }),
    );
    await waitFor(() => expect(within(dialog).queryByText("Подключить сервер")).toBeNull());
    expect(within(dialog).getByText("Нагрузка")).toBeTruthy();
  }, 10_000);

  it("повторное открытие ключ не показывает; новый ключ предупреждает и просит подтверждение", async () => {
    const server = resource({ id: "srv-1", name: "Сервер 1" });
    const initial = baseState({ resources: [server] });
    let keyCalls = 0;
    const fetchMock = vi.fn(async (input: string, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/state") return jsonResponse(200, initial);
      if (url === "/api/resources/srv-1/builder-key" && init?.method === "POST") {
        keyCalls += 1;
        return jsonResponse(201, {
          installCommand: `curl -fsSL https://pult.test/probe.sh | sh -s -- https://pult.test key-${keyCalls}`,
        });
      }
      return jsonResponse(404, { error: "not_found" });
    });
    vi.stubGlobal("fetch", fetchMock);
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    const { container } = renderResources(initial, fetchMock);

    fireEvent.click(container.querySelector(".li")!);
    let dialog = await screen.findByRole("dialog", { name: /Сервер 1/ });
    expect(within(dialog).getByText(/новая отключит прежнюю/)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: /Получить новую команду/ }));
    expect(await within(dialog).findByText(/key-1/)).toBeTruthy();
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(confirm.mock.calls[0]![0]).toContain("Новый ключ отменяет старый");

    fireEvent.click(within(dialog).getByRole("button", { name: "Закрыть" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    fireEvent.click(container.querySelector(".li")!);
    dialog = await screen.findByRole("dialog", { name: /Сервер 1/ });
    expect(within(dialog).queryByText(/key-1/)).toBeNull();
    expect(keyCalls).toBe(1);
    expect(within(dialog).getByRole("button", { name: /Получить новую команду/ })).toBeTruthy();

    confirm.mockReturnValueOnce(false);
    fireEvent.click(within(dialog).getByRole("button", { name: /Получить новую команду/ }));
    await waitFor(() => expect(confirm).toHaveBeenCalledTimes(2));
    expect(keyCalls).toBe(1);

    confirm.mockReturnValueOnce(true);
    fireEvent.click(within(dialog).getByRole("button", { name: /Получить новую команду/ }));
    expect(await within(dialog).findByText(/key-2/)).toBeTruthy();
    expect(keyCalls).toBe(2);
  });
});

describe("удаление ресурса", () => {
  it("без подтверждения запрос не уходит; подтверждение называет проекты; после удаления ресурса нет во всех видах и суммах", async () => {
    const projects = [
      { id: "ans", name: "Ансамблист", order: 0 },
      { id: "px", name: "Управление Proxyness", order: 1 },
    ];
    const doomed = resource({
      id: "doomed",
      name: "Удаляемый",
      price: 100,
      currency: "RUB",
      period: "month",
      paidUntil: "2026-11-21",
      projectIds: ["ans", "px"],
    });
    const keeper = resource({
      id: "keeper",
      name: "Остаётся",
      price: 50,
      currency: "RUB",
      period: "month",
      paidUntil: "2026-11-25",
    });
    let current = baseState({ resources: [doomed, keeper], projects });
    let deletes = 0;
    const fetchMock = vi.fn(async (input: string, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/state") return jsonResponse(200, current);
      if (url === "/api/resources/doomed" && init?.method === "DELETE") {
        deletes += 1;
        current = { ...current, resources: current.resources.filter((item) => item.id !== "doomed") };
        return emptyResponse(204);
      }
      return jsonResponse(404, { error: "not_found" });
    });
    vi.stubGlobal("fetch", fetchMock);
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    window.history.replaceState(null, "", "/resources");
    render(<App />);
    expect(await screen.findByRole("heading", { name: /Ресурсы/ })).toBeTruthy();
    expect(await screen.findByRole("button", { name: /Удаляемый/ })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /Удаляемый/ }));
    let dialog = await screen.findByRole("dialog", { name: /Удаляемый/ });
    fireEvent.click(within(dialog).getByRole("button", { name: "Убрать" }));
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(String(confirm.mock.calls[0]![0])).toContain("Ансамблист");
    expect(String(confirm.mock.calls[0]![0])).toContain("Управление Proxyness");
    expect(deletes).toBe(0);
    expect(screen.getByRole("dialog", { name: /Удаляемый/ })).toBeTruthy();

    confirm.mockReturnValue(true);
    fireEvent.click(within(dialog).getByRole("button", { name: "Убрать" }));
    await waitFor(() => expect(deletes).toBe(1));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.queryByRole("button", { name: /Удаляемый/ })).toBeNull();
    expect(screen.getByRole("button", { name: /Остаётся/ })).toBeTruthy();
    const sum = document.querySelector(".sum")?.textContent?.replace(/\u00a0/g, " ");
    expect(sum).toContain("50 ₽");
    expect(sum).not.toContain("150 ₽");
    expect(sum).toContain("без цены 0");

    // Назад в «Сроки», затем «Связи» и «Календарь»: удалённого ресурса нет нигде.
    fireEvent.click(screen.getByRole("button", { name: "Назад" }));
    await waitFor(() => expect(window.location.pathname).toBe("/"));
    expect(document.body.textContent).not.toContain("Удаляемый");
    expect(document.body.textContent).toContain("Остаётся");

    fireEvent.click(screen.getByRole("button", { name: "Связи" }));
    await waitFor(() => expect(window.location.pathname).toBe("/links"));
    expect(document.body.textContent).not.toContain("Удаляемый");
    expect(document.body.textContent).toContain("Остаётся");

    fireEvent.click(screen.getByRole("button", { name: "Календарь" }));
    await waitFor(() => expect(window.location.pathname).toBe("/calendar"));
    expect(document.body.textContent).not.toContain("Удаляемый");
    expect(document.body.textContent).toContain("Остаётся");
  });

  it("пока DELETE в полёте, «Изменить» и «Оплачено» заблокированы и не открывают правку", async () => {
    const doomed = resource({
      id: "doomed",
      name: "Удаляемый",
      price: 100,
      currency: "RUB",
      period: "month",
      paidUntil: "2026-11-21",
    });
    let current = baseState({ resources: [doomed] });
    const pending = deferred<Response>();
    let deletes = 0;
    const fetchMock = vi.fn(async (input: string, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/state") return jsonResponse(200, current);
      if (url === "/api/resources/doomed" && init?.method === "DELETE") {
        deletes += 1;
        return pending.promise;
      }
      return jsonResponse(404, { error: "not_found" });
    });
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(window, "confirm").mockReturnValue(true);
    window.history.replaceState(null, "", "/resources");
    render(<App />);
    expect(await screen.findByRole("button", { name: /Удаляемый/ })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Удаляемый/ }));
    const dialog = await screen.findByRole("dialog", { name: /Удаляемый/ });
    const paid = within(dialog).getByRole("button", { name: "Оплачено" }) as HTMLButtonElement;
    const edit = within(dialog).getByRole("button", { name: "Изменить" }) as HTMLButtonElement;
    const remove = within(dialog).getByRole("button", { name: "Убрать" }) as HTMLButtonElement;

    fireEvent.click(remove);
    await waitFor(() => expect(deletes).toBe(1));
    expect(edit.disabled).toBe(true);
    expect(paid.disabled).toBe(true);
    expect(remove.disabled).toBe(true);
    fireEvent.click(edit);
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    expect(screen.queryByRole("dialog", { name: /Изменить/ })).toBeNull();

    current = { ...current, resources: [] };
    pending.resolve(emptyResponse(204));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });
});

describe("правки после потерянного создания", () => {
  it("повтор после потерянного создания шлёт PATCH с новой ценой и не шлёт второй POST", async () => {
    let current = baseState();
    const posts: Array<Record<string, unknown>> = [];
    const patches: Array<Record<string, unknown>> = [];
    const fetchMock = vi.fn(async (input: string, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/state") return jsonResponse(200, current);
      if (url === "/api/resources" && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        posts.push(body);
        const created = resource({
          id: "new-server",
          kind: body.kind,
          name: body.name,
          price: body.price ?? null,
          currency: body.currency ?? null,
          period: body.period ?? null,
        });
        current = { ...current, resources: [created] };
        throw new TypeError("Failed to fetch");
      }
      if (url === "/api/resources/new-server" && init?.method === "PATCH") {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        patches.push(body);
        const old = current.resources.find((item) => item.id === "new-server")!;
        const updated = resource({ ...old, ...body });
        current = { ...current, resources: [updated] };
        return jsonResponse(200, updated);
      }
      return jsonResponse(404, { error: "not_found" });
    });
    vi.stubGlobal("fetch", fetchMock);
    const { controller } = renderResources(current, fetchMock);

    fireEvent.click(screen.getByRole("button", { name: /Добавить/ }));
    const dialog = await screen.findByRole("dialog", { name: "Добавить ресурс" });
    fireEvent.change(within(dialog).getByLabelText("Название"), {
      target: { value: "Новый сервер" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "₽" }));
    fireEvent.change(within(dialog).getByLabelText("Цена"), { target: { value: "100" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Сохранить" }));
    await waitFor(() => {
      expect(within(dialog).getByRole("alert").textContent).toContain(
        "Не знаем, добавился ли ресурс. Нажмите ещё раз, мы проверим.",
      );
    });
    expect(posts).toHaveLength(1);

    fireEvent.change(within(dialog).getByLabelText("Цена"), { target: { value: "200" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Сохранить" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(posts).toHaveLength(1);
    expect(patches).toHaveLength(1);
    expect(patches[0]).toMatchObject({ price: 200 });
    await waitFor(() => {
      expect(controller.getSnapshot().data?.resources[0]?.price).toBe(200);
    });
  });
});


function cyrillicInResources(root: ParentNode): string[] {
  const bad: string[] = [];
  const text = root.textContent ?? "";
  if (/[а-яё]/i.test(text)) bad.push(`text: ${text}`);
  for (const element of root.querySelectorAll("[aria-label], [title], [placeholder]")) {
    for (const attr of ["aria-label", "title", "placeholder"]) {
      const value = element.getAttribute(attr);
      if (value && /[а-яё]/i.test(value)) bad.push(`${attr}: ${value}`);
    }
  }
  return bad;
}

describe("английский язык: список и модель ресурсов", () => {
  it("английская модель: группы, подписи, сроки и даты", () => {
    const base = baseState();
    const state = baseState({
      settings: { ...base.settings, locale: "en" },
      resources: [
        resource({
          id: "srv",
          name: "prod",
          price: 100,
          currency: "RUB",
          period: "month",
          paidUntil: "2026-11-21",
        }),
        resource({ id: "alien", name: "alien", ownership: "other" }),
        resource({ id: "free", name: "free", period: "none" }),
        resource({ id: "none", name: "none" }),
      ],
    });
    const model = buildResourcesModel(state, "", new Date(state.now), "en");
    expect(model.groups.map((group) => [group.title, group.items.length])).toEqual([
      ["Servers", 4],
    ]);
    const items = model.groups[0]!.items;
    const byName = (name: string) => items.find((item) => item.resource.name === name)!;
    expect(byName("prod").dueText).toBe("in 3 days");
    expect(byName("prod").dateText).toBe("November 21, Saturday");
    expect(byName("alien").caption).toBe("not yours");
    expect(byName("free").caption).toBe("no payment");
    expect(byName("none").caption).toBe("no due date");
  });

  it("список ресурсов на английском без русских букв", () => {
    const base = baseState();
    const state = baseState({
      settings: { ...base.settings, locale: "en" },
      projects: [{ id: "p", name: "Taskless", order: 0 }],
      resources: [
        resource({
          id: "srv",
          name: "prod-server",
          hoster: "Hetzner",
          projectIds: ["p"],
        }),
      ],
    });
    const { container } = renderResources(
      state,
      undefined,
      false,
      Date.parse("2026-11-18T09:40:00.000Z"),
      "en",
    );
    expect(container.querySelector("header.top h1")?.textContent).toBe("Resources 1");
    expect(screen.getByRole("button", { name: "Back" })).toBeTruthy();
    expect(screen.getByRole("button", { name: /Add/ })).toBeTruthy();
    const search = screen.getByLabelText("Search resources") as HTMLInputElement;
    expect(search.placeholder).toBe("Search");
    expect(screen.getByRole("status").textContent).toBe("No connection since 12:40");
    const sum = container.querySelector(".sum")?.textContent?.replace(/\u00a0/g, " ");
    expect(sum).toContain("Monthly");
    expect(sum).toContain("no price 1");
    expect(container.querySelector(".groups h2")?.textContent).toBe("Servers 1");
    expect(container.querySelector(".li")?.textContent).toContain("no due date");
    expect(cyrillicInResources(container)).toEqual([]);

    fireEvent.change(search, { target: { value: "nothing" } });
    expect(container.querySelector(".none")?.textContent).toBe("Nothing found");
    expect(cyrillicInResources(container)).toEqual([]);
  });
});

describe("значки вида в «Ресурсах»", () => {
  it("один значок у заголовка группы, в строках значков нет; у «Подписок» всегда subscription", () => {
    const state = baseState({
      resources: [
        resource({ id: "srv", name: "Сервер", kind: "server" }),
        resource({ id: "dom", name: "taskless.ru", kind: "domain" }),
        resource({ id: "claude", name: "Claude Max 20x", kind: "subscription" }),
        resource({ id: "bal", name: "Баланс", kind: "balance" }),
        resource({ id: "oth", name: "Прочее", kind: "other" }),
      ],
    });
    const { container } = renderResources(state);
    const icons = [...container.querySelectorAll(".groups h2 .kh .ki svg")].map((svg) =>
      svg.getAttribute("data-icon"),
    );
    expect(icons).toEqual(["server", "globe", "subscription", "wallet", "layers"]);
    expect(container.querySelectorAll(".groups .li .ki")).toHaveLength(0);
    expect(
      within(container.querySelector<HTMLElement>(".groups h2")!).getByRole("img", {
        name: "Сервер",
      }),
    ).toBeTruthy();
  });

  it("подпись значка группы на английском", () => {
    const state = baseState({
      settings: {
        ...baseState().settings,
        locale: "en",
      },
      resources: [resource({ id: "dom", name: "example.com", kind: "domain" })],
    });
    const { container } = renderResources(state, undefined, false, null, "en");
    expect(
      within(container.querySelector<HTMLElement>(".groups h2")!).getByRole("img", {
        name: "Domain",
      }),
    ).toBeTruthy();
  });
});
