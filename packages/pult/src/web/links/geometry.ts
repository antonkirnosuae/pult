// TAS-1362: геометрия струн вида «Связи». Координаты считаются относительно
// содержимого `.scroll` (с добавлением scrollTop/scrollLeft), а сам холст
// Strand лежит внутри `.scroll` — поэтому при прокрутке линии остаются
// закреплёнными за своими строками. На смену ширины/данных геометрия
// пересчитывается заново.
import type { StrandSpec } from "../strandEngine";
import type { LinksModel } from "./model";

export type LinksGeometry = {
  lines: StrandSpec[];
  width: number;
  height: number;
};

type Box = {
  l: number;
  r: number;
  t: number;
  b: number;
  y: number;
  w: number;
  h: number;
};

const PHONE_COLUMN = 48;
const PHONE_ROW = 58;

function scaleOf(scroll: HTMLElement): number {
  const rect = scroll.getBoundingClientRect();
  if (!rect.width || !scroll.offsetWidth) return 1;
  return rect.width / scroll.offsetWidth || 1;
}

function measure(el: Element, scroll: HTMLElement): Box {
  const rect = el.getBoundingClientRect();
  const origin = scroll.getBoundingClientRect();
  const k = scaleOf(scroll);
  const l = (rect.left - origin.left) / k + scroll.scrollLeft;
  const r = (rect.right - origin.left) / k + scroll.scrollLeft;
  const t = (rect.top - origin.top) / k + scroll.scrollTop;
  const b = (rect.bottom - origin.top) / k + scroll.scrollTop;
  return { l, r, t, b, y: (t + b) / 2, w: r - l, h: b - t };
}

function contentRight(viewportRight: number, scroll: HTMLElement): number {
  const origin = scroll.getBoundingClientRect();
  const k = scaleOf(scroll);
  return (viewportRight - origin.left) / k + scroll.scrollLeft;
}

function textRight(el: Element, scroll: HTMLElement): number | null {
  if (!el.textContent || !el.textContent.trim()) return null;
  if (typeof document === "undefined" || typeof document.createRange !== "function") {
    return null;
  }
  const range = document.createRange();
  try {
    range.selectNodeContents(el);
    const rect = range.getBoundingClientRect();
    if (rect.width > 0 || rect.height > 0) {
      return contentRight(rect.right, scroll);
    }
  } catch {
    // fallback ниже
  }
  const rect = el.getBoundingClientRect();
  if (rect.width > 0 || rect.height > 0) return contentRight(rect.right, scroll);
  return null;
}

function contentHeight(scroll: HTMLElement): number {
  const origin = scroll.getBoundingClientRect();
  const k = scaleOf(scroll);
  let bottom = 0;
  for (const child of Array.from(scroll.children)) {
    if (child.classList.contains("bg")) continue;
    const rect = child.getBoundingClientRect();
    const value = (rect.bottom - origin.top) / k + scroll.scrollTop;
    if (value > bottom) bottom = value;
  }
  return Math.ceil(bottom || scroll.scrollHeight || 0);
}

export function buildLinksGeometry({
  root,
  scroll,
  model,
  phone,
  compact,
  phoneColumn,
}: {
  root: HTMLElement;
  scroll: HTMLElement;
  model: LinksModel;
  phone: boolean;
  compact: boolean;
  phoneColumn?: number;
}): LinksGeometry {
  const width = scroll.offsetWidth || root.offsetWidth || 0;
  const height = contentHeight(scroll);
  if (!width) return { lines: [], width, height };

  if (phone) {
    const lines: StrandSpec[] = [];
    const column = phoneColumn ?? PHONE_COLUMN;
    const svg = root.querySelector<SVGElement>(".mb svg");
    const projectIndex = new Map(model.projects.map((project, index) => [project.id, index]));

    if (svg) {
      const box = measure(svg, scroll);
      if (box.w > 0 || box.h > 0) {
        model.shared.forEach((row, index) => {
          const x = box.l + index * column + column / 2;
          const ys = [box.t];
          for (const projectId of row.projectIds) {
            const indexOf = projectIndex.get(projectId);
            if (indexOf === undefined) continue;
            ys.push(box.t + (indexOf + 0.5) * PHONE_ROW);
          }
          if (ys.length > 1) {
            lines.push({
              k: row.id,
              tone: row.status,
              t: "v",
              x,
              ys,
              lw: row.tone ? 2 : 1.5,
            });
          }
        });
      }
    }

    const rowElements = root.querySelectorAll<HTMLElement>("[data-link-project-row]");
    const rowById = new Map<string, HTMLElement>();
    rowElements.forEach((element) => {
      const id = element.dataset.linkProjectRow;
      if (id) rowById.set(id, element);
    });
    for (const project of model.projects) {
      const element = rowById.get(project.id);
      if (!element) continue;
      const rowBox = measure(element, scroll);
      let right = rowBox.l;
      const children = element.querySelectorAll<HTMLElement>(":scope > b, :scope > span");
      children.forEach((child) => {
        const value = textRight(child, scroll);
        if (value !== null && value > right) right = value;
      });
      const x = right + 10;
      const len = width - x;
      if (len > 4) {
        lines.push({
          k: `p${project.id}`,
          tone: project.status,
          t: "h",
          x,
          y: rowBox.y,
          dir: 1,
          len,
          both: true,
        });
      }
    }
    return { lines, width, height };
  }

  const lines: StrandSpec[] = [];
  const gsp = root.querySelector<HTMLElement>(".gsp");
  const projectElements = new Map<string, HTMLElement>();
  root.querySelectorAll<HTMLElement>("[data-link-project]").forEach((element) => {
    const id = element.dataset.linkProject;
    if (id) projectElements.set(id, element);
  });
  const rowElements = new Map<string, HTMLElement>();
  root.querySelectorAll<HTMLElement>("[data-link-row]").forEach((element) => {
    const id = element.dataset.linkRow;
    if (id) rowElements.set(id, element);
  });

  const projectBoxes = new Map<string, Box>();
  for (const project of model.projects) {
    const element = projectElements.get(project.id);
    if (element) projectBoxes.set(project.id, measure(element, scroll));
  }

  if (gsp) {
    const box = measure(gsp, scroll);
    if (box.w > 0) {
      for (const row of model.rows) {
        const element = rowElements.get(row.id);
        if (!element) continue;
        const rowBox = measure(element, scroll);
        for (const projectId of row.projectIds) {
          const projectBox = projectBoxes.get(projectId);
          if (!projectBox) continue;
          lines.push({
            k: row.id,
            tone: row.status,
            t: "c",
            x0: box.l,
            y0: rowBox.y,
            x1: box.r,
            y1: projectBox.y,
            lw: row.tone ? 1.7 : 1,
          });
        }
      }
    }
  }

  if (!compact) {
    for (const project of model.projects) {
      const box = projectBoxes.get(project.id);
      if (!box) continue;
      const x = box.r + 14;
      const len = width - x;
      if (len > 4) {
        lines.push({
          k: `p${project.id}`,
          tone: project.status,
          t: "h",
          x,
          y: box.y,
          dir: 1,
          len,
        });
      }
    }
  }

  return { lines, width, height };
}

export function sameGeometry(a: LinksGeometry, b: LinksGeometry): boolean {
  if (a.width !== b.width || a.height !== b.height) return false;
  if (a.lines.length !== b.lines.length) return false;
  for (let i = 0; i < a.lines.length; i += 1) {
    const left = a.lines[i]!;
    const right = b.lines[i]!;
    if (
      left.k !== right.k ||
      left.tone !== right.tone ||
      left.t !== right.t ||
      left.lw !== right.lw
    ) {
      return false;
    }
    if (left.t === "c" && right.t === "c") {
      if (
        left.x0 !== right.x0 ||
        left.y0 !== right.y0 ||
        left.x1 !== right.x1 ||
        left.y1 !== right.y1
      ) {
        return false;
      }
    } else if (left.t === "h" && right.t === "h") {
      if (left.x !== right.x || left.y !== right.y || left.len !== right.len) return false;
    } else if (left.t === "v" && right.t === "v") {
      if (left.x !== right.x || left.ys.length !== right.ys.length) return false;
      for (let j = 0; j < left.ys.length; j += 1) {
        if (left.ys[j] !== right.ys[j]) return false;
      }
    }
  }
  return true;
}
