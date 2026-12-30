import { randomBytes } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import {
  connectionServiceEnabled,
  connectionServiceSchema,
  resourceSchema,
  type ConnectionService,
} from "../contract/index.js";
import { buildApp, openDb, type PultConfig } from "./app.js";
import { hashSessionKey } from "./auth.js";
import {
  readConnectionKey,
  recordConnectionPoll,
  saveConnection,
} from "./connections.repo.js";
import {
  bootstrapOwnerSpace,
  createPerson,
  hubDbPath,
  openHubDb,
} from "./hub.js";
import { getResource, upsertResource } from "./resources.repo.js";
import { parseMasterKey } from "./sealed-box.js";
import { createSession } from "./sessions.repo.js";
import { Spaces } from "./spaces.js";

const OWNER = "owner-sub";
const FRIEND = "friend-sub";
const ORIGIN = "http://127.0.0.1:3030";
const NOW = new Date("2026-11-18T10:00:00.000Z");

const closers: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

/** Выдуманные значения, свои на каждый запуск: настоящих ключей в тестах нет. */
const randomKey = (): string => `test-${randomBytes(24).toString("hex")}`;
const randomMasterKey = (): string => randomBytes(32).toString("base64");

async function withServiceDisabled<T>(
  service: ConnectionService,
  fn: () => Promise<T>,
): Promise<T> {
  const previous = connectionServiceEnabled[service];
  connectionServiceEnabled[service] = false;
  try {
    return await fn();
  } finally {
    connectionServiceEnabled[service] = previous;
  }
}

async function withServiceEnabled<T>(
  service: ConnectionService,
  fn: () => Promise<T>,
): Promise<T> {
  const previous = connectionServiceEnabled[service];
  connectionServiceEnabled[service] = true;
  try {
    return await fn();
  } finally {
    connectionServiceEnabled[service] = previous;
  }
}

function balance(id: string, kind: "balance" | "server" = "balance") {
  return resourceSchema.parse({
    id,
    kind,
    name: id,
    price: null,
    currency: null,
    period: "month",
    paidUntil: null,
    payment: "manual",
    ownership: "own",
  });
}

async function setup(options: { secretsKey?: string } = {}) {
  const secretsKey = options.secretsKey ?? randomMasterKey();
  const dir = mkdtempSync(join(tmpdir(), "pult-connections-"));
  closers.push(() => rmSync(dir, { recursive: true, force: true }));
  const legacyPath = join(dir, "pult.sqlite");
  const ownerDb = openDb(legacyPath);
  const hub = openHubDb(hubDbPath(legacyPath));
  const boot = bootstrapOwnerSpace({ hub, legacyDb: ownerDb, ownerSub: OWNER, now: NOW });
  const friend = createPerson(hub, { sub: FRIEND, name: "Друг", createdAt: NOW.toISOString() });
  const spaces = new Spaces({
    baseDir: dir,
    legacy: { spaceId: boot.person.spaceId, dbPath: legacyPath },
  });
  const friendDb = spaces.open(friend.spaceId);
  upsertResource(ownerDb, balance("owner-balance"));
  upsertResource(ownerDb, balance("owner-second"));
  upsertResource(ownerDb, balance("owner-server", "server"));
  upsertResource(friendDb, balance("friend-balance"));

  const sessionKeys = { [OWNER]: "owner-session", [FRIEND]: "friend-session" };
  for (const [sub, key] of Object.entries(sessionKeys)) {
    createSession(hub, {
      id: hashSessionKey(key),
      sub,
      name: sub,
      createdAt: new Date(NOW.getTime() - 60_000).toISOString(),
      expiresAt: new Date(NOW.getTime() + 60_000).toISOString(),
    });
  }

  let log = "";
  const stream = new Writable({
    write(chunk, _encoding, done) {
      log += String(chunk);
      done();
    },
  });
  const config: Partial<PultConfig> = {
    webDir: join(dir, "no-web"),
    ownerSub: OWNER,
    oidcIssuer: "https://taskless.ru/api",
    oidcClientId: "tl_pult",
    oidcClientSecret: "",
    publicUrl: ORIGIN,
    secretsKey,
  };
  const app = await buildApp({
    db: ownerDb,
    hub,
    spaces,
    config,
    now: () => NOW,
    logger: { stream },
  });
  await app.ready();
  closers.push(async () => {
    await app.close();
    spaces.closeAll();
    hub.close();
  });

  const call = (
    sub: typeof OWNER | typeof FRIEND,
    method: "GET" | "PUT" | "PATCH" | "DELETE",
    url: string,
    payload?: Record<string, unknown>,
  ) =>
    app.inject({
      method,
      url,
      headers: {
        cookie: `pult_session=${sessionKeys[sub]}`,
        "accept-language": "ru",
        ...(method === "GET" ? {} : { origin: ORIGIN }),
      },
      ...(payload === undefined ? {} : { payload }),
    });

  return {
    dir,
    ownerDb,
    friendDb,
    ownerSpaceId: boot.person.spaceId,
    friendSpaceId: friend.spaceId,
    box: parseMasterKey(secretsKey),
    call,
    log: () => log,
  };
}

/** Все байты всех файлов каталога: сами базы и их -wal/-shm. */
function filesContent(dir: string): Buffer {
  return Buffer.concat(
    readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => readFileSync(join(entry.parentPath, entry.name))),
  );
}

describe("server/connections: хранилище ключей сервисов", () => {
  it("сохраняет ключ зашифрованным и не отдаёт его ни в ответах, ни в файлах базы", async () => {
    const t = await setup();
    const key = randomKey();

    const saved = await t.call(OWNER, "PUT", "/api/connections/openrouter", {
      resourceId: "owner-balance",
      key,
    });
    expect(saved.statusCode).toBe(200);
    expect(saved.body).not.toContain(key);
    expect(saved.json()).toEqual({
      service: "openrouter",
      resourceId: "owner-balance",
      updatedAt: NOW.toISOString(),
      polledAt: null,
      pollResult: null,
      pollReason: null,
    });

    const state = await t.call(OWNER, "GET", "/api/connections");
    expect(state.statusCode).toBe(200);
    expect(state.body).not.toContain(key);
    expect(state.json()).toEqual({ available: true, connections: [saved.json()] });
    expect((await t.call(OWNER, "GET", "/api/state")).body).not.toContain(key);

    const bytes = filesContent(t.dir);
    for (const form of [key, Buffer.from(key).toString("base64"), Buffer.from(key).toString("hex")]) {
      expect(bytes.includes(form)).toBe(false);
    }
    expect(readConnectionKey(t.ownerDb, t.box!, t.ownerSpaceId, "openrouter")).toBe(key);
    expect(t.log()).not.toContain(key);
  });

  it("заменяет ключ на том же балансе и удаляет подключение", async () => {
    const t = await setup();
    const first = randomKey();
    const second = randomKey();
    const put = (resourceId: string, key: string) =>
      t.call(OWNER, "PUT", "/api/connections/deepseek", { resourceId, key });

    expect((await put("owner-balance", first)).statusCode).toBe(200);
    t.ownerDb.raw
      .prepare(
        "UPDATE connections SET polled_at = ?, poll_result = 'HTTP 401', poll_reason = 'unauthorized'",
      )
      .run(NOW.toISOString());
    const replaced = await put("owner-balance", second);
    expect(replaced.statusCode).toBe(200);
    expect(replaced.json()).toMatchObject({
      resourceId: "owner-balance",
      polledAt: null,
      pollResult: null,
      pollReason: null,
    });
    expect(readConnectionKey(t.ownerDb, t.box!, t.ownerSpaceId, "deepseek")).toBe(second);

    expect((await t.call(OWNER, "DELETE", "/api/connections/deepseek")).statusCode).toBe(204);
    expect(readConnectionKey(t.ownerDb, t.box!, t.ownerSpaceId, "deepseek")).toBeNull();
    expect((await t.call(OWNER, "DELETE", "/api/connections/deepseek")).statusCode).toBe(404);
  });

  it("не забирает сервис у другого баланса: service_taken; замена на том же и после удаления прежнего разрешена", async () => {
    const t = await setup();
    const first = randomKey();
    const second = randomKey();
    const put = (resourceId: string, key: string) =>
      t.call(OWNER, "PUT", "/api/connections/openrouter", { resourceId, key });

    expect((await put("owner-balance", first)).statusCode).toBe(200);
    const stolen = await put("owner-second", second);
    expect(stolen.statusCode).toBe(409);
    expect(stolen.json()).toEqual({ error: "service_taken" });
    expect(readConnectionKey(t.ownerDb, t.box!, t.ownerSpaceId, "openrouter")).toBe(first);
    const listed = await t.call(OWNER, "GET", "/api/connections");
    expect(listed.json().connections).toEqual([
      expect.objectContaining({ service: "openrouter", resourceId: "owner-balance" }),
    ]);

    // Замена ключа на том же ресурсе разрешена.
    expect((await put("owner-balance", second)).statusCode).toBe(200);
    expect(readConnectionKey(t.ownerDb, t.box!, t.ownerSpaceId, "openrouter")).toBe(second);

    // Прежний ресурс удалён — сервис можно подключить к другому балансу.
    expect((await t.call(OWNER, "DELETE", "/api/resources/owner-balance")).statusCode).toBe(204);
    const moved = await put("owner-second", randomKey());
    expect(moved.statusCode).toBe(200);
    expect(moved.json()).toMatchObject({ service: "openrouter", resourceId: "owner-second" });
  });

  it("сервис на ресурсе, который перестал быть балансом, не считается занятым", async () => {
    const t = await setup();
    const put = (resourceId: string, key: string) =>
      t.call(OWNER, "PUT", "/api/connections/openrouter", { resourceId, key });

    expect((await put("owner-balance", randomKey())).statusCode).toBe(200);
    t.ownerDb.raw.prepare("UPDATE resources SET kind = 'server' WHERE id = ?").run("owner-balance");
    const moved = await put("owner-second", randomKey());
    expect(moved.statusCode).toBe(200);
    expect(moved.json()).toMatchObject({ service: "openrouter", resourceId: "owner-second" });
  });

  it("хранит код причины опроса и отдаёт его в API без ключа", async () => {
    const t = await setup();
    const key = randomKey();
    await t.call(OWNER, "PUT", "/api/connections/openrouter", {
      resourceId: "owner-balance",
      key,
    });
    recordConnectionPoll(t.ownerDb, "openrouter", {
      polledAt: NOW.toISOString(),
      pollResult: "HTTP 401: ключ не принят",
      pollReason: "unauthorized",
    });
    const listed = await t.call(OWNER, "GET", "/api/connections");
    expect(listed.statusCode).toBe(200);
    expect(listed.body).not.toContain(key);
    expect(listed.json().connections).toEqual([
      {
        service: "openrouter",
        resourceId: "owner-balance",
        updatedAt: NOW.toISOString(),
        polledAt: NOW.toISOString(),
        pollResult: "HTTP 401: ключ не принят",
        pollReason: "unauthorized",
      },
    ]);
  });

  it("у баланса один сервис, а с удалением ресурса уходит и ключ", async () => {
    const t = await setup();
    const put = (service: string) =>
      t.call(OWNER, "PUT", `/api/connections/${service}`, {
        resourceId: "owner-balance",
        key: randomKey(),
      });
    expect((await put("openrouter")).statusCode).toBe(200);
    const taken = await put("deepseek");
    expect(taken.statusCode).toBe(409);
    expect(taken.json()).toEqual({ error: "resource_taken" });

    expect((await t.call(OWNER, "DELETE", "/api/resources/owner-balance")).statusCode).toBe(204);
    expect((await t.call(OWNER, "GET", "/api/connections")).json().connections).toEqual([]);
  });

  it("сохранение из карточки при подключении не перетирает остаток из API: принимается только расход", async () => {
    const t = await setup();
    const recordedAt = "2026-11-18T09:00:00.000Z";
    upsertResource(
      t.ownerDb,
      resourceSchema.parse({
        ...balance("owner-balance"),
        currency: "RUB",
        balance: { amount: 10, dailySpend: 2, recordedAt, source: "openrouter" },
      }),
    );
    expect(
      (
        await t.call(OWNER, "PUT", "/api/connections/openrouter", {
          resourceId: "owner-balance",
          key: randomKey(),
        })
      ).statusCode,
    ).toBe(200);

    const response = await t.call(OWNER, "PATCH", "/api/resources/owner-balance", {
      currency: "USD",
      note: "заметка из карточки",
      balance: {
        amount: 42.5,
        dailySpend: 5,
        recordedAt: NOW.toISOString(),
        source: "manual",
      },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      currency: "RUB",
      note: "заметка из карточки",
      balance: { amount: 10, dailySpend: 5, recordedAt, source: "openrouter" },
    });
    const stored = getResource(t.ownerDb, "owner-balance");
    expect(stored?.currency).toBe("RUB");
    expect(stored?.balance).toEqual({
      amount: 10,
      dailySpend: 5,
      recordedAt,
      source: "openrouter",
    });
  });

  it("защита остатка не применяется, когда ресурс перестаёт быть балансом", async () => {
    const t = await setup();
    const recordedAt = "2026-11-18T09:00:00.000Z";
    upsertResource(
      t.ownerDb,
      resourceSchema.parse({
        ...balance("owner-balance"),
        currency: "RUB",
        balance: { amount: 10, dailySpend: 2, recordedAt, source: "openrouter" },
      }),
    );
    expect(
      (
        await t.call(OWNER, "PUT", "/api/connections/openrouter", {
          resourceId: "owner-balance",
          key: randomKey(),
        })
      ).statusCode,
    ).toBe(200);

    const response = await t.call(OWNER, "PATCH", "/api/resources/owner-balance", {
      kind: "server",
      currency: "USD",
      balance: {
        amount: 42,
        dailySpend: 5,
        recordedAt: NOW.toISOString(),
        source: "manual",
      },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      kind: "server",
      currency: "USD",
      balance: {
        amount: 42,
        dailySpend: 5,
        recordedAt: NOW.toISOString(),
        source: "manual",
      },
    });
  });

  it("при подключении и пустом остатке сохранение из карточки не создаёт выдуманный баланс", async () => {
    const t = await setup();
    await t.call(OWNER, "PUT", "/api/connections/openrouter", {
      resourceId: "owner-balance",
      key: randomKey(),
    });
    const response = await t.call(OWNER, "PATCH", "/api/resources/owner-balance", {
      balance: {
        amount: 0,
        dailySpend: 5,
        recordedAt: NOW.toISOString(),
        source: "manual",
      },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().balance ?? null).toBeNull();
    expect(getResource(t.ownerDb, "owner-balance")?.balance ?? null).toBeNull();
  });

  it("чужое пространство получает 404 и не видит подключений", async () => {
    const t = await setup();
    await t.call(OWNER, "PUT", "/api/connections/openrouter", {
      resourceId: "owner-balance",
      key: randomKey(),
    });

    const foreign = await t.call(FRIEND, "PUT", "/api/connections/openrouter", {
      resourceId: "owner-balance",
      key: randomKey(),
    });
    expect(foreign.statusCode).toBe(404);
    expect((await t.call(FRIEND, "DELETE", "/api/connections/openrouter")).statusCode).toBe(404);
    expect((await t.call(FRIEND, "GET", "/api/connections")).json().connections).toEqual([]);
    expect((await t.call(OWNER, "GET", "/api/connections")).json().connections).toHaveLength(1);
  });

  it("перенесённый в другое пространство или к другому сервису шифртекст не расшифровывается", async () => {
    const t = await setup();
    const key = randomKey();
    await t.call(OWNER, "PUT", "/api/connections/openrouter", {
      resourceId: "owner-balance",
      key,
    });
    const row = t.ownerDb.raw
      .prepare("SELECT secret FROM connections WHERE service = 'openrouter'")
      .get() as { secret: string };
    const insert = (db: typeof t.ownerDb, service: string, resourceId: string) =>
      db.raw
        .prepare(
          "INSERT INTO connections (service, resource_id, secret, updated_at) VALUES (?, ?, ?, ?)",
        )
        .run(service, resourceId, row.secret, NOW.toISOString());
    insert(t.friendDb, "openrouter", "friend-balance");
    insert(t.ownerDb, "deepseek", "owner-second");

    expect(readConnectionKey(t.friendDb, t.box!, t.friendSpaceId, "openrouter")).toBeNull();
    expect(readConnectionKey(t.ownerDb, t.box!, t.ownerSpaceId, "deepseek")).toBeNull();
    expect(
      readConnectionKey(t.ownerDb, parseMasterKey(randomMasterKey())!, t.ownerSpaceId, "openrouter"),
    ).toBeNull();
    expect(readConnectionKey(t.ownerDb, t.box!, t.ownerSpaceId, "openrouter")).toBe(key);
  });

  it("испорченная запись не расшифровывается и не роняет чтение", async () => {
    const t = await setup();
    await t.call(OWNER, "PUT", "/api/connections/openrouter", {
      resourceId: "owner-balance",
      key: randomKey(),
    });
    const read = () => readConnectionKey(t.ownerDb, t.box!, t.ownerSpaceId, "openrouter");
    const set = (secret: string) =>
      t.ownerDb.raw.prepare("UPDATE connections SET secret = ?").run(secret);
    const { secret } = t.ownerDb.raw.prepare("SELECT secret FROM connections").get() as {
      secret: string;
    };
    const [version, iv, tag, data] = secret.split(".") as [string, string, string, string];

    // Обрезанная метка подлинности не должна приниматься.
    const shortTag = Buffer.from(tag, "base64").subarray(0, 4).toString("base64");
    for (const broken of [`${version}.${iv}.${shortTag}.${data}`, "", "v9.a.b.c", "мусор"]) {
      set(broken);
      expect(read()).toBeNull();
    }
  });

  it("принимает Timeweb третьим сервисом и хранит его ключ зашифрованным", async () => {
    const t = await setup();
    const key = randomKey();
    const saved = await t.call(OWNER, "PUT", "/api/connections/timeweb", {
      resourceId: "owner-balance",
      key,
    });
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toMatchObject({
      service: "timeweb",
      resourceId: "owner-balance",
      polledAt: null,
      pollResult: null,
      pollReason: null,
    });
    expect(saved.body).not.toContain(key);
    expect(readConnectionKey(t.ownerDb, t.box!, t.ownerSpaceId, "timeweb")).toBe(key);
    expect((await t.call(OWNER, "GET", "/api/connections")).json().connections).toEqual([
      saved.json(),
    ]);
  });

  it("неизвестный сервис, не баланс и неверное тело отклоняются без эха ключа", async () => {
    const t = await setup();
    const key = randomKey();
    const put = (service: string, body: Record<string, unknown>) =>
      t.call(OWNER, "PUT", `/api/connections/${service}`, body);

    for (const service of ["example", "constructor", "__proto__"]) {
      expect((await put(service, { resourceId: "owner-balance", key })).statusCode).toBe(404);
    }
    expect((await put("openrouter", { resourceId: "no-such", key })).statusCode).toBe(404);
    const server = await put("openrouter", { resourceId: "owner-server", key });
    expect(server.statusCode).toBe(400);
    expect(server.json()).toEqual({ error: "not_balance" });
    for (const bad of [`${key}\nx: y`, `${key} ${key}`, "", key.repeat(20)]) {
      const response = await put("openrouter", { resourceId: "owner-balance", key: bad });
      expect(response.statusCode).toBe(400);
      expect(response.body).not.toContain(key);
    }
    // Адрес сервиса зашит в коде: лишние поля не принимаются.
    const extra = await put("openrouter", {
      resourceId: "owner-balance",
      key,
      baseUrl: "https://example.com",
    });
    expect(extra.statusCode).toBe(400);
    expect((await t.call(OWNER, "GET", "/api/connections")).json().connections).toEqual([]);
  });

  it("выключенный сервис с сохранённым подключением: PUT нельзя, GET его не отдаёт, DELETE и ручной баланс работают", async () => {
    await withServiceDisabled("deepgram", async () => {
      const t = await setup();
      const key = randomKey();
      const enabledKey = randomKey();
      const savedDisabledKey = randomKey();
      // Непустая база: включённое подключение OpenRouter и сохранённая запись
      // выключенного Deepgram на другом балансе.
      expect(
        (
          await t.call(OWNER, "PUT", "/api/connections/openrouter", {
            resourceId: "owner-balance",
            key: enabledKey,
          })
        ).statusCode,
      ).toBe(200);
      saveConnection(t.ownerDb, {
        secretsKey: t.box!,
        spaceId: t.ownerSpaceId,
        service: "deepgram",
        resourceId: "owner-second",
        key: savedDisabledKey,
        now: NOW,
      });

      for (const service of connectionServiceSchema.options) {
        await withServiceDisabled(service, async () => {
          const put = await t.call(OWNER, "PUT", `/api/connections/${service}`, {
            resourceId: "owner-second",
            key,
          });
          expect(put.statusCode).toBe(404);
          expect(put.body).not.toContain(key);
        });
      }

      const list = await t.call(OWNER, "GET", "/api/connections");
      expect(list.statusCode).toBe(200);
      expect(list.json().connections).toEqual([
        expect.objectContaining({ service: "openrouter", resourceId: "owner-balance" }),
      ]);
      expect(list.json().connections).toHaveLength(1);

      // Выключенное подключение не блокирует ручной ввод остатка и валюты.
      const patch = await t.call(OWNER, "PATCH", "/api/resources/owner-second", {
        currency: "USD",
        balance: {
          amount: 77,
          dailySpend: 4,
          recordedAt: NOW.toISOString(),
          source: "manual",
        },
      });
      expect(patch.statusCode).toBe(200);
      expect(patch.json()).toMatchObject({
        currency: "USD",
        balance: { amount: 77, dailySpend: 4, source: "manual" },
      });

      // Известный выключенный сервис удаляется по DELETE, как и раньше.
      expect((await t.call(OWNER, "DELETE", "/api/connections/deepgram")).statusCode).toBe(204);
      expect(readConnectionKey(t.ownerDb, t.box!, t.ownerSpaceId, "deepgram")).toBeNull();
      expect((await t.call(OWNER, "DELETE", "/api/connections/deepgram")).statusCode).toBe(404);
      expect((await t.call(OWNER, "DELETE", "/api/connections/unknown")).statusCode).toBe(404);
      expect(readConnectionKey(t.ownerDb, t.box!, t.ownerSpaceId, "openrouter")).toBe(enabledKey);
    });
  });

  it("ключ не попадает в журнал и в ответ при сбое записи", async () => {
    const t = await setup();
    const key = randomKey();
    t.ownerDb.raw.exec(
      "CREATE TRIGGER fail_connections BEFORE INSERT ON connections BEGIN SELECT RAISE(ABORT, 'сбой записи'); END",
    );
    const response = await t.call(OWNER, "PUT", "/api/connections/openrouter", {
      resourceId: "owner-balance",
      key,
    });
    expect(response.statusCode).toBe(500);
    expect(response.body).not.toContain(key);
    expect(t.log()).toContain("сбой записи");
    expect(t.log()).not.toContain(key);
  });

  it("без главного ключа Пульт стартует, а сохранение даёт понятную ошибку", async () => {
    const t = await setup({ secretsKey: "" });
    const key = randomKey();

    const response = await t.call(OWNER, "PUT", "/api/connections/openrouter", {
      resourceId: "owner-balance",
      key,
    });
    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({
      error: "secrets_unavailable",
      message: "Хранение ключей выключено: на сервере не задан главный ключ PULT_SECRETS_KEY.",
    });
    expect(response.body).not.toContain(key);
    expect((await t.call(OWNER, "GET", "/api/connections")).json()).toEqual({
      available: false,
      connections: [],
    });
  });

  it("принимает главный ключ в base64 и hex, а неверный отвергает, не показывая его", () => {
    const raw = randomBytes(32);
    expect(parseMasterKey(raw.toString("base64"))).toEqual(raw);
    expect(parseMasterKey(raw.toString("hex"))).toEqual(raw);
    expect(parseMasterKey("")).toBeNull();
    for (const bad of [randomBytes(16).toString("base64"), randomKey()]) {
      let message = "";
      try {
        parseMasterKey(bad);
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).toContain("PULT_SECRETS_KEY");
      expect(message).not.toContain(bad);
    }
  });

  it("DataImpulse: логин и пароль шифруются, логин обрезается по __ и наружу не отдаётся", async () => {
    const t = await setup();
    const loginBase = `proxy-${randomBytes(8).toString("hex")}`;
    const login = `${loginBase}__country-de`;
    const password = `pass-${randomBytes(8).toString("hex")}`;

    const saved = await t.call(OWNER, "PUT", "/api/connections/dataimpulse", {
      resourceId: "owner-balance",
      login,
      password,
    });
    expect(saved.statusCode).toBe(200);
    expect(saved.body).not.toContain(loginBase);
    expect(saved.body).not.toContain(password);
    expect(saved.json()).toEqual({
      service: "dataimpulse",
      resourceId: "owner-balance",
      updatedAt: NOW.toISOString(),
      polledAt: null,
      pollResult: null,
      pollReason: null,
    });
    expect(readConnectionKey(t.ownerDb, t.box!, t.ownerSpaceId, "dataimpulse")).toBe(
      JSON.stringify({ login: loginBase, password }),
    );
    expect((await t.call(OWNER, "GET", "/api/state")).body).not.toContain(password);
    expect((await t.call(OWNER, "GET", "/api/connections")).body).not.toContain(password);
    const bytes = filesContent(t.dir);
    for (const secret of [
      loginBase,
      password,
      Buffer.from(password).toString("base64"),
      Buffer.from(password).toString("hex"),
    ]) {
      expect(bytes.includes(secret), secret).toBe(false);
    }
    expect(t.log()).not.toContain(password);

    const keyOnly = await t.call(OWNER, "PUT", "/api/connections/dataimpulse", {
      resourceId: "owner-balance",
      key: randomKey(),
    });
    expect(keyOnly.statusCode).toBe(400);
    expect(keyOnly.body).not.toContain(password);
    const emptyLogin = await t.call(OWNER, "PUT", "/api/connections/dataimpulse", {
      resourceId: "owner-balance",
      login: "__only-tail",
      password,
    });
    expect(emptyLogin.statusCode).toBe(400);
    const colonLogin = await t.call(OWNER, "PUT", "/api/connections/dataimpulse", {
      resourceId: "owner-balance",
      login: "proxy:user__country-de",
      password,
    });
    expect(colonLogin.statusCode).toBe(400);
    expect(colonLogin.body).not.toContain(password);
  });

  it("у подключённого DataImpulse ручной расход отклоняется PATCH-ем с ошибкой, остаток остаётся", async () => {
    const t = await setup();
    const recordedAt = "2026-11-18T09:00:00.000Z";
    upsertResource(
      t.ownerDb,
      resourceSchema.parse({
        ...balance("owner-balance"),
        balance: {
          amount: 10,
          dailySpend: 2,
          recordedAt,
          source: "dataimpulse",
          unit: "GB",
        },
      }),
    );
    expect(
      (
        await t.call(OWNER, "PUT", "/api/connections/dataimpulse", {
          resourceId: "owner-balance",
          login: `proxy-${randomBytes(6).toString("hex")}__country-de`,
          password: `pass-${randomBytes(8).toString("hex")}`,
        })
      ).statusCode,
    ).toBe(200);

    const response = await t.call(OWNER, "PATCH", "/api/resources/owner-balance", {
      note: "заметка из карточки",
      balance: {
        amount: 42.5,
        dailySpend: 5,
        recordedAt: NOW.toISOString(),
        source: "manual",
      },
    });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ error: "validation" });
    const after = getResource(t.ownerDb, "owner-balance");
    expect(after?.note ?? null).toBeNull();
    expect(after?.balance).toEqual({
      amount: 10,
      dailySpend: 2,
      recordedAt,
      source: "dataimpulse",
      unit: "GB",
    });
  });

  it("UpCloud: логин и пароль шифруются и наружу не отдаются, только USD-баланс, двоеточие и key отклоняются", async () => {
    expect(connectionServiceEnabled.upcloud).toBe(false);
    await withServiceEnabled("upcloud", async () => {
      const t = await setup();
      upsertResource(
        t.ownerDb,
        resourceSchema.parse({ ...balance("usd-balance"), currency: "USD" }),
      );
      upsertResource(
        t.ownerDb,
        resourceSchema.parse({ ...balance("rub-balance"), currency: "RUB" }),
      );
      const login = `sub-${randomBytes(8).toString("hex")}__team`;
      const password = `pass-${randomBytes(8).toString("hex")}`;
      const put = (body: Record<string, unknown>, resourceId = "usd-balance") =>
        t.call(OWNER, "PUT", "/api/connections/upcloud", { resourceId, ...body });

      const notUsd = await put({ login, password }, "rub-balance");
      expect(notUsd.statusCode).toBe(400);
      expect(notUsd.json()).toEqual({ error: "not_usd" });
      expect(notUsd.body).not.toContain(login);
      expect(notUsd.body).not.toContain(password);
      expect((await t.call(OWNER, "GET", "/api/connections")).json().connections).toEqual([]);

      const saved = await put({ login, password });
      expect(saved.statusCode).toBe(200);
      expect(saved.body).not.toContain(login);
      expect(saved.body).not.toContain(password);
      expect(saved.json()).toEqual({
        service: "upcloud",
        resourceId: "usd-balance",
        updatedAt: NOW.toISOString(),
        polledAt: null,
        pollResult: null,
        pollReason: null,
      });
      expect(readConnectionKey(t.ownerDb, t.box!, t.ownerSpaceId, "upcloud")).toBe(
        JSON.stringify({ login, password }),
      );
      expect((await t.call(OWNER, "GET", "/api/state")).body).not.toContain(password);
      expect((await t.call(OWNER, "GET", "/api/connections")).body).not.toContain(password);
      const bytes = filesContent(t.dir);
      for (const secret of [
        login,
        password,
        Buffer.from(password).toString("base64"),
        Buffer.from(password).toString("hex"),
      ]) {
        expect(bytes.includes(secret), secret).toBe(false);
      }
      expect(t.log()).not.toContain(password);

      const keyOnly = await put({ key: randomKey() });
      expect(keyOnly.statusCode).toBe(400);
      const colonLogin = await put({ login: "sub:user", password });
      expect(colonLogin.statusCode).toBe(400);
      expect(colonLogin.body).not.toContain(password);
      const badPassword = await put({ login, password: "bad pass" });
      expect(badPassword.statusCode).toBe(400);
    });
  });

  it("у подключённого Timeweb ручной расход не принимается PATCH-ем: остаток и расход из API остаются", async () => {
    const t = await setup();
    const recordedAt = "2026-11-18T09:00:00.000Z";
    upsertResource(
      t.ownerDb,
      resourceSchema.parse({
        ...balance("owner-balance"),
        currency: "RUB",
        balance: { amount: 10, dailySpend: 2, recordedAt, source: "timeweb" },
      }),
    );
    expect(
      (
        await t.call(OWNER, "PUT", "/api/connections/timeweb", {
          resourceId: "owner-balance",
          key: randomKey(),
        })
      ).statusCode,
    ).toBe(200);

    const response = await t.call(OWNER, "PATCH", "/api/resources/owner-balance", {
      note: "заметка из карточки",
      balance: {
        amount: 42.5,
        dailySpend: 5,
        recordedAt: NOW.toISOString(),
        source: "manual",
      },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      note: "заметка из карточки",
      balance: { amount: 10, dailySpend: 2, recordedAt, source: "timeweb" },
    });
    expect(getResource(t.ownerDb, "owner-balance")?.balance).toEqual({
      amount: 10,
      dailySpend: 2,
      recordedAt,
      source: "timeweb",
    });
  });
  it("mobileproxy выключен по умолчанию: ключ к подписке не принимается", async () => {
    expect(connectionServiceEnabled.mobileproxy).toBe(false);
    const t = await setup();
    upsertResource(
      t.ownerDb,
      resourceSchema.parse({
        ...balance("owner-sub", "balance"),
        kind: "subscription",
        price: 100,
        currency: "RUB",
        paidUntil: "2026-12-15",
      }),
    );
    const response = await t.call(OWNER, "PUT", "/api/connections/mobileproxy", {
      resourceId: "owner-sub",
      key: randomKey(),
    });
    expect(response.statusCode).toBe(404);
    expect(response.body).not.toContain("test-");
  });

  it("apify выключен по умолчанию: ключ к подписке не принимается", async () => {
    expect(connectionServiceEnabled.apify).toBe(false);
    const t = await setup();
    upsertResource(
      t.ownerDb,
      resourceSchema.parse({
        ...balance("owner-sub", "balance"),
        kind: "subscription",
        price: 100,
        currency: "RUB",
        paidUntil: "2026-12-15",
      }),
    );
    const response = await t.call(OWNER, "PUT", "/api/connections/apify", {
      resourceId: "owner-sub",
      key: randomKey(),
    });
    expect(response.statusCode).toBe(404);
    expect(response.body).not.toContain("test-");
  });

  it("mobileproxy подключается к подписке; ручная правка срока при подключении отклоняется, после отключения снова можно", async () => {
    await withServiceEnabled("mobileproxy", async () => {
      const t = await setup();
      upsertResource(
        t.ownerDb,
        resourceSchema.parse({
          ...balance("owner-sub", "balance"),
          kind: "subscription",
          price: 100,
          currency: "RUB",
          paidUntil: "2026-12-15",
        }),
      );
      const key = randomKey();
      const saved = await t.call(OWNER, "PUT", "/api/connections/mobileproxy", {
        resourceId: "owner-sub",
        key,
      });
      expect(saved.statusCode).toBe(200);
      expect(saved.json()).toMatchObject({ service: "mobileproxy", resourceId: "owner-sub" });
      expect(saved.body).not.toContain(key);

      // Сервис без срока к подписке не подключается.
      const unsupported = await t.call(OWNER, "PUT", "/api/connections/openrouter", {
        resourceId: "owner-sub",
        key: randomKey(),
      });
      expect(unsupported.statusCode).toBe(400);

      // Подключение живо: ручная правка срока отклоняется, остальные поля меняются.
      const rejected = await t.call(OWNER, "PATCH", "/api/resources/owner-sub", {
        paidUntil: "2027-01-01",
      });
      expect(rejected.statusCode).toBe(400);
      expect(rejected.json()).toMatchObject({ error: "validation" });
      expect(getResource(t.ownerDb, "owner-sub")?.paidUntil).toBe("2026-12-15");

      const note = await t.call(OWNER, "PATCH", "/api/resources/owner-sub", {
        note: "заметка",
        paidUntil: "2026-12-15",
      });
      expect(note.statusCode).toBe(200);
      expect(note.json()).toMatchObject({ note: "заметка", paidUntil: "2026-12-15" });

      // Второй ресурс не забирает сервис, пока первый жив.
      upsertResource(
        t.ownerDb,
        resourceSchema.parse({
          ...balance("owner-sub-2", "balance"),
          kind: "subscription",
          name: "owner-sub-2",
          price: 100,
          currency: "RUB",
          paidUntil: "2026-12-15",
        }),
      );
      const stolen = await t.call(OWNER, "PUT", "/api/connections/mobileproxy", {
        resourceId: "owner-sub-2",
        key: randomKey(),
      });
      expect(stolen.statusCode).toBe(409);
      expect(stolen.json()).toEqual({ error: "service_taken" });

      expect((await t.call(OWNER, "DELETE", "/api/connections/mobileproxy")).statusCode).toBe(204);
      const edited = await t.call(OWNER, "PATCH", "/api/resources/owner-sub", {
        paidUntil: "2027-01-01",
      });
      expect(edited.statusCode).toBe(200);
      expect(getResource(t.ownerDb, "owner-sub")?.paidUntil).toBe("2027-01-01");
    });
  });

  it("anymodel: только USD-баланс, курс 0.05 по умолчанию, неверный курс отклоняется, курс меняется без ключа", async () => {
    const t = await setup();
    upsertResource(
      t.ownerDb,
      resourceSchema.parse({ ...balance("usd-balance"), currency: "USD" }),
    );
    upsertResource(
      t.ownerDb,
      resourceSchema.parse({ ...balance("rub-balance"), currency: "RUB" }),
    );
    const key = randomKey();
    const put = (body: Record<string, unknown>) =>
      t.call(OWNER, "PUT", "/api/connections/anymodel", body);

    const notUsd = await put({ resourceId: "rub-balance", key });
    expect(notUsd.statusCode).toBe(400);
    expect(notUsd.json()).toEqual({ error: "not_usd" });
    expect(notUsd.body).not.toContain(key);
    expect((await t.call(OWNER, "GET", "/api/connections")).json().connections).toEqual([]);

    for (const bad of [0, -0.1, "0.1", null, true]) {
      const response = await put({ resourceId: "usd-balance", key, rate: bad });
      expect(response.statusCode, String(bad)).toBe(400);
      expect(response.body).not.toContain(key);
    }
    const withoutKey = await put({ resourceId: "usd-balance" });
    expect(withoutKey.statusCode).toBe(400);

    const saved = await put({ resourceId: "usd-balance", key });
    expect(saved.statusCode).toBe(200);
    expect(saved.body).not.toContain(key);
    expect(saved.json()).toMatchObject({
      service: "anymodel",
      resourceId: "usd-balance",
      rate: 0.05,
    });
    expect(saved.json()).not.toHaveProperty("key");
    expect(readConnectionKey(t.ownerDb, t.box!, t.ownerSpaceId, "anymodel")).toBe(key);
    const bytes = filesContent(t.dir);
    for (const form of [key, Buffer.from(key).toString("base64"), Buffer.from(key).toString("hex")]) {
      expect(bytes.includes(form)).toBe(false);
    }

    for (const bad of [0, -1, "0.1", null, false]) {
      const response = await put({ resourceId: "usd-balance", rate: bad });
      expect(response.statusCode, String(bad)).toBe(400);
      expect(response.body).not.toContain(key);
    }

    const updated = await put({ resourceId: "usd-balance", rate: 0.1 });
    expect(updated.statusCode).toBe(200);
    expect(updated.body).not.toContain(key);
    expect(updated.json()).toMatchObject({
      service: "anymodel",
      resourceId: "usd-balance",
      rate: 0.1,
    });
    expect(updated.json()).not.toHaveProperty("key");
    expect(readConnectionKey(t.ownerDb, t.box!, t.ownerSpaceId, "anymodel")).toBe(key);
    expect((await t.call(OWNER, "GET", "/api/connections")).json().connections).toEqual([
      updated.json(),
    ]);
  });

});
