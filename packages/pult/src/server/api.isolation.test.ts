import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LightMyRequestResponse } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { resourceSchema } from "../contract/index.js";
import { claimAlert, listAlerts } from "./alerts.repo.js";
import { buildApp, openDb, type PultConfig } from "./app.js";
import { getResource, upsertResource } from "./resources.repo.js";
import { getProject, upsertProject } from "./projects.repo.js";
import { getSettings, putSettings } from "./settings.repo.js";
import { createSession } from "./sessions.repo.js";
import { hashSessionKey } from "./auth.js";
import { createInvitation } from "./invitations.repo.js";
import { createMcpKey } from "./mcp/keys.repo.js";
import {
  bootstrapOwnerSpace,
  createPerson,
  getPersonBySub,
  hubDbPath,
  openHubDb,
} from "./hub.js";
import { Spaces } from "./spaces.js";
import { insertMeasurement } from "./telemetry.repo.js";
import { createTelegramCode, getTelegramLink, upsertTelegramLink } from "./telegram.js";

const OWNER = "owner-sub";
const FRIEND = "friend-sub";
const ORIGIN = "http://127.0.0.1:3030";
const NOW = new Date("2026-11-18T10:00:00.000Z");
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const OWNER_KEY = "owner-isolation-key";
const FRIEND_KEY = "friend-isolation-key";

const dirs: string[] = [];
const closers: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

function collectApiRoutes(printed: string): Array<{ method: HttpMethod; url: string }> {
  const routes: Array<{ method: HttpMethod; url: string }> = [];
  const stack: string[] = [];
  for (const line of printed.split("\n")) {
    const connector = line.search(/[├└]── /);
    if (connector < 0) continue;
    const depth = connector / 4;
    const rest = line.slice(connector + 4);
    const match = /^(.+?) \(([^)]+)\)$/.exec(rest);
    if (!match) continue;
    const segment = match[1]!;
    const parent = depth === 0 ? "" : (stack[depth - 1] ?? "");
    const path =
      depth === 0
        ? segment
        : segment.startsWith("/")
          ? parent === "/"
            ? segment
            : parent + segment
          : parent === "/"
            ? "/" + segment
            : parent + "/" + segment;
    stack[depth] = path;
    stack.length = depth + 1;
    if (!path.startsWith("/api/")) continue;
    for (const method of match[2]!.split(",").map((value) => value.trim())) {
      if (method === "HEAD") continue;
      routes.push({ method: method as HttpMethod, url: path });
    }
  }
  return routes;
}

const AUTH: Partial<PultConfig> = {
  version: "0.1.0",
  webDir: join(tmpdir(), "pult-isolation-no-web"),
  ownerSub: OWNER,
  oidcIssuer: "https://taskless.ru/api",
  oidcClientId: "tl_pult",
  oidcClientSecret: "",
  publicUrl: ORIGIN,
};

function sessionRow(sub: string) {
  return {
    id: hashSessionKey(sub === OWNER ? OWNER_KEY : FRIEND_KEY),
    sub,
    name: sub === OWNER ? "Владелец" : "Друг",
    createdAt: new Date(NOW.getTime() - 60_000).toISOString(),
    expiresAt: new Date(NOW.getTime() + SESSION_TTL_MS).toISOString(),
  };
}

describe("server/api изоляция второго человека", () => {
  it("перебирает все /api/* от второго человека: чужой id 404, чужого нет в списках, новый маршрут без проверки роняет тест", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pult-isolation-"));
    dirs.push(dir);
    const legacyPath = join(dir, "pult.sqlite");
    const ownerDb = openDb(legacyPath);

    upsertResource(
      ownerDb,
      resourceSchema.parse({
        id: "owner-srv",
        kind: "server",
        name: "Сервер владельца",
        price: null,
        currency: null,
        period: "month",
        paidUntil: "2026-11-21",
        payment: "manual",
        ownership: "own",
        projectIds: ["owner-proj"],
      }),
    );
    upsertProject(ownerDb, { id: "owner-proj", name: "Проект владельца", order: 1 });
    upsertResource(
      ownerDb,
      resourceSchema.parse({
        id: "owner-balance",
        kind: "balance",
        name: "Баланс владельца",
        price: null,
        currency: null,
        period: "month",
        paidUntil: null,
        payment: "manual",
        ownership: "own",
      }),
    );
    ownerDb.raw
      .prepare(
        "INSERT INTO connections (service, resource_id, secret, updated_at) VALUES ('openrouter', 'owner-balance', 'owner-ciphertext', ?)",
      )
      .run(NOW.toISOString());
    insertMeasurement(ownerDb, {
      id: "owner-m",
      resourceId: "owner-srv",
      measuredAt: "2026-11-18T09:59:00.000Z",
      cpuPercent: 10,
      memoryUsedGb: 1,
      memoryTotalGb: 2,
      diskPercent: 20,
      containers: null,
      startedAt: null,
      rebootPending: false,
    });
    claimAlert(ownerDb, {
      eventKey: "owner-alert",
      kind: "disk",
      resourceId: "owner-srv",
      createdAt: NOW.toISOString(),
    });
    putSettings(ownerDb, { ...getSettings(ownerDb), showForeign: true });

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
    upsertResource(
      friendDb,
      resourceSchema.parse({
        id: "friend-srv",
        kind: "server",
        name: "Сервер друга",
        price: null,
        currency: null,
        period: "month",
        paidUntil: "2026-11-25",
        payment: "manual",
        ownership: "own",
      }),
    );
    upsertProject(friendDb, { id: "friend-proj", name: "Проект друга", order: 1 });

    createSession(hub, sessionRow(OWNER));
    createSession(hub, sessionRow(FRIEND));
    const ownerInvite = createInvitation(hub, { now: NOW });
    const ownerKey = createMcpKey(hub, {
      sub: OWNER,
      name: "Ключ владельца",
      access: "write",
      now: NOW,
    });
    if (!ownerKey.ok) throw new Error("не удалось создать ключ владельца");
    const ownerKeyId = ownerKey.key.id;
    const friendKey = createMcpKey(hub, {
      sub: FRIEND,
      name: "Ключ друга",
      access: "read",
      now: NOW,
    });
    if (!friendKey.ok) throw new Error("не удалось создать ключ друга");
    const friendKeyId = friendKey.key.id;
    upsertTelegramLink(hub, {
      spaceId: boot.person.spaceId,
      chatId: "owner-tg-chat",
      username: "owner_tg",
      linkedAt: NOW.toISOString(),
    });
    createTelegramCode(hub, { spaceId: boot.person.spaceId, now: NOW });

    const app = await buildApp({
      db: ownerDb,
      hub,
      spaces,
      config: { ...AUTH, secretsKey: randomBytes(32).toString("base64") },
      now: () => NOW,
    });
    await app.ready();
    closers.push(async () => {
      await app.close();
      spaces.closeAll();
      hub.close();
    });

    const friendCookie = `pult_session=${FRIEND_KEY}`;
    const inject = (
      method: HttpMethod,
      url: string,
      payload?: Record<string, unknown>,
    ): Promise<LightMyRequestResponse> => {
      const headers: Record<string, string> = { cookie: friendCookie };
      if (method !== "GET") headers.origin = ORIGIN;
      return app.inject({
        method,
        url,
        headers,
        ...(payload === undefined ? {} : { payload }),
      });
    };

    const routes = collectApiRoutes(app.printRoutes({ commonPrefix: false }));
    const routeKeys = routes.map((route) => `${route.method} ${route.url}`).sort();

    const probes: Record<string, () => Promise<void>> = {
      "GET /api/state": async () => {
        const response = await inject("GET", "/api/state");
        expect(response.statusCode).toBe(200);
        const body = response.json();
        expect(body.resources.map((item: { id: string }) => item.id)).toEqual(["friend-srv"]);
        expect(body.projects.map((item: { id: string }) => item.id)).toEqual(["friend-proj"]);
        expect(response.body).not.toContain("owner-srv");
        expect(response.body).not.toContain("owner-proj");
      },
      "GET /api/load": async () => {
        const response = await inject("GET", "/api/load?range=day");
        expect(response.statusCode).toBe(200);
        expect(response.body).not.toContain("owner-srv");
      },
      "GET /api/invites": async () => {
        const response = await inject("GET", "/api/invites");
        expect(response.statusCode).toBe(403);
        expect(response.json()).toEqual({ error: "forbidden" });
      },
      "POST /api/invites": async () => {
        const before = (hub.raw.prepare("SELECT COUNT(*) AS c FROM invitations").get() as {
          c: number;
        }).c;
        const response = await inject("POST", "/api/invites");
        expect(response.statusCode).toBe(403);
        expect(
          (hub.raw.prepare("SELECT COUNT(*) AS c FROM invitations").get() as { c: number }).c,
        ).toBe(Number(before));
      },
      "DELETE /api/invites/:id": async () => {
        const response = await inject("DELETE", `/api/invites/${ownerInvite.invitation.id}`);
        expect(response.statusCode).toBe(403);
        const row = hub.raw
          .prepare("SELECT revoked_at FROM invitations WHERE id = ?")
          .get(ownerInvite.invitation.id) as { revoked_at: string | null };
        expect(row.revoked_at).toBeNull();
      },
      "GET /api/mcp-keys": async () => {
        const response = await inject("GET", "/api/mcp-keys");
        expect(response.statusCode).toBe(200);
        const keys = response.json() as Array<{ id: string; sub?: string }>;
        expect(keys.map((key) => key.id)).toContain(friendKeyId);
        expect(keys.some((key) => key.id === ownerKeyId)).toBe(false);
        expect(keys.every((key) => key.sub === undefined)).toBe(true);
      },
      "POST /api/mcp-keys": async () => {
        const response = await inject("POST", "/api/mcp-keys", {
          name: "Ключ друга",
          access: "read",
        });
        expect(response.statusCode).toBe(201);
        const created = response.json() as { id: string; token: string; sub?: string };
        expect(created.sub).toBeUndefined();
        const row = hub.raw
          .prepare("SELECT sub FROM mcp_keys WHERE id = ?")
          .get(created.id) as { sub: string | null };
        expect(row.sub).toBe(FRIEND);
        const ownerRow = hub.raw
          .prepare("SELECT sub FROM mcp_keys WHERE id = ?")
          .get(ownerKeyId) as { sub: string | null };
        expect(ownerRow.sub).toBe(OWNER);
      },
      "DELETE /api/mcp-keys/:id": async () => {
        const response = await inject("DELETE", `/api/mcp-keys/${ownerKeyId}`);
        expect(response.statusCode).toBe(404);
        const row = hub.raw
          .prepare("SELECT revoked_at FROM mcp_keys WHERE id = ?")
          .get(ownerKeyId) as { revoked_at: string | null };
        expect(row.revoked_at).toBeNull();
      },
      "POST /api/resources": async () => {
        const response = await inject("POST", "/api/resources", {
          kind: "server",
          name: "Создано другом",
        });
        expect(response.statusCode).toBe(201);
        const id = (response.json() as { id: string }).id;
        expect(getResource(friendDb, id)).not.toBeNull();
        expect(getResource(ownerDb, id)).toBeNull();
      },
      "PATCH /api/resources/:id": async () => {
        const response = await inject("PATCH", "/api/resources/owner-srv", {
          name: "Взломано",
        });
        expect(response.statusCode).toBe(404);
        expect(getResource(ownerDb, "owner-srv")?.name).toBe("Сервер владельца");
      },
      "DELETE /api/resources/:id": async () => {
        const response = await inject("DELETE", "/api/resources/owner-srv");
        expect(response.statusCode).toBe(404);
        expect(getResource(ownerDb, "owner-srv")).not.toBeNull();
      },
      "POST /api/resources/:id/paid": async () => {
        const response = await inject("POST", "/api/resources/owner-srv/paid", {
          expectedPaidUntil: "2026-11-21",
        });
        expect(response.statusCode).toBe(404);
        expect(getResource(ownerDb, "owner-srv")?.paidUntil).toBe("2026-11-21");
      },
      "POST /api/resources/:id/builder-key": async () => {
        const response = await inject("POST", "/api/resources/owner-srv/builder-key");
        expect(response.statusCode).toBe(404);
        const keys = ownerDb.raw
          .prepare("SELECT COUNT(*) AS c FROM builder_keys WHERE resource_id = ?")
          .get("owner-srv") as { c: number };
        expect(Number(keys.c)).toBe(0);
      },
      "PUT /api/settings": async () => {
        const response = await inject("PUT", "/api/settings", { showForeign: false });
        expect(response.statusCode).toBe(200);
        expect(getSettings(friendDb).showForeign).toBe(false);
        expect(getSettings(ownerDb).showForeign).toBe(true);
      },
      "GET /api/alerts": async () => {
        const response = await inject("GET", "/api/alerts");
        expect(response.statusCode).toBe(200);
        expect(response.body).not.toContain("owner-alert");
        expect(listAlerts(ownerDb).map((alert) => alert.eventKey)).toContain("owner-alert");
      },
      "GET /api/telegram": async () => {
        const response = await inject("GET", "/api/telegram");
        expect(response.statusCode).toBe(200);
        expect(response.json()).toEqual({ available: false, link: null });
        expect(response.body).not.toContain("owner_tg");
      },
      "POST /api/telegram/link": async () => {
        const response = await inject("POST", "/api/telegram/link");
        expect(response.statusCode).toBe(503);
        expect(response.json()).toEqual({ error: "telegram_unavailable" });
      },
      "DELETE /api/telegram": async () => {
        const response = await inject("DELETE", "/api/telegram");
        expect(response.statusCode).toBe(204);
        expect(getTelegramLink(hub, boot.person.spaceId)).toMatchObject({
          chatId: "owner-tg-chat",
          username: "owner_tg",
        });
        const codes = hub.raw
          .prepare("SELECT COUNT(*) AS c FROM telegram_codes WHERE space_id = ?")
          .get(boot.person.spaceId) as { c: number };
        expect(Number(codes.c)).toBe(1);
      },
      "POST /api/alerts/test": async () => {
        const response = await inject("POST", "/api/alerts/test");
        expect(response.statusCode).toBe(403);
        expect(response.json()).toEqual({ error: "forbidden" });
        expect(listAlerts(ownerDb).map((alert) => alert.eventKey)).toEqual(["owner-alert"]);
      },
      "GET /api/connections": async () => {
        const response = await inject("GET", "/api/connections");
        expect(response.statusCode).toBe(200);
        expect(response.json().connections).toEqual([]);
        expect(response.body).not.toContain("owner-balance");
      },
      "PUT /api/connections/:service": async () => {
        const response = await inject("PUT", "/api/connections/openrouter", {
          resourceId: "owner-balance",
          key: `test-${randomBytes(16).toString("hex")}`,
        });
        expect(response.statusCode).toBe(404);
        const row = ownerDb.raw.prepare("SELECT secret FROM connections").get() as {
          secret: string;
        };
        expect(row.secret).toBe("owner-ciphertext");
      },
      "DELETE /api/connections/:service": async () => {
        const response = await inject("DELETE", "/api/connections/openrouter");
        expect(response.statusCode).toBe(404);
        const count = ownerDb.raw.prepare("SELECT COUNT(*) AS c FROM connections").get() as {
          c: number;
        };
        expect(Number(count.c)).toBe(1);
      },
      "GET /api/projects": async () => {
        const response = await inject("GET", "/api/projects");
        expect(response.statusCode).toBe(200);
        expect((response.json() as Array<{ id: string }>).map((item) => item.id)).toEqual([
          "friend-proj",
        ]);
      },
      "POST /api/projects": async () => {
        const response = await inject("POST", "/api/projects", { name: "Ещё проект друга" });
        expect(response.statusCode).toBe(201);
        const id = (response.json() as { id: string }).id;
        expect(getProject(friendDb, id)).not.toBeNull();
        expect(getProject(ownerDb, id)).toBeNull();
      },
      "PATCH /api/projects/:id": async () => {
        const response = await inject("PATCH", "/api/projects/owner-proj", {
          name: "Взломано",
        });
        expect(response.statusCode).toBe(404);
        expect(getProject(ownerDb, "owner-proj")?.name).toBe("Проект владельца");
      },
      "DELETE /api/projects/:id": async () => {
        const response = await inject("DELETE", "/api/projects/owner-proj");
        expect(response.statusCode).toBe(404);
        expect(getProject(ownerDb, "owner-proj")).not.toBeNull();
      },
    };

    // Новый маршрут /api/* без проверки роняет тест: сначала точный перечень
    // (его надо дополнить пробой), затем каждая проба выполняется от друга.
    expect(routeKeys).toEqual(Object.keys(probes).sort());
    for (const key of routeKeys) {
      await probes[key]!();
    }

    // После всех попыток данные владельца целы и не видны другу.
    expect(getResource(ownerDb, "owner-srv")?.name).toBe("Сервер владельца");
    expect(getProject(ownerDb, "owner-proj")?.name).toBe("Проект владельца");
    expect(getSettings(ownerDb).showForeign).toBe(true);
    expect(getTelegramLink(hub, boot.person.spaceId)).toMatchObject({
      chatId: "owner-tg-chat",
    });
    const ownerState = await app.inject({
      method: "GET",
      url: "/api/state",
      headers: { cookie: `pult_session=${OWNER_KEY}` },
    });
    expect(ownerState.statusCode).toBe(200);
    expect(ownerState.json().resources.map((item: { id: string }) => item.id)).toEqual([
      "owner-balance",
      "owner-srv",
    ]);
    expect(getPersonBySub(hub, FRIEND)?.spaceId).toBe(friend.spaceId);
  });
});
