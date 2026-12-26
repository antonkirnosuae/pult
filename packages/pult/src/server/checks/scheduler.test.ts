import { describe, expect, it, vi } from "vitest";
import { resourceSchema, type Resource } from "../../contract/index.js";
import { openDb } from "../db.js";
import { getResource, upsertResource } from "../resources.repo.js";
import { listChecks, upsertCheck } from "../telemetry.repo.js";
import { ChecksRunner } from "./runner.js";
import { startChecks } from "./scheduler.js";

const WHOIS_OK = `domain:        TASKLESS.RU
paid-till:     2027-05-21T19:46:15Z
`;

function domainResource(id: string, name: string): Resource {
  return resourceSchema.parse({
    id,
    kind: "domain",
    name,
    price: null,
    currency: null,
    period: null,
    paidUntil: "2026-11-01",
    payment: "auto",
    ownership: "own",
  });
}

function siteResource(id: string, siteUrl: string): Resource {
  return resourceSchema.parse({
    id,
    kind: "domain",
    name: id,
    siteUrl,
    price: null,
    currency: null,
    period: null,
    paidUntil: "2027-11-01",
    payment: "auto",
    ownership: "own",
  });
}

describe("checks/scheduler: расписание и изоляция ошибок", () => {
  it("домен проверяется раз в сутки; force запускает раньше", async () => {
    const db = openDb(":memory:");
    upsertResource(db, domainResource("taskless", "taskless.ru"));
    let clock = new Date("2026-12-26T12:00:00.000Z");
    let calls = 0;
    const scheduler = startChecks(db, {
      now: () => clock,
      startImmediately: false,
      siteIntervalMs: 60_000,
      domainIntervalMs: 86_400_000,
      fetchWhois: async () => {
        calls += 1;
        return WHOIS_OK;
      },
    });
    try {
      await scheduler.tickDomains();
      expect(calls).toBe(1);
      expect(getResource(db, "taskless")?.paidUntil).toBe("2027-05-21");
      const first = listChecks(db).find((check) => check.kind === "domain");
      expect(first?.checkedAt).toBe("2026-12-26T12:00:00.000Z");

      await scheduler.tickDomains();
      expect(calls).toBe(1);

      clock = new Date(clock.getTime() + 86_400_000 + 1000);
      await scheduler.tickDomains();
      expect(calls).toBe(2);

      await scheduler.tickDomains({ force: true });
      expect(calls).toBe(3);
    } finally {
      scheduler.stop();
      db.close();
    }
  });

  it("домен проверяется раз в сутки: медленный первый проход не сдвигает тик на двое суток", async () => {
    vi.useFakeTimers();
    const db = openDb(":memory:");
    upsertResource(db, domainResource("taskless", "taskless.ru"));
    let calls = 0;
    const scheduler = startChecks(db, {
      siteIntervalMs: 60_000,
      domainIntervalMs: 86_400_000,
      fetchWhois: async () => {
        calls += 1;
        await new Promise((resolve) => setTimeout(resolve, 250));
        return WHOIS_OK;
      },
    });
    try {
      // Первый проход стартует сразу и завершается через 250 мс: checkedAt
      // оказывается на 250 мс позже момента старта таймера.
      await vi.advanceTimersByTimeAsync(250);
      expect(calls).toBe(1);

      // Через сутки после завершения первого прохода проверка должна пройти,
      // а не быть пропущенной условием свежести.
      await vi.advanceTimersByTimeAsync(86_400_000);
      await vi.advanceTimersByTimeAsync(250);
      expect(calls).toBe(2);

      await vi.advanceTimersByTimeAsync(86_400_000);
      await vi.advanceTimersByTimeAsync(250);
      expect(calls).toBe(3);
    } finally {
      scheduler.stop();
      db.close();
      vi.useRealTimers();
    }
  });

  it("отсечка повторного тика домена берёт интервал из настроек", async () => {
    const db = openDb(":memory:");
    upsertResource(db, domainResource("taskless", "taskless.ru"));
    let clock = new Date("2026-12-26T12:00:00.000Z");
    let calls = 0;
    const runner = new ChecksRunner({
      db,
      now: () => clock,
      domainIntervalMs: 60_000,
      fetchWhois: async () => {
        calls += 1;
        return WHOIS_OK;
      },
    });
    try {
      await runner.tickDomains();
      expect(calls).toBe(1);

      clock = new Date(clock.getTime() + 59_000);
      await runner.tickDomains();
      expect(calls).toBe(1);

      clock = new Date(clock.getTime() + 2_000);
      await runner.tickDomains();
      expect(calls).toBe(2);
    } finally {
      db.close();
    }
  });

  it("домен без попыток (checkedAt пуст) проверяется в ближайший проход, даже если остались старые lastErrorAt", async () => {
    const db = openDb(":memory:");
    upsertResource(db, domainResource("fresh", "fresh.ru"));
    upsertResource(db, domainResource("old", "old.ru"));
    upsertCheck(db, {
      id: "domain:old",
      kind: "domain",
      target: "old.ru",
      resourceId: "old",
      lastSuccessAt: null,
      lastErrorAt: "2026-12-26T11:00:00.000Z",
      lastError: "старая ошибка",
      manual: false,
    });
    const asked: string[] = [];
    const runner = new ChecksRunner({
      db,
      now: () => new Date("2026-12-26T12:00:00.000Z"),
      domainIntervalMs: 86_400_000,
      fetchWhois: async (domain) => {
        asked.push(domain);
        return WHOIS_OK;
      },
    });
    try {
      await runner.tickDomains();
      expect(asked.sort()).toEqual(["fresh.ru", "old.ru"]);
      for (const check of listChecks(db).filter((item) => item.kind === "domain")) {
        expect(check.checkedAt).toBe("2026-12-26T12:00:00.000Z");
      }
    } finally {
      db.close();
    }
  });

  it("новый домен после первого прохода проверяется в ближайший минутный проход, а проверенный ждёт сутки", async () => {
    vi.useFakeTimers();
    const db = openDb(":memory:");
    upsertResource(db, domainResource("old", "old.ru"));
    const asked: string[] = [];
    const scheduler = startChecks(db, {
      startImmediately: false,
      siteIntervalMs: 60_000,
      domainIntervalMs: 86_400_000,
      fetchWhois: async (domain) => {
        asked.push(domain);
        return WHOIS_OK;
      },
    });
    try {
      await scheduler.tickDomains();
      expect(asked).toEqual(["old.ru"]);
      upsertResource(db, domainResource("new", "new.ru"));

      await vi.advanceTimersByTimeAsync(60_000);
      expect(asked).toContain("new.ru");
      expect(asked.filter((domain) => domain === "old.ru")).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(60_000);
      expect(asked.filter((domain) => domain === "old.ru")).toHaveLength(1);
      expect(asked.filter((domain) => domain === "new.ru")).toHaveLength(1);
    } finally {
      scheduler.stop();
      db.close();
      vi.useRealTimers();
    }
  });

  it("неудачная попытка переводит новый домен на суточный ритм, а не долбит whois каждый проход", async () => {
    const db = openDb(":memory:");
    upsertResource(db, domainResource("taskless", "taskless.ru"));
    let clock = new Date("2026-12-26T12:00:00.000Z");
    let calls = 0;
    const runner = new ChecksRunner({
      db,
      now: () => clock,
      domainIntervalMs: 86_400_000,
      fetchWhois: async () => {
        calls += 1;
        throw new Error("whois: соединение оборвано");
      },
    });
    try {
      await runner.tickDomains();
      expect(calls).toBe(1);
      const check = listChecks(db).find((item) => item.kind === "domain");
      expect(check?.checkedAt).toBe("2026-12-26T12:00:00.000Z");
      expect(check?.lastErrorAt).toBe("2026-12-26T12:00:00.000Z");
      expect(check?.consecutiveFailures).toBe(1);

      await runner.tickDomains();
      expect(calls).toBe(1);

      clock = new Date(clock.getTime() + 23 * 60 * 60 * 1000);
      await runner.tickDomains();
      expect(calls).toBe(1);

      clock = new Date(clock.getTime() + 60 * 60 * 1000 + 1000);
      await runner.tickDomains();
      expect(calls).toBe(2);
      expect(listChecks(db).find((item) => item.kind === "domain")?.consecutiveFailures).toBe(2);
    } finally {
      db.close();
    }
  });

  it("адреса сайтов берутся из siteUrl, дубликаты адреса проверяются один раз", async () => {
    const db = openDb(":memory:");
    upsertResource(db, siteResource("site-a", "http://127.0.0.1:1/"));
    upsertResource(db, siteResource("site-b", "http://127.0.0.1:1/")); // тот же адрес
    let probes = 0;
    const scheduler = startChecks(db, {
      now: () => new Date("2026-12-26T12:00:00.000Z"),
      startImmediately: false,
      siteIntervalMs: 60_000,
      domainIntervalMs: 86_400_000,
      probeSite: async () => {
        probes += 1;
        return { ok: true, status: 200, certificateExpiresAt: null };
      },
    });
    try {
      await scheduler.tickSites();
      expect(probes).toBe(1);
      expect(listChecks(db).filter((check) => check.kind === "site")).toHaveLength(1);
    } finally {
      scheduler.stop();
      db.close();
    }
  });

  it("исключение одной проверки не роняет остальные и процесс", async () => {
    const db = openDb(":memory:");
    upsertResource(db, siteResource("site-a", "http://127.0.0.1:1/a"));
    upsertResource(db, siteResource("site-b", "http://127.0.0.1:1/b"));
    const errors: string[] = [];
    const runner = new ChecksRunner({
      db,
      now: () => new Date("2026-12-26T12:00:00.000Z"),
      probeSite: async (url) => {
        if (url.endsWith("/a")) throw new Error("сломалось");
        return { ok: true, status: 200, certificateExpiresAt: null };
      },
      onError: (_error, context) => errors.push(context),
    });
    await runner.tickSites();
    expect(errors).toHaveLength(0); // ошибка probe уже стала неудачей проверки
    const checks = listChecks(db);
    expect(checks).toHaveLength(2);
    expect(checks.find((check) => check.target.endsWith("/a"))?.lastError).toContain("сломалось");
    expect(checks.find((check) => check.target.endsWith("/b"))?.lastSuccessAt).toBe(
      "2026-12-26T12:00:00.000Z",
    );
    db.close();
  });
});
