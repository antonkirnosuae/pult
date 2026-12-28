import { randomBytes } from "node:crypto";
import { dirname, resolve } from "node:path";
import { openDb, type PultDb } from "./db.js";

/** Каталог пространств лежит рядом с `pult.sqlite` и `hub.sqlite`. */
export const SPACES_DIR_NAME = "spaces";

/**
 * id пространства генерирует сервер, а не человек. Допускаем только
 * безопасный алфавит: без `/`, `\`, `.` и разделителей пути, чтобы id
 * никогда не мог выйти из каталога `spaces/`.
 */
const SPACE_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export function createSpaceId(): string {
  return `sp_${randomBytes(16).toString("hex")}`;
}

export function isValidSpaceId(id: unknown): id is string {
  return typeof id === "string" && SPACE_ID_PATTERN.test(id);
}

export function assertValidSpaceId(id: string): string {
  if (!isValidSpaceId(id)) {
    throw new Error(`Некорректный id пространства: ${JSON.stringify(id)}`);
  }
  return id;
}

/** `spaces/<id>.sqlite` рядом с базой Пульта; id проверяется до сборки пути. */
export function spaceDbPath(baseDir: string, spaceId: string): string {
  const id = assertValidSpaceId(spaceId);
  const spacesRoot = resolve(baseDir, SPACES_DIR_NAME);
  const path = resolve(spacesRoot, `${id}.sqlite`);
  if (dirname(path) !== spacesRoot) {
    throw new Error(`Путь пространства вне каталога spaces: ${JSON.stringify(spaceId)}`);
  }
  return path;
}

export type SpacesOptions = {
  /** Каталог, в котором лежат `pult.sqlite`, `hub.sqlite` и `spaces/`. */
  baseDir: string;
  /**
   * Старое пространство владельца остаётся на своём месте (`PULT_DB_PATH`) и
   * открывается по своему id. Путь задаёт сервер из конфигурации, не человек.
   * `db` — уже открытое соединение (для встраивания и тестов), тогда файл не
   * открывается второй раз; владелец соединения закрывает его сам.
   */
  legacy?: { spaceId: string; dbPath?: string; db?: PultDb };
};

/**
 * Открытые базы пространств. Соединение держится открытым до `close(id)` /
 * `closeAll()`, повторный `open(id)` возвращает тот же объект.
 */
export class Spaces {
  private readonly baseDir: string;
  private readonly legacyPaths = new Map<string, string>();
  private readonly legacyDbs = new Map<string, PultDb>();
  private readonly opened = new Map<string, PultDb>();
  private closed = false;

  constructor(options: SpacesOptions) {
    this.baseDir = resolve(options.baseDir);
    if (options.legacy) {
      const id = assertValidSpaceId(options.legacy.spaceId);
      if (options.legacy.db) {
        this.legacyDbs.set(id, options.legacy.db);
        this.legacyPaths.set(id, options.legacy.dbPath ?? ":memory:");
      } else {
        if (!options.legacy.dbPath) {
          throw new Error("Для legacy-пространства нужен dbPath или открытая db");
        }
        this.legacyPaths.set(id, resolve(options.legacy.dbPath));
      }
    }
  }

  /** Путь базы пространства: legacy-файл владельца или `spaces/<id>.sqlite`. */
  dbPath(spaceId: string): string {
    const id = assertValidSpaceId(spaceId);
    const legacy = this.legacyPaths.get(id);
    return legacy ?? spaceDbPath(this.baseDir, id);
  }

  open(spaceId: string): PultDb {
    const id = assertValidSpaceId(spaceId);
    if (this.closed) throw new Error("Хранилище пространств уже закрыто");
    const injected = this.legacyDbs.get(id);
    if (injected) return injected;
    const existing = this.opened.get(id);
    if (existing) return existing;
    const db = openDb(this.dbPath(id));
    this.opened.set(id, db);
    return db;
  }

  close(spaceId: string): boolean {
    const id = assertValidSpaceId(spaceId);
    const db = this.opened.get(id);
    if (!db) return false;
    this.opened.delete(id);
    db.close();
    return true;
  }

  closeAll(): void {
    this.closed = true;
    for (const db of this.opened.values()) db.close();
    this.opened.clear();
  }
}
