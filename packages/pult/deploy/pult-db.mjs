#!/usr/bin/env node
// TAS-1372, TAS-1388: снимок и возврат всего набора баз Пульта при
// выпуске/откате: база владельца (pult.sqlite), hub.sqlite и все
// spaces/*.sqlite рядом с ней. Запускается deploy.sh внутри образа Пульта
// (node:sqlite), базы и снимок лежат в одном томе /data. Ничего не печатает
// кроме короткого статуса:
//   snapshot <db> <snapshot>   -> "ok" | "none" (баз ещё нет)
//   needs-restore <db> <snap>  -> "yes" | "no"
//   restore <db> <snap>        -> "restored" | "unchanged"
import {
  chmodSync,
  chownSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const HUB_NAME = "hub.sqlite";
const SPACES_NAME = "spaces";

function fail(message) {
  console.error(`pult-db: ${message}`);
  process.exit(1);
}

function userVersion(path) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const row = db.prepare("PRAGMA user_version").get();
    return Number(row?.user_version ?? 0);
  } finally {
    try {
      db.close();
    } catch {
      // закрытие после ошибки чтения не должно прятать причину
    }
  }
}

function checkIntegrity(path) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const rows = db.prepare("PRAGMA integrity_check").all();
    const values = rows.map((row) => row.integrity_check);
    if (values.length !== 1 || values[0] !== "ok") {
      throw new Error(`integrity_check снимка не прошёл: ${values.join("; ") || "пусто"}`);
    }
  } finally {
    try {
      db.close();
    } catch {
      // исходную ошибку не прячем
    }
  }
}

function removeSidecars(path) {
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    rmSync(`${path}${suffix}`, { force: true });
  }
}

/** Временный файл вместе с его -wal/-shm/-journal. */
function removeTemp(path) {
  rmSync(path, { force: true, recursive: true });
  removeSidecars(path);
}

function removeStaleTemps(prefix) {
  const dir = dirname(prefix);
  const namePrefix = basename(prefix);
  let names = [];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    if (!name.startsWith(namePrefix)) continue;
    rmSync(join(dir, name), { force: true, recursive: true });
  }
}

/** Брошенные снимки/возвраты прошлых запусков: `.snapshot.tmp-*` и `*.restore-*`. */
function removeStaleRestoreTemps(dataDir) {
  for (const dir of [dataDir, join(dataDir, SPACES_NAME)]) {
    let names = [];
    try {
      names = readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      if (!name.includes(".restore-")) continue;
      rmSync(join(dir, name), { force: true, recursive: true });
    }
  }
}

/**
 * Базы набора в каталоге: владелец (basename db), hub.sqlite и все
 * spaces/*.sqlite. Возвращает относительные пути внутри набора.
 */
function collectDbFiles(root, ownerName) {
  const files = [];
  const owner = join(root, ownerName);
  if (existsSync(owner)) files.push({ relative: ownerName, absolute: owner });
  const hub = join(root, HUB_NAME);
  if (existsSync(hub)) files.push({ relative: HUB_NAME, absolute: hub });
  const spacesDir = join(root, SPACES_NAME);
  let names = [];
  try {
    names = readdirSync(spacesDir)
      .filter((name) => name.endsWith(".sqlite") && !name.startsWith("."))
      .sort();
  } catch {
    names = [];
  }
  for (const name of names) {
    const absolute = join(spacesDir, name);
    let info;
    try {
      info = statSync(absolute);
    } catch {
      continue;
    }
    if (!info.isFile()) continue;
    files.push({ relative: join(SPACES_NAME, name), absolute });
  }
  return files;
}

/**
 * Что лежит в снимке. Новый формат — каталог с тем же набором баз; старый
 * (до TAS-1388) — один файл `pult.sqlite.snapshot`, его читаем только для
 * базы владельца.
 */
function collectSnapshot(snapshotPath, ownerName) {
  if (!existsSync(snapshotPath)) {
    fail(`снимок базы не найден: ${snapshotPath}`);
  }
  const info = statSync(snapshotPath);
  if (info.isFile()) {
    return {
      legacy: true,
      files: [{ relative: ownerName, absolute: snapshotPath }],
    };
  }
  if (!info.isDirectory()) {
    fail(`снимок базы не каталог и не файл: ${snapshotPath}`);
  }
  const files = collectDbFiles(snapshotPath, ownerName);
  if (files.length === 0) {
    fail(`снимок базы пуст: ${snapshotPath}`);
  }
  return { legacy: false, files };
}

function snapshot(dbPath, snapshotPath) {
  const dataDir = dirname(dbPath);
  const ownerName = basename(dbPath);
  // Выпуск идёт под замком: брошенные прошлым запуском временные файлы
  // (жёсткая остановка) можно убирать любые.
  removeStaleTemps(`${snapshotPath}.tmp-`);
  removeStaleTemps(`${snapshotPath}.old-`);
  removeStaleRestoreTemps(dataDir);

  if (existsSync(snapshotPath)) {
    const info = statSync(snapshotPath);
    // Прежний валидный снимок заменим после готовности нового; чужой каталог
    // или файл на месте снимка — честная ошибка, чтобы не затереть данные.
    if (info.isDirectory()) {
      const existing = collectDbFiles(snapshotPath, ownerName);
      if (existing.length === 0) {
        throw new Error(`место снимка занято: ${snapshotPath}`);
      }
    } else if (!info.isFile()) {
      throw new Error(`место снимка занято: ${snapshotPath}`);
    }
  }

  const sources = collectDbFiles(dataDir, ownerName);
  if (sources.length === 0) {
    console.log("none");
    return;
  }

  const tmp = `${snapshotPath}.tmp-${process.pid}-${Date.now()}`;
  try {
    mkdirSync(tmp, { recursive: true });
    for (const source of sources) {
      const dest = join(tmp, source.relative);
      mkdirSync(dirname(dest), { recursive: true });
      const db = new DatabaseSync(source.absolute);
      try {
        db.exec("PRAGMA busy_timeout = 5000");
        const escaped = dest.replace(/'/g, "''");
        db.exec(`VACUUM INTO '${escaped}'`);
      } finally {
        try {
          db.close();
        } catch {
          // исходную ошибку не прячем
        }
      }
      checkIntegrity(dest);
    }

    let old = null;
    if (existsSync(snapshotPath)) {
      old = `${snapshotPath}.old-${process.pid}-${Date.now()}`;
      renameSync(snapshotPath, old);
    }
    try {
      renameSync(tmp, snapshotPath);
    } catch (error) {
      if (old && !existsSync(snapshotPath)) {
        try {
          renameSync(old, snapshotPath);
        } catch {
          // исходную ошибку не прячем
        }
      }
      throw error;
    }
    if (old) rmSync(old, { recursive: true, force: true });
    console.log("ok");
  } catch (error) {
    rmSync(tmp, { recursive: true, force: true });
    throw error;
  }
}

function liveSet(dataDir, ownerName) {
  const files = collectDbFiles(dataDir, ownerName);
  const map = new Map(files.map((file) => [file.relative, file.absolute]));
  return { files, map };
}

function needsRestore(dbPath, snapshotPath) {
  const dataDir = dirname(dbPath);
  const ownerName = basename(dbPath);
  const snapshot = collectSnapshot(snapshotPath, ownerName);
  const live = liveSet(dataDir, ownerName);

  for (const file of snapshot.files) {
    const livePath = live.map.get(file.relative);
    if (!livePath) {
      console.log("yes");
      return;
    }
    if (userVersion(livePath) > userVersion(file.absolute)) {
      console.log("yes");
      return;
    }
  }
  if (!snapshot.legacy) {
    const snapshotNames = new Set(snapshot.files.map((file) => file.relative));
    for (const file of live.files) {
      if (!snapshotNames.has(file.relative)) {
        console.log("yes");
        return;
      }
    }
  }
  console.log("no");
}

function restore(dbPath, snapshotPath) {
  const dataDir = dirname(dbPath);
  const ownerName = basename(dbPath);
  const snapshot = collectSnapshot(snapshotPath, ownerName);
  const live = liveSet(dataDir, ownerName);
  const liveByRel = new Map(live.files.map((file) => [file.relative, file.absolute]));

  let mustRestore = false;
  for (const file of snapshot.files) {
    const livePath = liveByRel.get(file.relative);
    if (!livePath) {
      mustRestore = true;
      break;
    }
    if (userVersion(livePath) > userVersion(file.absolute)) {
      mustRestore = true;
      break;
    }
  }
  if (!mustRestore && !snapshot.legacy) {
    const snapshotNames = new Set(snapshot.files.map((file) => file.relative));
    for (const file of live.files) {
      if (!snapshotNames.has(file.relative)) {
        mustRestore = true;
        break;
      }
    }
  }
  if (!mustRestore) {
    console.log("unchanged");
    return;
  }

  // Сначала убеждаемся, что все базы снимка целы: битый снимок не должен
  // оставить живые базы наполовину возвращёнными.
  for (const file of snapshot.files) checkIntegrity(file.absolute);

  const stamp = `${process.pid}-${Date.now()}`;
  const snapshotNames = new Set(snapshot.files.map((file) => file.relative));
  const extras = snapshot.legacy
    ? []
    : live.files.filter((file) => !snapshotNames.has(file.relative));

  const staged = [];
  const moved = [];
  const placed = [];
  const cleanupStaged = () => {
    for (const item of staged) removeTemp(item.tmp);
  };
  const rollbackMoved = () => {
    for (const item of moved) {
      if (existsSync(item.backup)) renameSync(item.backup, item.target);
    }
  };

  try {
    // 1. Готовим все новые файлы рядом с целевыми, сохраняя владельца и права.
    for (const file of snapshot.files) {
      const target = join(dataDir, file.relative);
      mkdirSync(dirname(target), { recursive: true });
      const hasLive = existsSync(target);
      let ownerUid = 10001;
      let ownerGid = 10001;
      let mode;
      if (hasLive) {
        const info = statSync(target);
        ownerUid = info.uid;
        ownerGid = info.gid;
        mode = info.mode & 0o777;
      }
      const tmp = `${target}.restore-${stamp}`;
      removeSidecars(tmp);
      copyFileSync(file.absolute, tmp);
      if (mode !== undefined) chmodSync(tmp, mode);
      try {
        chownSync(tmp, ownerUid, ownerGid);
      } catch (error) {
        const info = statSync(tmp);
        if (info.uid !== ownerUid || info.gid !== ownerGid) throw error;
      }
      // Проверяем именно подготовленную копию: до подмены ничего не тронуто.
      checkIntegrity(tmp);
      staged.push({ target, tmp });
    }
  } catch (error) {
    cleanupStaged();
    throw error;
  }

  try {
    // 2. Все живые оригиналы (возвращаемые и лишние) отодвигаем в сторону.
    const targets = [
      ...staged.map((item) => item.target),
      ...extras.map((file) => join(dataDir, file.relative)),
    ];
    for (const target of targets) {
      if (!existsSync(target)) continue;
      const backup = `${target}.restore-old-${stamp}`;
      renameSync(target, backup);
      moved.push({ target, backup });
    }
  } catch (error) {
    try {
      rollbackMoved();
    } finally {
      cleanupStaged();
    }
    throw error;
  }

  try {
    // 3. Ставим подготовленные файлы на место. Пока не завершены все
    // переименования, любой сбой откатывает уже сделанное.
    for (const item of staged) {
      renameSync(item.tmp, item.target);
      placed.push(item.target);
    }
  } catch (error) {
    for (const target of placed) rmSync(target, { force: true });
    try {
      rollbackMoved();
    } finally {
      cleanupStaged();
    }
    throw error;
  }

  // 4. Успех: старые оригиналы и их sidecar-файлы больше не нужны.
  for (const item of moved) {
    rmSync(item.backup, { force: true, recursive: true });
    removeSidecars(item.backup);
  }
  for (const item of staged) removeSidecars(item.target);
  for (const file of extras) removeSidecars(join(dataDir, file.relative));
  console.log("restored");
}

const [command, ...args] = process.argv.slice(2);
try {
  switch (command) {
    case "snapshot":
      if (args.length !== 2) fail("использование: snapshot <db> <snapshot>");
      snapshot(args[0], args[1]);
      break;
    case "needs-restore":
      if (args.length !== 2) fail("использование: needs-restore <db> <snapshot>");
      needsRestore(args[0], args[1]);
      break;
    case "restore":
      if (args.length !== 2) fail("использование: restore <db> <snapshot>");
      restore(args[0], args[1]);
      break;
    default:
      fail("команда: snapshot | needs-restore | restore");
  }
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
}
