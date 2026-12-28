// TAS-1362: модель вида «Связи». Чистые функции без DOM: строки слева —
// видимые ресурсы со статусом из contract.resourceStatus, проекты справа —
// все проекты со статусом из contract.projectStatus; ресурсы без проектов
// остаются в «Без проекта», проекты без ресурсов — в правой колонке.
import {
  dateLabel,
  daysLabel,
  dueLabel,
  projectStatus,
  resourceDown,
  resourceDueDate,
  resourceStatus,
  rows,
  toDayNumber,
  type Locale,
  type Project,
  type Resource,
  type ResourceKind,
  type Row,
  type Settings,
  type Status,
} from "../../contract/index";
import { dictionaries } from "../../i18n";
import type { PultStateResponse } from "../state";
import {
  activeIncidentFor,
  resourceIconName,
  thresholdDays,
  type KindIconName,
} from "../resource";
import { formatShortDuration } from "../dates/format";

export type LinkSize = "big" | "mid" | "low";
export type LinkTone = "red" | "yellow";

export type LinkResourceRow = {
  id: string;
  name: string;
  resource: Resource;
  status: Status;
  /** Цвет подписи строки: красный/жёлтый, у зелёных и серых — обычный. */
  tone: LinkTone | null;
  say: string;
  due: string | null;
  dueText: string | null;
  dateText: string | null;
  /** Показывать дату вместо срока при наведении/фокусе (`.wh`). */
  hoverDate: boolean;
  projectIds: string[];
  dueSort: number;
  size: LinkSize;
  down: boolean;
  foreign: boolean;
  kind: ResourceKind;
  /** Значок вида слева от имени; резервная копия (other с проверкой backup) — db-restore. */
  icon: KindIconName;
};

export type LinkProject = {
  id: string;
  name: string;
  order: number;
  status: Status;
  rows: LinkResourceRow[];
  /** Красная пометка на десктопе, когда проект встал вместе с ресурсом. */
  fell: string | null;
  /** Подпись проекта на телефоне. */
  phoneNote: string | null;
  phoneNoteTone: LinkTone | null;
};

export type LinksModel = {
  projects: LinkProject[];
  /** Строки с хотя бы одним существующим проектом, в порядке макета. */
  rows: LinkResourceRow[];
  /** Ресурсы без проектов (включая ссылки на удалённые проекты). */
  free: LinkResourceRow[];
  /** Общие ресурсы (>1 проект) для телефонных колонок. */
  shared: LinkResourceRow[];
  /** Все упавшие ресурсы — для пометок «лежит» в плохой день. */
  down: LinkResourceRow[];
  totalHeight: number;
};

export const LINK_HEIGHTS: Record<LinkSize, number> = {
  big: 56,
  mid: 36,
  low: 27,
};

export function rowHeight(size: LinkSize): number {
  return LINK_HEIGHTS[size];
}

export function parseStateNow(value: string | null | undefined): Date {
  if (!value) return new Date();
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? new Date() : parsed;
}

function daysBetween(now: Date, iso: string | null | undefined): number | null {
  if (!iso) return null;
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return null;
  const diff = toDayNumber(now) - toDayNumber(new Date(parsed));
  return Math.max(0, diff);
}

function backupSay(
  row: Row,
  state: PultStateResponse,
  now: Date,
  locale: Locale,
): string | null {
  if (!row.id.startsWith("backup:")) return null;
  const m = dictionaries[locale].links;
  const checkId = row.id.slice("backup:".length);
  const check = (state.checks ?? []).find((item) => item.id === checkId);
  if (!check) return null;
  const days = daysBetween(now, check.lastSuccessAt ?? check.lastErrorAt ?? check.checkedAt);
  if (row.status === "red") {
    if (days !== null) {
      return days >= 1
        ? m.backupFailingDays(daysLabel(days, locale))
        : m.failingPrefix;
    }
    return m.backupFailing;
  }
  if (row.status === "yellow") {
    if (check.manual) {
      if (days !== null) {
        return days >= 1 ? m.manualAgo(daysLabel(days, locale)) : m.manualToday;
      }
      return m.backupNotScheduled;
    }
    return m.backupNotScheduled;
  }
  return null;
}

function specialSay(row: Row, state: PultStateResponse, now: Date, locale: Locale): string {
  if (row.kind === "backup") {
    const say = backupSay(row, state, now, locale);
    if (say) return say;
  }
  return row.label;
}

function rankTone(tone: LinkTone | null): number {
  if (tone === "red") return 0;
  if (tone === "yellow") return 1;
  return 3;
}

function compareDue(a: LinkResourceRow, b: LinkResourceRow): number {
  if (a.dueSort !== b.dueSort) return a.dueSort - b.dueSort;
  return 0;
}

function describeResource(
  resource: Resource,
  state: PultStateResponse,
  settings: Settings,
  now: Date,
  rowList: readonly Row[],
  projectIds: string[],
  status: Status,
  down: boolean,
  locale: Locale,
): LinkResourceRow {
  const m = dictionaries[locale].links;
  const due = resourceDueDate(resource, now);
  const dueDay = due === null ? null : toDayNumber(due);
  const today = toDayNumber(now);
  const dueText = due === null ? null : dueLabel(due, now, locale);
  const dateText = due === null ? null : dateLabel(due, now, locale);
  const foreign = resource.ownership === "other";
  const resourceRow = rowList.find(
    (row) => row.kind === "resource" && row.resourceId === resource.id,
  );
  const specialRows = rowList.filter(
    (row) =>
      row.resourceId === resource.id &&
      row.kind !== "resource" &&
      (row.status === "red" || row.status === "yellow"),
  );
  const special =
    specialRows.find((row) => row.status === status) ??
    specialRows.find((row) => row.status === "red") ??
    specialRows[0];

  let say: string;
  let hoverDate = false;

  if (status === "red" || status === "yellow") {
    if (resourceRow && resourceRow.status === status) {
      if (resourceRow.section === "bad") {
        say = resourceRow.label;
      } else if (due !== null && dueText !== null) {
        say = dueText;
        hoverDate = true;
      } else {
        say = resourceRow.label;
      }
    } else if (
      special &&
      (special.kind === "backup" || special.status === "red" || due === null)
    ) {
      say = specialSay(special, state, now, locale);
    } else if (due !== null && dueText !== null) {
      say = dueText;
      hoverDate = true;
    } else if (special) {
      say = specialSay(special, state, now, locale);
    } else if (resourceRow) {
      say = resourceRow.label;
    } else {
      say = foreign ? m.foreign : m.noDate;
    }
  } else if (due !== null && dueText !== null) {
    say = dueText;
    hoverDate = true;
  } else {
    say = foreign ? m.foreign : m.noDate;
  }

  if (down) {
    const incident = activeIncidentFor(state, resource.id, ["server", "site"], now);
    if (incident) {
      const started = Date.parse(incident.startedAt);
      const elapsed = Number.isFinite(started) ? now.getTime() - started : 0;
      const duration = formatShortDuration(elapsed, locale);
      const base = incident.kind === "site" ? m.siteDown : m.notResponding;
      say = duration ? `${base}${locale === "en" ? " for" : ""} ${duration}` : base;
    }
    hoverDate = false;
  }

  const tone: LinkTone | null = status === "red" || status === "yellow" ? status : null;
  const icon: KindIconName = resourceIconName(resource, state.checks);
  // Копия без срока в макете стоит первой среди ресурсов своего проекта
  // (due: 0), поэтому при равном среднем проекте она раньше оплат.
  const isCopy = special?.kind === "backup" || resourceRow?.kind === "backup";
  const dueSort = isCopy ? 0 : dueDay !== null ? dueDay : 1e9;

  const paymentWarn =
    dueDay !== null && dueDay >= today && dueDay - today <= thresholdDays(resource.kind, settings);

  const size: LinkSize = down
    ? "big"
    : status === "red" ||
        status === "yellow" ||
        paymentWarn ||
        (dueDay !== null && dueDay - today <= 7)
      ? "mid"
      : "low";

  return {
    id: resource.id,
    name: resource.name,
    resource,
    status,
    tone,
    say,
    due,
    dueText,
    dateText,
    hoverDate,
    projectIds,
    dueSort,
    size,
    down,
    foreign,
    kind: resource.kind,
    icon,
  };
}

export function buildLinksModel(
  state: PultStateResponse,
  now: Date,
  locale: Locale = "ru",
): LinksModel {
  const settings = state.settings;
  const projectsRaw = [...(state.projects ?? [])].sort(
    (a, b) =>
      a.order - b.order ||
      (a.name < b.name ? -1 : a.name > b.name ? 1 : 0) ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
  const projectOrder = new Map(projectsRaw.map((project, index) => [project.id, index]));
  const allResources = state.resources ?? [];
  const visible = settings.showForeign
    ? allResources
    : allResources.filter((resource) => resource.ownership !== "other");
  const rowList = rows(state, settings, now, locale);

  const described: Array<LinkResourceRow & { sourceIndex: number }> = visible.map(
    (raw, sourceIndex) => {
      const resource = raw;
      const projectIds: string[] = [];
      const seen = new Set<string>();
      for (const projectId of resource.projectIds ?? []) {
        if (!projectOrder.has(projectId) || seen.has(projectId)) continue;
        seen.add(projectId);
        projectIds.push(projectId);
      }
      projectIds.sort(
        (a, b) => (projectOrder.get(a) ?? 0) - (projectOrder.get(b) ?? 0),
      );
      const status = resourceStatus(resource, state, settings, now);
      const down = resourceDown(resource, state, now);
      const row = describeResource(
        resource,
        state,
        settings,
        now,
        rowList,
        projectIds,
        status,
        down,
        locale,
      );
      return { ...row, sourceIndex };
    },
  );

  const withProjects = described.filter((row) => row.projectIds.length > 0);
  const free = described
    .filter((row) => row.projectIds.length === 0)
    .map(({ sourceIndex: _sourceIndex, ...row }) => row);

  // Сортировка макета: по среднему проекту, затем по сроку; равные — в
  // порядке исходных данных (стабильность для «без срока»).
  const averageProject = (row: LinkResourceRow): number => {
    if (row.projectIds.length === 0) return 0;
    const sum = row.projectIds.reduce((acc, id) => acc + (projectOrder.get(id) ?? 0), 0);
    return sum / row.projectIds.length;
  };
  withProjects.sort(
    (a, b) =>
      averageProject(a) - averageProject(b) ||
      compareDue(a, b) ||
      a.sourceIndex - b.sourceIndex,
  );

  // Первый предупреждающий по оплате ресурс (не упавший) получает крупную
  // строку, как в макете.
  const today = toDayNumber(now);
  const firstWarned = [...withProjects]
    .filter((row) => {
      if (row.down || row.due === null) return false;
      const dueDay = toDayNumber(row.due);
      return (
        dueDay >= today &&
        dueDay - today <= thresholdDays(row.kind, settings) &&
        row.status !== "red"
      );
    })
    .sort((a, b) => compareDue(a, b) || a.sourceIndex - b.sourceIndex)[0];
  for (const row of withProjects) {
    if (!row.down && firstWarned && row.id === firstWarned.id) {
      row.size = "big";
    }
  }

  const rowsOut = withProjects.map(({ sourceIndex: _sourceIndex, ...row }) => row);
  const down = rowsOut.filter((row) => row.down);

  const fellFor = (project: Project): string | null => {
    const m = dictionaries[locale].links;
    const name = project.name.toLowerCase().trim();
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const phrase = new RegExp(`(^|[^\\p{L}\\p{N}_])${escaped}($|[^\\p{L}\\p{N}_])`, "u");
    let fallback: string | null = null;
    let exact = false;
    let management = false;
    let copy = false;
    for (const row of down) {
      if (!row.projectIds.includes(project.id)) continue;
      if (fallback === null) fallback = m.fellDown;
      const text = `${row.resource.breaksWithout ?? ""}\n${row.resource.note ?? ""}`;
      for (const part of text.split(/[\n,;]+/)) {
        const segment = part.trim().toLowerCase();
        if (!segment) continue;
        if (segment === name) {
          exact = true;
          continue;
        }
        if (!name || !phrase.test(segment)) continue;
        if (segment.includes("управлен") || segment.includes("manag")) management = true;
        if (segment.includes("копи") || segment.includes("backup") || segment.includes("copy")) copy = true;
      }
    }
    if (exact) return m.fellDown;
    if (management) return m.fellNoManagement;
    if (copy) return m.fellNoCopy;
    return fallback;
  };

  const projects: LinkProject[] = projectsRaw.map((project: Project) => {
    const m = dictionaries[locale].links;
    const projectRows = rowsOut.filter((row) => row.projectIds.includes(project.id));
    const status = projectStatus(project.id, state, settings, now);
    const fell = fellFor(project);

    let phoneNote: string | null = null;
    let phoneNoteTone: LinkTone | null = null;

    if (fell) {
      phoneNote = fell;
      phoneNoteTone = "red";
    } else {
      const own = projectRows
        .filter((row) => row.projectIds.length === 1 && row.projectIds[0] === project.id)
        .sort(
          (a, b) =>
            rankTone(a.tone) - rankTone(b.tone) ||
            compareDue(a, b) ||
            a.id.localeCompare(b.id),
        )[0];
      if (own) {
        if (own.say.startsWith(m.failingPrefix)) {
          phoneNote = m.copyFailing;
        } else if (own.say.startsWith(m.manualPrefix)) {
          phoneNote = m.copyManual;
        } else {
          phoneNote = own.say;
        }
        phoneNoteTone = own.tone;
      } else if (status === "red" || status === "yellow") {
        const worst = [...projectRows]
          .filter((row) => row.status === "red" || row.status === "yellow")
          .sort(
            (a, b) =>
              rankTone(a.tone) - rankTone(b.tone) ||
              compareDue(a, b) ||
              a.id.localeCompare(b.id),
          )[0];
        if (worst) {
          phoneNote = worst.say;
          phoneNoteTone = worst.tone;
        }
      }
    }

    return {
      id: project.id,
      name: project.name,
      order: project.order,
      status,
      rows: projectRows,
      fell,
      phoneNote,
      phoneNoteTone,
    };
  });

  const shared = rowsOut
    .filter((row) => row.projectIds.length > 1)
    .sort((a, b) => compareDue(a, b) || a.id.localeCompare(b.id));

  const totalHeight = rowsOut.reduce((sum, row) => sum + rowHeight(row.size), 0);

  return { projects, rows: rowsOut, free, shared, down, totalHeight };
}
