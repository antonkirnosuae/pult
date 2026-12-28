import { describe, expect, it } from "vitest";
import { resourceSchema, settingsSchema, type Check, type Locale, type Resource } from "../contract/index.js";
import { buildAlertRuntime, runAlertTick, sendTestAlert, type AlertPayload } from "./alerts.js";
import { openDb } from "./db.js";
import { getSettings, putSettings } from "./settings.repo.js";
import { upsertResource } from "./resources.repo.js";
import {
  insertMeasurement,
  upsertCheck,
  upsertIncident,
  upsertModelLimit,
} from "./telemetry.repo.js";

const WEBHOOK = "https://hooks.taskless.invalid/api/hooks/test";
const PUBLIC_URL = "https://pult.example";
const NEITHER_LOCALE = ["ru", "en"] as const;

type Accepted = AlertPayload[];

function collector() {
  const accepted: Accepted = [];
  const fn = (async (_input: string | URL | Request, init?: RequestInit) => {
    accepted.push(JSON.parse(String(init?.body)) as AlertPayload);
    return { status: 204 } as Response;
  }) as typeof fetch;
  return { accepted, fn };
}

function makeRuntime(fetchFn: typeof fetch) {
  return buildAlertRuntime(
    { webhookUrl: WEBHOOK, publicUrl: PUBLIC_URL, smtp: null, mailTo: null },
    { fetch: fetchFn, mailer: null },
  );
}

function openLocaleDb(locale: Locale, alerts?: Record<string, boolean>) {
  const db = openDb(":memory:");
  const parsed = settingsSchema.parse({
    locale,
    ...(alerts ? { alerts } : {}),
  });
  putSettings(db, parsed);
  return db;
}

function serverResource(overrides: Partial<Resource> = {}): Resource {
  return resourceSchema.parse({
    id: "srv-alpha",
    kind: "server",
    name: "srv-alpha",
    price: 2989,
    currency: "RUB",
    period: "month",
    paidUntil: null,
    payment: "manual",
    ownership: "own",
    required: true,
    projectIds: [],
    breaksWithout: "Alpha, Beta",
    ...overrides,
  });
}

function measurement(
  resourceId: string,
  measuredAt: string,
  diskPercent = 40,
  id = `${resourceId}-${measuredAt}`,
) {
  return {
    id,
    resourceId,
    measuredAt,
    cpuPercent: 4,
    memoryUsedGb: 5.7,
    memoryTotalGb: 11.6,
    diskPercent,
    containers: 10,
    startedAt: "2026-11-01T00:00:00.000Z",
    rebootPending: false,
  };
}

function memMeasurement(
  resourceId: string,
  measuredAt: string,
  memoryPercent: number,
  cpuPercent = 4,
  id = `m-${measuredAt}`,
) {
  return {
    ...measurement(resourceId, measuredAt, 40, id),
    memoryUsedGb: memoryPercent,
    memoryTotalGb: 100,
    cpuPercent,
  };
}

function hasCyrillic(text: string): boolean {
  return /[а-яё]/i.test(text);
}

type ExpectedMessage = {
  title: string;
  text: string;
  level?: string;
};

function assertMessages(
  locale: Locale,
  payloads: readonly AlertPayload[],
  expectedRu: readonly ExpectedMessage[],
  expectedEn: readonly ExpectedMessage[],
): void {
  const expected = locale === "ru" ? expectedRu : expectedEn;
  expect(payloads.map((payload) => ({ title: payload.title, text: payload.text, level: payload.level }))).toEqual(
    expected.map((item) => ({
      title: item.title,
      text: item.text,
      ...(item.level !== undefined ? { level: item.level } : {}),
    })),
  );
  expect(payloads).toHaveLength(expected.length);
  if (locale === "en") {
    for (const payload of payloads) {
      expect(hasCyrillic(payload.title), payload.title).toBe(false);
      expect(hasCyrillic(payload.text), payload.text).toBe(false);
      expect(hasCyrillic(payload.link.label), payload.link.label).toBe(false);
      expect(payload.link.label).toBe("Open Pult");
    }
  } else {
    for (const payload of payloads) {
      expect(payload.link.label).toBe("Открыть Пульт");
    }
  }
}

describe("server/alerts: языки тревог и снятий", () => {
  for (const locale of NEITHER_LOCALE) {
    it(`сервер молчит и снова отвечает (${locale})`, async () => {
      const db = openLocaleDb(locale);
      upsertResource(db, serverResource());
      const { accepted, fn } = collector();
      const runtime = makeRuntime(fn);
      insertMeasurement(db, measurement("srv-alpha", "2026-11-18T09:00:00.000Z"));
      await runAlertTick(db, new Date("2026-11-18T09:05:00.000Z"), runtime);
      insertMeasurement(db, measurement("srv-alpha", "2026-11-18T09:10:00.000Z", 40, "m-fresh"));
      await runAlertTick(db, new Date("2026-11-18T09:10:00.000Z"), runtime);
      assertMessages(
        locale,
        accepted,
        [
          {
            title: "Сервер не отвечает",
            text: "srv-alpha не отвечает 5 минут. Встали: Alpha, Beta",
            level: "error",
          },
          { title: "Сервер снова на связи", text: "srv-alpha снова отвечает", level: "success" },
        ],
        [
          {
            title: "Server is not responding",
            text: "srv-alpha has not responded for 5 minutes. Down: Alpha, Beta",
            level: "error",
          },
          { title: "Server is back online", text: "srv-alpha is responding again", level: "success" },
        ],
      );
      db.close();
    });

    it(`проверки службы и соединения сервера: начало и конец (${locale})`, async () => {
      const db = openLocaleDb(locale);
      upsertResource(db, serverResource());
      const { accepted, fn } = collector();
      const runtime = makeRuntime(fn);
      const base: Check = {
        id: "chk-unit",
        kind: "unit",
        target: "worker",
        resourceId: "srv-alpha",
        lastSuccessAt: null,
        lastErrorAt: "2026-11-18T09:00:00.000Z",
        lastError: "boom",
        manual: false,
        consecutiveFailures: 3,
        checkedAt: "2026-11-18T09:00:00.000Z",
      };
      const connection: Check = {
        ...base,
        id: "chk-conn",
        kind: "connection",
        target: "db:5432",
        lastError: null,
      };
      upsertCheck(db, base);
      upsertCheck(db, connection);
      await runAlertTick(db, new Date("2026-11-18T09:05:00.000Z"), runtime);
      upsertCheck(db, {
        ...base,
        lastSuccessAt: "2026-11-18T09:10:00.000Z",
        consecutiveFailures: 0,
      });
      upsertCheck(db, {
        ...connection,
        lastSuccessAt: "2026-11-18T09:10:00.000Z",
        consecutiveFailures: 0,
      });
      await runAlertTick(db, new Date("2026-11-18T09:10:00.000Z"), runtime);

      const byKey = (key: string) =>
        accepted.filter((payload) => payload.dedupKey.includes(key));
      const unit = byKey("server:check:chk-unit");
      const conn = byKey("server:check:chk-conn");
      expect(unit).toHaveLength(2);
      expect(conn).toHaveLength(2);
      const expectedUnitRu = {
        start: { title: "Служба не работает", text: "srv-alpha: worker — boom" },
        end: { title: "Снова работает", text: "srv-alpha: worker: снова работает" },
      };
      const expectedConnRu = {
        start: { title: "Нет соединения", text: "srv-alpha: db:5432" },
        end: { title: "Снова работает", text: "srv-alpha: db:5432: снова работает" },
      };
      const expectedUnitEn = {
        start: { title: "Service is down", text: "srv-alpha: worker — boom" },
        end: { title: "Back in service", text: "srv-alpha: worker is working again" },
      };
      const expectedConnEn = {
        start: { title: "No connection", text: "srv-alpha: db:5432" },
        end: { title: "Back in service", text: "srv-alpha: db:5432 is working again" },
      };
      for (const [payloads, ru, en] of [
        [unit, expectedUnitRu, expectedUnitEn],
        [conn, expectedConnRu, expectedConnEn],
      ] as const) {
        const expected = locale === "ru" ? ru : en;
        expect(payloads.map((payload) => ({ title: payload.title, text: payload.text }))).toEqual([
          expected.start,
          expected.end,
        ]);
        if (locale === "en") {
          for (const payload of payloads) {
            expect(hasCyrillic(payload.title)).toBe(false);
            expect(hasCyrillic(payload.text)).toBe(false);
          }
        }
      }
      db.close();
    });

    it(`память: начало и конец (${locale})`, async () => {
      const db = openLocaleDb(locale);
      upsertResource(db, serverResource());
      const { accepted, fn } = collector();
      const runtime = makeRuntime(fn);
      const t0 = new Date("2026-11-18T10:00:00.000Z").getTime();
      for (let minute = 0; minute <= 15; minute += 1) {
        insertMeasurement(
          db,
          memMeasurement("srv-alpha", new Date(t0 + minute * 60_000).toISOString(), 95),
        );
      }
      await runAlertTick(db, new Date(t0 + 15 * 60_000), runtime);
      insertMeasurement(
        db,
        memMeasurement("srv-alpha", new Date(t0 + 16 * 60_000).toISOString(), 84),
      );
      await runAlertTick(db, new Date(t0 + 16 * 60_000), runtime);
      assertMessages(
        locale,
        accepted,
        [
          { title: "Память на исходе", text: "Память srv-alpha: занято 95 %", level: "warn" },
          { title: "Память в норме", text: "Память srv-alpha: снова в норме", level: "success" },
        ],
        [
          { title: "Memory is running out", text: "Memory srv-alpha: 95% used", level: "warn" },
          { title: "Memory is back to normal", text: "Memory srv-alpha: back to normal", level: "success" },
        ],
      );
      db.close();
    });

    it(`процессор: начало и конец (${locale})`, async () => {
      const db = openLocaleDb(locale, { cpu: true });
      upsertResource(db, serverResource());
      const { accepted, fn } = collector();
      const runtime = makeRuntime(fn);
      const t0 = new Date("2026-11-18T10:00:00.000Z").getTime();
      for (let minute = 0; minute <= 60; minute += 1) {
        insertMeasurement(
          db,
          memMeasurement(
            "srv-alpha",
            new Date(t0 + minute * 60_000).toISOString(),
            40,
            100,
            `cpu-high-${minute}`,
          ),
        );
      }
      await runAlertTick(db, new Date(t0 + 60 * 60_000), runtime);
      for (let minute = 61; minute <= 93; minute += 1) {
        insertMeasurement(
          db,
          memMeasurement(
            "srv-alpha",
            new Date(t0 + minute * 60_000).toISOString(),
            40,
            0,
            `cpu-low-${minute}`,
          ),
        );
      }
      await runAlertTick(db, new Date(t0 + 93 * 60_000), runtime);
      assertMessages(
        locale,
        accepted,
        [
          {
            title: "Процессор загружен",
            text: "Процессор srv-alpha: средняя загрузка 100 %",
            level: "warn",
          },
          { title: "Процессор в норме", text: "Процессор srv-alpha: снова в норме", level: "success" },
        ],
        [
          { title: "CPU is overloaded", text: "CPU srv-alpha: average load 100%", level: "warn" },
          { title: "CPU is back to normal", text: "CPU srv-alpha: back to normal", level: "success" },
        ],
      );
      db.close();
    });

    it(`диск заполнен и освободился (${locale})`, async () => {
      const db = openLocaleDb(locale);
      upsertResource(db, serverResource());
      const { accepted, fn } = collector();
      const runtime = makeRuntime(fn);
      insertMeasurement(db, measurement("srv-alpha", "2026-11-18T10:00:00.000Z", 91));
      await runAlertTick(db, new Date("2026-11-18T10:00:00.000Z"), runtime);
      insertMeasurement(
        db,
        measurement("srv-alpha", "2026-11-18T10:01:00.000Z", 70, "disk-low"),
      );
      await runAlertTick(db, new Date("2026-11-18T10:01:00.000Z"), runtime);
      assertMessages(
        locale,
        accepted,
        [
          { title: "Место на диске", text: "Диск srv-alpha занят на 91 %", level: "warn" },
          {
            title: "Диск в норме",
            text: "Диск srv-alpha снова в норме: занято 70 %",
            level: "success",
          },
        ],
        [
          { title: "Low disk space", text: "Disk srv-alpha is 91% full", level: "warn" },
          {
            title: "Disk is back to normal",
            text: "Disk srv-alpha is back to normal: 70% used",
            level: "success",
          },
        ],
      );
      db.close();
    });

    it(`прогноз диска меньше недели и достаточно места (${locale})`, async () => {
      const db = openLocaleDb(locale);
      upsertResource(db, serverResource());
      const { accepted, fn } = collector();
      const runtime = makeRuntime(fn);
      const now = new Date("2026-11-18T10:00:00.000Z");
      const day = 86_400_000;
      const putDaily = (atTime: Date, firstUsed: number, lastUsed: number, prefix: string) => {
        for (let d = 7; d >= 0; d -= 1) {
          const used = firstUsed + ((lastUsed - firstUsed) * (7 - d)) / 7;
          const measuredAt = new Date(atTime.getTime() - d * day).toISOString();
          insertMeasurement(db, {
            ...measurement("srv-alpha", measuredAt, used, `${prefix}-${d}`),
            diskPercent: used,
            disks: [{ mount: "/", totalGb: 100, freeGb: 100 - used, percent: used }],
          });
        }
      };
      putDaily(now, 59, 80, "m-forecast");
      await runAlertTick(db, now, runtime);
      const plus1 = new Date(now.getTime() + day);
      insertMeasurement(db, {
        ...measurement("srv-alpha", plus1.toISOString(), 76, "m-forecast-plus1"),
        diskPercent: 76,
        disks: [{ mount: "/", totalGb: 100, freeGb: 24, percent: 76 }],
      });
      await runAlertTick(db, plus1, runtime);
      const plus2 = new Date(now.getTime() + 2 * day);
      insertMeasurement(db, {
        ...measurement("srv-alpha", plus2.toISOString(), 74, "m-forecast-plus2"),
        diskPercent: 74,
        disks: [{ mount: "/", totalGb: 100, freeGb: 26, percent: 74 }],
      });
      await runAlertTick(db, plus2, runtime);
      assertMessages(
        locale,
        accepted,
        [
          {
            title: "Места хватит меньше чем на неделю",
            text: "Диск srv-alpha: по прогнозу места хватит на 6 дней",
            level: "warn",
          },
          {
            title: "Места на диске достаточно",
            text: "Диск srv-alpha: места снова хватает",
            level: "success",
          },
        ],
        [
          {
            title: "Less than a week of disk space left",
            text: "Disk srv-alpha: about 6 days of space left",
            level: "warn",
          },
          {
            title: "Enough disk space",
            text: "Disk srv-alpha: space is sufficient again",
            level: "success",
          },
        ],
      );
      db.close();
    });

    it(`копия не проходит / нет по расписанию и восстановление (${locale})`, async () => {
      const db = openLocaleDb(locale);
      const { accepted, fn } = collector();
      const runtime = makeRuntime(fn);
      const check: Check = {
        id: "backup-alpha",
        kind: "backup",
        target: "db-alpha",
        resourceId: null,
        lastSuccessAt: null,
        lastErrorAt: "2026-11-18T09:00:00.000Z",
        lastError: "dump failed",
        manual: false,
      };
      upsertCheck(db, check);
      await runAlertTick(db, new Date("2026-11-18T09:05:00.000Z"), runtime);
      upsertCheck(db, {
        ...check,
        lastSuccessAt: "2026-11-18T09:10:00.000Z",
      });
      await runAlertTick(db, new Date("2026-11-18T09:10:00.000Z"), runtime);
      const manual: Check = {
        id: "backup-manual",
        kind: "backup",
        target: "db-beta",
        resourceId: null,
        lastSuccessAt: null,
        lastErrorAt: null,
        lastError: null,
        manual: true,
      };
      upsertCheck(db, manual);
      await runAlertTick(db, new Date("2026-11-18T09:11:00.000Z"), runtime);
      assertMessages(
        locale,
        accepted,
        [
          {
            title: "Копия не проходит",
            text: "Копия не проходит: db-alpha — dump failed",
            level: "error",
          },
          {
            title: "Копия снова в порядке",
            text: "Копия снова в порядке: db-alpha",
            level: "success",
          },
          {
            title: "Копии нет по расписанию",
            text: "Копии нет по расписанию: db-beta",
            level: "warn",
          },
        ],
        [
          {
            title: "Backup check failed",
            text: "Backup check failed: db-alpha — dump failed",
            level: "error",
          },
          {
            title: "Backup is back to normal",
            text: "Backup is back to normal: db-alpha",
            level: "success",
          },
          {
            title: "Backup is missing on schedule",
            text: "No scheduled backup: db-beta",
            level: "warn",
          },
        ],
      );
      db.close();
    });

    it(`сайт не отвечает и восстановился (${locale})`, async () => {
      const db = openLocaleDb(locale);
      upsertResource(db, serverResource({ id: "shop", name: "shop", price: null, period: null }));
      const { accepted, fn } = collector();
      const runtime = makeRuntime(fn);
      const check: Check = {
        id: "site:shop",
        kind: "site",
        target: "https://shop.example",
        resourceId: "shop",
        lastSuccessAt: null,
        lastErrorAt: "2026-11-18T09:00:00.000Z",
        lastError: "timeout",
        manual: false,
      };
      upsertCheck(db, check);
      const incident = {
        id: "site-outage",
        kind: "site" as const,
        title: "Site outage",
        resourceId: "shop",
        startedAt: "2026-11-18T09:00:00.000Z",
        endedAt: null as string | null,
      };
      upsertIncident(db, incident);
      await runAlertTick(db, new Date("2026-11-18T09:05:00.000Z"), runtime);
      upsertCheck(db, { ...check, lastSuccessAt: "2026-11-18T09:10:00.000Z" });
      upsertIncident(db, { ...incident, endedAt: "2026-11-18T09:10:00.000Z" });
      await runAlertTick(db, new Date("2026-11-18T09:11:00.000Z"), runtime);
      assertMessages(
        locale,
        accepted,
        [
          { title: "Сайт не отвечает", text: "shop не отвечает", level: "error" },
          { title: "Сайт снова отвечает", text: "shop снова отвечает", level: "success" },
        ],
        [
          { title: "Site is not responding", text: "shop is not responding", level: "error" },
          { title: "Site is responding again", text: "shop is responding again", level: "success" },
        ],
      );
      db.close();
    });

    it(`сертификат истекает, истёк и снова в порядке (${locale})`, async () => {
      const db = openLocaleDb(locale);
      upsertResource(db, serverResource({ id: "shop", name: "shop", price: null, period: null }));
      const { accepted, fn } = collector();
      const runtime = makeRuntime(fn);
      const check: Check = {
        id: "site:shop",
        kind: "site",
        target: "https://shop.example",
        resourceId: "shop",
        lastSuccessAt: "2026-11-18T08:59:00.000Z",
        lastErrorAt: null,
        lastError: null,
        manual: false,
        certificateExpiresAt: "2026-11-20T09:00:00.000Z",
      };
      upsertCheck(db, check);
      await runAlertTick(db, new Date("2026-11-18T09:00:00.000Z"), runtime);
      await runAlertTick(db, new Date("2026-11-20T09:01:00.000Z"), runtime);
      upsertCheck(db, { ...check, certificateExpiresAt: "2027-02-18T09:00:00.000Z" });
      await runAlertTick(db, new Date("2026-11-20T09:05:00.000Z"), runtime);
      assertMessages(
        locale,
        accepted,
        [
          { title: "Сертификат истекает", text: "shop: сертификат истекает", level: "warn" },
          { title: "Сертификат истёк", text: "shop: сертификат истёк", level: "error" },
          {
            title: "Сертификат в порядке",
            text: "shop: с сертификатом снова всё в порядке",
            level: "success",
          },
        ],
        [
          { title: "Certificate is expiring", text: "shop: certificate is expiring", level: "warn" },
          { title: "Certificate has expired", text: "shop: certificate has expired", level: "error" },
          { title: "Certificate is OK", text: "shop: certificate is valid again", level: "success" },
        ],
      );
      db.close();
    });

    it(`лимит модели и возврат в норму (${locale})`, async () => {
      const db = openLocaleDb(locale);
      upsertResource(db, serverResource({ id: "claude", name: "claude", price: null, period: null }));
      const { accepted, fn } = collector();
      const runtime = makeRuntime(fn);
      const limit = (fraction: number, measuredAt: string) =>
        upsertModelLimit(db, {
          resourceId: "claude",
          window: "7d",
          fraction,
          resetsAt: "2026-11-25T09:00:00.000Z",
          measuredAt,
        });
      limit(0.95, "2026-11-18T09:00:00.000Z");
      await runAlertTick(db, new Date("2026-11-18T09:01:00.000Z"), runtime);
      limit(0.1, "2026-11-18T09:02:00.000Z");
      await runAlertTick(db, new Date("2026-11-18T09:03:00.000Z"), runtime);
      assertMessages(
        locale,
        accepted,
        [
          { title: "Лимит модели", text: "claude: лимит 7d: 95 %", level: "warn" },
          { title: "Лимит модели в норме", text: "claude: лимит модели снова в норме", level: "success" },
        ],
        [
          { title: "Model limit", text: "claude: limit 7d: 95 %", level: "warn" },
          {
            title: "Model limit is back to normal",
            text: "claude: model limit is back to normal",
            level: "success",
          },
        ],
      );
      db.close();
    });

    it(`баланс: пора пополнить, на исходе и пополнен (${locale})`, async () => {
      const db = openLocaleDb(locale);
      const { accepted, fn } = collector();
      const runtime = makeRuntime(fn);
      const put = (amount: number, recordedAt: string) =>
        upsertResource(
          db,
          resourceSchema.parse({
            id: "timeweb",
            kind: "balance",
            name: "Timeweb",
            price: null,
            currency: "RUB",
            period: null,
            paidUntil: null,
            payment: "manual",
            ownership: "own",
            balance: { amount, dailySpend: 100, recordedAt, source: "timeweb" },
          }),
        );
      put(300, "2026-11-18T10:00:00.000Z");
      await runAlertTick(db, new Date("2026-11-18T10:00:00.000Z"), runtime);
      put(5000, "2026-11-18T14:00:00.000Z");
      await runAlertTick(db, new Date("2026-11-18T14:00:00.000Z"), runtime);
      put(0, "2026-11-18T15:00:00.000Z");
      await runAlertTick(db, new Date("2026-11-18T15:00:00.000Z"), runtime);
      put(5000, "2026-11-18T16:00:00.000Z");
      await runAlertTick(db, new Date("2026-11-18T16:00:00.000Z"), runtime);
      assertMessages(
        locale,
        accepted,
        [
          {
            title: "Пора пополнить баланс",
            text: "Timeweb: денег хватит на 3 дня",
            level: "warn",
          },
          {
            title: "Баланс пополнен",
            text: "Timeweb: денег снова достаточно",
            level: "success",
          },
          {
            title: "Баланс на исходе",
            text: "Timeweb: денег хватит меньше чем на день",
            level: "error",
          },
          {
            title: "Баланс пополнен",
            text: "Timeweb: денег снова достаточно",
            level: "success",
          },
        ],
        [
          {
            title: "Time to top up the balance",
            text: "Timeweb: funds will last for 3 days",
            level: "warn",
          },
          {
            title: "Balance topped up",
            text: "Timeweb: funds are sufficient again",
            level: "success",
          },
          {
            title: "Balance is running low",
            text: "Timeweb: less than a day of funds left",
            level: "error",
          },
          {
            title: "Balance topped up",
            text: "Timeweb: funds are sufficient again",
            level: "success",
          },
        ],
      );
      db.close();
    });

    it(`оплата: скоро, сегодня, просрочена (${locale})`, async () => {
      const db = openLocaleDb(locale);
      const { accepted, fn } = collector();
      const runtime = makeRuntime(fn);
      upsertResource(db, serverResource({ paidUntil: "2026-11-25" }));
      await runAlertTick(db, new Date("2026-11-18T07:00:00.000Z"), runtime);
      await runAlertTick(db, new Date("2026-11-25T07:00:00.000Z"), runtime);
      await runAlertTick(db, new Date("2026-11-25T21:01:00.000Z"), runtime);
      assertMessages(
        locale,
        accepted,
        [
          {
            title: "Скоро оплата",
            text: "Через 7 дней оплата srv-alpha, 2 989 ₽",
            level: "warn",
          },
          {
            title: "Оплата сегодня",
            text: "Сегодня оплата srv-alpha, 2 989 ₽",
            level: "warn",
          },
          {
            title: "Оплата просрочена",
            text: "Просрочена оплата srv-alpha, 2 989 ₽: просрочено 1 день",
            level: "error",
          },
        ],
        [
          {
            title: "Upcoming payment",
            text: "Upcoming payment: srv-alpha, 2,989 ₽, in 7 days",
            level: "warn",
          },
          {
            title: "Payment is due today",
            text: "Payment due today: srv-alpha, 2,989 ₽",
            level: "warn",
          },
          {
            title: "Payment is overdue",
            text: "Payment overdue: srv-alpha, 2,989 ₽, 1 day overdue",
            level: "error",
          },
        ],
      );
      db.close();
    });
  }
});

describe("server/alerts: ключи не зависят от языка", () => {
  const languageChanges = [
    { from: "ru", to: "en", startTitle: "Сервер не отвечает", endTitle: "Server is back online" },
    { from: "en", to: "ru", startTitle: "Server is not responding", endTitle: "Сервер снова на связи" },
  ] as const;
  for (const change of languageChanges) {
    it(`смена языка ${change.from}→${change.to} при том же состоянии не шлёт тревогу второй раз`, async () => {
      const db = openLocaleDb(change.from);
      upsertResource(db, serverResource());
      const { accepted, fn } = collector();
      const runtime = makeRuntime(fn);
      insertMeasurement(db, measurement("srv-alpha", "2026-11-18T09:00:00.000Z"));
      const now = new Date("2026-11-18T09:05:00.000Z");
      const first = await runAlertTick(db, now, runtime);
      expect(first.created).toBe(1);
      expect(accepted).toHaveLength(1);
      expect(accepted[0]!.title).toBe(change.startTitle);

      putSettings(db, { ...getSettings(db), locale: change.to });
      const second = await runAlertTick(db, now, runtime);
      expect(second.created).toBe(0);
      expect(accepted).toHaveLength(1);
      expect(accepted[0]!.title).toBe(change.startTitle);

      // следующее состояние то же самое, просто другой тик
      await runAlertTick(db, new Date("2026-11-18T09:06:00.000Z"), runtime);
      expect(accepted).toHaveLength(1);

      // Снятие по тому же ключу: после смены языка конец приходит один раз и на новом языке.
      insertMeasurement(db, measurement("srv-alpha", "2026-11-18T09:10:00.000Z", 40, "m-up"));
      const ended = await runAlertTick(db, new Date("2026-11-18T09:10:00.000Z"), runtime);
      expect(ended.created).toBe(1);
      expect(accepted).toHaveLength(2);
      expect(accepted[1]!.title).toBe(change.endTitle);
      await runAlertTick(db, new Date("2026-11-18T09:11:00.000Z"), runtime);
      expect(accepted).toHaveLength(2);
      db.close();
    });
  }

  it("смена языка после точечной тревоги оплаты не шлёт её повторно", async () => {
    const db = openLocaleDb("ru");
    const { accepted, fn } = collector();
    const runtime = makeRuntime(fn);
    upsertResource(db, serverResource({ paidUntil: "2026-11-25" }));
    const now = new Date("2026-11-18T07:00:00.000Z");
    await runAlertTick(db, now, runtime);
    expect(accepted).toHaveLength(1);
    expect(accepted[0]!.title).toBe("Скоро оплата");
    putSettings(db, { ...getSettings(db), locale: "en" });
    const again = await runAlertTick(db, now, runtime);
    expect(again.created).toBe(0);
    expect(accepted).toHaveLength(1);
    db.close();
  });
});

describe("server/alerts: тестовое сообщение и письмо на языке пространства", () => {
  for (const locale of NEITHER_LOCALE) {
    it(`sendTestAlert: заголовок, текст и кнопка на ${locale}`, async () => {
      const { accepted, fn } = collector();
      const runtime = makeRuntime(fn);
      await expect(sendTestAlert(runtime, new Date("2026-11-18T10:00:00.000Z"), locale)).resolves.toEqual({
        ok: true,
      });
      expect(accepted).toHaveLength(1);
      if (locale === "ru") {
        expect(accepted[0]).toMatchObject({
          title: "Проверка Пульта",
          text: "Проверочное сообщение: связь с каналом работает.",
          link: { url: PUBLIC_URL, label: "Открыть Пульт" },
        });
      } else {
        expect(accepted[0]).toMatchObject({ title: "Pult test", link: { label: "Open Pult" } });
        expect(hasCyrillic(accepted[0]!.title)).toBe(false);
        expect(hasCyrillic(accepted[0]!.text)).toBe(false);
        expect(hasCyrillic(accepted[0]!.link.label)).toBe(false);
      }
    });
  }

  it("письмо о красной тревоге на английском без кириллицы", async () => {
    const db = openLocaleDb("en");
    upsertResource(db, serverResource());
    insertMeasurement(db, measurement("srv-alpha", "2026-11-18T09:00:00.000Z"));
    const mails: Array<{ subject: string; text: string }> = [];
    const runtime = buildAlertRuntime(
      { webhookUrl: WEBHOOK, publicUrl: PUBLIC_URL, smtp: null, mailTo: "owner@example.com" },
      {
        fetch: (async () => ({ status: 500 }) as Response) as unknown as typeof fetch,
        mailer: async (mail) => {
          mails.push(mail);
        },
      },
    );
    await runAlertTick(db, new Date("2026-11-18T09:05:00.000Z"), runtime);
    await runAlertTick(db, new Date("2026-11-18T09:10:00.000Z"), runtime);
    expect(mails).toHaveLength(1);
    expect(mails[0]!.subject).toBe("Pult: Server is not responding");
    expect(hasCyrillic(mails[0]!.subject)).toBe(false);
    expect(hasCyrillic(mails[0]!.text)).toBe(false);
    db.close();
  });

  it("происшествия с сохранённым русским заголовком: en без кириллицы, ru как раньше", async () => {
    for (const locale of NEITHER_LOCALE) {
      const db = openLocaleDb(locale);
      const { accepted, fn } = collector();
      const runtime = makeRuntime(fn);
      upsertIncident(db, {
        id: "inc-site",
        kind: "site",
        title: "Сайт shop не отвечает",
        resourceId: null,
        startedAt: "2026-11-18T09:00:00.000Z",
        endedAt: null,
      });
      await runAlertTick(db, new Date("2026-11-18T09:05:00.000Z"), runtime);
      upsertIncident(db, {
        id: "inc-site",
        kind: "site",
        title: "Сайт shop не отвечает",
        resourceId: null,
        startedAt: "2026-11-18T09:00:00.000Z",
        endedAt: "2026-11-18T09:10:00.000Z",
      });
      await runAlertTick(db, new Date("2026-11-18T09:15:00.000Z"), runtime);

      if (locale === "en") {
        expect(accepted.map((payload) => [payload.title, payload.text])).toEqual([
          ["Site is not responding", "Site shop is not responding"],
          ["Site is responding again", "shop is responding again"],
        ]);
        for (const payload of accepted) {
          expect(hasCyrillic(payload.title)).toBe(false);
          expect(hasCyrillic(payload.text)).toBe(false);
        }
      } else {
        expect(accepted.map((payload) => [payload.title, payload.text])).toEqual([
          ["Сайт не отвечает", "Сайт shop не отвечает не отвечает"],
          ["Сайт снова отвечает", "Сайт shop не отвечает снова отвечает"],
        ]);
      }
      db.close();
    }
  });

  it("английские тревоги с реальными ошибками сборщика не содержат кириллицы", async () => {
    const db = openLocaleDb("en");
    const { accepted, fn } = collector();
    const runtime = makeRuntime(fn);
    upsertResource(db, serverResource());
    const base: Check = {
      id: "backup-alpha",
      kind: "backup",
      target: "db-alpha",
      resourceId: null,
      lastSuccessAt: null,
      lastErrorAt: "2026-11-18T09:00:00.000Z",
      lastError: "файл не найден",
      manual: false,
    };
    const unit: Check = {
      ...base,
      id: "unit-worker",
      kind: "unit",
      target: "worker",
      resourceId: "srv-alpha",
      lastError: "systemctl недоступен",
      consecutiveFailures: 3,
      checkedAt: "2026-11-18T09:00:00.000Z",
    };
    upsertCheck(db, base);
    upsertCheck(db, unit);
    await runAlertTick(db, new Date("2026-11-18T09:05:00.000Z"), runtime);
    const backup = accepted.find((payload) => payload.dedupKey.includes("backup:backup-alpha"));
    const service = accepted.find((payload) => payload.dedupKey.includes("server:check:unit-worker"));
    expect(backup).toMatchObject({
      title: "Backup check failed",
      text: "Backup check failed: db-alpha — file not found",
    });
    expect(service).toMatchObject({
      title: "Service is down",
      text: "srv-alpha: worker — systemctl is unavailable",
    });
    for (const payload of accepted) {
      expect(hasCyrillic(payload.title), payload.title).toBe(false);
      expect(hasCyrillic(payload.text), payload.text).toBe(false);
    }
    db.close();
  });

  it("чужой язык не попадает в заголовок происшествия при восстановлении сайта", async () => {
    const db = openLocaleDb("en");
    const { accepted, fn } = collector();
    const runtime = makeRuntime(fn);
    upsertIncident(db, {
      id: "inc-site",
      kind: "site",
      title: "Site incident",
      resourceId: null,
      startedAt: "2026-11-18T09:00:00.000Z",
      endedAt: null,
    });
    await runAlertTick(db, new Date("2026-11-18T09:05:00.000Z"), runtime);
    upsertIncident(db, {
      id: "inc-site",
      kind: "site",
      title: "Site incident",
      resourceId: null,
      startedAt: "2026-11-18T09:00:00.000Z",
      endedAt: "2026-11-18T09:10:00.000Z",
    });
    await runAlertTick(db, new Date("2026-11-18T09:15:00.000Z"), runtime);
    expect(accepted.map((payload) => payload.title)).toEqual([
      "Site is not responding",
      "Site is responding again",
    ]);
    for (const payload of accepted) expect(hasCyrillic(payload.text)).toBe(false);
    db.close();
  });
});

describe("server/alerts: язык из последнего входа, если в настройках не выбран", () => {
  for (const locale of NEITHER_LOCALE) {
    it(`runtime.lastLoginLocale = ${locale} при settings.locale = null`, async () => {
      const db = openLocaleDb("ru");
      putSettings(db, { ...getSettings(db), locale: null });
      upsertResource(db, serverResource());
      const { accepted, fn } = collector();
      const runtime = buildAlertRuntime(
        { webhookUrl: WEBHOOK, publicUrl: PUBLIC_URL, smtp: null, mailTo: null },
        { fetch: fn, mailer: null, lastLoginLocale: locale },
      );
      insertMeasurement(db, measurement("srv-alpha", "2026-11-18T09:00:00.000Z"));
      await runAlertTick(db, new Date("2026-11-18T09:05:00.000Z"), runtime);
      expect(accepted).toHaveLength(1);
      if (locale === "en") {
        expect(accepted[0]!.title).toBe("Server is not responding");
        expect(hasCyrillic(accepted[0]!.text)).toBe(false);
      } else {
        expect(accepted[0]!.title).toBe("Сервер не отвечает");
      }
      db.close();
    });
  }

  it("без выбранного и записанного языка — русский", async () => {
    const db = openLocaleDb("ru");
    putSettings(db, { ...getSettings(db), locale: null });
    upsertResource(db, serverResource());
    const { accepted, fn } = collector();
    await runAlertTick(
      db,
      new Date("2026-11-18T09:05:00.000Z"),
      makeRuntime(fn),
    );
    insertMeasurement(db, measurement("srv-alpha", "2026-11-18T09:00:00.000Z"));
    await runAlertTick(
      db,
      new Date("2026-11-18T09:05:00.000Z"),
      makeRuntime(fn),
    );
    expect(accepted[0]!.title).toBe("Сервер не отвечает");
    db.close();
  });
});
