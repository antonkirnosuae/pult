import { spawn, spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, type IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const here = dirname(fileURLToPath(import.meta.url));
const packageRoot = resolve(here, "../..");
const probeDir = resolve(packageRoot, "probe");
const paymentsScript = resolve(probeDir, "pult-payments.sh");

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
    const child = spawn("sh", [paymentsScript], {
      env: { ...process.env, PULT_PAYMENTS_CONF: configPath, ...env },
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
      reject(new Error(`pult-payments завис: ${stderr}`));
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
  payments: unknown,
  keys: Record<string, string>,
  options: { configMode?: number; paymentsRaw?: string; configRaw?: string } = {},
): { configPath: string; paymentsPath: string } {
  const paymentsPath = join(dir, "payments.json");
  if (options.paymentsRaw === undefined) {
    writeFileSync(paymentsPath, JSON.stringify(payments));
  } else {
    writeFileSync(paymentsPath, options.paymentsRaw);
  }
  const configPath = join(dir, "pult-payments.conf");
  writeFileSync(
    configPath,
    options.configRaw ?? JSON.stringify({ url, payments: paymentsPath, keys }),
  );
  chmodSync(configPath, options.configMode ?? 0o600);
  return { configPath, paymentsPath };
}

function sentBodies(requests: Captured[]): Array<Record<string, unknown>> {
  return requests.map((request) => JSON.parse(request.body) as Record<string, unknown>);
}

describe("probe/pult-payments.sh", () => {
  it("sh -n и shellcheck без ошибок", () => {
    const syntax = spawnSync("sh", ["-n", paymentsScript], { encoding: "utf8" });
    expect(syntax.status, syntax.stderr).toBe(0);
    const shellcheck = spawnSync("shellcheck", ["--version"], { encoding: "utf8" });
    if (shellcheck.status === 0) {
      const lint = spawnSync("shellcheck", [paymentsScript], { encoding: "utf8" });
      expect(lint.status, `${lint.stdout}\n${lint.stderr}`).toBe(0);
    }
  });

  it("по каждому name отправляет только самую позднюю оплату и только разрешённые поля", async () => {
    const server = await startPult();
    const dir = tempDir("pult-payments-latest-");
    const { configPath } = writeFixture(
      dir,
      server.url,
      {
        payments: [
          { name: "Alpha", amount: 10, currency: "RUB", paidAt: "2026-11-01", paidUntil: "2026-12-01", extra: "drop" },
          { name: "Beta", amount: 4, currency: "EUR", paidAt: "2026-11-05", note: "drop" },
          { name: "Alpha", amount: 20.5, currency: "USD", paidAt: "2026-11-15", paidUntil: "2026-12-15", secret: "drop" },
          { name: "Beta", amount: 6, currency: "EUR", paidAt: "2026-11-12" },
        ],
      },
      { Alpha: "key-alpha-test", Beta: "key-beta-test" },
    );

    const result = await runCollector(configPath);
    expect(result.status, result.stderr).toBe(0);
    expect(server.requests).toHaveLength(2);
    const byKey = new Map(
      server.requests.map((request) => [request.headers["x-pult-key"], request]),
    );

    const alpha = byKey.get("key-alpha-test");
    expect(alpha).toBeDefined();
    expect(alpha?.method).toBe("POST");
    expect(alpha?.url).toBe("/ingest/payment");
    expect(alpha?.headers["content-type"]).toContain("application/json");
    expect(JSON.parse(alpha?.body ?? "")).toEqual({
      amount: 20.5,
      currency: "USD",
      paidAt: "2026-11-15",
      paidUntil: "2026-12-15",
    });

    const beta = byKey.get("key-beta-test");
    expect(beta).toBeDefined();
    expect(JSON.parse(beta?.body ?? "")).toEqual({
      amount: 6,
      currency: "EUR",
      paidAt: "2026-11-12",
    });
    expect(Object.keys(JSON.parse(beta?.body ?? "") as object).sort()).toEqual([
      "amount",
      "currency",
      "paidAt",
    ]);
  });

  it("неизвестное name и неверные поля пропускает с сообщением без содержимого, остальные отправляет", async () => {
    const server = await startPult();
    const dir = tempDir("pult-payments-invalid-");
    const { configPath } = writeFixture(
      dir,
      server.url,
      {
        payments: [
          { name: "UnknownPlanXYZ", amount: 987654.321, currency: "RUB", paidAt: "2031-07-07", marker: "SECRET-UNKNOWN" },
          { name: "Alpha", amount: "SECRET-STRING", currency: "RUB", paidAt: "2026-11-10", marker: "SECRET-BAD-AMOUNT" },
          { name: "Alpha", amount: 11, currency: "GBP", paidAt: "2026-11-11", marker: "SECRET-BAD-CURRENCY" },
          { name: "Alpha", amount: 12, currency: "RUB", paidAt: "2026-02-30", marker: "SECRET-BAD-DATE" },
          { name: "Beta", amount: 13, currency: "RUB", paidAt: "2026-11-12", paidUntil: "not-a-date", marker: "SECRET-BAD-UNTIL" },
          { name: "Beta", amount: 5, currency: "RUB", paidAt: "2026-11-03" },
          { name: "Beta", amount: 9, currency: "RUB", paidAt: "2026-11-20", paidUntil: "2026-12-20" },
          { name: "Alpha", amount: 21, currency: "RUB", paidAt: "2026-11-14" },
          "SECRET-NOT-AN-OBJECT",
        ],
      },
      { Alpha: "key-alpha-test", Beta: "key-beta-test" },
    );

    const result = await runCollector(configPath);
    expect(result.status, result.stderr).toBe(0);
    const combined = `${result.stdout}\n${result.stderr}`;
    expect(combined).toContain("пропущена");
    for (const marker of [
      "UnknownPlanXYZ",
      "987654.321",
      "2031-07-07",
      "SECRET-",
    ]) {
      expect(combined).not.toContain(marker);
    }

    expect(server.requests).toHaveLength(2);
    const byKey = new Map(
      server.requests.map((request) => [request.headers["x-pult-key"], request]),
    );
    expect(JSON.parse(byKey.get("key-alpha-test")?.body ?? "")).toEqual({
      amount: 21,
      currency: "RUB",
      paidAt: "2026-11-14",
    });
    expect(JSON.parse(byKey.get("key-beta-test")?.body ?? "")).toEqual({
      amount: 9,
      currency: "RUB",
      paidAt: "2026-11-20",
      paidUntil: "2026-12-20",
    });
  });

  it("битый JSON, неверная структура и отсутствующий файл: ничего не отправляет, код не 0", async () => {
    const server = await startPult();
    const dir = tempDir("pult-payments-broken-");
    const keys = { Alpha: "key-alpha-test" };

    const broken = writeFixture(dir, server.url, null, keys, {
      paymentsRaw: '{"payments":[{"name":"Alpha"',
    });
    const brokenResult = await runCollector(broken.configPath);
    expect(brokenResult.status).not.toBe(0);
    expect(brokenResult.stderr).toContain("pult-payments:");
    expect(server.requests).toHaveLength(0);

    const badShape = writeFixture(dir, server.url, { payments: "SECRET-NOT-ARRAY" }, keys);
    const badShapeResult = await runCollector(badShape.configPath);
    expect(badShapeResult.status).not.toBe(0);
    expect(server.requests).toHaveLength(0);
    expect(`${badShapeResult.stdout}\n${badShapeResult.stderr}`).not.toContain("SECRET-NOT-ARRAY");

    const missingPath = join(dir, "missing.json");
    const missingConfig = join(dir, "missing.conf");
    writeFileSync(
      missingConfig,
      JSON.stringify({ url: server.url, payments: missingPath, keys }),
    );
    chmodSync(missingConfig, 0o600);
    const missingResult = await runCollector(missingConfig);
    expect(missingResult.status).not.toBe(0);
    expect(server.requests).toHaveLength(0);
  });

  it("пустой список оплат ничего не отправляет и завершается с кодом 0", async () => {
    const server = await startPult();
    const dir = tempDir("pult-payments-empty-");
    const { configPath } = writeFixture(
      dir,
      server.url,
      { payments: [] },
      { Alpha: "key-alpha-test" },
    );
    const result = await runCollector(configPath);
    expect(result.status, result.stderr).toBe(0);
    expect(server.requests).toHaveLength(0);
  });

  it("файл настроек не с правами 600 и неверный файл настроек отклоняются без отправки и без эха ключа", async () => {
    const server = await startPult();
    const dir = tempDir("pult-payments-conf-");
    const weak = writeFixture(
      dir,
      server.url,
      { payments: [{ name: "Alpha", amount: 1, currency: "RUB", paidAt: "2026-11-01" }] },
      { Alpha: "SECRET-KEY-VALUE" },
      { configMode: 0o644 },
    );
    const weakResult = await runCollector(weak.configPath);
    expect(weakResult.status).not.toBe(0);
    expect(server.requests).toHaveLength(0);
    expect(`${weakResult.stdout}\n${weakResult.stderr}`).not.toContain("SECRET-KEY-VALUE");

    const badConfig = writeFixture(dir, server.url, { payments: [] }, {}, {
      configRaw: '{"url":"http://127.0.0.1","keys":{"Alpha":"SECRET-KEY-VALUE"}}',
    });
    const badConfigResult = await runCollector(badConfig.configPath);
    expect(badConfigResult.status).not.toBe(0);
    expect(server.requests).toHaveLength(0);
    expect(`${badConfigResult.stdout}\n${badConfigResult.stderr}`).not.toContain("SECRET-KEY-VALUE");
  });

  it("сбой отправки по одному name не мешает остальным и даёт код не 0", async () => {
    const server = await startPult((key) => (key === "key-fails" ? 500 : 200));
    const dir = tempDir("pult-payments-partial-");
    const { configPath } = writeFixture(
      dir,
      server.url,
      {
        payments: [
          { name: "Broken", amount: 1, currency: "RUB", paidAt: "2026-11-01" },
          { name: "Fine", amount: 2, currency: "RUB", paidAt: "2026-11-02" },
        ],
      },
      { Broken: "key-fails", Fine: "key-works" },
    );
    const result = await runCollector(configPath);
    expect(result.status).not.toBe(0);
    expect(server.requests).toHaveLength(2);
    expect(sentBodies(server.requests)).toEqual(
      expect.arrayContaining([
        { amount: 1, currency: "RUB", paidAt: "2026-11-01" },
        { amount: 2, currency: "RUB", paidAt: "2026-11-02" },
      ]),
    );
    expect(`${result.stdout}\n${result.stderr}`).not.toContain("key-fails");
  });
});
