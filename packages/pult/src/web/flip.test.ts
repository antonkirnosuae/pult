// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  captureFlip,
  playFlip,
  prefersReducedMotion,
  resetFlip,
  type FlipSnapshot,
} from "./flip";

type RectInput = { left: number; top: number; width: number; height: number };

function setRect(element: Element, rect: RectInput): void {
  element.getBoundingClientRect = () =>
    ({
      ...rect,
      right: rect.left + rect.width,
      bottom: rect.top + rect.height,
      x: rect.left,
      y: rect.top,
      toJSON: () => ({}),
    }) as DOMRect;
}

function makeAnimation() {
  let resolve!: () => void;
  const finished = new Promise<void>((res) => {
    resolve = res;
  });
  const cancel = vi.fn(() => resolve());
  const animation = { finished, cancel } as unknown as Animation;
  return { animation, resolve, cancel };
}

let animations: ReturnType<typeof makeAnimation>[] = [];
let animateCalls: Array<{
  target: Element;
  keyframes: Keyframe[];
  options: KeyframeAnimationOptions;
}> = [];
let animateSpy: ReturnType<typeof vi.fn>;

beforeEach(() => {
  animations = [];
  animateCalls = [];
  animateSpy = vi.fn(function (
    this: Element,
    keyframes: Keyframe[],
    options: KeyframeAnimationOptions,
  ) {
    animateCalls.push({ target: this, keyframes, options });
    const next = makeAnimation();
    animations.push(next);
    return next.animation;
  });
  Object.defineProperty(Element.prototype, "animate", {
    configurable: true,
    writable: true,
    value: animateSpy,
  });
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
  resetFlip();
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

function stage(html: string): HTMLDivElement {
  const root = document.createElement("div");
  root.innerHTML = html;
  document.body.appendChild(root);
  return root;
}

describe("переезд строк между видами", () => {
  it("строка с тем же ключом едет на новое место за 260 мс, новая появляется", () => {
    const oldRoot = stage('<span data-f="n1">firstvds-main</span>');
    setRect(oldRoot.querySelector("[data-f]")!, { left: 100, top: 200, width: 120, height: 20 });
    const snapshot = captureFlip(oldRoot);
    expect(snapshot?.size).toBe(1);
    oldRoot.remove();

    const newRoot = stage(
      '<span data-f="n1">firstvds-main</span><span data-f="n2">ci-runners</span>',
    );
    const [moved, appeared] = [...newRoot.querySelectorAll<HTMLElement>("[data-f]")];
    setRect(moved!, { left: 40, top: 320, width: 120, height: 28 });
    setRect(appeared!, { left: 40, top: 380, width: 100, height: 20 });
    playFlip(newRoot, snapshot);

    expect(animateCalls).toHaveLength(2);
    const first = animateCalls[0]!;
    expect(first.target).toBe(moved);
    expect(first.keyframes[0]).toMatchObject({
      transform: expect.stringContaining("translate(60px, -120px)"),
    });
    expect(first.options).toMatchObject({
      duration: 260,
      easing: "cubic-bezier(.3,.7,.2,1)",
    });
    const second = animateCalls[1]!;
    expect(second.target).toBe(appeared);
    expect(second.keyframes).toEqual([{ opacity: 0 }, { opacity: 1 }]);
  });

  it("полоса (ключ b…) переезжает изменением ширины", () => {
    const oldRoot = stage('<i data-f="b1"></i>');
    setRect(oldRoot.querySelector("[data-f]")!, { left: 0, top: 0, width: 100, height: 20 });
    const snapshot = captureFlip(oldRoot);
    oldRoot.remove();
    const newRoot = stage('<i data-f="b1"></i>');
    setRect(newRoot.querySelector("[data-f]")!, { left: 0, top: 0, width: 180, height: 20 });
    playFlip(newRoot, snapshot);
    expect(animateCalls).toHaveLength(1);
    expect(animateCalls[0]!.keyframes).toEqual([
      { width: "100px" },
      { width: "180px" },
    ]);
  });

  it("строка, которой в новом виде нет, гаснет призраком и убирается из DOM", async () => {
    const oldRoot = stage('<span data-f="n1">gone</span>');
    setRect(oldRoot.querySelector("[data-f]")!, { left: 20, top: 30, width: 80, height: 20 });
    const snapshot = captureFlip(oldRoot);
    oldRoot.remove();
    const newRoot = stage("<p>другой вид</p>");
    playFlip(newRoot, snapshot);

    const ghost = document.querySelector<HTMLElement>(".flip-ghost");
    expect(ghost).toBeTruthy();
    expect(ghost?.textContent).toBe("gone");
    expect(ghost?.style.position).toBe("fixed");
    expect(ghost?.style.pointerEvents).toBe("none");
    expect(ghost?.getAttribute("aria-hidden")).toBe("true");
    expect(animateCalls).toHaveLength(1);
    expect(animateCalls[0]!.keyframes).toEqual([{ opacity: 1 }, { opacity: 0 }]);
    expect(animateCalls[0]!.options).toMatchObject({ duration: 220 });

    animations[0]!.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(document.querySelector(".flip-ghost")).toBeNull();
  });

  it("быстрое переключение туда-обратно отменяет прошлые анимации и не оставляет призраков", async () => {
    const viewA = stage('<span data-f="n1">A</span><span data-f="n2">B</span>');
    for (const el of viewA.querySelectorAll("[data-f]")) {
      setRect(el, { left: 10, top: 10, width: 50, height: 20 });
    }
    const snapA = captureFlip(viewA);
    viewA.remove();

    const viewB = stage('<span data-f="n2">B</span>');
    setRect(viewB.querySelector("[data-f]")!, { left: 200, top: 100, width: 50, height: 20 });
    playFlip(viewB, snapA);
    expect(document.querySelectorAll(".flip-ghost")).toHaveLength(1);
    const firstCancel = animations[0]!.cancel;

    // Сразу обратно, не дожидаясь конца анимации.
    const snapB = captureFlip(viewB);
    viewB.remove();
    const viewA2 = stage('<span data-f="n1">A</span><span data-f="n2">B</span>');
    for (const el of viewA2.querySelectorAll("[data-f]")) {
      setRect(el, { left: 10, top: 10, width: 50, height: 20 });
    }
    playFlip(viewA2, snapB);

    expect(firstCancel).toHaveBeenCalled();
    expect(document.querySelectorAll(".flip-ghost")).toHaveLength(0);
    expect(viewA2.querySelectorAll("[data-f]")).toHaveLength(2);
    await Promise.resolve();
    expect(document.querySelectorAll(".flip-ghost")).toHaveLength(0);
  });

  it("при prefers-reduced-motion вид меняется сразу, без анимаций и призраков", () => {
    window.matchMedia = ((query: string) => ({
      matches: query.includes("prefers-reduced-motion"),
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => true,
    })) as unknown as typeof window.matchMedia;
    expect(prefersReducedMotion()).toBe(true);
    const oldRoot = stage('<span data-f="n1">old</span>');
    setRect(oldRoot.querySelector("[data-f]")!, { left: 10, top: 10, width: 50, height: 20 });
    const snapshot: FlipSnapshot | null = captureFlip(oldRoot);
    expect(snapshot).toBeNull();
    oldRoot.remove();
    const newRoot = stage('<span data-f="n1">new</span>');
    setRect(newRoot.querySelector("[data-f]")!, { left: 80, top: 90, width: 50, height: 20 });
    playFlip(newRoot, snapshot);
    expect(animateSpy).not.toHaveBeenCalled();
    expect(document.querySelectorAll(".flip-ghost")).toHaveLength(0);
  });
});
