import { spawn, spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, type IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const here = dirname(fileURLToPath(import.meta.url));
const packageRoot = resolve(here, "../..");
const probeDir = resolve(packageRoot, "probe");
const balanceScript = resolve(probeDir, "pult-balance.sh");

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

type Captured = {
  method: string;
  url: string;
  headers: IncomingMessage["headers"];
  body: string;
};

async function startPult(statusForKey: (key: string) => number = () => 200) {
  const requests: Captured[] = [];
  const server = createHttpServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => {
      body += chunk;
    });
    req.on("end", () => {
      requests.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers, body });
      const key = req.headers["x-pult-key"];
      const status = statusForKey(typeof key === "string" ? key : "");
      res.writeHead(status, { "content-type": "application/json" });
      res.end(status === 200 ? '{"ok":true}' : '{"error":"test_failure"}');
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

function runCollector(
  configPath: string,
  env: Record<string, string> = {},
  timeoutMs = 20_000,
): Promise<RunResult> {
  return new Promise((resolveRun, reject) => {
    const child = spawn("sh", [balanceScript], {
      env: { ...process.env, PULT_BALANCE_CONF: configPath, ...env },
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
      reject(new Error(`pult-balance завис: ${stderr}`));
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

function writeFixture(
  dir: string,
  url: string,
  measurement: unknown,
  key: string,
  options: { configMode?: number; measurementRaw?: string; configRaw?: string } = {},
): { configPath: string; measurementPath: string } {
  const measurementPath = join(dir, "measurement.json");
  if (options.measurementRaw === undefined) {
    writeFileSync(measurementPath, JSON.stringify(measurement));
  } else {
    writeFileSync(measurementPath, options.measurementRaw);
  }
  const configPath = join(dir, "pult-balance.conf");
  writeFileSync(
    configPath,
    options.configRaw ?? JSON.stringify({ url, file: measurementPath, key }),
  );
  chmodSync(configPath, options.configMode ?? 0o600);
  return { configPath, measurementPath };
}

describe("probe/pult-balance.sh", () => {
  it("sh -n и shellcheck без ошибок", () => {
    const syntax = spawnSync("sh", ["-n", balanceScript], { encoding: "utf8" });
    expect(syntax.status, syntax.stderr).toBe(0);
    const shellcheck = spawnSync("shellcheck", ["--version"], { encoding: "utf8" });
    if (shellcheck.status === 0) {
      const lint = spawnSync("shellcheck", [balanceScript], { encoding: "utf8" });
      expect(lint.status, `${lint.stdout}\n${lint.stderr}`).toBe(0);
    }
  });

  it("отправляет только balance и measuredAt, игнорируя остальные поля файла", async () => {
    const server = await startPult();
    const dir = tempDir("pult-balance-fields-");
    const { configPath } = writeFixture(
      dir,
      server.url,
      {
        available_usd: 123.45,
        measured_at: "2026-11-18T09:30:00.000Z",
        cost_usd: 999,
        topups_usd: 777,
        cap_usd: 1000,
        secret_marker: "SECRET-EXTRA-FIELD",
      },
      "key-balance-test",
    );

    const result = await runCollector(configPath);
    expect(result.status, result.stderr).toBe(0);
    expect(server.requests).toHaveLength(1);
    const request = server.requests[0]!;
    expect(request.method).toBe("POST");
    expect(request.url).toBe("/ingest/balance");
    expect(request.headers["x-pult-key"]).toBe("key-balance-test");
    expect(request.headers["content-type"]).toContain("application/json");
    const body = JSON.parse(request.body) as Record<string, unknown>;
    expect(body).toEqual({
      balance: 123.45,
      measuredAt: "2026-11-18T09:30:00.000Z",
    });
    expect(Object.keys(body).sort()).toEqual(["balance", "measuredAt"]);
    expect(`${result.stdout}\n${result.stderr}`).not.toContain("SECRET-EXTRA-FIELD");
  });

  it("битый JSON, нет нужных полей и неверные значения: ничего не отправляет, ошибка без содержимого", async () => {
    const server = await startPult();
    const dir = tempDir("pult-balance-broken-");
    const cases: Array<{ name: string; options: { measurementRaw?: string; measurement?: unknown } }> = [
      { name: "broken json", options: { measurementRaw: '{"available_usd": 12.5, "measured_at": "SECRET-BROKEN"' } },
      { name: "no available_usd", options: { measurement: { measured_at: "2026-11-18T09:30:00.000Z", marker: "SECRET-NO-AMOUNT" } } },
      { name: "no measured_at", options: { measurement: { available_usd: 12.5, marker: "SECRET-NO-TIME" } } },
      { name: "negative", options: { measurement: { available_usd: -5, measured_at: "2026-11-18T09:30:00.000Z", marker: "SECRET-NEGATIVE" } } },
      { name: "string amount", options: { measurement: { available_usd: "SECRET-STRING", measured_at: "2026-11-18T09:30:00.000Z" } } },
      { name: "not object", options: { measurement: ["SECRET-ARRAY"] } },
      { name: "bad time", options: { measurement: { available_usd: 5, measured_at: "SECRET-DATE" } } },
    ];
    for (const item of cases) {
      const dirForCase = tempDir("pult-balance-case-");
      const fixture = writeFixture(
        dirForCase,
        server.url,
        item.options.measurement ?? null,
        "key-balance-test",
        item.options.measurementRaw === undefined
          ? {}
          : { measurementRaw: item.options.measurementRaw },
      );
      const result = await runCollector(fixture.configPath);
      expect(result.status, item.name).not.toBe(0);
      expect(result.stderr, item.name).toContain("pult-balance:");
      expect(`${result.stdout}\n${result.stderr}`, item.name).not.toContain("SECRET-");
    }
    expect(server.requests).toHaveLength(0);

    const missingPath = join(dir, "missing.json");
    const missingConfig = join(dir, "missing.conf");
    writeFileSync(
      missingConfig,
      JSON.stringify({ url: server.url, file: missingPath, key: "key-balance-test" }),
    );
    chmodSync(missingConfig, 0o600);
    const missingResult = await runCollector(missingConfig);
    expect(missingResult.status).not.toBe(0);
    expect(server.requests).toHaveLength(0);
  });

  it("файл настроек не с правами 600 и неверный файл настроек отклоняются без отправки и без эха ключа", async () => {
    const server = await startPult();
    const dir = tempDir("pult-balance-conf-");
    const weak = writeFixture(
      dir,
      server.url,
      { available_usd: 10, measured_at: "2026-11-18T09:30:00.000Z" },
      "SECRET-KEY-VALUE",
      { configMode: 0o644 },
    );
    const weakResult = await runCollector(weak.configPath);
    expect(weakResult.status).not.toBe(0);
    expect(server.requests).toHaveLength(0);
    expect(`${weakResult.stdout}\n${weakResult.stderr}`).not.toContain("SECRET-KEY-VALUE");

    const badConfig = writeFixture(dir, server.url, { available_usd: 10, measured_at: "2026-11-18T09:30:00.000Z" }, "", {
      configRaw: JSON.stringify({ url: "ftp://127.0.0.1", file: weak.measurementPath, key: "SECRET-KEY-VALUE" }),
    });
    const badConfigResult = await runCollector(badConfig.configPath);
    expect(badConfigResult.status).not.toBe(0);
    expect(server.requests).toHaveLength(0);
    expect(`${badConfigResult.stdout}\n${badConfigResult.stderr}`).not.toContain("SECRET-KEY-VALUE");

    const missingKey = writeFixture(dir, server.url, { available_usd: 10, measured_at: "2026-11-18T09:30:00.000Z" }, "", {
      configRaw: JSON.stringify({ url: server.url, file: weak.measurementPath }),
    });
    const missingKeyResult = await runCollector(missingKey.configPath);
    expect(missingKeyResult.status).not.toBe(0);
    expect(server.requests).toHaveLength(0);
  });

  it("сбой отправки даёт код не 0 и не светит ключ в выводе", async () => {
    const server = await startPult(() => 500);
    const dir = tempDir("pult-balance-fail-");
    const { configPath } = writeFixture(
      dir,
      server.url,
      { available_usd: 10, measured_at: "2026-11-18T09:30:00.000Z" },
      "SECRET-KEY-FAILS",
    );
    const result = await runCollector(configPath);
    expect(result.status).not.toBe(0);
    expect(server.requests).toHaveLength(1);
    expect(`${result.stdout}\n${result.stderr}`).not.toContain("SECRET-KEY-FAILS");
    expect(result.stderr).toContain("500");
  });

});
