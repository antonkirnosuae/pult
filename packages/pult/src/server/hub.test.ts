import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "./app.js";
import { hashSessionKey } from "./auth.js";
import { createBuilderKey } from "./builder-keys.repo.js";
import { openDb, type PultDb } from "./db.js";
import {
  bindBuilderKeySpace,
  bootstrapOwnerSpace,
  createPerson,
  CURRENT_HUB_SCHEMA_VERSION,
  findBuilderKeySpace,
  getHubSession,
  getPersonBySub,
  HUB_MIGRATIONS,
  hubDbPath,
  openHubDb,
  type HubDb,
} from "./hub.js";
import { createInvitation, listInvitations } from "./invitations.repo.js";
import { getResource } from "./resources.repo.js";
import { createSession } from "./sessions.repo.js";
import { Spaces } from "./spaces.js";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "pult-hub-"));
  dirs.push(dir);
  return dir;
}

const NOW = new Date("2026-12-27T12:00:00.000Z");
const OWNER = "owner-sub";

function seedLegacyDb(db: PultDb): void {
  db.raw
    .prepare("INSERT INTO resources (id, kind, name, payment, ownership) VALUES (?, ?, ?, ?, ?)")
    .run("srv-1", "server", "Старый сервер", "manual", "own");
  createSession(db, {
    id: "session-active",
    sub: OWNER,
    name: "Илья",
    createdAt: "2026-12-20T10:00:00.000Z",
    expiresAt: "2027-01-19T10:00:00.000Z",
  });
  createSession(db, {
    id: "session-expired",
    sub: OWNER,
    name: "Илья",
    createdAt: "2026-11-01T10:00:00.000Z",
    expiresAt: "2026-12-01T10:00:00.000Z",
  });
  createBuilderKey(db, {
    id: "builder-1",
    resourceId: "srv-1",
    tokenHash: "builder-hash-active",
    createdAt: "2026-12-01T10:00:00.000Z",
    revokedAt: null,
    lastSeenAt: null,
  });
  createBuilderKey(db, {
    id: "builder-2",
    resourceId: "srv-1",
    tokenHash: "builder-hash-revoked",
    createdAt: "2026-11-01T10:00:00.000Z",
    revokedAt: "2026-11-15T10:00:00.000Z",
    lastSeenAt: null,
  });
}

function snapshotHub(hub: HubDb): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const table of ["people", "sessions", "invitations", "mcp_keys", "builder_key_spaces"]) {
    result[table] = hub.raw.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all();
  }
  return result;
}

describe("server/hub", () => {
  it("создаёт hub.sqlite рядом с базой Пульта и применяет свою схему", () => {
    const dir = tempDir();
    const pultPath = join(dir, "pult.sqlite");
    expect(hubDbPath(pultPath)).toBe(join(dir, "hub.sqlite"));

    const hub = openHubDb(hubDbPath(pultPath));
    const version = hub.raw.prepare("PRAGMA user_version").get() as { user_version?: number };
    expect(version.user_version).toBe(CURRENT_HUB_SCHEMA_VERSION);

    const tables = (
      hub.raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as Array<{
        name: string;
      }>
    ).map((row) => row.name);
    for (const table of ["people", "sessions", "invitations", "mcp_keys", "builder_key_spaces"]) {
      expect(tables, table).toContain(table);
    }

    const columns = (table: string) =>
      (hub.raw.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(
        (column) => column.name,
      );
    expect(columns("people")).toEqual(
      expect.arrayContaining(["sub", "name", "space_id"]),
    );
    expect(columns("invitations")).toEqual(
      expect.arrayContaining(["token_hash", "expires_at", "used_by_sub", "label"]),
    );
    expect(columns("mcp_keys")).toEqual(
      expect.arrayContaining([
        "token_hash",
        "name",
        "access",
        "last_used_at",
        "revoked_at",
      ]),
    );
    expect(columns("builder_key_spaces")).toEqual(
      expect.arrayContaining(["token_hash", "space_id"]),
    );
    hub.close();
  });

  it("миграция hub v2→v3 добавляет label старым приглашениям как NULL и не теряет их", () => {
    const dir = tempDir();
    const file = join(dir, "hub.sqlite");
    const legacy = new DatabaseSync(file);
    for (const migration of HUB_MIGRATIONS.filter((item) => item.version <= 2)) {
      legacy.exec(migration.sql);
    }
    legacy.exec("PRAGMA user_version = 2");
    legacy
      .prepare(
        `INSERT INTO invitations (token_hash, created_at, expires_at, id)
         VALUES (?, ?, ?, ?)`,
      )
      .run(
        "old-invite-hash",
        NOW.toISOString(),
        new Date(NOW.getTime() + 7 * 24 * 60 * 60 * 1000).toISOString(),
        "inv-old",
      );
    legacy.close();

    const hub = openHubDb(file);
    expect(
      (hub.raw.prepare("PRAGMA user_version").get() as { user_version: number }).user_version,
    ).toBe(CURRENT_HUB_SCHEMA_VERSION);
    const columns = (
      hub.raw.prepare("PRAGMA table_info(invitations)").all() as Array<{ name: string }>
    ).map((column) => column.name);
    expect(columns).toContain("label");
    const listed = listInvitations(hub);
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({
      id: "inv-old",
      label: null,
      usedBySub: null,
      usedByName: null,
      usedAt: null,
    });
    const created = createInvitation(hub, { now: NOW, label: "После миграции" });
    expect(created.invitation.label).toBe("После миграции");
    expect(listInvitations(hub).find((item) => item.id === created.invitation.id)?.label).toBe(
      "После миграции",
    );
    hub.close();
  });

  it("база hub прежней схемы v4 открывается после обновления: люди, сессии и ключи на месте, язык пустой", () => {
    const file = join(tempDir(), "hub.sqlite");
    const legacy = new DatabaseSync(file);
    legacy.exec("PRAGMA journal_mode = WAL");
    for (const migration of HUB_MIGRATIONS.filter((item) => item.version <= 4)) {
      legacy.exec(migration.sql);
    }
    legacy.exec("PRAGMA user_version = 4");
    legacy
      .prepare("INSERT INTO people (sub, name, space_id, created_at) VALUES (?, ?, ?, ?)")
      .run("old-sub", "Old Person", "sp_old", NOW.toISOString());
    legacy
      .prepare(
        "INSERT INTO sessions (id, sub, name, created_at, expires_at) VALUES (?, ?, ?, ?, ?)",
      )
      .run(
        "old-session",
        "old-sub",
        "Old Person",
        new Date(NOW.getTime() - 60_000).toISOString(),
        new Date(NOW.getTime() + 86_400_000).toISOString(),
      );
    legacy
      .prepare(
        `INSERT INTO mcp_keys (id, sub, token_hash, name, access, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run("old-key", "old-sub", "hash-old", "Old key", "write", NOW.toISOString());
    legacy.close();

    const hub = openHubDb(file);
    expect(
      (hub.raw.prepare("PRAGMA user_version").get() as { user_version: number }).user_version,
    ).toBe(CURRENT_HUB_SCHEMA_VERSION);
    expect(getPersonBySub(hub, "old-sub")).toMatchObject({
      sub: "old-sub",
      name: "Old Person",
      spaceId: "sp_old",
      locale: null,
    });
    expect(
      hub.raw.prepare("SELECT locale FROM people WHERE sub = ?").get("old-sub"),
    ).toEqual({ locale: null });
    expect(getHubSession(hub, "old-session", NOW)).toMatchObject({
      id: "old-session",
      sub: "old-sub",
      name: "Old Person",
    });
    expect(
      hub.raw.prepare("SELECT id, sub, token_hash, name, access FROM mcp_keys").all(),
    ).toEqual([
      {
        id: "old-key",
        sub: "old-sub",
        token_hash: "hash-old",
        name: "Old key",
        access: "write",
      },
    ]);
    hub.close();
  });

  it("база hub новее программы не открывается", () => {
    const dir = tempDir();
    const file = join(dir, "hub.sqlite");
    const hub = openHubDb(file);
    hub.raw.exec(`PRAGMA user_version = ${CURRENT_HUB_SCHEMA_VERSION + 1}`);
    hub.close();
    expect(() => openHubDb(file)).toThrow(/новее/i);
  });

  it("старая база с ресурсами, сессией и ключом сборщика после запуска целиком принадлежит владельцу; второй запуск ничего не меняет", () => {
    const dir = tempDir();
    const legacyPath = join(dir, "pult.sqlite");
    const legacy = openDb(legacyPath);
    seedLegacyDb(legacy);

    const hubPath = hubDbPath(legacyPath);
    let hub = openHubDb(hubPath);
    const first = bootstrapOwnerSpace({ hub, legacyDb: legacy, ownerSub: OWNER, now: NOW });

    expect(first.createdPerson).toBe(true);
    expect(first.copiedSessions).toBe(1);
    expect(first.copiedBuilderKeys).toBe(1);
    expect(first.person).toMatchObject({ sub: OWNER, name: "Илья" });
    expect(first.person.spaceId).toMatch(/^sp_[0-9a-f]+$/);

    // Старый файл остался на своём месте и открывается как пространство владельца.
    expect(existsSync(legacyPath)).toBe(true);
    const spaces = new Spaces({
      baseDir: dir,
      legacy: { spaceId: first.person.spaceId, dbPath: legacyPath },
    });
    expect(getResource(spaces.open(first.person.spaceId), "srv-1")).toMatchObject({
      id: "srv-1",
      name: "Старый сервер",
    });
    expect(existsSync(join(dir, "spaces", `${first.person.spaceId}.sqlite`))).toBe(false);
    spaces.closeAll();

    // Действующая сессия и ключ сборщика попали в hub, просроченные/отозванные — нет.
    expect(getHubSession(hub, "session-active", NOW)).toMatchObject({
      id: "session-active",
      sub: OWNER,
      name: "Илья",
    });
    expect(getHubSession(hub, "session-expired", NOW)).toBeNull();
    expect(findBuilderKeySpace(hub, "builder-hash-active")?.spaceId).toBe(first.person.spaceId);
    expect(findBuilderKeySpace(hub, "builder-hash-revoked")).toBeNull();
    expect(getPersonBySub(hub, OWNER)?.spaceId).toBe(first.person.spaceId);

    const before = snapshotHub(hub);
    hub.close();
    legacy.close();

    // Повторный запуск после переоткрытия файлов: тот же человек/пространство, ни одной новой строки.
    const legacyAgain = openDb(legacyPath);
    hub = openHubDb(hubPath);
    const second = bootstrapOwnerSpace({
      hub,
      legacyDb: legacyAgain,
      ownerSub: OWNER,
      now: NOW,
    });
    expect(second).toMatchObject({
      createdPerson: false,
      copiedSessions: 0,
      copiedBuilderKeys: 0,
    });
    expect(second.person).toEqual(first.person);
    expect(snapshotHub(hub)).toEqual(before);
    hub.close();
    legacyAgain.close();
  });

  it("bootstrap без PULT_OWNER_SUB отклоняется и ничего не пишет в hub", () => {
    const dir = tempDir();
    const legacy = openDb(join(dir, "pult.sqlite"));
    const hub = openHubDb(hubDbPath(join(dir, "pult.sqlite")));
    expect(() => bootstrapOwnerSpace({ hub, legacyDb: legacy, ownerSub: "  ", now: NOW })).toThrow(
      /PULT_OWNER_SUB/,
    );
    expect(snapshotHub(hub)).toEqual({
      people: [],
      sessions: [],
      invitations: [],
      mcp_keys: [],
      builder_key_spaces: [],
    });
    hub.close();
    legacy.close();
  });

  it("обрыв посередине bootstrap откатывает все записи hub, следующий запуск доводит до конца без дублей", () => {
    const dir = tempDir();
    const legacyPath = join(dir, "pult.sqlite");
    const legacy = openDb(legacyPath);
    seedLegacyDb(legacy);
    const hub = openHubDb(hubDbPath(legacyPath));

    hub.raw.exec(`
      CREATE TRIGGER fail_builder_pointer BEFORE INSERT ON builder_key_spaces
      BEGIN SELECT RAISE(ABORT, 'boom'); END;
    `);
    expect(() => bootstrapOwnerSpace({ hub, legacyDb: legacy, ownerSub: OWNER, now: NOW })).toThrow(
      /boom/,
    );
    expect(snapshotHub(hub)).toEqual({
      people: [],
      sessions: [],
      invitations: [],
      mcp_keys: [],
      builder_key_spaces: [],
    });

    hub.raw.exec("DROP TRIGGER fail_builder_pointer");
    const result = bootstrapOwnerSpace({ hub, legacyDb: legacy, ownerSub: OWNER, now: NOW });
    expect(result.createdPerson).toBe(true);
    expect(snapshotHub(hub)).toMatchObject({
      people: [{ sub: OWNER, space_id: result.person.spaceId }],
      sessions: [{ id: "session-active", sub: OWNER }],
      builder_key_spaces: [
        { token_hash: "builder-hash-active", space_id: result.person.spaceId },
      ],
    });
    hub.close();
    legacy.close();
  });

  it("первый импорт при обновлении с TAS-1383 не оживляет сессию, вышедшую на старой базе", async () => {
    const dir = tempDir();
    const legacyPath = join(dir, "pult.sqlite");
    const legacy = openDb(legacyPath);
    const staleKey = "old-logged-out-cookie";
    const activeKey = "still-active-cookie";
    createSession(legacy, {
      id: hashSessionKey(activeKey),
      sub: OWNER,
      name: "Илья",
      createdAt: "2026-12-20T10:00:00.000Z",
      expiresAt: "2027-01-19T10:00:00.000Z",
    });
    const hubPath = hubDbPath(legacyPath);
    const hub = openHubDb(hubPath);
    const person = createPerson(hub, {
      sub: OWNER,
      name: "Илья",
      createdAt: "2026-12-20T10:00:00.000Z",
    });
    // Как после запуска старой версии и выхода из pult.sqlite: копии обеих
    // сессий остались в hub, хотя вышедшей в старой базе уже нет.
    for (const id of [hashSessionKey(staleKey), hashSessionKey(activeKey)]) {
      createSession(hub, {
        id,
        sub: OWNER,
        name: "Илья",
        createdAt: "2026-12-20T10:00:00.000Z",
        expiresAt: "2027-01-19T10:00:00.000Z",
      });
    }

    const boot = bootstrapOwnerSpace({ hub, legacyDb: legacy, ownerSub: OWNER, now: NOW });
    expect(getHubSession(hub, hashSessionKey(staleKey), NOW)).toBeNull();
    expect(getHubSession(hub, hashSessionKey(activeKey), NOW)).not.toBeNull();
    expect(boot.copiedSessions).toBe(1);

    const config = {
      version: "0.1.0",
      webDir: join(tmpdir(), "pult-upgrade-no-web"),
      ownerSub: OWNER,
      oidcIssuer: "https://taskless.ru/api",
      oidcClientId: "tl_pult",
      oidcClientSecret: "",
      publicUrl: "http://127.0.0.1:3030",
    };
    const spaces = new Spaces({
      baseDir: dir,
      legacy: { spaceId: person.spaceId, dbPath: legacyPath },
    });
    const app = await buildApp({ db: legacy, hub, spaces, config, now: () => NOW });
    const stale = await app.inject({
      method: "GET",
      url: "/api/state",
      headers: { cookie: `pult_session=${staleKey}` },
    });
    expect(stale.statusCode).toBe(401);
    const active = await app.inject({
      method: "GET",
      url: "/api/state",
      headers: { cookie: `pult_session=${activeKey}` },
    });
    expect(active.statusCode).toBe(200);
    await app.close();
    spaces.closeAll();
    hub.close();
    legacy.close();
  });

  it("первый импорт убирает указатель ключа сборщика, отозванного на старой базе", () => {
    const dir = tempDir();
    const legacy = openDb(join(dir, "pult.sqlite"));
    seedLegacyDb(legacy);
    const hub = openHubDb(hubDbPath(join(dir, "pult.sqlite")));
    const person = createPerson(hub, {
      sub: OWNER,
      name: "Илья",
      createdAt: "2026-12-20T10:00:00.000Z",
    });
    // Указатель отозванного ключа остался в hub от старой версии bootstrap.
    bindBuilderKeySpace(hub, {
      tokenHash: "builder-hash-active",
      spaceId: person.spaceId,
      createdAt: "2026-12-01T10:00:00.000Z",
    });
    bindBuilderKeySpace(hub, {
      tokenHash: "builder-hash-revoked",
      spaceId: person.spaceId,
      createdAt: "2026-11-01T10:00:00.000Z",
    });

    const result = bootstrapOwnerSpace({ hub, legacyDb: legacy, ownerSub: OWNER, now: NOW });
    expect(findBuilderKeySpace(hub, "builder-hash-revoked")).toBeNull();
    expect(findBuilderKeySpace(hub, "builder-hash-active")?.spaceId).toBe(person.spaceId);
    expect(result.copiedBuilderKeys).toBe(1);
    hub.close();
    legacy.close();
  });

  it("перенос сессии из старой базы один раз: выход удаляет вход, перезапуск не оживляет старую cookie, ключ сборщика не возвращается", async () => {
    const dir = tempDir();
    const legacyPath = join(dir, "pult.sqlite");
    const legacy = openDb(legacyPath);
    seedLegacyDb(legacy);
    const cookieKey = "restart-cookie-key";
    createSession(legacy, {
      id: hashSessionKey(cookieKey),
      sub: OWNER,
      name: "Илья",
      createdAt: "2026-12-20T10:00:00.000Z",
      expiresAt: "2027-01-19T10:00:00.000Z",
    });
    const hubPath = hubDbPath(legacyPath);
    let hub = openHubDb(hubPath);
    const first = bootstrapOwnerSpace({ hub, legacyDb: legacy, ownerSub: OWNER, now: NOW });
    expect(first.copiedSessions).toBe(2);
    expect(findBuilderKeySpace(hub, "builder-hash-active")?.spaceId).toBe(first.person.spaceId);
    // Отозванный ключ убран из hub; при перезапуске перенос не должен вернуть его.
    hub.raw
      .prepare("DELETE FROM builder_key_spaces WHERE token_hash = ?")
      .run("builder-hash-active");

    const config = {
      version: "0.1.0",
      webDir: join(tmpdir(), "pult-restart-no-web"),
      ownerSub: OWNER,
      oidcIssuer: "https://taskless.ru/api",
      oidcClientId: "tl_pult",
      oidcClientSecret: "",
      publicUrl: "http://127.0.0.1:3030",
    };
    const cookie = `pult_session=${cookieKey}`;
    const spaces = new Spaces({
      baseDir: dir,
      legacy: { spaceId: first.person.spaceId, dbPath: legacyPath },
    });
    let app = await buildApp({ db: legacy, hub, spaces, config, now: () => NOW });
    const before = await app.inject({ method: "GET", url: "/api/state", headers: { cookie } });
    expect(before.statusCode).toBe(200);
    const logout = await app.inject({
      method: "POST",
      url: "/auth/logout",
      headers: { cookie, origin: "http://127.0.0.1:3030" },
    });
    expect(logout.statusCode).toBe(204);
    const afterLogout = await app.inject({
      method: "GET",
      url: "/api/state",
      headers: { cookie },
    });
    expect(afterLogout.statusCode).toBe(401);
    await app.close();
    spaces.closeAll();
    hub.close();

    // Перезапуск: открываем файлы заново, bootstrap снова видит старую базу.
    const legacyAgain = openDb(legacyPath);
    hub = openHubDb(hubPath);
    const second = bootstrapOwnerSpace({
      hub,
      legacyDb: legacyAgain,
      ownerSub: OWNER,
      now: NOW,
    });
    expect(second.copiedSessions).toBe(0);
    expect(second.copiedBuilderKeys).toBe(0);
    expect(findBuilderKeySpace(hub, "builder-hash-active")).toBeNull();
    expect(getHubSession(hub, hashSessionKey(cookieKey), NOW)).toBeNull();

    const spacesAgain = new Spaces({
      baseDir: dir,
      legacy: { spaceId: second.person.spaceId, dbPath: legacyPath },
    });
    app = await buildApp({ db: legacyAgain, hub, spaces: spacesAgain, config, now: () => NOW });
    const afterRestart = await app.inject({
      method: "GET",
      url: "/api/state",
      headers: { cookie },
    });
    expect(afterRestart.statusCode).toBe(401);
    await app.close();
    spacesAgain.closeAll();
    hub.close();
  });
});
