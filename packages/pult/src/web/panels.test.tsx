// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { PanelHost, PanelProvider, usePanels } from "./panels";
import { PultStateController, type PultStateResponse } from "./state";
import { openResourceEditPanel, openResourcePanel } from "./resource";
import { resourceFixtureState } from "./resource/fixture";

function response(status: number, body: unknown): Response {
  return {
    status,
    ok: status >= 200 && status < 300,
    json: async () => body,
  } as unknown as Response;
}

function stateWithTwo(): PultStateResponse {
  const base = resourceFixtureState("server");
  const first = base.resources[0]!;
  const second = {
    ...first,
    id: "second-res",
    name: "second-res",
    price: 500,
    paidUntil: "2026-12-25",
    projectIds: [],
  };
  return { ...base, resources: [first, second] };
}

function makeController(
  state: PultStateResponse,
  fetchImpl?: (input: string, init?: RequestInit) => Promise<Response>,
) {
  const controller = new PultStateController({
    fetchImpl: fetchImpl ?? (async () => response(200, state)),
    document: null,
    now: () => Date.parse(state.now),
  });
  controller.replaceState(state);
  return controller;
}

function Board({
  controller,
  state,
  phone,
}: {
  controller: PultStateController;
  state: PultStateResponse;
  phone: boolean;
}) {
  return (
    <PanelProvider phone={phone}>
      <div data-board className={`board ${phone ? "phone" : "desktop"}`}>
        <div className="host">
          <Page controller={controller} state={state} phone={phone} />
        </div>
      </div>
    </PanelProvider>
  );
}

function Page({
  controller,
  state,
  phone,
}: {
  controller: PultStateController;
  state: PultStateResponse;
  phone: boolean;
}) {
  const panels = usePanels();
  const env = {
    controller,
    phone,
    openPanel: panels.openPanel,
    closePanel: panels.closePanel,
    initialState: state,
  };
  return (
    <div className="scroll main time">
      <output data-testid="stack">
        {panels.stack.map((entry) => entry.spec.ariaLabel ?? entry.spec.title).join("|")}
      </output>
      <button type="button" onClick={() => openResourcePanel(env, "firstvds-main", { replace: true })}>
        Строка А
      </button>
      <button type="button" onClick={() => openResourcePanel(env, "second-res", { replace: true })}>
        Строка Б
      </button>
      <button
        type="button"
        onClick={() => openResourceEditPanel(env, "firstvds-main")}
      >
        Открыть А
      </button>
      <PanelHost />
    </div>
  );
}

function renderBoard(
  state: PultStateResponse,
  options: {
    phone?: boolean;
    controller?: PultStateController;
    fetchImpl?: (input: string, init?: RequestInit) => Promise<Response>;
  } = {},
) {
  const controller = options.controller ?? makeController(state, options.fetchImpl);
  const phone = options.phone ?? false;
  const utils = render(<Board controller={controller} state={state} phone={phone} />);
  return {
    ...utils,
    controller,
    rerenderBoard: (nextPhone: boolean) =>
      utils.rerender(<Board controller={controller} state={state} phone={nextPhone} />),
  };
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
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(() => null);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  window.history.replaceState(null, "", "/");
});

describe("стек панелей", () => {
  it("форма А изменена, клик по строке Б на десктопе: вопрос, отказ оставляет форму, согласие заменяет стек", () => {
    const state = stateWithTwo();
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    renderBoard(state);

    fireEvent.click(screen.getByRole("button", { name: "Открыть А" }));
    fireEvent.change(screen.getByLabelText("Цена"), { target: { value: "3100" } });
    expect(screen.getByTestId("stack").textContent).toBe("Изменить firstvds-main");

    fireEvent.click(screen.getByRole("button", { name: "Строка Б" }));
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(confirm).toHaveBeenCalledWith("Закрыть без сохранения изменений?");
    expect(screen.getByTestId("stack").textContent).toBe("Изменить firstvds-main");
    expect((screen.getByLabelText("Цена") as HTMLInputElement).value).toBe("3100");

    confirm.mockReturnValue(true);
    fireEvent.click(screen.getByRole("button", { name: "Строка Б" }));
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId("stack").textContent).toBe("Ресурс second-res");
    expect(screen.queryByLabelText("Цена")).toBeNull();
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
  });

  it("клик по строке уже открытой нижней панели возвращает к ней", () => {
    const state = stateWithTwo();
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    renderBoard(state);

    fireEvent.click(screen.getByRole("button", { name: "Строка А" }));
    expect(screen.getByTestId("stack").textContent).toBe("Ресурс firstvds-main");
    fireEvent.click(screen.getByRole("button", { name: "Изменить" }));
    expect(screen.getByTestId("stack").textContent).toBe(
      "Ресурс firstvds-main|Изменить firstvds-main",
    );
    fireEvent.change(screen.getByLabelText("Заметка"), { target: { value: "черновик" } });

    fireEvent.click(screen.getByRole("button", { name: "Строка А" }));
    expect(confirm).toHaveBeenCalledWith("Закрыть без сохранения изменений?");
    expect(screen.getByTestId("stack").textContent).toBe("Ресурс firstvds-main");
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
  });

  it("пока идёт сохранение, замена стека не происходит", async () => {
    const state = stateWithTwo();
    let resolvePatch!: (value: Response) => void;
    const pending = new Promise<Response>((resolve) => {
      resolvePatch = resolve;
    });
    const fetchImpl = vi.fn(async (input: string, init?: RequestInit) => {
      if (init?.method === "PATCH") return pending;
      return response(200, state);
    });
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    const { controller } = renderBoard(state, { fetchImpl });

    fireEvent.click(screen.getByRole("button", { name: "Открыть А" }));
    fireEvent.change(screen.getByLabelText("Цена"), { target: { value: "3100" } });
    fireEvent.click(screen.getByRole("button", { name: "Сохранить" }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Сохранить" })).toHaveProperty("disabled", true);
    });

    fireEvent.click(screen.getByRole("button", { name: "Строка Б" }));
    expect(confirm).not.toHaveBeenCalled();
    expect(screen.getByTestId("stack").textContent).toBe("Изменить firstvds-main");
    expect((screen.getByLabelText("Цена") as HTMLInputElement).value).toBe("3100");

    resolvePatch(response(500, { error: "boom" }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Сохранить" })).toHaveProperty("disabled", false);
    });
    expect(controller.getSnapshot().data?.resources[0]?.price).toBe(2989);
  });

  it("смена ширины 390 → 844 с изменённой формой сохраняет введённое", () => {
    const state = stateWithTwo();
    const { rerenderBoard } = renderBoard(state, { phone: true });

    fireEvent.click(screen.getByRole("button", { name: "Открыть А" }));
    fireEvent.change(screen.getByLabelText("Цена"), { target: { value: "3100" } });
    expect(document.querySelector(".sheet")).toBeTruthy();

    rerenderBoard(false);
    expect(document.querySelector(".sheet")).toBeNull();
    expect(document.querySelector(".panel")).toBeTruthy();
    expect((screen.getByLabelText("Цена") as HTMLInputElement).value).toBe("3100");
  });

  it("«Назад» после замены стека: одно нажатие закрывает одну панель, лишних записей нет", async () => {
    const state = stateWithTwo();
    renderBoard(state);
    const baseLength = window.history.length;

    fireEvent.click(screen.getByRole("button", { name: "Строка А" }));
    fireEvent.click(screen.getByRole("button", { name: "Изменить" }));
    expect(screen.getByTestId("stack").textContent).toBe(
      "Ресурс firstvds-main|Изменить firstvds-main",
    );

    fireEvent.click(screen.getByRole("button", { name: "Строка Б" }));
    expect(screen.getByTestId("stack").textContent).toBe("Ресурс second-res");
    const token = Number(
      document.querySelector('[role="dialog"]')?.getAttribute("data-pult-panel"),
    );
    await waitFor(() => {
      expect((window.history.state as { pultPanel?: number } | null)?.pultPanel).toBe(token);
    });
    expect(window.history.length).toBe(baseLength + 1);

    act(() => {
      window.history.back();
    });
    await waitFor(() => {
      expect(screen.getByTestId("stack").textContent).toBe("");
    });
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("на десктопе нижние панели спрятаны через hidden и inert", () => {
    const state = stateWithTwo();
    renderBoard(state);
    fireEvent.click(screen.getByRole("button", { name: "Строка А" }));
    fireEvent.click(screen.getByRole("button", { name: "Изменить" }));

    const dialogs = screen.getAllByRole("dialog", { hidden: true });
    expect(dialogs).toHaveLength(2);
    const [lower, top] = dialogs;
    expect(lower!.hasAttribute("hidden")).toBe(true);
    expect(lower!.hasAttribute("inert")).toBe(true);
    expect(top!.hasAttribute("hidden")).toBe(false);
    expect(top!.hasAttribute("inert")).toBe(false);
  });
});
