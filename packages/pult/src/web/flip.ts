// TAS-1359: переезд строк между видами. Повторяет FLIP из живого кадра
// макета (/srv/pult-mock/src/app.js): перед сменой вида запоминаем места
// элементов [data-f], после отрисовки нового вида строки с тем же ключом
// едут на новое место за 260 мс, новые появляются, старые гаснут. Прошлые
// анимации и призраки отменяются при каждом переключении, поэтому быстрые
// переключения не оставляют ничего лишнего в DOM. При reduced-motion всё
// происходит сразу.

export type FlipRect = {
  left: number;
  top: number;
  width: number;
  height: number;
};

export type FlipEntry = {
  rect: FlipRect;
  clone: HTMLElement;
  styles: Record<string, string>;
};

export type FlipSnapshot = Map<string, FlipEntry>;

const DURATION_MS = 260;
const FADE_MS = 220;
const EASING = "cubic-bezier(.3,.7,.2,1)";

const activeAnimations = new Set<Animation>();
const activeGhosts = new Set<HTMLElement>();

export function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  try {
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  } catch {
    return false;
  }
}

/** Снять места элементов [data-f] до перехода. При reduced-motion — null. */
export function captureFlip(root: Element | null): FlipSnapshot | null {
  if (!root || prefersReducedMotion()) return null;
  if (typeof root.querySelectorAll !== "function") return null;
  const map: FlipSnapshot = new Map();
  root.querySelectorAll<HTMLElement>("[data-f]").forEach((element) => {
    const key = element.dataset.f;
    if (!key || map.has(key)) return;
    const rect = element.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) return;
    const styles: Record<string, string> = {};
    try {
      const computed = getComputedStyle(element);
      for (const name of COPY_STYLES) {
        const value = computed.getPropertyValue(name);
        if (value) styles[name] = value;
      }
    } catch {
      // без computed style оставляем только геометрию
    }
    map.set(key, {
      rect: {
        left: rect.left,
        top: rect.top,
        width: rect.width,
        height: rect.height,
      },
      clone: element.cloneNode(true) as HTMLElement,
      styles,
    });
  });
  return map.size > 0 ? map : null;
}

function cancelAnimations(): void {
  for (const animation of activeAnimations) {
    try {
      animation.cancel();
    } catch {
      // уже отменена/отсоединена
    }
  }
  activeAnimations.clear();
  for (const ghost of activeGhosts) ghost.remove();
  activeGhosts.clear();
}

function track(animation: Animation, onDone?: () => void): void {
  activeAnimations.add(animation);
  let settled = false;
  const done = () => {
    if (settled) return;
    settled = true;
    activeAnimations.delete(animation);
    try {
      animation.cancel();
    } catch {
      // уже отменена
    }
    onDone?.();
  };
  animation.finished.then(done, done);
}

const COPY_STYLES = [
  "color",
  "font",
  "font-family",
  "font-size",
  "font-weight",
  "line-height",
  "letter-spacing",
  "background",
  "background-color",
  "border-radius",
  "padding",
  "white-space",
  "display",
  "align-items",
  "justify-content",
  "overflow",
  "text-overflow",
] as const;

function makeGhost(clone: HTMLElement, rect: FlipRect, styles: Record<string, string>): HTMLElement {
  const ghost = clone.cloneNode(true) as HTMLElement;
  ghost.removeAttribute("data-f");
  ghost.removeAttribute("data-k");
  ghost.removeAttribute("data-t");
  ghost.removeAttribute("aria-label");
  ghost.setAttribute("aria-hidden", "true");
  ghost.classList.add("flip-ghost");
  ghost.style.cssText = "";
  for (const [name, value] of Object.entries(styles)) {
    ghost.style.setProperty(name, value);
  }
  Object.assign(ghost.style, {
    position: "fixed",
    left: `${rect.left}px`,
    top: `${rect.top}px`,
    width: `${rect.width}px`,
    height: `${rect.height}px`,
    margin: "0",
    boxSizing: "border-box",
    pointerEvents: "none",
    zIndex: "20",
    animation: "none",
    transition: "none",
  });
  ghost.style.setProperty("transform", "none");
  return ghost;
}

function runFlip(root: Element, snapshot: FlipSnapshot): void {
  const current = new Map<string, HTMLElement>();
  root.querySelectorAll<HTMLElement>("[data-f]").forEach((element) => {
    const key = element.dataset.f;
    if (!key || current.has(key)) return;
    current.set(key, element);
  });

  const animate = (element: Element, keyframes: Keyframe[]) => {
    if (typeof element.animate !== "function") return;
    const animation = element.animate(keyframes, {
      duration: DURATION_MS,
      easing: EASING,
      fill: "both",
    });
    track(animation);
  };

  current.forEach((element, key) => {
    const rect = element.getBoundingClientRect();
    const old = snapshot.get(key);
    if (old) {
      if (key.startsWith("b")) {
        if (Math.abs(old.rect.width - rect.width) > 1) {
          animate(element, [
            { width: `${old.rect.width}px` },
            { width: `${rect.width}px` },
          ]);
        }
        return;
      }
      const dx = old.rect.left - rect.left;
      const dy = old.rect.top - rect.top;
      const scaleY = rect.height > 0 ? old.rect.height / rect.height : 1;
      if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5 && Math.abs(scaleY - 1) < 0.01) return;
      animate(element, [
        {
          transform: `translate(${dx}px, ${dy}px) scale(${scaleY})`,
          transformOrigin: "0 0",
        },
        { transform: "none", transformOrigin: "0 0" },
      ]);
    } else {
      animate(element, [{ opacity: 0 }, { opacity: 1 }]);
    }
  });

  // Строки, которых в новом виде нет, гаснут призраком и удаляются из DOM
  // после анимации. Ключи, которые есть в новом виде, не гаснут.
  const viewportHeight =
    typeof window !== "undefined" ? window.innerHeight : root.getBoundingClientRect().height;
  snapshot.forEach((entry, key) => {
    if (current.has(key)) return;
    const { rect, clone, styles } = entry;
    if (rect.top + rect.height < 0 || rect.top > viewportHeight) return;
    if (typeof document === "undefined") return;
    const ghost = makeGhost(clone, rect, styles);
    document.body.appendChild(ghost);
    activeGhosts.add(ghost);
    if (typeof ghost.animate !== "function") {
      ghost.remove();
      activeGhosts.delete(ghost);
      return;
    }
    const animation = ghost.animate([{ opacity: 1 }, { opacity: 0 }], {
      duration: FADE_MS,
      easing: EASING,
      fill: "both",
    });
    track(animation, () => {
      activeGhosts.delete(ghost);
      ghost.remove();
    });
  });
}

/** Запустить переезд после отрисовки нового вида. */
export function playFlip(root: Element | null, previous: FlipSnapshot | null): void {
  cancelAnimations();
  if (!root || !previous || previous.size === 0 || prefersReducedMotion()) return;
  if (typeof root.querySelectorAll !== "function") return;
  runFlip(root, previous);
}

/** Для тестов и размонтирования: отменить всё и убрать призраков. */
export function resetFlip(): void {
  cancelAnimations();
}
