// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { measurementSchema, resourceSchema } from "../contract/index";
import { App, loginPhaseFromSearch, parseInviteCode, parseViewPath, pathForView } from "./App";
import { Header } from "./Header";
import type { PultStateResponse } from "./state";

function fixture(overrides: Partial<PultStateResponse> = {}): PultStateResponse {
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
      locale: "ru",
    },
    now: "2026-11-18T10:00:00.000Z",
    ...overrides,
  };
}

function resource(id: string, paidUntil: string, kind: "server" | "domain" = "server") {
  return resourceSchema.parse({
    id,
    kind,
    name: id,
    price: null,
    currency: null,
    period: "month",
    paidUntil,
    payment: "manual",
    ownership: "own",
    projectIds: [],
  });
}

function response(status: number, body: unknown): Response {
  return {
    status,
    ok: status >= 200 && status < 300,
    json: async () => body,
  } as unknown as Response;
}

beforeEach(() => {
  vi.stubGlobal("navigator", { languages: ["ru-RU", "ru"], language: "ru-RU" });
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

describe("шапка Пульта", () => {
  it("считает красные и жёлтые строки через counts и показывает число ресурсов", () => {
    const state = fixture({
      resources: [
        resource("overdue", "2026-11-17"),
        resource("soon", "2026-11-20"),
        resource("calm", "2026-12-30"),
      ],
    });
    const { rerender } = render(
      <Header
        state={state}
        view="time"
        phone={false}
        offlineSince={null}
        onView={() => {}}
        onResources={() => {}}
        onSettings={() => {}}
      />,
    );
    expect(screen.getByRole("img", { name: "Красных 1, жёлтых 1" })).toBeTruthy();
    expect(screen.getByRole("button", { name: /Ресурсы\s*3/ })).toBeTruthy();

    rerender(
      <Header
        state={state}
        view="links"
        phone
        offlineSince={null}
        onView={() => {}}
        onResources={() => {}}
        onSettings={() => {}}
      />,
    );
    expect(screen.getByRole("button", { name: "Все ресурсы" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Ресурсы\s*3/ })).toBeNull();
  });

  it("в тихий день со свежим замером показывает зелёную точку и «Всё в порядке»", () => {
    const measurement = measurementSchema.parse({
      id: "m-calm",
      resourceId: "calm",
      measuredAt: "2026-11-18T09:59:00.000Z",
      cpuPercent: 1,
      memoryUsedGb: 1,
      memoryTotalGb: 2,
      diskPercent: 10,
      containers: null,
      startedAt: null,
      rebootPending: false,
    });
    render(
      <Header
        state={fixture({
          resources: [resource("calm", "2026-12-30")],
          measurements: [measurement],
        })}
        view="time"
        phone={false}
        offlineSince={null}
        onView={() => {}}
        onResources={() => {}}
        onSettings={() => {}}
      />,
    );
    expect(screen.getByRole("img", { name: "Всё в порядке" })).toBeTruthy();
  });

  it("без единого замера и проблем не пишет «Всё в порядке»", () => {
    render(
      <Header
        state={fixture({ resources: [resource("calm", "2026-12-30")] })}
        view="time"
        phone={false}
        offlineSince={null}
        onView={() => {}}
        onResources={() => {}}
        onSettings={() => {}}
      />,
    );
    expect(screen.queryByRole("img", { name: "Всё в порядке" })).toBeNull();
    expect(
      screen.getByRole("img", { name: "Проблем не видно, данных пока нет" }),
    ).toBeTruthy();
  });
});

describe("адрес вида и экраны входа", () => {
  it("разбирает пути вида и строит обратные адреса", () => {
    expect(parseViewPath("/")).toBe("time");
    expect(parseViewPath("/links")).toBe("links");
    expect(parseViewPath("/calendar")).toBe("cal");
    expect(parseViewPath("/calendar/2026-11")).toBe("cal");
    expect(parseViewPath("/calendar/2026-13")).toBeNull();
    expect(parseViewPath("/resources")).toBe("resources");
    expect(parseViewPath("/unknown")).toBeNull();
    expect(pathForView("time")).toBe("/");
    expect(pathForView("links")).toBe("/links");
    expect(pathForView("cal")).toBe("/calendar");
    expect(pathForView("resources")).toBe("/resources");
    expect(loginPhaseFromSearch("?why=wrong")).toBe("wrong");
    expect(loginPhaseFromSearch("?why=invite")).toBe("invite");
    expect(loginPhaseFromSearch("?why=old")).toBe("old");
    expect(loginPhaseFromSearch("?why=off")).toBe("off");
    expect(parseInviteCode("/invite/abc_123")).toBe("abc_123");
    expect(parseInviteCode("/invite/")).toBeNull();
    expect(parseInviteCode("/login")).toBeNull();
    expect(loginPhaseFromSearch("?check=1")).toBe("check");
    expect(loginPhaseFromSearch("")).toBe("in");
  });

  it("401 показывает экран входа, а /login?why=... — нужные кадры", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => response(401, { error: "unauthorized" })));
    const { unmount } = render(<App />);
    expect(await screen.findByRole("button", { name: "Войти через Taskless" })).toBeTruthy();
    unmount();

    window.history.replaceState(null, "", "/login?why=wrong");
    const wrong = render(<App />);
    expect(screen.getByRole("heading", { name: "Нет доступа" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Сменить аккаунт" })).toBeTruthy();
    wrong.unmount();

    window.history.replaceState(null, "", "/login?why=invite");
    const invite = render(<App />);
    expect(screen.getByRole("heading", { name: "Нужно приглашение" })).toBeTruthy();
    expect(screen.getByText("Попросите ссылку у того, кто вас позвал")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Сменить аккаунт" })).toBeTruthy();
    invite.unmount();

    window.history.replaceState(null, "", "/login?why=old");
    const old = render(<App />);
    expect(screen.getByRole("heading", { name: "Ссылка не действует" })).toBeTruthy();
    expect(screen.getByText("Её уже открыли или прошло 7 дней")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Войти через Taskless" }).getAttribute("href")).toBe(
      "/auth/login",
    );
    expect(screen.getByText("Если вы уже пользуетесь Пультом, просто войдите.")).toBeTruthy();
    old.unmount();

    window.history.replaceState(null, "", "/login?why=off");
    const off = render(<App />);
    expect(screen.getByRole("heading", { name: "Taskless не отвечает" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Попробовать снова" })).toBeTruthy();
    off.unmount();

    window.history.replaceState(null, "", "/login?check=1");
    render(<App />);
    expect(screen.getByRole("status").textContent).toContain("Проверяем вход");
  });

  it("/invite/<код>: пока ответ не пришёл — экран без имени и рабочая ссылка; ok с именем меняет заголовок, /api/state не запрашивается", async () => {
    let resolveStatus!: (value: Response) => void;
    const pending = new Promise<Response>((resolve) => {
      resolveStatus = resolve;
    });
    const fetchMock = vi.fn((input: string) => {
      if (input === "/auth/invite/abc_123") return pending;
      return Promise.resolve(response(404, { error: "not_found" }));
    });
    vi.stubGlobal("fetch", fetchMock);
    window.history.replaceState(null, "", "/invite/abc_123");
    const { unmount } = render(<App />);

    expect(screen.getByRole("heading", { name: "Вас зовут в Пульт" })).toBeTruthy();
    expect(screen.getByText("Серверы, домены и оплаты в одном месте")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Войти через Taskless" }).getAttribute("href")).toBe(
      "/auth/login?invite=abc_123",
    );
    expect(screen.getByText("Если аккаунта нет, заведёте его там же.")).toBeTruthy();
    expect(window.location.pathname).toBe("/invite/abc_123");
    expect(fetchMock.mock.calls.some(([input]) => input === "/api/state")).toBe(false);

    await act(async () => {
      resolveStatus(response(200, { status: "ok", inviter: "Илья" }));
    });
    expect(await screen.findByRole("heading", { name: "Илья зовёт в Пульт" })).toBeTruthy();
    expect(screen.getByText("Серверы, домены и оплаты в одном месте")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Войти через Taskless" }).getAttribute("href")).toBe(
      "/auth/login?invite=abc_123",
    );
    expect(screen.getByText("Если аккаунта нет, заведёте его там же.")).toBeTruthy();
    expect(fetchMock.mock.calls.some(([input]) => input === "/api/state")).toBe(false);
    unmount();
  });

  it("/invite/<код>: ok без имени, dead и ошибка сети дают тексты макета и нужные ссылки", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string) =>
        input === "/auth/invite/no-name"
          ? response(200, { status: "ok", inviter: null })
          : response(404, { error: "not_found" }),
      ),
    );
    window.history.replaceState(null, "", "/invite/no-name");
    const noName = render(<App />);
    expect(await screen.findByRole("heading", { name: "Вас зовут в Пульт" })).toBeTruthy();
    expect(screen.getByText("Серверы, домены и оплаты в одном месте")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Войти через Taskless" }).getAttribute("href")).toBe(
      "/auth/login?invite=no-name",
    );
    expect(screen.getByText("Если аккаунта нет, заведёте его там же.")).toBeTruthy();
    noName.unmount();

    vi.stubGlobal("fetch", vi.fn(async () => response(200, { status: "dead" })));
    window.history.replaceState(null, "", "/invite/dead-code");
    const dead = render(<App />);
    expect(await screen.findByRole("heading", { name: "Ссылка не действует" })).toBeTruthy();
    expect(screen.getByText("Её уже открыли или прошло 7 дней")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Войти через Taskless" }).getAttribute("href")).toBe(
      "/auth/login",
    );
    expect(screen.getByText("Если вы уже пользуетесь Пультом, просто войдите.")).toBeTruthy();
    expect(window.location.pathname).toBe("/invite/dead-code");
    dead.unmount();

    const fetchMock = vi.fn(async (_input: string): Promise<Response> => {
      throw new Error("сеть недоступна");
    });
    vi.stubGlobal("fetch", fetchMock);
    window.history.replaceState(null, "", "/invite/net-err");
    const failed = render(<App />);
    expect(screen.getByRole("heading", { name: "Вас зовут в Пульт" })).toBeTruthy();
    expect(screen.getByText("Серверы, домены и оплаты в одном месте")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Войти через Taskless" }).getAttribute("href")).toBe(
      "/auth/login?invite=net-err",
    );
    expect(screen.getByText("Если аккаунта нет, заведёте его там же.")).toBeTruthy();
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/auth/invite/net-err", expect.anything()));
    expect(fetchMock.mock.calls.some(([input]) => input === "/api/state")).toBe(false);
    expect(window.location.pathname).toBe("/invite/net-err");
    failed.unmount();
  });

  it("вид из адреса и запомненный вид: / запоминает выбор, переключатель пишет в адрес", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => response(200, fixture())));
    localStorage.setItem("pult.view", "cal");
    window.history.replaceState(null, "", "/");
    render(<App />);
    expect(await screen.findByRole("heading", { name: "Пульт" })).toBeTruthy();
    expect(window.location.pathname).toBe("/calendar");
    expect(screen.getByRole("button", { name: "Календарь" }).getAttribute("aria-pressed")).toBe(
      "true",
    );

    fireEvent.click(screen.getByRole("button", { name: "Связи" }));
    await waitFor(() => expect(window.location.pathname).toBe("/links"));
    expect(localStorage.getItem("pult.view")).toBe("links");
    expect(screen.getByRole("button", { name: "Связи" }).getAttribute("aria-pressed")).toBe("true");
    cleanup();

    // Перезагрузка на /calendar/ГГГГ-ММ остаётся на месте и открывает «Календарь».
    window.history.replaceState(null, "", "/calendar/2026-11");
    render(<App />);
    expect(await screen.findByRole("heading", { name: "Пульт" })).toBeTruthy();
    expect(window.location.pathname).toBe("/calendar/2026-11");
    expect(screen.getByRole("button", { name: "Календарь" }).getAttribute("aria-pressed")).toBe(
      "true",
    );
  });

  it("на телефоне переключатель четырёх видов внизу во всех видах, /load открывает «Нагрузку»", async () => {
    window.history.replaceState(null, "", "/load");
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 390 });
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 844 });
    const data = fixture({ resources: [resource("srv", "2026-12-30")] });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string) => {
        if (input === "/api/state") return response(200, data);
        if (input.startsWith("/api/load")) {
          return response(200, {
            range: "day",
            servers: { srv: [] },
            forecast: { srv: [] },
          });
        }
        return response(404, { error: "not_found" });
      }),
    );
    render(<App />);
    expect(await screen.findByRole("heading", { name: "Пульт" })).toBeTruthy();
    expect(window.location.pathname).toBe("/load");
    const labels = ["Сроки", "Связи", "Календарь", "Нагрузка"];
    const paths = ["/", "/links", "/calendar", "/load"];
    expect(
      [...document.querySelectorAll("nav.dock button")].map((button) => button.textContent),
    ).toEqual(labels);
    expect(document.querySelector(".scroll.main .top .views")).toBeNull();
    for (let index = 0; index < labels.length; index += 1) {
      const button = [...document.querySelectorAll<HTMLButtonElement>("nav.dock button")].find(
        (item) => item.textContent === labels[index],
      )!;
      fireEvent.click(button);
      await waitFor(() => expect(window.location.pathname).toBe(paths[index]));
      expect(document.querySelector("nav.dock")).toBeTruthy();
      expect(
        document.querySelector("nav.dock button[aria-pressed=true]")?.textContent,
      ).toBe(labels[index]);
      expect(document.querySelector(".scroll.main .top .views")).toBeNull();
    }
  });
});

describe("телефонный док, фокус и контраст", () => {
  it("док учитывает safe-area iPhone, фокус виден и на ссылках, приглушённый текст не ниже порога", () => {
    const css = readFileSync(resolve(process.cwd(), "src/web/style.css"), "utf8");
    const html = readFileSync(resolve(process.cwd(), "src/web/index.html"), "utf8");
    expect(html).toContain("viewport-fit=cover");
    expect(css).toMatch(
      /\.dock\{[^}]*padding:8px 12px calc\(16px \+ env\(safe-area-inset-bottom\)\)/,
    );
    expect(css).toMatch(
      /\.phone \.scroll\.main\{bottom:calc\(74px \+ env\(safe-area-inset-bottom\)\)\}/,
    );
    expect(css).toMatch(
      /\[data-board\] :is\(button,input,a,select,textarea\):focus-visible\{outline:2px solid var\(--blue-ink\)/,
    );
    expect(css).toMatch(/\.lr\.stale \.nums,\.lr\.stale \.fr\{opacity:\.7\}/);
    expect(css).toMatch(/\.ph\.stale \.fr\{opacity:\.7\}/);
    expect(css).toMatch(/\[data-board\] \.pill:disabled\{opacity:\.7\}/);
  });
});

describe("панель и история видов", () => {
  it("переход по виду при открытой панели закрывает её и не тащит токен панели в историю", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => response(200, fixture({ resources: [resource("srv", "2026-12-30")] }))),
    );
    window.history.replaceState(null, "", "/");
    render(<App />);
    expect(await screen.findByRole("heading", { name: "Пульт" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Настройки" }));
    expect(screen.getByRole("dialog", { name: "Настройки" })).toBeTruthy();
    expect((window.history.state as { pultPanel?: number }).pultPanel).toBeTypeOf("number");

    fireEvent.click(screen.getByRole("button", { name: "Связи" }));
    await waitFor(() => expect(window.location.pathname).toBe("/links"));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByRole("button", { name: "Связи" }).getAttribute("aria-pressed")).toBe(
      "true",
    );
    expect(
      (window.history.state as { pultPanel?: number } | null)?.pultPanel,
    ).toBeUndefined();
  });

  it("после перезагрузки убирает старый токен панели из history.state", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => response(401, { error: "unauthorized" })));
    window.history.replaceState({ pultPanel: 7 }, "", "/login");
    render(<App />);
    expect(await screen.findByRole("button", { name: "Войти через Taskless" })).toBeTruthy();
    expect(
      (window.history.state as { pultPanel?: number } | null)?.pultPanel,
    ).toBeUndefined();
  });
});

describe("401 при открытой форме", () => {
  it("опрос вернул 401 при изменённой форме: вход показан поверх, форма с введённым осталась", async () => {
    const data = fixture({ resources: [resource("srv", "2026-12-30")] });
    let unauthorized = false;
    const fetchMock = vi.fn(async (input: string, init?: RequestInit) => {
      if (input === "/api/state") {
        return unauthorized
          ? response(401, { error: "unauthorized" })
          : response(200, data);
      }
      if (input === "/api/resources/srv" && init?.method === "PATCH") {
        return response(500, { error: "boom" });
      }
      return response(404, { error: "not_found" });
    });
    vi.stubGlobal("fetch", fetchMock);
    window.history.replaceState(null, "", "/resources");
    render(<App />);
    expect(await screen.findByRole("heading", { name: /Ресурсы/ })).toBeTruthy();
    fireEvent.click(await screen.findByRole("button", { name: /srv/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Изменить" }));
    const note = screen.getByLabelText("Заметка") as HTMLTextAreaElement;
    fireEvent.change(note, { target: { value: "черновик" } });

    unauthorized = true;
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });

    // Вход — в новой вкладке: переход в этой же стёр бы введённое.
    const login = await screen.findByRole("link", { name: "Войти через Taskless" });
    expect(login.getAttribute("href")).toBe("/auth/login");
    expect(login.getAttribute("target")).toBe("_blank");
    expect(screen.getByRole("alert").textContent).toContain("Введённое осталось в форме");
    const still = screen.getByLabelText("Заметка") as HTMLTextAreaElement;
    expect(still.value).toBe("черновик");
    expect(still.disabled).toBe(false);
    expect(still.readOnly).toBe(false);
    const save = screen.getByRole("button", { name: "Сохранить" }) as HTMLButtonElement;
    await waitFor(() => expect(save.disabled).toBe(true));
    fireEvent.click(save);
    expect(
      fetchMock.mock.calls.some(([, init]) => init?.method === "PATCH"),
    ).toBe(false);

    // С клавиатуры до входа можно дойти: он последний в круге панели.
    (document.activeElement as HTMLElement | null)?.blur();
    fireEvent.keyDown(document, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(login);

    // Вошли в соседней вкладке и вернулись: форма жива, сохранить можно.
    unauthorized = false;
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await waitFor(() =>
      expect(screen.queryByRole("link", { name: "Войти через Taskless" })).toBeNull(),
    );
    expect((screen.getByLabelText("Заметка") as HTMLTextAreaElement).value).toBe("черновик");
    const saveAgain = screen.getByRole("button", { name: "Сохранить" }) as HTMLButtonElement;
    await waitFor(() => expect(saveAgain.disabled).toBe(false));
    fireEvent.click(saveAgain);
    await waitFor(() =>
      expect(fetchMock.mock.calls.some(([, init]) => init?.method === "PATCH")).toBe(true),
    );
  });

  it("401 в ответ на сохранение сразу предлагает вход и блокирует «Сохранить»", async () => {
    const data = fixture({ resources: [resource("srv", "2026-12-30")] });
    const fetchMock = vi.fn(async (input: string, init?: RequestInit) =>
      input === "/api/state"
        ? response(200, data)
        : init?.method === "PATCH"
          ? response(401, { error: "unauthorized" })
          : response(404, { error: "not_found" }),
    );
    vi.stubGlobal("fetch", fetchMock);
    window.history.replaceState(null, "", "/resources");
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: /srv/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Изменить" }));
    fireEvent.change(screen.getByLabelText("Заметка"), { target: { value: "черновик" } });
    fireEvent.click(screen.getByRole("button", { name: "Сохранить" }));

    expect(await screen.findByRole("link", { name: "Войти через Taskless" })).toBeTruthy();
    expect((screen.getByLabelText("Заметка") as HTMLTextAreaElement).value).toBe("черновик");
    const save = screen.getByRole("button", { name: "Сохранить" }) as HTMLButtonElement;
    await waitFor(() => expect(save.disabled).toBe(true));
    expect(screen.queryByText(/Не удалось сохранить/)).toBeNull();
  });

  it("первый запуск: 401 на добавление не стирает введённое, после входа можно добавить", async () => {
    let unauthorized = true;
    const posts = vi.fn();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string, init?: RequestInit) => {
        if (input === "/api/state") return response(200, fixture());
        if (init?.method !== "POST") return response(404, { error: "not_found" });
        posts();
        return unauthorized
          ? response(401, { error: "unauthorized" })
          : response(201, { id: "new", kind: "subscription", name: "Kimi Code" });
      }),
    );
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "Добавить самому" }));
    fireEvent.click(await screen.findByRole("button", { name: "Подписка" }));
    fireEvent.change(screen.getByLabelText("Название"), { target: { value: "Kimi Code" } });
    fireEvent.click(screen.getByRole("button", { name: "Добавить" }));

    expect(await screen.findByRole("link", { name: "Войти через Taskless" })).toBeTruthy();
    expect((screen.getByLabelText("Название") as HTMLInputElement).value).toBe("Kimi Code");
    const add = () => screen.getByRole("button", { name: "Добавить" }) as HTMLButtonElement;
    await waitFor(() => expect(add().disabled).toBe(true));

    unauthorized = false;
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await waitFor(() => expect(add().disabled).toBe(false));
    expect((screen.getByLabelText("Название") as HTMLInputElement).value).toBe("Kimi Code");
    fireEvent.click(add());
    await waitFor(() => expect(posts).toHaveBeenCalledTimes(2));
  });

  it("401 без изменённой формы показывает только вход, как раньше", async () => {
    const data = fixture({ resources: [resource("srv", "2026-12-30")] });
    let unauthorized = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        unauthorized
          ? response(401, { error: "unauthorized" })
          : response(200, data),
      ),
    );
    window.history.replaceState(null, "", "/resources");
    render(<App />);
    expect(await screen.findByRole("heading", { name: /Ресурсы/ })).toBeTruthy();

    unauthorized = true;
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(await screen.findByRole("button", { name: "Войти через Taskless" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: /Ресурсы/ })).toBeNull();
  });
});
