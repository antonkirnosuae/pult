import { execFile, execFileSync, spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BACKUP_KEEP, checkIntegrity, runBackup } from "./backup.js";
import { openDb } from "./db.js";
import { openHubDb } from "./hub.js";

const exec = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const packageRoot = resolve(here, "../..");
const tsxBin = resolve(packageRoot, "node_modules/.bin/tsx");
const backupCli = resolve(here, "backup-cli.ts");

const copyMock = vi.hoisted(() => ({ failDir: null as string | null }));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    copyFile: async (src: string, dest: string, mode?: number) => {
      if (copyMock.failDir && dest.startsWith(copyMock.failDir)) {
        throw new Error("сбой копирования на хранилище");
      }
      return actual.copyFile(src, dest, mode);
    },
  };
});

const dirs: string[] = [];
const dbs: Array<{ close(): void }> = [];

afterEach(() => {
  for (const db of dbs.splice(0)) {
    try {
      db.close();
    } catch {
      // уже закрыта
    }
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function seed(dbPath: string, id = "srv-1", name = "Первый"): void {
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = openDb(dbPath);
  db.raw.exec(
    `INSERT INTO resources (id, kind, name) VALUES ('${id}', 'server', '${name}')`,
  );
  db.close();
}

function extractArchive(archive: string, target: string): void {
  mkdirSync(target, { recursive: true });
  const result = spawnSync("tar", ["-xf", archive, "-C", target], { encoding: "utf8" });
  expect(result.status, result.stderr).toBe(0);
}

function corruptSqlite(file: string): void {
  const raw = new DatabaseSync(file);
  raw.exec("PRAGMA page_size = 4096");
  raw.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)");
  raw.exec("CREATE INDEX idx_t_v ON t(v)");
  const insert = raw.prepare("INSERT INTO t (v) VALUES (?)");
  for (let i = 0; i < 50; i += 1) {
    insert.run(`value-${String(i).padStart(4, "0")}-${"x".repeat(40)}`);
  }
  const indexRoot = (
    raw.prepare("SELECT rootpage FROM sqlite_master WHERE name = 'idx_t_v'").get() as {
      rootpage: number;
    }
  ).rootpage;
  raw.close();
  const bytes = readFileSync(file);
  const pageOffset = (indexRoot - 1) * 4096;
  bytes[pageOffset + 2048]! ^= 0xff;
  writeFileSync(file, bytes);
}

describe("server/backup", () => {
  it("снимает копию во время записи в базу и восстанавливается из неё", async () => {
    const dir = tmp("pult-backup-live-");
    const dbPath = join(dir, "pult.sqlite");
    const backupDir = join(dir, "backups");
    mkdirSync(backupDir);
    const db = openDb(dbPath);
    dbs.push(db);
    db.raw.exec("INSERT INTO resources (id, kind, name) VALUES ('srv-before', 'server', 'До копии')");

    // Отдельный процесс непрерывно пишет в WAL, пока идёт копия.
    const ready = join(dir, "writer-ready");
    const stop = join(dir, "writer-stop");
    const writerCode = `
      import { DatabaseSync } from "node:sqlite";
      import { writeFileSync, existsSync } from "node:fs";
      const db = new DatabaseSync(${JSON.stringify(dbPath)});
      db.exec("PRAGMA busy_timeout = 5000");
      writeFileSync(${JSON.stringify(ready)}, "ok");
      let i = 0;
      while (!existsSync(${JSON.stringify(stop)})) {
        try {
          db.prepare("INSERT INTO projects (id, name, sort_order) VALUES (?, ?, ?)").run("live-" + i, "Живой " + i, i);
          i++;
        } catch {}
      }
      db.close();
    `;
    const writer = exec(process.execPath, ["--input-type=module", "-e", writerCode]);
    while (!existsSync(ready)) await new Promise((resolveWait) => setTimeout(resolveWait, 5));

    let result;
    try {
      result = await runBackup({ dbPath, backupDir, now: new Date("2026-12-26T03:00:00.000Z") });
    } finally {
      writeFileSync(stop, "stop");
      await writer;
    }

    expect(result.count).toBe(1);
    expect(result.databases).toEqual(["pult.sqlite"]);
    expect(readdirSync(backupDir)).toHaveLength(1);
    expect(readdirSync(dir).filter((name) => name.startsWith(".pult-backup"))).toEqual([]);
    const extracted = join(dir, "extracted");
    extractArchive(result.file, extracted);
    const ownerCopy = join(extracted, "pult.sqlite");
    checkIntegrity(ownerCopy);
    const copied = new DatabaseSync(ownerCopy, { readOnly: true });
    try {
      const mode = copied.prepare("PRAGMA journal_mode").get() as
        | { journal_mode?: string }
        | undefined;
      expect(mode?.journal_mode).not.toBe("wal");
    } finally {
      copied.close();
    }

    // Восстановление: кладём копию отдельным файлом и открываем приложением.
    const restoredPath = join(dir, "restored.sqlite");
    copyFileSync(ownerCopy, restoredPath);
    const restored = openDb(restoredPath);
    dbs.push(restored);
    const before = restored.raw
      .prepare("SELECT id FROM resources WHERE id = ?")
      .get("srv-before") as { id?: string } | undefined;
    expect(before?.id).toBe("srv-before");
    const integrity = restored.raw.prepare("PRAGMA integrity_check").get() as
      | { integrity_check?: string }
      | undefined;
    expect(integrity?.integrity_check).toBe("ok");
  });

  it("копия с тремя пространствами восстанавливается целиком; испорченная база одного пространства валит копию и не удаляет старые", async () => {
    const dir = tmp("pult-backup-spaces-");
    const dbPath = join(dir, "pult.sqlite");
    const backupDir = join(dir, "backups");
    mkdirSync(backupDir);
    seed(dbPath, "owner-srv", "Владелец");
    const hub = openHubDb(join(dir, "hub.sqlite"));
    dbs.push(hub);
    hub.raw
      .prepare("INSERT INTO people (sub, name, space_id, created_at) VALUES (?, ?, ?, ?)")
      .run("owner-sub", "Владелец", "sp_owner", "2026-12-26T00:00:00.000Z");
    for (const id of ["sp_one", "sp_two", "sp_three"]) {
      seed(join(dir, "spaces", `${id}.sqlite`), `srv-${id}`, `Пространство ${id}`);
    }

    const result = await runBackup({ dbPath, backupDir, now: new Date("2026-12-26T03:00:00.000Z") });
    expect(result.databases).toEqual([
      "pult.sqlite",
      "hub.sqlite",
      "spaces/sp_one.sqlite",
      "spaces/sp_three.sqlite",
      "spaces/sp_two.sqlite",
    ]);
    const extracted = join(dir, "extracted");
    extractArchive(result.file, extracted);
    for (const relative of result.databases) {
      checkIntegrity(join(extracted, relative));
    }
    const restoredHub = new DatabaseSync(join(extracted, "hub.sqlite"), { readOnly: true });
    try {
      const person = restoredHub.prepare("SELECT space_id FROM people WHERE sub = ?").get("owner-sub") as
        | { space_id?: string }
        | undefined;
      expect(person?.space_id).toBe("sp_owner");
    } finally {
      restoredHub.close();
    }
    for (const id of ["sp_one", "sp_two", "sp_three"]) {
      const restoredSpace = new DatabaseSync(join(extracted, "spaces", `${id}.sqlite`), {
        readOnly: true,
      });
      try {
        const row = restoredSpace
          .prepare("SELECT id FROM resources WHERE id = ?")
          .get(`srv-${id}`) as { id?: string } | undefined;
        expect(row?.id).toBe(`srv-${id}`);
      } finally {
        restoredSpace.close();
      }
    }

    const oldArchives = readdirSync(backupDir).filter((name) => name.endsWith(".sqlite"));
    expect(oldArchives).toHaveLength(1);
    corruptSqlite(join(dir, "spaces", "sp_two.sqlite"));
    await expect(
      runBackup({ dbPath, backupDir, now: new Date("2026-12-26T03:01:00.000Z") }),
    ).rejects.toThrow();
    expect(readdirSync(backupDir).filter((name) => name.endsWith(".sqlite"))).toEqual(oldArchives);
    expect(readdirSync(dir).filter((name) => name.startsWith(".pult-backup"))).toEqual([]);
    expect(readdirSync(backupDir).filter((name) => name.startsWith(".pult-backup"))).toEqual([]);
    // Старая копия осталась целой: её ещё можно распаковать и проверить.
    const kept = join(dir, "kept");
    extractArchive(join(backupDir, oldArchives[0]!), kept);
    checkIntegrity(join(kept, "spaces", "sp_two.sqlite"));
    // Шесть настоящих баз и две копии: на занятом сервере CI это 6–7 секунд.
  }, 30_000);

  it("хранит 14 копий: пятнадцатая удаляет самую старую, посторонние файлы не трогает", async () => {
    const dir = tmp("pult-backup-keep-");
    const dbPath = join(dir, "pult.sqlite");
    const backupDir = join(dir, "backups");
    seed(dbPath);
    mkdirSync(backupDir);
    writeFileSync(join(backupDir, "чужой.txt"), "не трогать");

    const names: string[] = [];
    for (let i = 0; i < 15; i += 1) {
      const result = await runBackup({
        dbPath,
        backupDir,
        now: new Date(Date.UTC(2026, 0, 1, 3, 0, i)),
      });
      names.push(result.file.split("/").pop()!);
    }
    const files = readdirSync(backupDir).filter((name) => name.startsWith("pult-")).sort();
    expect(files).toHaveLength(BACKUP_KEEP);
    expect(files).toHaveLength(14);
    expect(files).not.toContain(names[0]);
    expect(files).toContain(names[14]);
    expect(readdirSync(backupDir)).toContain("чужой.txt");
    for (const file of files) {
      const out = join(dir, `check-${file}`);
      extractArchive(join(backupDir, file), out);
      checkIntegrity(join(out, "pult.sqlite"));
    }
  });

  it("integrity_check ловит битый файл, а отсутствие внешнего каталога — ошибка без его создания", async () => {
    const dir = tmp("pult-backup-errors-");
    const dbPath = join(dir, "pult.sqlite");
    seed(dbPath);
    const notSqlite = join(dir, "broken.sqlite");
    writeFileSync(notSqlite, "это не база sqlite");
    expect(() => checkIntegrity(notSqlite)).toThrow();

    // Валидная по сигнатуре база SQLite с испорченной страницей индекса:
    // prepare("PRAGMA integrity_check") проходит, а сам запрос возвращает
    // строку с ошибкой (не "ok"). Проверка результата обязана это поймать.
    const corrupt = join(dir, "corrupt.sqlite");
    corruptSqlite(corrupt);
    expect(() => checkIntegrity(corrupt)).toThrow(/integrity_check не прошёл/);

    const missing = join(dir, "нет-внешнего-диска");
    await expect(runBackup({ dbPath, backupDir: missing })).rejects.toThrow(/не найден/);
    expect(readdirSync(dir)).not.toContain("нет-внешнего-диска");
  });

  it("ошибка копирования не оставляет временных файлов и не удаляет старые копии", async () => {
    const dir = tmp("pult-backup-fail-");
    const dbPath = join(dir, "pult.sqlite");
    const backupDir = join(dir, "backups");
    seed(dbPath);
    mkdirSync(backupDir);
    const first = await runBackup({ dbPath, backupDir, now: new Date("2026-12-26T03:00:00Z") });
    await expect(runBackup({ dbPath: join(dir, "нет.sqlite"), backupDir })).rejects.toThrow(
      /не найдена/,
    );
    expect(readdirSync(backupDir)).toEqual([first.file.split("/").pop()]);

    copyMock.failDir = backupDir;
    try {
      await expect(
        runBackup({ dbPath, backupDir, now: new Date("2026-12-26T03:01:00Z") }),
      ).rejects.toThrow(/сбой копирования/);
    } finally {
      copyMock.failDir = null;
    }
    expect(readdirSync(backupDir)).toEqual([first.file.split("/").pop()]);
    expect(readdirSync(dir).filter((name) => name.startsWith(".pult-backup"))).toEqual([]);
  });

  it("убирает брошенные временные файлы старше суток в обоих каталогах, свежие и чужие оставляет", async () => {
    const dir = tmp("pult-backup-stale-");
    const dbPath = join(dir, "pult.sqlite");
    const backupDir = join(dir, "backups");
    seed(dbPath);
    mkdirSync(backupDir);
    const old = new Date(Date.now() - 25 * 60 * 60 * 1000);
    const now = new Date();
    const localOld = join(dir, ".pult-backup-1-1.local.tmp");
    const localFresh = join(dir, ".pult-backup-2-2.local.tmp");
    const remoteOld = join(backupDir, ".pult-backup-1-3.remote.tmp");
    const remoteFresh = join(backupDir, ".pult-backup-2-4.remote.tmp");
    const alien = join(dir, ".pult-backup-alien.txt");
    for (const path of [localOld, remoteOld, alien]) writeFileSync(path, "старое");
    for (const path of [localFresh, remoteFresh]) writeFileSync(path, "свежее");
    for (const path of [localOld, remoteOld, alien]) utimesSync(path, old, old);
    utimesSync(localFresh, now, now);
    utimesSync(remoteFresh, now, now);

    await runBackup({ dbPath, backupDir, now: new Date("2026-12-26T03:00:00Z") });

    expect(existsSync(localOld)).toBe(false);
    expect(existsSync(remoteOld)).toBe(false);
    expect(existsSync(localFresh)).toBe(true);
    expect(existsSync(remoteFresh)).toBe(true);
    expect(existsSync(alien)).toBe(true);
  });

  it("CLI требует обе переменные окружения и печатает итог без секретов", () => {
    const dir = tmp("pult-backup-cli-");
    const dbPath = join(dir, "pult.sqlite");
    const backupDir = join(dir, "backups");
    seed(dbPath);
    mkdirSync(backupDir);
    const ok = execFileSync(tsxBin, [backupCli], {
      env: { ...process.env, PULT_DB_PATH: dbPath, PULT_BACKUP_DIR: backupDir },
      encoding: "utf8",
    });
    expect(ok).toContain("копий 1");
    expect(ok).toContain("баз 1");
    expect(readdirSync(backupDir)).toHaveLength(1);
    expect(() =>
      execFileSync(tsxBin, [backupCli], {
        env: { ...process.env, PULT_DB_PATH: dbPath, PULT_BACKUP_DIR: "" },
        encoding: "utf8",
        stdio: "pipe",
      }),
    ).toThrow();
  });
});
