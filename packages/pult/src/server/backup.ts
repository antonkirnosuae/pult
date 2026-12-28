import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, mkdir, readdir, rename, rm, stat } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

/** Сколько последних копий хранится на диске (TAS-1360, TAS-1388). */
export const BACKUP_KEEP = 14;
export const BACKUP_PREFIX = "pult-";
export const BACKUP_SUFFIX = ".sqlite";
const STALE_TEMP_MS = 24 * 60 * 60 * 1000;

export type BackupOptions = {
  /** Путь к живой базе владельца (обычно `/data/pult.sqlite`). */
  dbPath: string;
  /** Каталог назначения вне сервера: смонтированное хранилище, задаётся переменной. */
  backupDir: string;
  /** Для тестов/воспроизведения; по умолчанию — текущее время. */
  now?: Date;
  /** Сколько копий хранить; по умолчанию 14. */
  keep?: number;
};

export type BackupResult = {
  /** Финальный архив набора (`pult-<дата>.sqlite`, внутри tar). */
  file: string;
  removed: string[];
  count: number;
  /** Относительные имена баз внутри архива. */
  databases: string[];
};

type BackupSource = {
  relative: string;
  absolute: string;
};

function timestampName(date: Date): string {
  return `${BACKUP_PREFIX}${date.toISOString().replace(/[:.]/g, "-")}${BACKUP_SUFFIX}`;
}

function isOwnTemp(name: string): boolean {
  return name.startsWith(".pult-backup-") && name.includes(".tmp");
}

function isBackupName(name: string): boolean {
  return name.startsWith(BACKUP_PREFIX) && name.endsWith(BACKUP_SUFFIX);
}

/** Убирает брошенные временные файлы/каталоги наших прошлых запусков старше суток. */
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
      if (!info.isFile() && !info.isDirectory()) continue;
      if (nowMs - info.mtimeMs > STALE_TEMP_MS) await rm(path, { recursive: true, force: true });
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

/**
 * Состав ночной копии (TAS-1388): база владельца, общий `hub.sqlite` рядом с
 * ней и все `spaces/*.sqlite`. Id пространств проверять не нужно: имена уже
 * лежат в каталоге `spaces/`, а в архив попадает только basename.
 */
async function collectSources(dbPath: string): Promise<BackupSource[]> {
  const dataDir = dirname(dbPath);
  const sources: BackupSource[] = [];
  if (existsSync(dbPath)) {
    sources.push({ relative: basename(dbPath), absolute: dbPath });
  }
  const hubPath = join(dataDir, "hub.sqlite");
  if (existsSync(hubPath)) {
    sources.push({ relative: "hub.sqlite", absolute: hubPath });
  }
  const spacesDir = join(dataDir, "spaces");
  let spaceNames: string[] = [];
  try {
    spaceNames = (await readdir(spacesDir))
      .filter((name) => name.endsWith(".sqlite") && !name.startsWith("."))
      .sort();
  } catch {
    spaceNames = [];
  }
  for (const name of spaceNames) {
    const absolute = join(spacesDir, name);
    let info;
    try {
      info = await stat(absolute);
    } catch {
      continue;
    }
    if (!info.isFile()) continue;
    sources.push({ relative: join("spaces", name), absolute });
  }
  return sources;
}

async function snapshotInto(source: BackupSource, stagingDir: string): Promise<void> {
  const dest = join(stagingDir, source.relative);
  await mkdir(dirname(dest), { recursive: true });
  const db = new DatabaseSync(source.absolute);
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    const escaped = dest.replace(/'/g, "''");
    db.exec(`VACUUM INTO '${escaped}'`);
  } finally {
    try {
      db.close();
    } catch {
      // база могла быть уже закрыта — исходную ошибку не прячем
    }
  }
  // Каждая база набора обязана пройти integrity_check: одна битая валит
  // всю копию, прошлые копии при этом не трогаются.
  checkIntegrity(dest);
}

function buildArchive(archivePath: string, stagingDir: string, entries: string[]): void {
  const result = spawnSync("tar", ["-cf", archivePath, "-C", stagingDir, ...entries], {
    encoding: "utf8",
  });
  if (result.error) {
    throw new Error(`Не удалось создать архив копии: ${result.error.message}`);
  }
  if (result.status !== 0) {
    const reason = (result.stderr || result.stdout || "").trim();
    throw new Error(`tar не собрал архив копии${reason ? `: ${reason}` : ""}`);
  }
  const listed = spawnSync("tar", ["-tf", archivePath], { encoding: "utf8" });
  if (listed.error || listed.status !== 0) {
    throw new Error("Не удалось проверить собранный архив копии");
  }
  const got = listed.stdout
    .split(/\r?\n/)
    .map((line) => line.replace(/^\.\//, "").replace(/\/$/, ""))
    .filter(Boolean)
    .sort();
  const expected = [...entries].sort();
  if (got.length !== expected.length || got.some((name, i) => name !== expected[i])) {
    throw new Error(`Состав архива копии не совпал: ${got.join(", ") || "пусто"}`);
  }
}

async function prune(dir: string, keep: number, current: string): Promise<string[]> {
  const names = (await readdir(dir)).filter(isBackupName).sort();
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
 * Снимает копию всего набора баз через `VACUUM INTO` во временные файлы рядом
 * с живыми базами (локальный диск): это согласованные снимки даже при
 * параллельной записи в WAL, и они не открывают сетевой каталог в режиме WAL.
 * Каждая база проверяется `integrity_check` локально, затем набор упаковывается
 * в tar-архив `pult-<дата>.sqlite`, копируется во временное имя на хранилище,
 * сверяется размер и архив переименовывается в финальное имя (маска
 * `pult-*.sqlite` остаётся прежней для сборщика). Временные файлы убираются и
 * после ошибки; старые копии удаляются только после успешного сохранения
 * новой; хранится `keep`.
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

  const sources = await collectSources(dbPath);
  if (sources.length === 0) {
    throw new Error(`База не найдена: ${dbPath}`);
  }

  const now = options.now ?? new Date();
  const finalName = await nextFreeName(backupDir, now);
  const finalPath = join(backupDir, finalName);
  const stamp = `${process.pid}-${Date.now()}`;
  const localTmp = join(dirname(dbPath), `.pult-backup-${stamp}.local.tmp`);
  const archiveLocal = join(dirname(dbPath), `.pult-backup-${stamp}.archive.local.tmp`);
  const remoteTmp = join(backupDir, `.pult-backup-${stamp}.remote.tmp`);
  const cleanup = async (): Promise<void> => {
    await rm(localTmp, { recursive: true, force: true }).catch(() => {});
    await rm(archiveLocal, { force: true }).catch(() => {});
    await rm(remoteTmp, { force: true }).catch(() => {});
  };

  const entries = sources.map((source) => source.relative);
  try {
    await mkdir(localTmp, { recursive: true });
    for (const source of sources) {
      await snapshotInto(source, localTmp);
    }
    buildArchive(archiveLocal, localTmp, entries);
    const localInfo = await stat(archiveLocal);
    await copyFile(archiveLocal, remoteTmp);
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
  const count = (await readdir(backupDir)).filter(isBackupName).length;
  return { file: finalPath, removed, count, databases: entries };
}
