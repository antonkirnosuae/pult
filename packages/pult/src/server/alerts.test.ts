import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resourceSchema, settingsSchema, type Check, type Resource } from "../contract/index.js";
import {
  applyAlertSettingsChange,
  buildAlertRuntime,
  retryDelayMs,
  runAlertTick,
  sanitizeAlertError,
  sendTestAlert,
  startAlertScheduler,
  type AlertMail,
  type AlertPayload,
} from "./alerts.js";
import { readAlertConfig, type AlertConfig } from "./alerts.config.js";
import { buildApp, openDb } from "./app.js";
import { getAlert, listActiveConditions, listAlerts } from "./alerts.repo.js";
import {
  compactMeasurements,
  deleteCheck,
  insertMeasurement,
  listChecks,
  listIncidents,
  upsertCheck,
  upsertIncident,
  upsertModelLimit,
} from "./telemetry.repo.js";
import { upsertResource } from "./resources.repo.js";
import { getSettings, putSettings } from "./settings.repo.js";
import { markResourcePaid } from "./payments.repo.js";
import type { Session } from "./sessions.repo.js";

const WEBHOOK = "https://hooks.taskless.invalid/api/hooks/tlhook_test_secret_1350";
const PUBLIC_URL = "https://pult.example";

const ORIGIN = "http://127.0.0.1:3030";
const APP_CONFIG = {
  version: "0.1.0",
  webDir: join(tmpdir(), "pult-no-web"),
  ownerSub: "owner",
  oidcIssuer: "https://taskless.ru/api",
  oidcClientId: "tl_client",
  oidcClientSecret: "tlsec_secret",
  publicUrl: ORIGIN,
};

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDbFile(): string {
  const dir = mkdtempSync(join(tmpdir(), "pult-alerts-"));
  dirs.push(dir);
  return join(dir, "pult.sqlite");
}

function at(iso: string): Date {
  return new Date(iso);
}

function server(overrides: Partial<Resource> = {}): Resource {
  return resourceSchema.parse({
    id: "firstvds-main",
    kind: "server",
    name: "firstvds-main",
    price: 2989,
    currency: "RUB",
    period: "month",
    paidUntil: null,
    payment: "manual",
    ownership: "own",
    required: true,
    breaksWithout: "Ансамблист, Tacet",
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

type FetchCall = { url: string; payload: AlertPayload };

function fakeFetch(statuses: number[] = [204]) {
  const calls: FetchCall[] = [];
  const accepted: AlertPayload[] = [];
  let index = 0;
  const fn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const payload = JSON.parse(String(init?.body)) as AlertPayload;
    const status = statuses[Math.min(index, statuses.length - 1)] ?? 204;
    index += 1;
    calls.push({ url, payload });
    if (status >= 200 && status < 300) accepted.push(payload);
    return { status } as Response;
  }) as typeof fetch;
  return { fn, calls, accepted };
}

function runtimeWith(
  fetchFn: typeof fetch,
  mails: AlertMail[] = [],
  failMail = false,
) {
  const config: AlertConfig = {
    webhookUrl: WEBHOOK,
    publicUrl: PUBLIC_URL,
    smtp: null,
    mailTo: "owner@example.com",
  };
  return buildAlertRuntime(config, {
    fetch: fetchFn,
    mailer: async (mail) => {
      if (failMail) throw new Error(`smtp упал ${WEBHOOK}`);
      mails.push(mail);
    },
  });
}

describe("server/alerts критерии", () => {
  it("беда длится час, Пульт перезапущен посередине → ровно два сообщения: начало и конец", async () => {
    const file = tempDbFile();
    let db = openDb(file);
    upsertResource(db, server());
    insertMeasurement(db, measurement("firstvds-main", "2026-11-18T09:00:00.000Z"));
    const fetchState = fakeFetch();
    const runtime = runtimeWith(fetchState.fn);

    await runAlertTick(db, at("2026-11-18T09:05:00.000Z"), runtime);
    await runAlertTick(db, at("2026-11-18T09:20:00.000Z"), runtime);
    expect(fetchState.accepted).toHaveLength(1);
    expect(fetchState.accepted[0]).toMatchObject({
      title: "Сервер не отвечает",
      text: "firstvds-main не отвечает 5 минут. Встали: Ансамблист, Tacet",
      level: "error",
      link: { url: PUBLIC_URL, label: "Открыть Пульт" },
    });

    // Перезапуск посередине: база та же, активное условие и отправленное в ней.
    db.close();
    db = openDb(file);
    await runAlertTick(db, at("2026-11-18T09:30:00.000Z"), runtime);
    await runAlertTick(db, at("2026-11-18T09:50:00.000Z"), runtime);
    expect(fetchState.accepted).toHaveLength(1);

    // Сервер ожил — одно сообщение о конце.
    insertMeasurement(db, measurement("firstvds-main", "2026-11-18T09:56:00.000Z"));
    await runAlertTick(db, at("2026-11-18T10:00:00.000Z"), runtime);
    expect(fetchState.accepted).toHaveLength(2);
    expect(fetchState.accepted[1]).toMatchObject({
      title: "Сервер снова на связи",
      text: "firstvds-main снова отвечает",
      level: "success",
    });
    expect(new Set(fetchState.accepted.map((payload) => payload.dedupKey)).size).toBe(2);
    db.close();
  });

  it("вебхук отвечает 500 десять минут → одно письмо о красной тревоге, о жёлтой писем нет; ожил — сообщение ушло один раз", async () => {
    const db = openDb(":memory:");
    upsertResource(db, server({ id: "red", name: "red" }));
    upsertResource(db, server({ id: "yellow", name: "yellow", required: false }));
    insertMeasurement(db, measurement("red", "2026-11-18T09:00:00.000Z"));
    insertMeasurement(db, measurement("yellow", "2026-11-18T09:00:00.000Z"));
    const fetchState = fakeFetch([500, 500, 500, 500, 500, 500, 500, 500, 204]);
    const mails: AlertMail[] = [];
    const runtime = runtimeWith(fetchState.fn, mails);

    const start = at("2026-11-18T09:05:00.000Z").getTime();
    for (let minute = 0; minute <= 9; minute += 1) {
      await runAlertTick(db, new Date(start + minute * 60_000), runtime);
    }
    // За десять минут — одна попытка на тик на каждое событие, письмо только по красной.
    expect(mails).toHaveLength(1);
    expect(mails[0]!.subject).toContain("Сервер не отвечает");
    expect(mails[0]!.text).toContain("red");
    expect(mails[0]!.text).not.toContain("yellow");
    expect(fetchState.accepted).toHaveLength(0);

    await runAlertTick(db, new Date(start + 10 * 60_000), runtime);
    expect(fetchState.accepted).toHaveLength(2);
    expect(fetchState.accepted.map((payload) => payload.dedupKey).sort()).toEqual(
      [
        `start:server:red:${new Date(start).toISOString()}`,
        `start:server:yellow:${new Date(start).toISOString()}`,
      ].sort(),
    );
    expect(fetchState.accepted.map((payload) => payload.level).sort()).toEqual(["error", "warn"]);

    // Дальше тиков больше нет — повторов тоже.
    await runAlertTick(db, new Date(start + 11 * 60_000), runtime);
    expect(fetchState.accepted).toHaveLength(2);
    expect(mails).toHaveLength(1);
    expect(retryDelayMs(1)).toBeLessThan(retryDelayMs(2));
    expect(retryDelayMs(2)).toBeLessThan(retryDelayMs(3));
    db.close();
  });

  it("диски: корень 40 %, /mnt/backup 91 % → одна тревога с путём; ниже 82 % снимается", async () => {
    const db = openDb(":memory:");
    upsertResource(db, server());
    const fetchState = fakeFetch();
    const runtime = runtimeWith(fetchState.fn);
    const t0 = at("2026-11-18T10:00:00.000Z").getTime();
    const withBackup = (percent: number) => ({
      ...measurement("firstvds-main", new Date(t0).toISOString(), 40),
      disks: [
        { mount: "/", totalGb: 120, freeGb: 72, percent: 40 },
        { mount: "/mnt/backup", totalGb: 100, freeGb: 100 - percent, percent },
      ],
    });

    insertMeasurement(db, { ...withBackup(91), id: "m-root-40-backup-91" });
    await runAlertTick(db, new Date(t0), runtime);
    expect(fetchState.accepted).toHaveLength(1);
    expect(fetchState.accepted[0]!.text).toContain("/mnt/backup");
    expect(fetchState.accepted[0]!.dedupKey).toContain("disk:firstvds-main:/mnt/backup");

    // 84 % выше порога снятия 82 % — тревога не повторяется и не снимается.
    insertMeasurement(db, {
      ...withBackup(84),
      measuredAt: new Date(t0 + 60_000).toISOString(),
      id: "m-backup-84",
    });
    await runAlertTick(db, new Date(t0 + 60_000), runtime);
    expect(fetchState.accepted).toHaveLength(1);

    // Ниже 82 % — тревога снимается, в тексте снова назван путь.
    insertMeasurement(db, {
      ...withBackup(81.9),
      measuredAt: new Date(t0 + 120_000).toISOString(),
      id: "m-backup-819",
    });
    await runAlertTick(db, new Date(t0 + 120_000), runtime);
    expect(fetchState.accepted).toHaveLength(2);
    expect(fetchState.accepted[1]).toMatchObject({
      title: "Диск в норме",
      level: "success",
    });
    expect(fetchState.accepted[1]!.text).toContain("/mnt/backup");
    db.close();
  });

  it("диск ходит между 84 и 86 % → одно сообщение о начале, о конце — только ниже 82 %", async () => {
    const db = openDb(":memory:");
    upsertResource(db, server());
    const fetchState = fakeFetch();
    const runtime = runtimeWith(fetchState.fn);
    const t0 = at("2026-11-18T10:00:00.000Z").getTime();

    const disks = [86, 84, 85, 86, 84, 82, 84, 81.9, 86];
    for (let i = 0; i < disks.length; i += 1) {
      const moment = new Date(t0 + i * 60_000);
      insertMeasurement(
        db,
        measurement("firstvds-main", moment.toISOString(), disks[i], `m-${i}`),
      );
      await runAlertTick(db, moment, runtime);
    }

    // 86 — начало; 84/85/86/84/82/84 — не дребезжит; 81.9 — конец; 86 снова — начало.
    const texts = fetchState.accepted.map((payload) => payload.text);
    expect(texts).toHaveLength(3);
    expect(texts[0]).toBe("Диск firstvds-main занят на 86 %");
    expect(texts[1]).toBe("Диск firstvds-main снова в норме: занято 81,9 %");
    expect(fetchState.accepted[1]!.level).toBe("success");
    expect(texts[2]).toBe("Диск firstvds-main занят на 86 %");
    db.close();
  });

  it("замер без данных о дисках (disks:null) не снимает активную тревогу и не шлёт «снова в норме»", async () => {
    const db = openDb(":memory:");
    upsertResource(db, server());
    const fetchState = fakeFetch();
    const runtime = runtimeWith(fetchState.fn);
    const t0 = at("2026-11-18T10:00:00.000Z").getTime();

    insertMeasurement(db, {
      ...measurement("firstvds-main", new Date(t0).toISOString(), 91, "m-disk-91"),
      disks: [{ mount: "/", totalGb: 100, freeGb: 9, percent: 91 }],
    });
    await runAlertTick(db, new Date(t0), runtime);
    expect(fetchState.accepted).toHaveLength(1);
    expect(listActiveConditions(db).some((item) => item.conditionKey === "disk:firstvds-main")).toBe(true);

    // df не ответил: диск неизвестен, а не занят на 0 %.
    insertMeasurement(db, {
      ...measurement("firstvds-main", new Date(t0 + 60_000).toISOString(), 0, "m-disk-unknown"),
      disks: null,
    });
    await runAlertTick(db, new Date(t0 + 60_000), runtime);
    expect(fetchState.accepted).toHaveLength(1);
    expect(listActiveConditions(db).some((item) => item.conditionKey === "disk:firstvds-main")).toBe(true);

    // Пустой список дисков и старый маркер diskPercent=0 — тоже «неизвестно»,
    // а не корень с 0 %: активная тревога не снимается.
    insertMeasurement(db, {
      ...measurement("firstvds-main", new Date(t0 + 90_000).toISOString(), 0, "m-disk-empty"),
      disks: [],
    });
    await runAlertTick(db, new Date(t0 + 90_000), runtime);
    expect(fetchState.accepted).toHaveLength(1);
    expect(listActiveConditions(db).some((item) => item.conditionKey === "disk:firstvds-main")).toBe(true);

    // Данные вернулись и диск действительно освободился — только тогда конец.
    insertMeasurement(db, {
      ...measurement("firstvds-main", new Date(t0 + 120_000).toISOString(), 81, "m-disk-81"),
      disks: [{ mount: "/", totalGb: 100, freeGb: 19, percent: 81 }],
    });
    await runAlertTick(db, new Date(t0 + 120_000), runtime);
    expect(fetchState.accepted).toHaveLength(2);
    expect(fetchState.accepted[1]).toMatchObject({ title: "Диск в норме", level: "success" });
    expect(fetchState.accepted[1]!.text).toContain("81");
    expect(listActiveConditions(db).some((item) => item.conditionKey === "disk:firstvds-main")).toBe(false);
    db.close();
  });

  it("некорневой диск /mnt/backup не опросился (percent:null): тревога не снимается и новая не включается, остальные диски считаются, размонтирован — снимается", async () => {
    const db = openDb(":memory:");
    upsertResource(db, server());
    const fetchState = fakeFetch();
    const runtime = runtimeWith(fetchState.fn);
    const t0 = at("2026-11-18T10:00:00.000Z").getTime();
    const backupKey = "disk:firstvds-main:/mnt/backup";
    const rootKey = "disk:firstvds-main";

    // Первый же замер: /mnt/backup известен, но не опросился — новую тревогу не шлём.
    insertMeasurement(db, {
      ...measurement("firstvds-main", new Date(t0).toISOString(), 50, "m-backup-unknown-first"),
      disks: [
        { mount: "/", totalGb: 120, freeGb: 60, percent: 50 },
        { mount: "/mnt/backup", totalGb: null, freeGb: null, percent: null },
      ],
    });
    await runAlertTick(db, new Date(t0), runtime);
    expect(fetchState.accepted).toHaveLength(0);
    expect(listActiveConditions(db).some((item) => item.conditionKey === backupKey)).toBe(false);

    // /mnt/backup 91 % — приходит тревога с путём.
    insertMeasurement(db, {
      ...measurement("firstvds-main", new Date(t0 + 60_000).toISOString(), 50, "m-backup-91"),
      disks: [
        { mount: "/", totalGb: 120, freeGb: 60, percent: 50 },
        { mount: "/mnt/backup", totalGb: 100, freeGb: 9, percent: 91 },
      ],
    });
    await runAlertTick(db, new Date(t0 + 60_000), runtime);
    expect(fetchState.accepted).toHaveLength(1);
    expect(fetchState.accepted[0]!.dedupKey).toContain(backupKey);
    expect(listActiveConditions(db).some((item) => item.conditionKey === backupKey)).toBe(true);

    // /mnt/backup не ответил при живом корне — тревога и путь на месте, «в норме» нет.
    insertMeasurement(db, {
      ...measurement("firstvds-main", new Date(t0 + 120_000).toISOString(), 50, "m-backup-unknown"),
      disks: [
        { mount: "/", totalGb: 120, freeGb: 60, percent: 50 },
        { mount: "/mnt/backup", totalGb: null, freeGb: null, percent: null },
      ],
    });
    await runAlertTick(db, new Date(t0 + 120_000), runtime);
    expect(fetchState.accepted).toHaveLength(1);
    expect(listActiveConditions(db).some((item) => item.conditionKey === backupKey)).toBe(true);

    // В том же замере корень вырос до 90 % — корневая тревога приходит, backup остаётся.
    insertMeasurement(db, {
      ...measurement("firstvds-main", new Date(t0 + 180_000).toISOString(), 90, "m-root-90-backup-unknown"),
      disks: [
        { mount: "/", totalGb: 120, freeGb: 12, percent: 90 },
        { mount: "/mnt/backup", totalGb: null, freeGb: null, percent: null },
      ],
    });
    await runAlertTick(db, new Date(t0 + 180_000), runtime);
    expect(fetchState.accepted).toHaveLength(2);
    expect(fetchState.accepted[1]!.dedupKey).toContain(rootKey);
    expect(fetchState.accepted[1]!.text).toContain("90");
    expect(listActiveConditions(db).some((item) => item.conditionKey === backupKey)).toBe(true);
    expect(listActiveConditions(db).some((item) => item.conditionKey === rootKey)).toBe(true);

    // /mnt/backup нет в списке совсем — размонтирован, тревога по нему снимается.
    insertMeasurement(db, {
      ...measurement("firstvds-main", new Date(t0 + 240_000).toISOString(), 90, "m-backup-unmounted"),
      disks: [{ mount: "/", totalGb: 120, freeGb: 12, percent: 90 }],
    });
    await runAlertTick(db, new Date(t0 + 240_000), runtime);
    expect(fetchState.accepted).toHaveLength(3);
    expect(fetchState.accepted[2]).toMatchObject({ title: "Диск в норме", level: "success" });
    expect(fetchState.accepted[2]!.text).toContain("/mnt/backup");
    expect(listActiveConditions(db).some((item) => item.conditionKey === backupKey)).toBe(false);
    expect(listActiveConditions(db).some((item) => item.conditionKey === rootKey)).toBe(true);
    db.close();
  });

  it("адрес вебхука не попадает в ошибки, журнал и ответы", async () => {
    const db = openDb(":memory:");
    upsertResource(db, server());
    insertMeasurement(db, measurement("firstvds-main", "2026-11-18T09:00:00.000Z"));
    const logs: string[] = [];
    const spies = [
      vi.spyOn(console, "log").mockImplementation((...args) => logs.push(args.join(" "))),
      vi.spyOn(console, "error").mockImplementation((...args) => logs.push(args.join(" "))),
      vi.spyOn(console, "warn").mockImplementation((...args) => logs.push(args.join(" "))),
    ];
    try {
      const failingFetch = (async () => {
        throw new Error(`connect ECONNREFUSED ${WEBHOOK}`);
      }) as typeof fetch;
      const mails: AlertMail[] = [];
      const runtime = runtimeWith(failingFetch, mails, true);
      const start = at("2026-11-18T09:05:00.000Z").getTime();
      for (let minute = 0; minute <= 6; minute += 1) {
        await runAlertTick(db, new Date(start + minute * 60_000), runtime);
      }
      const dialog = startAlertScheduler({
        db,
        runtime,
        now: () => new Date(start + 10 * 60_000),
        intervalMs: 5,
        onError: (message) => console.error(message),
      });
      await new Promise((resolve) => setTimeout(resolve, 25));
      dialog();

      const all = JSON.stringify(listAlerts(db));
      const sanitized = sanitizeAlertError(new Error(`boom ${WEBHOOK}`), runtime);
      expect(all).not.toContain(WEBHOOK);
      expect(all).not.toContain("tlhook_test_secret_1350");
      expect(sanitized).not.toContain(WEBHOOK);
      expect(logs.join("\n")).not.toContain(WEBHOOK);
      expect(logs.join("\n")).not.toContain("tlhook_test_secret_1350");
      expect(() => readAlertConfig({ PULT_WEBHOOK_URL: `not-a-url ${WEBHOOK}` })).toThrow(
        /PULT_WEBHOOK_URL/,
      );
      try {
        readAlertConfig({ PULT_WEBHOOK_URL: `not-a-url ${WEBHOOK}` });
      } catch (error) {
        expect(String(error)).not.toContain(WEBHOOK);
      }
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    db.close();
  });
});

describe("server/alerts правила", () => {
  it("оплата: порог и срок не раньше 10:00 МСК, просрочка на следующий день", async () => {
    const db = openDb(":memory:");
    upsertResource(db, server({ paidUntil: "2026-11-25" }));
    const fetchState = fakeFetch();
    const runtime = runtimeWith(fetchState.fn);

    // 2026-11-18 09:59 МСК — до 10:00 молчим.
    await runAlertTick(db, at("2026-11-18T06:59:00.000Z"), runtime);
    expect(fetchState.accepted).toHaveLength(0);
    // 10:00 МСК — «Через 7 дней оплата firstvds-main, 2 989 ₽».
    await runAlertTick(db, at("2026-11-18T07:00:00.000Z"), runtime);
    expect(fetchState.accepted).toHaveLength(1);
    expect(fetchState.accepted[0]).toMatchObject({
      title: "Скоро оплата",
      text: "Через 7 дней оплата firstvds-main, 2 989 ₽",
      level: "warn",
    });
    await runAlertTick(db, at("2026-11-18T08:00:00.000Z"), runtime);
    expect(fetchState.accepted).toHaveLength(1);

    // День срока: до 10:00 молчим, в 10:00 — второе сообщение.
    await runAlertTick(db, at("2026-11-25T06:59:00.000Z"), runtime);
    expect(fetchState.accepted).toHaveLength(1);
    await runAlertTick(db, at("2026-11-25T07:00:00.000Z"), runtime);
    expect(fetchState.accepted).toHaveLength(2);
    expect(fetchState.accepted[1]).toMatchObject({
      title: "Оплата сегодня",
      text: "Сегодня оплата firstvds-main, 2 989 ₽",
      level: "warn",
    });

    // В день срока просрочки нет; на следующий день — красная тревога.
    await runAlertTick(db, at("2026-11-25T20:59:00.000Z"), runtime);
    expect(fetchState.accepted).toHaveLength(2);
    await runAlertTick(db, at("2026-11-25T21:01:00.000Z"), runtime);
    expect(fetchState.accepted).toHaveLength(3);
    expect(fetchState.accepted[2]).toMatchObject({
      title: "Оплата просрочена",
      level: "error",
    });
    expect(fetchState.accepted[2]!.text).toContain("firstvds-main");
    db.close();
  });

  it("выключенный вид тревог не шлётся; включили — старое задним числом не приходит", async () => {
    const db = openDb(":memory:");
    upsertResource(db, server());
    const fetchState = fakeFetch();
    const runtime = runtimeWith(fetchState.fn);
    const t0 = at("2026-11-18T10:00:00.000Z").getTime();

    const initial = settingsSchema.parse({});
    putSettings(db, { ...initial, alerts: { ...initial.alerts, disk: false } });
    insertMeasurement(db, measurement("firstvds-main", new Date(t0).toISOString(), 86));
    await runAlertTick(db, new Date(t0), runtime);
    expect(fetchState.accepted).toHaveLength(0);

    // Включили, пока диск всё ещё 86 % — старая тревога не приходит.
    putSettings(db, initial);
    applyAlertSettingsChange(db, new Date(t0 + 60_000), ["disk"]);
    insertMeasurement(db, measurement("firstvds-main", new Date(t0 + 60_000).toISOString(), 86, "m2"));
    await runAlertTick(db, new Date(t0 + 60_000), runtime);
    expect(fetchState.accepted).toHaveLength(0);

    // Диск освободился — конец старого эпизода молчит; новый подъём уже шлётся.
    insertMeasurement(db, measurement("firstvds-main", new Date(t0 + 120_000).toISOString(), 70, "m3"));
    await runAlertTick(db, new Date(t0 + 120_000), runtime);
    expect(fetchState.accepted).toHaveLength(0);
    insertMeasurement(db, measurement("firstvds-main", new Date(t0 + 180_000).toISOString(), 86, "m4"));
    await runAlertTick(db, new Date(t0 + 180_000), runtime);
    expect(fetchState.accepted).toHaveLength(1);
    expect(fetchState.accepted[0]!.text).toBe("Диск firstvds-main занят на 86 %");
    db.close();
  });

  it("смена настроек через API: выключили и включили без тика — старое не приходит", async () => {
    const session: Session = {
      id: "s",
      sub: "owner",
      createdAt: "2026-11-01T00:00:00.000Z",
      expiresAt: "2026-12-01T00:00:00.000Z",
    };
    const db = openDb(":memory:");
    upsertResource(db, server());
    const fetchState = fakeFetch();
    let now = at("2026-11-18T10:00:00.000Z");
    const app = await buildApp({
      db,
      config: APP_CONFIG,
      now: () => now,
      getSession: () => session,
      alerts: { webhookUrl: WEBHOOK, publicUrl: PUBLIC_URL, fetch: fetchState.fn, mailer: null },
    });
    try {
      insertMeasurement(db, measurement("firstvds-main", now.toISOString(), 86));
      expect(
        (await app.inject({ headers: { origin: ORIGIN }, method: "PUT", url: "/api/settings", payload: { alerts: { disk: false } } }))
          .statusCode,
      ).toBe(200);
      expect(
        (await app.inject({ headers: { origin: ORIGIN }, method: "PUT", url: "/api/settings", payload: { alerts: { disk: true } } }))
          .statusCode,
      ).toBe(200);
      now = at("2026-11-18T10:01:00.000Z");
      await runAlertTick(db, now, runtimeWith(fetchState.fn));
      expect(fetchState.accepted).toHaveLength(0);

      insertMeasurement(db, measurement("firstvds-main", now.toISOString(), 70, "m2"));
      await runAlertTick(db, now, runtimeWith(fetchState.fn));
      expect(fetchState.accepted).toHaveLength(0);
      insertMeasurement(db, measurement("firstvds-main", now.toISOString(), 86, "m3"));
      await runAlertTick(db, now, runtimeWith(fetchState.fn));
      expect(fetchState.accepted).toHaveLength(1);
      expect(fetchState.accepted[0]!.text).toBe("Диск firstvds-main занят на 86 %");
    } finally {
      await app.close();
    }
  });

  it("пустая база, нет замеров и параллельные тики не ломаются и не двоят", async () => {
    const db = openDb(":memory:");
    const fetchState = fakeFetch();
    const runtime = runtimeWith(fetchState.fn);
    await expect(runAlertTick(db, at("2026-11-18T10:00:00.000Z"), runtime)).resolves.toMatchObject({
      conditions: 0,
      created: 0,
      sent: 0,
    });

    upsertResource(db, server());
    insertMeasurement(db, measurement("firstvds-main", "2026-11-18T09:50:00.000Z"));
    const moment = at("2026-11-18T10:00:00.000Z");
    await Promise.all([
      runAlertTick(db, moment, runtime),
      runAlertTick(db, moment, runtime),
      runAlertTick(db, moment, runtime),
    ]);
    expect(fetchState.accepted).toHaveLength(1);
    expect(listAlerts(db).filter((alert) => alert.status === "sent")).toHaveLength(1);
    db.close();
  });

  it("POST /api/alerts/test показывает, дошло ли проверочное сообщение, и не раскрывает адрес", async () => {
    const session: Session = {
      id: "s",
      sub: "owner",
      createdAt: "2026-11-01T00:00:00.000Z",
      expiresAt: "2026-12-01T00:00:00.000Z",
    };
    const okFetch = fakeFetch([204]);
    const appOk = await buildApp({
      db: openDb(":memory:"),
      config: APP_CONFIG,
      now: () => at("2026-11-18T10:00:00.000Z"),
      getSession: () => session,
      alerts: { webhookUrl: WEBHOOK, publicUrl: PUBLIC_URL, fetch: okFetch.fn, mailer: null },
    });
    try {
      const response = await appOk.inject({ headers: { origin: ORIGIN }, method: "POST", url: "/api/alerts/test" });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ delivered: true, ok: true });
      expect(okFetch.calls).toHaveLength(1);
      expect(okFetch.calls[0]!.payload).toMatchObject({
        title: "Проверка Пульта",
        level: "info",
        link: { url: PUBLIC_URL, label: "Открыть Пульт" },
      });
      expect(typeof okFetch.calls[0]!.payload.dedupKey).toBe("string");
      expect(typeof okFetch.calls[0]!.payload.text).toBe("string");
    } finally {
      await appOk.close();
    }

    const badFetch = fakeFetch([500]);
    const appBad = await buildApp({
      db: openDb(":memory:"),
      config: APP_CONFIG,
      now: () => at("2026-11-18T10:00:00.000Z"),
      getSession: () => session,
      alerts: { webhookUrl: WEBHOOK, publicUrl: PUBLIC_URL, fetch: badFetch.fn, mailer: null },
    });
    try {
      const response = await appBad.inject({ headers: { origin: ORIGIN }, method: "POST", url: "/api/alerts/test" });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({
        delivered: false,
        ok: false,
        error: "вебхук ответил 500",
      });
      expect(response.body).not.toContain(WEBHOOK);
    } finally {
      await appBad.close();
    }

    const noHook = await buildApp({
      db: openDb(":memory:"),
      config: APP_CONFIG,
      getSession: () => session,
      alerts: { webhookUrl: null, publicUrl: PUBLIC_URL, mailer: null },
    });
    try {
      const response = await noHook.inject({ headers: { origin: ORIGIN }, method: "POST", url: "/api/alerts/test" });
      expect(response.json()).toEqual({
        delivered: false,
        ok: false,
        error: "вебхук не настроен",
      });
    } finally {
      await noHook.close();
    }

    const configured = readAlertConfig(
      {
        PULT_WEBHOOK_URL: WEBHOOK,
        PULT_PUBLIC_URL: PUBLIC_URL,
        PULT_SMTP_HOST: "smtp.example",
        PULT_SMTP_PORT: "465",
        PULT_SMTP_SECURE: "true",
        PULT_MAIL_TO: "owner@example.com",
      },
      { host: "127.0.0.1", port: 3030 },
    );
    expect(configured.webhookUrl).toBe(WEBHOOK);
    expect(configured.smtp).toMatchObject({
      host: "smtp.example",
      port: 465,
      secure: true,
      to: "owner@example.com",
    });
    expect(typeof configured.smtp?.pass).toBe("string");
  });

  it("отправка проверочного сообщения напрямую возвращает delivered-результат", async () => {
    const fetchState = fakeFetch([204, 500]);
    const runtime = runtimeWith(fetchState.fn);
    await expect(sendTestAlert(runtime, at("2026-11-18T10:00:00.000Z"))).resolves.toEqual({
      ok: true,
    });
    await expect(sendTestAlert(runtime, at("2026-11-18T10:01:00.000Z"))).resolves.toEqual({
      ok: false,
      error: "вебхук ответил 500",
    });
  });

  it("настройки SMTP: пустой хост — письма нет; неверный порт не раскрывает значение", () => {
    const empty = readAlertConfig({}, { host: "0.0.0.0", port: 3030 });
    expect(empty.webhookUrl).toBeNull();
    expect(empty.smtp).toBeNull();
    expect(empty.publicUrl).toBe("http://127.0.0.1:3030");
    expect(() => readAlertConfig({ PULT_SMTP_HOST: "h", PULT_SMTP_PORT: "0" })).toThrow(
      /PULT_SMTP_PORT/,
    );
  });

  it("таймаут вебхука: жёлтая тревога повторяется и не шлёт письмо", async () => {
    const db = openDb(":memory:");
    upsertResource(db, server({ required: false }));
    insertMeasurement(db, measurement("firstvds-main", "2026-11-18T09:00:00.000Z"));
    const mails: AlertMail[] = [];
    const timeoutFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      return await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          const error = new Error("aborted");
          error.name = "AbortError";
          reject(error);
        });
      });
    }) as typeof fetch;
    const runtime = buildAlertRuntime(
      { webhookUrl: WEBHOOK, publicUrl: PUBLIC_URL, smtp: null, mailTo: "owner@example.com" },
      {
        fetch: timeoutFetch,
        mailer: async (mail) => {
          mails.push(mail);
        },
        webhookTimeoutMs: 5,
      },
    );
    const start = at("2026-11-18T09:05:00.000Z").getTime();
    for (let minute = 0; minute <= 6; minute += 1) {
      await runAlertTick(db, new Date(start + minute * 60_000), runtime);
    }
    const alert = listAlerts(db)[0]!;
    expect(alert.status).toBe("failed");
    expect(alert.level).toBe("warn");
    expect(alert.lastError).toBe("вебхук не ответил вовремя");
    expect(mails).toHaveLength(0);
    expect(getAlert(db, alert.eventKey)?.attempts).toBeGreaterThan(1);
    db.close();
  });

  it("удаление ресурса или проверки при активной тревоге снимает условие молча и не ломает тики", async () => {
    const session: Session = {
      id: "s",
      sub: "owner",
      createdAt: "2026-11-01T00:00:00.000Z",
      expiresAt: "2026-12-01T00:00:00.000Z",
    };
    const db = openDb(":memory:");
    upsertResource(db, server({ id: "a", name: "a" }));
    upsertResource(db, server({ id: "b", name: "b" }));
    insertMeasurement(db, measurement("a", "2026-11-18T09:00:00.000Z"));
    insertMeasurement(db, measurement("b", "2026-11-18T09:00:00.000Z"));
    const fetchState = fakeFetch();
    const runtime = runtimeWith(fetchState.fn);
    const t0 = at("2026-11-18T09:06:00.000Z");
    await runAlertTick(db, t0, runtime);
    expect(fetchState.accepted).toHaveLength(2);

    const app = await buildApp({
      db,
      config: APP_CONFIG,
      now: () => t0,
      getSession: () => session,
      alerts: { webhookUrl: WEBHOOK, publicUrl: PUBLIC_URL, fetch: fetchState.fn, mailer: null },
    });
    const response = await app.inject({ headers: { origin: ORIGIN }, method: "DELETE", url: "/api/resources/a" });
    expect(response.statusCode).toBe(204);

    await expect(
      runAlertTick(db, at("2026-11-18T09:07:00.000Z"), runtime),
    ).resolves.toMatchObject({ created: 0 });
    expect(fetchState.accepted).toHaveLength(2);
    expect(listActiveConditions(db).map((condition) => condition.conditionKey)).toEqual([
      "server:b",
    ]);

    const manualBackup: Check = {
      id: "backup-1",
      kind: "backup",
      target: "db",
      resourceId: null,
      lastSuccessAt: null,
      lastErrorAt: null,
      lastError: null,
      manual: true,
    };
    upsertCheck(db, manualBackup);
    await runAlertTick(db, at("2026-11-18T09:08:00.000Z"), runtime);
    expect(fetchState.accepted).toHaveLength(3);
    db.raw.prepare("DELETE FROM checks WHERE id = ?").run("backup-1");
    await expect(
      runAlertTick(db, at("2026-11-18T09:09:00.000Z"), runtime),
    ).resolves.toMatchObject({ created: 0 });
    expect(fetchState.accepted).toHaveLength(3);
    expect(listActiveConditions(db).map((condition) => condition.kind)).toEqual(["server"]);

    upsertResource(db, server({ id: "c", name: "c" }));
    insertMeasurement(db, measurement("c", "2026-11-18T09:05:00.000Z"));
    await runAlertTick(db, at("2026-11-18T09:11:00.000Z"), runtime);
    expect(fetchState.accepted).toHaveLength(4);
    expect(fetchState.accepted[3]!.text).toContain("c не отвечает 6 минут");
    await app.close();
  });

  it("закрытие происшествия site/backup присылает сообщение о восстановлении", async () => {
    const db = openDb(":memory:");
    const fetchState = fakeFetch();
    const runtime = runtimeWith(fetchState.fn);
    const backupIncident = {
      id: "inc-backup",
      kind: "backup" as const,
      title: "Копия не проходит",
      resourceId: null,
      startedAt: "2026-11-18T09:00:00.000Z",
      endedAt: null,
    };
    const siteIncident = {
      id: "inc-site",
      kind: "site" as const,
      title: "Сайт не отвечает",
      resourceId: null,
      startedAt: "2026-11-18T09:00:00.000Z",
      endedAt: null,
    };
    upsertIncident(db, backupIncident);
    upsertIncident(db, siteIncident);

    await runAlertTick(db, at("2026-11-18T09:05:00.000Z"), runtime);
    expect(fetchState.accepted.map((payload) => payload.title)).toEqual([
      "Копия не проходит",
      "Сайт не отвечает",
    ]);
    expect(
      listActiveConditions(db)
        .map((condition) => condition.conditionKey)
        .sort(),
    ).toEqual(["backup:incident:inc-backup", "site:incident:inc-site"]);

    upsertIncident(db, { ...backupIncident, endedAt: "2026-11-18T09:10:00.000Z" });
    upsertIncident(db, { ...siteIncident, endedAt: "2026-11-18T09:10:00.000Z" });
    await runAlertTick(db, at("2026-11-18T09:15:00.000Z"), runtime);
    expect(fetchState.accepted.map((payload) => payload.title)).toEqual([
      "Копия не проходит",
      "Сайт не отвечает",
      "Копия снова в порядке",
      "Сайт снова отвечает",
    ]);
    expect(listActiveConditions(db)).toHaveLength(0);
    db.close();
  });

  it("эскалация жёлтой ручной копии в красную создаёт новое сообщение и письмо", async () => {
    const db = openDb(":memory:");
    const manualBackup: Check = {
      id: "backup-1",
      kind: "backup",
      target: "db",
      resourceId: null,
      lastSuccessAt: null,
      lastErrorAt: null,
      lastError: null,
      manual: true,
    };
    upsertCheck(db, manualBackup);
    const fetchState = fakeFetch([500]);
    const mails: AlertMail[] = [];
    const runtime = runtimeWith(fetchState.fn, mails);

    await runAlertTick(db, at("2026-11-18T09:00:00.000Z"), runtime);
    expect(fetchState.calls).toHaveLength(1);
    expect(fetchState.calls[0]!.payload).toMatchObject({
      title: "Копии нет по расписанию",
      level: "warn",
    });

    upsertCheck(db, {
      ...manualBackup,
      lastErrorAt: "2026-11-18T09:01:00.000Z",
      lastError: "dump failed",
    });
    await runAlertTick(db, at("2026-11-18T09:01:00.000Z"), runtime);
    const redCalls = () =>
      fetchState.calls.filter(
        (call) => call.payload.title === "Копия не проходит" && call.payload.level === "error",
      );
    expect(redCalls()).toHaveLength(1);
    expect(redCalls()[0]!.payload.text).toContain("Копия не проходит");

    // Повторный тик в красном не плодит новое событие (только повтор доставки).
    await runAlertTick(db, at("2026-11-18T09:02:00.000Z"), runtime);
    expect(
      listAlerts(db).filter((alert) => alert.eventKey.startsWith("change:")),
    ).toHaveLength(1);

    // Красное событие не ушло за 5 минут — по нему уходит одно письмо.
    await runAlertTick(db, at("2026-11-18T09:06:00.000Z"), runtime);
    expect(mails).toHaveLength(1);
    expect(mails[0]!.subject).toBe("Пульт: Копия не проходит");
    db.close();
  });

  it("старые строки без payload и с битым payload закрываются, а не повторяются вечно", async () => {
    const db = openDb(":memory:");
    upsertResource(db, server());
    const insert = db.raw.prepare(
      `INSERT INTO sent_alerts
         (event_key, kind, resource_id, channel, status, created_at, attempts, level, payload)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    insert.run(
      "legacy:null",
      "server",
      "firstvds-main",
      "taskless",
      "pending",
      "2026-11-18T09:00:00.000Z",
      3,
      "error",
      null,
    );
    insert.run(
      "legacy:bad",
      "server",
      "firstvds-main",
      "taskless",
      "failed",
      "2026-11-18T09:00:00.000Z",
      2,
      "error",
      "{not json",
    );
    const fetchState = fakeFetch();
    const runtime = runtimeWith(fetchState.fn);
    await runAlertTick(db, at("2026-11-18T09:05:00.000Z"), runtime);
    expect(fetchState.calls).toHaveLength(0);
    expect(getAlert(db, "legacy:null")).toMatchObject({
      status: "skipped",
      nextAttemptAt: null,
      attempts: 3,
    });
    expect(getAlert(db, "legacy:bad")).toMatchObject({
      status: "skipped",
      nextAttemptAt: null,
      attempts: 2,
    });
    await runAlertTick(db, at("2026-11-18T09:06:00.000Z"), runtime);
    expect(fetchState.calls).toHaveLength(0);
    expect(getAlert(db, "legacy:null")?.attempts).toBe(3);
    db.close();
  });

  it("GET /api/alerts показывает провал вебхука и ошибку письма без адреса вебхука", async () => {
    const session: Session = {
      id: "s",
      sub: "owner",
      createdAt: "2026-11-01T00:00:00.000Z",
      expiresAt: "2026-12-01T00:00:00.000Z",
    };
    const db = openDb(":memory:");
    upsertResource(db, server());
    insertMeasurement(db, measurement("firstvds-main", "2026-11-18T09:00:00.000Z"));
    const fetchState = fakeFetch([500]);
    const runtime = runtimeWith(fetchState.fn, [], true);
    const start = at("2026-11-18T09:05:00.000Z").getTime();
    for (let minute = 0; minute <= 5; minute += 1) {
      await runAlertTick(db, new Date(start + minute * 60_000), runtime);
    }

    const app = await buildApp({
      db,
      config: APP_CONFIG,
      now: () => new Date(start + 5 * 60_000),
      getSession: () => session,
      alerts: { webhookUrl: WEBHOOK, publicUrl: PUBLIC_URL, fetch: fetchState.fn, mailer: null },
    });
    try {
      const response = await app.inject({ method: "GET", url: "/api/alerts" });
      expect(response.statusCode).toBe(200);
      const body = response.json() as { alerts: Array<Record<string, unknown>> };
      expect(body.alerts).toHaveLength(1);
      expect(body.alerts[0]).toMatchObject({
        status: "failed",
        lastError: "вебхук ответил 500",
      });
      expect(String(body.alerts[0]!.emailLastError)).toContain("smtp упал");
      expect(response.body).not.toContain(WEBHOOK);
    } finally {
      await app.close();
    }
    db.close();
  });

  it("планировщик сообщает о провалах доставки вебхука и письма через onError", async () => {
    const db = openDb(":memory:");
    upsertResource(db, server());
    insertMeasurement(db, measurement("firstvds-main", "2026-11-18T09:00:00.000Z"));
    const fetchState = fakeFetch([500]);
    const runtime = runtimeWith(fetchState.fn, [], true);
    await runAlertTick(db, at("2026-11-18T09:05:00.000Z"), runtime);

    const errors: string[] = [];
    const stop = startAlertScheduler({
      db,
      runtime,
      now: () => at("2026-11-18T09:10:00.000Z"),
      intervalMs: 5,
      onError: (message) => errors.push(message),
    });
    try {
      for (let i = 0; i < 100; i += 1) {
        if (errors.some((message) => message.includes("писем не отправлено"))) break;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    } finally {
      stop();
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const report = errors.find((message) => message.includes("писем не отправлено"));
    expect(report).toContain("вебхуком не доставлено: 1");
    expect(report).toContain("писем не отправлено: 1");
    expect(errors.join("\n")).not.toContain(WEBHOOK);
    db.close();
  });

  it("выключение вида во время ожидания вебхука не досылает второй алерт и не затирает skipped", async () => {
    const session: Session = {
      id: "s",
      sub: "owner",
      createdAt: "2026-11-01T00:00:00.000Z",
      expiresAt: "2026-12-01T00:00:00.000Z",
    };
    const db = openDb(":memory:");
    upsertResource(db, server({ id: "a", name: "a" }));
    upsertResource(db, server({ id: "b", name: "b" }));
    insertMeasurement(db, measurement("a", "2026-11-18T09:00:00.000Z"));
    insertMeasurement(db, measurement("b", "2026-11-18T09:00:00.000Z"));
    const payloads: AlertPayload[] = [];
    let releaseFirst!: (response: Response) => void;
    let markStarted!: () => void;
    const firstStarted = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const fetchFn = (async (_input: string | URL | Request, init?: RequestInit) => {
      payloads.push(JSON.parse(String(init?.body)) as AlertPayload);
      if (payloads.length === 1) {
        markStarted();
        return await new Promise<Response>((resolve) => {
          releaseFirst = resolve;
        });
      }
      return { status: 204 } as Response;
    }) as typeof fetch;
    const runtime = buildAlertRuntime(
      { webhookUrl: WEBHOOK, publicUrl: PUBLIC_URL, smtp: null, mailTo: null },
      { fetch: fetchFn, mailer: null },
    );
    const now = at("2026-11-18T09:06:00.000Z");
    const app = await buildApp({
      db,
      config: APP_CONFIG,
      now: () => now,
      getSession: () => session,
      alerts: { webhookUrl: WEBHOOK, publicUrl: PUBLIC_URL, fetch: fetchFn, mailer: null },
    });
    try {
      const tick = runAlertTick(db, now, runtime);
      await firstStarted;
      expect(payloads).toHaveLength(1);
      const response = await app.inject({
        headers: { origin: ORIGIN },
        method: "PUT",
        url: "/api/settings",
        payload: { alerts: { server: false } },
      });
      expect(response.statusCode).toBe(200);
      releaseFirst({ status: 204 } as Response);
      await tick;
      expect(payloads).toHaveLength(1);
      expect(listAlerts(db).map((alert) => alert.status)).toEqual(["skipped", "skipped"]);
    } finally {
      await app.close();
    }
    db.close();
  });

  it("невалидный запасной PULT_ALERT_WEBHOOK_URL называет свою переменную", () => {
    expect(() => readAlertConfig({ PULT_ALERT_WEBHOOK_URL: "not-a-url" })).toThrow(
      /PULT_ALERT_WEBHOOK_URL/,
    );
    let message = "";
    try {
      readAlertConfig({ PULT_ALERT_WEBHOOK_URL: "not-a-url" });
    } catch (error) {
      message = String(error);
    }
    expect(message).not.toMatch(/PULT_WEBHOOK_URL/);
    expect(() =>
      readAlertConfig({ PULT_WEBHOOK_URL: "not-a-url", PULT_ALERT_WEBHOOK_URL: WEBHOOK }),
    ).toThrow(/PULT_WEBHOOK_URL/);
  });

  it("выключение показа чужих ресурсов не шлёт ложное восстановление по активным тревогам", async () => {
    const db = openDb(":memory:");
    upsertResource(db, server({ id: "foreign", name: "foreign", ownership: "other" }));
    const failedAt = "2026-11-18T09:00:00.000Z";
    upsertCheck(db, {
      id: "site-chk",
      kind: "site",
      target: "https://foreign.example",
      resourceId: "foreign",
      lastSuccessAt: null,
      lastErrorAt: failedAt,
      lastError: "timeout",
      manual: false,
    });
    const outage = {
      id: "site-outage",
      kind: "site" as const,
      title: "Сайт не отвечает",
      resourceId: "foreign",
      startedAt: failedAt,
      endedAt: null,
    };
    upsertIncident(db, outage);
    upsertCheck(db, {
      id: "backup-chk",
      kind: "backup",
      target: "db",
      resourceId: "foreign",
      lastSuccessAt: null,
      lastErrorAt: failedAt,
      lastError: "dump failed",
      manual: false,
    });
    upsertModelLimit(db, {
      resourceId: "foreign",
      window: "5h",
      fraction: 0.95,
      resetsAt: null,
      measuredAt: failedAt,
    });
    const fetchState = fakeFetch();
    const runtime = runtimeWith(fetchState.fn);
    await runAlertTick(db, at("2026-11-18T09:05:00.000Z"), runtime);
    expect(fetchState.accepted).toHaveLength(3);
    expect(listActiveConditions(db)).toHaveLength(3);

    putSettings(db, { ...getSettings(db), showForeign: false });
    await runAlertTick(db, at("2026-11-18T09:06:00.000Z"), runtime);
    expect(fetchState.accepted).toHaveLength(3);
    expect(listActiveConditions(db)).toHaveLength(3);

    putSettings(db, { ...getSettings(db), showForeign: true });
    await runAlertTick(db, at("2026-11-18T09:07:00.000Z"), runtime);
    expect(fetchState.accepted).toHaveLength(3);

    upsertCheck(db, {
      id: "site-chk",
      kind: "site",
      target: "https://foreign.example",
      resourceId: "foreign",
      lastSuccessAt: "2026-11-18T09:10:00.000Z",
      lastErrorAt: failedAt,
      lastError: "timeout",
      manual: false,
    });
    upsertIncident(db, { ...outage, endedAt: "2026-11-18T09:10:00.000Z" });
    upsertCheck(db, {
      id: "backup-chk",
      kind: "backup",
      target: "db",
      resourceId: "foreign",
      lastSuccessAt: "2026-11-18T09:10:00.000Z",
      lastErrorAt: failedAt,
      lastError: "dump failed",
      manual: false,
    });
    upsertModelLimit(db, {
      resourceId: "foreign",
      window: "5h",
      fraction: 0.1,
      resetsAt: null,
      measuredAt: "2026-11-18T09:10:00.000Z",
    });
    await runAlertTick(db, at("2026-11-18T09:15:00.000Z"), runtime);
    expect(fetchState.accepted.map((payload) => payload.title).slice(3).sort()).toEqual([
      "Копия снова в порядке",
      "Лимит модели в норме",
      "Сайт снова отвечает",
    ]);
    expect(listActiveConditions(db)).toHaveLength(0);
    db.close();
  });

  it("эскалация после включения вида шлёт красную тревогу и письмо", async () => {
    const db = openDb(":memory:");
    const initial = settingsSchema.parse({});
    putSettings(db, { ...initial, alerts: { ...initial.alerts, backup: false } });
    const manualBackup: Check = {
      id: "backup-1",
      kind: "backup",
      target: "db",
      resourceId: null,
      lastSuccessAt: null,
      lastErrorAt: null,
      lastError: null,
      manual: true,
    };
    upsertCheck(db, manualBackup);
    const fetchState = fakeFetch([500]);
    const mails: AlertMail[] = [];
    const runtime = runtimeWith(fetchState.fn, mails);

    await runAlertTick(db, at("2026-11-18T09:00:00.000Z"), runtime);
    expect(fetchState.calls).toHaveLength(0);
    expect(listActiveConditions(db)[0]).toMatchObject({ announced: false, level: "warn" });

    putSettings(db, initial);
    applyAlertSettingsChange(db, at("2026-11-18T09:00:00.000Z"), ["backup"]);

    upsertCheck(db, {
      ...manualBackup,
      lastErrorAt: "2026-11-18T09:01:00.000Z",
      lastError: "dump failed",
    });
    await runAlertTick(db, at("2026-11-18T09:02:00.000Z"), runtime);
    expect(fetchState.calls).toHaveLength(1);
    expect(fetchState.calls[0]!.payload).toMatchObject({
      title: "Копия не проходит",
      level: "error",
    });

    expect(listActiveConditions(db)[0]).toMatchObject({ announced: true, level: "error" });

    await runAlertTick(db, at("2026-11-18T09:08:00.000Z"), runtime);
    expect(mails).toHaveLength(1);
    expect(mails[0]!.subject).toBe("Пульт: Копия не проходит");

    // Ручная копия после успеха снова жёлтая: это уже объявленный эпизод,
    // поэтому переход красный → жёлтый тоже приходит сообщением.
    upsertCheck(db, {
      ...manualBackup,
      lastSuccessAt: "2026-11-18T09:09:00.000Z",
    });
    await runAlertTick(db, at("2026-11-18T09:10:00.000Z"), runtime);
    expect(
      fetchState.calls.some((call) => call.payload.title === "Копии нет по расписанию"),
    ).toBe(true);
    db.close();
  });

  it("оплаченная просрочка не доставляется после восстановления вебхука", async () => {
    const db = openDb(":memory:");
    upsertResource(db, server({ paidUntil: "2026-11-25" }));
    const failing = fakeFetch([500]);
    const failingRuntime = runtimeWith(failing.fn);
    const overdueAt = at("2026-11-26T09:00:00.000Z");
    await runAlertTick(db, overdueAt, failingRuntime);
    expect(failing.calls).toHaveLength(1);
    expect(failing.calls[0]!.payload.title).toBe("Оплата просрочена");
    const overdueKey = "payment:firstvds-main:2026-11-25:overdue";
    expect(getAlert(db, overdueKey)?.status).toBe("failed");

    const paid = markResourcePaid(db, "firstvds-main", "2026-11-25", overdueAt);
    expect(paid.ok).toBe(true);

    const okFetch = fakeFetch([204]);
    const okRuntime = runtimeWith(okFetch.fn);
    await runAlertTick(db, at("2026-11-26T09:01:00.000Z"), okRuntime);
    expect(okFetch.calls).toHaveLength(0);
    expect(getAlert(db, overdueKey)).toMatchObject({ status: "skipped", nextAttemptAt: null });
    db.close();
  });

  it("сайт с id проверки вида site:<ресурс>: о восстановлении приходит сообщение", async () => {
    const db = openDb(":memory:");
    upsertResource(db, server({ id: "shop", name: "shop" }));
    upsertCheck(db, {
      id: "site:shop",
      kind: "site",
      target: "https://shop.example",
      resourceId: "shop",
      lastSuccessAt: "2026-11-18T08:59:00.000Z",
      lastErrorAt: "2026-11-18T09:03:00.000Z",
      lastError: "timeout",
      manual: false,
    });
    const outage = {
      id: "outage",
      kind: "site" as const,
      title: "Сайт не отвечает",
      resourceId: "shop",
      startedAt: "2026-11-18T09:01:00.000Z",
      endedAt: null,
    };
    upsertIncident(db, outage);
    const fetchState = fakeFetch();
    const runtime = runtimeWith(fetchState.fn);
    await runAlertTick(db, at("2026-11-18T09:04:00.000Z"), runtime);
    upsertIncident(db, { ...outage, endedAt: "2026-11-18T09:10:00.000Z" });
    await runAlertTick(db, at("2026-11-18T09:11:00.000Z"), runtime);
    expect(fetchState.accepted.map((payload) => payload.title)).toEqual([
      "Сайт не отвечает",
      "Сайт снова отвечает",
    ]);
    db.close();
  });

  it("сертификат: истекает — жёлтая, истёк — красная, продлён — конец", async () => {
    const db = openDb(":memory:");
    upsertResource(db, server({ id: "shop", name: "shop" }));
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
    const fetchState = fakeFetch();
    const runtime = runtimeWith(fetchState.fn);
    await runAlertTick(db, at("2026-11-18T09:00:00.000Z"), runtime);
    await runAlertTick(db, at("2026-11-20T09:01:00.000Z"), runtime);
    upsertCheck(db, { ...check, certificateExpiresAt: "2027-02-18T09:00:00.000Z" });
    await runAlertTick(db, at("2026-11-20T09:05:00.000Z"), runtime);
    expect(fetchState.accepted.map((payload) => [payload.title, payload.level])).toEqual([
      ["Сертификат истекает", "warn"],
      ["Сертификат истёк", "error"],
      ["Сертификат в порядке", "success"],
    ]);
    db.close();
  });

  it("беда кончилась, пока вебхук лежал, а начало не дошло: устаревшее «не отвечает» и «снова отвечает» не приходят", async () => {
    const db = openDb(":memory:");
    upsertResource(db, server());
    insertMeasurement(db, measurement("firstvds-main", "2026-11-18T09:00:00.000Z"));
    const failing = fakeFetch([500]);
    const start = at("2026-11-18T09:05:00.000Z").getTime();
    for (let minute = 0; minute <= 3; minute += 1) {
      await runAlertTick(db, new Date(start + minute * 60_000), runtimeWith(failing.fn));
    }
    insertMeasurement(db, measurement("firstvds-main", "2026-11-18T09:09:00.000Z"));
    const ok = fakeFetch();
    await runAlertTick(db, at("2026-11-18T09:09:00.000Z"), runtimeWith(ok.fn));
    // Начало не дошло ни в канал, ни письмом — конец не шлём; старая тревога не догоняет.
    insertMeasurement(db, measurement("firstvds-main", "2026-11-18T09:25:00.000Z"));
    await runAlertTick(db, at("2026-11-18T09:26:00.000Z"), runtimeWith(ok.fn));
    expect(ok.accepted).toEqual([]);
    db.close();
  });

  it("Пульт сам лежал: после старта ждёт пять минут, а начатую тревогу не обрывает", async () => {
    const db = openDb(":memory:");
    upsertResource(db, server({ id: "a", name: "a" }));
    upsertResource(db, server({ id: "b", name: "b" }));
    insertMeasurement(db, measurement("a", "2026-11-18T09:00:00.000Z"));
    insertMeasurement(db, measurement("b", "2026-11-18T09:04:00.000Z"));
    const fetchState = fakeFetch();
    const runtime = runtimeWith(fetchState.fn);
    await runAlertTick(db, at("2026-11-18T09:05:00.000Z"), runtime);
    expect(fetchState.accepted).toHaveLength(1);

    const restarted = at("2026-11-18T10:00:00.000Z");
    const afterRestart = {
      ...runtime,
      outages: [{ from: at("2026-11-18T09:04:00.000Z").getTime(), to: restarted.getTime() }],
    };
    await runAlertTick(db, restarted, afterRestart);
    await runAlertTick(db, at("2026-11-18T10:04:00.000Z"), afterRestart);
    expect(fetchState.accepted).toHaveLength(1);
    expect(listActiveConditions(db).map((condition) => condition.conditionKey)).toEqual(["server:a"]);

    await runAlertTick(db, at("2026-11-18T10:05:00.000Z"), afterRestart);
    expect(fetchState.accepted).toHaveLength(2);
    expect(fetchState.accepted[1]!.text).toContain("b не отвечает");
    db.close();
  });

  it("сервер снова замолчал: недоставленное «снова на связи» не приходит последним", async () => {
    const db = openDb(":memory:");
    upsertResource(db, server());
    insertMeasurement(db, measurement("firstvds-main", "2026-11-18T09:00:00.000Z"));
    const ok = fakeFetch();
    const failing = fakeFetch([500]);
    await runAlertTick(db, at("2026-11-18T09:05:00.000Z"), runtimeWith(ok.fn));
    insertMeasurement(db, measurement("firstvds-main", "2026-11-18T09:10:00.000Z"));
    for (let minute = 10; minute <= 14; minute += 1) {
      await runAlertTick(db, at(`2026-11-18T09:${minute}:00.000Z`), runtimeWith(failing.fn));
    }
    expect(failing.calls.length).toBeGreaterThan(0);
    await runAlertTick(db, at("2026-11-18T09:15:00.000Z"), runtimeWith(ok.fn));
    await runAlertTick(db, at("2026-11-18T09:40:00.000Z"), runtimeWith(ok.fn));
    expect(ok.accepted.map((payload) => payload.title)).toEqual([
      "Сервер не отвечает",
      "Сервер не отвечает",
    ]);
    db.close();
  });

  it("удалили ресурс с лежащим сайтом: ни ложных сообщений, ни вечной красной строки", async () => {
    const db = openDb(":memory:");
    upsertResource(db, server({ id: "shop", name: "shop" }));
    upsertCheck(db, {
      id: "site:shop",
      kind: "site",
      target: "https://shop.example",
      resourceId: "shop",
      lastSuccessAt: null,
      lastErrorAt: "2026-11-18T09:03:00.000Z",
      lastError: "timeout",
      manual: false,
    });
    upsertIncident(db, {
      id: "outage",
      kind: "site",
      title: "Сайт не отвечает",
      resourceId: "shop",
      startedAt: "2026-11-18T09:01:00.000Z",
      endedAt: null,
    });
    const fetchState = fakeFetch();
    const runtime = runtimeWith(fetchState.fn);
    await runAlertTick(db, at("2026-11-18T09:04:00.000Z"), runtime);
    expect(fetchState.accepted).toHaveLength(1);

    const app = await buildApp({
      db,
      config: APP_CONFIG,
      now: () => at("2026-11-18T09:05:00.000Z"),
      getSession: () => ({
        id: "s",
        sub: "owner",
        createdAt: "2026-11-01T00:00:00.000Z",
        expiresAt: "2026-12-01T00:00:00.000Z",
      }),
      alerts: { webhookUrl: WEBHOOK, publicUrl: PUBLIC_URL, fetch: fetchState.fn, mailer: null },
    });
    const response = await app.inject({
      headers: { origin: ORIGIN },
      method: "DELETE",
      url: "/api/resources/shop",
    });
    expect(response.statusCode).toBe(204);
    await runAlertTick(db, at("2026-11-18T09:06:00.000Z"), runtime);
    expect(fetchState.accepted).toHaveLength(1);
    expect(listActiveConditions(db)).toHaveLength(0);
    expect(listChecks(db)).toHaveLength(0);
    expect(listIncidents(db).map((incident) => incident.endedAt)).toEqual([
      "2026-11-18T09:05:00.000Z",
    ]);
    await app.close();
  });

  it("проверку сняли, пока вебхук лежал: её тревога уже не доставляется", async () => {
    const db = openDb(":memory:");
    upsertCheck(db, {
      id: "backup-1",
      kind: "backup",
      target: "db",
      resourceId: null,
      lastSuccessAt: null,
      lastErrorAt: "2026-11-18T09:00:00.000Z",
      lastError: "dump failed",
      manual: false,
    });
    const failing = fakeFetch([500]);
    await runAlertTick(db, at("2026-11-18T09:01:00.000Z"), runtimeWith(failing.fn));
    expect(failing.calls).toHaveLength(1);
    deleteCheck(db, "backup-1");
    const ok = fakeFetch();
    const mails: AlertMail[] = [];
    await runAlertTick(db, at("2026-11-18T09:10:00.000Z"), runtimeWith(ok.fn, mails));
    expect(ok.calls).toHaveLength(0);
    expect(mails).toHaveLength(0);
    db.close();
  });

  it("баланс: одна тревога на весь спад, пока срок плавает; молчание источника — не «пополнен»", async () => {
    const db = openDb(":memory:");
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
    const fetchState = fakeFetch();
    const runtime = runtimeWith(fetchState.fn);
    const titles = () => fetchState.accepted.map((payload) => payload.title);

    put(1000, "2026-11-18T09:00:00.000Z");
    await runAlertTick(db, at("2026-11-18T09:00:00.000Z"), runtime);
    expect(titles()).toEqual([]);
    put(300, "2026-11-18T10:00:00.000Z");
    await runAlertTick(db, at("2026-11-18T10:00:00.000Z"), runtime);
    put(250, "2026-11-18T11:00:00.000Z");
    await runAlertTick(db, at("2026-11-18T11:00:00.000Z"), runtime);
    put(450, "2026-11-18T12:00:00.000Z");
    await runAlertTick(db, at("2026-11-18T12:00:00.000Z"), runtime);
    expect(titles()).toEqual(["Пора пополнить баланс"]);

    // Источник молчит двое суток: остаток неизвестен, сообщений нет.
    await runAlertTick(db, at("2026-11-20T12:00:00.000Z"), runtime);
    expect(titles()).toHaveLength(1);

    put(0, "2026-11-20T13:00:00.000Z");
    await runAlertTick(db, at("2026-11-20T13:00:00.000Z"), runtime);
    put(5000, "2026-11-20T14:00:00.000Z");
    await runAlertTick(db, at("2026-11-20T14:00:00.000Z"), runtime);
    expect(titles()).toEqual(["Пора пополнить баланс", "Баланс на исходе", "Баланс пополнен"]);
    db.close();
  });

  it("баланс: переход на гигабайты не шлёт ложное «Баланс пополнен»", async () => {
    const db = openDb(":memory:");
    const put = (
      amount: number,
      recordedAt: string,
      balanceExtra: Record<string, unknown> = {},
    ) =>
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
          balance: {
            amount,
            dailySpend: 100,
            recordedAt,
            source: "timeweb",
            ...balanceExtra,
          },
        }),
      );
    const fetchState = fakeFetch();
    const runtime = runtimeWith(fetchState.fn);
    const titles = () => fetchState.accepted.map((payload) => payload.title);

    put(1000, "2026-11-18T09:00:00.000Z");
    await runAlertTick(db, at("2026-11-18T09:00:00.000Z"), runtime);
    put(300, "2026-11-18T10:00:00.000Z");
    await runAlertTick(db, at("2026-11-18T10:00:00.000Z"), runtime);
    expect(titles()).toEqual(["Пора пополнить баланс"]);

    put(12, "2026-11-18T11:00:00.000Z", {
      dailySpend: null,
      source: "dataimpulse",
      unit: "GB",
    });
    const tick = await runAlertTick(db, at("2026-11-18T11:00:00.000Z"), runtime);
    expect(titles()).toEqual(["Пора пополнить баланс"]);
    expect(tick.created).toBe(0);
    db.close();
  });

  it("источник лимитов молчит больше суток: ложного «в норме» нет", async () => {
    const db = openDb(":memory:");
    upsertResource(db, server({ id: "claude", name: "claude" }));
    const limit = (fraction: number, measuredAt: string) =>
      upsertModelLimit(db, {
        resourceId: "claude",
        window: "7d",
        fraction,
        resetsAt: "2026-11-25T09:00:00.000Z",
        measuredAt,
      });
    const fetchState = fakeFetch();
    const runtime = runtimeWith(fetchState.fn);
    limit(0.95, "2026-11-18T09:00:00.000Z");
    await runAlertTick(db, at("2026-11-18T09:01:00.000Z"), runtime);
    await runAlertTick(db, at("2026-11-20T09:00:00.000Z"), runtime);
    expect(fetchState.accepted.map((payload) => payload.title)).toEqual(["Лимит модели"]);
    limit(0.1, "2026-11-20T10:00:00.000Z");
    await runAlertTick(db, at("2026-11-20T10:01:00.000Z"), runtime);
    expect(fetchState.accepted.map((payload) => payload.title)).toEqual([
      "Лимит модели",
      "Лимит модели в норме",
    ]);
    db.close();
  });
});

describe("server/alerts: память, процессор и прогноз места", () => {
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

  it("память: 95 % 14 минут → тревоги нет; 15 минут → одна тревога; 84 % → одно восстановление", async () => {
    const db = openDb(":memory:");
    upsertResource(db, server());
    const fetchState = fakeFetch();
    const runtime = runtimeWith(fetchState.fn);
    const t0 = at("2026-11-18T10:00:00.000Z").getTime();

    for (let minute = 0; minute <= 14; minute += 1) {
      insertMeasurement(
        db,
        memMeasurement(
          "firstvds-main",
          new Date(t0 + minute * 60_000).toISOString(),
          95,
        ),
      );
    }
    await runAlertTick(db, new Date(t0 + 14 * 60_000), runtime);
    expect(fetchState.accepted).toHaveLength(0);

    insertMeasurement(db, memMeasurement("firstvds-main", new Date(t0 + 15 * 60_000).toISOString(), 95));
    await runAlertTick(db, new Date(t0 + 15 * 60_000), runtime);
    expect(fetchState.accepted).toHaveLength(1);
    expect(fetchState.accepted[0]).toMatchObject({
      title: "Память на исходе",
      level: "warn",
    });
    expect(fetchState.accepted[0]!.dedupKey).toContain("start:memory:firstvds-main:");

    insertMeasurement(db, memMeasurement("firstvds-main", new Date(t0 + 16 * 60_000).toISOString(), 84));
    await runAlertTick(db, new Date(t0 + 16 * 60_000), runtime);
    expect(fetchState.accepted).toHaveLength(2);
    expect(fetchState.accepted[1]).toMatchObject({
      title: "Память в норме",
      level: "success",
    });
    expect(fetchState.accepted[1]!.dedupKey).toContain("end:memory:firstvds-main:");
    expect(listActiveConditions(db).some((item) => item.kind === "memory")).toBe(false);
    db.close();
  });

  it("память: пробел в замерах не включает и не снимает тревогу", async () => {
    const db = openDb(":memory:");
    upsertResource(db, server());
    const fetchState = fakeFetch();
    const runtime = runtimeWith(fetchState.fn);
    const t0 = at("2026-11-18T10:00:00.000Z").getTime();

    for (let minute = 0; minute <= 15; minute += 1) {
      insertMeasurement(
        db,
        memMeasurement("firstvds-main", new Date(t0 + minute * 60_000).toISOString(), 95),
      );
    }
    await runAlertTick(db, new Date(t0 + 15 * 60_000), runtime);
    expect(fetchState.accepted).toHaveLength(1);

    // Пульт/сервер замолчали на 20 минут: нет свежих замеров — тревога держится
    // (при этом появляется отдельная тревога молчания сервера, её не считаем).
    await runAlertTick(db, new Date(t0 + 35 * 60_000), runtime);
    expect(
      fetchState.accepted.filter((payload) => payload.dedupKey.includes("memory:firstvds-main")),
    ).toHaveLength(1);
    expect(listActiveConditions(db).some((item) => item.conditionKey === "memory:firstvds-main")).toBe(
      true,
    );

    // Свежий низкий замер после пробела не снимает тревогу: окно ещё не покрыто.
    insertMeasurement(
      db,
      memMeasurement("firstvds-main", new Date(t0 + 35 * 60_000).toISOString(), 84),
    );
    await runAlertTick(db, new Date(t0 + 35 * 60_000), runtime);
    expect(
      fetchState.accepted.filter((payload) => payload.dedupKey.includes("memory:firstvds-main")),
    ).toHaveLength(1);
    expect(listActiveConditions(db).some((item) => item.conditionKey === "memory:firstvds-main")).toBe(
      true,
    );

    // Одиночный свежий замер 95 % после долгого пробела не запускает новую
    // тревогу, пока окно 15 минут снова не покрыто.
    const db2 = openDb(":memory:");
    upsertResource(db2, server());
    insertMeasurement(db2, memMeasurement("firstvds-main", new Date(t0).toISOString(), 95));
    insertMeasurement(
      db2,
      memMeasurement("firstvds-main", new Date(t0 + 60 * 60_000).toISOString(), 95),
    );
    const fresh = fakeFetch();
    await runAlertTick(db2, new Date(t0 + 60 * 60_000), runtimeWith(fresh.fn));
    expect(fresh.accepted).toHaveLength(0);
    db2.close();
    db.close();
  });

  it("память и процессор: тик смещён на +30 с от меток замеров — старт и снятие работают", async () => {
    const t0 = at("2026-11-18T10:00:00.000Z").getTime();
    const tick = (minutes: number) => new Date(t0 + minutes * 60_000 + 30_000);

    const memDb = openDb(":memory:");
    upsertResource(memDb, server());
    const memFetch = fakeFetch();
    const memRuntime = runtimeWith(memFetch.fn);
    for (let minute = 0; minute <= 15; minute += 1) {
      insertMeasurement(
        memDb,
        memMeasurement(
          "firstvds-main",
          new Date(t0 + minute * 60_000).toISOString(),
          95,
          4,
          `m-mem-${minute}`,
        ),
      );
    }
    await runAlertTick(memDb, tick(15), memRuntime);
    expect(memFetch.accepted).toHaveLength(1);
    expect(memFetch.accepted[0]!.dedupKey).toContain("start:memory:firstvds-main:");
    memDb.close();

    const cpuDb = openDb(":memory:");
    upsertResource(cpuDb, server());
    putSettings(cpuDb, settingsSchema.parse({ alerts: { cpu: true } }));
    const cpuFetch = fakeFetch();
    const cpuRuntime = runtimeWith(cpuFetch.fn);
    for (let minute = 0; minute <= 60; minute += 1) {
      insertMeasurement(
        cpuDb,
        memMeasurement(
          "firstvds-main",
          new Date(t0 + minute * 60_000).toISOString(),
          40,
          100,
          `m-cpu-${minute}`,
        ),
      );
    }
    await runAlertTick(cpuDb, tick(60), cpuRuntime);
    expect(cpuFetch.accepted).toHaveLength(1);
    expect(cpuFetch.accepted[0]!.dedupKey).toContain("start:cpu:firstvds-main:");

    for (let minute = 61; minute <= 93; minute += 1) {
      insertMeasurement(
        cpuDb,
        memMeasurement(
          "firstvds-main",
          new Date(t0 + minute * 60_000).toISOString(),
          40,
          0,
          `m-cpu-${minute}`,
        ),
      );
    }
    await runAlertTick(cpuDb, tick(93), cpuRuntime);
    expect(cpuFetch.accepted).toHaveLength(2);
    expect(cpuFetch.accepted[1]!.dedupKey).toContain("end:cpu:firstvds-main:");
    cpuDb.close();
  });

  it("память и процессор: дыра внутри окна (редкие замеры на краях) не включает тревогу", async () => {
    const db = openDb(":memory:");
    upsertResource(db, server());
    putSettings(db, settingsSchema.parse({ alerts: { cpu: true } }));
    const fetchState = fakeFetch();
    const runtime = runtimeWith(fetchState.fn);
    const t0 = at("2026-11-18T09:30:00.000Z").getTime();
    // Память: окно 15 минут, два замера 95 % на его концах (дыра 15 минут).
    // Процессор: окно 30 минут, три замера 100 % с шагом 15 минут.
    for (const minute of [0, 15, 30]) {
      insertMeasurement(
        db,
        memMeasurement(
          "firstvds-main",
          new Date(t0 + minute * 60_000).toISOString(),
          95,
          100,
          `m-gap-${minute}`,
        ),
      );
    }
    await runAlertTick(db, new Date(t0 + 30 * 60_000), runtime);
    expect(
      fetchState.accepted.filter((payload) =>
        /(memory|cpu):firstvds-main/.test(payload.dedupKey),
      ),
    ).toHaveLength(0);
    db.close();
  });

  it("процессор: по умолчанию выключен — 100 % час молчит; включили вид cpu — приходит одна тревога", async () => {
    const session: Session = {
      id: "s",
      sub: "owner",
      createdAt: "2026-11-01T00:00:00.000Z",
      expiresAt: "2026-12-01T00:00:00.000Z",
    };
    const db = openDb(":memory:");
    upsertResource(db, server());
    const fetchState = fakeFetch();
    const runtime = runtimeWith(fetchState.fn);
    const t0 = at("2026-11-18T10:00:00.000Z").getTime();
    for (let minute = 0; minute <= 60; minute += 1) {
      insertMeasurement(
        db,
        memMeasurement(
          "firstvds-main",
          new Date(t0 + minute * 60_000).toISOString(),
          40,
          100,
        ),
      );
    }
    await runAlertTick(db, new Date(t0 + 60 * 60_000), runtime);
    expect(fetchState.accepted).toHaveLength(0);
    expect(getSettings(db).alerts.cpu).toBe(false);

    let now = new Date(t0 + 61 * 60_000);
    const app = await buildApp({
      db,
      config: APP_CONFIG,
      now: () => now,
      getSession: () => session,
      alerts: { webhookUrl: WEBHOOK, publicUrl: PUBLIC_URL, fetch: fetchState.fn, mailer: null },
    });
    try {
      const response = await app.inject({
        headers: { origin: ORIGIN },
        method: "PUT",
        url: "/api/settings",
        payload: { alerts: { cpu: true } },
      });
      expect(response.statusCode).toBe(200);
      expect((response.json() as { alerts: { cpu: boolean } }).alerts.cpu).toBe(true);

      await runAlertTick(db, now, runtime);
      expect(fetchState.accepted).toHaveLength(1);
      expect(fetchState.accepted[0]).toMatchObject({
        title: "Процессор загружен",
        level: "warn",
      });
      expect(fetchState.accepted[0]!.dedupKey).toContain("start:cpu:firstvds-main:");

      // Повторный тик не двоит начальное сообщение.
      now = new Date(t0 + 62 * 60_000);
      await runAlertTick(db, now, runtime);
      expect(fetchState.accepted).toHaveLength(1);

      // Среднее за 30 минут упало ниже 80 % — одно восстановление.
      for (let minute = 61; minute <= 92; minute += 1) {
        insertMeasurement(
          db,
          memMeasurement(
            "firstvds-main",
            new Date(t0 + minute * 60_000).toISOString(),
            40,
            0,
          ),
        );
      }
      now = new Date(t0 + 92 * 60_000);
      await runAlertTick(db, now, runtime);
      expect(fetchState.accepted).toHaveLength(2);
      expect(fetchState.accepted[1]).toMatchObject({
        title: "Процессор в норме",
        level: "success",
      });
      expect(fetchState.accepted[1]!.dedupKey).toContain("end:cpu:firstvds-main:");
    } finally {
      await app.close();
    }
  });

  it("прогноз диска: ≤7 дней запускает тревогу «меньше недели»; при активной тревоге 85 % вторую не шлёт", async () => {
    const db = openDb(":memory:");
    upsertResource(db, server());
    const fetchState = fakeFetch();
    const runtime = runtimeWith(fetchState.fn);
    const now = at("2026-11-18T10:00:00.000Z");

    // total 100, used 59 → 80 за 7 дней (3 ГБ/день), свободно 20 → 6 полных дней.
    // Замеры раз в сутки на всём окне: сплошной поток, без пробела в 7 дней.
    const putDaily = (
      dbToFill: ReturnType<typeof openDb>,
      atTime: Date,
      firstUsed: number,
      lastUsed: number,
      prefix: string,
    ) => {
      for (let day = 7; day >= 0; day -= 1) {
        const used = firstUsed + ((lastUsed - firstUsed) * (7 - day)) / 7;
        insertMeasurement(dbToFill, {
          ...measurement(
            "firstvds-main",
            new Date(atTime.getTime() - day * 86_400_000).toISOString(),
            used,
            `${prefix}-${day}`,
          ),
          diskPercent: used,
          disks: [{ mount: "/", totalGb: 100, freeGb: 100 - used, percent: used }],
        });
      }
    };
    putDaily(db, now, 59, 80, "m-ok");
    await runAlertTick(db, now, runtime);
    expect(fetchState.accepted).toHaveLength(1);
    expect(fetchState.accepted[0]).toMatchObject({
      title: "Места хватит меньше чем на неделю",
      level: "warn",
    });
    expect(fetchState.accepted[0]!.dedupKey).toContain("start:disk-forecast:firstvds-main:");
    db.close();

    // Тот же прогноз, но диск уже занят на 90 %: сначала тревога 85 %, прогнозную не шлём.
    const db2 = openDb(":memory:");
    upsertResource(db2, server());
    const fetchState2 = fakeFetch();
    putDaily(db2, now, 76, 90, "m-full");
    await runAlertTick(db2, now, runtimeWith(fetchState2.fn));
    expect(fetchState2.accepted).toHaveLength(1);
    expect(fetchState2.accepted[0]!.title).toBe("Место на диске");
    expect(fetchState2.accepted[0]!.dedupKey).toContain("start:disk:firstvds-main:");
    expect(
      listActiveConditions(db2).some((item) => item.conditionKey === "disk-forecast:firstvds-main"),
    ).toBe(false);
    db2.close();

    // Пробел в замерах: данные за 7 дней есть, но последний замер старше 5 минут —
    // прогнозную тревогу не включаем (сервер заодно молчит, но не forecast).
    const db3 = openDb(":memory:");
    upsertResource(db3, server());
    const fetchState3 = fakeFetch();
    const staleNow = new Date(now.getTime() - 10 * 60_000);
    for (let day = 7; day >= 1; day -= 1) {
      const used = 59 + ((80 - 59) * (7 - day)) / 7;
      insertMeasurement(db3, {
        ...measurement(
          "firstvds-main",
          new Date(staleNow.getTime() - day * 86_400_000).toISOString(),
          used,
          `m-stale-${day}`,
        ),
        diskPercent: used,
        disks: [{ mount: "/", totalGb: 100, freeGb: 100 - used, percent: used }],
      });
    }
    insertMeasurement(db3, {
      ...measurement("firstvds-main", staleNow.toISOString(), 80, "m-latest-old"),
      diskPercent: 80,
      disks: [{ mount: "/", totalGb: 100, freeGb: 20, percent: 80 }],
    });
    await runAlertTick(db3, now, runtimeWith(fetchState3.fn));
    expect(
      fetchState3.accepted.some((payload) => payload.dedupKey.includes("disk-forecast:")),
    ).toBe(false);
    expect(
      listActiveConditions(db3).some((item) => item.conditionKey === "disk-forecast:firstvds-main"),
    ).toBe(false);
    db3.close();
  });

  it("прогноз диска: пробел в замерах (два замера через 7 дней) не включает тревогу", async () => {
    const db = openDb(":memory:");
    upsertResource(db, server());
    const fetchState = fakeFetch();
    const now = at("2026-11-18T10:00:00.000Z");
    insertMeasurement(db, {
      ...measurement(
        "firstvds-main",
        new Date(now.getTime() - 7 * 86_400_000).toISOString(),
        59,
        "m-old",
      ),
      diskPercent: 59,
      disks: [{ mount: "/", totalGb: 100, freeGb: 41, percent: 59 }],
    });
    insertMeasurement(db, {
      ...measurement("firstvds-main", now.toISOString(), 80, "m-now"),
      diskPercent: 80,
      disks: [{ mount: "/", totalGb: 100, freeGb: 20, percent: 80 }],
    });
    await runAlertTick(db, now, runtimeWith(fetchState.fn));
    expect(
      fetchState.accepted.some((payload) => payload.dedupKey.includes("disk-forecast:")),
    ).toBe(false);
    expect(
      listActiveConditions(db).some((item) => item.conditionKey === "disk-forecast:firstvds-main"),
    ).toBe(false);
    db.close();

    // Активная прогнозная тревога переживает пробел: свежий замер есть, но
    // внутри окна дыра в трое суток — не снимаем её ложным «места хватает».
    const db2 = openDb(":memory:");
    upsertResource(db2, server());
    const fetchState2 = fakeFetch();
    const runtime2 = runtimeWith(fetchState2.fn);
    const putDaily = (atTime: Date, prefix: string) => {
      for (let day = 7; day >= 0; day -= 1) {
        const used = 59 + (21 * (7 - day)) / 7;
        insertMeasurement(db2, {
          ...measurement(
            "firstvds-main",
            new Date(atTime.getTime() - day * 86_400_000).toISOString(),
            used,
            `${prefix}-${day}`,
          ),
          diskPercent: used,
          disks: [{ mount: "/", totalGb: 100, freeGb: 100 - used, percent: used }],
        });
      }
    };
    putDaily(now, "m-active");
    await runAlertTick(db2, now, runtime2);
    expect(fetchState2.accepted).toHaveLength(1);
    insertMeasurement(db2, {
      ...measurement(
        "firstvds-main",
        new Date(now.getTime() + 3 * 86_400_000).toISOString(),
        80,
        "m-after-gap",
      ),
      diskPercent: 80,
      disks: [{ mount: "/", totalGb: 100, freeGb: 20, percent: 80 }],
    });
    await runAlertTick(db2, new Date(now.getTime() + 3 * 86_400_000), runtime2);
    expect(fetchState2.accepted).toHaveLength(1);
    expect(
      listActiveConditions(db2).some((item) => item.conditionKey === "disk-forecast:firstvds-main"),
    ).toBe(true);
    db2.close();
  });

  it("прогноз диска: disks:[] с известным diskPercent не теряет корень", async () => {
    const db = openDb(":memory:");
    upsertResource(db, server());
    const fetchState = fakeFetch();
    const now = at("2026-11-18T10:00:00.000Z");
    for (let day = 7; day >= 0; day -= 1) {
      const used = 59 + (21 * (7 - day)) / 7;
      insertMeasurement(db, {
        ...measurement(
          "firstvds-main",
          new Date(now.getTime() - day * 86_400_000).toISOString(),
          used,
          `m-legacy-root-${day}`,
        ),
        diskPercent: used,
        diskTotalGb: 100,
        diskFreeGb: 100 - used,
        disks: [],
      });
    }
    await runAlertTick(db, now, runtimeWith(fetchState.fn));
    expect(fetchState.accepted).toHaveLength(1);
    expect(fetchState.accepted[0]!.dedupKey).toContain("start:disk-forecast:firstvds-main:");
    db.close();
  });

  it("прогноз диска: гистерезис 7→10 дней держит тревогу, больше 10 — снимает", async () => {
    const db = openDb(":memory:");
    upsertResource(db, server());
    const fetchState = fakeFetch();
    const runtime = runtimeWith(fetchState.fn);
    const t0 = at("2026-11-18T10:00:00.000Z").getTime();
    const day = 86_400_000;
    const put = (daysAgo: number, used: number, id: string) => {
      insertMeasurement(db, {
        ...measurement(
          "firstvds-main",
          new Date(t0 - daysAgo * day).toISOString(),
          used,
          id,
        ),
        diskPercent: used,
        disks: [{ mount: "/", totalGb: 100, freeGb: 100 - used, percent: used }],
      });
    };
    // Прямая 61→82 за 7 дней (3 ГБ/день): остаток 18 ГБ → 6 полных дней.
    for (let d = 7; d >= 0; d -= 1) put(d, 82 - 3 * d, `m-${d}`);
    await runAlertTick(db, new Date(t0), runtime);
    expect(fetchState.accepted).toHaveLength(1);
    expect(fetchState.accepted[0]!.title).toBe("Места хватит меньше чем на неделю");

    // Замедление: прогноз 8 дней (между 7 и 10) — тревога остаётся, конца нет.
    put(-1, 76, "m-plus1");
    await runAlertTick(db, new Date(t0 + day), runtime);
    expect(fetchState.accepted).toHaveLength(1);
    expect(
      listActiveConditions(db).some((item) => item.conditionKey === "disk-forecast:firstvds-main"),
    ).toBe(true);

    // Ещё медленнее: прогноз больше 10 дней — снимается одним сообщением.
    put(-2, 74, "m-plus2");
    await runAlertTick(db, new Date(t0 + 2 * day), runtime);
    expect(fetchState.accepted).toHaveLength(2);
    expect(fetchState.accepted[1]).toMatchObject({
      title: "Места на диске достаточно",
      level: "success",
    });
    expect(
      listActiveConditions(db).some((item) => item.conditionKey === "disk-forecast:firstvds-main"),
    ).toBe(false);
    db.close();
  });

  it("прогноз диска: данных меньше чем на 3 дня — горящую тревогу не снимает", async () => {
    const db = openDb(":memory:");
    upsertResource(db, server());
    const fetchState = fakeFetch();
    const runtime = runtimeWith(fetchState.fn);
    const t0 = at("2026-11-18T10:00:00.000Z").getTime();
    const day = 86_400_000;
    const put = (time: number, used: number) => {
      insertMeasurement(db, {
        ...measurement("firstvds-main", new Date(time).toISOString(), used, `m-${time}`),
        diskPercent: used,
        disks: [{ mount: "/", totalGb: 100, freeGb: 100 - used, percent: used }],
      });
    };
    for (let d = 7; d >= 0; d -= 1) put(t0 - d * day, 82 - 3 * d);
    await runAlertTick(db, new Date(t0), runtime);
    expect(fetchState.accepted).toHaveLength(1);

    // Сервер молчал девять дней: в окне только два свежих дня, дыр между ними нет.
    for (const d of [9, 10, 11]) put(t0 + d * day, 70);
    await runAlertTick(db, new Date(t0 + 11 * day), runtime);
    expect(
      listActiveConditions(db).some((item) => item.conditionKey === "disk-forecast:firstvds-main"),
    ).toBe(true);
    db.close();
  });
});

describe("server/alerts: надёжность отправки тревог", () => {
  it("падающий mailer и 10 красных тревог: одна попытка за тик, следующая не раньше чем через 5 минут", async () => {
    const db = openDb(":memory:");
    for (let i = 0; i < 10; i += 1) {
      const id = `red-${i}`;
      upsertResource(db, server({ id, name: id }));
      insertMeasurement(db, measurement(id, "2026-11-18T09:00:00.000Z"));
    }
    const failing = fakeFetch([500]);
    let mailAttempts = 0;
    const runtime = buildAlertRuntime(
      { webhookUrl: WEBHOOK, publicUrl: PUBLIC_URL, smtp: null, mailTo: "owner@example.com" },
      {
        fetch: failing.fn,
        mailer: async () => {
          mailAttempts += 1;
          throw new Error("smtp timeout");
        },
      },
    );

    await runAlertTick(db, at("2026-11-18T09:05:00.000Z"), runtime);
    expect(listAlerts(db)).toHaveLength(10);
    expect(mailAttempts).toBe(0);

    await runAlertTick(db, at("2026-11-18T09:10:00.000Z"), runtime);
    expect(mailAttempts).toBe(1);

    await runAlertTick(db, at("2026-11-18T09:11:00.000Z"), runtime);
    await runAlertTick(db, at("2026-11-18T09:14:00.000Z"), runtime);
    expect(mailAttempts).toBe(1);

    await runAlertTick(db, at("2026-11-18T09:15:00.000Z"), runtime);
    expect(mailAttempts).toBe(2);
    db.close();
  });

  it("вид включён при активном условии и дыре в замерах: пустое в очередь не ставится, после данных уходит одно полное", async () => {
    const db = openDb(":memory:");
    upsertResource(db, server());
    const fetchState = fakeFetch();
    const runtime = runtimeWith(fetchState.fn);
    const t0 = at("2026-11-18T10:00:00.000Z").getTime();
    const cpuMeasurement = (minute: number) => ({
      ...measurement("firstvds-main", new Date(t0 + minute * 60_000).toISOString(), 40, `cpu-${minute}`),
      cpuPercent: 100,
      memoryUsedGb: 40,
      memoryTotalGb: 100,
    });
    for (let minute = 0; minute <= 60; minute += 1) {
      insertMeasurement(db, cpuMeasurement(minute));
    }
    await runAlertTick(db, new Date(t0 + 60 * 60_000), runtime);
    expect(fetchState.accepted).toHaveLength(0);
    expect(listActiveConditions(db).find((item) => item.conditionKey === "cpu:firstvds-main")).toMatchObject({
      announced: false,
    });

    putSettings(db, settingsSchema.parse({ alerts: { cpu: true } }));
    applyAlertSettingsChange(db, new Date(t0 + 120 * 60_000), ["cpu"]);

    // Свежий замер есть (сервер не молчит), но окно 30 минут не покрыто: условие
    // активное, текста нет — молчим и не помечаем announced.
    insertMeasurement(db, cpuMeasurement(120));
    await runAlertTick(db, new Date(t0 + 120 * 60_000), runtime);
    expect(fetchState.accepted).toHaveLength(0);
    expect(listAlerts(db)).toEqual([]);
    expect(listActiveConditions(db).find((item) => item.conditionKey === "cpu:firstvds-main")).toMatchObject({
      announced: false,
    });

    // Данные вернулись и покрыли окно — уходит одно полное сообщение.
    for (let minute = 121; minute <= 150; minute += 1) {
      insertMeasurement(db, cpuMeasurement(minute));
    }
    await runAlertTick(db, new Date(t0 + 150 * 60_000), runtime);
    expect(fetchState.accepted).toHaveLength(1);
    expect(fetchState.accepted[0]).toMatchObject({
      title: "Процессор загружен",
      level: "warn",
    });
    expect(fetchState.accepted[0]!.text).toContain("Процессор firstvds-main");
    db.close();
  });

  it("начало дошло письмом: конец эпизода уходит", async () => {
    const db = openDb(":memory:");
    upsertResource(db, server());
    insertMeasurement(db, measurement("firstvds-main", "2026-11-18T09:00:00.000Z"));
    const failing = fakeFetch([500]);
    const mails: AlertMail[] = [];
    const failingRuntime = runtimeWith(failing.fn, mails);
    await runAlertTick(db, at("2026-11-18T09:05:00.000Z"), failingRuntime);
    await runAlertTick(db, at("2026-11-18T09:10:00.000Z"), failingRuntime);
    expect(mails).toHaveLength(1);

    insertMeasurement(db, measurement("firstvds-main", "2026-11-18T09:11:00.000Z"));
    const ok = fakeFetch();
    await runAlertTick(db, at("2026-11-18T09:11:00.000Z"), runtimeWith(ok.fn));
    expect(ok.accepted.map((payload) => payload.title)).toEqual(["Сервер снова на связи"]);
    db.close();
  });

  it("две проверки копий одного ресурса различаются целью проверки", async () => {
    const db = openDb(":memory:");
    upsertResource(db, server({ id: "srv", name: "Сервер" }));
    for (const target of ["db", "files"]) {
      upsertCheck(db, {
        id: `backup-${target}`,
        kind: "backup",
        target,
        resourceId: "srv",
        lastSuccessAt: null,
        lastErrorAt: "2026-11-18T09:00:00.000Z",
        lastError: "dump failed",
        manual: false,
      });
    }
    const fetchState = fakeFetch();
    const runtime = runtimeWith(fetchState.fn);
    await runAlertTick(db, at("2026-11-18T09:05:00.000Z"), runtime);
    const texts = fetchState.accepted.map((payload) => payload.text);
    expect(texts).toHaveLength(2);
    expect(new Set(texts).size).toBe(2);
    expect(texts.some((text) => text.includes("db"))).toBe(true);
    expect(texts.some((text) => text.includes("files"))).toBe(true);
    db.close();
  });

  it("закрытое происшествие старше 180 дней под активным условием: конец приходит", async () => {
    const db = openDb(":memory:");
    const fetchState = fakeFetch();
    const runtime = runtimeWith(fetchState.fn);
    const incident = {
      id: "inc-closed-320d",
      kind: "site" as const,
      title: "Сайт не отвечает",
      resourceId: null,
      startedAt: "2026-01-01T09:00:00.000Z",
      endedAt: null as string | null,
    };
    upsertIncident(db, incident);
    await runAlertTick(db, at("2026-01-01T09:05:00.000Z"), runtime);
    expect(fetchState.accepted.map((payload) => payload.title)).toEqual(["Сайт не отвечает"]);

    // Условие ещё активно, а происшествие закрыто более 180 дней назад.
    upsertIncident(db, { ...incident, endedAt: "2026-01-01T09:10:00.000Z" });
    await runAlertTick(db, at("2026-11-18T09:15:00.000Z"), runtime);
    expect(fetchState.accepted.map((payload) => payload.title)).toEqual([
      "Сайт не отвечает",
      "Сайт снова отвечает",
    ]);
    db.close();
  });

  it("давно просроченная оплата не приходит повторно после чистки старше 180 дней", async () => {
    const db = openDb(":memory:");
    upsertResource(db, server({ paidUntil: "2026-01-01" }));
    const fetchState = fakeFetch();
    const runtime = runtimeWith(fetchState.fn);
    await runAlertTick(db, at("2026-01-02T12:00:00.000Z"), runtime);
    expect(fetchState.accepted.map((payload) => payload.title)).toEqual(["Оплата просрочена"]);

    compactMeasurements(db, at("2026-07-02T12:00:00.000Z"));
    await runAlertTick(db, at("2026-07-02T12:01:00.000Z"), runtime);
    expect(fetchState.accepted.map((payload) => payload.title)).toEqual(["Оплата просрочена"]);
    db.close();
  });

  it("порог оплаты больше 180 дней: отправленное «Скоро оплата» не приходит повторно после чистки", async () => {
    const db = openDb(":memory:");
    upsertResource(db, server({ id: "srv", paidUntil: "2026-12-01" }));
    putSettings(
      db,
      settingsSchema.parse({ thresholds: { serverDays: 200, domainDays: 30, otherDays: 3 } }),
    );
    const fetchState = fakeFetch();
    const runtime = runtimeWith(fetchState.fn);
    await runAlertTick(db, at("2026-06-01T10:00:00.000Z"), runtime);
    expect(fetchState.accepted.map((payload) => payload.title)).toEqual(["Скоро оплата"]);

    compactMeasurements(db, at("2026-11-29T10:00:00.000Z"));
    await runAlertTick(db, at("2026-11-29T10:00:00.000Z"), runtime);
    expect(fetchState.accepted.map((payload) => payload.title)).toEqual(["Скоро оплата"]);
    db.close();
  });

  it("происшествие закрыто только что: конец по-прежнему приходит", async () => {
    const db = openDb(":memory:");
    const fetchState = fakeFetch();
    const runtime = runtimeWith(fetchState.fn);
    const incident = {
      id: "inc-just-closed",
      kind: "site" as const,
      title: "Сайт не отвечает",
      resourceId: null,
      startedAt: "2026-11-18T09:00:00.000Z",
      endedAt: null as string | null,
    };
    upsertIncident(db, incident);
    await runAlertTick(db, at("2026-11-18T09:05:00.000Z"), runtime);
    expect(fetchState.accepted.map((payload) => payload.title)).toEqual(["Сайт не отвечает"]);

    // Закрыли за секунду до тика — state всё ещё отдаёт происшествие (окно 180 дней).
    upsertIncident(db, { ...incident, endedAt: "2026-11-18T09:14:59.000Z" });
    await runAlertTick(db, at("2026-11-18T09:15:00.000Z"), runtime);
    expect(fetchState.accepted.map((payload) => payload.title)).toEqual([
      "Сайт не отвечает",
      "Сайт снова отвечает",
    ]);
    db.close();
  });
});
