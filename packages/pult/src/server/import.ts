import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { withBalanceDue, type Resource } from "../contract/index.js";
import {
  connectionServiceSupportsKind,
  projectSchema,
  resourceSchema,
} from "../contract/schema.js";
import { defaultConfig } from "./config.js";
import { openDb, withTransaction, type PultDb } from "./db.js";
import { slugify } from "./ids.js";
import { connectionServiceForResource } from "./connections.repo.js";
import { inheritBalanceUnit } from "./writes.js";
import {
  parseResourceInput,
  projectInputSchema,
  resourceInputSchema,
} from "./inputs.js";
import {
  findProjectByName,
  getProject,
  nextProjectOrder,
  uniqueProjectId,
  upsertProject,
} from "./projects.repo.js";
import {
  findResourceByKindAndName,
  getResource,
  uniqueResourceId,
  upsertResource,
} from "./resources.repo.js";

const importFileSchema = z.union([
  z.object({
    resources: z.array(resourceInputSchema).default([]),
    projects: z.array(projectInputSchema).default([]),
  }),
  z.array(resourceInputSchema).transform((resources) => ({
    resources,
    projects: [] as Array<z.infer<typeof projectInputSchema>>,
  })),
]);

export type ImportSummary = {
  resourcesInserted: number;
  resourcesUpdated: number;
  projectsInserted: number;
  projectsUpdated: number;
  /** Строки для вывода: что импорт сознательно не применил. */
  warnings: string[];
};

/**
 * Повторная загрузка обновляет ресурсы по паре «вид + имя» (id существующей
 * записи сохраняется), проекты — по имени. Вся загрузка в одной транзакции.
 */
export function runImport(db: PultDb, rawData: unknown, now: Date = new Date()): ImportSummary {
  const data = importFileSchema.parse(rawData);
  return withTransaction(db.raw, () => {
    const summary: ImportSummary = {
      resourcesInserted: 0,
      resourcesUpdated: 0,
      projectsInserted: 0,
      projectsUpdated: 0,
      warnings: [],
    };

    for (const input of data.projects) {
      const existing = findProjectByName(db, input.name);
      if (existing) {
        const project = projectSchema.parse({
          id: existing.id,
          name: input.name,
          order: input.order ?? existing.order,
        });
        upsertProject(db, project);
        summary.projectsUpdated += 1;
        continue;
      }
      let id = input.id;
      if (id !== undefined && getProject(db, id)) id = undefined;
      const chosenId = id ?? uniqueProjectId(db, slugify(input.name, "project"));
      const project = projectSchema.parse({
        id: chosenId,
        name: input.name,
        order: input.order ?? nextProjectOrder(db),
      });
      upsertProject(db, project);
      summary.projectsInserted += 1;
    }

    for (const input of data.resources) {
      const existingByKey = findResourceByKindAndName(db, input.kind, input.name);
      if (existingByKey) {
        // Для существующего ресурса применяем только поля, которые есть в
        // файле: отсутствующее поле не трогаем, явный null очищает. Иначе
        // повторный импорт старого файла сбрасывал бы свежие данные.
        const { id: _ignored, ...fields } = input;
        const changes: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(fields)) {
          if (value !== undefined) changes[key] = value;
        }
        if (changes.balance !== undefined && changes.balance !== null) {
          changes.balance = inheritBalanceUnit(
            changes.balance as Resource["balance"],
            existingByKey.balance,
            changes.currency,
          );
        }
        const connectedService =
          existingByKey.kind === "subscription"
            ? connectionServiceForResource(db, existingByKey.id)
            : null;
        const expiryConnected =
          connectedService !== null &&
          connectionServiceSupportsKind(connectedService, "subscription");
        if (
          expiryConnected &&
          changes.paidUntil !== undefined &&
          changes.paidUntil !== existingByKey.paidUntil
        ) {
          delete changes.paidUntil;
          summary.warnings.push(
            `Ресурс «${existingByKey.name}» (${existingByKey.kind}): дата paidUntil обновляется по API — ручная правка не применена`,
          );
        }
        const nextPaidUntil = changes.paidUntil;
        const nextBalance =
          "balance" in changes ? changes.balance : existingByKey.balance;
        const computedBalance =
          existingByKey.kind === "balance" &&
          nextBalance !== null &&
          nextBalance !== undefined;
        if (
          typeof nextPaidUntil === "string" &&
          existingByKey.paidUntil !== null &&
          existingByKey.paidUntil !== undefined &&
          nextPaidUntil < existingByKey.paidUntil &&
          !computedBalance
        ) {
          delete changes.paidUntil;
          summary.warnings.push(
            `Ресурс «${existingByKey.name}» (${existingByKey.kind}): дата paidUntil ${nextPaidUntil} раньше текущей ${existingByKey.paidUntil} — не применена`,
          );
        }
        const merged = withBalanceDue(
          resourceSchema.parse({
            ...existingByKey,
            ...changes,
            id: existingByKey.id,
          }),
          now,
        );
        upsertResource(db, merged, now);
        summary.resourcesUpdated += 1;
        continue;
      }
      // Ключ сопоставления — kind + name: если указанный id занят другим
      // ресурсом, это новый ресурс, и ему выдаётся уникальный id, а не
      // перезапись чужой записи вместе с её связями.
      let id = input.id;
      if (id !== undefined && getResource(db, id)) id = undefined;
      const chosenId = id ?? uniqueResourceId(db, slugify(input.name, "resource"));
      upsertResource(db, parseResourceInput(input, chosenId, now), now);
      summary.resourcesInserted += 1;
    }

    return summary;
  });
}

export function readImportFile(filePath: string): unknown {
  const raw = readFileSync(filePath, "utf8");
  try {
    return JSON.parse(raw) as unknown;
  } catch (error) {
    throw new Error(
      `Не удалось разобрать JSON ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

export function importFile(db: PultDb, filePath: string): ImportSummary {
  return runImport(db, readImportFile(filePath));
}

const isMain =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  const filePath = process.argv[2];
  if (!filePath) {
    console.error("Использование: pnpm --filter @taskless/pult run import <файл.json>");
    process.exitCode = 1;
  } else {
    let db: PultDb | undefined;
    try {
      const data = readImportFile(filePath);
      const config = defaultConfig(process.env, { requireAuth: false });
      db = openDb(config.dbPath);
      const summary = runImport(db, data);
      console.log(
        `Импорт завершён: ресурсов добавлено ${summary.resourcesInserted}, обновлено ${summary.resourcesUpdated}; проектов добавлено ${summary.projectsInserted}, обновлено ${summary.projectsUpdated}`,
      );
      for (const warning of summary.warnings) console.log(warning);
    } catch (error) {
      console.error("Импорт не выполнен:", error instanceof Error ? error.message : error);
      process.exitCode = 1;
    } finally {
      db?.close();
    }
  }
}
