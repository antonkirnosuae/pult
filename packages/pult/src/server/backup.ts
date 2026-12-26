import { existsSync } from "node:fs";
import { copyFile, readdir, rename, rm, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

/** Сколько последних копий хранится на диске (TAS-1360). */
export const BACKUP_KEEP = 14;
export const BACKUP_PREFIX = "pult-";
export const BACKUP_SUFFIX = ".sqlite";
const STALE_TEMP_MS = 24 * 60 * 60 * 1000;

export type BackupOptions = {
  /** Путь к живой базе Пульта (обычно `/data/pult.sqlite`). */
  dbPath: string;
  /** Каталог назначения вне сервера: смонтированное хранилище, задаётся переменной. */
  backupDir: string;
  /** Для тестов/воспроизведения; по умолчанию — текущее время. */
  now?: Date;
  /** Сколько копий хранить; по умолчанию 14. */
  keep?: number;
};

export type BackupResult = {
  file: string;
  removed: string[];
  count: number;
};

function timestampName(date: Date): string {
  return `${BACKUP_PREFIX}${date.toISOString().replace(/[:.]/g, "-")}${BACKUP_SUFFIX}`;
}

function isOwnTemp(name: string): boolean {
  return name.startsWith(".pult-backup-") && name.includes(".tmp");
}

/** Убирает брошенные временные файлы наших прошлых запусков старше суток. */
async function cleanStaleTemps(dir: string, nowMs: number): Promise<void> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return;
  }
  for (const name of names) {
    if (!isOwnTemp(name)) continue;
    const path = join(dir, name);
    try {
      const info = await stat(path);
      if (!info.isFile()) continue;
      if (nowMs - info.mtimeMs > STALE_TEMP_MS) await rm(path, { force: true });
    } catch {
      // чужой/исчезнувший файл не должен ломать копию
    }
  }
}

async function nextFreeName(dir: string, date: Date): Promise<string> {
  const base = timestampName(date);
  if (!existsSync(join(dir, base))) return base;
  const stem = base.slice(0, -BACKUP_SUFFIX.length);
  for (let n = 2; ; n += 1) {
    const candidate = `${stem}-${n}${BACKUP_SUFFIX}`;
    if (!existsSync(join(dir, candidate))) return candidate;
  }
}

/** `PRAGMA integrity_check` должен вернуть ровно `ok` (одну строку). */
export function checkIntegrity(file: string): void {
  const db = new DatabaseSync(file);
  try {
    const rows = db.prepare("PRAGMA integrity_check").all() as Array<{ integrity_check?: string }>;
    const values = rows.map((row) => row.integrity_check);
    if (values.length !== 1 || values[0] !== "ok") {
      throw new Error(`integrity_check не прошёл: ${values.join("; ") || "пусто"}`);
    }
  } finally {
    try {
      db.close();
    } catch {
      // закрытие после ошибки проверки не должно прятать причину
    }
  }
}

async function prune(dir: string, keep: number, current: string): Promise<string[]> {
  const names = (await readdir(dir))
    .filter((name) => name.startsWith(BACKUP_PREFIX) && name.endsWith(BACKUP_SUFFIX))
    .sort();
  const removed: string[] = [];
  let remaining = names.length;
  for (const name of names) {
    if (remaining <= keep) break;
    if (name === current) continue;
    const path = join(dir, name);
    const info = await stat(path);
    if (!info.isFile()) continue;
    await rm(path);
    removed.push(name);
    remaining -= 1;
  }
  return removed;
}

/**
 * Снимает копию живой базы через `VACUUM INTO` во временный файл рядом с
 * базой (локальный диск): это согласованный снимок даже при параллельной
 * записи в WAL, и он не открывает сетевой каталог в режиме WAL. Проверяем
 * `integrity_check` тоже локально, затем копируем одним файлом во временное
 * имя на хранилище, сверяем размер и переименовываем в финальное имя.
 * Временные файлы убираются и после ошибки; старые копии удаляются только
 * после успешного сохранения новой; хранится `keep`.
 */
export async function runBackup(options: BackupOptions): Promise<BackupResult> {
  const dbPath = resolve(options.dbPath);
  const backupDir = resolve(options.backupDir);
  const keep = options.keep ?? BACKUP_KEEP;
  if (!Number.isInteger(keep) || keep < 1) {
    throw new Error(`Неверное число хранимых копий: ${String(keep)}`);
  }
  await cleanStaleTemps(dirname(dbPath), Date.now());
  await cleanStaleTemps(backupDir, Date.now());
  if (!existsSync(dbPath)) {
    throw new Error(`База не найдена: ${dbPath}`);
  }
  // Каталог назначения не создаём: если внешний диск не смонтирован, молча
  // положить копии на локальный диск сервера — худший исход, чем честная ошибка.
  if (!existsSync(backupDir)) {
    throw new Error(`Каталог копий не найден (внешнее хранилище не смонтировано?): ${backupDir}`);
  }
  const dirInfo = await stat(backupDir);
  if (!dirInfo.isDirectory()) {
    throw new Error(`PULT_BACKUP_DIR не каталог: ${backupDir}`);
  }

  const now = options.now ?? new Date();
  const finalName = await nextFreeName(backupDir, now);
  const finalPath = join(backupDir, finalName);
  const stamp = `${process.pid}-${Date.now()}`;
  const localTmp = join(dirname(dbPath), `.pult-backup-${stamp}.local.tmp`);
  const remoteTmp = join(backupDir, `.pult-backup-${stamp}.remote.tmp`);
  const cleanup = async (): Promise<void> => {
    for (const path of [
      localTmp,
      `${localTmp}-wal`,
      `${localTmp}-shm`,
      remoteTmp,
      `${remoteTmp}-wal`,
      `${remoteTmp}-shm`,
    ]) {
      await rm(path, { force: true }).catch(() => {});
    }
  };

  try {
    const source = new DatabaseSync(dbPath);
    try {
      source.exec("PRAGMA busy_timeout = 5000");
      const escaped = localTmp.replace(/'/g, "''");
      source.exec(`VACUUM INTO '${escaped}'`);
    } finally {
      try {
        source.close();
      } catch {
        // база могла быть уже закрыта — исходную ошибку не прячем
      }
    }
    checkIntegrity(localTmp);
    const localInfo = await stat(localTmp);
    await copyFile(localTmp, remoteTmp);
    const remoteInfo = await stat(remoteTmp);
    if (localInfo.size !== remoteInfo.size) {
      throw new Error(
        `Размер копии не совпал: локально ${localInfo.size}, на хранилище ${remoteInfo.size}`,
      );
    }
    await rename(remoteTmp, finalPath);
  } finally {
    await cleanup();
  }

  const removed = await prune(backupDir, keep, finalName);
  const count = (await readdir(backupDir)).filter(
    (name) => name.startsWith(BACKUP_PREFIX) && name.endsWith(BACKUP_SUFFIX),
  ).length;
  return { file: finalPath, removed, count };
}
