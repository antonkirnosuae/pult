import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, type IncomingMessage } from "node:http";
import { createServer as createTcpServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { resourceSchema } from "../contract/index.js";
import { buildApp, openDb } from "./app.js";
import type { PultDb } from "./db.js";
import { issueBuilderKey } from "./ingest.js";
import { upsertResource } from "./resources.repo.js";
import { latestMeasurements, listChecks } from "./telemetry.repo.js";

const here = dirname(fileURLToPath(import.meta.url));
const packageRoot = resolve(here, "../..");
const probeDir = resolve(packageRoot, "probe");
const probeScript = resolve(probeDir, "pult-probe.sh");
const AUTH = {
  ownerSub: "owner",
  oidcIssuer: "https://taskless.ru/api",
  oidcClientId: "tl_client",
  oidcClientSecret: "tlsec_secret",
  publicUrl: "http://127.0.0.1:3030",
};

const dirs: string[] = [];
const closers: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const close of closers.splice(0)) await close().catch(() => {});
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function writeExecutable(file: string, lines: string[]): void {
  writeFileSync(file, `${lines.join("\n")}\n`);
  chmodSync(file, 0o755);
}

async function startRealIngest(): Promise<{ url: string; db: PultDb; token: string }> {
  const db = openDb(":memory:");
  upsertResource(
    db,
    resourceSchema.parse({
      id: "srv",
      kind: "server",
      name: "Сервер",
      price: null,
      currency: null,
      period: "month",
      paidUntil: "2026-11-21",
      payment: "manual",
      ownership: "own",
    }),
  );
  const issued = issueBuilderKey(db, "srv", new Date());
  if (issued === null) throw new Error("не удалось выдать ключ сборщика");
  const app = await buildApp({
    db,
    config: { version: "0.1.0", webDir: join(tmpdir(), "pult-probe-no-web"), ...AUTH },
    now: () => new Date(),
  });
  const url = await app.listen({ host: "127.0.0.1", port: 0 });
  closers.push(async () => {
    await app.close();
  });
  return { url, db, token: issued.token };
}

type Captured = {
  method: string;
  url: string;
  headers: IncomingMessage["headers"];
  body: string;
};

async function startIngestServer(options: { serveScript?: boolean } = {}) {
  const requests: Captured[] = [];
  const probeFiles: Record<string, string> = options.serveScript
    ? {
        "/probe/pult-probe.sh": "pult-probe.sh",
        "/probe/pult-probe.service": "pult-probe.service",
        "/probe/pult-probe.timer": "pult-probe.timer",
      }
    : {};
  const server = createHttpServer((req, res) => {
    const probeFile = req.method === "GET" ? probeFiles[req.url ?? ""] : undefined;
    if (probeFile !== undefined) {
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
      res.end(readFileSync(join(probeDir, probeFile), "utf8"));
      return;
    }
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => {
      body += chunk;
    });
    req.on("end", () => {
      requests.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers, body });
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"ok":true}');
    });
  });
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("нет адреса сервера");
  closers.push(
    () =>
      new Promise<void>((resolveClose) => {
        server.closeAllConnections();
        server.close(() => resolveClose());
      }),
  );
  return { url: `http://127.0.0.1:${address.port}`, requests };
}

type RunResult = { status: number | null; stdout: string; stderr: string };

function runProbe(
  args: string[],
  env: Record<string, string>,
  timeoutMs = 20_000,
): Promise<RunResult> {
  return new Promise((resolveRun, reject) => {
    const child = spawn("sh", [probeScript, ...args], {
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`pult-probe завис: ${stderr}`));
    }, timeoutMs);
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("exit", (status) => {
      clearTimeout(timer);
      resolveRun({ status, stdout, stderr });
    });
  });
}

describe("probe/pult-probe.sh", () => {
  it("sh -n и shellcheck без ошибок", () => {
    const syntax = spawnSync("sh", ["-n", probeScript], { encoding: "utf8" });
    expect(syntax.status, syntax.stderr).toBe(0);
    const shellcheck = spawnSync("shellcheck", ["--version"], { encoding: "utf8" });
    if (shellcheck.status === 0) {
      const lint = spawnSync("shellcheck", [probeScript], { encoding: "utf8" });
      expect(lint.status, `${lint.stdout}\n${lint.stderr}`).toBe(0);
    }
  });

  it("проверки backup: старый, пустой и отсутствующий файл — не прошла; свежий непустой и маска — прошла", { timeout: 25_000 }, async () => {
    const dir = tempDir("pult-probe-backup-");
    const oldFile = join(dir, "old.sql");
    const emptyFile = join(dir, "empty.sql");
    const freshFile = join(dir, "fresh.sql");
    const missingFile = join(dir, "missing.sql");
    const backups = join(dir, "backups");
    mkdirSync(backups);
    const globOld = join(backups, "day-1.sql");
    const globFresh = join(backups, "day-2.sql");
    writeFileSync(oldFile, "old backup");
    const oldTime = new Date(Date.now() - 3 * 3600_000);
    const settledTime = new Date(Date.now() - 10 * 60_000);
    utimesSync(oldFile, oldTime, oldTime);
    writeFileSync(emptyFile, "");
    utimesSync(emptyFile, oldTime, oldTime);
    writeFileSync(freshFile, "fresh backup");
    utimesSync(freshFile, settledTime, settledTime);
    writeFileSync(globOld, "old glob");
    utimesSync(globOld, oldTime, oldTime);
    writeFileSync(globFresh, "fresh glob");
    utimesSync(globFresh, settledTime, settledTime);

    const server = await startIngestServer();
    const conf = join(dir, "pult-probe.conf");
    writeFileSync(
      conf,
      [
        `url=${server.url}`,
        "key=test-key",
        `backup=old|${oldFile}|1`,
        `backup=empty|${emptyFile}|1`,
        `backup=missing|${missingFile}|1`,
        `backup=fresh|${freshFile}|1`,
        `backup=glob|${backups}/*.sql|1`,
        "",
      ].join("\n"),
    );

    const result = await runProbe([], {
      PULT_PROBE_CONF: conf,
      PULT_PROBE_URL: "",
      PULT_PROBE_KEY: "",
    });
    expect(result.status, result.stderr).toBe(0);
    expect(server.requests).toHaveLength(1);
    const request = server.requests[0]!;
    expect(request.method).toBe("POST");
    expect(request.url).toBe("/ingest");
    expect(request.headers["x-pult-key"]).toBe("test-key");
    const payload = JSON.parse(request.body) as {
      measurement: Record<string, unknown>;
      checks: Array<{ kind: string; name: string; ok: boolean; error?: string }>;
    };
    expect(typeof payload.measurement.cpuPercent).toBe("number");
    expect(typeof payload.measurement.memoryUsedGb).toBe("number");
    expect(Number(payload.measurement.memoryTotalGb)).toBeGreaterThan(0);
    expect(typeof payload.measurement.diskPercent).toBe("number");
    expect(payload.measurement.rebootPending).toBeTypeOf("boolean");
    expect(Array.isArray(payload.measurement.failedServices)).toBe(true);
    expect(
      payload.measurement.containers === null ||
        typeof payload.measurement.containers === "number",
    ).toBe(true);

    const checks = new Map(payload.checks.map((check) => [check.name, check]));
    expect(checks.get("old")).toMatchObject({ kind: "backup", ok: false });
    expect(checks.get("empty")).toMatchObject({ kind: "backup", ok: false });
    expect(checks.get("missing")).toMatchObject({ kind: "backup", ok: false });
    expect(checks.get("fresh")).toMatchObject({ kind: "backup", ok: true });
    expect(checks.get("glob")).toMatchObject({ kind: "backup", ok: true });
    expect(checks.get("old")?.error).toBeTruthy();
  });

  it("свежие и пустые файлы копий: вчерашняя рядом со свежим пустым, единственный свежий — pending, пустой старше 2 минут — ошибка", { timeout: 25_000 }, async () => {
    const dir = tempDir("pult-probe-fresh-");
    const rolling = join(dir, "rolling");
    const pendingEmpty = join(dir, "pending-empty");
    const pendingPartial = join(dir, "pending-partial");
    const oldEmpty = join(dir, "old-empty");
    for (const sub of [rolling, pendingEmpty, pendingPartial, oldEmpty]) mkdirSync(sub);
    const oldTime = new Date(Date.now() - 3 * 3600_000);
    const olderTime = new Date(Date.now() - 10 * 3600_000);
    const rollingNewest = join(rolling, "old-3h.sql");
    const rollingOlder = join(rolling, "old-10h.sql");
    writeFileSync(rollingNewest, "old 3h backup");
    utimesSync(rollingNewest, oldTime, oldTime);
    writeFileSync(rollingOlder, "old 10h backup");
    utimesSync(rollingOlder, olderTime, olderTime);
    // Свежий пустой файл от pg_dump > файл рядом с готовой вчерашней копией.
    writeFileSync(join(rolling, "new.sql"), "");
    writeFileSync(join(pendingEmpty, "new.sql"), "");
    writeFileSync(join(pendingPartial, "new.sql"), "ещё пишется");
    const oldEmptyFile = join(oldEmpty, "empty.sql");
    writeFileSync(oldEmptyFile, "");
    utimesSync(oldEmptyFile, oldTime, oldTime);

    const server = await startIngestServer();
    const conf = join(dir, "pult-probe.conf");
    writeFileSync(
      conf,
      [
        `url=${server.url}`,
        "key=test-key",
        `backup=rolling|${rolling}/*.sql|5`,
        `backup=pending-empty|${pendingEmpty}/*.sql|5`,
        `backup=pending-partial|${pendingPartial}/*.sql|5`,
        `backup=old-empty|${oldEmpty}/*.sql|5`,
        "",
      ].join("\n"),
    );
    const result = await runProbe([], {
      PULT_PROBE_CONF: conf,
      PULT_PROBE_URL: "",
      PULT_PROBE_KEY: "",
    });
    expect(result.status, result.stderr).toBe(0);
    expect(server.requests).toHaveLength(1);
    const payload = JSON.parse(server.requests[0]!.body) as {
      checks: Array<{
        kind: string;
        name: string;
        ok: boolean;
        pending?: boolean;
        error?: string;
      }>;
    };
    const checks = new Map(payload.checks.map((check) => [check.name, check]));
    expect(checks.get("rolling")).toMatchObject({ kind: "backup", ok: true });
    expect(checks.get("rolling")?.pending).toBeUndefined();
    expect(checks.get("pending-empty")).toMatchObject({
      kind: "backup",
      ok: false,
      pending: true,
    });
    expect(checks.get("pending-partial")).toMatchObject({
      kind: "backup",
      ok: false,
      pending: true,
    });
    expect(checks.get("old-empty")).toMatchObject({ kind: "backup", ok: false });
    expect(checks.get("old-empty")?.pending).toBeUndefined();
    expect(checks.get("old-empty")?.error).toContain("файл пустой");
  });

  it("зависшая проверка копии: ошибка «каталог копий не отвечает», остальные проверки и замер уходят", { timeout: 25_000 }, async () => {
    const dir = tempDir("pult-probe-hung-backup-");
    const bin = join(dir, "bin");
    mkdirSync(bin);
    const realStat = spawnSync("sh", ["-c", "command -v stat"], { encoding: "utf8" }).stdout.trim();
    const realSleep = spawnSync("sh", ["-c", "command -v sleep"], { encoding: "utf8" }).stdout.trim();
    const hungFile = join(dir, "hung.sql");
    const goodFile = join(dir, "good.sql");
    writeFileSync(hungFile, "hung backup");
    writeFileSync(goodFile, "good backup");
    const settledTime = new Date(Date.now() - 10 * 60_000);
    utimesSync(goodFile, settledTime, settledTime);
    writeExecutable(join(bin, "stat"), [
      "#!/bin/sh",
      'case "$*" in',
      '  *"$HUNG_FILE"*) exec "$REAL_SLEEP" 30 ;;',
      "esac",
      'exec "$REAL_STAT" "$@"',
    ]);

    const server = await startIngestServer();
    const conf = join(dir, "pult-probe.conf");
    writeFileSync(
      conf,
      [
        `url=${server.url}`,
        "key=test-key",
        `backup=hung|${hungFile}|24`,
        `backup=good|${goodFile}|24`,
        "",
      ].join("\n"),
    );
    const startedAt = Date.now();
    const result = await runProbe(
      [],
      {
        PULT_PROBE_CONF: conf,
        PULT_PROBE_URL: "",
        PULT_PROBE_KEY: "",
        PATH: `${bin}:${process.env.PATH ?? ""}`,
        HUNG_FILE: hungFile,
        REAL_STAT: realStat,
        REAL_SLEEP: realSleep,
      },
      25_000,
    );
    const elapsed = Date.now() - startedAt;
    expect(result.status, result.stderr).toBe(0);
    expect(elapsed).toBeLessThan(20_000);
    expect(server.requests).toHaveLength(1);
    const payload = JSON.parse(server.requests[0]!.body) as {
      measurement: { cpuPercent: number };
      checks: Array<{ kind: string; name: string; ok: boolean; error?: string }>;
    };
    expect(typeof payload.measurement.cpuPercent).toBe("number");
    const checks = new Map(payload.checks.map((check) => [check.name, check]));
    expect(checks.get("hung")).toMatchObject({ kind: "backup", ok: false });
    expect(checks.get("hung")?.error).toBe("каталог копий не отвечает");
    expect(checks.get("good")).toMatchObject({ kind: "backup", ok: true });
  });

  it("пять и больше зависших копий подряд укладываются в TimeoutStartSec, общий запас времени обрывает остальные", { timeout: 120_000 }, async () => {
    // Запас 45 с: первые 4 копии по 10 с, пятая добирает остаток и тоже
    // получает ошибку; остальные копии, unit и connect уходят pending без ошибки.
    const serviceTemplate = readFileSync(join(probeDir, "pult-probe.service"), "utf8");
    const timeoutMatch = /^TimeoutStartSec=(\d+)$/m.exec(serviceTemplate);
    expect(timeoutMatch).not.toBeNull();
    const unitLimitMs = Number(timeoutMatch![1]) * 1000;
    expect(unitLimitMs).toBe(120_000);

    const dir = tempDir("pult-probe-many-hung-");
    const bin = join(dir, "bin");
    mkdirSync(bin);
    const realStat = spawnSync("sh", ["-c", "command -v stat"], { encoding: "utf8" }).stdout.trim();
    const realSleep = spawnSync("sh", ["-c", "command -v sleep"], { encoding: "utf8" }).stdout.trim();
    const hungCount = 9;
    const hungFiles = Array.from({ length: hungCount }, (_, index) =>
      join(dir, `hung-${index}.sql`),
    );
    for (const file of hungFiles) writeFileSync(file, "hung backup");
    const goodFile = join(dir, "good.sql");
    writeFileSync(goodFile, "good backup");
    const settledTime = new Date(Date.now() - 10 * 60_000);
    utimesSync(goodFile, settledTime, settledTime);
    writeExecutable(join(bin, "stat"), [
      "#!/bin/sh",
      'case "$*" in',
      '  *"$HUNG_DIR"/hung-*) exec "$REAL_SLEEP" 30 ;;',
      "esac",
      'exec "$REAL_STAT" "$@"',
    ]);

    const server = await startIngestServer();
    const conf = join(dir, "pult-probe.conf");
    writeFileSync(
      conf,
      [
        `url=${server.url}`,
        "key=test-key",
        `backup=good|${goodFile}|24`,
        ...hungFiles.map((file, index) => `backup=hung-${index}|${file}|24`),
        "unit=late-unit|late.service",
        "connect=late-connect|127.0.0.1:1",
        "",
      ].join("\n"),
    );
    const startedAt = Date.now();
    const result = await runProbe(
      [],
      {
        PULT_PROBE_CONF: conf,
        PULT_PROBE_URL: "",
        PULT_PROBE_KEY: "",
        PATH: `${bin}:${process.env.PATH ?? ""}`,
        HUNG_DIR: dir,
        REAL_STAT: realStat,
        REAL_SLEEP: realSleep,
      },
      115_000,
    );
    const elapsed = Date.now() - startedAt;
    expect(result.status, result.stderr).toBe(0);
    // Без общего запаса 9 зависших копий шли бы ~90 с плюс сборка замера;
    // с запасом 45 с остальные после его конца получают pending сразу.
    expect(elapsed).toBeLessThan(70_000);
    expect(elapsed).toBeLessThan(unitLimitMs);
    expect(server.requests).toHaveLength(1);
    const payload = JSON.parse(server.requests[0]!.body) as {
      checks: Array<{
        kind: string;
        name: string;
        ok: boolean;
        pending?: boolean;
        error?: string;
      }>;
    };
    const checks = new Map(payload.checks.map((check) => [check.name, check]));
    expect(checks.get("good")).toMatchObject({ kind: "backup", ok: true });
    for (let index = 0; index < 5; index += 1) {
      expect(checks.get(`hung-${index}`)).toMatchObject({ kind: "backup", ok: false });
      expect(checks.get(`hung-${index}`)?.error).toBe("каталог копий не отвечает");
    }
    for (let index = 5; index < hungCount; index += 1) {
      expect(checks.get(`hung-${index}`)).toMatchObject({
        kind: "backup",
        ok: false,
        pending: true,
      });
      expect(checks.get(`hung-${index}`)?.error).toBeUndefined();
    }
    expect(checks.get("late-unit")).toMatchObject({
      kind: "unit",
      ok: false,
      pending: true,
    });
    expect(checks.get("late-unit")?.error).toBeUndefined();
    expect(checks.get("late-connect")).toMatchObject({
      kind: "connection",
      ok: false,
      pending: true,
    });
    expect(checks.get("late-connect")?.error).toBeUndefined();
  });

  // Под root закрытых каталогов не бывает, проверять нечего.
  it.skipIf(process.getuid?.() === 0)("закрытый каталог копий отличается от пропавшего файла", { timeout: 25_000 }, async () => {
    const dir = tempDir("pult-probe-closed-");
    const closed = join(dir, "closed");
    mkdirSync(closed);
    writeFileSync(join(closed, "db.sql"), "dump");
    chmodSync(closed, 0o000);
    const server = await startIngestServer();
    const conf = join(dir, "pult-probe.conf");
    writeFileSync(
      conf,
      [
        `url=${server.url}`,
        "key=test-key",
        `backup=closed|${closed}/*.sql|1`,
        `backup=absent|${dir}/nowhere/*.sql|1`,
        "",
      ].join("\n"),
    );
    try {
      const result = await runProbe([], {
        PULT_PROBE_CONF: conf,
        PULT_PROBE_URL: "",
        PULT_PROBE_KEY: "",
      });
      expect(result.status, result.stderr).toBe(0);
    } finally {
      chmodSync(closed, 0o700);
    }
    const { checks } = JSON.parse(server.requests[0]!.body) as {
      checks: Array<{ name: string; error?: string }>;
    };
    expect(checks.find((check) => check.name === "closed")?.error).toContain("нет доступа");
    expect(checks.find((check) => check.name === "absent")?.error).toBe("файл не найден");
  });

  it("процент CPU: iowait — простой, системное время — занятость", { timeout: 25_000 }, async () => {
    const dir = tempDir("pult-probe-cpu-");
    const bin = join(dir, "bin");
    mkdirSync(bin);
    const realAwk = spawnSync("sh", ["-c", "command -v awk"], { encoding: "utf8" }).stdout.trim();
    // Поля /proc/stat: user nice system idle iowait irq softirq steal.
    // Дельты: user 100, system 200, idle 600, iowait 100, всего 1000 → занятость 30.0%.
    // Старая формула idle=system+idle дала бы 20.0%, без iowait — 40.0%.
    // Значения подобраны так, что подмена формулы только в одном из двух снимков тоже меняет итог.
    const stat1 = join(dir, "stat1");
    const stat2 = join(dir, "stat2");
    writeFileSync(stat1, "cpu  100 0 50 800 100 0 0 0 0 0\n");
    writeFileSync(stat2, "cpu  200 0 250 1400 200 0 0 0 0 0\n");
    writeExecutable(join(bin, "awk"), [
      "#!/bin/sh",
      'case "$1" in',
      "  *'^cpu '*)",
      '    n=$(cat "$CPU_STAT_COUNT" 2>/dev/null || echo 0)',
      "    n=$((n + 1))",
      '    echo "$n" > "$CPU_STAT_COUNT"',
      '    if [ "$n" -le 1 ]; then cat "$CPU_STAT_1"; else cat "$CPU_STAT_2"; fi | "$REAL_AWK" "$1"',
      "    exit $?",
      "    ;;",
      "esac",
      `exec "${realAwk}" "$@"`,
    ]);
    const sleepLog = join(dir, "sleep.log");
    writeExecutable(join(bin, "sleep"), ["#!/bin/sh", 'echo "$1" > "$SLEEP_LOG"']);

    const server = await startIngestServer();
    const conf = join(dir, "pult-probe.conf");
    writeFileSync(conf, [`url=${server.url}`, "key=test-key", ""].join("\n"));
    const result = await runProbe([], {
      PULT_PROBE_CONF: conf,
      PULT_PROBE_URL: "",
      PULT_PROBE_KEY: "",
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      REAL_AWK: realAwk,
      CPU_STAT_COUNT: join(dir, "count"),
      CPU_STAT_1: stat1,
      CPU_STAT_2: stat2,
      SLEEP_LOG: sleepLog,
    });
    expect(result.status, result.stderr).toBe(0);
    expect(server.requests).toHaveLength(1);
    const payload = JSON.parse(server.requests[0]!.body) as {
      measurement: { cpuPercent: number };
    };
    expect(payload.measurement.cpuPercent).toBe(30);
    expect(readFileSync(sleepLog, "utf8").trim()).toBe("5");
  });

  it("ядра и диск: числа из подставных /proc/cpuinfo и df; без них поля null, замер отправлен", { timeout: 25_000 }, async () => {
    const dir = tempDir("pult-probe-resources-");
    const bin = join(dir, "bin");
    mkdirSync(bin);
    const realAwk = spawnSync("sh", ["-c", "command -v awk"], { encoding: "utf8" }).stdout.trim();
    const cpuinfo = join(dir, "cpuinfo");
    writeFileSync(
      cpuinfo,
      Array.from({ length: 8 }, (_, index) => `processor\t: ${index}`).join("\n") + "\n",
    );
    writeExecutable(join(bin, "awk"), [
      "#!/bin/sh",
      'case "$*" in',
      "  *'/proc/cpuinfo'*)",
      '    if [ "${FAKE_CPUINFO_FAIL:-0}" = "1" ]; then exit 1; fi',
      '    exec "$REAL_AWK" "$1" "$FAKE_CPUINFO"',
      "    ;;",
      "esac",
      'exec "$REAL_AWK" "$@"',
    ]);
    writeExecutable(join(bin, "df"), [
      "#!/bin/sh",
      'if [ "${FAKE_DF_FAIL:-0}" = "1" ]; then exit 1; fi',
      'printf "Filesystem 1024-blocks Used Available Capacity Mounted on\\n"',
      'printf "fake 125829120 100000000 17825792 86%% /\\n"',
    ]);

    const server = await startIngestServer();
    const conf = join(dir, "pult-probe.conf");
    writeFileSync(conf, [`url=${server.url}`, "key=test-key", ""].join("\n"));
    const env = {
      PULT_PROBE_CONF: conf,
      PULT_PROBE_URL: "",
      PULT_PROBE_KEY: "",
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      REAL_AWK: realAwk,
      FAKE_CPUINFO: cpuinfo,
    };

    const filled = await runProbe([], env);
    expect(filled.status, filled.stderr).toBe(0);
    expect(server.requests).toHaveLength(1);
    const payload = JSON.parse(server.requests[0]!.body) as {
      measurement: {
        cpuCount: number | null;
        diskTotalGb: number | null;
        diskFreeGb: number | null;
        diskPercent: number;
      };
    };
    expect(payload.measurement.cpuCount).toBe(8);
    expect(payload.measurement.diskTotalGb).toBe(120);
    expect(payload.measurement.diskFreeGb).toBe(17);
    expect(payload.measurement.diskPercent).toBe(86);

    const empty = await runProbe([], {
      ...env,
      FAKE_CPUINFO_FAIL: "1",
      FAKE_DF_FAIL: "1",
    });
    expect(empty.status, empty.stderr).toBe(0);
    expect(server.requests).toHaveLength(2);
    const emptyPayload = JSON.parse(server.requests[1]!.body) as {
      measurement: {
        cpuCount: unknown;
        diskTotalGb: unknown;
        diskFreeGb: unknown;
        diskPercent: unknown;
        disks: unknown;
      };
    };
    expect(emptyPayload.measurement).toMatchObject({
      cpuCount: null,
      diskTotalGb: null,
      diskFreeGb: null,
      diskPercent: null,
      disks: null,
    });
  });

  it("disks: только настоящие ФС, tmpfs/overlay/squashfs/efivarfs/сеть и /boot* пропущены, устройство один раз с коротким путём", async () => {
    const dir = tempDir("pult-probe-disks-");
    const bin = join(dir, "bin");
    mkdirSync(bin);
    writeExecutable(join(bin, "sleep"), ["#!/bin/sh", "exit 0"]);
    writeExecutable(join(bin, "df"), [
      "#!/bin/sh",
      'printf "Filesystem Type 1024-blocks Used Available Capacity Mounted on\\n"',
      'printf "/dev/sda1 ext4 104857600 62914560 41943040 40%% /\\n"',
      'printf "/dev/sda1 ext4 104857600 62914560 41943040 40%% /mnt/root-copy\\n"',
      'printf "tmpfs tmpfs 16515072 1024 16514048 1%% /run\\n"',
      'printf "devtmpfs devtmpfs 1048576 0 1048576 0%% /dev\\n"',
      'printf "overlay overlay 104857600 1048576 103809024 1%% /var/lib/docker/overlay2/abc\\n"',
      'printf "squashfs squashfs 1024 1024 0 100%% /snap/core\\n"',
      'printf "efivarfs efivarfs 1024 10 1014 1%% /sys/firmware/efi/efivars\\n"',
      'printf "/dev/sda2 vfat 1048576 10240 1038336 1%% /boot/efi\\n"',
      'printf "server:/export nfs4 104857600 1048576 103809024 1%% /mnt/net\\n"',
      'printf "//nas/share cifs 104857600 1048576 103809024 1%% /mnt/smb\\n"',
      'printf "/dev/sdb1 ext4 209715200 195035136 14680064 93%% /mnt/backup/sub\\n"',
      'printf "/dev/sdb1 ext4 209715200 195035136 14680064 93%% /mnt/backup\\n"',
      'printf "/dev/sdc1 xfs 104857600 52428800 52428800 50%% /mnt/data\\n"',
    ]);

    const server = await startIngestServer();
    const conf = join(dir, "pult-probe.conf");
    writeFileSync(conf, [`url=${server.url}`, "key=test-key", ""].join("\n"));
    const result = await runProbe([], {
      PULT_PROBE_CONF: conf,
      PULT_PROBE_URL: "",
      PULT_PROBE_KEY: "",
      PATH: `${bin}:${process.env.PATH ?? ""}`,
    });
    expect(result.status, result.stderr).toBe(0);
    const payload = JSON.parse(server.requests[0]!.body) as {
      measurement: {
        diskPercent: number;
        diskTotalGb: number;
        diskFreeGb: number;
        disks: Array<{ mount: string; totalGb: number; freeGb: number; percent: number }>;
      };
    };
    expect(payload.measurement.disks).toEqual([
      { mount: "/", totalGb: 100, freeGb: 40, percent: 40 },
      { mount: "/mnt/backup", totalGb: 200, freeGb: 14, percent: 93 },
      { mount: "/mnt/data", totalGb: 100, freeGb: 50, percent: 50 },
    ]);
    expect(payload.measurement).toMatchObject({
      diskPercent: 40,
      diskTotalGb: 100,
      diskFreeGb: 40,
    });
  });

  it("disks: не больше 16 дисков, лишние отбрасываются", async () => {
    const dir = tempDir("pult-probe-disks-limit-");
    const bin = join(dir, "bin");
    mkdirSync(bin);
    writeExecutable(join(bin, "sleep"), ["#!/bin/sh", "exit 0"]);
    const rows: string[] = [];
    for (let i = 0; i < 20; i += 1) {
      rows.push(
        `printf "/dev/disk${i} ext4 104857600 52428800 52428800 50%% /mnt/disk${i}\\n"`,
      );
    }
    writeExecutable(join(bin, "df"), [
      "#!/bin/sh",
      'printf "Filesystem Type 1024-blocks Used Available Capacity Mounted on\\n"',
      'printf "/dev/root ext4 104857600 52428800 52428800 50%% /\\n"',
      ...rows,
    ]);

    const server = await startIngestServer();
    const conf = join(dir, "pult-probe.conf");
    writeFileSync(conf, [`url=${server.url}`, "key=test-key", ""].join("\n"));
    const result = await runProbe([], {
      PULT_PROBE_CONF: conf,
      PULT_PROBE_URL: "",
      PULT_PROBE_KEY: "",
      PATH: `${bin}:${process.env.PATH ?? ""}`,
    });
    expect(result.status, result.stderr).toBe(0);
    const payload = JSON.parse(server.requests[0]!.body) as {
      measurement: { disks: Array<{ mount: string }> };
    };
    expect(payload.measurement.disks).toHaveLength(16);
    expect(payload.measurement.disks[15]?.mount).toBe("/mnt/disk14");
  });

  it("зависший некорневой mount: остаётся в disks с null-полями, корень и остальные диски считаются, timeout с -k", { timeout: 25_000 }, async () => {
    const dir = tempDir("pult-probe-hung-mount-");
    const bin = join(dir, "bin");
    mkdirSync(bin);
    const realTimeout = spawnSync("sh", ["-c", "command -v timeout"], { encoding: "utf8" }).stdout.trim();
    const realAwk = spawnSync("sh", ["-c", "command -v awk"], { encoding: "utf8" }).stdout.trim();
    const dfLog = join(dir, "df.log");
    const timeoutLog = join(dir, "timeout.log");
    const mounts = join(dir, "mounts");
    writeFileSync(
      mounts,
      [
        "/dev/sda1 / ext4 rw 0 0",
        "/dev/sdb1 /mnt/backup ext4 rw 0 0",
        "/dev/sdc1 /mnt/data ext4 rw 0 0",
        "",
      ].join("\n"),
    );
    writeExecutable(join(bin, "awk"), [
      "#!/bin/sh",
      'case "$*" in',
      "  *'/proc/mounts'*)",
      '    exec "$REAL_AWK" "$1" "$FAKE_MOUNTS"',
      "    ;;",
      "esac",
      'exec "$REAL_AWK" "$@"',
    ]);
    writeExecutable(join(bin, "sleep"), ["#!/bin/sh", "exit 0"]);
    writeExecutable(join(bin, "timeout"), [
      "#!/bin/sh",
      'printf "%s\\n" "$*" >> "$TIMEOUT_LOG"',
      'exec "$REAL_TIMEOUT" "$@"',
    ]);
    writeExecutable(join(bin, "df"), [
      "#!/bin/sh",
      'printf "%s\\n" "$*" >> "$DF_LOG"',
      'case "$*" in',
      '  *" /")',
      '    printf "Filesystem Type 1024-blocks Used Available Capacity Mounted on\\n"',
      '    printf "/dev/sda1 ext4 104857600 9437184 95420416 91%% /\\n"',
      "    ;;",
      '  *" /mnt/data")',
      '    printf "Filesystem Type 1024-blocks Used Available Capacity Mounted on\\n"',
      '    printf "/dev/sdc1 xfs 104857600 52428800 52428800 50%% /mnt/data\\n"',
      "    ;;",
      "  *) /bin/sleep 10 ;;",
      "esac",
    ]);

    const server = await startIngestServer();
    const conf = join(dir, "pult-probe.conf");
    writeFileSync(conf, [`url=${server.url}`, "key=test-key", ""].join("\n"));
    const result = await runProbe([], {
      PULT_PROBE_CONF: conf,
      PULT_PROBE_URL: "",
      PULT_PROBE_KEY: "",
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      DF_LOG: dfLog,
      TIMEOUT_LOG: timeoutLog,
      REAL_TIMEOUT: realTimeout,
      REAL_AWK: realAwk,
      FAKE_MOUNTS: mounts,
    });
    expect(result.status, result.stderr).toBe(0);
    const payload = JSON.parse(server.requests[0]!.body) as {
      measurement: {
        diskPercent: number;
        diskTotalGb: number | null;
        diskFreeGb: number | null;
        disks: Array<{
          mount: string;
          totalGb: number | null;
          freeGb: number | null;
          percent: number | null;
        }> | null;
      };
    };
    expect(payload.measurement).toMatchObject({
      diskPercent: 91,
      diskTotalGb: 100,
      diskFreeGb: 91,
      disks: [
        { mount: "/", totalGb: 100, freeGb: 91, percent: 91 },
        { mount: "/mnt/backup", totalGb: null, freeGb: null, percent: null },
        { mount: "/mnt/data", totalGb: 100, freeGb: 50, percent: 50 },
      ],
    });

    // Общего df без точки монтирования нет: иначе зависший раздел убил бы все диски.
    const dfArgs = readFileSync(dfLog, "utf8").trim().split("\n");
    expect(dfArgs).toContain("-PkT /");
    expect(dfArgs.every((line) => line.trim() !== "-PkT")).toBe(true);
    // timeout получил -k: зависший NFS добивается SIGKILL, а не ждёт вечно.
    const timeoutArgs = readFileSync(timeoutLog, "utf8").trim().split("\n");
    expect(timeoutArgs.some((line) => line.startsWith("-k "))).toBe(true);
  });

  it("ошибка df на некорневом mount: диск остаётся в списке с null-полями, корень считается", async () => {
    const dir = tempDir("pult-probe-mount-fail-");
    const bin = join(dir, "bin");
    mkdirSync(bin);
    const realAwk = spawnSync("sh", ["-c", "command -v awk"], { encoding: "utf8" }).stdout.trim();
    const mounts = join(dir, "mounts");
    writeFileSync(
      mounts,
      ["/dev/sda1 / ext4 rw 0 0", "/dev/sdb1 /mnt/backup ext4 rw 0 0", ""].join("\n"),
    );
    writeExecutable(join(bin, "awk"), [
      "#!/bin/sh",
      'case "$*" in',
      "  *'/proc/mounts'*)",
      '    exec "$REAL_AWK" "$1" "$FAKE_MOUNTS"',
      "    ;;",
      "esac",
      'exec "$REAL_AWK" "$@"',
    ]);
    writeExecutable(join(bin, "sleep"), ["#!/bin/sh", "exit 0"]);
    writeExecutable(join(bin, "df"), [
      "#!/bin/sh",
      'case "$*" in',
      '  *" /")',
      '    printf "Filesystem Type 1024-blocks Used Available Capacity Mounted on\\n"',
      '    printf "/dev/sda1 ext4 104857600 52428800 52428800 50%% /\\n"',
      "    ;;",
      "  *) exit 1 ;;",
      "esac",
    ]);

    const server = await startIngestServer();
    const conf = join(dir, "pult-probe.conf");
    writeFileSync(conf, [`url=${server.url}`, "key=test-key", ""].join("\n"));
    const result = await runProbe([], {
      PULT_PROBE_CONF: conf,
      PULT_PROBE_URL: "",
      PULT_PROBE_KEY: "",
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      REAL_AWK: realAwk,
      FAKE_MOUNTS: mounts,
    });
    expect(result.status, result.stderr).toBe(0);
    const payload = JSON.parse(server.requests[0]!.body) as {
      measurement: {
        diskPercent: number | null;
        diskTotalGb: number | null;
        diskFreeGb: number | null;
        disks: Array<{
          mount: string;
          totalGb: number | null;
          freeGb: number | null;
          percent: number | null;
        }> | null;
      };
    };
    expect(payload.measurement).toMatchObject({
      diskPercent: 50,
      diskTotalGb: 100,
      diskFreeGb: 50,
      disks: [
        { mount: "/", totalGb: 100, freeGb: 50, percent: 50 },
        { mount: "/mnt/backup", totalGb: null, freeGb: null, percent: null },
      ],
    });
  });

  it("проверки unit и connect: активная/отработавшая/упавшая/несуществующая/не запускавшаяся служба, открытый/закрытый порт", { timeout: 25_000 }, async () => {
    const dir = tempDir("pult-probe-checks-");
    const bin = join(dir, "bin");
    mkdirSync(bin);
    // Свойства служб: LoadState ActiveState Result ExecMainStatus ExitTimestamp Type TriggeredBy.
    const units: Record<string, string[]> = {
      good: ["loaded", "active", "success", "0", "", "simple", ""],
      ran: ["loaded", "inactive", "success", "0", "Sat 2026-12-26 00:00:00 UTC", "oneshot", ""],
      timed: ["loaded", "inactive", "success", "0", "Sat 2026-12-26 00:00:00 UTC", "simple", "timed.timer"],
      never: ["loaded", "inactive", "success", "0", "", "oneshot", ""],
      running: ["loaded", "activating", "success", "0", "", "oneshot", ""],
      stopped: ["loaded", "inactive", "success", "0", "Sat 2026-12-26 00:00:00 UTC", "simple", ""],
      bad: ["loaded", "failed", "exit-code", "1", "Sat 2026-12-26 00:00:00 UTC", "oneshot", ""],
      missing: ["not-found", "inactive", "success", "0", "", "", ""],
      // Состояние не пришло, остальное похоже на отработавшую по таймеру.
      blank: ["loaded", "", "success", "0", "Sat 2026-12-26 00:00:00 UTC", "oneshot", "blank.timer"],
    };
    const props = [
      "LoadState",
      "ActiveState",
      "Result",
      "ExecMainStatus",
      "ExecMainExitTimestamp",
      "Type",
      "TriggeredBy",
    ];
    writeExecutable(join(bin, "systemctl"), [
      "#!/bin/sh",
      '[ "$1" = "show" ] || exit 0',
      'for service in "$@"; do :; done',
      'case "$service" in',
      "  hung.service) exec sleep 30 ;;",
      "  broken.service) exit 1 ;;",
      // Порядок строк намеренно не тот, в котором их спрашивают.
      ...Object.entries(units).map(
        ([name, values]) =>
          `  ${name}.service) printf '%s\\n' ${props
            .map((prop, index) => `'${prop}=${values[index]}'`)
            .reverse()
            .join(" ")} ;;`,
      ),
      "esac",
      "exit 0",
    ]);

    const tcp = createTcpServer();
    await new Promise<void>((resolveListen) => tcp.listen(0, "127.0.0.1", resolveListen));
    const openAddress = tcp.address();
    if (openAddress === null || typeof openAddress === "string") throw new Error("нет tcp адреса");
    closers.push(() => new Promise<void>((resolveClose) => tcp.close(() => resolveClose())));

    const closedTcp = createTcpServer();
    await new Promise<void>((resolveListen) => closedTcp.listen(0, "127.0.0.1", resolveListen));
    const closedAddress = closedTcp.address();
    if (closedAddress === null || typeof closedAddress === "string") throw new Error("нет tcp адреса");
    await new Promise<void>((resolveClose) => closedTcp.close(() => resolveClose()));

    const ingest = await startRealIngest();
    const conf = join(dir, "pult-probe.conf");
    writeFileSync(
      conf,
      [
        `url=${ingest.url}`,
        `key=${ingest.token}`,
        "unit=good|good.service",
        "unit=ran|ran.service",
        "unit=timed|timed.service",
        "unit=never|never.service",
        "unit=running|running.service",
        "unit=stopped|stopped.service",
        "unit=bad|bad.service",
        "unit=missing|missing.service",
        "unit=blank|blank.service",
        "unit=hung|hung.service",
        "unit=broken|broken.service",
        `connect=open|127.0.0.1:${openAddress.port}`,
        `connect=closed|127.0.0.1:${closedAddress.port}`,
        "",
      ].join("\n"),
    );

    const result = await runProbe([], {
      PULT_PROBE_CONF: conf,
      PULT_PROBE_URL: "",
      PULT_PROBE_KEY: "",
      PATH: `${bin}:${process.env.PATH ?? ""}`,
    });
    expect(result.status, result.stderr).toBe(0);
    expect(latestMeasurements(ingest.db)).toHaveLength(1);
    const checks = new Map(listChecks(ingest.db).map((check) => [check.target, check]));
    expect(checks.get("good")).toMatchObject({ kind: "unit", lastErrorAt: null });
    expect(checks.get("good")?.lastSuccessAt).not.toBeNull();
    expect(checks.get("ran")).toMatchObject({ kind: "unit", lastErrorAt: null });
    expect(checks.get("ran")?.lastSuccessAt).not.toBeNull();
    expect(checks.get("timed")?.lastSuccessAt).not.toBeNull();
    // Судить рано: ни зелёная, ни красная.
    for (const name of ["never", "running"]) {
      expect(checks.get(name)).toMatchObject({ kind: "unit", lastSuccessAt: null, lastErrorAt: null });
    }
    // Постоянная служба остановлена с кодом 0 — это тоже поломка.
    expect(checks.get("stopped")).toMatchObject({ kind: "unit", lastSuccessAt: null });
    expect(checks.get("stopped")?.lastError).toContain("не работает");
    expect(checks.get("bad")).toMatchObject({ kind: "unit", lastSuccessAt: null });
    expect(checks.get("bad")?.lastErrorAt).not.toBeNull();
    expect(checks.get("missing")).toMatchObject({ kind: "unit", lastSuccessAt: null });
    expect(checks.get("missing")?.lastErrorAt).not.toBeNull();
    expect(checks.get("missing")?.lastError).toContain("not-found");
    // Нет ответа — это не «в порядке» и не поломка самой службы.
    for (const name of ["blank", "hung", "broken"]) {
      expect(checks.get(name), name).toMatchObject({
        kind: "unit",
        lastSuccessAt: null,
        lastError: "systemctl не отвечает",
      });
    }
    expect(checks.get("open")).toMatchObject({ kind: "connection", lastErrorAt: null });
    expect(checks.get("open")?.lastSuccessAt).not.toBeNull();
    expect(checks.get("closed")).toMatchObject({ kind: "connection", lastSuccessAt: null });
    expect(checks.get("closed")?.lastErrorAt).not.toBeNull();
  });

  it("сервер отдаёт сборщик и шаблоны юнитов без входа", async () => {
    const db = openDb(":memory:");
    const app = await buildApp({
      db,
      config: { version: "0.1.0", webDir: join(tmpdir(), "pult-probe-no-web"), ...AUTH },
    });
    try {
      for (const file of ["pult-probe.sh", "pult-probe.service", "pult-probe.timer", "pult-payments.sh", "pult-balance.sh"]) {
        const response = await app.inject({ method: "GET", url: `/probe/${file}` });
        expect(response.statusCode).toBe(200);
        expect(response.body).toBe(readFileSync(join(probeDir, file), "utf8"));
      }
    } finally {
      await app.close();
    }
  });

  it("установка без root обновляет, сохраняет проверки, включает linger, --remove убирает всё своё", async () => {
    const home = tempDir("pult-probe-home-");
    const systemRoot = tempDir("pult-probe-systemd-");
    mkdirSync(join(systemRoot, "run", "systemd", "system"), { recursive: true });
    const binDir = tempDir("pult-probe-bin-");
    const log = join(binDir, "calls.log");
    const bin = join(binDir, "bin");
    mkdirSync(bin);
    writeExecutable(join(bin, "systemctl"), [
      "#!/bin/sh",
      'echo "systemctl $*" >> "$FAKE_LOG"',
      "exit 0",
    ]);
    writeExecutable(join(bin, "loginctl"), [
      "#!/bin/sh",
      'echo "loginctl $*" >> "$FAKE_LOG"',
      "exit 0",
    ]);
    writeExecutable(join(bin, "id"), [
      "#!/bin/sh",
      'if [ "$1" = "-un" ]; then echo testuser; exit 0; fi',
      'exec /usr/bin/id "$@"',
    ]);
    const env = {
      HOME: home,
      PULT_PROBE_ROOT: systemRoot,
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      FAKE_LOG: log,
    };
    const server = await startIngestServer({ serveScript: true });
    const conf = join(home, ".config", "pult-probe.conf");
    mkdirSync(dirname(conf), { recursive: true });
    writeFileSync(conf, "backup=my|/var/backups/my.sql|24\n");

    const first = await runProbe([server.url, "key-one"], env);
    expect(first.status, first.stderr).toBe(0);
    const probeBin = join(home, ".local", "bin", "pult-probe.sh");
    expect(existsSync(probeBin)).toBe(true);
    const servicePath = join(home, ".config", "systemd", "user", "pult-probe.service");
    const timerPath = join(home, ".config", "systemd", "user", "pult-probe.timer");
    expect(existsSync(servicePath)).toBe(true);
    expect(existsSync(timerPath)).toBe(true);
    let content = readFileSync(conf, "utf8");
    expect(content).toContain(`url=${server.url}`);
    expect(content).toContain("key=key-one");
    expect(content).toContain("backup=my|/var/backups/my.sql|24");
    const service = readFileSync(servicePath, "utf8");
    const template = readFileSync(join(probeDir, "pult-probe.service"), "utf8");
    expect(service).toBe(
      template
        .replace("@PULT_SANDBOX@", "#")
        .replace("@PULT_USER@", "#")
        .replace("@PULT_GROUP@", "#")
        .replace("@PULT_ENV@", `Environment="PULT_PROBE_CONF=${conf}"`)
        .replace("@PULT_EXEC@", `"${probeBin}"`),
    );
    // Пользовательскому systemd ProtectSystem недоступен (226/NAMESPACE).
    expect(service).not.toContain("ProtectSystem");
    expect(service).not.toContain("PrivateTmp");
    expect(service).toContain("NoNewPrivileges=yes");
    expect(service).toContain("TimeoutStartSec=120");
    expect(readFileSync(timerPath, "utf8")).toBe(
      readFileSync(join(probeDir, "pult-probe.timer"), "utf8"),
    );
    const calls = readFileSync(log, "utf8");
    expect(calls).toContain("systemctl --user enable --now pult-probe.timer");
    expect(calls).toContain("loginctl enable-linger testuser");

    const second = await runProbe([server.url, "key-two"], env);
    expect(second.status, second.stderr).toBe(0);
    content = readFileSync(conf, "utf8");
    expect(content).toContain("key=key-two");
    expect(content).not.toContain("key=key-one");
    expect(content).toContain("backup=my|/var/backups/my.sql|24");

    const removed = await runProbe(["--remove"], env);
    expect(removed.status, removed.stderr).toBe(0);
    expect(existsSync(probeBin)).toBe(false);
    expect(existsSync(conf)).toBe(false);
    expect(existsSync(servicePath)).toBe(false);
    expect(existsSync(timerPath)).toBe(false);
  });

  it("установка без root предупреждает, если linger не включился", async () => {
    const home = tempDir("pult-probe-linger-home-");
    const systemRoot = tempDir("pult-probe-linger-systemd-");
    mkdirSync(join(systemRoot, "run", "systemd", "system"), { recursive: true });
    const binDir = tempDir("pult-probe-linger-bin-");
    const bin = join(binDir, "bin");
    mkdirSync(bin);
    writeExecutable(join(bin, "systemctl"), ["#!/bin/sh", "exit 0"]);
    writeExecutable(join(bin, "loginctl"), ["#!/bin/sh", "exit 1"]);
    writeExecutable(join(bin, "id"), [
      "#!/bin/sh",
      'if [ "$1" = "-un" ]; then echo testuser; exit 0; fi',
      'exec /usr/bin/id "$@"',
    ]);
    const server = await startIngestServer({ serveScript: true });
    const result = await runProbe([server.url, "key"], {
      HOME: home,
      PULT_PROBE_ROOT: systemRoot,
      PATH: `${bin}:${process.env.PATH ?? ""}`,
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toContain("linger");
  });

  it("root-установка даёт группу docker только по флагу --docker и ставит юниты из шаблонов", async () => {
    const root = tempDir("pult-probe-root-");
    mkdirSync(join(root, "run", "systemd", "system"), { recursive: true });
    const home = tempDir("pult-probe-root-home-");
    const binDir = tempDir("pult-probe-root-bin-");
    const log = join(binDir, "calls.log");
    const bin = join(binDir, "bin");
    mkdirSync(bin);
    writeExecutable(join(bin, "id"), [
      "#!/bin/sh",
      'case "$*" in',
      '  "-u") echo 0 ;;',
      '  "-u pult-probe") echo 999 ;;',
      '  "-gn pult-probe") echo pult-probe ;;',
      '  "-un") echo root ;;',
      "  *) exit 1 ;;",
      "esac",
    ]);
    writeExecutable(join(bin, "getent"), [
      "#!/bin/sh",
      'if [ "$1" = "group" ] && [ "$2" = "docker" ]; then',
      '  if [ "${FAKE_DOCKER_GROUP:-1}" = "1" ]; then echo "docker:x:999:"; exit 0; fi',
      "fi",
      "exit 2",
    ]);
    writeExecutable(join(bin, "usermod"), [
      "#!/bin/sh",
      'echo "usermod $*" >> "$FAKE_LOG"',
      "exit 0",
    ]);
    writeExecutable(join(bin, "systemctl"), [
      "#!/bin/sh",
      'echo "systemctl $*" >> "$FAKE_LOG"',
      "exit 0",
    ]);
    writeExecutable(join(bin, "loginctl"), [
      "#!/bin/sh",
      'echo "loginctl $*" >> "$FAKE_LOG"',
      "exit 0",
    ]);
    const env = {
      HOME: home,
      PULT_PROBE_ROOT: root,
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      FAKE_LOG: log,
    };
    const server = await startIngestServer({ serveScript: true });

    const first = await runProbe([server.url, "root-key"], env);
    expect(first.status, first.stderr).toBe(0);
    expect(readFileSync(log, "utf8")).not.toContain("usermod");
    expect(existsSync(join(root, "usr", "local", "bin", "pult-probe.sh"))).toBe(true);
    const conf = join(root, "etc", "pult-probe.conf");
    expect(readFileSync(conf, "utf8")).toContain("key=root-key");
    const service = readFileSync(
      join(root, "etc", "systemd", "system", "pult-probe.service"),
      "utf8",
    );
    expect(service).toContain("User=pult-probe");
    expect(service).toContain("Group=pult-probe");
    expect(service).toContain("ExecStart=/usr/local/bin/pult-probe.sh");
    expect(service).toContain("TimeoutStartSec=120");
    expect(service).toContain("NoNewPrivileges=yes");
    expect(service).toContain("ProtectSystem=strict");
    expect(service).toContain("PrivateTmp=yes");
    expect(service).not.toContain("@PULT_");
    expect(service).not.toContain("Environment=");
    expect(
      readFileSync(join(root, "etc", "systemd", "system", "pult-probe.timer"), "utf8"),
    ).toBe(readFileSync(join(probeDir, "pult-probe.timer"), "utf8"));
    expect(readFileSync(log, "utf8")).toContain("systemctl enable --now pult-probe.timer");

    const second = await runProbe([server.url, "root-key-2", "--docker"], env);
    expect(second.status, second.stderr).toBe(0);
    expect(readFileSync(conf, "utf8")).toContain("key=root-key-2");
    const usermodCalls = readFileSync(log, "utf8")
      .split("\n")
      .filter((line) => line.startsWith("usermod "));
    expect(usermodCalls).toEqual(["usermod -aG docker pult-probe"]);

    const noGroup = await runProbe([server.url, "root-key-3", "--docker"], {
      ...env,
      FAKE_DOCKER_GROUP: "0",
    });
    expect(noGroup.status, noGroup.stderr).toBe(0);
    expect(readFileSync(log, "utf8").match(/^usermod /gm)).toHaveLength(1);

    const typo = await runProbe([server.url, "root-key-4", "--dokcer"], env);
    expect(typo.status).not.toBe(0);
    expect(readFileSync(conf, "utf8")).toContain("key=root-key-3");
  });

  it("переустановка без --docker убирает созданного установщиком pult-probe из группы docker, чужого пользователя не трогает", async () => {
    const setupRootEnv = (prefix: string, userExists: boolean) => {
      const root = tempDir(`${prefix}-root-`);
      mkdirSync(join(root, "run", "systemd", "system"), { recursive: true });
      const home = tempDir(`${prefix}-home-`);
      const binDir = tempDir(`${prefix}-bin-`);
      const log = join(binDir, "calls.log");
      const state = join(binDir, "state");
      mkdirSync(state);
      if (userExists) writeFileSync(join(state, "user"), "yes");
      const bin = join(binDir, "bin");
      mkdirSync(bin);
      writeExecutable(join(bin, "id"), [
        "#!/bin/sh",
        'case "$*" in',
        '  "-u") echo 0 ;;',
        '  "-u pult-probe")',
        '    if [ -f "$FAKE_STATE/user" ]; then echo 999; exit 0; fi',
        "    exit 1 ;;",
        '  "-gn pult-probe")',
        '    if [ -f "$FAKE_STATE/user" ]; then echo pult-probe; exit 0; fi',
        "    exit 1 ;;",
        '  "-Gn pult-probe")',
        '    if [ -f "$FAKE_STATE/user" ]; then',
        '      if [ -f "$FAKE_STATE/docker" ]; then echo "pult-probe docker"; else echo "pult-probe"; fi',
        "      exit 0",
        "    fi",
        "    exit 1 ;;",
        '  "-un") echo root ;;',
        "  *) exit 1 ;;",
        "esac",
      ]);
      writeExecutable(join(bin, "getent"), [
        "#!/bin/sh",
        'if [ "$1" = "group" ] && [ "$2" = "docker" ]; then echo "docker:x:999:"; exit 0; fi',
        'if [ "$1" = "group" ] && [ "$2" = "pult-probe" ]; then',
        '  if [ -f "$FAKE_STATE/group" ]; then echo "pult-probe:x:998:"; exit 0; fi',
        "fi",
        "exit 2",
      ]);
      writeExecutable(join(bin, "groupadd"), [
        "#!/bin/sh",
        'echo "groupadd $*" >> "$FAKE_LOG"',
        ': > "$FAKE_STATE/group"',
        "exit 0",
      ]);
      writeExecutable(join(bin, "useradd"), [
        "#!/bin/sh",
        'echo "useradd $*" >> "$FAKE_LOG"',
        ': > "$FAKE_STATE/user"',
        "exit 0",
      ]);
      writeExecutable(join(bin, "usermod"), [
        "#!/bin/sh",
        'echo "usermod $*" >> "$FAKE_LOG"',
        'case "$*" in',
        '  "-aG docker pult-probe") : > "$FAKE_STATE/docker" ;;',
        "esac",
        "exit 0",
      ]);
      writeExecutable(join(bin, "gpasswd"), [
        "#!/bin/sh",
        'echo "gpasswd $*" >> "$FAKE_LOG"',
        'case "$1 $2 $3" in',
        '  "-a pult-probe docker") : > "$FAKE_STATE/docker" ;;',
        '  "-d pult-probe docker") rm -f "$FAKE_STATE/docker" ;;',
        "esac",
        "exit 0",
      ]);
      writeExecutable(join(bin, "systemctl"), [
        "#!/bin/sh",
        'echo "systemctl $*" >> "$FAKE_LOG"',
        "exit 0",
      ]);
      writeExecutable(join(bin, "loginctl"), [
        "#!/bin/sh",
        'echo "loginctl $*" >> "$FAKE_LOG"',
        "exit 0",
      ]);
      writeExecutable(join(bin, "chown"), ["#!/bin/sh", "exit 0"]);
      const env = {
        HOME: home,
        PULT_PROBE_ROOT: root,
        PATH: `${bin}:${process.env.PATH ?? ""}`,
        FAKE_LOG: log,
        FAKE_STATE: state,
      };
      return { root, env, log, state };
    };

    const server = await startIngestServer({ serveScript: true });

    const ours = setupRootEnv("pult-probe-ours", false);
    const created = await runProbe([server.url, "key-1"], ours.env);
    expect(created.status, created.stderr).toBe(0);
    expect(existsSync(join(ours.state, "user"))).toBe(true);
    expect(existsSync(join(ours.root, "etc", "pult-probe.created-user"))).toBe(true);
    expect(readFileSync(ours.log, "utf8")).not.toContain("usermod");

    const withDocker = await runProbe([server.url, "key-2", "--docker"], ours.env);
    expect(withDocker.status, withDocker.stderr).toBe(0);
    expect(readFileSync(ours.log, "utf8")).toContain("usermod -aG docker pult-probe");
    expect(existsSync(join(ours.state, "docker"))).toBe(true);

    const withoutDocker = await runProbe([server.url, "key-3"], ours.env);
    expect(withoutDocker.status, withoutDocker.stderr).toBe(0);
    expect(readFileSync(ours.log, "utf8")).toContain("gpasswd -d pult-probe docker");
    expect(existsSync(join(ours.state, "docker"))).toBe(false);

    // Чужой pult-probe (не создан нашим установщиком): явный --docker добавляет
    // группу, но переустановка без флага чужие группы не трогает.
    const foreign = setupRootEnv("pult-probe-foreign", true);
    writeFileSync(join(foreign.state, "group"), "yes");
    const foreignDocker = await runProbe([server.url, "foreign-1", "--docker"], foreign.env);
    expect(foreignDocker.status, foreignDocker.stderr).toBe(0);
    expect(readFileSync(foreign.log, "utf8")).toContain("usermod -aG docker pult-probe");
    expect(existsSync(join(foreign.state, "docker"))).toBe(true);
    const foreignNoFlag = await runProbe([server.url, "foreign-2"], foreign.env);
    expect(foreignNoFlag.status, foreignNoFlag.stderr).toBe(0);
    expect(readFileSync(foreign.log, "utf8")).not.toContain("gpasswd -d");
    expect(readFileSync(foreign.log, "utf8")).not.toContain("usermod -G");
    expect(existsSync(join(foreign.state, "docker"))).toBe(true);
  });
});
