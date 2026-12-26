// TAS-1352: живые струны Пульта. Движок перенесён из макета
// (/srv/pult-mock/src/waves.js), но общий цикл кадров и наблюдатели живут
// на уровне модуля: один requestAnimationFrame на страницу, рисуются только
// видимые холсты, на скрытой вкладке цикл снят, после размонтирования
// последней линии слушатели снимаются.
import type { Status } from "../contract/index";

export type StrandTone = Status | "idle";

export type StrandGeometry =
  | {
      t: "h";
      x: number | "line";
      y: number;
      dir: 1 | -1;
      len?: number;
      both?: boolean;
      dash?: boolean;
      lw?: number;
      n?: number;
    }
  | { t: "c"; x0: number; y0: number; x1: number; y1: number; lw?: number; n?: number }
  | { t: "v"; x: number; ys: number[]; lw?: number; n?: number };

export type StrandSpec = StrandGeometry & { k?: string; tone: StrandTone };

export type StrandHandleOptions = {
  /** Движение включено (настройка «живой фон»). */
  motion: boolean;
  /** Телефонная частота волны (как в макете f = 1.9). */
  phone?: boolean;
  /** Координата вертикальной черты «сегодня» для x: "line". */
  axisX?: number;
  /** Фоновые подложки под строками (как rects в макете). */
  rects?: Array<[number, number, number, number]>;
};

const PACE: Record<StrandTone, readonly [speed: number, amplitude: number, width: number]> = {
  green: [0.3, 1.5, 1.5],
  yellow: [1, 4, 1.75],
  red: [2.3, 7.5, 2.25],
  idle: [0.4, 2.2, 1.5],
  none: [0, 0, 1.5],
};

const FALLBACK_COLORS: Record<StrandTone, [number, number, number]> = {
  green: [151, 205, 174],
  yellow: [223, 179, 63],
  red: [221, 106, 94],
  idle: [213, 220, 221],
  none: [213, 220, 221],
};

const mix = (a: number, b: number, k: number) => a + (b - a) * k;
const smooth = (k: number) => {
  const q = Math.max(0, Math.min(1, k));
  return q * q * (3 - 2 * q);
};
const rnd = (i: number, j: number) => {
  const x = Math.sin(i * 127.1 + j * 311.7) * 43758.5453;
  return x - Math.floor(x);
};
const noise = (x: number, y: number) => {
  const i = Math.floor(x);
  const j = Math.floor(y);
  const u = smooth(x - i);
  const v = smooth(y - j);
  return (
    mix(mix(rnd(i, j), rnd(i + 1, j), u), mix(rnd(i, j + 1), rnd(i + 1, j + 1), u), v) * 2 - 1
  );
};
const seedOf = (key: string) => {
  let h = 7;
  for (const ch of key) h = (h * 31 + ch.charCodeAt(0)) % 9973;
  return h / 13;
};

type WaveState = {
  t: number;
  sd: number;
  c: [number, number, number];
  sp: number;
  am: number;
  lw: number;
};

type Stats = {
  frames: number;
  paints: number;
  ms: number[];
};

const stats: Stats = { frames: 0, paints: 0, ms: [] };
const handles = new Set<StrandHandle>();

let raf = 0;
let frameNo = 0;
let listenersAttached = false;
let reducedQuery: MediaQueryList | null = null;
let io: IntersectionObserver | null = null;
let themeObserver: MutationObserver | null = null;

function isHidden(): boolean {
  return typeof document !== "undefined" && document.hidden === true;
}

function isCalm(): boolean {
  return reducedQuery?.matches === true;
}

function nowMs(): number {
  return typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now()
    : Date.now();
}

function wake(): void {
  if (raf !== 0 || handles.size === 0 || isHidden()) return;
  let any = false;
  for (const handle of handles) {
    if (handle.seen && handle.moving()) {
      any = true;
      break;
    }
  }
  if (!any) return;
  raf = requestAnimationFrame(loop);
}

function loop(time: number): void {
  raf = 0;
  stats.frames += 1;
  const go = ++frameNo % 2 === 0;
  let more = false;
  let drew = false;
  const t0 = nowMs();
  for (const handle of handles) {
    if (!handle.seen || !handle.moving()) continue;
    more = true;
    if (go) {
      handle.paint(time);
      drew = true;
    }
  }
  if (drew) {
    stats.ms.push(nowMs() - t0);
    if (stats.ms.length > 300) stats.ms.shift();
  }
  if (more) wake();
}

function onVisibility(): void {
  if (isHidden()) {
    if (raf !== 0) {
      cancelAnimationFrame(raf);
      raf = 0;
    }
    return;
  }
  for (const handle of handles) {
    if (!handle.seen) continue;
    handle.paint(nowMs(), true);
  }
  wake();
}

function onCalmChange(): void {
  const t = nowMs();
  for (const handle of handles) {
    if (handle.seen && !isHidden()) handle.paint(t, true);
  }
  wake();
}

function onThemeChange(): void {
  const t = nowMs();
  for (const handle of handles) {
    handle.invalidateColors();
    if (handle.seen && !isHidden()) handle.paint(t, true);
  }
}

function onIntersect(entries: IntersectionObserverEntry[]): void {
  for (const entry of entries) {
    const handle = handleByCanvas.get(entry.target);
    if (!handle) continue;
    handle.seen = entry.isIntersecting;
    if (handle.seen) {
      if (!isHidden()) {
        handle.paint(nowMs(), true);
        wake();
      }
    }
  }
}

const handleByCanvas = new Map<Element, StrandHandle>();

function attachListeners(): void {
  if (listenersAttached || typeof document === "undefined") return;
  listenersAttached = true;
  document.addEventListener("visibilitychange", onVisibility);
  if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
    reducedQuery = window.matchMedia("(prefers-reduced-motion: reduce)");
    if (typeof reducedQuery.addEventListener === "function") {
      reducedQuery.addEventListener("change", onCalmChange);
    } else if (typeof reducedQuery.addListener === "function") {
      reducedQuery.addListener(onCalmChange);
    }
  }
  if (typeof IntersectionObserver !== "undefined") {
    io = new IntersectionObserver(onIntersect, { threshold: 0 });
  }
  if (typeof MutationObserver !== "undefined" && document.documentElement) {
    themeObserver = new MutationObserver(onThemeChange);
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme"],
    });
  }
}

function detachListeners(): void {
  if (!listenersAttached) return;
  listenersAttached = false;
  if (raf !== 0) {
    cancelAnimationFrame(raf);
    raf = 0;
  }
  if (typeof document !== "undefined") {
    document.removeEventListener("visibilitychange", onVisibility);
  }
  if (reducedQuery) {
    if (typeof reducedQuery.removeEventListener === "function") {
      reducedQuery.removeEventListener("change", onCalmChange);
    } else if (typeof reducedQuery.removeListener === "function") {
      reducedQuery.removeListener(onCalmChange);
    }
    reducedQuery = null;
  }
  io?.disconnect();
  io = null;
  themeObserver?.disconnect();
  themeObserver = null;
  handleByCanvas.clear();
}

function parseHex(value: string): [number, number, number] | null {
  const pairs = value.trim().match(/\w\w/g);
  if (!pairs || pairs.length < 3) return null;
  const nums = pairs.slice(0, 3).map((part) => parseInt(part, 16));
  if (nums.some((n) => Number.isNaN(n))) return null;
  return [nums[0]!, nums[1]!, nums[2]!];
}

export class StrandHandle {
  readonly canvas: HTMLCanvasElement;
  seen = false;
  private specs: StrandSpec[];
  private options: StrandHandleOptions;
  private W: Record<string, WaveState> = {};
  private col: Record<StrandTone, [number, number, number]> | null = null;
  private soft = "";
  private last = 0;
  private disposed = false;

  constructor(canvas: HTMLCanvasElement, specs: StrandSpec[], options: StrandHandleOptions) {
    this.canvas = canvas;
    this.specs = specs;
    this.options = options;
  }

  hasMovingTone(): boolean {
    return this.specs.some((spec) => PACE[spec.tone][0] > 0);
  }

  moving(): boolean {
    return (
      this.options.motion &&
      !isCalm() &&
      this.specs.length > 0 &&
      this.hasMovingTone()
    );
  }

  invalidateColors(): void {
    this.col = null;
  }

  update(specs: StrandSpec[], options: StrandHandleOptions): void {
    const keysChanged =
      specs.length !== this.specs.length ||
      specs.some((spec, i) => (spec.k ?? String(i)) !== (this.specs[i]?.k ?? String(i)));
    this.specs = specs;
    this.options = options;
    if (keysChanged) this.W = {};
    if (this.seen && !isHidden()) this.paint(nowMs());
    wake();
  }

  paint(now: number, snap?: boolean): boolean {
    if (this.disposed) return false;
    const canvas = this.canvas;
    if (!canvas.isConnected) return false;
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    if (!w || !h) return false;
    let g: CanvasRenderingContext2D | null;
    try {
      g = canvas.getContext("2d");
    } catch {
      return false;
    }
    if (!g) return false;

    const ratio = Math.min(2, (typeof devicePixelRatio === "number" ? devicePixelRatio : 1) || 1);
    const targetW = Math.round(w * ratio);
    const targetH = Math.round(h * ratio);
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }
    if (!this.col) {
      const colors: Record<StrandTone, [number, number, number]> = {
        green: [...FALLBACK_COLORS.green],
        yellow: [...FALLBACK_COLORS.yellow],
        red: [...FALLBACK_COLORS.red],
        idle: [...FALLBACK_COLORS.idle],
        none: [...FALLBACK_COLORS.none],
      };
      try {
        const cs = getComputedStyle(canvas);
        for (const tone of Object.keys(colors) as StrandTone[]) {
          const variable = tone === "none" ? "--w-idle" : `--w-${tone}`;
          const parsed = parseHex(cs.getPropertyValue(variable));
          if (parsed) colors[tone] = parsed;
        }
        this.soft = cs.getPropertyValue("--soft");
      } catch {
        // нет computed style (тестовое окружение) — остаются цвета макета
      }
      this.col = colors;
    }
    const palette = this.col;

    const live = this.moving();
    const dt = live ? Math.min(0.06, Math.max(0, (now - this.last) / 1000)) : 0;
    this.last = now;
    const axisX = this.options.axisX ?? 564;
    const phoneScale = this.options.phone ? 1.9 : 1;

    g.setTransform(ratio, 0, 0, ratio, 0, 0);
    g.clearRect(0, 0, w, h);
    g.lineJoin = "round";
    g.lineCap = "round";
    if (this.options.rects?.length && this.soft) {
      g.fillStyle = this.soft;
      for (const rect of this.options.rects) {
        g.beginPath();
        if (typeof g.roundRect === "function") g.roundRect(...rect, 10);
        else g.rect(...rect);
        g.fill();
      }
    }

    const done = new Set<string>();
    this.specs.forEach((spec, index) => {
      const key = spec.k ?? String(index);
      const pace = PACE[spec.tone];
      const to = palette[spec.tone];
      let state = this.W[key];
      const first = !state;
      if (!state) {
        state = {
          t: seedOf(key),
          sd: seedOf(key),
          c: [...to],
          sp: pace[0],
          am: pace[1],
          lw: pace[2],
        };
        this.W[key] = state;
      }
      if (!done.has(key)) {
        done.add(key);
        const k = first || snap || !live ? 1 : 0.07;
        state.c =
          k === 1
            ? [...to]
            : [
                mix(state.c[0], to[0], k),
                mix(state.c[1], to[1], k),
                mix(state.c[2], to[2], k),
              ];
        state.sp = k === 1 ? pace[0] : mix(state.sp, pace[0], k);
        state.am = k === 1 ? pace[1] : mix(state.am, pace[1], k);
        state.lw = k === 1 ? pace[2] : mix(state.lw, pace[2], k);
        state.t += dt * state.sp;
      }

      const t = state.t;
      const sd = state.sd + (spec.n ?? 0) * 5.3;
      const amplitude = state.am;
      const p0 = sd + 2.4 * noise(t * 0.3, sd);
      const p1 = sd * 2.7 + 2.4 * noise(t * 0.3, sd + 9);
      const p2 = sd * 3.7 + 2.4 * noise(t * 0.3, sd + 18);
      const n = 0.4 * noise(t * 0.5, sd);
      const wave = (e: number) => {
        const x = e * phoneScale;
        return (
          Math.tanh(
            0.7 * Math.sin(x * 0.0125 - t * 1.5 + p0) +
              0.5 * Math.sin(x * 0.021 + t * 1.1 + p1) +
              0.3 * Math.sin(x * 0.037 - t * 2.2 + p2) +
              n,
          ) *
          (1 + 0.4 * noise(x * 0.004 - t * 0.25, sd))
        );
      };

      g.strokeStyle = `rgb(${state.c.map(Math.round).join(",")})`;
      g.lineWidth = state.lw * (spec.lw ?? 1);
      g.globalAlpha = 1;
      g.setLineDash(spec.t === "h" && spec.dash ? [3, 6] : []);
      g.beginPath();

      if (spec.t === "c") {
        const N = 36;
        const dx = spec.x1 - spec.x0;
        const m = dx / 2;
        for (let i = 0; i <= N; i += 1) {
          const u = i / N;
          const v = 1 - u;
          const x = spec.x0 + 3 * v * v * u * m + 3 * v * u * u * m + u * u * u * dx;
          const y =
            (v * v * v + 3 * v * v * u) * spec.y0 +
            (3 * v * u * u + u * u * u) * spec.y1 +
            amplitude * Math.sin(Math.PI * u) * wave(dx * u);
          if (i) g.lineTo(x, y);
          else g.moveTo(x, y);
        }
      } else if (spec.t === "v") {
        g.moveTo(spec.x, spec.ys[0] ?? 0);
        for (let i = 1; i < spec.ys.length; i += 1) {
          const a = spec.ys[i - 1] ?? 0;
          const b = spec.ys[i] ?? a;
          const len = b - a;
          if (len === 0) continue;
          for (let e = 6; ; e += 6) {
            const d = Math.min(e, len);
            g.lineTo(
              spec.x +
                amplitude *
                  Math.min(1, len / 90) *
                  Math.sin((Math.PI * d) / len) *
                  wave(a + d),
              a + d,
            );
            if (e >= len) break;
          }
        }
      } else {
        const fromLine = spec.x === "line";
        const x0 = spec.x === "line" ? axisX : spec.x;
        const len = fromLine
          ? spec.dir > 0
            ? w - axisX
            : axisX
          : (spec.len ?? 0);
        const z = spec.both ? Math.min(1, len / 80) : 1;
        const step = len < 300 ? 5 : 8;
        if (len > 4) {
          for (let d = 0; ; d += step) {
            const e = Math.min(d, len);
            const env = spec.both
              ? Math.pow(Math.sin((Math.PI * e) / len), 0.6)
              : smooth(e / (this.options.phone ? 70 : 150));
            const y = spec.y + (e ? amplitude * z * env * wave(e) : 0);
            if (e) g.lineTo(x0 + spec.dir * e, y);
            else g.moveTo(x0 + spec.dir * e, y);
            if (e >= len) break;
          }
        }
      }
      g.stroke();
    });
    g.globalAlpha = 1;
    g.setLineDash([]);
    stats.paints += 1;
    return true;
  }

  dispose(): void {
    this.disposed = true;
  }
}

export function registerStrand(handle: StrandHandle): void {
  handles.add(handle);
  attachListeners();
  if (io) {
    handleByCanvas.set(handle.canvas, handle);
    io.observe(handle.canvas);
  } else if (typeof IntersectionObserver === "undefined") {
    // Без IntersectionObserver считаем линию видимой: так работают старые
    // браузеры и node-тесты без подмены наблюдателя.
    handle.seen = true;
    if (!isHidden()) handle.paint(nowMs(), true);
  }
  wake();
}

export function unregisterStrand(handle: StrandHandle): void {
  handles.delete(handle);
  io?.unobserve(handle.canvas);
  handleByCanvas.delete(handle.canvas);
  handle.dispose();
  if (handles.size === 0) detachListeners();
  else wake();
}

export function getStrandStats(): {
  frames: number;
  paints: number;
  active: boolean;
  registered: number;
  visible: number;
  samples: number;
  avgMs: number;
  maxMs: number;
} {
  let visible = 0;
  for (const handle of handles) if (handle.seen) visible += 1;
  const samples = stats.ms.length;
  const avgMs = samples > 0 ? stats.ms.reduce((a, b) => a + b, 0) / samples : 0;
  const maxMs = samples > 0 ? Math.max(...stats.ms) : 0;
  return {
    frames: stats.frames,
    paints: stats.paints,
    active: raf !== 0,
    registered: handles.size,
    visible,
    samples,
    avgMs,
    maxMs,
  };
}

/** Только для тестов: обнулить счётчики, не трогая подписки. */
export function resetStrandStats(): void {
  stats.frames = 0;
  stats.paints = 0;
  stats.ms.length = 0;
}
