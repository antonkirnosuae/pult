#!/usr/bin/env node
// TAS-1372: снимок и возврат базы Пульта при выпуске/откате.
// Запускается deploy.sh внутри образа Пульта (node:sqlite), база и снимок
// лежат в одном томе /data. Ничего не печатает кроме короткого статуса:
//   snapshot <db> <snapshot>   -> "ok" | "none" (базы ещё нет)
//   needs-restore <db> <snap>  -> "yes" | "no"
//   restore <db> <snap>        -> "restored" | "unchanged"
import {
  chmodSync,
  chownSync,
  copyFileSync,
  existsSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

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
  rmSync(path, { force: true });
  removeSidecars(path);
}

function removeStaleTemps(tempPrefix) {
  const dir = dirname(tempPrefix);
  const prefix = basename(tempPrefix);
  let names = [];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    if (!name.startsWith(prefix)) continue;
    rmSync(join(dir, name), { force: true, recursive: true });
  }
}

function snapshot(dbPath, snapshotPath) {
  // Выпуск идёт под замком: брошенные прошлым запуском временные файлы
  // (жёсткая остановка) можно убирать любые.
  removeStaleTemps(`${snapshotPath}.tmp-`);
  removeStaleTemps(`${dbPath}.restore-`);
  if (!existsSync(dbPath)) {
    console.log("none");
    return;
  }
  const tmp = `${snapshotPath}.tmp-${process.pid}-${Date.now()}`;
  removeSidecars(tmp);
  try {
    const db = new DatabaseSync(dbPath);
    try {
      db.exec("PRAGMA busy_timeout = 5000");
      const escaped = tmp.replace(/'/g, "''");
      db.exec(`VACUUM INTO '${escaped}'`);
    } finally {
      try {
        db.close();
      } catch {
        // исходную ошибку не прячем
      }
    }
    checkIntegrity(tmp);
    renameSync(tmp, snapshotPath);
    removeSidecars(snapshotPath);
    console.log("ok");
  } catch (error) {
    removeTemp(tmp);
    throw error;
  }
}

function needsRestore(dbPath, snapshotPath) {
  if (!existsSync(snapshotPath)) {
    fail(`снимок базы не найден: ${snapshotPath}`);
  }
  if (!existsSync(dbPath)) {
    console.log("yes");
    return;
  }
  const live = userVersion(dbPath);
  const snap = userVersion(snapshotPath);
  console.log(live > snap ? "yes" : "no");
}

function restore(dbPath, snapshotPath) {
  if (!existsSync(snapshotPath)) {
    fail(`снимок базы не найден: ${snapshotPath}`);
  }
  const hasLive = existsSync(dbPath);
  const live = hasLive ? userVersion(dbPath) : -1;
  const snap = userVersion(snapshotPath);
  if (hasLive && live <= snap) {
    console.log("unchanged");
    return;
  }

  let ownerUid = 10001;
  let ownerGid = 10001;
  let mode;
  if (hasLive) {
    const info = statSync(dbPath);
    ownerUid = info.uid;
    ownerGid = info.gid;
    mode = info.mode & 0o777;
  }

  const tmp = `${dbPath}.restore-${process.pid}-${Date.now()}`;
  removeSidecars(tmp);
  try {
    copyFileSync(snapshotPath, tmp);
    if (mode !== undefined) chmodSync(tmp, mode);
    try {
      chownSync(tmp, ownerUid, ownerGid);
    } catch (error) {
      const info = statSync(tmp);
      if (info.uid !== ownerUid || info.gid !== ownerGid) throw error;
    }
    // Приложение уже остановлено: старые WAL/SHM от новой схемы не должны
    // примениться к возвращённому файлу.
    removeSidecars(dbPath);
    renameSync(tmp, dbPath);
    removeSidecars(dbPath);
    console.log("restored");
  } catch (error) {
    removeTemp(tmp);
    throw error;
  }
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
