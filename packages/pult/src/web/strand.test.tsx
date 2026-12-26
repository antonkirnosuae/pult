// @vitest-environment jsdom
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "@testing-library/react";
import { Strand, StrandMotionContext } from "./Strand";
import { getStrandStats, resetStrandStats, type StrandSpec } from "./strandEngine";

type FakeContext = {
  strokeStyle: string;
  lineWidth: number;
  globalAlpha: number;
  lineJoin: string;
  lineCap: string;
  fillStyle: string;
  setTransform: ReturnType<typeof vi.fn>;
  clearRect: ReturnType<typeof vi.fn>;
  beginPath: ReturnType<typeof vi.fn>;
  moveTo: ReturnType<typeof vi.fn>;
  lineTo: ReturnType<typeof vi.fn>;
  stroke: ReturnType<typeof vi.fn>;
  setLineDash: ReturnType<typeof vi.fn>;
  roundRect: ReturnType<typeof vi.fn>;
  rect: ReturnType<typeof vi.fn>;
  fill: ReturnType<typeof vi.fn>;
};

function makeContext(): FakeContext {
  return {
    strokeStyle: "",
    lineWidth: 0,
    globalAlpha: 1,
    lineJoin: "",
    lineCap: "",
    fillStyle: "",
    setTransform: vi.fn(),
    clearRect: vi.fn(),
    beginPath: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    stroke: vi.fn(),
    setLineDash: vi.fn(),
    roundRect: vi.fn(),
    rect: vi.fn(),
    fill: vi.fn(),
  };
}

class MockIntersectionObserver {
  static instances: MockIntersectionObserver[] = [];
  private callback: IntersectionObserverCallback;
  private targets = new Set<Element>();

  constructor(callback: IntersectionObserverCallback) {
    this.callback = callback;
    MockIntersectionObserver.instances.push(this);
  }

  observe(element: Element) {
    this.targets.add(element);
  }

  unobserve(element: Element) {
    this.targets.delete(element);
  }

  disconnect() {
    this.targets.clear();
  }

  takeRecords() {
    return [];
  }

  emit(element: Element, isIntersecting: boolean) {
    if (!this.targets.has(element)) return;
    this.callback(
      [{ target: element, isIntersecting } as IntersectionObserverEntry],
      this as unknown as IntersectionObserver,
    );
  }
}

function setVisible(element: Element, visible: boolean) {
  for (const observer of MockIntersectionObserver.instances) {
    observer.emit(element, visible);
  }
}

const redLine: StrandSpec = { k: "red", tone: "red", t: "h", x: 0, y: 20, dir: 1, len: 200 };
const greenLine: StrandSpec = { k: "green", tone: "green", t: "h", x: 0, y: 20, dir: 1, len: 200 };
const greyLine: StrandSpec = { k: "grey", tone: "none", t: "h", x: 0, y: 20, dir: 1, len: 200 };

let contexts: WeakMap<HTMLCanvasElement, FakeContext>;
let rafCallbacks: Map<number, FrameRequestCallback>;
let rafId: number;
let calm = false;
let calmListeners: Set<() => void>;
let hidden = false;
let frameTime = 1000;

function stepFrame(): void {
  const pending = [...rafCallbacks.entries()];
  rafCallbacks.clear();
  frameTime += 16;
  for (const [, callback] of pending) callback(frameTime);
}

function setCalm(value: boolean) {
  calm = value;
  for (const listener of calmListeners) listener();
}

function setHidden(value: boolean) {
  hidden = value;
  document.dispatchEvent(new Event("visibilitychange"));
}

function canvasContext(element: Element): FakeContext {
  return contexts.get(element as HTMLCanvasElement)!;
}

const originalClientWidth = Object.getOwnPropertyDescriptor(
  HTMLCanvasElement.prototype,
  "clientWidth",
);
const originalClientHeight = Object.getOwnPropertyDescriptor(
  HTMLCanvasElement.prototype,
  "clientHeight",
);
const originalMatchMedia = window.matchMedia;

beforeAll(() => {
  Object.defineProperty(HTMLCanvasElement.prototype, "clientWidth", {
    configurable: true,
    get: () => 300,
  });
  Object.defineProperty(HTMLCanvasElement.prototype, "clientHeight", {
    configurable: true,
    get: () => 100,
  });
  Object.defineProperty(document, "hidden", {
    configurable: true,
    get: () => hidden,
  });
});

afterAll(() => {
  if (originalClientWidth) {
    Object.defineProperty(HTMLCanvasElement.prototype, "clientWidth", originalClientWidth);
  }
  if (originalClientHeight) {
    Object.defineProperty(HTMLCanvasElement.prototype, "clientHeight", originalClientHeight);
  }
  window.matchMedia = originalMatchMedia;
});

beforeEach(() => {
  contexts = new WeakMap();
  rafCallbacks = new Map();
  rafId = 0;
  calm = false;
  calmListeners = new Set();
  hidden = false;
  frameTime = 1000;
  MockIntersectionObserver.instances = [];
  resetStrandStats();

  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(function (
    this: HTMLCanvasElement,
  ) {
    let context = contexts.get(this);
    if (!context) {
      context = makeContext();
      contexts.set(this, context);
    }
    return context as unknown as CanvasRenderingContext2D;
  });

  const raf = (callback: FrameRequestCallback) => {
    const id = ++rafId;
    rafCallbacks.set(id, callback);
    return id;
  };
  const cancel = (id: number) => {
    rafCallbacks.delete(id);
  };
  vi.stubGlobal("requestAnimationFrame", raf);
  vi.stubGlobal("cancelAnimationFrame", cancel);
  window.requestAnimationFrame = raf;
  window.cancelAnimationFrame = cancel;

  const mql = {
    get matches() {
      return calm;
    },
    media: "(prefers-reduced-motion: reduce)",
    onchange: null,
    addEventListener: (_type: string, listener: () => void) => {
      calmListeners.add(listener);
    },
    removeEventListener: (_type: string, listener: () => void) => {
      calmListeners.delete(listener);
    },
    addListener: (listener: () => void) => {
      calmListeners.add(listener);
    },
    removeListener: (listener: () => void) => {
      calmListeners.delete(listener);
    },
    dispatchEvent: () => true,
  };
  const matchMedia = (query: string) =>
    query.includes("prefers-reduced-motion") ? mql : { ...mql, matches: false };
  window.matchMedia = matchMedia as unknown as typeof window.matchMedia;
  vi.stubGlobal("matchMedia", matchMedia);

  vi.stubGlobal("IntersectionObserver", MockIntersectionObserver);
  window.IntersectionObserver =
    MockIntersectionObserver as unknown as typeof IntersectionObserver;

  vi.spyOn(window, "getComputedStyle").mockImplementation(
    () =>
      ({
        getPropertyValue: (name: string) => {
          const map: Record<string, string> = {
            "--w-red": "#dd6a5e",
            "--w-yellow": "#dfb33f",
            "--w-green": "#97cdae",
            "--w-idle": "#d5dcdd",
            "--soft": "#e9eded",
          };
          return map[name] ?? "";
        },
      }) as unknown as CSSStyleDeclaration,
  );
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("живые линии Strand", () => {
  it("вне экрана кадров и отрисовки нет", () => {
    const { container } = render(<Strand lines={[redLine]} />);
    const canvas = container.querySelector("canvas")!;
    setVisible(canvas, false);
    resetStrandStats();
    expect(getStrandStats()).toMatchObject({ frames: 0, paints: 0, active: false });
    expect(rafCallbacks.size).toBe(0);
    stepFrame();
    expect(getStrandStats()).toMatchObject({ frames: 0, paints: 0 });
  });

  it("на скрытой вкладке цикл стоит, а при возврате продолжается", () => {
    const { container } = render(<Strand lines={[redLine]} />);
    const canvas = container.querySelector("canvas")!;
    setVisible(canvas, true);
    expect(getStrandStats().active).toBe(true);
    expect(rafCallbacks.size).toBe(1);

    setHidden(true);
    expect(getStrandStats().active).toBe(false);
    expect(rafCallbacks.size).toBe(0);
    const framesBefore = getStrandStats().frames;
    const paintsBefore = getStrandStats().paints;
    stepFrame();
    expect(getStrandStats().frames).toBe(framesBefore);
    expect(getStrandStats().paints).toBe(paintsBefore);

    setHidden(false);
    expect(getStrandStats().active).toBe(true);
    expect(getStrandStats().paints).toBeGreaterThan(paintsBefore);
  });

  it("при prefers-reduced-motion один кадр, цвет остаётся, движения нет", () => {
    calm = true;
    const { container } = render(<Strand lines={[redLine]} />);
    const canvas = container.querySelector("canvas")!;
    setVisible(canvas, true);
    expect(getStrandStats()).toMatchObject({ frames: 0, paints: 1, active: false });
    expect(rafCallbacks.size).toBe(0);
    expect(canvasContext(canvas).strokeStyle).toBe("rgb(221,106,94)");
    stepFrame();
    expect(getStrandStats()).toMatchObject({ frames: 0, paints: 1, active: false });
  });

  it("при выключенном живом фоне линии неподвижны, цвет остаётся", () => {
    const { container } = render(
      <StrandMotionContext.Provider value={false}>
        <Strand lines={[redLine]} />
      </StrandMotionContext.Provider>,
    );
    const canvas = container.querySelector("canvas")!;
    setVisible(canvas, true);
    expect(getStrandStats()).toMatchObject({ frames: 0, paints: 1, active: false });
    expect(canvasContext(canvas).strokeStyle).toBe("rgb(221,106,94)");
    stepFrame();
    expect(getStrandStats()).toMatchObject({ frames: 0, paints: 1, active: false });
  });

  it("серая линия неподвижна всегда и остаётся серой", () => {
    const { container } = render(<Strand lines={[greyLine]} />);
    const canvas = container.querySelector("canvas")!;
    setVisible(canvas, true);
    expect(getStrandStats()).toMatchObject({ frames: 0, paints: 1, active: false });
    expect(rafCallbacks.size).toBe(0);
    expect(canvasContext(canvas).strokeStyle).toBe("rgb(213,220,221)");
    stepFrame();
    expect(getStrandStats()).toMatchObject({ frames: 0, paints: 1 });
  });

  it("один цикл кадров на страницу и остановка после размонтирования последней линии", () => {
    const { container, rerender } = render(
      <>
        <Strand lines={[redLine]} />
        <Strand lines={[greenLine]} />
      </>,
    );
    const canvases = [...container.querySelectorAll("canvas")];
    expect(canvases).toHaveLength(2);
    setVisible(canvases[0]!, true);
    setVisible(canvases[1]!, true);
    expect(rafCallbacks.size).toBe(1);
    expect(getStrandStats().registered).toBe(2);
    stepFrame();
    stepFrame();
    expect(getStrandStats().frames).toBe(2);
    expect(getStrandStats().paints).toBeGreaterThanOrEqual(4);
    expect(getStrandStats().active).toBe(true);

    rerender(<Strand lines={[greenLine]} />);
    expect(getStrandStats().registered).toBe(1);
    expect(getStrandStats().active).toBe(true);

    rerender(<></>);
    expect(getStrandStats().registered).toBe(0);
    expect(getStrandStats().active).toBe(false);
    expect(rafCallbacks.size).toBe(0);
    const frames = getStrandStats().frames;
    stepFrame();
    expect(getStrandStats().frames).toBe(frames);
  });
});
