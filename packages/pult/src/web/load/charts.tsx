// TAS-1367: график нагрузки 0…100 % за период. Линия рвётся там, где замеров
// не было; одна точка рисуется точкой. Указатель показывает значение под
// курсором (общее время для всех строк задаёт вид).
import {
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import type { LoadRange } from "../../contract/index";
import {
  buildLoadSeries,
  formatLoadPercent,
  isBeforeFirstPoint,
  loadTicks,
  seriesValueAt,
  tickLabelWidth,
  type LoadMetric,
  type LoadSeries,
} from "./model";
import type { LoadHistory, Locale } from "../../contract/index";
import { dictionaries } from "../../i18n";
import { useLocale } from "../i18n";

function plotGeometry(series: LoadSeries): { line: string; area: string; singles: Array<[number, number]> } {
  const span = Math.max(1, series.end - series.start);
  const segments: Array<Array<{ x: number; y: number }>> = [];
  let current: Array<{ x: number; y: number }> = [];
  let previousTime: number | null = null;
  const singles: Array<[number, number]> = [];

  for (const point of series.points) {
    const gap =
      previousTime !== null && point.time - previousTime > series.bucketMs * 1.75;
    if (point.value === null || gap) {
      if (current.length > 0) segments.push(current);
      current = [];
      if (point.value === null) {
        previousTime = point.time;
        continue;
      }
    }
    const x = ((point.time - series.start) / span) * 1000;
    const y = 100 - Math.max(0, Math.min(100, point.value));
    current.push({ x, y });
    previousTime = point.time;
  }
  if (current.length > 0) segments.push(current);

  let line = "";
  let area = "";
  for (const segment of segments) {
    if (segment.length === 1) {
      singles.push([segment[0]!.x, segment[0]!.y]);
    }
    segment.forEach((point, index) => {
      line += `${index === 0 ? "M" : "L"}${point.x.toFixed(1)} ${point.y.toFixed(1)}`;
    });
    const first = segment[0]!;
    const last = segment[segment.length - 1]!;
    area += `M${first.x.toFixed(1)} 100L${first.x.toFixed(1)} ${first.y.toFixed(1)}`;
    for (let index = 1; index < segment.length; index += 1) {
      const point = segment[index]!;
      area += `L${point.x.toFixed(1)} ${point.y.toFixed(1)}`;
    }
    area += `L${last.x.toFixed(1)} 100Z`;
  }
  return { line, area, singles };
}

export function LoadPlot({
  series,
  tone,
  className = "",
}: {
  series: LoadSeries;
  tone: "green" | "yellow" | "red" | "none";
  className?: string;
}) {
  const geometry = plotGeometry(series);
  return (
    <svg
      className={`plot t-${tone} ${className}`}
      viewBox="0 0 1000 100"
      preserveAspectRatio="none"
      aria-hidden="true"
    >
      {geometry.area ? <path className="ar" d={geometry.area} /> : null}
      {geometry.line ? <path className="ln" d={geometry.line} /> : null}
      {geometry.singles.map(([x, y], index) => (
        <circle key={index} className="pt" cx={x} cy={y} r={2.2} />
      ))}
    </svg>
  );
}

/** Место указателя на графике: подписи стоят у курсора, а не у начала шкалы. */
export function probeLeft(probe: number): string {
  return `${(Math.max(0, Math.min(1, probe)) * 100).toFixed(2)}%`;
}

/** Время под курсором. У краёв шкалы не уходит за экран. */
export function ProbeTime({ probe, label }: { probe: number; label: string }) {
  const edge = probe < 0.12 ? "l" : probe > 0.88 ? "r" : "";
  return (
    <span className={`tm ${edge}`} style={{ left: probeLeft(probe) }}>
      {label}
    </span>
  );
}

function valueText(value: number | null, locale: Locale): string {
  if (value === null) return dictionaries[locale].load.noMeasurementsAt;
  return formatLoadPercent(value, locale);
}

export function LoadChart({
  history,
  serverId,
  range,
  metric,
  mount,
  nowMs,
  tone,
  probe = null,
  className = "",
}: {
  history: LoadHistory | null;
  serverId: string;
  range: LoadRange;
  metric: LoadMetric;
  mount: string | undefined;
  nowMs: number;
  tone: "green" | "yellow" | "red" | "none";
  probe?: number | null;
  className?: string;
}) {
  const locale = useLocale();
  const series = buildLoadSeries(history, serverId, range, metric, mount, nowMs);
  const probeValue = probe === null ? null : seriesValueAt(series, probe);
  // До первого замера периода за сервером ещё не следили: это не пропажа
  // замеров, и надпись «нет замеров» здесь только пугает.
  const beforeStart = probe !== null && probeValue === null && isBeforeFirstPoint(series, probe);
  const style =
    probe === null
      ? undefined
      : ({ "--at": probeLeft(probe) } as CSSProperties);
  return (
    <div
      className={`ct ${className}`}
      data-chart={serverId}
      data-m={metric}
      style={style}
    >
      <LoadPlot series={series} tone={tone} />
      <i className="cx" />
      {probe !== null && !beforeStart ? (
        <span className={`gv ${probe > 0.8 ? "lf" : ""}`} style={{ left: probeLeft(probe) }}>
          {valueText(probeValue, locale)}
        </span>
      ) : null}
    </div>
  );
}

/** Скрыть подпись, которая по центру своего времени не помещается у края шкалы. */
export function fitTicks<T extends { fraction: number; label: string }>(
  ticks: T[],
  width: number,
): T[] {
  if (!(width > 0)) return ticks;
  return ticks.filter((tick) => {
    const center = tick.fraction * width;
    const half = tickLabelWidth(tick.label) / 2;
    return center - half >= 0 && center + half <= width;
  });
}

export function LoadTicks({ range, nowMs }: { range: LoadRange; nowMs: number }) {
  const locale = useLocale();
  const ticks = loadTicks(range, nowMs, locale);
  const hostRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const element = hostRef.current;
    if (!element) return;
    const measure = () => setWidth(element.getBoundingClientRect().width);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const shown = fitTicks(ticks, width);
  return (
    <div className="tk" ref={hostRef} aria-hidden="true">
      {shown.map((tick) => (
        <span key={`${tick.fraction}:${tick.label}`} style={{ left: `${(tick.fraction * 100).toFixed(2)}%` }}>
          {tick.label}
        </span>
      ))}
    </div>
  );
}
