// TAS-1360: тесты deploy-скриптов Пульта, сторожа и условий выпуска по тегам.
//
//   node --test .github/scripts/pult-deploy.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const exec = promisify(execFile);
const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const deployDir = join(root, "packages/pult/deploy");
const deployScript = join(deployDir, "deploy.sh");
const backupScript = join(deployDir, "backup/pult-backup.sh");
const watchdogScript = join(deployDir, "watchdog/pult-watchdog.sh");
const pultWorkflow = join(root, ".github/workflows/pult-release.yml");
const tasklessWorkflow = join(root, ".github/workflows/release.yml");

function tmp(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

function run(file, args = [], options = {}) {
  return exec(file, args, { encoding: "utf8", ...options }).then(
    (r) => ({ code: 0, stdout: r.stdout, stderr: r.stderr }),
    (e) => ({ code: e.code ?? 1, stdout: e.stdout ?? "", stderr: e.stderr ?? "" }),
  );
}

// ── условия запуска workflow по тегам ────────────────────────────────────────

function parsePushTags(yaml) {
  const lines = yaml.split(/\r?\n/);
  const onIndex = lines.findIndex((line) => /^on:/.test(line));
  assert.ok(onIndex >= 0, "во workflow нет on:");
  let pushIndent = -1;
  let tagsIndent = -1;
  let inTags = false;
  const tags = [];
  for (let i = onIndex + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.trim() === "" || line.trim().startsWith("#")) continue;
    const indent = line.match(/^\s*/)[0].length;
    if (indent === 0) break;
    if (pushIndent < 0) {
      if (/^\s*push:\s*$/.test(line)) pushIndent = indent;
      continue;
    }
    if (indent <= pushIndent && !inTags) continue;
    if (tagsIndent < 0) {
      const inline = line.match(/^\s*tags:\s*\[(.*)\]\s*$/);
      if (inline) {
        return inline[1]
          .split(",")
          .map((s) => s.trim().replace(/^['"]|['"]$/g, ""))
          .filter(Boolean);
      }
      if (/^\s*tags:\s*$/.test(line)) {
        tagsIndent = indent;
        inTags = true;
      }
      continue;
    }
    if (inTags) {
      if (indent <= tagsIndent) break;
      const item = line.match(/^\s*-\s*(.+)\s*$/);
      if (item) tags.push(item[1].trim().replace(/^['"]|['"]$/g, ""));
    }
  }
  return tags;
}

function tagMatches(pattern, name) {
  const escaped = pattern
    .split("*")
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*");
  return new RegExp(`^${escaped}$`).test(name);
}

test("тег v1.2.3 запускает только выпуск Taskless, pult-v1.2.3 — только выпуск Пульта", () => {
  const workflowsDir = join(root, ".github/workflows");
  const workflows = readdirSync(workflowsDir)
    .filter((name) => name.endsWith(".yml"))
    .map((name) => ({
      name,
      tags: parsePushTags(readFileSync(join(workflowsDir, name), "utf8")),
    }));
  const pultTags = workflows.find((w) => w.name === "pult-release.yml")?.tags ?? [];
  const tasklessTags = workflows.find((w) => w.name === "release.yml")?.tags ?? [];
  assert.deepEqual(pultTags, ["pult-v*"]);
  assert.ok(tasklessTags.includes("v*"), `release.yml tags: ${tasklessTags.join(", ")}`);

  const runOn = (tag) =>
    workflows.filter((w) => w.tags.some((p) => tagMatches(p, tag))).map((w) => w.name);
  assert.deepEqual(runOn("pult-v1.2.3"), ["pult-release.yml"]);
  assert.equal(runOn("v1.2.3").includes("pult-release.yml"), false);
  assert.ok(runOn("v1.2.3").includes("release.yml"));
});

// ── deploy.sh: выпуск и откат ────────────────────────────────────────────────

function fakeDeployTooling(
  dir,
  { pullFails = false, badVersion = "", snapshotFails = false, badMigration = false } = {},
) {
  const bin = join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  const log = join(dir, "docker.log");
  const running = join(dir, "running-version");
  const dataDir = join(dir, "data");
  mkdirSync(dataDir, { recursive: true });
  const docker = `#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(log)}, args.join(" ") + "\\n");
const cwd = process.cwd();
const dataDir = ${JSON.stringify(dataDir)};
const badVersion = ${JSON.stringify(badVersion)};
const snapshotFails = ${JSON.stringify(snapshotFails)};
const badMigration = ${JSON.stringify(badMigration)};
const runningFile = ${JSON.stringify(running)};
if (args[0] === "pull") process.exit(${pullFails ? 1 : 0});
if (args[0] !== "compose") process.exit(0);
if (args.includes("up") && args.includes("-d")) {
  const envText = readFileSync(join(cwd, ".env"), "utf8");
  const version = (envText.match(/^PULT_VERSION=(.*)$/m)?.[1] ?? "").trim();
  if (version && version === badVersion) {
    const dbPath = join(dataDir, "pult.sqlite");
    if (existsSync(dbPath)) {
      const db = new DatabaseSync(dbPath);
      try {
        if (badMigration) {
          db.exec("PRAGMA user_version = 9");
          db.prepare("INSERT INTO resources (id, kind, name) VALUES (?, ?, ?)").run(
            "new-version-data", "server", "Новая версия"
          );
          const hubPath = join(dataDir, "hub.sqlite");
          if (existsSync(hubPath)) {
            const hub = new DatabaseSync(hubPath);
            try {
              hub.exec("PRAGMA user_version = 99");
              hub.prepare("INSERT INTO people (sub, name, space_id, created_at) VALUES (?, ?, ?, ?)").run(
                "new-hub-person", "Новый человек", "sp_new_person", "2026-12-26T00:00:00.000Z"
              );
            } finally {
              hub.close();
            }
          }
          const spacesDir = join(dataDir, "spaces");
          if (existsSync(spacesDir)) {
            for (const name of readdirSync(spacesDir).filter((n) => n.endsWith(".sqlite"))) {
              const spacePath = join(spacesDir, name);
              const space = new DatabaseSync(spacePath);
              try {
                space.exec("PRAGMA user_version = 9");
                space.prepare("INSERT INTO resources (id, kind, name) VALUES (?, ?, ?)").run(
                  "new-space-data", "server", "Данные новой версии"
                );
              } finally {
                space.close();
              }
              writeFileSync(spacePath + "-wal", "");
              writeFileSync(spacePath + "-shm", "");
            }
          }
        } else {
          db.prepare("INSERT INTO resources (id, kind, name) VALUES (?, ?, ?)").run(
            "new-data", "server", "Новые замеры"
          );
        }
      } finally {
        db.close();
      }
      writeFileSync(dbPath + "-wal", "");
      writeFileSync(dbPath + "-shm", "");
    }
  }
  writeFileSync(runningFile, version + "\\n");
  process.exit(0);
}
if (args.includes("exec")) process.exit(0);
if (args.includes("stop")) process.exit(0);
if (args.includes("run")) {
  const vIndex = args.indexOf("-v");
  const mount = vIndex >= 0 ? args[vIndex + 1] : "";
  const hostTool = mount.split(":/pult-db.mjs:ro")[0];
  const scriptIndex = args.indexOf("/pult-db.mjs");
  const rest = scriptIndex >= 0 ? args.slice(scriptIndex + 1) : [];
  if (rest[0] === "snapshot" && snapshotFails) process.exit(1);
  const mapped = rest.map((arg) =>
    arg.startsWith("/data/") ? join(dataDir, arg.slice("/data/".length)) : arg
  );
  if (!hostTool || !existsSync(hostTool)) process.exit(1);
  const result = spawnSync(process.execPath, [hostTool, ...mapped], { stdio: "inherit" });
  process.exit(result.status ?? 1);
}
process.exit(0);
`;
  const curl = `#!/bin/sh
v=$(cat ${JSON.stringify(running)} 2>/dev/null || true)
if [ -n "$v" ] && [ "$v" = ${JSON.stringify(badVersion)} ]; then
  exit 22
fi
if [ -z "$v" ]; then exit 7; fi
printf '{"ok":true,"version":"%s"}\\n' "$v"
`;
  writeFileSync(join(bin, "docker"), docker);
  writeFileSync(join(bin, "curl"), curl);
  chmodSync(join(bin, "docker"), 0o755);
  chmodSync(join(bin, "curl"), 0o755);
  return { bin, log, running, dataDir };
}

function deployFixture(
  dir,
  {
    previous = "pult-v1.0.0",
    badVersion = "",
    pullFails = false,
    snapshotFails = false,
    badMigration = false,
  } = {},
) {
  copyFileSync(deployScript, join(dir, "deploy.sh"));
  chmodSync(join(dir, "deploy.sh"), 0o755);
  const dbTool = join(deployDir, "pult-db.mjs");
  if (existsSync(dbTool)) copyFileSync(dbTool, join(dir, "pult-db.mjs"));
  copyFileSync(join(deployDir, "docker-compose.yml"), join(dir, "docker-compose.yml"));
  copyFileSync(join(deployDir, "Caddyfile"), join(dir, "Caddyfile"));
  writeFileSync(
    join(dir, ".env"),
    [
      "PULT_DOMAIN=pult.example",
      "PULT_PUBLIC_URL=https://pult.example",
      "PULT_IMAGE=ghcr.io/test/pult",
      "PULT_VERSION=pult-v1.0.0",
      "PULT_OIDC_CLIENT_SECRET=super-secret-value",
      "",
    ].join("\n"),
  );
  if (previous !== null) writeFileSync(join(dir, ".pult-version"), `${previous}\n`);
  const tools = fakeDeployTooling(dir, {
    pullFails,
    badVersion,
    snapshotFails,
    badMigration,
  });
  return tools;
}

function deployEnv(tools) {
  return {
    ...process.env,
    PATH: `${tools.bin}:${process.env.PATH}`,
    PULT_HEALTH_ATTEMPTS: "1",
    PULT_HEALTH_INTERVAL: "0",
  };
}

function seedDb(dataDir, version = 8) {
  mkdirSync(dataDir, { recursive: true });
  const dbPath = join(dataDir, "pult.sqlite");
  const db = new DatabaseSync(dbPath);
  try {
    db.exec("CREATE TABLE resources (id TEXT PRIMARY KEY, kind TEXT NOT NULL, name TEXT NOT NULL)");
    db.exec(`PRAGMA user_version = ${version}`);
    db.prepare("INSERT INTO resources (id, kind, name) VALUES (?, ?, ?)").run(
      "old-resource",
      "server",
      "Старый сервер",
    );
  } finally {
    db.close();
  }
  chmodSync(dbPath, 0o640);
  return dbPath;
}

function dbState(dataDir) {
  const dbPath = join(dataDir, "pult.sqlite");
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const version = db.prepare("PRAGMA user_version").get().user_version;
    const ids = db
      .prepare("SELECT id FROM resources ORDER BY id")
      .all()
      .map((row) => row.id);
    return { version, ids };
  } finally {
    db.close();
  }
}

function seedHub(hubPath) {
  mkdirSync(dirname(hubPath), { recursive: true });
  const db = new DatabaseSync(hubPath);
  try {
    db.exec(`CREATE TABLE people (
      sub TEXT PRIMARY KEY,
      name TEXT,
      space_id TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL
    )`);
    db.exec("PRAGMA user_version = 1");
    db.prepare("INSERT INTO people (sub, name, space_id, created_at) VALUES (?, ?, ?, ?)").run(
      "owner-sub",
      "Владелец",
      "sp_owner",
      "2026-12-26T00:00:00.000Z",
    );
  } finally {
    db.close();
  }
}

function hubState(hubPath) {
  const db = new DatabaseSync(hubPath, { readOnly: true });
  try {
    const version = db.prepare("PRAGMA user_version").get().user_version;
    const subs = db
      .prepare("SELECT sub FROM people ORDER BY sub")
      .all()
      .map((row) => row.sub);
    return { version, subs };
  } finally {
    db.close();
  }
}

function seedSpace(spacePath) {
  mkdirSync(dirname(spacePath), { recursive: true });
  const db = new DatabaseSync(spacePath);
  try {
    db.exec("CREATE TABLE resources (id TEXT PRIMARY KEY, kind TEXT NOT NULL, name TEXT NOT NULL)");
    db.exec("PRAGMA user_version = 8");
    db.prepare("INSERT INTO resources (id, kind, name) VALUES (?, ?, ?)").run(
      "old-space-resource",
      "server",
      "Старый ресурс пространства",
    );
  } finally {
    db.close();
  }
  chmodSync(spacePath, 0o640);
}

function spaceState(spacePath) {
  const db = new DatabaseSync(spacePath, { readOnly: true });
  try {
    const version = db.prepare("PRAGMA user_version").get().user_version;
    const ids = db
      .prepare("SELECT id FROM resources ORDER BY id")
      .all()
      .map((row) => row.id);
    return { version, ids };
  } finally {
    db.close();
  }
}

test("образ Пульта содержит файлы сборщика, которые сервер отдаёт по /probe/*", () => {
  const dockerfile = readFileSync(join(root, "packages/pult/Dockerfile"), "utf8");
  const runtime = dockerfile.slice(dockerfile.indexOf("AS runtime"));
  assert.match(runtime, /^COPY .*packages\/pult\/probe \.\/packages\/pult\/probe$/m);
});

test("deploy.sh: успешный выпуск скачивает образ, обновляет .env и .pult-version, секрет не печатает", async () => {
  const dir = tmp("pult-deploy-ok-");
  try {
    const tools = deployFixture(dir, { previous: "pult-v1.0.0" });
    const r = await run("sh", [join(dir, "deploy.sh"), "pult-v1.2.0"], { env: deployEnv(tools) });
    assert.equal(r.code, 0, r.stderr);
    const envText = readFileSync(join(dir, ".env"), "utf8");
    assert.match(envText, /^PULT_VERSION=pult-v1\.2\.0$/m);
    assert.match(envText, /^PULT_OIDC_CLIENT_SECRET=super-secret-value$/m);
    assert.equal(readFileSync(join(dir, ".pult-version"), "utf8").trim(), "pult-v1.2.0");
    assert.equal(readFileSync(tools.running, "utf8").trim(), "pult-v1.2.0");
    assert.match(readFileSync(tools.log, "utf8"), /pull ghcr\.io\/test\/pult:pult-v1\.2\.0/);
    assert.match(
      readFileSync(tools.log, "utf8"),
      /compose -f .* exec -T caddy caddy reload --config \/etc\/caddy\/Caddyfile --adapter caddyfile/,
    );
    assert.doesNotMatch(r.stdout + r.stderr, /super-secret-value/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("deploy.sh: новая версия не прошла /healthz — возвращает прежнюю и падает", async () => {
  const dir = tmp("pult-deploy-rollback-");
  try {
    const tools = deployFixture(dir, { previous: "pult-v1.0.0", badVersion: "pult-v1.2.0" });
    writeFileSync(tools.running, "pult-v1.0.0\n");
    const r = await run("sh", [join(dir, "deploy.sh"), "pult-v1.2.0"], { env: deployEnv(tools) });
    assert.notEqual(r.code, 0);
    assert.match(r.stdout + r.stderr, /возвращаю pult-v1\.0\.0/);
    // Базы до выпуска не было: возвращать нечего, но молчать об этом нельзя.
    assert.match(r.stderr, /до выпуска базы не было.*восстановите базу из копии/);
    assert.match(readFileSync(join(dir, ".env"), "utf8"), /^PULT_VERSION=pult-v1\.0\.0$/m);
    assert.equal(readFileSync(join(dir, ".pult-version"), "utf8").trim(), "pult-v1.0.0");
    assert.equal(readFileSync(tools.running, "utf8").trim(), "pult-v1.0.0");
    const log = readFileSync(tools.log, "utf8");
    assert.equal((log.match(/compose -f .* up -d/g) ?? []).length, 2, log);
    assert.doesNotMatch(r.stdout + r.stderr, /super-secret-value/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("deploy.sh: первый выпуск без прежней версии не выдумывает откат", async () => {
  const dir = tmp("pult-deploy-first-");
  try {
    const tools = deployFixture(dir, { previous: null, badVersion: "pult-v1.2.0" });
    const r = await run("sh", [join(dir, "deploy.sh"), "pult-v1.2.0"], { env: deployEnv(tools) });
    assert.notEqual(r.code, 0);
    assert.match(r.stderr, /прежней версии нет/);
    assert.match(readFileSync(join(dir, ".env"), "utf8"), /^PULT_VERSION=pult-v1\.2\.0$/m);
    assert.equal((readFileSync(tools.log, "utf8").match(/compose -f .* up -d/g) ?? []).length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("deploy.sh: сбой pull не трогает .env и не поднимает контейнер", async () => {
  const dir = tmp("pult-deploy-pull-");
  try {
    const tools = deployFixture(dir, { previous: "pult-v1.0.0", pullFails: true });
    const r = await run("sh", [join(dir, "deploy.sh"), "pult-v1.2.0"], { env: deployEnv(tools) });
    assert.notEqual(r.code, 0);
    assert.match(readFileSync(join(dir, ".env"), "utf8"), /^PULT_VERSION=pult-v1\.0\.0$/m);
    assert.doesNotMatch(readFileSync(tools.log, "utf8"), / up /);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("deploy.sh: отказывается выпускать не-pult-v тег", async () => {
  const dir = tmp("pult-deploy-tag-");
  try {
    const tools = deployFixture(dir);
    const r = await run("sh", [join(dir, "deploy.sh"), "v1.2.3"], { env: deployEnv(tools) });
    assert.notEqual(r.code, 0);
    assert.match(r.stderr, /pult-v\*/);
    assert.equal(readFileSync(join(dir, ".env"), "utf8").includes("PULT_VERSION=pult-v1.2.0"), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("deploy.sh: занятый замок другого выпуска — ждёт и не трогает .env и контейнер", async () => {
  const dir = tmp("pult-deploy-lock-");
  let holder;
  let release;
  let holderDone;
  try {
    const tools = deployFixture(dir, { previous: "pult-v1.0.0" });
    const lockFile = join(dir, ".deploy.lock");
    const locked = join(dir, "lock-held");
    release = join(dir, "lock-release");
    const holderScript = `touch ${JSON.stringify(locked)}; while [ ! -f ${JSON.stringify(release)} ]; do sleep 0.05; done`;
    holder = execFile("flock", [lockFile, "sh", "-c", holderScript]);
    holderDone = new Promise((resolveDone) => holder.on("close", resolveDone));
    while (!existsSync(locked)) await new Promise((r) => setTimeout(r, 10));

    const r = await run("sh", [join(dir, "deploy.sh"), "pult-v1.2.0"], {
      env: { ...deployEnv(tools), PULT_LOCK_WAIT: "1" },
    });
    assert.notEqual(r.code, 0);
    assert.match(r.stderr, /другого выпуска/);
    assert.match(readFileSync(join(dir, ".env"), "utf8"), /^PULT_VERSION=pult-v1\.0\.0$/m);
    assert.equal(readFileSync(join(dir, ".pult-version"), "utf8").trim(), "pult-v1.0.0");
    assert.equal(existsSync(tools.log), false);
  } finally {
    if (release && existsSync(dir)) writeFileSync(release, "go");
    if (holderDone) await holderDone;
    if (holder) holder.kill();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("deploy.sh: новая версия подняла схему и не прошла /healthz", async () => {
  const dir = tmp("pult-deploy-migrate-");
  try {
    const tools = deployFixture(dir, {
      previous: "pult-v1.0.0",
      badVersion: "pult-v1.2.0",
      badMigration: true,
    });
    seedDb(tools.dataDir, 8);
    writeFileSync(join(dir, "docker-compose.yml"), "good-compose\n");
    writeFileSync(join(dir, "Caddyfile"), "good-caddy\n");

    const good = await run("sh", [join(dir, "deploy.sh"), "pult-v1.1.0"], {
      env: deployEnv(tools),
    });
    assert.equal(good.code, 0, good.stderr);
    assert.equal(dbState(tools.dataDir).version, 8);

    // scp-action заменил compose и Caddyfile до выпуска новой версии.
    writeFileSync(join(dir, "docker-compose.yml"), "broken-compose\n");
    writeFileSync(join(dir, "Caddyfile"), "broken-caddy\n");
    writeFileSync(join(tools.dataDir, "pult.sqlite.snapshot.tmp-old"), "брошенный снимок");
    writeFileSync(join(tools.dataDir, "pult.sqlite.snapshot.tmp-old-wal"), "wal");

    const r = await run("sh", [join(dir, "deploy.sh"), "pult-v1.2.0"], {
      env: deployEnv(tools),
    });
    assert.notEqual(r.code, 0);
    const output = r.stdout + r.stderr;
    assert.match(output, /возвращаю pult-v1\.1\.0/);
    assert.match(output, /база возвращена из снимка/);
    assert.doesNotMatch(output, /до выпуска базы не было/);
    assert.match(readFileSync(join(dir, ".env"), "utf8"), /^PULT_VERSION=pult-v1\.1\.0$/m);
    assert.equal(readFileSync(tools.running, "utf8").trim(), "pult-v1.1.0");
    assert.equal(readFileSync(join(dir, "docker-compose.yml"), "utf8"), "good-compose\n");
    assert.equal(readFileSync(join(dir, "Caddyfile"), "utf8"), "good-caddy\n");

    const state = dbState(tools.dataDir);
    assert.equal(state.version, 8);
    assert.deepEqual(state.ids, ["old-resource"]);
    assert.equal(statSync(join(tools.dataDir, "pult.sqlite")).mode & 0o777, 0o640);
    assert.equal(existsSync(join(tools.dataDir, "pult.sqlite-wal")), false);
    assert.equal(existsSync(join(tools.dataDir, "pult.sqlite-shm")), false);
    assert.equal(existsSync(join(tools.dataDir, "pult.sqlite.snapshot.tmp-old")), false);
    assert.equal(existsSync(join(tools.dataDir, "pult.sqlite.snapshot.tmp-old-wal")), false);
    const log = readFileSync(tools.log, "utf8");
    assert.match(log, /compose -f .* stop pult/);
    const health = await run(join(tools.bin, "curl"), []);
    assert.equal(health.code, 0);
    assert.match(health.stdout, /"version":"pult-v1\.1\.0"/);
    assert.doesNotMatch(output, /super-secret-value/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("deploy.sh: неудачный выпуск, поднявший схему, возвращает hub и все пространства к снимку", async () => {
  const dir = tmp("pult-deploy-spaces-rollback-");
  try {
    const tools = deployFixture(dir, {
      previous: "pult-v1.0.0",
      badVersion: "pult-v1.2.0",
      badMigration: true,
    });
    seedDb(tools.dataDir, 8);
    const hubPath = join(tools.dataDir, "hub.sqlite");
    seedHub(hubPath);
    const spaces = ["sp_one", "sp_two", "sp_three"].map((id) => ({
      id,
      path: join(tools.dataDir, "spaces", `${id}.sqlite`),
    }));
    for (const space of spaces) seedSpace(space.path);

    const good = await run("sh", [join(dir, "deploy.sh"), "pult-v1.1.0"], {
      env: deployEnv(tools),
    });
    assert.equal(good.code, 0, good.stderr);
    assert.deepEqual(hubState(hubPath), { version: 1, subs: ["owner-sub"] });
    for (const space of spaces) {
      assert.deepEqual(spaceState(space.path), { version: 8, ids: ["old-space-resource"] });
    }

    const bad = await run("sh", [join(dir, "deploy.sh"), "pult-v1.2.0"], {
      env: deployEnv(tools),
    });
    assert.notEqual(bad.code, 0);
    const output = bad.stdout + bad.stderr;
    assert.match(output, /возвращаю pult-v1\.1\.0/);
    assert.match(output, /база возвращена из снимка/);
    assert.equal(readFileSync(join(dir, ".pult-version"), "utf8").trim(), "pult-v1.1.0");
    assert.equal(readFileSync(tools.running, "utf8").trim(), "pult-v1.1.0");

    assert.deepEqual(dbState(tools.dataDir), { version: 8, ids: ["old-resource"] });
    assert.deepEqual(hubState(hubPath), { version: 1, subs: ["owner-sub"] });
    for (const space of spaces) {
      assert.deepEqual(spaceState(space.path), { version: 8, ids: ["old-space-resource"] });
      assert.equal(statSync(space.path).mode & 0o777, 0o640);
      assert.equal(existsSync(space.path + "-wal"), false);
      assert.equal(existsSync(space.path + "-shm"), false);
    }
    assert.equal(existsSync(hubPath + "-wal"), false);
    assert.equal(existsSync(hubPath + "-shm"), false);
    assert.doesNotMatch(output, /super-secret-value/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("deploy.sh: откат без смены схемы и неудачный снимок", async () => {
  const unchangedDir = tmp("pult-deploy-same-schema-");
  const snapshotDir = tmp("pult-deploy-snapshot-fail-");
  try {
    const unchanged = deployFixture(unchangedDir, {
      previous: "pult-v1.0.0",
      badVersion: "pult-v1.2.0",
      badMigration: false,
    });
    seedDb(unchanged.dataDir, 8);
    const r = await run("sh", [join(unchangedDir, "deploy.sh"), "pult-v1.2.0"], {
      env: deployEnv(unchanged),
    });
    assert.notEqual(r.code, 0);
    assert.match(r.stdout + r.stderr, /возвращаю pult-v1\.0\.0/);
    assert.equal(readFileSync(unchanged.running, "utf8").trim(), "pult-v1.0.0");
    const state = dbState(unchanged.dataDir);
    assert.equal(state.version, 8);
    assert.deepEqual(state.ids, ["new-data", "old-resource"]);
    const unchangedLog = readFileSync(unchanged.log, "utf8");
    assert.doesNotMatch(unchangedLog, /compose -f .* stop pult/);

    const failed = deployFixture(snapshotDir, {
      previous: "pult-v1.0.0",
      badVersion: "pult-v1.2.0",
      snapshotFails: true,
    });
    seedDb(failed.dataDir, 8);
    writeFileSync(failed.running, "pult-v1.0.0\n");
    const fail = await run("sh", [join(snapshotDir, "deploy.sh"), "pult-v1.2.0"], {
      env: deployEnv(failed),
    });
    assert.notEqual(fail.code, 0);
    assert.match(fail.stderr, /снимок базы/);
    assert.match(readFileSync(join(snapshotDir, ".env"), "utf8"), /^PULT_VERSION=pult-v1\.0\.0$/m);
    assert.equal(readFileSync(join(snapshotDir, ".pult-version"), "utf8").trim(), "pult-v1.0.0");
    assert.equal(readFileSync(failed.running, "utf8").trim(), "pult-v1.0.0");
    const failedLog = readFileSync(failed.log, "utf8");
    assert.doesNotMatch(failedLog, / up -d/);
    assert.deepEqual(dbState(failed.dataDir), { version: 8, ids: ["old-resource"] });
    const health = await run(join(failed.bin, "curl"), []);
    assert.equal(health.code, 0);
    assert.match(health.stdout, /"version":"pult-v1\.0\.0"/);
  } finally {
    rmSync(unchangedDir, { recursive: true, force: true });
    rmSync(snapshotDir, { recursive: true, force: true });
  }
});

test("deploy.sh: повторный выпуск того же тега со сломанным compose возвращает прежние файлы", async () => {
  const dir = tmp("pult-deploy-same-tag-");
  try {
    const tools = deployFixture(dir, { previous: "pult-v1.0.0" });
    seedDb(tools.dataDir, 8);
    writeFileSync(join(dir, "docker-compose.yml"), "good-compose\n");
    writeFileSync(join(dir, "Caddyfile"), "good-caddy\n");
    const good = await run("sh", [join(dir, "deploy.sh"), "pult-v1.1.0"], { env: deployEnv(tools) });
    assert.equal(good.code, 0, good.stderr);

    // Версия та же, поэтому /healthz ломается от самого файла compose.
    const curl = readFileSync(join(tools.bin, "curl"), "utf8").replace(
      "#!/bin/sh\n",
      `#!/bin/sh\ngrep -q broken ${JSON.stringify(join(dir, "docker-compose.yml"))} && exit 22\n`,
    );
    writeFileSync(join(tools.bin, "curl"), curl);
    writeFileSync(join(dir, "docker-compose.yml"), "broken-compose\n");
    writeFileSync(join(dir, "Caddyfile"), "broken-caddy\n");

    const r = await run("sh", [join(dir, "deploy.sh"), "pult-v1.1.0"], { env: deployEnv(tools) });
    assert.notEqual(r.code, 0);
    assert.match(r.stderr, /откат на pult-v1\.1\.0 подтверждён/);
    assert.equal(readFileSync(join(dir, "docker-compose.yml"), "utf8"), "good-compose\n");
    assert.equal(readFileSync(join(dir, "Caddyfile"), "utf8"), "good-caddy\n");
    assert.equal(readFileSync(join(dir, ".pult-version"), "utf8").trim(), "pult-v1.1.0");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("deploy.sh: сбой до запуска новой версии возвращает прежние compose и Caddyfile", async () => {
  for (const failure of [{ pullFails: true }, { snapshotFails: true }]) {
    const dir = tmp("pult-deploy-early-");
    try {
      const tools = deployFixture(dir, { previous: "pult-v1.0.0" });
      seedDb(tools.dataDir, 8);
      writeFileSync(join(dir, "docker-compose.yml"), "good-compose\n");
      writeFileSync(join(dir, "Caddyfile"), "good-caddy\n");
      const good = await run("sh", [join(dir, "deploy.sh"), "pult-v1.1.0"], { env: deployEnv(tools) });
      assert.equal(good.code, 0, good.stderr);

      fakeDeployTooling(dir, failure);
      writeFileSync(join(dir, "docker-compose.yml"), "new-compose\n");
      writeFileSync(join(dir, "Caddyfile"), "new-caddy\n");
      const r = await run("sh", [join(dir, "deploy.sh"), "pult-v1.2.0"], { env: deployEnv(tools) });
      assert.notEqual(r.code, 0);
      assert.equal(readFileSync(join(dir, "docker-compose.yml"), "utf8"), "good-compose\n");
      assert.equal(readFileSync(join(dir, "Caddyfile"), "utf8"), "good-caddy\n");
      assert.match(readFileSync(join(dir, ".env"), "utf8"), /^PULT_VERSION=pult-v1\.1\.0$/m);
      assert.equal(readFileSync(tools.running, "utf8").trim(), "pult-v1.1.0");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("pult-db.mjs: ошибка снимка и возврата не оставляет временных файлов", async () => {
  const dir = tmp("pult-db-temp-");
  try {
    const tool = join(deployDir, "pult-db.mjs");
    const snapshotPath = join(dir, "pult.sqlite.snapshot");
    const dbPath = seedDb(dir, 9);
    const names = () => readdirSync(dir).sort();

    // Место снимка занято каталогом: сам снимок готов, переименовать нельзя.
    mkdirSync(snapshotPath);
    const snap = await run(process.execPath, [tool, "snapshot", dbPath, snapshotPath]);
    assert.notEqual(snap.code, 0);
    assert.deepEqual(names(), ["pult.sqlite", "pult.sqlite.snapshot"]);

    // Возврат: копия рядом готова, но переименование не удалось. Подмена chown
    // нужна, чтобы тест доходил до него и не от root.
    rmSync(snapshotPath, { recursive: true });
    const ok = await run(process.execPath, [tool, "snapshot", dbPath, snapshotPath]);
    assert.equal(ok.code, 0, ok.stderr);
    rmSync(dbPath);
    writeFileSync(join(dir, "fail-rename.cjs"), [
      'const fs = require("node:fs");',
      'const { syncBuiltinESMExports } = require("node:module");',
      'fs.renameSync = () => { throw new Error("нет места"); };',
      "fs.chownSync = () => {};",
      "syncBuiltinESMExports();",
      "",
    ].join("\n"));
    const back = await run(process.execPath, [
      "--require",
      join(dir, "fail-rename.cjs"),
      tool,
      "restore",
      dbPath,
      snapshotPath,
    ]);
    assert.notEqual(back.code, 0);
    assert.deepEqual(names(), ["fail-rename.cjs", "pult.sqlite.snapshot"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("pult-db.mjs: сбой возврата посередине оставляет все базы набора как были", async () => {
  const dir = tmp("pult-db-atomic-");
  try {
    const tool = join(deployDir, "pult-db.mjs");
    const dbPath = seedDb(dir, 8);
    const hubPath = join(dir, "hub.sqlite");
    seedHub(hubPath);
    const spaces = ["sp_one", "sp_two"].map((id) => join(dir, "spaces", `${id}.sqlite`));
    for (const space of spaces) seedSpace(space);
    const snapshotPath = join(dir, "pult.sqlite.snapshot");
    const snap = await run(process.execPath, [tool, "snapshot", dbPath, snapshotPath]);
    assert.equal(snap.code, 0, snap.stderr);

    // Новая версия подняла схему во всех базах набора и добавила данные.
    const pult = new DatabaseSync(dbPath);
    pult.exec("PRAGMA user_version = 9");
    pult.prepare("INSERT INTO resources (id, kind, name) VALUES (?, ?, ?)").run(
      "new-version-data",
      "server",
      "Новая версия",
    );
    pult.close();
    const hub = new DatabaseSync(hubPath);
    hub.exec("PRAGMA user_version = 9");
    hub.prepare("INSERT INTO people (sub, name, space_id, created_at) VALUES (?, ?, ?, ?)").run(
      "new-hub-person",
      "Новый человек",
      "sp_new_person",
      "2026-12-26T00:00:00.000Z",
    );
    hub.close();
    for (const space of spaces) {
      const db = new DatabaseSync(space);
      db.exec("PRAGMA user_version = 9");
      db.prepare("INSERT INTO resources (id, kind, name) VALUES (?, ?, ?)").run(
        "new-space-resource",
        "server",
        "Данные новой версии",
      );
      db.close();
    }

    writeFileSync(join(dir, "fail-middle.cjs"), [
      'const fs = require("node:fs");',
      'const { syncBuiltinESMExports } = require("node:module");',
      "const orig = fs.renameSync;",
      "fs.renameSync = (src, dst) => {",
      '  const s = String(src); const d = String(dst);',
      '  if (d.endsWith("hub.sqlite") && s.includes(".restore-") && !s.includes(".restore-old-")) {',
      '    throw new Error("сбой посередине");',
      "  }",
      "  return orig(src, dst);",
      "};",
      "fs.chownSync = () => {};",
      "syncBuiltinESMExports();",
      "",
    ].join("\n"));

    const back = await run(process.execPath, [
      "--require",
      join(dir, "fail-middle.cjs"),
      tool,
      "restore",
      dbPath,
      snapshotPath,
    ]);
    assert.notEqual(back.code, 0);
    assert.match(back.stderr, /сбой посередине/);

    assert.deepEqual(dbState(dir), { version: 9, ids: ["new-version-data", "old-resource"] });
    assert.deepEqual(hubState(hubPath), { version: 9, subs: ["new-hub-person", "owner-sub"] });
    for (const space of spaces) {
      assert.deepEqual(spaceState(space), {
        version: 9,
        ids: ["new-space-resource", "old-space-resource"],
      });
    }
    const leftovers = [
      ...readdirSync(dir),
      ...readdirSync(join(dir, "spaces")).map((name) => `spaces/${name}`),
    ].filter((name) => name.includes(".restore-"));
    assert.deepEqual(leftovers, []);
    // Снимок остался целым для повторной попытки.
    const retryPreload = join(dir, "noop.cjs");
    writeFileSync(retryPreload, "require('node:module').syncBuiltinESMExports();\n");
    const retry = await run(process.execPath, [
      "--require",
      retryPreload,
      tool,
      "restore",
      dbPath,
      snapshotPath,
    ]);
    assert.equal(retry.code, 0, retry.stderr);
    assert.match(retry.stdout, /restored/);
    assert.deepEqual(dbState(dir), { version: 8, ids: ["old-resource"] });
    assert.deepEqual(hubState(hubPath), { version: 1, subs: ["owner-sub"] });
    for (const space of spaces) {
      assert.deepEqual(spaceState(space), { version: 8, ids: ["old-space-resource"] });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("pult-release.yml: сервер входит в ghcr.io через --password-stdin, токен не печатается, таймаут шага больше ожиданий deploy.sh", () => {
  const workflow = readFileSync(pultWorkflow, "utf8");
  const sshStep = workflow.slice(workflow.indexOf("Выпуск и проверка /healthz с откатом"));
  assert.ok(sshStep.length > 0, "не найден SSH-шаг выпуска");
  assert.match(sshStep, /GHCR_TOKEN:\s*\$\{\{\s*secrets\.GITHUB_TOKEN\s*\}\}/);
  assert.match(sshStep, /GHCR_USER:\s*\$\{\{\s*github\.actor\s*\}\}/);
  assert.match(sshStep, /envs:\s*[^\n]*GHCR_TOKEN[^\n]*GHCR_USER/);
  assert.match(
    sshStep,
    /printf '%s' "\$GHCR_TOKEN" \| docker login ghcr\.io -u "\$GHCR_USER" --password-stdin/,
  );
  assert.doesNotMatch(sshStep, /docker login[^\n]*\s-p\s/);

  const deployText = readFileSync(deployScript, "utf8");
  const lockWait = Number(deployText.match(/PULT_LOCK_WAIT:-([0-9]+)/)?.[1]);
  const attempts = Number(deployText.match(/PULT_HEALTH_ATTEMPTS:-([0-9]+)/)?.[1]);
  const interval = Number(deployText.match(/PULT_HEALTH_INTERVAL:-([0-9]+)/)?.[1]);
  const curlMax = Number(deployText.match(/curl -fsS --max-time ([0-9]+)/)?.[1]);
  assert.ok(lockWait > 0 && attempts > 0 && interval > 0 && curlMax > 0);
  const timeoutMinutes = Number(sshStep.match(/command_timeout:\s*(\d+)m/)?.[1]);
  assert.ok(timeoutMinutes > 0, "нет command_timeout");
  const needSeconds = lockWait + 2 * attempts * (curlMax + interval);
  assert.ok(
    timeoutMinutes * 60 > needSeconds,
    `command_timeout ${timeoutMinutes}m (${timeoutMinutes * 60}s) должен быть больше ${needSeconds}s`,
  );
});

test("deploy/README.md и .env.example: восстановление, сборщик своей копии и источники лимитов без значений", () => {
  const readme = readFileSync(join(deployDir, "README.md"), "utf8");
  const envExample = readFileSync(join(deployDir, ".env.example"), "utf8");
  const backupService = readFileSync(join(deployDir, "backup/pult-backup.service"), "utf8");

  assert.match(readme, /chown 10001:10001/);
  assert.match(readme, /pult\.sqlite-wal/);
  assert.match(readme, /pult\.sqlite-shm/);
  assert.match(readme, /--password-stdin/);
  assert.match(readme, /backup=[^\n]*pult-\*\.sqlite\|26/);
  assert.match(readme, /127\.0\.0\.1/);
  assert.match(readme, /PULT_TEAMCLAUDE_URL/);
  assert.match(readme, /PULT_TEAMCLAUDE_API_KEY/);
  assert.match(readme, /TIMEWEB_CLOUD_TOKEN/);
  assert.match(readme, /без них[^\n]*лимит|лимит[^\n]*не опрашива/i);

  for (const name of ["PULT_TEAMCLAUDE_URL", "PULT_TEAMCLAUDE_API_KEY", "TIMEWEB_CLOUD_TOKEN"]) {
    assert.match(envExample, new RegExp(`^${name}=$`, "m"));
    assert.match(readme, new RegExp(name));
  }
  assert.match(envExample, /127\.0\.0\.1/);
  assert.match(backupService, /^TimeoutStartSec=30min$/m);
});

// ── backup shell-обвязка ─────────────────────────────────────────────────────

test("pult-backup.sh: передаёт внешний каталог копий в контейнер и не молчит без него", async () => {
  const dir = tmp("pult-backup-sh-");
  try {
    const backupDir = join(dir, "external");
    mkdirSync(join(dir, "backup"));
    mkdirSync(backupDir);
    copyFileSync(backupScript, join(dir, "backup/pult-backup.sh"));
    writeFileSync(join(dir, ".env"), `PULT_BACKUP_DIR=${backupDir}\nPULT_VERSION=pult-v1.0.0\n`);
    const bin = join(dir, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "docker"), '#!/bin/sh\necho "$*"\nexit 0\n');
    writeFileSync(join(bin, "findmnt"), '#!/bin/sh\necho /mnt/pult-backups\nexit 0\n');
    chmodSync(join(bin, "docker"), 0o755);
    chmodSync(join(bin, "findmnt"), 0o755);
    const r = await run("sh", [join(dir, "backup/pult-backup.sh")], {
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
    });
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /compose -f .* run --rm --no-deps -T/);
    assert.match(r.stdout, new RegExp(`-v ${backupDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}:/backup:rw`));
    assert.match(r.stdout, /PULT_BACKUP_DIR=\/backup|backup-cli\.js/);

    writeFileSync(join(dir, ".env"), `PULT_BACKUP_DIR=${join(dir, "missing")}\n`);
    const missing = await run("sh", [join(dir, "backup/pult-backup.sh")], {
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
    });
    assert.notEqual(missing.code, 0);
    assert.match(missing.stderr, /не найден/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("pult-backup.sh: каталог на корневом диске (не смонтирован) — ошибка без запуска docker", async () => {
  const dir = tmp("pult-backup-unmounted-");
  try {
    const backupDir = join(dir, "external");
    mkdirSync(join(dir, "backup"));
    mkdirSync(backupDir);
    copyFileSync(backupScript, join(dir, "backup/pult-backup.sh"));
    writeFileSync(join(dir, ".env"), `PULT_BACKUP_DIR=${backupDir}\nPULT_VERSION=pult-v1.0.0\n`);
    const bin = join(dir, "bin");
    mkdirSync(bin);
    const dockerLog = join(dir, "docker.log");
    writeFileSync(join(bin, "docker"), `#!/bin/sh\necho "$*" >> ${JSON.stringify(dockerLog)}\nexit 0\n`);
    writeFileSync(join(bin, "findmnt"), '#!/bin/sh\necho /\nexit 0\n');
    chmodSync(join(bin, "docker"), 0o755);
    chmodSync(join(bin, "findmnt"), 0o755);
    const r = await run("sh", [join(dir, "backup/pult-backup.sh")], {
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
    });
    assert.notEqual(r.code, 0);
    assert.match(r.stderr, /не смонтирован/);
    assert.equal(existsSync(dockerLog), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("pult-backup.sh: пока идёт выпуск, копия ждёт замок и не запускает docker", async () => {
  const dir = tmp("pult-backup-lock-");
  const release = join(dir, "lock-release");
  let holderDone;
  try {
    const backupDir = join(dir, "external");
    mkdirSync(join(dir, "backup"));
    mkdirSync(backupDir);
    copyFileSync(backupScript, join(dir, "backup/pult-backup.sh"));
    writeFileSync(join(dir, ".env"), `PULT_BACKUP_DIR=${backupDir}\nPULT_VERSION=pult-v1.0.0\n`);
    const bin = join(dir, "bin");
    mkdirSync(bin);
    const dockerLog = join(dir, "docker.log");
    writeFileSync(join(bin, "docker"), `#!/bin/sh\necho "$*" >> ${JSON.stringify(dockerLog)}\nexit 0\n`);
    writeFileSync(join(bin, "findmnt"), "#!/bin/sh\necho /mnt/pult-backups\nexit 0\n");
    chmodSync(join(bin, "docker"), 0o755);
    chmodSync(join(bin, "findmnt"), 0o755);
    const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, PULT_LOCK_WAIT: "1" };

    const locked = join(dir, "lock-held");
    const holder = execFile("flock", [
      join(dir, ".deploy.lock"),
      "sh",
      "-c",
      `touch ${JSON.stringify(locked)}; while [ ! -f ${JSON.stringify(release)} ]; do sleep 0.05; done`,
    ]);
    holderDone = new Promise((resolveDone) => holder.on("close", resolveDone));
    while (!existsSync(locked)) await new Promise((r) => setTimeout(r, 10));

    const busy = await run("sh", [join(dir, "backup/pult-backup.sh")], { env });
    assert.notEqual(busy.code, 0);
    assert.match(busy.stderr, /идёт выпуск/);
    assert.equal(existsSync(dockerLog), false);

    writeFileSync(release, "go");
    await holderDone;
    const free = await run("sh", [join(dir, "backup/pult-backup.sh")], { env });
    assert.equal(free.code, 0, free.stderr);
    assert.match(readFileSync(dockerLog, "utf8"), /backup-cli\.js/);
  } finally {
    if (existsSync(dir)) writeFileSync(release, "go");
    if (holderDone) await holderDone;
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── watchdog ─────────────────────────────────────────────────────────────────

async function listen(handler) {
  const server = createServer(handler);
  await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const { port } = server.address();
  return { server, port, close: () => new Promise((r) => server.close(r)) };
}

async function watchdogHarness({ webhookStatuses = [], afterSeconds = 1 } = {}) {
  let healthy = true;
  const health = await listen((_req, res) => {
    res.writeHead(healthy ? 200 : 503, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: healthy }));
  });
  const messages = [];
  let webhookCalls = 0;
  const webhook = await listen((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const status = webhookStatuses[webhookCalls] ?? 204;
      webhookCalls += 1;
      if (status >= 200 && status < 300) messages.push(JSON.parse(body));
      res.writeHead(status);
      res.end();
    });
  });
  const dir = tmp("pult-watchdog-");
  const secretPath = "/hooks/tlhook_SECRET_TOKEN_1360";
  const webhookUrl = `http://127.0.0.1:${webhook.port}${secretPath}`;
  const env = {
    ...process.env,
    PULT_URL: `http://127.0.0.1:${health.port}`,
    PULT_WEBHOOK_URL: webhookUrl,
    PULT_WATCHDOG_STATE_DIR: join(dir, "state"),
    PULT_WATCHDOG_AFTER_SECONDS: String(afterSeconds),
    PULT_WATCHDOG_TIMEOUT: "2",
  };
  async function tick() {
    const r = await run("sh", [watchdogScript], { env });
    assert.equal(r.code, 0, r.stderr);
    assert.doesNotMatch(r.stdout + r.stderr, /tlhook_SECRET_TOKEN_1360/);
    const stateDir = join(dir, "state");
    if (readdirSync(stateDir).length > 0) {
      for (const name of readdirSync(stateDir)) {
        const content = readFileSync(join(stateDir, name), "utf8");
        assert.doesNotMatch(content, /tlhook_SECRET_TOKEN_1360/);
      }
    }
    return r;
  }
  async function cleanup() {
    await health.close();
    await webhook.close();
    rmSync(dir, { recursive: true, force: true });
  }
  return {
    messages,
    tick,
    cleanup,
    writeState: (content) => {
      mkdirSync(join(dir, "state"), { recursive: true });
      writeFileSync(join(dir, "state", "state"), content);
    },
    setHealthy: (v) => {
      healthy = v;
    },
    get webhookCalls() {
      return webhookCalls;
    },
  };
}

test("watchdog: 10 минут молчания и ответ — ровно два сообщения, вебхука нет в журнале", async () => {
  const h = await watchdogHarness({ afterSeconds: 2 });
  try {
    await h.tick(); // здоров
    assert.equal(h.messages.length, 0);
    h.setHealthy(false);
    await h.tick(); // первый сбой
    await new Promise((r) => setTimeout(r, 500));
    await h.tick(); // меньше порога — тишина
    assert.equal(h.messages.length, 0);
    await new Promise((r) => setTimeout(r, 2100));
    await h.tick(); // 5 минут истекли
    assert.equal(h.messages.length, 1);
    await h.tick(); // продолжает молчать — без повтора
    assert.equal(h.messages.length, 1);
    h.setHealthy(true);
    await h.tick(); // ответил
    assert.equal(h.messages.length, 2);
    await h.tick(); // снова здоров — тишина
    assert.equal(h.messages.length, 2);
    assert.equal(h.messages[0].level, "error");
    assert.equal(h.messages[1].level, "success");
    assert.match(h.messages[0].text, /^Нет ответа на \/healthz уже \d+ секунд[уы]?\.$/);
    assert.match(h.messages[1].text, /^Не отвечал \d+ секунд[уы]?\.$/);
  } finally {
    await h.cleanup();
  }
});

test("watchdog: время простоя словами — минуты и часы с верным окончанием", async () => {
  const cases = [
    [5 * 60 + 20, "Не отвечал 5 минут."],
    [12 * 60 + 20, "Не отвечал 12 минут."],
    [21 * 60 + 20, "Не отвечал 21 минуту."],
    [2 * 3600 + 20, "Не отвечал 2 часа."],
    [11 * 3600 + 3 * 60 + 20, "Не отвечал 11 часов 3 минуты."],
  ];
  for (const [downFor, text] of cases) {
    const h = await watchdogHarness();
    try {
      const first = Math.floor(Date.now() / 1000) - downFor;
      h.writeState(`first_failure=${first}\nnotified=1\n`);
      await h.tick();
      assert.deepEqual(h.messages.map((m) => m.text), [text]);
    } finally {
      await h.cleanup();
    }
  }
});

test("watchdog: короткая пропажа меньше порога — ноль сообщений", async () => {
  const h = await watchdogHarness();
  try {
    h.setHealthy(false);
    await h.tick();
    h.setHealthy(true);
    await h.tick();
    assert.equal(h.messages.length, 0);
  } finally {
    await h.cleanup();
  }
});

test("watchdog: вебхук 500 — повтор на следующем тике, без ложного восстановления", async () => {
  const h = await watchdogHarness({ webhookStatuses: [500, 204] });
  try {
    h.setHealthy(false);
    await h.tick();
    await new Promise((r) => setTimeout(r, 1100));
    await h.tick(); // 500 — сообщение не принято
    assert.equal(h.messages.length, 0);
    await h.tick(); // повтор — 204
    assert.equal(h.messages.length, 1);
    assert.equal(h.webhookCalls, 2);
  } finally {
    await h.cleanup();
  }
});

test("watchdog: без PULT_WEBHOOK_URL падает с понятной ошибкой и не печатает адрес", async () => {
  const dir = tmp("pult-watchdog-env-");
  try {
    const r = await run("sh", [watchdogScript], {
      env: {
        ...process.env,
        PULT_URL: "http://127.0.0.1:1",
        PULT_WEBHOOK_URL: "",
        PULT_WATCHDOG_STATE_DIR: join(dir, "state"),
      },
    });
    assert.notEqual(r.code, 0);
    assert.match(r.stderr, /PULT_WEBHOOK_URL/);
    assert.doesNotMatch(r.stdout + r.stderr, /tlhook_/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("pult-release.yml: вход в ghcr.io живёт в папке джобы и снимается в конце", () => {
  const workflow = readFileSync(pultWorkflow, "utf8");
  const own = workflow.indexOf('echo "DOCKER_CONFIG=$RUNNER_TEMP/docker" >> "$GITHUB_ENV"');
  const login = workflow.indexOf("name: Логин в ghcr.io");
  assert.ok(own > 0 && own < login, "DOCKER_CONFIG должен задаваться до входа");
  const logout = workflow.slice(workflow.indexOf("name: Выход из ghcr.io"));
  assert.match(logout, /if: always\(\)\s+run: docker logout ghcr\.io/);
});
