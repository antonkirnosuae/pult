import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openDb } from "./db.js";
import { getResource } from "./resources.repo.js";
import { createSpaceId, isValidSpaceId, Spaces } from "./spaces.js";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "pult-spaces-"));
  dirs.push(dir);
  return dir;
}

describe("server/spaces", () => {
  it("запись в пространство A не видна через базу пространства B, каждая база лежит в spaces/<id>.sqlite", () => {
    const dir = tempDir();
    const spaces = new Spaces({ baseDir: dir });
    const idA = createSpaceId();
    const idB = createSpaceId();
    expect(idA).not.toBe(idB);
    expect(isValidSpaceId(idA)).toBe(true);
    expect(isValidSpaceId(idB)).toBe(true);

    const dbA = spaces.open(idA);
    const dbB = spaces.open(idB);
    expect(spaces.open(idA)).toBe(dbA);
    expect(spaces.open(idB)).toBe(dbB);

    dbA.raw
      .prepare("INSERT INTO resources (id, kind, name, payment, ownership) VALUES (?, ?, ?, ?, ?)")
      .run("only-in-a", "server", "Сервер A", "manual", "own");

    expect(getResource(dbB, "only-in-a")).toBeNull();
    expect(getResource(dbA, "only-in-a")?.name).toBe("Сервер A");
    expect(existsSync(join(dir, "spaces", `${idA}.sqlite`))).toBe(true);
    expect(existsSync(join(dir, "spaces", `${idB}.sqlite`))).toBe(true);
    spaces.closeAll();
  });

  it("id пространства с «../» и другими путями отклоняется до создания файла", () => {
    const dir = tempDir();
    const spaces = new Spaces({ baseDir: dir });
    const badIds = [
      "../escape",
      "..",
      "a/../../escape",
      "a/b",
      "/etc/passwd",
      "..\\escape",
      "..%2Fescape",
      "",
      "a b",
      "a.sqlite",
      "x".repeat(200),
    ];
    for (const bad of badIds) {
      expect(() => spaces.open(bad), JSON.stringify(bad)).toThrow();
    }
    expect(existsSync(join(dir, "escape.sqlite"))).toBe(false);
    expect(existsSync(join(dir, "..", "escape.sqlite"))).toBe(false);
    expect(existsSync(join(dir, "spaces"))).toBe(false);
    expect(isValidSpaceId("../escape")).toBe(false);
  });

  it("держит соединение открытым, сбой открытия не кешируется, closeAll идемпотентен", () => {
    const dir = tempDir();
    const spaces = new Spaces({ baseDir: dir });
    const id = createSpaceId();
    const db = spaces.open(id);
    expect(spaces.open(id)).toBe(db);

    const brokenId = createSpaceId();
    mkdirSync(join(dir, "spaces", `${brokenId}.sqlite`), { recursive: true });
    expect(() => spaces.open(brokenId)).toThrow();
    rmSync(join(dir, "spaces", `${brokenId}.sqlite`), { recursive: true, force: true });
    expect(spaces.open(brokenId).ping()).toBe(true);

    expect(spaces.close(id)).toBe(true);
    expect(spaces.close(id)).toBe(false);
    spaces.closeAll();
    spaces.closeAll();
    expect(() => spaces.open(createSpaceId())).toThrow(/закрыто/);
  });

  it("legacy-пространство владельца открывается по id из старого pult.sqlite на своём месте", () => {
    const dir = tempDir();
    const legacyPath = join(dir, "pult.sqlite");
    const legacy = openDb(legacyPath);
    legacy.raw
      .prepare("INSERT INTO resources (id, kind, name, payment, ownership) VALUES (?, ?, ?, ?, ?)")
      .run("owner-srv", "server", "Сервер владельца", "manual", "own");
    legacy.close();

    const ownerSpaceId = createSpaceId();
    const spaces = new Spaces({
      baseDir: dir,
      legacy: { spaceId: ownerSpaceId, dbPath: legacyPath },
    });
    expect(spaces.dbPath(ownerSpaceId)).toBe(legacyPath);
    expect(getResource(spaces.open(ownerSpaceId), "owner-srv")?.name).toBe(
      "Сервер владельца",
    );
    expect(existsSync(join(dir, "spaces", `${ownerSpaceId}.sqlite`))).toBe(false);

    // Нельзя подсунуть чужой id вместо legacy-пространства.
    expect(() => spaces.open("../pult")).toThrow();
    spaces.closeAll();
  });
});
