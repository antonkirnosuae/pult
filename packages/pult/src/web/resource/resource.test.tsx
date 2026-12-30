// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import {
  PanelHost,
  PanelProvider,
  usePanels,
} from "../panels";
import { PultStateController, type PultStateResponse } from "../state";
import {
  ResourcePanelContent,
  openResourceCreatePanel,
  openResourceEditPanel,
  openResourcePanel,
} from "./index";
import { formatMoney } from "./derive";
import { I18nProvider } from "../i18n";
import { resourceFixtureState } from "./fixture";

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

function fixture(overrides: Partial<PultStateResponse> = {}): PultStateResponse {
  return { ...resourceFixtureState("server"), ...overrides };
}

function makeController(state: PultStateResponse, fetchImpl?: (input: string, init?: RequestInit) => Promise<Response>) {
  const controller = new PultStateController({
    fetchImpl: fetchImpl ?? (async () => response(200, state)),
    document: null,
    now: () => Date.parse(state.now),
  });
  controller.replaceState(state);
  return controller;
}

function PanelHostFixture({
  controller,
  phone = false,
  onReady,
}: {
  controller: PultStateController;
  phone?: boolean;
  onReady?: (env: { openPanel: ReturnType<typeof usePanels>["openPanel"]; closePanel: ReturnType<typeof usePanels>["closePanel"] }) => void;
}) {
  const panels = usePanels();
  if (onReady) onReady({ openPanel: panels.openPanel, closePanel: panels.closePanel });
  return (
    <>
      <div className={`scroll main time ${phone ? "" : "compact"}`}>
        <ResourcePanelContent
          resourceId="firstvds-main"
          controller={controller}
          phone={phone}
          openPanel={panels.openPanel}
          closePanel={panels.closePanel}
        />
      </div>
      <PanelHost />
    </>
  );
}

function renderPanel(
  state: PultStateResponse,
  options: {
    phone?: boolean;
    fetchImpl?: (input: string, init?: RequestInit) => Promise<Response>;
    locale?: "ru" | "en";
  } = {},
) {
  const controller = makeController(state, options.fetchImpl);
  const phone = options.phone ?? false;
  let panelsApi: ReturnType<typeof usePanels> | null = null;
  const result = render(
    <I18nProvider locale={options.locale ?? "ru"}>
      <PanelProvider phone={phone}>
        <div data-board className={`board ${phone ? "phone" : "desktop"}`}>
          <div className="host">
            <PanelHostFixture
              controller={controller}
              phone={phone}
              onReady={(api) => {
                panelsApi = { ...api } as ReturnType<typeof usePanels>;
              }}
            />
          </div>
        </div>
      </PanelProvider>
    </I18nProvider>,
  );
  return { ...result, controller, phone, getPanels: () => panelsApi! };
}

function openResource(panels: { openPanel: ReturnType<typeof usePanels>["openPanel"]; closePanel: ReturnType<typeof usePanels>["closePanel"] }, controller: PultStateController, phone = false) {
  const state = controller.getSnapshot().data!;
  openResourcePanel(
    { controller, phone, openPanel: panels.openPanel, closePanel: panels.closePanel, initialState: state },
    state.resources[0]!.id,
  );
}

function openEdit(panels: { openPanel: ReturnType<typeof usePanels>["openPanel"]; closePanel: ReturnType<typeof usePanels>["closePanel"] }, controller: PultStateController, phone = false) {
  const state = controller.getSnapshot().data!;
  openResourceEditPanel(
    { controller, phone, openPanel: panels.openPanel, closePanel: panels.closePanel, initialState: state },
    state.resources[0]!.id,
  );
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
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  window.history.replaceState(null, "", "/");
});

describe("просмотр ресурса", () => {
  it("показывает срок, цену, что держится, живые показатели и время замера, происшествие", () => {
    renderPanel(fixture());
    const text = (document.body.textContent ?? "").replace(/\u00a0/g, " ");
    expect(text).toContain("Через 3 дня");
    expect(text).toContain("21 ноября, суббота");
    expect(text).toContain("2 989 ₽ в месяц");
    expect(text).toContain("Без него встанут");
    expect(text).toContain("Ансамблист");
    expect(text).toContain("Управление Proxyness");
    expect(text).toContain("smurov.com");
    expect(text).toContain("Tacet");
    expect(text).toContain("Ещё здесь ночная копия AlexGPT.");
    expect(text).toContain("Нагрузка");
    expect(text).toContain("замер в 10:00");
    expect(text).toContain("Диск");
    expect(text).toContain("86 %");
    expect(text).toContain("Память");
    expect(text).toContain("5,7 из 11,6 ГБ");
    expect(text).toContain("Процессор");
    expect(text).toContain("4 %");
    expect(text).toContain("Внутри");
    expect(text).toContain("17 контейнеров");
    expect(text).toContain("8 ядер, 12 ГБ, диск 120 ГБ");
    expect(text).toContain("Свободно 17 ГБ");
    expect(text).toContain("Работает с");
    expect(text).toContain("16 ноября, 21:28");
    expect(text).toContain("Последние 30 дней");
    expect(text).toContain("16 ноября не отвечал 13 часов, работы у хостера.");
  });

  it("старый замер без ядер и диска показывает прежние «11,6 ГБ памяти» и «Свободно 14 %»", () => {
    renderPanel(resourceFixtureState("old-server"));
    const text = (document.body.textContent ?? "").replace(/\u00a0/g, " ");
    expect(text).toContain("11,6 ГБ памяти");
    expect(text).toContain("Свободно 14 %");
    expect(text).not.toContain("ядер");
    expect(text).not.toContain("диск 120");
  });

  it("«ядро» склоняется: 1 ядро, 2 ядра, 8 ядер; свободный диск в гигабайтах", () => {
    const measurement = resourceFixtureState("server").measurements[0]!;
    const renderWith = (patch: Record<string, unknown>) => {
      const view = renderPanel(
        fixture({ measurements: [{ ...measurement, ...patch }] }),
      );
      const text = (document.body.textContent ?? "").replace(/\u00a0/g, " ");
      view.unmount();
      return text;
    };
    expect(renderWith({ cpuCount: 1 })).toContain("1 ядро, 12 ГБ, диск 120 ГБ");
    expect(renderWith({ cpuCount: 2 })).toContain("2 ядра, 12 ГБ, диск 120 ГБ");
    expect(renderWith({ cpuCount: 8 })).toContain("8 ядер, 12 ГБ, диск 120 ГБ");
    expect(renderWith({ diskFreeGb: 17.4 })).toContain("Свободно 17 ГБ");
  });

  it("чего-то из новых полей нет — пропускается только эта часть", () => {
    const measurement = resourceFixtureState("server").measurements[0]!;
    const renderWith = (patch: Record<string, unknown>) => {
      const view = renderPanel(
        fixture({ measurements: [{ ...measurement, ...patch }] }),
      );
      const text = (document.body.textContent ?? "").replace(/\u00a0/g, " ");
      view.unmount();
      return text;
    };
    const noCpu = renderWith({ cpuCount: null });
    expect(noCpu).toContain("11,6 ГБ памяти, диск 120 ГБ");
    expect(noCpu).not.toContain("ядер");
    const noDisk = renderWith({ diskTotalGb: null });
    expect(noDisk).toContain("8 ядер, 11,6 ГБ памяти");
    expect(noDisk).not.toContain("8 ядер, 12 ГБ");
    expect(noDisk).not.toContain("диск 120");
    expect(noDisk).toContain("Свободно 17 ГБ");
    const noMemory = renderWith({ memoryTotalGb: 0 });
    expect(noMemory).toContain("8 ядер, диск 120 ГБ");
    const noFree = renderWith({ diskFreeGb: null });
    expect(noFree).toContain("Свободно 14 %");
    expect(noFree).not.toContain("Свободно 17 ГБ");
  });

  it("замер с disks: null после 91 % не показывает «Диск 0 %», а последнее известное приглушено", () => {
    const base = fixture();
    const current = base.measurements[0]!;
    const prior = {
      ...current,
      id: "m-prior",
      measuredAt: "2026-11-18T06:50:00.000Z",
      diskPercent: 91,
      diskTotalGb: 100,
      diskFreeGb: 9,
      disks: [{ mount: "/", totalGb: 100, freeGb: 9, percent: 91 }],
    };
    const latestNull = {
      ...current,
      id: "m-latest-null",
      measuredAt: "2026-11-18T06:59:00.000Z",
      diskPercent: 0,
      diskTotalGb: null,
      diskFreeGb: null,
      disks: null,
    };
    const staleView = renderPanel(fixture({ measurements: [prior, latestNull] }));
    const staleText = (document.body.textContent ?? "").replace(/\u00a0/g, " ");
    expect(staleText).not.toContain("Диск 0");
    expect(staleText).not.toMatch(/(^|\s)0\s*%/);
    expect(staleText).toContain("91 %");
    expect(staleText).toContain("последнее известное");
    expect(document.querySelector(".meter.dim")).toBeTruthy();
    staleView.unmount();

    const latestPercentNull = {
      ...current,
      id: "m-latest-percent-null",
      measuredAt: "2026-11-18T06:59:00.000Z",
      diskPercent: 0,
      diskTotalGb: null,
      diskFreeGb: null,
      disks: [{ mount: "/", totalGb: 100, freeGb: null, percent: null }],
    };
    const nullPercentView = renderPanel(fixture({ measurements: [prior, latestPercentNull] }));
    const nullPercentText = (document.body.textContent ?? "").replace(/\u00a0/g, " ");
    expect(nullPercentText).not.toContain("Диск 0");
    expect(nullPercentText).toContain("91 %");
    expect(document.querySelector(".meter.dim")).toBeTruthy();
    nullPercentView.unmount();

    const unknown = renderPanel(fixture({ measurements: [latestNull] }));
    const unknownText = (document.body.textContent ?? "").replace(/\u00a0/g, " ");
    expect(unknownText).toContain("нет данных");
    expect(unknownText).not.toContain("Диск 0");
    expect(unknownText).not.toContain("Свободно 100");
    expect(document.querySelector(".meter.dim")).toBeTruthy();
    unknown.unmount();
  });

  it("показателя нет — его строки нет, а не ноль", () => {
    const state = fixture({ measurements: [] });
    const first = renderPanel(state);
    const text = document.body.textContent ?? "";
    expect(text).not.toContain("Нагрузка");
    expect(text).not.toContain("Диск");
    expect(text).not.toContain("0 %");
    first.unmount();

    const withNullContainers = fixture({
      measurements: [{ ...fixture().measurements[0]!, containers: null }],
    });
    renderPanel(withNullContainers);
    const textWithContainers = document.body.textContent ?? "";
    expect(textWithContainers).toContain("Нагрузка");
    expect(textWithContainers).not.toContain("Внутри");
    expect(textWithContainers).not.toContain("Контейнеры");
    expect(textWithContainers).not.toContain("0 контейнеров");
  });

  it("сломанный сервер показывает «Не отвечает» и что легло вместе с ним, без нагрузки", () => {
    renderPanel(resourceFixtureState("bad-server"));
    const text = (document.body.textContent ?? "").replace(/\u00a0/g, " ");
    expect(text).toContain("Не отвечает");
    expect(text).toContain("с 08:28, уже 1 ч 32 мин");
    expect(text).toContain("Легли вместе с ним");
    expect(text).not.toContain("Нагрузка");
    expect(text).not.toContain("Работает с");
  });

  it("ссылка в кабинет, проверки и лимит видны, если они есть", () => {
    const state = fixture({
      resources: [
        {
          ...fixture().resources[0]!,
          consoleUrl: "https://panel.example/resources/1",
          ownership: "other",
        },
      ],
      checks: [
        {
          id: "chk-site",
          kind: "site",
          target: "https://taskless.ru",
          resourceId: "firstvds-main",
          lastSuccessAt: "2026-11-18T06:50:00.000Z",
          lastErrorAt: "2026-11-18T06:58:00.000Z",
          lastError: "502 Bad Gateway",
          manual: false,
          certificateExpiresAt: "2027-02-15T00:00:00.000Z",
        },
        {
          id: "chk-unit",
          kind: "unit",
          target: "docker.service",
          resourceId: "firstvds-main",
          lastSuccessAt: "2026-11-18T06:59:00.000Z",
          lastErrorAt: "2026-11-18T06:55:00.000Z",
          lastError: "failed: docker.service",
          manual: false,
        },
      ],
      modelLimits: [
        {
          resourceId: "firstvds-main",
          window: "5 часов",
          fraction: 0.41,
          resetsAt: "2026-11-18T11:30:00.000Z",
          measuredAt: "2026-11-18T06:59:00.000Z",
        },
      ],
    });
    renderPanel(state);
    const link = screen.getByRole("link", { name: /Оплатить/ });
    expect(link.getAttribute("href")).toBe("https://panel.example/resources/1");
    expect(screen.queryByRole("note")).toBeNull();
    const text = (document.body.textContent ?? "").replace(/\u00a0/g, " ");
    expect(text).toContain("Проверки");
    expect(text).toContain("502 Bad Gateway");
    expect(text).toContain("Служба");
    expect(text).toContain("docker.service");
    expect(text).toContain("failed: docker.service");
    expect(text).toContain("Лимит");
    expect(text).toContain("41 %");
  });

  it("лимит модели старше суток или со сброшенным окном показывает «нет свежих данных»", () => {
    const freshLimit = {
      resourceId: "firstvds-main",
      window: "5 часов",
      fraction: 0.41,
      resetsAt: "2026-11-18T11:30:00.000Z",
      measuredAt: "2026-11-18T06:59:00.000Z",
    };
    const fresh = renderPanel(fixture({ modelLimits: [freshLimit] }));
    const freshText = (document.body.textContent ?? "").replace(/\u00a0/g, " ");
    expect(freshText).toContain("Лимит");
    expect(freshText).toContain("41 %");
    fresh.unmount();

    const stale = renderPanel(
      fixture({
        modelLimits: [{ ...freshLimit, measuredAt: "2026-11-16T06:59:00.000Z" }],
      }),
    );
    const staleText = (document.body.textContent ?? "").replace(/\u00a0/g, " ");
    expect(staleText).toContain("Лимит");
    expect(staleText).toContain("нет свежих данных");
    expect(staleText).not.toContain("41 %");
    stale.unmount();

    renderPanel(
      fixture({
        modelLimits: [{ ...freshLimit, resetsAt: "2026-11-18T06:00:00.000Z" }],
      }),
    );
    const resetText = (document.body.textContent ?? "").replace(/\u00a0/g, " ");
    expect(resetText).toContain("нет свежих данных");
    expect(resetText).not.toContain("41 %");
  });

  it("formatMoney округляет до копеек и не ставит пробелы в дробной части", () => {
    expect(formatMoney(19.99 + 9.99, "USD")).toBe("$29,98");
    expect(formatMoney(5.5, "EUR")).toBe("5,50\u00a0€");
    expect(formatMoney(2989, "RUB")).toBe("2\u00a0989\u00a0₽");
    expect(formatMoney(1000, "RUB")).toBe("1\u00a0000\u00a0₽");
  });

  it("без consoleUrl «Оплатить» неактивна и объясняет, что указать ссылку", () => {
    const state = fixture({
      resources: [{ ...fixture().resources[0]!, consoleUrl: null }],
    });
    renderPanel(state);
    const pay = screen.getByRole("button", { name: /Оплатить/ }) as HTMLButtonElement;
    expect(pay.disabled).toBe(true);
    expect(screen.getByRole("note").textContent).toContain("Ссылка в кабинет не указана");
  });

  it("breaksWithout с точкой с запятой и смешанными разделителями совпадает с видами", () => {
    const withBreaks = (breaksWithout: string) =>
      fixture({
        resources: [
          { ...fixture().resources[0]!, projectIds: [], breaksWithout },
        ],
      });
    const semicolon = renderPanel(withBreaks("Ансамблист; Tacet"));
    expect(
      [...semicolon.container.querySelectorAll(".holds li")].map((li) => li.textContent),
    ).toEqual(["Ансамблист", "Tacet"]);
    semicolon.unmount();
    const mixed = renderPanel(withBreaks("A, B\nC"));
    expect(
      [...mixed.container.querySelectorAll(".holds li")].map((li) => li.textContent),
    ).toEqual(["A", "B", "C"]);
  });

  it("без срока и периода вместо «Оплачено» просит указать их", () => {
    const noDue = fixture({
      resources: [{ ...fixture().resources[0]!, paidUntil: null }],
    });
    const first = renderPanel(noDue);
    expect(screen.queryByRole("button", { name: /Оплачено/ })).toBeNull();
    expect(screen.getByRole("button", { name: "Указать срок" })).toBeTruthy();
    first.unmount();

    const noPeriod = fixture({
      resources: [{ ...fixture().resources[0]!, period: null }],
    });
    renderPanel(noPeriod);
    expect(screen.queryByRole("button", { name: /Оплачено/ })).toBeNull();
    expect(screen.getByRole("button", { name: "Указать период" })).toBeTruthy();
  });

  it("для баланса нет «Оплачено» и не просят период: срок считается от остатка", () => {
    const state = fixture({
      resources: [
        {
          ...fixture().resources[0]!,
          kind: "balance",
          period: "month",
          balance: {
            amount: 4450,
            dailySpend: 20,
            recordedAt: "2026-11-18T07:00:00.000Z",
            source: "manual",
          },
        },
      ],
    });
    renderPanel(state);
    expect(screen.queryByRole("button", { name: /Оплачено/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "Указать период" })).toBeNull();
    expect(screen.getByRole("button", { name: "Изменить" })).toBeTruthy();
  });

  it("для чужого ресурса нет «Оплачено» и не просят период", () => {
    const withPeriod = fixture({
      resources: [{ ...fixture().resources[0]!, ownership: "other", period: "month" }],
    });
    const first = renderPanel(withPeriod);
    expect(screen.queryByRole("button", { name: /Оплачено/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "Указать период" })).toBeNull();
    expect(screen.getByRole("button", { name: "Изменить" })).toBeTruthy();
    first.unmount();

    const withoutPeriod = fixture({
      resources: [{ ...fixture().resources[0]!, ownership: "other", period: null }],
    });
    renderPanel(withoutPeriod);
    expect(screen.queryByRole("button", { name: "Указать период" })).toBeNull();
    expect(screen.getByRole("button", { name: "Изменить" })).toBeTruthy();
  });

  it("backup-происшествие не считается падением ресурса и не прячет нагрузку", () => {
    const base = fixture();
    const active = renderPanel({
      ...base,
      incidents: [
        {
          id: "inc-backup-active",
          kind: "backup",
          title: "Копия не проходит",
          resourceId: "firstvds-main",
          startedAt: "2026-11-17T05:00:00.000Z",
          endedAt: null,
        },
      ],
    });
    expect(screen.queryByText("Не отвечает")).toBeNull();
    expect(screen.getByText("Нагрузка")).toBeTruthy();
    active.unmount();

    renderPanel({
      ...base,
      incidents: [
        {
          id: "inc-backup-past",
          kind: "backup",
          title: "Копия не проходила",
          resourceId: "firstvds-main",
          startedAt: "2026-11-16T05:00:00.000Z",
          endedAt: "2026-11-16T06:00:00.000Z",
        },
      ],
    });
    expect(screen.queryByText(/Последние 30/)).toBeNull();
    expect(screen.getByText("Нагрузка")).toBeTruthy();
  });

  it("подпись панели ресурса показывает хостера, место и «чужой»", () => {
    const state = fixture({
      resources: [{ ...fixture().resources[0]!, ownership: "other" }],
    });
    const { controller, getPanels } = renderPanelWithEnv(state);
    act(() => openResource(getPanels(), controller));
    expect(screen.getByText("FirstVDS, Москва, чужой")).toBeTruthy();
  });
});

describe("«Оплачено»", () => {
  it("два быстрых нажатия шлют один запрос; после ответа виден новый срок", async () => {
    const base = fixture();
    const paidState = fixture({
      resources: [{ ...base.resources[0]!, paidUntil: "2026-12-21" }],
    });
    const pending = deferred<Response>();
    const posts: Array<{ url: string; body: unknown }> = [];
    const fetchImpl = vi.fn(async (input: string, init?: RequestInit) => {
      if (input === "/api/resources/firstvds-main/paid") {
        posts.push({ url: input, body: JSON.parse(String(init?.body)) });
        return pending.promise;
      }
      return response(200, base);
    });
    const { controller, getPanels } = renderPanelWithEnv(base, fetchImpl);
    act(() => openResource(getPanels(), controller));
    const buttons = screen.getAllByRole("button", { name: /Оплачено/ });
    const button = buttons.find((item) => item.tagName === "BUTTON")!;
    act(() => {
      button.click();
      button.click();
    });
    expect(posts).toHaveLength(1);
    expect(posts[0]).toEqual({
      url: "/api/resources/firstvds-main/paid",
      body: { expectedPaidUntil: "2026-11-21" },
    });
    expect(button).toHaveProperty("disabled", true);
    expect(button.getAttribute("aria-busy")).toBe("true");
    pending.resolve(response(200, paidState));
    await waitFor(() => {
      expect(document.body.textContent).toContain("Через 33 дня");
    });
    expect(button).toHaveProperty("disabled", true);
    expect((button.textContent ?? "").replace(/\u00a0/g, " ")).toContain("Оплачено до 21 декабря");
  });

  it("на ответ ручки ресурса перечитывает /api/state и показывает новый срок", async () => {
    const base = fixture();
    const fresh = fixture({
      resources: [{ ...base.resources[0]!, paidUntil: "2026-12-21" }],
      now: "2026-11-18T07:00:05.000Z",
    });
    const calls: string[] = [];
    const fetchImpl = vi.fn(async (input: string, init?: RequestInit) => {
      calls.push(`${init?.method ?? "GET"} ${input}`);
      if (input === "/api/resources/firstvds-main/paid") {
        return response(200, {
          resource: { ...base.resources[0]!, paidUntil: "2026-12-21" },
          payment: { id: 1, resourceId: "firstvds-main", fromPaidUntil: "2026-11-21", toPaidUntil: "2026-12-21" },
        });
      }
      if (input === "/api/state") return response(200, fresh);
      return response(404, { error: "not_found" });
    });
    const { controller, getPanels } = renderPanelWithEnv(base, fetchImpl);
    act(() => openResource(getPanels(), controller));
    fireEvent.click(screen.getByRole("button", { name: "Оплачено" }));
    await waitFor(() => {
      expect(calls).toEqual([
        "POST /api/resources/firstvds-main/paid",
        "GET /api/state",
      ]);
      expect(document.body.textContent).toContain("Через 33 дня");
    });
  });

  it("на 409 перечитывает /api/state и показывает срок с сервера", async () => {
    const base = fixture();
    const fresh = fixture({
      resources: [{ ...base.resources[0]!, paidUntil: "2026-12-21" }],
      now: "2026-11-18T07:00:05.000Z",
    });
    const calls: string[] = [];
    const fetchImpl = vi.fn(async (input: string, init?: RequestInit) => {
      calls.push(`${init?.method ?? "GET"} ${input}`);
      if (input === "/api/resources/firstvds-main/paid") {
        return response(409, { error: "paid_until_changed", currentPaidUntil: "2026-12-21" });
      }
      if (input === "/api/state") return response(200, fresh);
      return response(404, { error: "not_found" });
    });
    const { controller, getPanels } = renderPanelWithEnv(base, fetchImpl);
    act(() => openResource(getPanels(), controller));
    fireEvent.click(screen.getByRole("button", { name: "Оплачено" }));
    await waitFor(() => {
      expect(calls).toContain("GET /api/state");
      expect(document.body.textContent).toContain("Через 33 дня");
    });
    expect(document.body.textContent).not.toContain("Через 3 дня");
    expect(screen.getByRole("alert").textContent).toContain("данные с сервера");
    expect(screen.getByRole("button", { name: /Оплачено до/ })).toHaveProperty("disabled", true);
  });

  it("ошибка сети: перечитывает состояние, срок не сдвинулся — «Оплата не отметилась, попробуйте ещё раз»", async () => {
    const base = fixture();
    const calls: string[] = [];
    const fetchImpl = vi.fn(async (input: string, init?: RequestInit) => {
      calls.push(`${init?.method ?? "GET"} ${input}`);
      if (input === "/api/resources/firstvds-main/paid") {
        throw new TypeError("Failed to fetch");
      }
      return response(200, base);
    });
    const { controller, getPanels } = renderPanelWithEnv(base, fetchImpl);
    act(() => openResource(getPanels(), controller));
    const button = screen.getByRole("button", { name: "Оплачено" });
    fireEvent.click(button);
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain(
        "Оплата не отметилась, попробуйте ещё раз",
      );
    });
    expect(calls).toEqual([
      "POST /api/resources/firstvds-main/paid",
      "GET /api/state",
    ]);
    expect(document.body.textContent).toContain("Через 3 дня");
    expect(document.body.textContent).toContain("21 ноября, суббота");
    expect(button).toHaveProperty("disabled", false);
  });

  it("ответ на «Оплачено» потерян, сервер оплату принял: перечитывает состояние и показывает «Оплата отмечена»", async () => {
    const base = fixture();
    const paidState = fixture({
      resources: [{ ...base.resources[0]!, paidUntil: "2026-12-21" }],
      now: "2026-11-18T07:00:05.000Z",
    });
    let posts = 0;
    let stateGets = 0;
    const fetchImpl = vi.fn(async (input: string, init?: RequestInit) => {
      if (input === "/api/resources/firstvds-main/paid" && init?.method === "POST") {
        posts += 1;
        throw new TypeError("Failed to fetch");
      }
      if (input === "/api/state") {
        stateGets += 1;
        return response(200, paidState);
      }
      return response(404, { error: "not_found" });
    });
    const { controller, getPanels } = renderPanelWithEnv(base, fetchImpl);
    act(() => openResource(getPanels(), controller));
    fireEvent.click(screen.getByRole("button", { name: "Оплачено" }));
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain("Оплата отмечена");
      expect(document.body.textContent).toContain("Через 33 дня");
    });
    expect(posts).toBe(1);
    expect(stateGets).toBe(1);
    const notice = screen.getByRole("button", { name: /Оплачено до/ });
    expect(notice).toHaveProperty("disabled", true);
    expect((notice.textContent ?? "").replace(/\u00a0/g, " ")).toContain("Оплачено до 21 декабря");
    fireEvent.click(notice);
    expect(posts).toBe(1);
  });

  it("ответ потерян и перечитать не удалось: «Не знаем, отметилась ли оплата», следующее нажатие только перечитывает состояние", async () => {
    const base = fixture();
    const paidState = fixture({
      resources: [{ ...base.resources[0]!, paidUntil: "2026-12-21" }],
      now: "2026-11-18T07:00:05.000Z",
    });
    let posts = 0;
    let stateGets = 0;
    let failState = true;
    const fetchImpl = vi.fn(async (input: string, init?: RequestInit) => {
      if (input === "/api/resources/firstvds-main/paid" && init?.method === "POST") {
        posts += 1;
        throw new TypeError("Failed to fetch");
      }
      if (input === "/api/state") {
        stateGets += 1;
        if (failState) return response(500, { error: "boom" });
        return response(200, paidState);
      }
      return response(404, { error: "not_found" });
    });
    const { controller, getPanels } = renderPanelWithEnv(base, fetchImpl);
    act(() => openResource(getPanels(), controller));
    fireEvent.click(screen.getByRole("button", { name: "Оплачено" }));
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain("Не знаем, отметилась ли оплата");
    });
    expect(posts).toBe(1);
    expect(stateGets).toBe(1);

    failState = false;
    fireEvent.click(screen.getByRole("button", { name: "Оплачено" }));
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain("Оплата отмечена");
      expect(document.body.textContent).toContain("Через 33 дня");
    });
    expect(posts).toBe(1);
    expect(stateGets).toBe(2);
    expect(screen.getByRole("button", { name: /Оплачено до/ })).toHaveProperty("disabled", true);
  });

  it("два клика с паузой 300 мс, первый запрос уже завершён: один POST и 5 секунд неактивное «Оплачено до …»", async () => {
    vi.useFakeTimers();
    try {
      const base = fixture();
      const paidState = fixture({
        resources: [{ ...base.resources[0]!, paidUntil: "2026-12-21" }],
        now: "2026-11-18T07:00:05.000Z",
      });
      let posts = 0;
      const fetchImpl = vi.fn(async (input: string, init?: RequestInit) => {
        if (input === "/api/resources/firstvds-main/paid" && init?.method === "POST") {
          posts += 1;
          return response(200, {
            resource: { ...base.resources[0]!, paidUntil: "2026-12-21" },
            payment: { id: 1 },
          });
        }
        if (input === "/api/state") return response(200, paidState);
        return response(404, { error: "not_found" });
      });
      const { controller, getPanels } = renderPanelWithEnv(base, fetchImpl);
      act(() => openResource(getPanels(), controller));
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Оплачено" }));
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(posts).toBe(1);
      const notice = screen.getByRole("button", { name: /Оплачено до/ });
      expect(notice).toHaveProperty("disabled", true);
      expect((notice.textContent ?? "").replace(/\u00a0/g, " ")).toContain(
        "Оплачено до 21 декабря",
      );
      await act(async () => {
        await vi.advanceTimersByTimeAsync(300);
      });
      fireEvent.click(notice);
      expect(posts).toBe(1);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(4_699);
      });
      expect(screen.getByRole("button", { name: /Оплачено до/ })).toHaveProperty("disabled", true);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
      });
      expect(screen.queryByRole("button", { name: /Оплачено до/ })).toBeNull();
      expect(screen.getByRole("button", { name: "Оплачено" })).toHaveProperty("disabled", false);
      expect(posts).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("если после оплаты не удалось перечитать state, ошибка видна человеку и показано «Оплачено до …»", async () => {
    const base = fixture();
    const calls: string[] = [];
    const fetchImpl = vi.fn(async (input: string, init?: RequestInit) => {
      calls.push(`${init?.method ?? "GET"} ${input}`);
      if (input === "/api/resources/firstvds-main/paid") {
        return response(200, {
          resource: { ...base.resources[0]!, paidUntil: "2026-12-21" },
          payment: { id: 1 },
        });
      }
      if (input === "/api/state") return response(500, { error: "boom" });
      return response(404, { error: "not_found" });
    });
    const { controller, getPanels } = renderPanelWithEnv(base, fetchImpl);
    act(() => openResource(getPanels(), controller));
    fireEvent.click(screen.getByRole("button", { name: "Оплачено" }));
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain("не удалось обновить данные");
    });
    expect(calls).toEqual([
      "POST /api/resources/firstvds-main/paid",
      "GET /api/state",
    ]);
    expect(document.body.textContent).toContain("Через 3 дня");
    const notice = screen.getByRole("button", { name: /Оплачено до/ });
    expect(notice).toHaveProperty("disabled", true);
    expect((notice.textContent ?? "").replace(/\u00a0/g, " ")).toContain("Оплачено до 21 декабря");
  });

  it("504 после принятия оплаты: перечитывает состояние и не шлёт второй POST", async () => {
    const base = fixture();
    const paidState = fixture({
      resources: [{ ...base.resources[0]!, paidUntil: "2026-12-21" }],
      now: "2026-11-18T07:00:05.000Z",
    });
    let posts = 0;
    let stateGets = 0;
    const fetchImpl = vi.fn(async (input: string, init?: RequestInit) => {
      if (input === "/api/resources/firstvds-main/paid" && init?.method === "POST") {
        posts += 1;
        return response(504, { error: "gateway_timeout" });
      }
      if (input === "/api/state") {
        stateGets += 1;
        return response(200, paidState);
      }
      return response(404, { error: "not_found" });
    });
    const { controller, getPanels } = renderPanelWithEnv(base, fetchImpl);
    act(() => openResource(getPanels(), controller));
    fireEvent.click(screen.getByRole("button", { name: "Оплачено" }));
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain("Оплата отмечена");
      expect(document.body.textContent).toContain("Через 33 дня");
    });
    expect(posts).toBe(1);
    expect(stateGets).toBe(1);
    const notice = screen.getByRole("button", { name: /Оплачено до/ });
    expect(notice).toHaveProperty("disabled", true);
    expect((notice.textContent ?? "").replace(/\u00a0/g, " ")).toContain("Оплачено до 21 декабря");
    // Обычный опрос уже видит новый срок — повторное нажатие всё равно не шлёт POST.
    await act(async () => {
      await controller.load();
    });
    expect(stateGets).toBe(2);
    fireEvent.click(notice);
    expect(posts).toBe(1);
  });

  it("повторное нажатие «Оплачено» после сбоя перечитывания не шлёт второй POST", async () => {
    vi.useFakeTimers();
    try {
      const base = fixture();
      const fresh = fixture({
        resources: [{ ...base.resources[0]!, paidUntil: "2026-12-21" }],
        now: "2026-11-18T07:00:05.000Z",
      });
      let posts = 0;
      let stateGets = 0;
      let failState = true;
      const fetchImpl = vi.fn(async (input: string) => {
        if (input === "/api/resources/firstvds-main/paid") {
          posts += 1;
          return response(200, {
            resource: { ...base.resources[0]!, paidUntil: "2026-12-21" },
            payment: { id: 1 },
          });
        }
        if (input === "/api/state") {
          stateGets += 1;
          if (failState) return response(500, { error: "boom" });
          return response(200, fresh);
        }
        return response(404, { error: "not_found" });
      });
      const { controller, getPanels } = renderPanelWithEnv(base, fetchImpl);
      act(() => openResource(getPanels(), controller));
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Оплачено" }));
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(screen.getByRole("alert").textContent).toContain("не удалось обновить данные");
      expect(posts).toBe(1);
      expect(stateGets).toBe(1);
      const notice = screen.getByRole("button", { name: /Оплачено до/ });
      expect(notice).toHaveProperty("disabled", true);
      expect((notice.textContent ?? "").replace(/\u00a0/g, " ")).toContain("Оплачено до 21 декабря");

      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });
      expect(screen.queryByRole("button", { name: /Оплачено до/ })).toBeNull();
      failState = false;
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Оплачено" }));
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(posts).toBe(1);
      expect(stateGets).toBe(2);
      expect(document.body.textContent).toContain("Через 33 дня");
      const noticeAfterReload = screen.getByRole("button", { name: /Оплачено до/ });
      expect(noticeAfterReload).toHaveProperty("disabled", true);
      expect((noticeAfterReload.textContent ?? "").replace(/\u00a0/g, " ")).toContain(
        "Оплачено до 21 декабря",
      );
      fireEvent.click(noticeAfterReload);
      expect(posts).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("после сбоя перечитывания фоновый опрос не открывает вторую оплату: первое нажатие только сверяет срок", async () => {
    vi.useFakeTimers();
    try {
      const base = fixture();
      const afterFirst = fixture({
        resources: [{ ...base.resources[0]!, paidUntil: "2026-12-21" }],
        now: "2026-11-18T07:00:05.000Z",
      });
      const afterSecond = fixture({
        resources: [{ ...base.resources[0]!, paidUntil: "2027-01-21" }],
        now: "2026-11-18T07:00:10.000Z",
      });
      const posts: Array<Record<string, unknown>> = [];
      let failState = true;
      const fetchImpl = vi.fn(async (input: string, init?: RequestInit) => {
        if (input === "/api/resources/firstvds-main/paid") {
          posts.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
          const paidUntil = posts.length === 1 ? "2026-12-21" : "2027-01-21";
          return response(200, {
            resource: { ...base.resources[0]!, paidUntil },
            payment: { id: posts.length },
          });
        }
        if (input === "/api/state") {
          if (failState) return response(500, { error: "boom" });
          return response(200, posts.length >= 2 ? afterSecond : afterFirst);
        }
        return response(404, { error: "not_found" });
      });
      const { controller, getPanels } = renderPanelWithEnv(base, fetchImpl);
      act(() => openResource(getPanels(), controller));
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Оплачено" }));
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(screen.getByRole("alert").textContent).toContain("не удалось обновить данные");
      expect(posts).toEqual([{ expectedPaidUntil: "2026-11-21" }]);

      failState = false;
      await act(async () => {
        await controller.load();
      });
      expect(document.body.textContent).toContain("Через 33 дня");
      expect(posts).toHaveLength(1);
      expect(screen.getByRole("button", { name: /Оплачено до/ })).toHaveProperty("disabled", true);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });

      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Оплачено" }));
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(posts).toHaveLength(1);
      expect(screen.getByRole("alert").textContent).toBe("Оплата отмечена");
      expect(screen.getByRole("alert").className).toBe("note");
      expect(screen.getByRole("button", { name: /Оплачено до/ })).toHaveProperty("disabled", true);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });
      expect(screen.queryByRole("alert")).toBeNull();

      // Исход подтверждён: новое нажатие — это уже следующий период.
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Оплачено" }));
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(posts).toHaveLength(2);
      expect(posts[1]).toEqual({ expectedPaidUntil: "2026-12-21" });
      expect(document.body.textContent).toContain("21 января");
      expect(screen.queryByRole("alert")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ["409, перечитать не удалось", 409, true],
    ["504 до проведения, сервер провёл оплату позже", 504, false],
  ])("%s: после фонового опроса нажатие не оплачивает следующий период", async (_name, status, failFirst) => {
    vi.useFakeTimers();
    try {
      const base = fixture();
      const moved = fixture({
        resources: [{ ...base.resources[0]!, paidUntil: "2026-12-21" }],
        now: "2026-11-18T07:00:05.000Z",
      });
      let posts = 0;
      let stateGets = 0;
      const fetchImpl = vi.fn(async (input: string) => {
        if (input === "/api/resources/firstvds-main/paid") {
          posts += 1;
          return response(status, { error: "x" });
        }
        if (input === "/api/state") {
          stateGets += 1;
          if (stateGets === 1) return failFirst ? response(500, { error: "boom" }) : response(200, base);
          return response(200, moved);
        }
        return response(404, { error: "not_found" });
      });
      const { controller, getPanels } = renderPanelWithEnv(base, fetchImpl);
      act(() => openResource(getPanels(), controller));
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Оплачено" }));
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(screen.getByRole("alert").textContent).toMatch(/попробуйте ещё раз/i);
      await act(async () => {
        await controller.load();
      });
      expect(document.body.textContent).toContain("Через 33 дня");
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Оплачено" }));
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(posts).toBe(1);
      expect(screen.getByRole("alert").textContent).toContain("Срок уже изменился");
      expect(screen.getByRole("button", { name: /Оплачено до/ })).toHaveProperty("disabled", true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("на 409 с упавшим перечитыванием не врёт, что показал данные с сервера", async () => {
    const base = fixture();
    const fetchImpl = vi.fn(async (input: string) => {
      if (input === "/api/resources/firstvds-main/paid") {
        return response(409, { error: "paid_until_changed" });
      }
      if (input === "/api/state") return response(500, { error: "boom" });
      return response(404, { error: "not_found" });
    });
    const { controller, getPanels } = renderPanelWithEnv(base, fetchImpl);
    act(() => openResource(getPanels(), controller));
    fireEvent.click(screen.getByRole("button", { name: "Оплачено" }));
    await waitFor(() => {
      const alert = screen.getByRole("alert").textContent ?? "";
      expect(alert).toContain("не удалось обновить данные");
      expect(alert).not.toContain("показали данные");
    });
  });

  it("на 409 при параллельном опросе не врёт об ошибке, если новые данные уже пришли", async () => {
    const base = fixture();
    const fresh = fixture({
      resources: [{ ...base.resources[0]!, paidUntil: "2026-12-21" }],
      now: "2026-11-18T07:00:05.000Z",
    });
    const first = deferred<Response>();
    const second = deferred<Response>();
    let stateGets = 0;
    const fetchImpl = vi.fn(async (input: string, init?: RequestInit) => {
      if (input === "/api/resources/firstvds-main/paid") {
        return response(409, { error: "paid_until_changed", currentPaidUntil: "2026-12-21" });
      }
      if (input === "/api/state") {
        stateGets += 1;
        return stateGets === 1 ? first.promise : second.promise;
      }
      return response(404, { error: "not_found" });
    });
    const { controller, getPanels } = renderPanelWithEnv(base, fetchImpl);
    act(() => openResource(getPanels(), controller));
    fireEvent.click(screen.getByRole("button", { name: "Оплачено" }));
    await waitFor(() => expect(stateGets).toBe(1));
    let parallel!: Promise<boolean>;
    act(() => {
      parallel = controller.load();
    });
    await waitFor(() => expect(stateGets).toBe(2));
    act(() => {
      second.resolve(response(200, fresh));
    });
    expect(await parallel).toBe(true);
    act(() => {
      first.resolve(response(200, base));
    });
    await waitFor(() => {
      const alert = screen.getByRole("alert").textContent ?? "";
      expect(alert).toContain("показали данные с сервера");
      expect(alert).not.toContain("не удалось обновить данные");
    });
    expect(document.body.textContent).toContain("Через 33 дня");
  });

  it("на 409 при параллельном опросе, который упал, честно говорит об ошибке", async () => {
    const base = fixture();
    const first = deferred<Response>();
    let stateGets = 0;
    const fetchImpl = vi.fn(async (input: string) => {
      if (input === "/api/resources/firstvds-main/paid") {
        return response(409, { error: "paid_until_changed" });
      }
      if (input === "/api/state") {
        stateGets += 1;
        if (stateGets === 1) return first.promise;
        return response(500, { error: "boom" });
      }
      return response(404, { error: "not_found" });
    });
    const { controller, getPanels } = renderPanelWithEnv(base, fetchImpl);
    act(() => openResource(getPanels(), controller));
    fireEvent.click(screen.getByRole("button", { name: "Оплачено" }));
    await waitFor(() => expect(stateGets).toBe(1));
    let parallel!: Promise<boolean>;
    act(() => {
      parallel = controller.load();
    });
    expect(await parallel).toBe(false);
    act(() => {
      first.resolve(response(200, base));
    });
    await waitFor(() => {
      const alert = screen.getByRole("alert").textContent ?? "";
      expect(alert).toContain("не удалось обновить данные");
      expect(alert).not.toContain("показали данные");
    });
  });
});

function renderPanelWithEnv(
  state: PultStateResponse,
  fetchImpl?: (input: string, init?: RequestInit) => Promise<Response>,
  locale: "ru" | "en" = "ru",
) {
  const controller = makeController(state, fetchImpl);
  let panels: ReturnType<typeof usePanels> | null = null;
  const utils = render(
    <I18nProvider locale={locale}>
      <PanelProvider phone={false}>
        <div data-board className="board desktop">
          <div className="host">
            <PanelsCapture onReady={(api) => (panels = api)} />
            <PanelHost />
          </div>
        </div>
      </PanelProvider>
    </I18nProvider>,
  );
  return {
    ...utils,
    controller,
    getPanels: () => {
      const api = panels!;
      return {
        openPanel: (...args: Parameters<typeof api.openPanel>) => api.openPanel(...args),
        closePanel: (...args: Parameters<typeof api.closePanel>) => api.closePanel(...args),
      } as ReturnType<typeof usePanels>;
    },
  };
}

function PanelsCapture({ onReady }: { onReady: (api: ReturnType<typeof usePanels>) => void }) {
  const api = usePanels();
  onReady(api);
  return null;
}

describe("правка ресурса", () => {
  it("ресурс без цены и срока сохраняется, пустые поля остаются пустыми", async () => {
    const state = resourceFixtureState("empty-fields");
    state.resources[0] = { ...state.resources[0]!, paidUntil: null, price: null, period: null };
    const calls: Array<{ method: string; url: string; body: Record<string, unknown> }> = [];
    const fetchImpl = vi.fn(async (input: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      if (method === "PATCH" && input === "/api/resources/empty-fields") {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        calls.push({ method, url: input, body });
        return response(200, { ...state.resources[0]!, ...body });
      }
      if (input === "/api/state") return response(200, state);
      return response(404, { error: "not_found" });
    });
    const { controller, getPanels } = renderPanelWithEnv(state, fetchImpl);
    act(() => openResource(getPanels(), controller));
    fireEvent.click(screen.getByRole("button", { name: "Указать срок" }));
    fireEvent.change(screen.getByLabelText("Заметка"), { target: { value: "без цены" } });
    fireEvent.click(screen.getByRole("button", { name: "Сохранить" }));
    await waitFor(() => {
      expect(calls).toHaveLength(1);
    });
    expect(calls[0]!.body).toEqual({ note: "без цены" });
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: "Сохранить" })).toBeNull();
    });
  });

  it("очищенные цена и срок уходят как null, нетронутые поля не отправляются", async () => {
    const state = fixture();
    const patches: Array<Record<string, unknown>> = [];
    const fetchImpl = vi.fn(async (input: string, init?: RequestInit) => {
      if (init?.method === "PATCH") {
        patches.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        return response(200, { ...state.resources[0], ...patches.at(-1) });
      }
      return response(200, state);
    });
    const { controller, getPanels } = renderPanelWithEnv(state, fetchImpl);
    act(() => openEdit(getPanels(), controller));
    fireEvent.change(screen.getByLabelText("Цена"), { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: /21 ноября, нажмите, чтобы убрать срок/ }));
    fireEvent.click(screen.getByRole("button", { name: "Сохранить" }));
    await waitFor(() => {
      expect(patches).toHaveLength(1);
    });
    expect(patches[0]).toEqual({ price: null, paidUntil: null });
  });

  it("без правок «Сохранить» закрывает форму и ничего не отправляет", async () => {
    const state = fixture();
    const fetchImpl = vi.fn(async () => response(200, state));
    const { controller, getPanels } = renderPanelWithEnv(state, fetchImpl);
    act(() => openEdit(getPanels(), controller));
    fireEvent.click(screen.getByRole("button", { name: "Сохранить" }));
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: "Сохранить" })).toBeNull();
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("при ошибке 400 введённые значения остаются, ошибка у поля", async () => {
    const state = fixture();
    let patchBody: Record<string, unknown> | null = null;
    const fetchImpl = vi.fn(async (input: string, init?: RequestInit) => {
      if (init?.method === "PATCH") {
        patchBody = JSON.parse(String(init.body)) as Record<string, unknown>;
        return response(400, {
          error: "validation",
          details: { formErrors: [], fieldErrors: { price: ["Цена должна быть не больше 999999"] } },
        });
      }
      return response(200, state);
    });
    const { controller, getPanels } = renderPanelWithEnv(state, fetchImpl);
    act(() => openResource(getPanels(), controller));
    fireEvent.click(screen.getByRole("button", { name: "Изменить" }));
    const price = screen.getByLabelText(/Цена/) as HTMLInputElement;
    fireEvent.change(price, { target: { value: "3100" } });
    const note = document.querySelector('textarea[name="note"]') as HTMLTextAreaElement;
    fireEvent.change(note, { target: { value: "новое значение" } });
    fireEvent.click(screen.getByRole("button", { name: "Сохранить" }));
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain("Цена должна быть не больше 999999");
    });
    expect(patchBody).toMatchObject({ price: 3100, note: "новое значение" });
    expect((screen.getByLabelText(/Цена/) as HTMLInputElement).value).toBe("3100");
    expect((document.querySelector('textarea[name="note"]') as HTMLTextAreaElement).value).toBe("новое значение");
    expect(screen.getByRole("button", { name: "Сохранить" })).toBeTruthy();
  });

  it("закрытие с правками спрашивает, без правок закрывает сразу", async () => {
    const state = fixture();
    const { controller, getPanels } = renderPanelWithEnv(state);
    const confirm = vi.spyOn(window, "confirm");
    act(() => openEdit(getPanels(), controller));
    expect(screen.getByRole("button", { name: "Сохранить" })).toBeTruthy();

    fireEvent.keyDown(document, { key: "Escape" });
    expect(confirm).not.toHaveBeenCalled();
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: "Сохранить" })).toBeNull();
    });

    act(() => openEdit(getPanels(), controller));
    const price = screen.getByLabelText(/Цена/) as HTMLInputElement;
    fireEvent.change(price, { target: { value: "3100" } });

    confirm.mockReturnValueOnce(false);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "Сохранить" })).toBeTruthy();
    expect((screen.getByLabelText(/Цена/) as HTMLInputElement).value).toBe("3100");

    confirm.mockReturnValueOnce(true);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(confirm).toHaveBeenCalledTimes(2);
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: "Сохранить" })).toBeNull();
    });
  });

  it("в форме правки есть все поля ресурса из спеки", () => {
    const state = fixture();
    const { controller, getPanels } = renderPanelWithEnv(state);
    act(() => openEdit(getPanels(), controller));
    const form = document.getElementById("resource-edit-form")!;
    for (const name of [
      "price",
      "name",
      "kind",
      "hoster",
      "location",
      "consoleUrl",
      "siteUrl",
      "breaksWithout",
      "note",
      "quotaAccount",
      "balanceAmount",
      "balanceDailySpend",
    ]) {
      expect(form.querySelector(`[name="${name}"]`), name).toBeTruthy();
    }
    expect(screen.getByRole("group", { name: "Валюта" })).toBeTruthy();
    expect(screen.getByRole("group", { name: "Период" })).toBeTruthy();
    expect(screen.getByRole("group", { name: "Как платится" })).toBeTruthy();
    expect(screen.getByRole("group", { name: "Владение" })).toBeTruthy();
    expect(screen.getByRole("switch", { name: /Обязательный/ })).toBeTruthy();
    expect(form.querySelector('input[name="project-ans"]')).toBeTruthy();
    expect(within(form).getByText("Оплачен до")).toBeTruthy();
  });

  it("календарь выбирает день и умеет убрать срок", () => {
    const state = fixture();
    const { controller, getPanels } = renderPanelWithEnv(state);
    act(() => openEdit(getPanels(), controller));
    const selected = screen.getByRole("button", { name: /21 ноября, нажмите, чтобы убрать срок/ });
    expect(selected.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(selected);
    expect(document.body.textContent).toContain("не указано");
    fireEvent.click(screen.getByRole("button", { name: "28 ноября" }));
    expect((document.body.textContent ?? "").replace(/\u00a0/g, " ")).toContain("28 ноября 2026");
  });

  it("цену без валюты сохранить нельзя: ошибка у валюты, запрос не уходит", async () => {
    const base = fixture();
    const state = fixture({
      resources: [{ ...base.resources[0]!, price: null, currency: null }],
    });
    const patches: Array<Record<string, unknown>> = [];
    const fetchImpl = vi.fn(async (input: string, init?: RequestInit) => {
      if (init?.method === "PATCH") {
        patches.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        return response(200, { ...state.resources[0], ...patches.at(-1) });
      }
      return response(200, state);
    });
    const { controller, getPanels } = renderPanelWithEnv(state, fetchImpl);
    act(() => openResource(getPanels(), controller));
    fireEvent.click(screen.getByRole("button", { name: "Изменить" }));
    fireEvent.change(screen.getByLabelText("Цена"), { target: { value: "1000" } });
    fireEvent.click(screen.getByRole("button", { name: "Сохранить" }));
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain("Выберите валюту");
    });
    expect(patches).toHaveLength(0);
    const currency = screen.getByRole("group", { name: "Валюта" });
    fireEvent.click(within(currency).getByRole("button", { name: "₽" }));
    fireEvent.click(screen.getByRole("button", { name: "Сохранить" }));
    await waitFor(() => {
      expect(patches).toHaveLength(1);
    });
    expect(patches[0]).toMatchObject({ price: 1000, currency: "RUB" });
  });

  it("новый остаток записывается текущим временем как ручной; ошибка баланса видна", async () => {
    const state = fixture();
    const patches: Array<Record<string, unknown>> = [];
    const fetchImpl = vi.fn(async (input: string, init?: RequestInit) => {
      if (init?.method === "PATCH") {
        patches.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        return response(400, {
          error: "validation",
          details: { formErrors: [], fieldErrors: { balance: ["Invalid"] } },
        });
      }
      return response(200, state);
    });
    const { controller, getPanels } = renderPanelWithEnv(state, fetchImpl);
    act(() => openEdit(getPanels(), controller));
    fireEvent.change(screen.getByLabelText("Баланс: расход в день"), { target: { value: "10" } });
    fireEvent.click(screen.getByRole("button", { name: "Сохранить" }));
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain("Укажите остаток");
    });
    expect(patches).toHaveLength(0);

    fireEvent.change(screen.getByLabelText("Баланс: остаток"), { target: { value: "100" } });
    fireEvent.click(screen.getByRole("button", { name: "Сохранить" }));
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain("Сервер не принял баланс");
    });
    expect(patches).toEqual([
      { balance: { amount: 100, dailySpend: 10, recordedAt: state.now, source: "manual" } },
    ]);
  });

  it("баланс и срок, обновлённые при открытой форме, правка другого поля не затирает", async () => {
    const base = fixture();
    const balance = {
      amount: 500,
      dailySpend: 10,
      recordedAt: "2026-11-18T06:00:00.000Z",
      source: "timeweb" as const,
    };
    const state = fixture({ resources: [{ ...base.resources[0]!, balance }] });
    const fresh = fixture({
      resources: [
        {
          ...base.resources[0]!,
          paidUntil: "2026-12-21",
          balance: { ...balance, amount: 480, recordedAt: "2026-11-18T06:50:00.000Z" },
        },
      ],
    });
    const patches: Array<Record<string, unknown>> = [];
    const fetchImpl = vi.fn(async (input: string, init?: RequestInit) => {
      if (init?.method === "PATCH") {
        patches.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        return response(500, { error: "boom" });
      }
      return response(200, fresh);
    });
    const { controller, getPanels } = renderPanelWithEnv(state, fetchImpl);
    act(() => openEdit(getPanels(), controller));
    act(() => controller.replaceState(fresh));
    fireEvent.change(screen.getByLabelText("Заметка"), { target: { value: "новая" } });
    fireEvent.click(screen.getByRole("button", { name: "Сохранить" }));
    await waitFor(() => {
      expect(patches).toHaveLength(1);
    });
    expect(patches[0]).toEqual({ note: "новая" });

    fireEvent.change(screen.getByLabelText("Баланс: расход в день"), { target: { value: "20" } });
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Сохранить" })).toHaveProperty("disabled", false);
    });
    fireEvent.click(screen.getByRole("button", { name: "Сохранить" }));
    await waitFor(() => {
      expect(patches).toHaveLength(2);
    });
    expect(patches[1]).toEqual({
      note: "новая",
      balance: { ...balance, amount: 480, dailySpend: 20, recordedAt: "2026-11-18T06:50:00.000Z" },
    });
  });

  it("период можно сменить с месяца на «Нет»", async () => {
    const base = fixture();
    const state = fixture({
      resources: [{ ...base.resources[0]!, period: "month" }],
    });
    const patches: Array<Record<string, unknown>> = [];
    const fetchImpl = vi.fn(async (input: string, init?: RequestInit) => {
      if (init?.method === "PATCH") {
        patches.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        return response(200, { ...state.resources[0], ...patches.at(-1) });
      }
      return response(200, state);
    });
    const { controller, getPanels } = renderPanelWithEnv(state, fetchImpl);
    act(() => openEdit(getPanels(), controller));
    const period = screen.getByRole("group", { name: "Период" });
    const none = within(period).getByRole("button", { name: "Нет" });
    expect(none).toBeTruthy();
    fireEvent.click(none);
    expect(none.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: "Сохранить" }));
    await waitFor(() => {
      expect(patches).toHaveLength(1);
    });
    expect(patches[0]).toMatchObject({ period: "none" });
  });

  it("кнопка «Сохранить» занята, пока идёт запрос", async () => {
    const state = fixture();
    const pending = deferred<Response>();
    const fetchImpl = vi.fn(async (input: string, init?: RequestInit) => {
      if (init?.method === "PATCH") return pending.promise;
      return response(200, state);
    });
    const { controller, getPanels } = renderPanelWithEnv(state, fetchImpl);
    act(() => openEdit(getPanels(), controller));
    fireEvent.change(screen.getByLabelText("Заметка"), { target: { value: "новая" } });
    const save = screen.getByRole("button", { name: "Сохранить" });
    fireEvent.click(save);
    await waitFor(() => {
      expect(save).toHaveProperty("disabled", true);
      expect(save.getAttribute("aria-busy")).toBe("true");
    });
    pending.resolve(response(200, { ...state.resources[0], note: "новая" }));
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: "Сохранить" })).toBeNull();
    });
  });

  it("если после сохранения не удалось перечитать state, правка остаётся с ошибкой", async () => {
    const base = fixture();
    const fetchImpl = vi.fn(async (input: string, init?: RequestInit) => {
      if (init?.method === "PATCH") {
        return response(200, { ...base.resources[0], note: "новая" });
      }
      if (input === "/api/state") return response(500, { error: "boom" });
      return response(404, { error: "not_found" });
    });
    const { controller, getPanels } = renderPanelWithEnv(base, fetchImpl);
    act(() => openEdit(getPanels(), controller));
    fireEvent.change(screen.getByLabelText("Заметка"), { target: { value: "новая" } });
    fireEvent.click(screen.getByRole("button", { name: "Сохранить" }));
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain("Изменения сохранены");
    });
    expect(screen.getByRole("button", { name: "Сохранить" })).toBeTruthy();
  });

  it("если перечитывание после сохранения обогнал упавший load, правка не закрывается молча", async () => {
    const base = fixture();
    const first = deferred<Response>();
    let stateGets = 0;
    const fetchImpl = vi.fn(async (input: string, init?: RequestInit) => {
      if (init?.method === "PATCH") {
        return response(200, { ...base.resources[0]!, note: "новая" });
      }
      if (input === "/api/state") {
        stateGets += 1;
        if (stateGets === 1) return first.promise;
        return response(500, { error: "boom" });
      }
      return response(404, { error: "not_found" });
    });
    const { controller, getPanels } = renderPanelWithEnv(base, fetchImpl);
    act(() => openEdit(getPanels(), controller));
    fireEvent.change(screen.getByLabelText("Заметка"), { target: { value: "новая" } });
    fireEvent.click(screen.getByRole("button", { name: "Сохранить" }));
    await waitFor(() => expect(stateGets).toBe(1));
    let parallel!: Promise<boolean>;
    act(() => {
      parallel = controller.load();
    });
    expect(await parallel).toBe(false);
    act(() => {
      first.resolve(response(200, base));
    });
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain("Изменения сохранены");
    });
    expect(screen.getByRole("button", { name: "Сохранить" })).toBeTruthy();
    expect(controller.getSnapshot().data?.resources[0]?.note).toBe(base.resources[0]!.note);
  });

  it("зависшее сохранение обрывается через 12 секунд: «Сохранить» снова доступна, форму можно закрыть", async () => {
    vi.useFakeTimers();
    try {
      const state = fixture();
      let aborted = false;
      const fetchImpl = vi.fn((input: string, init?: RequestInit) => {
        if (init?.method === "PATCH") {
          return new Promise<Response>((_resolve, reject) => {
            init.signal?.addEventListener("abort", () => {
              aborted = true;
              const error = new Error("aborted");
              error.name = "AbortError";
              reject(error);
            });
          });
        }
        return Promise.resolve(response(200, state));
      });
      const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
      const { controller, getPanels } = renderPanelWithEnv(state, fetchImpl);
      act(() => openEdit(getPanels(), controller));
      fireEvent.change(screen.getByLabelText("Заметка"), { target: { value: "новая" } });
      const save = screen.getByRole("button", { name: "Сохранить" });
      await act(async () => {
        fireEvent.click(save);
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(save).toHaveProperty("disabled", true);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(11_999);
      });
      expect(save).toHaveProperty("disabled", true);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
      });
      expect(aborted).toBe(true);
      expect(screen.getByRole("alert").textContent).toContain("нет связи");
      expect(save).toHaveProperty("disabled", false);
      fireEvent.keyDown(document, { key: "Escape" });
      expect(confirm).toHaveBeenCalledTimes(1);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(190);
      });
      expect(screen.queryByRole("button", { name: "Сохранить" })).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("форма баланса без расхода: поля даты нет, есть поле расхода в день", async () => {
    const base = fixture();
    const state = fixture({
      resources: [
        {
          ...base.resources[0]!,
          kind: "balance",
          paidUntil: null,
          period: null,
          balance: null,
        },
      ],
    });
    const { controller, getPanels } = renderPanelWithEnv(state);
    act(() => openResource(getPanels(), controller));
    expect(screen.queryByRole("button", { name: "Указать срок" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Указать расход" }));

    expect(screen.queryByText("Оплачен до")).toBeNull();
    expect(screen.queryByRole("button", { name: /нажмите, чтобы убрать срок/ })).toBeNull();
    const spend = screen.getByLabelText("Баланс: расход в день");
    expect(spend).toBeTruthy();
    await waitFor(() => {
      expect(document.activeElement).toBe(spend);
    });
  });

  it("у подключённого баланса с заблокированным расходом нет кнопки «Указать расход»", async () => {
    const base = fixture();
    const state = fixture({
      resources: [
        {
          ...base.resources[0]!,
          kind: "balance",
          paidUntil: null,
          period: null,
          balance: null,
        },
      ],
    });
    const fetchImpl = vi.fn(async (input: string) => {
      if (input === "/api/connections") {
        return response(200, {
          available: true,
          connections: [
            {
              service: "timeweb",
              resourceId: state.resources[0]!.id,
              updatedAt: state.now,
              polledAt: null,
              pollResult: null,
              pollReason: null,
            },
          ],
        });
      }
      if (input === "/api/state") return response(200, state);
      return response(404, { error: "not_found" });
    });
    const { controller, getPanels } = renderPanelWithEnv(state, fetchImpl);
    act(() => openResource(getPanels(), controller));
    expect(await screen.findByRole("button", { name: "Изменить" })).toBeTruthy();
    await waitFor(() => {
      expect(fetchImpl.mock.calls.some(([url]) => url === "/api/connections")).toBe(true);
    });
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: "Указать расход" })).toBeNull();
    });
  });

  it("кнопка «Указать расход»: Timeweb с остатком и расходом 0 скрыта, OpenRouter с остатком видна", async () => {
    const base = fixture();
    const connectionFor = (service: string) => ({
      service,
      resourceId: "firstvds-main",
      updatedAt: base.now,
      polledAt: base.now,
      pollResult: "ok",
      pollReason: "ok",
    });
    const renderWith = async (
      service: string,
      balance: Record<string, unknown>,
    ) => {
      const state = fixture({
        resources: [
          {
            ...base.resources[0]!,
            kind: "balance",
            price: null,
            paidUntil: null,
            period: null,
            balance: balance as never,
          },
        ],
      });
      const fetchImpl = vi.fn(async (input: string) => {
        if (input === "/api/connections") {
          return response(200, { available: true, connections: [connectionFor(service)] });
        }
        if (input === "/api/state") return response(200, state);
        return response(404, { error: "not_found" });
      });
      const view = renderPanel(state, { fetchImpl });
      expect(await screen.findByRole("button", { name: "Изменить" })).toBeTruthy();
      await waitFor(() => {
        expect(fetchImpl.mock.calls.some(([url]) => url === "/api/connections")).toBe(true);
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      return view;
    };

    const timeweb = await renderWith("timeweb", {
      amount: 10,
      dailySpend: 0,
      recordedAt: base.now,
      source: "timeweb",
    });
    expect(screen.queryByRole("button", { name: "Указать расход" })).toBeNull();
    timeweb.unmount();

    const openrouter = await renderWith("openrouter", {
      amount: 10,
      dailySpend: 0,
      recordedAt: base.now,
      source: "openrouter",
    });
    expect(screen.getByRole("button", { name: "Указать расход" })).toBeTruthy();
    openrouter.unmount();
  });

  it("после закрытия формы редактирования карточка перечитывает подключения", async () => {
    const base = fixture();
    const state = fixture({
      resources: [
        {
          ...base.resources[0]!,
          kind: "balance",
          price: null,
          paidUntil: null,
          period: null,
          balance: null,
        },
      ],
    });
    let connected = false;
    const fetchImpl = vi.fn(async (input: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      if (input === "/api/connections" && method === "GET") {
        return response(200, {
          available: true,
          connections: connected
            ? [
                {
                  service: "timeweb",
                  resourceId: "firstvds-main",
                  updatedAt: state.now,
                  polledAt: state.now,
                  pollResult: "ok",
                  pollReason: "ok",
                },
              ]
            : [],
        });
      }
      if (input === "/api/state") return response(200, state);
      return response(404, { error: "not_found" });
    });
    const { controller, getPanels } = renderPanel(state, { fetchImpl });
    expect(await screen.findByRole("button", { name: "Указать расход" })).toBeTruthy();
    await waitFor(() => {
      expect(fetchImpl.mock.calls.some(([url]) => url === "/api/connections")).toBe(true);
    });

    act(() => openEdit(getPanels(), controller));
    expect(await screen.findByRole("combobox", { name: "Сервис" })).toBeTruthy();
    const callsBeforeClose = fetchImpl.mock.calls.filter(
      ([url]) => url === "/api/connections",
    ).length;
    connected = true;
    act(() => getPanels().closePanel());
    await waitFor(() => {
      const calls = fetchImpl.mock.calls.filter(([url]) => url === "/api/connections").length;
      expect(calls).toBeGreaterThan(callsBeforeClose);
    });
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: "Указать расход" })).toBeNull();
    });
  });

  it("у ручного баланса валюта доступна, у подключённого — заблокирована", async () => {
    const base = fixture();
    const manualState = fixture({
      resources: [
        {
          ...base.resources[0]!,
          kind: "balance",
          paidUntil: null,
          period: null,
          currency: null,
          price: null,
          balance: {
            amount: 10,
            dailySpend: 1,
            recordedAt: base.now,
            source: "manual",
          },
        },
      ],
    });
    const manualPatches: Array<Record<string, unknown>> = [];
    const manualFetch = vi.fn(async (input: string, init?: RequestInit) => {
      if (input === "/api/connections") return response(200, { available: true, connections: [] });
      if (input === "/api/state") return response(200, manualState);
      if (input === "/api/resources/firstvds-main" && init?.method === "PATCH") {
        manualPatches.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        return response(500, { error: "boom" });
      }
      return response(404, { error: "not_found" });
    });
    const manual = renderPanel(manualState, { fetchImpl: manualFetch });
    act(() => openEdit(manual.getPanels(), manual.controller));
    const manualCurrency = screen.getByRole("group", { name: "Валюта" });
    expect(within(manualCurrency).getByRole("button", { name: "₽" })).toHaveProperty(
      "disabled",
      false,
    );
    expect(within(manualCurrency).getByRole("button", { name: "$" })).toHaveProperty(
      "disabled",
      false,
    );
    fireEvent.change(screen.getByLabelText("Цена"), { target: { value: "100" } });
    fireEvent.click(screen.getByRole("button", { name: "Сохранить" }));
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain("Выберите валюту");
    });
    expect(manualPatches).toHaveLength(0);
    manual.unmount();

    const connectedState = fixture({
      resources: [
        {
          ...base.resources[0]!,
          kind: "balance",
          price: null,
          paidUntil: null,
          period: null,
          currency: "RUB",
          balance: {
            amount: 10,
            dailySpend: 1,
            recordedAt: base.now,
            source: "timeweb",
          },
        },
      ],
    });
    const connectedFetch = vi.fn(async (input: string) => {
      if (input === "/api/connections") {
        return response(200, {
          available: true,
          connections: [
            {
              service: "timeweb",
              resourceId: connectedState.resources[0]!.id,
              updatedAt: connectedState.now,
              polledAt: connectedState.now,
              pollResult: "ok",
              pollReason: "ok",
            },
          ],
        });
      }
      if (input === "/api/state") return response(200, connectedState);
      return response(404, { error: "not_found" });
    });
    const { controller, getPanels } = renderPanelWithEnv(connectedState, connectedFetch);
    act(() => openEdit(getPanels(), controller));
    await waitFor(() => {
      expect(connectedFetch.mock.calls.some(([url]) => url === "/api/connections")).toBe(true);
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const connectedCurrency = screen.getByRole("group", { name: "Валюта" });
    expect(within(connectedCurrency).getByRole("button", { name: "₽" })).toHaveProperty(
      "disabled",
      true,
    );
    expect(within(connectedCurrency).getByRole("button", { name: "$" })).toHaveProperty(
      "disabled",
      true,
    );
  });

  it("ручная правка остатка в ГБ после отключения сохраняет unit GB", async () => {
    const base = fixture();
    const state = fixture({
      resources: [
        {
          ...base.resources[0]!,
          kind: "balance",
          price: null,
          paidUntil: null,
          period: null,
          currency: "RUB",
          balance: {
            amount: 10,
            dailySpend: null,
            recordedAt: base.now,
            source: "dataimpulse",
            unit: "GB",
          },
        },
      ],
    });
    const patches: Array<Record<string, unknown>> = [];
    const fetchImpl = vi.fn(async (input: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      if (input === "/api/state") return response(200, state);
      if (input === "/api/connections" && method === "GET") {
        return response(200, { available: true, connections: [] });
      }
      if (input === "/api/resources/firstvds-main" && method === "PATCH") {
        patches.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return response(500, { error: "boom" });
      }
      return response(404, { error: "not_found" });
    });
    const { controller, getPanels } = renderPanelWithEnv(state, fetchImpl);
    act(() => openEdit(getPanels(), controller));
    fireEvent.change(screen.getByLabelText("Баланс: остаток"), {
      target: { value: "12,5" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Сохранить" }));
    await waitFor(() => expect(patches).toHaveLength(1));
    expect(patches[0]).toMatchObject({
      balance: { amount: 12.5, unit: "GB", source: "manual" },
    });
  });

  it("остаток трафика DataImpulse показан в ГБ, старый денежный баланс — в валюте", () => {
    const base = fixture();
    const gb = renderPanel(
      fixture({
        resources: [
          {
            ...base.resources[0]!,
            kind: "balance",
            price: null,
            paidUntil: null,
            period: null,
            currency: "RUB",
            balance: {
              amount: 12.34,
              dailySpend: null,
              recordedAt: base.now,
              source: "dataimpulse",
              unit: "GB",
            },
          },
        ],
      }),
    );
    const gbText = (document.body.textContent ?? "").replace(/\u00a0/g, " ");
    expect(gbText).toContain("Остаток 12,34 ГБ");
    expect(gbText).not.toContain("₽");
    expect(gbText).toContain("Срок не указан");
    gb.unmount();

    const money = renderPanel(
      fixture({
        resources: [
          {
            ...base.resources[0]!,
            kind: "balance",
            price: null,
            paidUntil: null,
            period: null,
            currency: "USD",
            balance: {
              amount: 12.34,
              dailySpend: null,
              recordedAt: base.now,
              source: "manual",
            },
          },
        ],
      }),
    );
    const moneyText = (document.body.textContent ?? "").replace(/\u00a0/g, " ");
    expect(moneyText).toContain("Остаток $12,34");
    expect(moneyText).not.toContain("Остаток 12,34 ГБ");
    money.unmount();
  });

  it("ошибка сохранения прокручивается и получает фокус, английский текст сервера — по-русски", async () => {
    const state = fixture();
    let patches = 0;
    const fetchImpl = vi.fn(async (input: string, init?: RequestInit) => {
      if (init?.method === "PATCH") {
        patches += 1;
        if (patches === 1) {
          return response(400, {
            error: "validation",
            details: {
              formErrors: [],
              fieldErrors: { siteUrl: ["Invalid url"] },
            },
          });
        }
        return response(500, { error: "boom" });
      }
      return response(200, state);
    });
    const scroll = vi.fn();
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
      configurable: true,
      writable: true,
      value: scroll,
    });
    try {
      const { controller, getPanels } = renderPanelWithEnv(state, fetchImpl);
      act(() => openEdit(getPanels(), controller));
      fireEvent.change(screen.getByLabelText("Адрес сайта"), { target: { value: "not a url" } });
      fireEvent.click(screen.getByRole("button", { name: "Сохранить" }));

      await waitFor(() => {
        expect(screen.getByRole("alert").textContent).toContain(
          "Укажите адрес сайта целиком, начиная с https://",
        );
      });
      expect(screen.queryByText(/Invalid url/i)).toBeNull();
      expect(document.activeElement?.textContent).toContain(
        "Укажите адрес сайта целиком, начиная с https://",
      );
      expect(scroll).toHaveBeenCalled();

      scroll.mockClear();
      fireEvent.click(screen.getByRole("button", { name: "Сохранить" }));
      await waitFor(() => {
        expect(screen.getByRole("alert").textContent).toContain(
          "Не удалось сохранить. Введённые значения остались в форме.",
        );
      });
      expect(document.activeElement?.textContent).toContain(
        "Не удалось сохранить. Введённые значения остались в форме.",
      );
      expect(scroll).toHaveBeenCalled();
    } finally {
      delete (HTMLElement.prototype as { scrollIntoView?: unknown }).scrollIntoView;
    }
  });
});


function cyrillicIn(root: ParentNode): string[] {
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

function englishFixtureState(
  kind: "server" | "domain" | "subscription" | "balance",
  patch: Record<string, unknown> = {},
): PultStateResponse {
  const base = resourceFixtureState("server");
  const resource = {
    ...base.resources[0]!,
    kind,
    name: `prod-${kind}`,
    hoster: "Hetzner",
    location: "Berlin",
    note: "Nightly backup",
    projectIds: [],
    breaksWithout: null,
    consoleUrl: "https://console.example/resources/1",
    ...patch,
  };
  return {
    ...base,
    resources: [resource],
    projects: [],
    incidents: [],
    checks: [],
    modelLimits: [],
    settings: { ...base.settings, locale: "en" },
  };
}

describe("английский язык: карточка и формы", () => {
  it("карточки четырёх типов на английском без русских букв", () => {
    const cases: Array<{
      kind: "server" | "domain" | "subscription" | "balance";
      patch: Record<string, unknown>;
      expectText: string;
    }> = [
      {
        kind: "server",
        patch: { price: 20, currency: "USD", period: "month", paidUntil: "2026-11-21" },
        expectText: "Mark paid",
      },
      {
        kind: "domain",
        patch: { price: 12, currency: "USD", period: "year", paidUntil: "2026-11-21" },
        expectText: "Renew",
      },
      {
        kind: "subscription",
        patch: { price: 15, currency: "USD", period: "month", paidUntil: "2026-11-21" },
        expectText: "Pay",
      },
      {
        kind: "balance",
        patch: {
          price: null,
          currency: "USD",
          period: "month",
          paidUntil: "2026-11-21",
          balance: {
            amount: 100,
            dailySpend: 2,
            recordedAt: "2026-11-18T07:00:00.000Z",
            source: "manual",
          },
        },
        expectText: "Balance $100",
      },
    ];
    for (const { kind, patch, expectText } of cases) {
      const state = englishFixtureState(kind, patch);
      const rendered = renderPanel(state, { locale: "en" });
      const text = (document.body.textContent ?? "").replace(/\u00a0/g, " ");
      expect(text, kind).toContain(expectText);
      expect(text, kind).toContain("Edit");
      expect(text, kind).toContain("Remove");
      expect(cyrillicIn(document.body), kind).toEqual([]);
      rendered.unmount();
    }
  });

  it("история за последние 30 дней на английском без русских букв", () => {
    const base = englishFixtureState("server", {
      price: 20,
      currency: "USD",
      period: "month",
      paidUntil: "2026-11-21",
    });
    const resourceId = base.resources[0]!.id;
    const state: PultStateResponse = {
      ...base,
      incidents: [
        {
          id: "inc-recent-server",
          kind: "server",
          title: "prod-server не отвечает",
          resourceId,
          startedAt: "2026-11-16T05:28:00.000Z",
          endedAt: "2026-11-16T18:28:00.000Z",
        },
        {
          id: "inc-recent-site",
          kind: "site",
          title: "Сайт prod-server не отвечает",
          resourceId,
          startedAt: "2026-11-15T05:28:00.000Z",
          endedAt: "2026-11-15T06:28:00.000Z",
        },
      ],
    };
    renderPanel(state, { locale: "en" });
    const text = (document.body.textContent ?? "").replace(/\u00a0/g, " ");
    expect(text).toContain("Last 30 days");
    expect(text).toContain("November 16 prod-server is not responding");
    expect(text).toContain("November 15 Site prod-server is not responding");
    expect(cyrillicIn(document.body)).toEqual([]);
  });

  it("старые происшествия на английском без русских букв", () => {
    const base = englishFixtureState("server", {
      price: 20,
      currency: "USD",
      period: "month",
      paidUntil: "2026-11-21",
    });
    const resourceId = base.resources[0]!.id;
    const state: PultStateResponse = {
      ...base,
      incidents: [
        {
          id: "inc-old-server",
          kind: "server",
          title: "prod-server не отвечает",
          resourceId,
          startedAt: "2026-09-01T05:00:00.000Z",
          endedAt: "2026-09-01T06:00:00.000Z",
        },
      ],
    };
    renderPanel(state, { locale: "en" });
    const text = (document.body.textContent ?? "").replace(/\u00a0/g, " ");
    expect(text).toContain("Incidents");
    expect(text).toContain("prod-server is not responding");
    expect(text).not.toContain("Last 30 days");
    expect(cyrillicIn(document.body)).toEqual([]);
  });

  it("история переименованного ресурса на английском сохраняет имя из сохранённого заголовка", () => {
    const base = englishFixtureState("server", {
      price: 20,
      currency: "USD",
      period: "month",
      paidUntil: "2026-11-21",
    });
    const resourceId = base.resources[0]!.id;
    const state: PultStateResponse = {
      ...base,
      incidents: [
        {
          id: "inc-renamed-server",
          kind: "server",
          title: "old-name не отвечает",
          resourceId,
          startedAt: "2026-11-16T05:28:00.000Z",
          endedAt: "2026-11-16T18:28:00.000Z",
        },
        {
          id: "inc-renamed-site",
          kind: "site",
          title: "Сайт old-name не отвечает",
          resourceId,
          startedAt: "2026-09-01T05:00:00.000Z",
          endedAt: "2026-09-01T06:00:00.000Z",
        },
      ],
    };
    renderPanel(state, { locale: "en" });
    const text = (document.body.textContent ?? "").replace(/\u00a0/g, " ");
    expect(text).toContain("November 16 old-name is not responding");
    expect(text).toContain("Site old-name is not responding");
    expect(text).not.toContain("prod-server is not responding");
    expect(cyrillicIn(document.body)).toEqual([]);
  });

  it("правка из английской карточки открывает диалог на английском и подтверждает закрытие по-английски", () => {
    const state = englishFixtureState("server", {
      price: 20,
      currency: "USD",
      period: "month",
      paidUntil: "2026-11-21",
    });
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    const { controller, getPanels } = renderPanelWithEnv(state, undefined, "en");
    const api = getPanels();
    const env = {
      controller,
      phone: false,
      openPanel: api.openPanel,
      closePanel: api.closePanel,
      initialState: state,
      locale: "en" as const,
    };
    act(() => openResourcePanel(env, state.resources[0]!.id));
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    const dialog = screen.getByRole("dialog", { name: "Edit prod-server" });
    expect(within(dialog).getByText("Price and due date")).toBeTruthy();
    fireEvent.change(within(dialog).getByLabelText("Name"), { target: { value: "prod-renamed" } });
    fireEvent.keyDown(document, { key: "Escape" });
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(String(confirm.mock.calls[0]![0])).toBe("Close without saving changes?");
    expect(screen.getByRole("dialog", { name: "Edit prod-server" })).toBeTruthy();
  });

  it("формы добавления и правки, подсказки и ошибки полей на английском без русских букв", async () => {
    const state = englishFixtureState("server", {
      price: 20,
      currency: "USD",
      period: "month",
      paidUntil: "2026-11-21",
    });
    let patchCalls = 0;
    const fetchImpl = vi.fn(async (_input: string, init?: RequestInit) => {
      if (init?.method === "PATCH") {
        patchCalls += 1;
        return response(400, {
          error: "validation",
          details: { formErrors: [], fieldErrors: { siteUrl: ["Invalid url"] } },
        });
      }
      return response(200, state);
    });
    const { controller, getPanels } = renderPanelWithEnv(state, fetchImpl, "en");
    const api = getPanels();
    const env = {
      controller,
      phone: false,
      openPanel: api.openPanel,
      closePanel: api.closePanel,
      initialState: state,
      locale: "en" as const,
    };

    act(() => openResourceCreatePanel(env));
    let dialog = screen.getByRole("dialog", { name: "Add resource" });
    expect(within(dialog).getByText("New resource")).toBeTruthy();
    expect(within(dialog).getByText("Resource")).toBeTruthy();
    expect(within(dialog).getByLabelText("Name")).toBeTruthy();
    expect(within(dialog).getByLabelText("Type")).toBeTruthy();
    expect(within(dialog).getByLabelText("Price")).toBeTruthy();
    expect(cyrillicIn(dialog.querySelector(".sbody")!)).toEqual([]);
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    act(() => openResourceEditPanel(env, state.resources[0]!.id));
    dialog = screen.getByRole("dialog", { name: /Edit prod-server/ });
    expect(within(dialog).getByRole("group", { name: "Currency" })).toBeTruthy();
    expect(within(dialog).getByRole("group", { name: "Period" })).toBeTruthy();
    expect(within(dialog).getByRole("button", { name: "Monthly" })).toBeTruthy();
    expect(within(dialog).getByRole("button", { name: "Yearly" })).toBeTruthy();
    expect(within(dialog).getByRole("button", { name: "One-time" })).toBeTruthy();
    expect(within(dialog).getByRole("group", { name: "Payment method" })).toBeTruthy();
    expect(within(dialog).getByRole("button", { name: "I pay manually" })).toBeTruthy();
    expect(within(dialog).getByRole("button", { name: "Auto-charged" })).toBeTruthy();
    expect(within(dialog).getByText("Paid until")).toBeTruthy();
    expect(within(dialog).getByRole("button", { name: "Previous month" })).toBeTruthy();
    expect(within(dialog).getByRole("button", { name: "Next month" })).toBeTruthy();
    expect(
      within(dialog).getByRole("button", {
        name: "November 21, click to clear due date",
      }),
    ).toBeTruthy();
    expect(within(dialog).getByRole("button", { name: "November 28" })).toBeTruthy();
    expect(within(dialog).getByRole("group", { name: "Ownership" })).toBeTruthy();
    expect(within(dialog).getByRole("button", { name: "Mine" })).toBeTruthy();
    expect(within(dialog).getByRole("button", { name: "Not yours" })).toBeTruthy();
    expect(within(dialog).getByRole("switch", { name: "Required resource" })).toBeTruthy();
    for (const label of [
      "Name",
      "Type",
      "Hoster",
      "Location",
      "Console URL",
      "Site URL",
      "What stops without it",
      "Note",
      "Quota account",
      "Balance: amount",
      "Balance: daily spend",
    ]) {
      expect(within(dialog).getByLabelText(label), label).toBeTruthy();
    }
    expect(cyrillicIn(dialog.querySelector(".sbody")!)).toEqual([]);
    expect(cyrillicIn(dialog.querySelector(".sfoot")!)).toEqual([]);

    fireEvent.change(within(dialog).getByLabelText("Name"), { target: { value: "" } });
    fireEvent.change(within(dialog).getByLabelText("Price"), { target: { value: "abc" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => {
      const alerts = screen.getAllByRole("alert").map((node) => node.textContent ?? "");
      expect(alerts).toContain("Enter a name");
      expect(alerts).toContain("Price must be a number");
    });
    expect(cyrillicIn(dialog.querySelector(".sbody")!)).toEqual([]);

    fireEvent.change(within(dialog).getByLabelText("Name"), { target: { value: "prod-server" } });
    fireEvent.change(within(dialog).getByLabelText("Price"), { target: { value: "20" } });
    fireEvent.change(within(dialog).getByLabelText("Site URL"), { target: { value: "bad" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain(
        "Enter the full site URL starting with https://",
      );
    });
    expect(patchCalls).toBe(1);
    expect(cyrillicIn(dialog.querySelector(".sbody")!)).toEqual([]);
  });

  it("подключение сборщика на английском без русских букв", async () => {
    const base = englishFixtureState("server");
    const state: PultStateResponse = { ...base, measurements: [] };
    const command = "curl -fsSL https://pult.test/probe.sh | sh";
    const fetchImpl = vi.fn(async (input: string, init?: RequestInit) => {
      if (input === "/api/state") return response(200, state);
      if (input.includes("/builder-key") && init?.method === "POST") {
        return response(201, { installCommand: command });
      }
      return response(404, { error: "not_found" });
    });
    vi.stubGlobal("fetch", fetchImpl);
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    renderPanel(state, { locale: "en", fetchImpl });

    expect(screen.getByText("Connect server")).toBeTruthy();
    expect(screen.getByText(/The server has not sent measurements yet/)).toBeTruthy();
    expect(screen.getByRole("switch", { name: "Count containers" })).toBeTruthy();
    expect(screen.getByText("Gives the collector root-level access on this server")).toBeTruthy();
    expect(cyrillicIn(document.body)).toEqual([]);

    fireEvent.click(screen.getByRole("button", { name: "Get new command" }));
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(String(confirm.mock.calls[0]![0])).toContain("A new key revokes the old one");
    expect(await screen.findByText(command)).toBeTruthy();
    expect(screen.getByText(/The key is shown once/)).toBeTruthy();
    expect(screen.getByText("Waiting for the server")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Copy" })).toBeTruthy();
    expect(cyrillicIn(document.body)).toEqual([]);

    fireEvent.click(screen.getByRole("switch", { name: "Count containers" }));
    expect(screen.getByText(`${command} --docker`)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Copy" }));
    expect(await screen.findByText("Could not copy — select the command manually.")).toBeTruthy();
    expect(cyrillicIn(document.body)).toEqual([]);
  });
});

describe("подписка на ИИ: переключатель «Это ИИ»", () => {
  function subscriptionState(name: string, isAi: boolean | null): PultStateResponse {
    const base = resourceFixtureState("server");
    return {
      ...base,
      resources: [
        {
          ...base.resources[0]!,
          id: "sub",
          kind: "subscription",
          name,
          isAi,
          hoster: "Подписка",
          note: "",
        },
      ],
    };
  }

  it("Claude с isAi=null показывает включённый переключатель, но без клика поле не отправляется", async () => {
    const state = subscriptionState("Claude Max 20x", null);
    const patches: Array<Record<string, unknown>> = [];
    const fetchImpl = vi.fn(async (input: string, init?: RequestInit) => {
      if (init?.method === "PATCH") {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        patches.push(body);
        return response(200, { ...state.resources[0], ...body });
      }
      return response(200, state);
    });
    const { controller, getPanels } = renderPanelWithEnv(state, fetchImpl);
    act(() => openEdit(getPanels(), controller));
    const toggle = screen.getByRole("switch", { name: "Это ИИ" });
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    fireEvent.change(screen.getByLabelText("Заметка"), { target: { value: "правка" } });
    fireEvent.click(screen.getByRole("button", { name: "Сохранить" }));
    await waitFor(() => expect(patches).toHaveLength(1));
    expect(patches[0]).toEqual({ note: "правка" });
    expect("isAi" in patches[0]!).toBe(false);
  });

  it("Figma с isAi=null показывает выключенный переключатель; клик сохраняет true", async () => {
    const state = subscriptionState("Figma", null);
    const patches: Array<Record<string, unknown>> = [];
    const fetchImpl = vi.fn(async (input: string, init?: RequestInit) => {
      if (init?.method === "PATCH") {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        patches.push(body);
        return response(200, { ...state.resources[0], ...body });
      }
      return response(200, state);
    });
    const { controller, getPanels } = renderPanelWithEnv(state, fetchImpl);
    act(() => openEdit(getPanels(), controller));
    const toggle = screen.getByRole("switch", { name: "Это ИИ" });
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: "Сохранить" }));
    await waitFor(() => expect(patches).toHaveLength(1));
    expect(patches[0]).toEqual({ isAi: true });
  });

  it("Claude с isAi=false показывает выключенный переключатель; клик сохраняет false по смыслу и true по нажатию", async () => {
    const state = subscriptionState("Claude Max 20x", false);
    const patches: Array<Record<string, unknown>> = [];
    const fetchImpl = vi.fn(async (input: string, init?: RequestInit) => {
      if (init?.method === "PATCH") {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        patches.push(body);
        return response(200, { ...state.resources[0], ...body });
      }
      return response(200, state);
    });
    const { controller, getPanels } = renderPanelWithEnv(state, fetchImpl);
    act(() => openEdit(getPanels(), controller));
    const toggle = screen.getByRole("switch", { name: "Это ИИ" });
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-checked")).toBe("true");
  });

  it("новая подписка: переключатель показывает итог по названию, без клика в POST нет isAi", async () => {
    const state = resourceFixtureState("empty-fields");
    const posts: Array<Record<string, unknown>> = [];
    const fetchImpl = vi.fn(async (input: string, init?: RequestInit) => {
      if (input === "/api/resources" && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        posts.push(body);
        return response(201, { ...state.resources[0], ...body, id: "new-sub" });
      }
      return response(200, state);
    });
    const { controller, getPanels } = renderPanelWithEnv(state, fetchImpl);
    const api = getPanels();
    act(() =>
      openResourceCreatePanel({
        controller,
        phone: false,
        openPanel: api.openPanel,
        closePanel: api.closePanel,
        initialState: state,
      }),
    );
    fireEvent.change(screen.getByLabelText("Вид"), { target: { value: "subscription" } });
    fireEvent.change(screen.getByLabelText("Название"), {
      target: { value: "Claude Max 20x" },
    });
    expect(screen.getByRole("switch", { name: "Это ИИ" }).getAttribute("aria-checked")).toBe(
      "true",
    );
    fireEvent.click(screen.getByRole("button", { name: "Сохранить" }));
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]).toMatchObject({ kind: "subscription", name: "Claude Max 20x" });
    expect("isAi" in posts[0]!).toBe(false);
  });
});

describe("карточка подписки: последняя оплата и ключ сборщика", () => {
  it("показывает последнюю оплату и выдаёт ключ сборщика без команды установки", async () => {
    const base = resourceFixtureState("server");
    const state: PultStateResponse = {
      ...base,
      resources: [
        {
          ...base.resources[0]!,
          id: "sub",
          kind: "subscription",
          name: "Claude Max",
          price: 1200,
          currency: "RUB",
          period: "month",
          paidUntil: "2026-12-18",
          hoster: "Подписка",
          note: "",
        },
      ],
      measurements: [],
      checks: [],
      incidents: [],
      payments: [],
      paymentLog: [
        {
          id: 7,
          resourceId: "sub",
          paidAt: "2026-11-18T00:00:00.000Z",
          fromPaidUntil: "2026-10-15",
          toPaidUntil: "2026-12-18",
          paymentDay: 18,
          source: "manual",
          amount: 1200,
        },
      ],
    };
    const command = "curl -fsSL https://pult.example/probe.sh | sh -s -- https://pult.example key-once";
    const fetchImpl = vi.fn(async (input: string, init?: RequestInit) => {
      if (input === "/api/state") return response(200, state);
      if (input === "/api/resources/sub/builder-key" && init?.method === "POST") {
        return response(201, { token: "key-once", installCommand: command });
      }
      return response(404, { error: "not_found" });
    });
    vi.stubGlobal("fetch", fetchImpl);
    vi.spyOn(window, "confirm").mockReturnValue(true);
    const { controller, getPanels } = renderPanelWithEnv(state, fetchImpl);
    act(() => openResource(getPanels(), controller));

    const text = (document.body.textContent ?? "").replace(/\u00a0/g, " ");
    expect(text).toContain("Последняя оплата");
    expect(text).toContain("18 ноября");
    expect(text).toContain("1 200 ₽");

    fireEvent.click(screen.getByRole("button", { name: /ключ сборщика/i }));
    expect(await screen.findByText("key-once")).toBeTruthy();
    expect(document.body.textContent ?? "").not.toContain("probe.sh");
    expect(document.body.textContent ?? "").not.toContain(command);
    expect(screen.getByText(/Ключ виден один раз/)).toBeTruthy();
    expect(controller.getSnapshot().data?.resources[0]?.id).toBe("sub");
  });
});

describe("карточка долларового баланса: ключ сборщика остатка", () => {
  it("выдаёт ключ сборщика и показывает именно ключ, а не команду сервера", async () => {
    const base = resourceFixtureState("server");
    const state: PultStateResponse = {
      ...base,
      resources: [
        {
          ...base.resources[0]!,
          id: "bal",
          kind: "balance",
          name: "xAI API",
          price: null,
          currency: "USD",
          period: null,
          paidUntil: null,
          hoster: "xAI",
          note: "",
          balance: {
            amount: 12.5,
            dailySpend: null,
            recordedAt: "2026-11-18T09:00:00.000Z",
            source: "xai",
          },
        },
      ],
      measurements: [],
      checks: [],
      incidents: [],
      payments: [],
      paymentLog: [],
    };
    const fetchImpl = vi.fn(async (input: string, init?: RequestInit) => {
      if (input === "/api/state") return response(200, state);
      if (input === "/api/resources/bal/builder-key" && init?.method === "POST") {
        return response(201, {
          token: "balance-key-once",
          installCommand: "curl -fsSL https://pult.example/probe.sh | sh",
        });
      }
      return response(404, { error: "not_found" });
    });
    vi.stubGlobal("fetch", fetchImpl);
    vi.spyOn(window, "confirm").mockReturnValue(true);
    const { controller, getPanels } = renderPanelWithEnv(state, fetchImpl);
    act(() => openResource(getPanels(), controller));

    expect(screen.getByText("Сборщик остатка")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /ключ сборщика/i }));
    expect(await screen.findByText("balance-key-once")).toBeTruthy();
    expect(document.body.textContent ?? "").not.toContain("probe.sh");
    expect(screen.getByText(/Ключ виден один раз/)).toBeTruthy();
    expect(fetchImpl).toHaveBeenCalledWith(
      "/api/resources/bal/builder-key",
      expect.objectContaining({ method: "POST" }),
    );
  });

  it("у подключённого баланса сборщик остатка в карточке не предлагается", async () => {
    const base = resourceFixtureState("server");
    const state: PultStateResponse = {
      ...base,
      resources: [
        {
          ...base.resources[0]!,
          id: "bal",
          kind: "balance",
          name: "OpenRouter",
          price: null,
          currency: "USD",
          period: null,
          paidUntil: null,
          hoster: "OpenRouter",
          note: "",
          balance: {
            amount: 12.5,
            dailySpend: null,
            recordedAt: "2026-11-18T09:00:00.000Z",
            source: "openrouter",
          },
        },
      ],
      measurements: [],
      checks: [],
      incidents: [],
      payments: [],
      paymentLog: [],
    };
    const fetchImpl = vi.fn(async (input: string) => {
      if (input === "/api/state") return response(200, state);
      if (input === "/api/connections") {
        return response(200, {
          available: true,
          connections: [
            {
              service: "openrouter",
              resourceId: "bal",
              updatedAt: state.now,
              polledAt: null,
              pollResult: null,
              pollReason: null,
            },
          ],
        });
      }
      return response(404, { error: "not_found" });
    });
    const { controller, getPanels } = renderPanelWithEnv(state, fetchImpl);
    act(() => openResource(getPanels(), controller));
    await waitFor(() => {
      expect(fetchImpl.mock.calls.some(([url]) => url === "/api/connections")).toBe(true);
    });
    await waitFor(() => {
      expect(screen.queryByText("Сборщик остатка")).toBeNull();
    });
  });

  it("у рублёвого баланса и у баланса в ГБ ключа сборщика остатка нет", async () => {
    const base = resourceFixtureState("server");
    for (const overrides of [
      { currency: "RUB" as const },
      {
        currency: "USD" as const,
        balance: {
          amount: 5,
          dailySpend: null,
          recordedAt: "2026-11-18T09:00:00.000Z",
          source: "manual" as const,
          unit: "GB" as const,
        },
      },
    ]) {
      cleanup();
      const state: PultStateResponse = {
        ...base,
        resources: [
          {
            ...base.resources[0]!,
            id: "bal",
            kind: "balance",
            name: "Баланс",
            price: null,
            period: null,
            paidUntil: null,
            note: "",
            ...overrides,
          },
        ],
        measurements: [],
        checks: [],
        incidents: [],
        payments: [],
        paymentLog: [],
      };
      const fetchImpl = vi.fn(async () => response(200, state));
      const { controller, getPanels } = renderPanelWithEnv(state, fetchImpl);
      act(() => openResource(getPanels(), controller));
      expect(screen.queryByText("Сборщик остатка")).toBeNull();
    }
  });
});

describe("карточка баланса AnyModel: пометка о пересчёте с курсом", () => {
  it("показывает пересчёт из токенов с курсом на ru и en", async () => {
    const base = fixture();
    const state = fixture({
      resources: [
        {
          ...base.resources[0]!,
          id: "firstvds-main",
          kind: "balance",
          name: "AnyModel",
          price: null,
          currency: "USD",
          period: null,
          paidUntil: null,
          balance: {
            amount: 0.1,
            dailySpend: null,
            recordedAt: base.now,
            source: "anymodel",
          },
        },
      ],
    });
    const fetchImpl = vi.fn(async (input: string) => {
      if (input === "/api/connections") {
        return response(200, {
          available: true,
          connections: [
            {
              service: "anymodel",
              resourceId: "firstvds-main",
              updatedAt: state.now,
              polledAt: state.now,
              pollResult: "ok",
              pollReason: "ok",
              rate: 0.05,
            },
          ],
        });
      }
      if (input === "/api/state") return response(200, state);
      return response(404, { error: "not_found" });
    });

    const ru = renderPanel(state, { fetchImpl, locale: "ru" });
    expect(
      await screen.findByText(
        "Сумма — пересчёт из токенов AnyModel по курсу $0,05 за 1 млн токенов.",
      ),
    ).toBeTruthy();
    const text = (document.body.textContent ?? "").replace(/\u00a0/g, " ");
    expect(text).toContain("Остаток $0,10");
    ru.unmount();

    const en = renderPanel(state, { fetchImpl, locale: "en" });
    expect(
      await screen.findByText(
        "The amount is converted from AnyModel tokens at $0.05 per 1M tokens.",
      ),
    ).toBeTruthy();
    en.unmount();
  });
});
