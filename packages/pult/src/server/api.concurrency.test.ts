import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { openDb } from "./db.js";
import { getProject, upsertProject } from "./projects.repo.js";
import { getResource, upsertResource } from "./resources.repo.js";
import { resourceSchema, type Resource } from "../contract/index.js";
import { getSettings } from "./settings.repo.js";

const dirs: string[] = [];
const children: AppChild[] = [];

afterEach(async () => {
  for (const child of children.splice(0)) await child.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDbFile(): string {
  const dir = mkdtempSync(join(tmpdir(), "pult-race-"));
  dirs.push(dir);
  return join(dir, "pult.sqlite");
}

function server(id = "srv"): Resource {
  return resourceSchema.parse({
    id,
    kind: "server",
    name: "Сервер",
    price: null,
    currency: null,
    period: "month",
    paidUntil: "2026-11-21",
    payment: "manual",
    ownership: "own",
    note: "init",
  });
}

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const tsxBin = resolve(packageRoot, "node_modules/.bin/tsx");

const APP_CHILD = `
import { buildApp, openDb } from "./src/server/app.ts";
const SESSION = {
  id: "race-session",
  sub: "owner",
  createdAt: "2026-11-01T00:00:00.000Z",
  expiresAt: "2026-12-01T00:00:00.000Z",
};
async function main() {
  const db = openDb(process.env.PULT_RACE_DB);
  const app = await buildApp({
    db,
    config: {
      version: "0.1.0",
      webDir: "/tmp/pult-race-no-web",
      ownerSub: "owner",
      oidcIssuer: "https://taskless.ru/api",
      oidcClientId: "tl_client",
      oidcClientSecret: "tlsec_secret",
      publicUrl: "http://127.0.0.1:3030",
    },
    now: () => new Date("2026-11-18T10:00:00.000Z"),
    getSession: () => SESSION,
  });
  await app.ready();
  process.stdout.write("READY\\n");
  let buffer = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", async (chunk) => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf("\\n")) >= 0) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      if (!line.trim()) continue;
      const request = JSON.parse(line);
      try {
        const headers = request.payload === undefined ? {} : { "content-type": "application/json" };
        if (["POST", "PUT", "PATCH", "DELETE"].includes(String(request.method).toUpperCase())) {
          headers.origin = "http://127.0.0.1:3030";
        }
        const response = await app.inject({
          method: request.method,
          url: request.url,
          headers: Object.keys(headers).length > 0 ? headers : undefined,
          payload: request.payload === undefined ? undefined : JSON.stringify(request.payload),
        });
        let body = null;
        try { body = response.json(); } catch {}
        process.stdout.write(JSON.stringify({ id: request.id, statusCode: response.statusCode, body }) + "\\n");
      } catch (error) {
        process.stdout.write(JSON.stringify({ id: request.id, error: String(error) }) + "\\n");
      }
    }
  });
  process.stdin.on("end", async () => {
    await app.close();
    db.close();
    process.exit(0);
  });
}
main().catch((error) => {
  console.error(error);
  process.exit(1);
});
`;

type AppResponse = { statusCode?: number; body?: unknown; error?: string };

type AppChild = {
  request(method: string, url: string, payload?: unknown): Promise<AppResponse>;
  close(): Promise<void>;
};

function startChild(file: string): AppChild {
  const child: ChildProcessWithoutNullStreams = spawn(tsxBin, ["-e", APP_CHILD], {
    cwd: packageRoot,
    env: { ...process.env, PULT_RACE_DB: file },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  let nextId = 1;
  const pending = new Map<number, { resolve: (value: AppResponse) => void; reject: (error: Error) => void }>();
  let resolveReady!: () => void;
  let rejectReady!: (error: Error) => void;
  const ready = new Promise<void>((resolvePromise, rejectPromise) => {
    resolveReady = resolvePromise;
    rejectReady = rejectPromise;
  });
  let isReady = false;

  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    stderr += chunk;
  });
  child.stdout.on("data", (chunk: string) => {
    stdout += chunk;
    let index;
    while ((index = stdout.indexOf("\n")) >= 0) {
      const line = stdout.slice(0, index).trim();
      stdout = stdout.slice(index + 1);
      if (!line) continue;
      if (line === "READY") {
        isReady = true;
        resolveReady();
        continue;
      }
      const message = JSON.parse(line) as { id: number } & AppResponse;
      const waiter = pending.get(message.id);
      if (!waiter) continue;
      pending.delete(message.id);
      waiter.resolve(message);
    }
  });
  const failAll = (error: Error) => {
    if (!isReady) rejectReady(error);
    for (const waiter of pending.values()) waiter.reject(error);
    pending.clear();
  };
  child.once("error", failAll);
  child.once("exit", (code) => {
    failAll(new Error(`процесс завершился (${code}): ${stderr}`));
  });

  const appChild: AppChild = {
    async request(method, url, payload) {
      await ready;
      const id = nextId;
      nextId += 1;
      const response = new Promise<AppResponse>((resolveResponse, rejectResponse) => {
        pending.set(id, { resolve: resolveResponse, reject: rejectResponse });
      });
      child.stdin.write(`${JSON.stringify({ id, method, url, payload })}\n`);
      return response;
    },
    async close() {
      if (child.exitCode !== null) return;
      child.stdin.end();
      await new Promise<void>((resolveExit) => {
        const timer = setTimeout(() => {
          child.kill();
          resolveExit();
        }, 3000);
        child.once("exit", () => {
          clearTimeout(timer);
          resolveExit();
        });
      });
    },
  };
  children.push(appChild);
  return appChild;
}

describe("server/api гонки записи", () => {
  it("два PATCH ресурса разных полей не теряют изменения", async () => {
    const file = tempDbFile();
    const seed = openDb(file);
    upsertResource(seed, server("patch-id"));
    const first = startChild(file);
    const second = startChild(file);
    await Promise.all([first.request("GET", "/api/projects"), second.request("GET", "/api/projects")]);

    for (let round = 0; round < 5; round += 1) {
      const price = 100 + round;
      const note = `note-${round}`;
      const [priceResponse, noteResponse] = await Promise.all([
        first.request("PATCH", "/api/resources/patch-id", { price }),
        second.request("PATCH", "/api/resources/patch-id", { note }),
      ]);
      expect(priceResponse.statusCode, JSON.stringify(priceResponse)).toBe(200);
      expect(noteResponse.statusCode, JSON.stringify(noteResponse)).toBe(200);
      expect(getResource(seed, "patch-id")).toMatchObject({ price, note });
    }
    seed.close();
  }, 30_000);

  it("два частичных PUT настроек не теряют изменения", async () => {
    const file = tempDbFile();
    const seed = openDb(file);
    const first = startChild(file);
    const second = startChild(file);
    await Promise.all([first.request("GET", "/api/projects"), second.request("GET", "/api/projects")]);

    for (let round = 0; round < 5; round += 1) {
      const serverDays = 10 + round;
      const domainDays = 20 + round;
      const [firstResponse, secondResponse] = await Promise.all([
        first.request("PUT", "/api/settings", { thresholds: { serverDays } }),
        second.request("PUT", "/api/settings", { thresholds: { domainDays } }),
      ]);
      expect(firstResponse.statusCode, JSON.stringify(firstResponse)).toBe(200);
      expect(secondResponse.statusCode, JSON.stringify(secondResponse)).toBe(200);
      expect(getSettings(seed).thresholds).toMatchObject({ serverDays, domainDays });
    }
    seed.close();
  }, 30_000);

  it("два POST ресурса: явный id даёт один 201 и один 409, авто-id уникален", async () => {
    const file = tempDbFile();
    const seed = openDb(file);
    const first = startChild(file);
    const second = startChild(file);
    await Promise.all([first.request("GET", "/api/projects"), second.request("GET", "/api/projects")]);

    for (let round = 0; round < 3; round += 1) {
      const id = `race-id-${round}`;
      const [firstResponse, secondResponse] = await Promise.all([
        first.request("POST", "/api/resources", { id, kind: "server", name: `A-${round}` }),
        second.request("POST", "/api/resources", { id, kind: "server", name: `B-${round}` }),
      ]);
      const statuses = [firstResponse.statusCode, secondResponse.statusCode].sort();
      expect(statuses, JSON.stringify([firstResponse, secondResponse])).toEqual([201, 409]);
      const created = [firstResponse, secondResponse].find((response) => response.statusCode === 201);
      const conflict = [firstResponse, secondResponse].find((response) => response.statusCode === 409);
      expect((created?.body as { name?: string })?.name).toBe(
        getResource(seed, id)?.name,
      );
      expect(conflict?.body).toMatchObject({ error: "already_exists", id });
    }

    for (let round = 0; round < 3; round += 1) {
      const name = `same${round}`;
      const [firstResponse, secondResponse] = await Promise.all([
        first.request("POST", "/api/resources", { kind: "server", name }),
        second.request("POST", "/api/resources", { kind: "server", name }),
      ]);
      expect(firstResponse.statusCode, JSON.stringify(firstResponse)).toBe(201);
      expect(secondResponse.statusCode, JSON.stringify(secondResponse)).toBe(201);
      const ids = [
        (firstResponse.body as { id: string }).id,
        (secondResponse.body as { id: string }).id,
      ];
      expect(new Set(ids).size, JSON.stringify(ids)).toBe(2);
      for (const createdId of ids) {
        expect(getResource(seed, createdId)).toMatchObject({ id: createdId, name });
      }
    }
    seed.close();
  }, 30_000);

  it("два PATCH проекта разных полей не теряют изменения", async () => {
    const file = tempDbFile();
    const seed = openDb(file);
    upsertProject(seed, { id: "prj", name: "init", order: 0 });
    const first = startChild(file);
    const second = startChild(file);
    await Promise.all([first.request("GET", "/api/projects"), second.request("GET", "/api/projects")]);

    for (let round = 0; round < 5; round += 1) {
      const name = `name-${round}`;
      const order = round + 1;
      const [nameResponse, orderResponse] = await Promise.all([
        first.request("PATCH", "/api/projects/prj", { name }),
        second.request("PATCH", "/api/projects/prj", { order }),
      ]);
      expect(nameResponse.statusCode, JSON.stringify(nameResponse)).toBe(200);
      expect(orderResponse.statusCode, JSON.stringify(orderResponse)).toBe(200);
      expect(getProject(seed, "prj")).toMatchObject({ name, order });
    }
    seed.close();
  }, 30_000);

  it("два POST проекта: явный id даёт один 201 и один 409, авто-id уникален", async () => {
    const file = tempDbFile();
    const seed = openDb(file);
    const first = startChild(file);
    const second = startChild(file);
    await Promise.all([first.request("GET", "/api/projects"), second.request("GET", "/api/projects")]);

    for (let round = 0; round < 3; round += 1) {
      const id = `race-prj-${round}`;
      const [firstResponse, secondResponse] = await Promise.all([
        first.request("POST", "/api/projects", { id, name: `A-${round}` }),
        second.request("POST", "/api/projects", { id, name: `B-${round}` }),
      ]);
      const statuses = [firstResponse.statusCode, secondResponse.statusCode].sort();
      expect(statuses, JSON.stringify([firstResponse, secondResponse])).toEqual([201, 409]);
      const created = [firstResponse, secondResponse].find((response) => response.statusCode === 201);
      expect((created?.body as { name?: string })?.name).toBe(getProject(seed, id)?.name);
    }

    for (let round = 0; round < 3; round += 1) {
      const name = `proj${round}`;
      const [firstResponse, secondResponse] = await Promise.all([
        first.request("POST", "/api/projects", { name }),
        second.request("POST", "/api/projects", { name }),
      ]);
      expect(firstResponse.statusCode, JSON.stringify(firstResponse)).toBe(201);
      expect(secondResponse.statusCode, JSON.stringify(secondResponse)).toBe(201);
      const ids = [
        (firstResponse.body as { id: string }).id,
        (secondResponse.body as { id: string }).id,
      ];
      expect(new Set(ids).size, JSON.stringify(ids)).toBe(2);
      for (const createdId of ids) {
        expect(getProject(seed, createdId)).toMatchObject({ id: createdId, name });
      }
    }
    seed.close();
  }, 30_000);
});
