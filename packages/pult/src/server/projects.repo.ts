import { projectSchema, type Project } from "../contract/index.js";
import type { PultDb } from "./db.js";

type ProjectRow = {
  id: string;
  name: string;
  sort_order: number;
};

function rowToProject(row: ProjectRow): Project {
  return projectSchema.parse({ id: row.id, name: row.name, order: row.sort_order });
}

export function listProjects(db: PultDb): Project[] {
  const rows = db.raw
    .prepare("SELECT * FROM projects ORDER BY sort_order, name, id")
    .all() as ProjectRow[];
  return rows.map(rowToProject);
}

export function getProject(db: PultDb, id: string): Project | null {
  const row = db.raw.prepare("SELECT * FROM projects WHERE id = ?").get(id) as
    | ProjectRow
    | undefined;
  return row ? rowToProject(row) : null;
}

export function findProjectByName(db: PultDb, name: string): Project | null {
  const row = db.raw
    .prepare("SELECT * FROM projects WHERE name = ? ORDER BY id LIMIT 1")
    .get(name) as ProjectRow | undefined;
  return row ? rowToProject(row) : null;
}

export function upsertProject(db: PultDb, project: Project): void {
  const parsed = projectSchema.parse(project);
  db.raw
    .prepare(
      `INSERT INTO projects (id, name, sort_order) VALUES (?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET name = excluded.name, sort_order = excluded.sort_order`,
    )
    .run(parsed.id, parsed.name, parsed.order);
}

export function deleteProject(db: PultDb, id: string): boolean {
  const result = db.raw.prepare("DELETE FROM projects WHERE id = ?").run(id);
  return Number(result.changes) > 0;
}

export function uniqueProjectId(db: PultDb, base: string): string {
  let candidate = base;
  for (let suffix = 2; getProject(db, candidate) !== null; suffix += 1) {
    candidate = `${base}-${suffix}`;
  }
  return candidate;
}

export function nextProjectOrder(db: PultDb): number {
  const projects = listProjects(db);
  if (projects.length === 0) return 0;
  return Math.max(...projects.map((project) => project.order)) + 1;
}
