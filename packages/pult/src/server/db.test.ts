import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { isPultDb, openDb, wrapDb } from "./db.js";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("server/db", () => {
  it("база в памяти отвечает на ping и закрывается идемпотентно", () => {
    const db = openDb(":memory:");
    expect(db.ping()).toBe(true);
    expect(isPultDb(db)).toBe(true);
    db.close();
    db.close();
    expect(db.ping()).toBe(false);
  });

  it("файловая база создаёт каталог и переживает повторный открытие", () => {
    const dir = mkdtempSync(join(tmpdir(), "pult-db-"));
    dirs.push(dir);
    const file = join(dir, "nested", "pult.sqlite");
    const first = openDb(file);
    first.raw.exec("CREATE TABLE probe (value TEXT)");
    first.raw.prepare("INSERT INTO probe VALUES (?)").run("ok");
    first.close();

    const second = openDb(file);
    const row = second.raw.prepare("SELECT value FROM probe").get() as { value?: string } | undefined;
    expect(row?.value).toBe("ok");
    second.close();
  });

  it("wrapDb принимает голый DatabaseSync и не путает его с обёрткой", () => {
    const raw = new DatabaseSync(":memory:");
    const db = wrapDb(raw);
    expect(isPultDb(raw)).toBe(false);
    expect(db.ping()).toBe(true);
    db.close();
    expect(db.ping()).toBe(false);
  });
});
