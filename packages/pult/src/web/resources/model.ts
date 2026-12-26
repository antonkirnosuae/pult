// TAS-1357: чистая модель вида «Ресурсы». Список по видам, поиск по имени,
// хостеру и проекту, суммы по валютам из контрактного totals.
import {
  dateLabel,
  dueLabel,
  monthlyTotals,
  resourceDueDate,
  toDayNumber,
  type Currency,
  type Resource,
  type ResourceKind,
  type Totals,
} from "../../contract/index";
import { displayLabel } from "../dates/format";
import type { PultStateResponse } from "../state";

export const RESOURCE_GROUPS: ReadonlyArray<{ kind: ResourceKind; title: string }> = [
  { kind: "server", title: "Серверы" },
  { kind: "domain", title: "Домены" },
  { kind: "subscription", title: "Подписки" },
  { kind: "balance", title: "Балансы" },
  { kind: "other", title: "Другое" },
];

const CURRENCY_ORDER: readonly Currency[] = ["RUB", "USD", "EUR"];

export type ResourceListItem = {
  resource: Resource;
  due: string | null;
  dueText: string | null;
  dateText: string | null;
  caption: string;
};

export type ResourceGroup = {
  kind: ResourceKind;
  title: string;
  items: ResourceListItem[];
};

export type ResourcesModel = {
  visible: Resource[];
  groups: ResourceGroup[];
  totals: Totals;
  amounts: Array<{ currency: Currency; value: number }>;
};

export function visibleResources(state: PultStateResponse): Resource[] {
  const resources = state.resources ?? [];
  return state.settings.showForeign
    ? resources
    : resources.filter((resource) => resource.ownership !== "other");
}

function dayNumberOrInfinity(value: string | null): number {
  if (!value) return Number.POSITIVE_INFINITY;
  try {
    return toDayNumber(value);
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

function matchesQuery(
  resource: Resource,
  query: string,
  projectNames: ReadonlyMap<string, string>,
): boolean {
  if (!query) return true;
  const values: string[] = [resource.name, resource.hoster ?? ""];
  for (const projectId of resource.projectIds ?? []) {
    values.push(projectNames.get(projectId) ?? projectId);
  }
  return values.some((value) => value.toLowerCase().includes(query));
}

function itemFor(resource: Resource, now: Date): ResourceListItem {
  let due: string | null = null;
  try {
    due = resourceDueDate(resource, now);
  } catch {
    due = null;
  }
  let dueText: string | null = null;
  let dateText: string | null = null;
  if (due) {
    try {
      dueText = displayLabel(dueLabel(due, now));
      dateText = displayLabel(dateLabel(due, now));
    } catch {
      dueText = null;
      dateText = null;
    }
  }
  if (due && dueText) {
    return { resource, due, dueText, dateText, caption: dueText };
  }
  if (resource.ownership === "other") {
    return { resource, due: null, dueText: null, dateText: null, caption: "чужой" };
  }
  if (resource.period === "none") {
    return { resource, due: null, dueText: null, dateText: null, caption: "без оплаты" };
  }
  return { resource, due: null, dueText: null, dateText: null, caption: "без срока" };
}

export function buildResourcesModel(
  state: PultStateResponse,
  query: string,
  now: Date = new Date(state.now),
): ResourcesModel {
  const visible = visibleResources(state);
  const projectNames = new Map((state.projects ?? []).map((project) => [project.id, project.name]));
  const normalized = query.trim().toLowerCase();
  const order = new Map(visible.map((resource, index) => [resource.id, index]));
  const sum = monthlyTotals(visible);
  const amounts = CURRENCY_ORDER.filter((currency) => sum.byCurrency[currency] > 0).map(
    (currency) => ({ currency, value: sum.byCurrency[currency] }),
  );

  const groups: ResourceGroup[] = [];
  for (const { kind, title } of RESOURCE_GROUPS) {
    const items = visible
      .filter(
        (resource) =>
          resource.kind === kind &&
          matchesQuery(resource, normalized, projectNames),
      )
      .map((resource) => itemFor(resource, now))
      .sort((a, b) => {
        const da = dayNumberOrInfinity(a.due);
        const db = dayNumberOrInfinity(b.due);
        if (da !== db) return da - db;
        return (order.get(a.resource.id) ?? 0) - (order.get(b.resource.id) ?? 0);
      });
    if (items.length > 0) groups.push({ kind, title, items });
  }

  return { visible, groups, totals: sum, amounts };
}


