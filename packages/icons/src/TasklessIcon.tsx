// TasklessIcon — React component for the Taskless "broken outline" icon set.
// Renders variant D by default (all cuts + accent). Ships an imperative
// draw/spin/pop/fade entrance animation that can fire on mount, on hover, or
// on demand via `replayKey`.
//
// Usage:
//   import { TasklessIcon } from "./TasklessIcon";
//   <TasklessIcon name="rocket" size={20} animate />
//   <TasklessIcon name="status-done" variant="D" accentColor="#3f7bf0" animateOnHover />
//   <TasklessIcon name="loading" animate replayKey={tick} />  // re-run when replayKey changes
//
// Requires tasklessIconsData.ts alongside this file.
/* eslint-disable react-hooks/exhaustive-deps */
import React, { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import {
  ICONS, ANIM, strokeFor, dashFor, SOLID_BY_DEFAULT,
  type IconDef, type Part, type AnimMode, type IconName,
} from "./tasklessIconsData";
import { useIconRenderPrefs, type IconStyle } from "./iconPrefsContext";

export type IconVariant = "A" | "B" | "C" | "D";

/**
 * Резолвит финальные variant/solid из глобального стиля юзера и инстансных пропов.
 * Инстансный `variant`/`solid` всегда важнее выбранного стиля. Чистая функция —
 * тестируется без DOM.
 *   full   → все разрезы (variant D)
 *   single → один разрез (variant C)
 *   solid  → цельный контур (solid); variant-база D (акцент-детали остаются)
 * Для не-solid стилей `solid` падает на SOLID_BY_DEFAULT (звонки/статусы сплошные).
 */
export function resolveIconRender(
  style: IconStyle,
  variantProp: IconVariant | undefined,
  solidProp: boolean | undefined,
  name: string,
): { variant: IconVariant; solid: boolean } {
  const variant = variantProp ?? (style === "single" ? "C" : "D");
  const solid = solidProp ?? (style === "solid" ? true : SOLID_BY_DEFAULT.includes(name));
  return { variant, solid };
}

export interface TasklessIconProps
  extends Omit<React.SVGProps<SVGSVGElement>, "ref"> {
  /** Icon id, e.g. "rocket", "status-done", "arrow-right". */
  name: IconName | string;
  /** Pixel size (width = height). Default 24. */
  size?: number | undefined;
  /**
   * A = one cut · B = all cuts · C = one cut + accent · D = all cuts + accent.
   * Default "D".
   */
  variant?: IconVariant | undefined;
  /** Base stroke color. Defaults to currentColor (inherits text color). */
  color?: string | undefined;
  /** Accent color used by accent details in variants C/D. Default Taskless blue. */
  accentColor?: string | undefined;
  /** Override the auto stroke width for the given size. */
  strokeWidth?: number | undefined;
  /** Play the entrance animation on mount. Default false. */
  animate?: boolean | undefined;
  /** Play the entrance animation on hover. Default false. */
  animateOnHover?: boolean | undefined;
  /** Change this value (number/string) to replay the animation on demand. */
  replayKey?: number | string | undefined;
  /** Start delay (ms) before the entrance animation. Default 0. */
  animationDelay?: number | undefined;
  /** Override the per-icon animation preset. */
  animationMode?: AnimMode | undefined;
  /** Per-call overrides for the animation preset. */
  duration?: number | undefined;
  spinDeg?: number | undefined;
  stagger?: number | undefined;
  seq?: number | undefined;
  /** Accessible label. When omitted the icon is aria-hidden. */
  title?: string | undefined;
  /**
   * Оптический зум (insetFor + компенсация штриха). Выключаем, когда реальный
   * размер иконки неизвестен (нет size и распознаваемого класса) — иначе
   * дефолтные 24px с максимальным зумом распирают контейнеры-чипы.
   */
  zoom?: boolean | undefined;
  /**
   * CSS-трансформ САМОГО ГЛИФА (`rotate(180deg)`, `scale(-1, 1)`) — для иконок,
   * которых в сете нет своим глифом: ArrowDown = перевёрнутая ArrowUp.
   * Ложится на внутреннюю группу `g.ic-glyph`, которой анимации не касаются;
   * в `style.transform` у <svg> такому повороту не место — его стирает
   * подготовка появления и переписывает режим spin (TAS-734).
   */
  glyphTransform?: string | undefined;
  /**
   * Форсит цельный (сплошной) контур, игнорируя разрезы «broken outline»
   * (данные `gaps` при этом не меняются). Не передан → зоны из
   * SOLID_BY_DEFAULT рисуются сплошными, остальные с разрезами; `solid={false}`
   * форсит разрезы даже для этих зон.
   */
  solid?: boolean | undefined;
}

// Акцент = акцентный цвет воркспейса (--primary, его инъектит white-label и
// он свой в светлой/тёмной теме); дизайнерский синий — финальный фоллбэк.
// Погасить/сменить точечно можно через --tl-icon-accent
// (например, внутри залитых кнопок: --tl-icon-accent: currentColor).
const DEFAULT_ACCENT = "var(--tl-icon-accent, var(--primary, oklch(0.62 0.19 258)))";

// Оптический зум: глифы сета занимают в среднем ~74% бокса 24×24 (у lucide
// ~85%), из-за чего иконки в UI читаются мельче при том же размере. Обрезаем
// viewBox с каждой стороны — но мелкие иконки (чипы, статусы 12px) зумим
// слабее: на маленьких размерах полный зум делает глиф раздутым, а штрих
// относительно жирным. Крайние глифы (send, tag, edit…) доходят до ~23 и
// вылезают за box до ~1 юнита — поэтому overflow:visible, а не клип.
// 12px → +8% · 16px → +14% · 20px+ → +18%
function insetFor(size: number): number {
  if (size <= 12) return 0.9;
  if (size <= 16) return 0.9 + ((size - 12) / 4) * 0.5;
  if (size <= 20) return 1.4 + ((size - 16) / 4) * 0.4;
  return 1.8;
}

/* ─────────────────────────── rendering ─────────────────────────── */

function partColor(part: Part, variant: IconVariant): string {
  if (part.col) return part.col;
  const accentOn = (variant === "C" || variant === "D") && part.accent;
  if (part.activeFill) {
    return accentOn ? "var(--icon-accent)" : "currentColor";
  }
  return accentOn ? "var(--icon-accent)" : "currentColor";
}

function renderParts(def: IconDef, variant: IconVariant, sw: number, maskId: string | null, solid: boolean) {
  const els: React.ReactNode[] = [];
  def.forEach((part, i) => {
    if (!part || part.t === "hole") return;
    const color = partColor(part, variant);
    const key = "p" + i;
    const common: Record<string, unknown> = {};
    if (part.tf) {
      common.transform = part.tf;
      if (!part.scaleStroke) common.vectorEffect = "non-scaling-stroke";
    }
    if (part.masked && maskId) common.mask = `url(#${maskId})`;

    if (part.fill || part.activeFill) {
      common.fill = color;
    } else {
      const gaps = part.gaps;
      let dash = "100 0";
      if (part.dashArray) dash = part.dashArray;
      else if (!solid && gaps && gaps.length) {
        const used = variant === "B" || variant === "D" ? gaps : gaps.slice(0, 1);
        dash = dashFor(used);
      }
      Object.assign(common, {
        fill: "none",
        stroke: color,
        strokeWidth: sw,
        strokeLinecap: "round",
        strokeLinejoin: "round",
        pathLength: 100,
        strokeDasharray: dash,
        "data-dash": dash,
      });
    }

    if (part.t === "path") els.push(<path key={key} d={part.d} {...(common as any)} />);
    else if (part.t === "circle") els.push(<circle key={key} cx={part.cx} cy={part.cy} r={part.r} {...(common as any)} />);
    else els.push(<rect key={key} x={part.x} y={part.y} width={part.w} height={part.h} rx={part.rx} {...(common as any)} />);
  });
  return els;
}

function renderHoleMask(def: IconDef, maskId: string) {
  const holes = def.filter((p): p is Part => !!p && p.t === "hole");
  if (!holes.length) return null;
  return (
    <mask id={maskId} maskUnits="userSpaceOnUse" x="0" y="0" width="24" height="24">
      <rect x="0" y="0" width="24" height="24" fill="#fff" data-mk="1" />
      {holes.map((h, i) =>
        h.d ? (
          <path key={i} d={h.d} fill="none" stroke="#000" strokeWidth={h.sw ?? 2.2} strokeLinecap="round" strokeLinejoin="round" data-mk="1" />
        ) : (
          <circle key={i} cx={h.cx} cy={h.cy} r={h.r} fill="#000" data-mk="1" />
        )
      )}
    </mask>
  );
}

/* ─────────────────────────── animation ─────────────────────────── */

const SVGNS = "http://www.w3.org/2000/svg";
const FILL_SEL =
  "circle[fill]:not([fill='none']):not([data-mk]):not([data-rev]), rect[fill]:not([fill='none']):not([data-mk]):not([data-rev]), path[fill]:not([fill='none']):not([data-mk]):not([data-rev])";
const SCALE_SEL = FILL_SEL + ", g.ic-body [data-pop]";

// Инлайновый transform у <svg> — рабочая поверхность анимации (режим spin
// пишет туда поворот), но не только её: поворот может прийти и снаружи —
// глифом (`glyphTransform`) или style вызывающего кода. Поэтому чистим ровно
// то, что писали сами: до TAS-734 подготовка появления затирала здесь поворот
// глифа ArrowDown, и на десктопе (где анимация включена) стрелка смотрела вверх.
function setAnimTransform(svg: SVGSVGElement, value: string) {
  svg.dataset.animTf = "1";
  svg.style.transform = value;
}

function clearAnimTransform(svg: SVGSVGElement) {
  if (!svg.dataset.animTf) return;
  delete svg.dataset.animTf;
  svg.style.transform = "";
}

function prefersReduced() {
  return typeof window !== "undefined" && window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function buildReveal(svg: SVGSVGElement, body: SVGGElement): NodeListOf<SVGElement> {
  let mid = body.dataset.revealId;
  if (mid) return svg.querySelectorAll<SVGElement>(`#${mid} [data-rev]`);
  mid = "rev-" + Math.random().toString(36).slice(2, 8);
  const mask = document.createElementNS(SVGNS, "mask");
  mask.setAttribute("id", mid);
  mask.setAttribute("maskUnits", "userSpaceOnUse");
  mask.setAttribute("x", "-3"); mask.setAttribute("y", "-3");
  mask.setAttribute("width", "30"); mask.setAttribute("height", "30");
  body.querySelectorAll("path, circle, rect").forEach((el) => {
    const cl = el.cloneNode(false) as SVGElement;
    cl.removeAttribute("mask");
    cl.style.cssText = "";
    const strokeAttr = el.getAttribute("stroke");
    const isStroke = strokeAttr && strokeAttr !== "none";
    const smallRing = isStroke && el.tagName === "circle" && (parseFloat(el.getAttribute("r") || "0")) <= 3;
    if (isStroke && !smallRing) {
      const w = parseFloat(el.getAttribute("stroke-width") || "2");
      cl.setAttribute("stroke", "#fff");
      cl.setAttribute("fill", "none");
      cl.setAttribute("stroke-width", String(w + 0.75));
      cl.setAttribute("stroke-linecap", "round");
      cl.setAttribute("stroke-linejoin", "round");
      cl.setAttribute("pathLength", "100");
      cl.setAttribute("stroke-dasharray", "100 100");
      cl.setAttribute("stroke-dashoffset", "100");
      cl.setAttribute("data-rev", "1");
    } else if (smallRing) {
      const w2 = parseFloat(el.getAttribute("stroke-width") || "2");
      cl.setAttribute("stroke", "#fff");
      cl.setAttribute("fill", "none");
      cl.setAttribute("stroke-width", String(w2 + 0.75));
      cl.removeAttribute("stroke-dasharray");
      cl.setAttribute("data-fillrev", "1");
      el.setAttribute("data-pop", "1");
    } else {
      cl.setAttribute("fill", "#fff");
      cl.setAttribute("stroke", "none");
      cl.removeAttribute("stroke-dasharray");
      cl.setAttribute("data-fillrev", "1");
    }
    mask.appendChild(cl);
  });
  svg.appendChild(mask);
  body.dataset.revealId = mid;
  return svg.querySelectorAll<SVGElement>(`#${mid} [data-rev]`);
}

function prep(svg: SVGSVGElement, cfg: ResolvedCfg) {
  if (prefersReduced()) return;
  const body = svg.querySelector<SVGGElement>("g.ic-body");
  if (!body) return;
  clearAnimTransform(svg); svg.style.opacity = "";
  if (cfg.mode === "pop") {
    body.style.transformBox = "fill-box"; body.style.transformOrigin = "center";
    body.style.transition = "none"; body.style.transform = "scale(0.2)"; body.style.opacity = "0";
    return;
  }
  if (cfg.mode === "fade") {
    body.style.transition = "none"; body.style.opacity = "0";
    return;
  }
  const revs = buildReveal(svg, body);
  body.setAttribute("mask", `url(#${body.dataset.revealId})`);
  revs.forEach((el) => { el.style.transition = "none"; el.style.strokeDashoffset = "100"; });
  svg.querySelectorAll<SVGElement>(SCALE_SEL).forEach((el) => {
    el.style.transformBox = "fill-box"; el.style.transformOrigin = "center";
    el.style.transition = "none"; el.style.transform = "scale(0)";
  });
  if (cfg.mode === "spin") {
    svg.style.transformOrigin = "center"; svg.style.transition = "none";
    setAnimTransform(svg, `rotate(-${cfg.deg}deg)`);
  }
}

function play(svg: SVGSVGElement, cfg: ResolvedCfg) {
  if (prefersReduced()) return;
  const body = svg.querySelector<SVGGElement>("g.ic-body");
  if (!body) return;
  const delay = cfg.delay;

  if (cfg.mode === "pop") {
    body.style.transformBox = "fill-box"; body.style.transformOrigin = "center";
    body.style.transition = "none"; body.style.transform = "scale(0.2)"; body.style.opacity = "0";
    void body.getBoundingClientRect();
    body.style.transition = `transform .55s cubic-bezier(.34,1.56,.64,1) ${delay}ms, opacity .25s ease ${delay}ms`;
    body.style.transform = "scale(1)"; body.style.opacity = "1";
    return;
  }
  if (cfg.mode === "fade") {
    body.style.transition = "none"; body.style.opacity = "0";
    void body.getBoundingClientRect();
    body.style.transition = `opacity .5s ease ${delay}ms`;
    body.style.opacity = "1";
    return;
  }

  const DUR = cfg.dur;
  const stag = cfg.stagger;
  const seq = cfg.seq;
  const revs = buildReveal(svg, body);
  body.setAttribute("mask", `url(#${body.dataset.revealId})`);
  revs.forEach((el) => { el.style.transition = "none"; el.style.strokeDashoffset = "100"; });
  void body.getBoundingClientRect();
  let maxExtra = 0;
  const order: number[] = [];
  revs.forEach((_, i) => order.push(i));
  if (stag) for (let k = order.length - 1; k > 0; k--) { const j = Math.floor(Math.random() * (k + 1)); [order[k], order[j]] = [order[j]!, order[k]!]; }
  revs.forEach((el, i) => {
    const extra = seq ? i * seq : stag ? (order[i] ?? 0) * stag * (0.6 + Math.random() * 0.6) : 0;
    if (extra > maxExtra) maxExtra = extra;
    el.style.transition = `stroke-dashoffset ${DUR}ms cubic-bezier(.45,0,.2,1) ${delay + extra}ms`;
    el.style.strokeDashoffset = "0";
  });
  if (cfg.mode === "spin") {
    svg.style.transformOrigin = "center"; svg.style.transition = "none";
    setAnimTransform(svg, `rotate(-${cfg.deg}deg)`);
    void svg.getBoundingClientRect();
    svg.style.transition = `transform ${DUR}ms cubic-bezier(.3,0,.2,1) ${delay}ms`;
    setAnimTransform(svg, "rotate(0deg)");
  }
  const bAny = body as unknown as { __revT?: number };
  if (bAny.__revT) clearTimeout(bAny.__revT);
  bAny.__revT = window.setTimeout(() => body.removeAttribute("mask"), delay + DUR + maxExtra + 80);
  svg.querySelectorAll<SVGElement>(SCALE_SEL).forEach((el, i) => {
    const isPop = el.hasAttribute("data-pop");
    const d = delay + (isPop ? 320 : 240) + i * 50;
    el.style.transformBox = "fill-box"; el.style.transformOrigin = "center";
    el.style.transition = "none"; el.style.transform = "scale(0)";
    void el.getBoundingClientRect();
    el.style.transition = `transform .5s cubic-bezier(.34,1.56,.64,1) ${d}ms`;
    el.style.transform = "scale(1)";
  });
}

interface ResolvedCfg {
  mode: AnimMode; dur: number; deg: number; stagger: number; seq: number; delay: number;
}
function resolveCfg(name: string, props: TasklessIconProps): ResolvedCfg {
  const preset = ANIM[name] || {};
  return {
    mode: props.animationMode ?? preset.mode ?? "draw",
    dur: props.duration ?? preset.dur ?? 620,
    deg: props.spinDeg ?? preset.deg ?? 90,
    stagger: props.stagger ?? preset.stagger ?? 0,
    seq: props.seq ?? preset.seq ?? 0,
    delay: props.animationDelay ?? 0,
  };
}

/* ─────────────────────────── component ─────────────────────────── */

export const TasklessIcon = React.forwardRef<SVGSVGElement, TasklessIconProps>(function TasklessIcon(
  {
    name, size = 24, variant: variantProp, color, accentColor = DEFAULT_ACCENT, strokeWidth,
    animate = false, animateOnHover = false, replayKey, animationDelay,
    animationMode, duration, spinDeg, stagger, seq, title, zoom = true, solid: solidProp,
    glyphTransform,
    style, onMouseEnter, ...rest
  },
  forwardedRef
) {
  const innerRef = useRef<SVGSVGElement | null>(null);
  const setRef = (el: SVGSVGElement | null) => {
    innerRef.current = el;
    if (typeof forwardedRef === "function") forwardedRef(el);
    else if (forwardedRef) (forwardedRef as React.MutableRefObject<SVGSVGElement | null>).current = el;
  };

  // Фактический рендер-размер: иконки нередко сайзятся CSS-классом из
  // scss-модуля (`.chipIcon { width: 13px }`) при дефолтных атрибутах 24 —
  // тогда штрих, посчитанный от 24, после CSS-сжатия становится ниткой.
  // Меряем клиентскую ширину и считаем толщину от неё. clientWidth не
  // зависит от transform'ов (spin/pop-анимации не сбивают замер).
  const [measured, setMeasured] = useState<number | null>(null);
  const sizeRef = useRef(size);
  sizeRef.current = size;
  useLayoutEffect(() => {
    if (typeof ResizeObserver === "undefined") return;
    const el = innerRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => {
      const w = el.clientWidth || el.getBoundingClientRect().width;
      if (!w) return;
      setMeasured((prev) => {
        const ref = prev ?? sizeRef.current;
        return Math.abs(ref - w) < 0.5 ? prev : Math.round(w);
      });
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const def = ICONS[name] as IconDef | undefined;
  const uid = useId().replace(/[:]/g, "");
  const holeMaskId = def && def.some((p) => p && p.t === "hole") ? `hole-${uid}` : null;
  const effSize = measured ?? size;
  const inset = zoom ? insetFor(effSize) : 0;
  const visible = 24 - 2 * inset;
  // Компенсируем зум: strokeFor задаёт «чернила» в исходном боксе 24 —
  // без множителя viewBox-зум утолщал бы штрих пропорционально.
  const sw = strokeWidth ?? strokeFor(effSize) * (visible / 24);
  // Глобальные настройки иконок (юзер): стиль + гейты анимаций. Инстансные пропы важнее.
  const iconPrefs = useIconRenderPrefs();
  const { variant, solid: solidResolved } = resolveIconRender(iconPrefs.style, variantProp, solidProp, name);
  // Анимации: инстансный проп И глобальный тумблер (юзер может выключить появление/ховер).
  const effAnimate = animate && iconPrefs.animate;
  const effHover = animateOnHover && iconPrefs.animateHover;

  // hide before first paint when animating on mount
  useLayoutEffect(() => {
    if (!effAnimate || !innerRef.current) return;
    prep(innerRef.current, resolveCfg(name, { animationMode, duration, spinDeg, stagger, seq, animationDelay } as TasklessIconProps));
  }, [name]);

  // run entrance animation on mount / when replayKey changes
  useEffect(() => {
    if (!effAnimate || !innerRef.current) return;
    const svg = innerRef.current;
    const raf = requestAnimationFrame(() =>
      play(svg, resolveCfg(name, { animationMode, duration, spinDeg, stagger, seq, animationDelay } as TasklessIconProps))
    );
    return () => cancelAnimationFrame(raf);
  }, [name, effAnimate, replayKey]);

  // Реплей по наведению — ТОЛЬКО если иконка внутри кликабельного элемента
  // (кнопка, ссылка, пункт меню, таб): наведение на него целиком анимирует
  // иконку. Декоративные иконки вне кликабельных хостов от ховера не
  // анимируются. mouseenter не всплывает и не рефайрится при движении внутри
  // хоста, так что реплей ровно один на вход курсора.
  useEffect(() => {
    if (!effHover) return;
    const svg = innerRef.current;
    if (!svg) return;
    const host = svg.closest('button, a, [role="button"], [role="menuitem"], [role="tab"], [role="option"], label');
    if (!host) return;
    const onEnter = () =>
      play(svg, resolveCfg(name, { animationMode, duration, spinDeg, stagger, seq, animationDelay } as TasklessIconProps));
    host.addEventListener("mouseenter", onEnter);
    return () => host.removeEventListener("mouseenter", onEnter);
  }, [effHover, name, animationMode, duration, spinDeg, stagger, seq, animationDelay]);

  const handleEnter: React.MouseEventHandler<SVGSVGElement> = (e) => {
    onMouseEnter?.(e);
  };

  if (!def) {
    if (typeof console !== "undefined") console.warn(`TasklessIcon: unknown icon "${name}"`);
    return null;
  }

  return (
    <svg
      ref={setRef}
      viewBox={`${inset} ${inset} ${visible} ${visible}`}
      width={size}
      height={size}
      fill="none"
      data-icon={name}
      role={title ? "img" : undefined}
      aria-hidden={title ? undefined : true}
      aria-label={title}
      onMouseEnter={handleEnter}
      style={{ color, overflow: "visible", ["--icon-accent" as any]: accentColor, ...style }}
      {...rest}
    >
      {title ? <title>{title}</title> : null}
      {holeMaskId ? renderHoleMask(def, holeMaskId) : null}
      {glyphTransform ? (
        // Центр вращения — 12,12 (центр исходного бокса 24×24), тот же, что был
        // у <svg>. transform-box: view-box кладёт начало reference box в НАЧАЛО
        // координат вьюбокса (0,0), а не в его min-x/min-y — поэтому origin
        // задан абсолютом, а не `center`: при зуме вьюбокс равен
        // `inset inset (24-2*inset) (24-2*inset)`, и `center` дал бы
        // (12-inset, 12-inset) — глиф уезжал бы на 2*inset вверх-влево
        // (проверено в Chromium: size-3 → сдвиг ~1px при 12px иконки).
        <g className="ic-glyph" style={{ transform: glyphTransform, transformBox: "view-box", transformOrigin: "12px 12px" }}>
          <g className="ic-body">{renderParts(def, variant, sw, holeMaskId, solidResolved)}</g>
        </g>
      ) : (
        <g className="ic-body">{renderParts(def, variant, sw, holeMaskId, solidResolved)}</g>
      )}
    </svg>
  );
});

export default TasklessIcon;
export type { IconName } from "./tasklessIconsData";
