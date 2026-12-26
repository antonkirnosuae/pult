// TAS-1353: геометрия живых линий вида «Сроки» — перенос lay()/rowStrings()
// макета на React-разметку. На десктопе линия идёт от черты «сегодня» к краю
// строки, на телефоне — между текстом и ценой/полосой.
import type { StrandSpec, StrandTone } from "../strandEngine";

type Rect = { l: number; r: number; y: number };

export function computeMainLines(root: HTMLElement, phone: boolean): StrandSpec[] {
  const scroll = root.closest(".scroll") as HTMLElement | null;
  if (!scroll) return [];
  const origin = scroll.getBoundingClientRect();
  const oy = scroll.scrollTop;
  const width = scroll.clientWidth || root.offsetWidth;
  const rect = (element: Element): Rect => {
    const box = element.getBoundingClientRect();
    return {
      l: box.left - origin.left,
      r: box.right - origin.left,
      y: box.top + box.height / 2 - origin.top + oy,
    };
  };
  const lines: StrandSpec[] = [];

  if (phone) {
    root.querySelectorAll<HTMLElement>("[data-t]").forEach((row) => {
      const past = row.closest(".past") !== null;
      const name = row.querySelector(".nm");
      if (!name) return;
      const cap = row.querySelector(".cap, .when2");
      const price = row.querySelector(".pr");
      const bar = row.querySelector(".bar");
      const action = row.querySelector(".act");
      const e = Math.max(rect(name).r, cap ? rect(cap).r : 0) + 12;
      const big = row.classList.contains("big") && !past;
      const to = past
        ? action
          ? rect(action).l - 10
          : bar && !row.classList.contains("down")
            ? rect(bar).l
            : width - 10
        : big
          ? width
          : price
            ? rect(price).l - 10
            : width - 10;
      const y = rect(row.querySelector(".hit") ?? row).y + (big ? -11 : 0);
      if (to - e > 8) {
        lines.push({
          k: (past ? "b:" : "") + (row.dataset.k ?? ""),
          tone: (row.dataset.t as StrandTone) || "green",
          t: "h",
          x: e,
          y,
          dir: 1,
          len: to - e,
          both: true,
          ...(row.dataset.dash ? { dash: true } : {}),
        });
      }
    });
    return lines;
  }

  const sections: Array<[Element | null, -1 | 1]> = [
    [root.querySelector(".past"), -1],
    [root.querySelector(".next"), 1],
  ];
  for (const [section, dir] of sections) {
    if (!section) continue;
    section.querySelectorAll<HTMLElement>("[data-t], .alive, .calm h2>span").forEach((element) => {
      const hit = element.querySelector(".hit") ?? element;
      const y = rect(hit).y;
      const key = element.dataset.k ?? (element.classList.contains("alive") ? "alive" : "calm");
      lines.push({
        k: (dir < 0 ? "b:" : "") + key,
        tone: (element.dataset.t as StrandTone) || "green",
        t: "h",
        y,
        x: "line",
        dir,
      });
    });
  }
  return lines;
}

export function emptyDesktopLines(): StrandSpec[] {
  const lines: StrandSpec[] = [];
  for (let v = 36, i = 0; v < 900; v += 48, i += 1) {
    for (const dir of [-1, 1] as const) {
      lines.push({ k: `i${i}${dir}`, tone: "idle", t: "h", y: v, x: "line", dir });
    }
  }
  return lines;
}

export function emptyPhoneLines(width: number): StrandSpec[] {
  const lines: StrandSpec[] = [];
  for (let i = 0; i < 5; i += 1) {
    lines.push({
      k: `band${i}`,
      tone: "idle",
      t: "h",
      y: 12 + i * 8,
      x: 0,
      dir: 1,
      len: width,
      both: true,
    });
  }
  return lines;
}
