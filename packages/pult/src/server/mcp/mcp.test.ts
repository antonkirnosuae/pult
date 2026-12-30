import { randomBytes } from "node:crypto";
import { Writable } from "node:stream";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { FastifyInstance } from "fastify";
import {
  connectionServiceEnabled,
  resourceSchema,
  type ConnectionService,
  type Resource,
} from "../../contract/index.js";
import { buildApp, type PultConfig } from "../app.js";
import { hashSessionKey } from "../auth.js";
import { saveConnection } from "../connections.repo.js";
import { openDb, type PultDb } from "../db.js";
import { parseMasterKey } from "../sealed-box.js";
import {
  bootstrapOwnerSpace,
  createPerson,
  hubDbPath,
  openHubDb,
  type HubDb,
  type Person,
} from "../hub.js";
import { authenticateBuilderKey } from "../ingest.js";
import { markPultAlive } from "../outages.js";
import { listProjects, upsertProject } from "../projects.repo.js";
import { getResource, listResources, upsertResource } from "../resources.repo.js";
import { createSession } from "../sessions.repo.js";
import { Spaces } from "../spaces.js";
import { insertMeasurement, listIncidents } from "../telemetry.repo.js";

const OWNER = "owner-sub";
const FRIEND = "friend-sub";
const ORIGIN = "http://127.0.0.1:3030";
const NOW = new Date("2026-11-18T10:00:00.000Z");
const DAY_MS = 86_400_000;

const AUTH: Partial<PultConfig> = {
  version: "0.1.0",
  webDir: join(tmpdir(), "pult-mcp-no-web"),
  ownerSub: OWNER,
  oidcIssuer: "https://taskless.ru/api",
  oidcClientId: "tl_pult",
  oidcClientSecret: "",
  publicUrl: ORIGIN,
};

const dirs: string[] = [];
const closers: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function serverResource(id: string, name = id, overrides: Partial<Resource> = {}): Resource {
  return resourceSchema.parse({
    id,
    kind: "server",
    name,
    price: null,
    currency: null,
    period: "month",
    paidUntil: "2026-12-01",
    payment: "manual",
    ownership: "own",
    ...overrides,
  });
}

function domainResource(id: string, name = id): Resource {
  return resourceSchema.parse({
    id,
    kind: "domain",
    name,
    price: null,
    currency: null,
    period: "year",
    paidUntil: "2027-11-01",
    payment: "manual",
    ownership: "own",
  });
}

function addSession(hub: HubDb, sub: string, cookieKey: string): void {
  createSession(hub, {
    id: hashSessionKey(cookieKey),
    sub,
    name: sub,
    createdAt: new Date(NOW.getTime() - 60_000).toISOString(),
    expiresAt: new Date(NOW.getTime() + 30 * DAY_MS).toISOString(),
  });
}

type World = {
  dir: string;
  ownerDb: PultDb;
  hub: HubDb;
  spaces: Spaces;
  owner: Person;
  friend: Person;
  friendDb: PultDb;
};

function setupWorld(): World {
  const dir = mkdtempSync(join(tmpdir(), "pult-mcp-"));
  dirs.push(dir);
  const legacyPath = join(dir, "pult.sqlite");
  const ownerDb = openDb(legacyPath);
  const hub = openHubDb(hubDbPath(legacyPath));
  const boot = bootstrapOwnerSpace({
    hub,
    legacyDb: ownerDb,
    ownerSub: OWNER,
    now: NOW,
  });
  const friend = createPerson(hub, {
    sub: FRIEND,
    name: "Друг",
    createdAt: NOW.toISOString(),
  });
  const spaces = new Spaces({
    baseDir: dir,
    legacy: { spaceId: boot.person.spaceId, dbPath: legacyPath },
  });
  const friendDb = spaces.open(friend.spaceId);
  addSession(hub, OWNER, "cookie-owner");
  addSession(hub, FRIEND, "cookie-friend");
  closers.push(() => {
    spaces.closeAll();
    hub.close();
    ownerDb.close();
  });
  return { dir, ownerDb, hub, spaces, owner: boot.person, friend, friendDb };
}

async function makeApp(
  world: World,
  options: {
    logger?: { level?: string; stream?: NodeJS.WritableStream };
    track?: boolean;
  } = {},
): Promise<FastifyInstance> {
  const app = await buildApp({
    db: world.ownerDb,
    hub: world.hub,
    spaces: world.spaces,
    config: AUTH,
    now: () => NOW,
    ...(options.logger ? { logger: options.logger } : {}),
  });
  await app.ready();
  if (options.track !== false) {
    closers.push(async () => {
      await app.close();
    });
  }
  return app;
}

function cookie(key: string): Record<string, string> {
  return { cookie: `pult_session=${key}`, origin: ORIGIN };
}

async function createKey(
  app: FastifyInstance,
  cookieKey: string,
  body: { name: string; access: "read" | "write" },
) {
  return app.inject({
    method: "POST",
    url: "/api/mcp-keys",
    headers: cookie(cookieKey),
    payload: body,
  });
}

async function createKeyToken(
  app: FastifyInstance,
  cookieKey: string,
  access: "read" | "write" = "write",
  name = "Ключ",
): Promise<string> {
  const response = await createKey(app, cookieKey, { name, access });
  expect(response.statusCode).toBe(201);
  return (response.json() as { token: string }).token;
}

async function connectClient(
  app: FastifyInstance,
  token: string,
): Promise<{ client: Client; transport: StreamableHTTPClientTransport }> {
  if (!app.server.listening) await app.listen({ host: "127.0.0.1", port: 0 });
  const address = app.server.address();
  if (!address || typeof address === "string") throw new Error("app не слушает порт");
  const base = `http://127.0.0.1:${address.port}`;
  const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  const client = new Client({ name: "pult-test", version: "1.0.0" });
  await client.connect(transport);
  return { client, transport };
}

function toolContent(result: unknown): Array<{ type?: string; text?: string }> {
  const content = (result as { content?: unknown }).content;
  return Array.isArray(content) ? (content as Array<{ type?: string; text?: string }>) : [];
}

function toolText(result: unknown): string {
  return toolContent(result)
    .filter((item) => item.type === "text" && typeof item.text === "string")
    .map((item) => item.text!)
    .join("\n");
}

function toolJson<T = Record<string, any>>(result: unknown): T {
  return JSON.parse(toolText(result)) as T;
}

async function mcpPost(
  app: FastifyInstance,
  token: string,
  body: unknown,
  headers: Record<string, string> = {},
) {
  return app.inject({
    method: "POST",
    url: "/mcp",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...headers,
    },
    payload: JSON.stringify(body),
  });
}

let nextRpcId = 1;

async function callTool(
  app: FastifyInstance,
  token: string,
  name: string,
  args: Record<string, unknown> = {},
): Promise<{ content: Array<{ type: string; text?: string }>; isError?: boolean }> {
  const response = await mcpPost(app, token, {
    jsonrpc: "2.0",
    id: nextRpcId++,
    method: "tools/call",
    params: { name, arguments: args },
  });
  expect(response.statusCode).toBe(200);
  const body = response.json() as {
    result: { content: Array<{ type: string; text?: string }>; isError?: boolean };
  };
  return body.result;
}

async function listToolsViaRpc(
  app: FastifyInstance,
  token: string,
): Promise<Array<{ name: string; description: string }>> {
  const response = await mcpPost(app, token, {
    jsonrpc: "2.0",
    id: nextRpcId++,
    method: "tools/list",
    params: {},
  });
  expect(response.statusCode).toBe(200);
  const body = response.json() as { result: { tools: Array<{ name: string; description: string }> } };
  return body.result.tools;
}

describe("server/mcp: клиент, инструменты и ключи", () => {
  it("критерий 1: клиент SDK подключается, видит инструменты, создаёт сервер и получает его в pult_upcoming", async () => {
    const world = setupWorld();
    const app = await makeApp(world);
    const token = await createKeyToken(app, "cookie-owner", "write");
    const { client, transport } = await connectClient(app, token);

    try {
      const listed = await client.listTools();
      expect(listed.tools.map((tool) => tool.name).sort()).toEqual(
        [
          "pult_list_resources",
          "pult_mark_paid",
          "pult_save_project",
          "pult_save_resource",
          "pult_server_install_command",
          "pult_server_load",
          "pult_summary",
          "pult_upcoming",
        ].sort(),
      );
      const descriptions = listed.tools.map((tool) => tool.description).join("\n");
      expect(descriptions).toContain("не выдумывай");
      expect(descriptions).toContain("Пароли и токены в заметки не пиши");
      expect(
        listed.tools.find((tool) => tool.name === "pult_server_install_command")?.description,
      ).toContain("прежний ключ сервера перестанет работать");

      const created = await client.callTool({
        name: "pult_save_resource",
        arguments: {
          kind: "server",
          name: "FirstVDS",
          price: 2989,
          currency: "RUB",
          period: "month",
          paidUntil: "2026-12-01",
          payment: "manual",
        },
      });
      expect(created.isError).toBeFalsy();
      const saved = toolJson<{ resource: Resource }>(created);
      expect(saved.resource).toMatchObject({
        kind: "server",
        name: "FirstVDS",
        paidUntil: "2026-12-01",
      });

      const upcoming = await client.callTool({
        name: "pult_upcoming",
        arguments: { days: 30 },
      });
      expect(upcoming.isError).toBeFalsy();
      const upcomingBody = toolJson<{
        days: number;
        payments: Array<{ resourceId: string; name: string; date: string }>;
      }>(upcoming);
      expect(upcomingBody.days).toBe(30);
      expect(upcomingBody.payments).toContainEqual(
        expect.objectContaining({
          resourceId: saved.resource.id,
          name: "FirstVDS",
          date: "2026-12-01",
        }),
      );

      // Повторное создание с тем же именем и видом не плодит дубль.
      const repeated = await client.callTool({
        name: "pult_save_resource",
        arguments: { kind: "server", name: "FirstVDS", note: "повтор" },
      });
      expect(repeated.isError).toBeFalsy();
      expect(listResources(world.ownerDb)).toHaveLength(1);
      expect(getResource(world.ownerDb, saved.resource.id)?.note).toBe("повтор");

      const project = await client.callTool({
        name: "pult_save_project",
        arguments: { name: "Рой" },
      });
      expect(project.isError).toBeFalsy();
      await client.callTool({ name: "pult_save_project", arguments: { name: "Рой" } });
      expect(listProjects(world.ownerDb)).toHaveLength(1);

      const listedResources = await client.callTool({
        name: "pult_list_resources",
        arguments: { kind: "server" },
      });
      expect(toolJson<{ count: number }>(listedResources).count).toBe(1);

      const summary = await client.callTool({ name: "pult_summary", arguments: {} });
      expect(toolJson<{ resources: number; servers: number }>(summary)).toMatchObject({
        resources: 1,
        servers: 1,
      });

      const load = await client.callTool({
        name: "pult_server_load",
        arguments: { id: saved.resource.id, range: "day" },
      });
      expect(toolJson<{ servers: Record<string, unknown[]> }>(load).servers[saved.resource.id]).toEqual(
        [],
      );

      const paid = await client.callTool({
        name: "pult_mark_paid",
        arguments: { id: saved.resource.id, expectedPaidUntil: "2026-12-01" },
      });
      expect(paid.isError).toBeFalsy();
      expect(toolJson<{ resource: Resource }>(paid).resource.paidUntil).toBe("2027-01-01");

      const install = await client.callTool({
        name: "pult_server_install_command",
        arguments: { id: saved.resource.id },
      });
      expect(install.isError).toBeFalsy();
      const issued = toolJson<{ installCommand: string; token: string; warning: string }>(install);
      expect(issued.installCommand).toContain(`${ORIGIN}/probe/pult-probe.sh`);
      expect(issued.warning.toLowerCase()).toContain("прежний ключ сервера перестанет работать");
      expect(authenticateBuilderKey(world.ownerDb, issued.token)).not.toBeNull();

      const secondInstall = await client.callTool({
        name: "pult_server_install_command",
        arguments: { id: saved.resource.id },
      });
      const issuedAgain = toolJson<{ token: string }>(secondInstall);
      expect(authenticateBuilderKey(world.ownerDb, issued.token)).toBeNull();
      expect(authenticateBuilderKey(world.ownerDb, issuedAgain.token)).not.toBeNull();
    } finally {
      await client.close();
      await transport.close().catch(() => {});
    }
  });

  it("критерий 2: чужой id у каждого инструмента даёт «не найдено», read-ключ не видит и не вызывает запись", async () => {
    const world = setupWorld();
    upsertResource(world.ownerDb, serverResource("owner-srv", "Сервер владельца"));
    upsertProject(world.ownerDb, { id: "owner-proj", name: "Проект владельца", order: 0 });
    const app = await makeApp(world);
    const friendToken = await createKeyToken(app, "cookie-friend", "write");

    const { client, transport } = await connectClient(app, friendToken);
    try {
      for (const [name, args] of [
        ["pult_save_resource", { id: "owner-srv", note: "чужое" }],
        ["pult_save_project", { id: "owner-proj", name: "чужое" }],
        ["pult_mark_paid", { id: "owner-srv", expectedPaidUntil: "2026-12-01" }],
        ["pult_server_install_command", { id: "owner-srv" }],
        ["pult_server_load", { id: "owner-srv" }],
      ] as const) {
        const result = await client.callTool({ name, arguments: args });
        expect(result.isError, name).toBe(true);
        expect(toolText(result), name).toContain("не найдено");
      }
      expect(getResource(world.ownerDb, "owner-srv")?.note).not.toBe("чужое");
      expect(listProjects(world.ownerDb)[0]?.name).toBe("Проект владельца");
    } finally {
      await client.close();
      await transport.close().catch(() => {});
    }

    const readToken = await createKeyToken(app, "cookie-owner", "read");
    const readClient = await connectClient(app, readToken);
    try {
      const readTools = await readClient.client.listTools();
      expect(readTools.tools.map((tool) => tool.name).sort()).toEqual(
        ["pult_list_resources", "pult_server_load", "pult_summary", "pult_upcoming"].sort(),
      );
      for (const writeTool of [
        "pult_save_resource",
        "pult_save_project",
        "pult_mark_paid",
        "pult_server_install_command",
      ]) {
        const result = await readClient.client.callTool({
          name: writeTool,
          arguments: { id: "owner-srv" },
        });
        expect(result.isError, writeTool).toBe(true);
        expect(toolText(result), writeTool).toMatch(/отказано|чтение/i);
      }
      expect(listResources(world.ownerDb)).toHaveLength(1);
      expect(listProjects(world.ownerDb)).toHaveLength(1);
    } finally {
      await readClient.client.close();
      await readClient.transport.close().catch(() => {});
    }
  });

  it("критерий 3: отозванный ключ, cookie вместо ключа и ключ MCP на /api/state получают 401", async () => {
    const world = setupWorld();
    const app = await makeApp(world);
    const revoked = await createKey(app, "cookie-owner", { name: "Отзову", access: "write" });
    const revokedBody = revoked.json() as { id: string; token: string };

    const deleted = await app.inject({
      method: "DELETE",
      url: `/api/mcp-keys/${revokedBody.id}`,
      headers: cookie("cookie-owner"),
    });
    expect(deleted.statusCode).toBe(204);

    const initBody = {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "t", version: "1" },
      },
    };
    const withRevoked = await mcpPost(app, revokedBody.token, initBody);
    expect(withRevoked.statusCode).toBe(401);

    const withCookie = await app.inject({
      method: "POST",
      url: "/mcp",
      headers: {
        ...cookie("cookie-owner"),
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      payload: JSON.stringify(initBody),
    });
    expect(withCookie.statusCode).toBe(401);

    const validToken = await createKeyToken(app, "cookie-owner", "write", "Живой");
    const apiWithMcpKey = await app.inject({
      method: "GET",
      url: "/api/state",
      headers: { authorization: `Bearer ${validToken}` },
    });
    expect(apiWithMcpKey.statusCode).toBe(401);
  });

  it("ключа нет в журнале: ошибка MCP не печатает Bearer-ключ", async () => {
    const world = setupWorld();
    const chunks: string[] = [];
    const stream = new Writable({
      write(chunk, _encoding, callback) {
        chunks.push(String(chunk));
        callback();
      },
    });
    const app = await makeApp(world, { logger: { level: "info", stream }, track: false });
    let token = "";
    try {
      token = await createKeyToken(app, "cookie-owner", "write", "Секретный");
      const openSpy = vi.spyOn(world.spaces, "open").mockImplementationOnce(() => {
        throw new Error("база пространства недоступна");
      });
      const response = await mcpPost(app, token, {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "t", version: "1" },
        },
      });
      openSpy.mockRestore();
      expect(response.statusCode).toBe(503);
      expect(response.body).not.toContain(token);
    } finally {
      await app.close();
    }
    const journal = chunks.join("");
    expect(journal).toContain("пространство MCP");
    expect(journal).not.toContain("pult_mcp_");
    expect(journal).not.toContain(token);
  });

  it("ключи MCP: полный ключ только при создании, предел 5, чужой ключ не отзывается", async () => {
    const world = setupWorld();
    const app = await makeApp(world);
    const created: Array<{ id: string; token: string; name: string; access: string }> = [];
    for (let index = 0; index < 5; index += 1) {
      const response = await createKey(app, "cookie-owner", {
        name: `Ключ ${index + 1}`,
        access: index % 2 === 0 ? "write" : "read",
      });
      expect(response.statusCode).toBe(201);
      created.push(response.json());
    }

    const listed = await app.inject({
      method: "GET",
      url: "/api/mcp-keys",
      headers: cookie("cookie-owner"),
    });
    expect(listed.statusCode).toBe(200);
    const keys = listed.json() as Array<Record<string, unknown>>;
    expect(keys).toHaveLength(5);
    for (const key of keys) {
      expect(key).not.toHaveProperty("token");
      expect(key).not.toHaveProperty("tokenHash");
      expect(key).toMatchObject({
        name: expect.any(String),
        access: expect.stringMatching(/^(read|write)$/),
        createdAt: expect.any(String),
      });
    }

    const sixth = await createKey(app, "cookie-owner", { name: "Шестой", access: "write" });
    expect(sixth.statusCode).toBe(409);
    expect(sixth.json()).toMatchObject({ error: "limit_reached", max: 5 });
    expect((sixth.json() as { message: string }).message).toContain("5");

    const friendKey = await createKey(app, "cookie-friend", { name: "Друг", access: "write" });
    expect(friendKey.statusCode).toBe(201);
    const friendId = (friendKey.json() as { id: string }).id;
    const foreignDelete = await app.inject({
      method: "DELETE",
      url: `/api/mcp-keys/${friendId}`,
      headers: cookie("cookie-owner"),
    });
    expect(foreignDelete.statusCode).toBe(404);

    const remove = await app.inject({
      method: "DELETE",
      url: `/api/mcp-keys/${created[0]!.id}`,
      headers: cookie("cookie-owner"),
    });
    expect(remove.statusCode).toBe(204);
    expect(
      (
        await app.inject({
          method: "DELETE",
          url: `/api/mcp-keys/${created[0]!.id}`,
          headers: cookie("cookie-owner"),
        })
      ).statusCode,
    ).toBe(404);
    const replacement = await createKey(app, "cookie-owner", { name: "Замена", access: "write" });
    expect(replacement.statusCode).toBe(201);

    for (const payload of [
      { name: "", access: "write" },
      { name: "Ключ", access: "admin" },
    ]) {
      expect((await createKey(app, "cookie-owner", payload as never)).statusCode).toBe(400);
    }
  });

  it("пределы 100 ресурсов и 10 серверов: отказ понятным текстом, повтор имени не блокируется", async () => {
    const world = setupWorld();
    const app = await makeApp(world);
    const token = await createKeyToken(app, "cookie-friend", "write");

    for (let index = 0; index < 10; index += 1) {
      upsertResource(world.friendDb, serverResource(`srv-${index}`, `Сервер ${index}`));
    }
    const extraServer = await callTool(app, token, "pult_save_resource", {
      kind: "server",
      name: "Одиннадцатый",
    });
    expect(extraServer.isError).toBe(true);
    expect(toolText(extraServer)).toContain("10");
    expect(toolText(extraServer)).toContain("сервер");
    expect(listResources(world.friendDb)).toHaveLength(10);

    const updateExisting = await callTool(app, token, "pult_save_resource", {
      kind: "server",
      name: "Сервер 0",
      note: "обновлён",
    });
    expect(updateExisting.isError).toBeFalsy();
    expect(getResource(world.friendDb, "srv-0")?.note).toBe("обновлён");

    for (let index = 0; index < 90; index += 1) {
      upsertResource(world.friendDb, domainResource(`dom-${index}`, `Домен ${index}`));
    }
    expect(listResources(world.friendDb)).toHaveLength(100);
    const extraResource = await callTool(app, token, "pult_save_resource", {
      kind: "domain",
      name: "Сто первый",
    });
    expect(extraResource.isError).toBe(true);
    expect(toolText(extraResource)).toContain("100");
    expect(toolText(extraResource)).toContain("ресурс");
    expect(listResources(world.friendDb)).toHaveLength(100);

    const apiLimit = await app.inject({
      method: "POST",
      url: "/api/resources",
      headers: cookie("cookie-friend"),
      payload: { kind: "other", name: "Через API" },
    });
    expect(apiLimit.statusCode).toBe(409);
    expect(apiLimit.json()).toMatchObject({ error: "limit_reached", limit: "resources", max: 100 });
  });

  it("лимит 60 вызовов в минуту на ключ: 61-й получает отказ, другой ключ работает", async () => {
    const world = setupWorld();
    const app = await makeApp(world);
    const token = await createKeyToken(app, "cookie-owner", "read", "Первый");
    for (let index = 0; index < 60; index += 1) {
      const result = await callTool(app, token, "pult_summary", {});
      expect(result.isError, `вызов ${index + 1}`).toBeFalsy();
    }
    const blocked = await callTool(app, token, "pult_summary", {});
    expect(blocked.isError).toBe(true);
    expect(toolText(blocked)).toMatch(/60/);
    expect(toolText(blocked)).toMatch(/минут/i);

    const secondToken = await createKeyToken(app, "cookie-owner", "read", "Второй");
    const allowed = await callTool(app, secondToken, "pult_summary", {});
    expect(allowed.isError).toBeFalsy();
  });

  it("Origin на /mcp: свой и отсутствующий проходят, чужой получает 403", async () => {
    const world = setupWorld();
    const app = await makeApp(world);
    const token = await createKeyToken(app, "cookie-owner", "write");
    const initBody = {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "t", version: "1" },
      },
    };

    const foreign = await mcpPost(app, token, initBody, { origin: "https://evil.example" });
    expect(foreign.statusCode).toBe(403);
    const ownOrigin = await mcpPost(app, token, initBody, { origin: ORIGIN });
    expect(ownOrigin.statusCode).toBe(200);
    const noOrigin = await mcpPost(app, token, initBody);
    expect(noOrigin.statusCode).toBe(200);
  });

  it("pult_mark_paid требует expectedPaidUntil и не сдвигает срок дважды при повторе", async () => {
    const world = setupWorld();
    upsertResource(world.ownerDb, serverResource("srv-1", "Сервер", { paidUntil: "2026-12-01" }));
    const app = await makeApp(world);
    const token = await createKeyToken(app, "cookie-owner", "write");

    const missing = await callTool(app, token, "pult_mark_paid", { id: "srv-1" });
    expect(missing.isError).toBe(true);
    expect(toolText(missing)).toContain("Аргументы не прошли проверку");
    expect(toolText(missing)).toContain("expectedPaidUntil");
    expect(getResource(world.ownerDb, "srv-1")?.paidUntil).toBe("2026-12-01");

    const first = await callTool(app, token, "pult_mark_paid", {
      id: "srv-1",
      expectedPaidUntil: "2026-12-01",
    });
    expect(first.isError).toBeFalsy();
    expect(getResource(world.ownerDb, "srv-1")?.paidUntil).toBe("2027-01-01");

    const repeat = await callTool(app, token, "pult_mark_paid", {
      id: "srv-1",
      expectedPaidUntil: "2026-12-01",
    });
    expect(repeat.isError).toBe(true);
    expect(toolText(repeat)).toContain("уже изменился");
    expect(toolText(repeat)).toContain("2027-01-01");
    expect(getResource(world.ownerDb, "srv-1")?.paidUntil).toBe("2027-01-01");
  });

  it("смена вида ресурса на server проверяет предел 10 серверов в API и MCP", async () => {
    const world = setupWorld();
    for (let index = 0; index < 10; index += 1) {
      upsertResource(world.friendDb, serverResource(`srv-${index}`, `Сервер ${index}`));
    }
    upsertResource(world.friendDb, domainResource("dom-0", "Домен 0"));
    const app = await makeApp(world);
    const token = await createKeyToken(app, "cookie-friend", "write");

    const apiPatch = await app.inject({
      method: "PATCH",
      url: "/api/resources/dom-0",
      headers: cookie("cookie-friend"),
      payload: { kind: "server" },
    });
    expect(apiPatch.statusCode).toBe(409);
    expect(apiPatch.json()).toMatchObject({ error: "limit_reached", limit: "servers", max: 10 });
    expect(getResource(world.friendDb, "dom-0")?.kind).toBe("domain");

    const mcpPatch = await callTool(app, token, "pult_save_resource", {
      id: "dom-0",
      kind: "server",
    });
    expect(mcpPatch.isError).toBe(true);
    expect(toolText(mcpPatch)).toContain("10");
    expect(toolText(mcpPatch)).toContain("сервер");
    expect(listResources(world.friendDb).filter((resource) => resource.kind === "server")).toHaveLength(
      10,
    );
    expect(getResource(world.friendDb, "dom-0")?.kind).toBe("domain");

    const removed = await app.inject({
      method: "DELETE",
      url: "/api/resources/srv-9",
      headers: cookie("cookie-friend"),
    });
    expect(removed.statusCode).toBe(204);
    const allowed = await app.inject({
      method: "PATCH",
      url: "/api/resources/dom-0",
      headers: cookie("cookie-friend"),
      payload: { kind: "server" },
    });
    expect(allowed.statusCode).toBe(200);
    expect(getResource(world.friendDb, "dom-0")?.kind).toBe("server");
  });

  it("в пространстве владельца 11 серверов, создать 12-й через API и 13-й через MCP; у приглашённого 10 серверов, создать 11-й", async () => {
    const world = setupWorld();
    const app = await makeApp(world);
    for (let index = 0; index < 11; index += 1) {
      upsertResource(world.ownerDb, serverResource(`owner-srv-${index}`, `Сервер владельца ${index}`));
    }
    const ownerToken = await createKeyToken(app, "cookie-owner", "write");

    const apiOwner = await app.inject({
      method: "POST",
      url: "/api/resources",
      headers: cookie("cookie-owner"),
      payload: { kind: "server", name: "Сервер владельца 12" },
    });
    expect(apiOwner.statusCode).toBe(201);
    expect(apiOwner.json()).toMatchObject({ kind: "server", name: "Сервер владельца 12" });

    const mcpOwner = await callTool(app, ownerToken, "pult_save_resource", {
      kind: "server",
      name: "Сервер владельца 13",
    });
    expect(mcpOwner.isError).toBeFalsy();
    expect(
      listResources(world.ownerDb).filter((resource) => resource.kind === "server"),
    ).toHaveLength(13);

    for (let index = 0; index < 10; index += 1) {
      upsertResource(world.friendDb, serverResource(`friend-srv-${index}`, `Сервер друга ${index}`));
    }
    const friendToken = await createKeyToken(app, "cookie-friend", "write");

    const apiFriend = await app.inject({
      method: "POST",
      url: "/api/resources",
      headers: cookie("cookie-friend"),
      payload: { kind: "server", name: "Сервер друга 11" },
    });
    expect(apiFriend.statusCode).toBe(409);
    expect(apiFriend.json()).toMatchObject({
      error: "limit_reached",
      limit: "servers",
      max: 10,
    });

    const mcpFriend = await callTool(app, friendToken, "pult_save_resource", {
      kind: "server",
      name: "Сервер друга 11 через MCP",
    });
    expect(mcpFriend.isError).toBe(true);
    expect(toolText(mcpFriend)).toContain("10");
    expect(toolText(mcpFriend)).toContain("сервер");
    expect(
      listResources(world.friendDb).filter((resource) => resource.kind === "server"),
    ).toHaveLength(10);
  });

  it("повтор создания ресурса с пробелом в конце имени не плодит дубль", async () => {
    const world = setupWorld();
    const app = await makeApp(world);
    const token = await createKeyToken(app, "cookie-owner", "write");

    const first = await callTool(app, token, "pult_save_resource", {
      kind: "server",
      name: "FirstVDS",
    });
    expect(first.isError).toBeFalsy();
    const second = await callTool(app, token, "pult_save_resource", {
      kind: "server",
      name: "FirstVDS ",
    });
    expect(second.isError).toBeFalsy();
    const resources = listResources(world.ownerDb);
    expect(resources).toHaveLength(1);
    expect(resources[0]?.name).toBe("FirstVDS");
  });

  it("повтор создания проекта с пробелом в конце имени не плодит дубль", async () => {
    const world = setupWorld();
    const app = await makeApp(world);
    const token = await createKeyToken(app, "cookie-owner", "write");

    const first = await callTool(app, token, "pult_save_project", { name: "Рой" });
    expect(first.isError).toBeFalsy();
    const second = await callTool(app, token, "pult_save_project", { name: "Рой " });
    expect(second.isError).toBeFalsy();
    const projects = listProjects(world.ownerDb);
    expect(projects).toHaveLength(1);
    expect(projects[0]?.name).toBe("Рой");
  });

  it("лимит 60/мин считает и tools/list: 61-й запрос получает отказ", async () => {
    const world = setupWorld();
    const app = await makeApp(world);
    const token = await createKeyToken(app, "cookie-owner", "read");
    for (let index = 0; index < 60; index += 1) {
      const response = await mcpPost(app, token, {
        jsonrpc: "2.0",
        id: nextRpcId++,
        method: "tools/list",
        params: {},
      });
      expect(response.statusCode, `tools/list ${index + 1}`).toBe(200);
      const body = response.json() as {
        result?: { tools?: unknown[] };
        error?: { message?: string };
      };
      expect(body.result?.tools, `tools/list ${index + 1}`).toBeDefined();
    }
    const blocked = await mcpPost(app, token, {
      jsonrpc: "2.0",
      id: nextRpcId++,
      method: "tools/list",
      params: {},
    });
    expect(blocked.statusCode).toBe(200);
    const blockedBody = blocked.json() as {
      result?: unknown;
      error?: { message?: string };
    };
    expect(blockedBody.result).toBeUndefined();
    expect(blockedBody.error?.message ?? "").toMatch(/60/);
    expect(blockedBody.error?.message ?? "").toMatch(/минут/i);
  });

  it("лимит 60/мин считает отказы read-ключу на вызов write-инструмента", async () => {
    const world = setupWorld();
    const app = await makeApp(world);
    const token = await createKeyToken(app, "cookie-owner", "read");
    for (let index = 0; index < 60; index += 1) {
      const refused = await callTool(app, token, "pult_save_resource", {});
      expect(refused.isError, `отказ ${index + 1}`).toBe(true);
      expect(toolText(refused), `отказ ${index + 1}`).toMatch(/отказано|чтение/i);
    }
    const blocked = await callTool(app, token, "pult_summary", {});
    expect(blocked.isError).toBe(true);
    expect(toolText(blocked)).toMatch(/60/);
    expect(toolText(blocked)).toMatch(/минут/i);
  });

  it("pult_save_resource: isAi доступен, без поля — null, явный выбор главнее и не теряется при правке", async () => {
    const world = setupWorld();
    const app = await makeApp(world);
    const token = await createKeyToken(app, "cookie-owner", "write");
    const created = await callTool(app, token, "pult_save_resource", {
      kind: "subscription",
      name: "Claude Max 20x",
    });
    expect(created.isError).toBeFalsy();
    const saved = toolJson<{ resource: Resource }>(created).resource;
    expect(saved.isAi).toBeNull();

    const explicit = await callTool(app, token, "pult_save_resource", {
      id: saved.id,
      isAi: false,
    });
    expect(explicit.isError).toBeFalsy();
    expect(toolJson<{ resource: Resource }>(explicit).resource.isAi).toBe(false);
    expect(getResource(world.ownerDb, saved.id)?.isAi).toBe(false);

    const noteOnly = await callTool(app, token, "pult_save_resource", {
      id: saved.id,
      note: "правка без поля",
    });
    expect(noteOnly.isError).toBeFalsy();
    expect(toolJson<{ resource: Resource }>(noteOnly).resource.isAi).toBe(false);

    const createdAi = await callTool(app, token, "pult_save_resource", {
      kind: "subscription",
      name: "Figma",
      isAi: true,
    });
    expect(createdAi.isError).toBeFalsy();
    expect(toolJson<{ resource: Resource }>(createdAi).resource.isAi).toBe(true);

    const badType = await callTool(app, token, "pult_save_resource", {
      id: saved.id,
      isAi: "да",
    });
    expect(badType.isError).toBe(true);
  });

  it("pult_save_resource: у подключённого Timeweb ручной расход отбрасывается, остальное сохраняется", async () => {
    const world = setupWorld();
    const recordedAt = "2026-11-18T09:00:00.000Z";
    upsertResource(
      world.ownerDb,
      serverResource("bal-tw", "Timeweb Cloud", {
        kind: "balance",
        currency: "RUB",
        period: null,
        paidUntil: null,
        balance: { amount: 10, dailySpend: 2, recordedAt, source: "timeweb" },
      }),
    );
    const master = parseMasterKey(randomBytes(32).toString("base64"));
    if (!master) throw new Error("не удалось разобрать главный ключ");
    saveConnection(world.ownerDb, {
      secretsKey: master,
      spaceId: world.owner.spaceId,
      service: "timeweb",
      resourceId: "bal-tw",
      key: `test-${randomBytes(16).toString("hex")}`,
      now: NOW,
    });
    const app = await makeApp(world);
    const token = await createKeyToken(app, "cookie-owner", "write");

    const response = await callTool(app, token, "pult_save_resource", {
      id: "bal-tw",
      note: "правка через MCP",
      balance: {
        amount: 42.5,
        dailySpend: 5,
        recordedAt: NOW.toISOString(),
        source: "manual",
      },
    });
    expect(response.isError).toBeFalsy();
    expect(toolJson<{ resource: Resource }>(response).resource).toMatchObject({
      note: "правка через MCP",
      balance: { amount: 10, dailySpend: 2, recordedAt, source: "timeweb" },
    });
    expect(getResource(world.ownerDb, "bal-tw")?.balance).toEqual({
      amount: 10,
      dailySpend: 2,
      recordedAt,
      source: "timeweb",
    });
  });

  it("pult_save_resource: баланс без unit сохраняет GB, а с валютой в той же правке возвращает деньги", async () => {
    const world = setupWorld();
    const recordedAt = "2026-11-18T09:00:00.000Z";
    upsertResource(
      world.ownerDb,
      serverResource("bal-gb", "DataImpulse", {
        kind: "balance",
        currency: null,
        period: null,
        paidUntil: null,
        balance: { amount: 10, dailySpend: null, recordedAt, source: "manual", unit: "GB" },
      }),
    );
    const app = await makeApp(world);
    const token = await createKeyToken(app, "cookie-owner", "write");

    const inherited = await callTool(app, token, "pult_save_resource", {
      id: "bal-gb",
      note: "через MCP",
      balance: { amount: 12.5, dailySpend: 1, recordedAt: NOW.toISOString(), source: "manual" },
    });
    expect(inherited.isError).toBeFalsy();
    expect(toolJson<{ resource: Resource }>(inherited).resource).toMatchObject({
      note: "через MCP",
      balance: { amount: 12.5, dailySpend: 1, unit: "GB", source: "manual" },
    });
    expect(getResource(world.ownerDb, "bal-gb")?.balance?.unit).toBe("GB");

    const money = await callTool(app, token, "pult_save_resource", {
      id: "bal-gb",
      currency: "USD",
      balance: { amount: 20, dailySpend: 2, recordedAt: NOW.toISOString(), source: "manual" },
    });
    expect(money.isError).toBeFalsy();
    const resource = toolJson<{ resource: Resource }>(money).resource;
    expect(resource).toMatchObject({ currency: "USD", balance: { amount: 20 } });
    expect(resource.balance?.unit).toBeUndefined();
    expect(getResource(world.ownerDb, "bal-gb")?.balance?.unit).toBeUndefined();
  });

  it("pult_save_resource: у подключённого DataImpulse ручной расход отклоняется ошибкой", async () => {
    const world = setupWorld();
    const recordedAt = "2026-11-18T09:00:00.000Z";
    upsertResource(
      world.ownerDb,
      serverResource("bal-di", "DataImpulse", {
        kind: "balance",
        period: null,
        paidUntil: null,
        balance: {
          amount: 10,
          dailySpend: 2,
          recordedAt,
          source: "dataimpulse",
          unit: "GB",
        },
      }),
    );
    const master = parseMasterKey(randomBytes(32).toString("base64"));
    if (!master) throw new Error("не удалось разобрать главный ключ");
    saveConnection(world.ownerDb, {
      secretsKey: master,
      spaceId: world.owner.spaceId,
      service: "dataimpulse",
      resourceId: "bal-di",
      key: JSON.stringify({ login: "proxy-user", password: "proxy-pass" }),
      now: NOW,
    });
    const app = await makeApp(world);
    const token = await createKeyToken(app, "cookie-owner", "write");

    const response = await callTool(app, token, "pult_save_resource", {
      id: "bal-di",
      note: "правка через MCP",
      balance: {
        amount: 10,
        dailySpend: 5,
        recordedAt: NOW.toISOString(),
        source: "dataimpulse",
        unit: "GB",
      },
    });
    expect(response.isError).toBe(true);
    const after = getResource(world.ownerDb, "bal-di");
    expect(after?.note ?? null).toBeNull();
    expect(after?.balance).toEqual({
      amount: 10,
      dailySpend: 2,
      recordedAt,
      source: "dataimpulse",
      unit: "GB",
    });
  });

  it("простой Пульта: pult_summary не объявляет живой сервер упавшим", async () => {
    const world = setupWorld();
    upsertResource(world.ownerDb, serverResource("srv"));
    insertMeasurement(world.ownerDb, {
      id: "m0",
      resourceId: "srv",
      measuredAt: new Date(NOW.getTime() - 11 * 60_000).toISOString(),
      cpuPercent: 1,
      memoryUsedGb: 1,
      memoryTotalGb: 2,
      diskPercent: 10,
      containers: null,
      startedAt: null,
      rebootPending: false,
    });
    markPultAlive(world.hub, new Date(NOW.getTime() - 10 * 60_000));
    const app = await makeApp(world);
    const token = await createKeyToken(app, "cookie-owner", "read");
    const summary = await callTool(app, token, "pult_summary");
    expect(summary.isError).toBeFalsy();
    expect(JSON.parse(summary.content[0]!.text!).counts.red).toBe(0);
    expect(listIncidents(world.ownerDb)).toEqual([]);
  });
  it("pult_save_resource: у подписки с подключённым mobileproxy ручная правка срока отклоняется", async () => {
    const world = setupWorld();
    upsertResource(
      world.ownerDb,
      serverResource("sub-mp", "MobileProxy", {
        kind: "subscription",
        currency: "RUB",
        paidUntil: "2026-12-15",
      }),
    );
    const master = parseMasterKey(randomBytes(32).toString("base64"));
    if (!master) throw new Error("не удалось разобрать главный ключ");
    saveConnection(world.ownerDb, {
      secretsKey: master,
      spaceId: world.owner.spaceId,
      service: "mobileproxy" as ConnectionService,
      resourceId: "sub-mp",
      key: `test-${randomBytes(16).toString("hex")}`,
      now: NOW,
    });
    const previous = connectionServiceEnabled.mobileproxy;
    connectionServiceEnabled.mobileproxy = true;
    try {
      const app = await makeApp(world);
      const token = await createKeyToken(app, "cookie-owner", "write");
      const response = await callTool(app, token, "pult_save_resource", {
        id: "sub-mp",
        note: "правка через MCP",
        paidUntil: "2027-05-01",
      });
      expect(response.isError).toBe(true);
      expect(toolText(response)).toContain("paidUntil");
      const after = getResource(world.ownerDb, "sub-mp");
      expect(after?.paidUntil).toBe("2026-12-15");
      expect(after?.note ?? null).toBeNull();

      const noteOnly = await callTool(app, token, "pult_save_resource", {
        id: "sub-mp",
        note: "правка через MCP",
        paidUntil: "2026-12-15",
      });
      expect(noteOnly.isError).toBeFalsy();
      expect(getResource(world.ownerDb, "sub-mp")?.note).toBe("правка через MCP");
    } finally {
      connectionServiceEnabled.mobileproxy = previous;
    }
  });

});
