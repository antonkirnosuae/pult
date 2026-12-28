import { resourceSchema, withBalanceDue, type Resource, type ResourceKind } from "../contract/index.js";
import type { PultDb } from "./db.js";

type ResourceRow = {
  id: string;
  kind: string;
  name: string;
  hoster: string | null;
  location: string | null;
  console_url: string | null;
  site_url: string | null;
  required: number;
  price: number | null;
  currency: string | null;
  period: string | null;
  paid_until: string | null;
  payment_day: number | null;
  payment: string;
  ownership: string;
  project_ids: string;
  breaks_without: string | null;
  note: string | null;
  balance: string | null;
  quota_account: string | null;
  is_ai: number | null;
};

const COLUMNS = [
  "id",
  "kind",
  "name",
  "hoster",
  "location",
  "console_url",
  "site_url",
  "required",
  "price",
  "currency",
  "period",
  "paid_until",
  "payment_day",
  "payment",
  "ownership",
  "project_ids",
  "breaks_without",
  "note",
  "balance",
  "quota_account",
  "is_ai",
] as const;

const PLACEHOLDERS = COLUMNS.map(() => "?").join(", ");
const UPDATE_SET = COLUMNS.filter((column) => column !== "id")
  .map((column) => `${column} = excluded.${column}`)
  .join(", ");

function rowToResource(row: ResourceRow): Resource {
  const resource: Record<string, unknown> = {
    id: row.id,
    kind: row.kind,
    name: row.name,
    required: row.required !== 0,
    price: row.price,
    currency: row.currency,
    period: row.period,
    paidUntil: row.paid_until,
    payment: row.payment,
    ownership: row.ownership,
    projectIds: JSON.parse(row.project_ids) as unknown,
  };
  if (row.hoster !== null) resource.hoster = row.hoster;
  if (row.location !== null) resource.location = row.location;
  if (row.console_url !== null) resource.consoleUrl = row.console_url;
  if (row.site_url !== null) resource.siteUrl = row.site_url;
  if (row.payment_day !== null) resource.paymentDay = row.payment_day;
  if (row.breaks_without !== null) resource.breaksWithout = row.breaks_without;
  if (row.note !== null) resource.note = row.note;
  if (row.balance !== null) resource.balance = JSON.parse(row.balance) as unknown;
  if (row.quota_account !== null) resource.quotaAccount = row.quota_account;
  // Старые записи без поля (и до миграции v11) — null, «не выбирали».
  if (row.is_ai !== null && row.is_ai !== undefined) resource.isAi = row.is_ai !== 0;
  return resourceSchema.parse(resource);
}

function resourceParams(resource: Resource): Array<string | number | null> {
  return [
    resource.id,
    resource.kind,
    resource.name,
    resource.hoster ?? null,
    resource.location ?? null,
    resource.consoleUrl ?? null,
    resource.siteUrl ?? null,
    resource.required ? 1 : 0,
    resource.price ?? null,
    resource.currency ?? null,
    resource.period ?? null,
    resource.paidUntil ?? null,
    resource.paymentDay ?? null,
    resource.payment,
    resource.ownership,
    JSON.stringify(resource.projectIds ?? []),
    resource.breaksWithout ?? null,
    resource.note ?? null,
    resource.balance === null || resource.balance === undefined
      ? null
      : JSON.stringify(resource.balance),
    resource.quotaAccount ?? null,
    resource.isAi === null || resource.isAi === undefined
      ? null
      : resource.isAi
        ? 1
        : 0,
  ];
}

export function listResources(db: PultDb): Resource[] {
  const rows = db.raw.prepare("SELECT * FROM resources ORDER BY id").all() as ResourceRow[];
  return rows.map(rowToResource);
}

export function getResource(db: PultDb, id: string): Resource | null {
  const row = db.raw.prepare("SELECT * FROM resources WHERE id = ?").get(id) as
    | ResourceRow
    | undefined;
  return row ? rowToResource(row) : null;
}

export function findResourceByKindAndName(
  db: PultDb,
  kind: ResourceKind,
  name: string,
): Resource | null {
  const row = db.raw
    .prepare("SELECT * FROM resources WHERE kind = ? AND name = ? ORDER BY id LIMIT 1")
    .get(kind, name) as ResourceRow | undefined;
  return row ? rowToResource(row) : null;
}

export function upsertResource(db: PultDb, resource: Resource, now?: Date): void {
  // Срок баланса всегда считается от остатка, расхода в день и даты записи:
  // нулевой/неизвестный расход срока не даёт, устаревший Timeweb — тоже.
  const parsed = withBalanceDue(resourceSchema.parse(resource), now);
  db.raw
    .prepare(
      `INSERT INTO resources (${COLUMNS.join(", ")}) VALUES (${PLACEHOLDERS}) ON CONFLICT(id) DO UPDATE SET ${UPDATE_SET}`,
    )
    .run(...resourceParams(parsed));
}

export function deleteResource(db: PultDb, id: string): boolean {
  const result = db.raw.prepare("DELETE FROM resources WHERE id = ?").run(id);
  return Number(result.changes) > 0;
}

export function uniqueResourceId(db: PultDb, base: string): string {
  let candidate = base;
  for (let suffix = 2; getResource(db, candidate) !== null; suffix += 1) {
    candidate = `${base}-${suffix}`;
  }
  return candidate;
}

/** Убрать удалённый проект из списков `projectIds` у всех ресурсов. */
export function removeProjectFromResources(
  db: PultDb,
  projectId: string,
  now?: Date,
): number {
  let changed = 0;
  for (const resource of listResources(db)) {
    if (!resource.projectIds.includes(projectId)) continue;
    upsertResource(
      db,
      {
        ...resource,
        projectIds: resource.projectIds.filter((id) => id !== projectId),
      },
      now,
    );
    changed += 1;
  }
  return changed;
}
