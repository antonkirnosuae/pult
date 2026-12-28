// TAS-1356: раскладка календаря — сетка с понедельника, полосы оплат на
// десктопе (как в макете: недели, лейны, струны, подложки выходных) и
// маленький месяц + список по дням на телефоне.
import { dayOfMonth, fromDayNumber } from "../../contract/dates";
import type { Locale } from "../../contract/index";
import type { StrandSpec } from "../strandEngine";
import { dayMonthLabel, type CalendarData, type CalendarItem } from "./model";

const DAY_MS = 86_400_000;

export type MeasureText = (text: string, px: number, weight: number) => number;

let canvasContext: CanvasRenderingContext2D | null | undefined;
const textWidthCache = new Map<string, number>();

export function measureText(text: string, px: number, weight: number): number {
  const key = `${text}|${px}|${weight}`;
  const cached = textWidthCache.get(key);
  if (cached !== undefined) return cached;
  let width: number | null = null;
  if (typeof document !== "undefined") {
    if (canvasContext === undefined) {
      try {
        canvasContext = document.createElement("canvas").getContext("2d");
      } catch {
        canvasContext = null;
      }
    }
    if (canvasContext && typeof canvasContext.measureText === "function") {
      try {
        canvasContext.font = `${weight} ${px}px -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif`;
        width = canvasContext.measureText(text).width * 1.02;
      } catch {
        width = null;
      }
    }
  }
  if (width === null || !Number.isFinite(width)) {
    width = text.length * px * 0.55;
  }
  textWidthCache.set(key, width);
  return width;
}

export type GridDay = {
  d: number;
  date: string;
  day: number;
  inMonth: boolean;
  weekday: number;
  isToday: boolean;
  label: string;
};

export type GridWeek = { start: number; days: GridDay[] };

export type MonthGrid = {
  year: number;
  month: number;
  A: number;
  B: number;
  w0: number;
  weeks: GridWeek[];
};

function dayCellLabel(
  d: number,
  col: number,
  A: number,
  B: number,
  T: number,
  locale: Locale,
): string {
  const out = d < A || d > B;
  const dom = dayOfMonth(d);
  if (d === T) return String(dom);
  if (!out && d !== A) return String(dom);
  if (d === A || dom === 1 || col === 0) return dayMonthLabel(d, locale);
  return String(dom);
}

export function buildMonthGrid(
  year: number,
  month: number,
  today?: number,
  locale: Locale = "ru",
): MonthGrid {
  const mo = month - 1;
  const A = Date.UTC(year, mo, 1) / DAY_MS;
  const B = Date.UTC(year, mo + 1, 0) / DAY_MS;
  const weekdayOfA = (new Date(A * DAY_MS).getUTCDay() + 6) % 7;
  const w0 = A - weekdayOfA;
  const T = today ?? Number.NaN;
  const weeks: GridWeek[] = [];
  for (let w = w0; w <= B; w += 7) {
    const days: GridDay[] = [];
    for (let i = 0; i < 7; i += 1) {
      const d = w + i;
      const out = d < A || d > B;
      days.push({
        d,
        date: fromDayNumber(d),
        day: dayOfMonth(d),
        inMonth: !out,
        weekday: i,
        isToday: d === T,
        label: dayCellLabel(d, i, A, B, T, locale),
      });
    }
    weeks.push({ start: w, days });
  }
  return { year, month, A, B, w0, weeks };
}

export type DesktopEntry = {
  item: CalendarItem;
  x0: number | null;
  a: number;
  b: number;
  lane: number;
  cy: number;
  s: [number, number] | null;
  size: number;
  hot: boolean;
};

export type DesktopWeek = {
  start: number;
  y: number;
  h: number;
  tx: number;
  todayWeek: boolean;
  days: GridDay[];
  entries: DesktopEntry[];
};

export type DesktopLayout = {
  compact: boolean;
  L: number;
  CW: number;
  right: number;
  height: number;
  weekdayX: number[];
  weeks: DesktopWeek[];
  strands: StrandSpec[];
  rects: Array<[number, number, number, number]>;
};

/** Ширина кадра макета: по ней считаем, пока настоящая не измерена. */
export const FRAME_WIDTH = 1440;
const PANEL_WIDTH = 460;

/** `viewport` — ширина прокручиваемой области; в compact справа лежит панель. */
export function buildDesktopLayout(
  data: CalendarData,
  compact: boolean,
  measure: MeasureText = measureText,
  viewport: number = FRAME_WIDTH,
): DesktopLayout {
  const C = compact;
  const { T, A, B } = data;
  const grid = buildMonthGrid(data.year, data.month, T, data.locale ?? "ru");
  const L = C ? 24 : 60;
  const right = C ? viewport - PANEL_WIDTH : viewport;
  const CW = (right - L - (C ? 12 : 60)) / 7;
  const X = (i: number) => L + i * CW;
  const LH = 24;
  const weekdayX = [0, 1, 2, 3, 4, 5, 6].map((i) => X(i) + 8);
  const strands: StrandSpec[] = [];
  const rects: Array<[number, number, number, number]> = [];
  const weeks: DesktopWeek[] = [];
  let y = 28;

  for (const week of grid.weeks) {
    const w = week.start;
    const todayWeek = T >= w && T < w + 7;
    const tx = X(T - w);
    const sizeOf = (item: CalendarItem) =>
      !item.past && !C && (item.tone === "red" || item.tone === "yellow") ? 16 : 14;
    const lab = (item: CalendarItem) => {
      const size = sizeOf(item);
      // TAS-1406: значок 16px + зазор 6px входит в ширину подписи, как в макете.
      const iconWidth = item.icon ? 22 : 0;
      return (
        iconWidth +
        measure(item.name, size, size > 14 ? 600 : 400) +
        (C ? 0 : 14 + measure(item.cap, 14, 400)) +
        14
      );
    };
    // TAS-1433: у последних дней недели подпись шире колонки и уходила за
    // край экрана. Сдвигаем влево ровно на столько, чтобы она поместилась.
    const labelX = (item: CalendarItem) => {
      const x = X(item.d - w) + 8;
      const textWidth = lab(item) - 14;
      return Math.max(X(0) + 8, Math.min(x, right - 12 - textWidth));
    };
    type RawEntry = {
      item: CalendarItem;
      x0: number | null;
      a: number;
      b: number;
      s: [number, number] | null;
    };
    const rawEntries: RawEntry[] = [];

    for (const item of data.long) {
      // Долгая проблема активна до сегодня: если она началась до начала
      // видимой сетки, подтягиваем её к первому числу месяца, иначе подпись
      // пропадала вовсе (у всех недель x0 === null). В будущем месяце, чья
      // первая неделя уже включает сегодня, к A не подтягиваем: иначе
      // просрочка рисовалась бы плашкой на будущем дне (телефон её скрывает).
      const start = item.d < grid.w0 ? (A <= T ? A : item.d) : item.d;
      if (start >= w + 7 || w > T) continue;
      const has = start >= w;
      const x0 = has ? X(start - w) + 8 : null;
      const a = has ? x0! + lab(item) : 0;
      const b = todayWeek ? tx : right;
      rawEntries.push({ item, x0, a, b: Math.max(b, a), s: [a, b] });
    }

    for (const item of [...data.past, ...data.now]) {
      if (item.d < w || item.d >= w + 7) continue;
      const x0 = labelX(item);
      rawEntries.push({ item, x0, a: x0, b: x0 + lab(item), s: null });
    }

    for (const item of data.pay(Math.max(w, T), w + 6)) {
      const x0 = labelX(item);
      const lineStart = todayWeek ? tx : 0;
      rawEntries.push({
        item,
        x0,
        a: Math.min(lineStart, x0),
        b: x0 + lab(item),
        s: [lineStart, x0 - 6],
      });
    }

    const lanes: Array<Array<[number, number]>> = [];
    const entries: DesktopEntry[] = [];
    for (const raw of rawEntries) {
      let lane = lanes.findIndex((laneItems) =>
        laneItems.every((q) => raw.a >= q[1] + 6 || raw.b <= q[0] - 6),
      );
      if (lane < 0) {
        lanes.push([]);
        lane = lanes.length - 1;
      }
      lanes[lane]!.push([raw.a, raw.b]);
      const cy = 31 + lane * LH + LH / 2;
      const size = sizeOf(raw.item);
      entries.push({ ...raw, lane, cy, size, hot: size > 14 });
      if (raw.s && raw.s[1] - raw.s[0] > 6) {
        strands.push({
          k: raw.item.key,
          tone: raw.item.tone,
          t: "h",
          x: raw.s[0],
          y: y + cy,
          dir: 1,
          len: raw.s[1] - raw.s[0],
          both: true,
          dash: raw.item.forecast,
          n: raw.item.long ? w % 97 : 0,
        });
      }
    }

    const h = Math.max(58, 32 + lanes.length * LH + 8);
    rects.push([X(5) + 3, y, 2 * CW - 6, h - 6]);
    weeks.push({
      start: w,
      y,
      h,
      tx,
      todayWeek,
      days: week.days,
      entries,
    });
    y += h + 4;
  }

  return {
    compact: C,
    L,
    CW,
    right,
    height: y,
    weekdayX,
    weeks,
    strands,
    rects,
  };
}

export type PhoneCell = {
  d: number;
  date: string;
  out: boolean;
  day: number;
  weekend: boolean;
  isToday: boolean;
  items: CalendarItem[];
};

export type PhoneLayout = {
  w0: number;
  cells: PhoneCell[];
  before: CalendarItem[];
  after: CalendarItem[];
  all: CalendarItem[];
};

export function buildPhoneLayout(data: CalendarData): PhoneLayout {
  const { A, B, T } = data;
  const grid = buildMonthGrid(data.year, data.month, T, data.locale ?? "ru");
  const inMonth = (item: CalendarItem) => item.d >= A && item.d <= B;
  // Долгая проблема активна до сегодня: в текущем и прошедшем месяце она
  // видна, даже если началась раньше (с датой начала), а в будущем — нет.
  const long = T >= A ? data.long.filter((item) => item.d <= B) : [];
  const before = [...long, ...data.past.filter(inMonth), ...data.now.filter(inMonth)].sort(
    (a, b) => a.d - b.d,
  );
  const after = data.pay(Math.max(A, T), B);
  const all = [...before, ...after];
  const cells: PhoneCell[] = grid.weeks.flatMap((week) =>
    week.days.map((day) => ({
      d: day.d,
      date: day.date,
      out: !day.inMonth,
      day: day.day,
      weekend: day.weekday > 4,
      isToday: day.d === T,
      items: day.inMonth ? all.filter((item) => item.d === day.d) : [],
    })),
  );
  return { w0: grid.w0, cells, before, after, all };
}
