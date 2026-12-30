import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { saveConnection } from "./connections.repo.js";
import { openDb } from "./db.js";
import { runImport } from "./import.js";
import { listProjects } from "./projects.repo.js";
import { getResource, listResources, upsertResource } from "./resources.repo.js";
import { parseMasterKey } from "./sealed-box.js";
import { connectionServiceEnabled, resourceSchema, type ConnectionService } from "../contract/index.js";

const here = dirname(fileURLToPath(import.meta.url));
const packageRoot = resolve(here, "../..");
const importScript = resolve(here, "import.ts");
const tsxBin = resolve(packageRoot, "node_modules/.bin/tsx");

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const sample = {
  projects: [{ name: "Рой", order: 2 }],
  resources: [
    {
      kind: "server",
      name: "swarm-box",
      price: 24640,
      currency: "RUB",
      period: "month",
      paidUntil: "2026-12-11",
      payment: "auto",
      ownership: "own",
    },
    {
      kind: "domain",
      name: "taskless.ru",
      price: null,
      currency: null,
      period: "year",
      paidUntil: "2027-05-21",
      payment: "manual",
      ownership: "own",
      projectIds: ["roy"],
    },
  ],
};

describe("server/import", () => {
  it("runImport дважды одним файлом: число ресурсов и проектов то же, повтор обновляет по имени и виду", () => {
    const db = openDb(":memory:");
    const first = runImport(db, sample);
    expect(first).toMatchObject({
      resourcesInserted: 2,
      resourcesUpdated: 0,
      projectsInserted: 1,
      projectsUpdated: 0,
    });
    expect(listResources(db)).toHaveLength(2);
    expect(listProjects(db)).toHaveLength(1);

    const second = runImport(db, sample);
    expect(second).toMatchObject({
      resourcesInserted: 0,
      resourcesUpdated: 2,
      projectsInserted: 0,
      projectsUpdated: 1,
    });
    expect(listResources(db)).toHaveLength(2);
    expect(listProjects(db)).toHaveLength(1);

    const changed = {
      resources: [{ ...sample.resources[0]!, id: "other-id", price: 27000 }],
    };
    const third = runImport(db, changed);
    expect(third).toMatchObject({ resourcesInserted: 0, resourcesUpdated: 1 });
    expect(listResources(db)).toHaveLength(2);
    expect(listResources(db).find((resource) => resource.name === "swarm-box")).toMatchObject({
      id: "swarm-box",
      price: 27000,
    });
    db.close();
  });

  it("runImport: чужой id не перезаписывает ресурс с другим kind+name", () => {
    const db = openDb(":memory:");
    upsertResource(
      db,
      resourceSchema.parse({
        id: "a",
        kind: "server",
        name: "Old",
        price: null,
        currency: null,
        period: "month",
        paidUntil: null,
        payment: "manual",
        ownership: "own",
        projectIds: ["roy"],
      }),
    );

    const summary = runImport(db, {
      resources: [{ id: "a", kind: "domain", name: "New" }],
    });

    expect(summary).toMatchObject({
      resourcesInserted: 1,
      resourcesUpdated: 0,
      projectsInserted: 0,
      projectsUpdated: 0,
    });
    expect(getResource(db, "a")).toMatchObject({
      id: "a",
      kind: "server",
      name: "Old",
      projectIds: ["roy"],
    });
    expect(listResources(db)).toHaveLength(2);
    expect(listResources(db).find((resource) => resource.kind === "domain")).toMatchObject({
      id: "new",
      name: "New",
    });
    db.close();
  });

  it("повторный импорт: отсутствующее поле сохраняется, явный null очищает, ранняя paidUntil не применяется и попадает в вывод", () => {
    const db = openDb(":memory:");
    upsertResource(
      db,
      resourceSchema.parse({
        id: "swarm-box",
        kind: "server",
        name: "swarm-box",
        hoster: "Timeweb",
        location: "Москва",
        consoleUrl: "https://console.example",
        siteUrl: "https://box.example",
        required: true,
        price: 24640,
        currency: "RUB",
        period: "month",
        paidUntil: "2027-05-21",
        paymentDay: 21,
        payment: "auto",
        ownership: "own",
        projectIds: ["roy"],
        breaksWithout: "сайт",
        note: "заметка",
        quotaAccount: "acc",
      }),
    );

    const summary = runImport(
      db,
      {
        resources: [
          {
            kind: "server",
            name: "swarm-box",
            price: 30000,
            note: null,
            paidUntil: "2026-01-01",
          },
        ],
      },
      new Date("2026-12-26T12:00:00.000Z"),
    );

    expect(summary).toMatchObject({ resourcesInserted: 0, resourcesUpdated: 1 });
    const after = getResource(db, "swarm-box")!;
    expect(after.price).toBe(30000);
    // Необязательные nullable-поля в строке БД хранятся как null, а
    // rowToResource опускает их — значит поле очищено, а не осталось прежним.
    expect(after.note ?? null).toBeNull();
    expect(
      (db.raw.prepare("SELECT note FROM resources WHERE id = ?").get("swarm-box") as { note: unknown })
        .note,
    ).toBeNull();
    expect(after.paidUntil).toBe("2027-05-21");
    expect(after.hoster).toBe("Timeweb");
    expect(after.location).toBe("Москва");
    expect(after.consoleUrl).toBe("https://console.example");
    expect(after.siteUrl).toBe("https://box.example");
    expect(after.currency).toBe("RUB");
    expect(after.period).toBe("month");
    expect(after.paymentDay).toBe(21);
    expect(after.payment).toBe("auto");
    expect(after.ownership).toBe("own");
    expect(after.projectIds).toEqual(["roy"]);
    expect(after.breaksWithout).toBe("сайт");
    expect(after.quotaAccount).toBe("acc");

    expect(summary.warnings).toHaveLength(1);
    expect(summary.warnings[0]).toContain("paidUntil");
    expect(summary.warnings[0]).toContain("2026-01-01");
    expect(summary.warnings[0]).toContain("2027-05-21");

    // Явный null в paidUntil очищает срок, а более поздняя дата применяется.
    const cleared = runImport(db, {
      resources: [{ kind: "server", name: "swarm-box", paidUntil: null }],
    });
    expect(cleared.warnings).toEqual([]);
    expect(getResource(db, "swarm-box")?.paidUntil).toBeNull();
    expect(getResource(db, "swarm-box")?.price).toBe(30000);

    const extended = runImport(db, {
      resources: [{ kind: "server", name: "swarm-box", paidUntil: "2028-01-01" }],
    });
    expect(extended.warnings).toEqual([]);
    expect(getResource(db, "swarm-box")?.paidUntil).toBe("2028-01-01");
    db.close();
  });

  it("повторный импорт баланса с меньшим остатком сдвигает срок ближе и не предупреждает о более ранней paidUntil", () => {
    const db = openDb(":memory:");
    const now = new Date("2026-12-26T12:00:00.000Z");
    upsertResource(
      db,
      resourceSchema.parse({
        id: "balance-1",
        kind: "balance",
        name: "Баланс",
        price: null,
        currency: null,
        period: null,
        paidUntil: "2027-01-05",
        payment: "manual",
        ownership: "own",
        balance: {
          amount: 1000,
          dailySpend: 100,
          recordedAt: "2026-12-26T12:00:00.000Z",
          source: "manual",
        },
      }),
      now,
    );
    expect(getResource(db, "balance-1")?.paidUntil).toBe("2027-01-05");

    const summary = runImport(
      db,
      {
        resources: [
          {
            kind: "balance",
            name: "Баланс",
            balance: {
              amount: 500,
              dailySpend: 100,
              recordedAt: "2026-12-26T12:00:00.000Z",
              source: "manual",
            },
            paidUntil: "2026-12-20",
          },
        ],
      },
      now,
    );

    expect(summary.warnings).toEqual([]);
    expect(getResource(db, "balance-1")?.paidUntil).toBe("2026-12-31");
    expect(getResource(db, "balance-1")?.balance?.amount).toBe(500);
    db.close();
  });

  it("повторный импорт баланса без unit сохраняет GB, а с валютой в том же файле возвращает деньги", () => {
    const db = openDb(":memory:");
    const now = new Date("2026-12-26T12:00:00.000Z");
    upsertResource(
      db,
      resourceSchema.parse({
        id: "balance-gb",
        kind: "balance",
        name: "DataImpulse",
        price: null,
        currency: null,
        period: null,
        paidUntil: null,
        payment: "manual",
        ownership: "own",
        balance: {
          amount: 10,
          dailySpend: null,
          recordedAt: "2026-12-26T11:00:00.000Z",
          source: "manual",
          unit: "GB",
        },
      }),
      now,
    );

    runImport(
      db,
      {
        resources: [
          {
            kind: "balance",
            name: "DataImpulse",
            balance: {
              amount: 12.5,
              dailySpend: 1,
              recordedAt: "2026-12-26T12:00:00.000Z",
              source: "manual",
            },
          },
        ],
      },
      now,
    );
    expect(getResource(db, "balance-gb")?.balance).toMatchObject({
      amount: 12.5,
      dailySpend: 1,
      unit: "GB",
    });

    runImport(
      db,
      {
        resources: [
          {
            kind: "balance",
            name: "DataImpulse",
            currency: "USD",
            balance: {
              amount: 20,
              dailySpend: 2,
              recordedAt: "2026-12-26T12:00:00.000Z",
              source: "manual",
            },
          },
        ],
      },
      now,
    );
    const after = getResource(db, "balance-gb");
    expect(after?.currency).toBe("USD");
    expect(after?.balance?.amount).toBe(20);
    expect(after?.balance?.unit).toBeUndefined();
    db.close();
  });

  it("CLI import пишет строку о неприменённой ранней paidUntil в вывод", () => {
    const dir = mkdtempSync(join(tmpdir(), "pult-import-warn-"));
    dirs.push(dir);
    const fresh = join(dir, "fresh.json");
    const stale = join(dir, "stale.json");
    writeFileSync(
      fresh,
      JSON.stringify({
        resources: [
          {
            kind: "domain",
            name: "taskless.ru",
            paidUntil: "2027-05-21",
            payment: "manual",
            ownership: "own",
          },
        ],
      }),
    );
    writeFileSync(
      stale,
      JSON.stringify({
        resources: [
          {
            kind: "domain",
            name: "taskless.ru",
            paidUntil: "2026-01-01",
            payment: "manual",
            ownership: "own",
          },
        ],
      }),
    );
    const dbFile = join(dir, "pult.sqlite");
    const env = { ...process.env, PULT_DB_PATH: dbFile };
    execFileSync(tsxBin, [importScript, fresh], { env, stdio: "pipe" });
    const output = execFileSync(tsxBin, [importScript, stale], { env, encoding: "utf8" });
    expect(output).toContain("paidUntil");
    expect(output).toContain("2026-01-01");
    expect(output).toContain("2027-05-21");
    const db = openDb(dbFile);
    expect(listResources(db).find((resource) => resource.name === "taskless.ru")?.paidUntil).toBe(
      "2027-05-21",
    );
    db.close();
  });

  it("CLI import дважды одним файлом: число ресурсов то же; битый файл не пишет частично", () => {
    const dir = mkdtempSync(join(tmpdir(), "pult-import-"));
    dirs.push(dir);
    const file = join(dir, "import.json");
    writeFileSync(file, JSON.stringify(sample));
    const dbFile = join(dir, "pult.sqlite");
    const env = { ...process.env, PULT_DB_PATH: dbFile };

    execFileSync(tsxBin, [importScript, file], { env, stdio: "pipe" });
    const afterFirst = openDb(dbFile);
    expect(listResources(afterFirst)).toHaveLength(2);
    expect(listProjects(afterFirst)).toHaveLength(1);
    afterFirst.close();

    execFileSync(tsxBin, [importScript, file], { env, stdio: "pipe" });
    const afterSecond = openDb(dbFile);
    expect(listResources(afterSecond)).toHaveLength(2);
    expect(listProjects(afterSecond)).toHaveLength(1);
    afterSecond.close();

    const badFile = join(dir, "bad.json");
    writeFileSync(badFile, "{");
    expect(() => execFileSync(tsxBin, [importScript, badFile], { env, stdio: "pipe" })).toThrow();
    const afterBad = openDb(dbFile);
    expect(listResources(afterBad)).toHaveLength(2);
    afterBad.close();
  });
  it("импорт не затирает срок подписки, пока подключён mobileproxy", () => {
    const db = openDb(":memory:");
    const master = parseMasterKey(randomBytes(32).toString("base64"));
    if (!master) throw new Error("не удалось разобрать главный ключ");
    upsertResource(
      db,
      resourceSchema.parse({
        id: "sub-1",
        kind: "subscription",
        name: "MobileProxy",
        price: 100,
        currency: "RUB",
        period: "month",
        paidUntil: "2026-12-15",
        payment: "manual",
        ownership: "own",
      }),
    );
    saveConnection(db, {
      secretsKey: master,
      spaceId: "space-1",
      service: "mobileproxy" as ConnectionService,
      resourceId: "sub-1",
      key: "test-key",
      now: new Date("2026-12-26T12:00:00.000Z"),
    });
    const previous = connectionServiceEnabled.mobileproxy;
    connectionServiceEnabled.mobileproxy = true;
    try {
      const summary = runImport(
        db,
        {
          resources: [
            {
              kind: "subscription",
              name: "MobileProxy",
              note: "импорт",
              paidUntil: "2027-05-01",
            },
          ],
        },
        new Date("2026-12-26T12:00:00.000Z"),
      );
      expect(summary.resourcesUpdated).toBe(1);
      expect(summary.warnings.some((warning) => warning.includes("paidUntil"))).toBe(true);
      const after = getResource(db, "sub-1")!;
      expect(after.paidUntil).toBe("2026-12-15");
      expect(after.note).toBe("импорт");

      const cleared = runImport(
        db,
        { resources: [{ kind: "subscription", name: "MobileProxy", paidUntil: null }] },
        new Date("2026-12-26T12:00:00.000Z"),
      );
      expect(cleared.warnings.some((warning) => warning.includes("paidUntil"))).toBe(true);
      expect(getResource(db, "sub-1")?.paidUntil).toBe("2026-12-15");
    } finally {
      connectionServiceEnabled.mobileproxy = previous;
      db.close();
    }
  });

});
