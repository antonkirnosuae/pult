import { describe, expect, it } from "vitest";
import { openDb } from "./db.js";
import {
  claimAlert,
  getAlert,
  listAlerts,
  markAlertFailed,
  markAlertSent,
  skipAlert,
} from "./alerts.repo.js";
import {
  createBuilderKey,
  findBuilderKeyByTokenHash,
  listBuilderKeys,
  revokeBuilderKey,
  touchBuilderKey,
} from "./builder-keys.repo.js";
import { listPayments, recordPayment } from "./payments.repo.js";
import { getSettings, putSettings } from "./settings.repo.js";
import {
  createSession,
  deleteExpiredSessions,
  deleteSession,
  getSession,
} from "./sessions.repo.js";
import {
  getCheck,
  insertMeasurement,
  latestMeasurements,
  listChecks,
  listIncidents,
  listModelLimits,
  pruneMeasurements,
  upsertCheck,
  upsertIncident,
  upsertModelLimit,
} from "./telemetry.repo.js";
import { resourceSchema, settingsSchema, type Resource } from "../contract/index.js";
import { getResource, upsertResource } from "./resources.repo.js";

function server(id = "srv", name = "Сервер"): Resource {
  return resourceSchema.parse({
    id,
    kind: "server",
    name,
    price: null,
    currency: null,
    period: "month",
    paidUntil: "2026-11-21",
    payment: "auto",
    ownership: "own",
  });
}

describe("server/repos", () => {
  it("настройки по умолчанию и одна запись в базе после повторного сохранения", () => {
    const db = openDb(":memory:");
    expect(getSettings(db)).toEqual(settingsSchema.parse({}));

    const first = settingsSchema.parse({
      thresholds: { serverDays: 10, domainDays: 20, otherDays: 5 },
      alerts: { payment: false, server: true, site: false, backup: true, disk: false, modelLimit: true },
      showForeign: false,
    });
    putSettings(db, first);
    const second = settingsSchema.parse({ ...first, showForeign: true });
    putSettings(db, second);

    expect(getSettings(db)).toEqual(second);
    const count = db.raw.prepare("SELECT COUNT(*) AS c FROM settings").get() as { c: number };
    expect(count.c).toBe(1);
  });

  it("старая запись без is_ai читается как null и сохраняется с isAi true/false/null", () => {
    const db = openDb(":memory:");
    db.raw
      .prepare(
        "INSERT INTO resources (id, kind, name, payment, ownership) VALUES (?, ?, ?, ?, ?)",
      )
      .run("sub-old", "subscription", "Claude Max 20x", "manual", "own");
    const old = getResource(db, "sub-old");
    expect(old?.isAi).toBeNull();

    const saved = { ...old!, isAi: false };
    upsertResource(db, saved);
    expect(getResource(db, "sub-old")?.isAi).toBe(false);
    upsertResource(db, { ...saved, isAi: true });
    expect(getResource(db, "sub-old")?.isAi).toBe(true);
    upsertResource(db, { ...saved, isAi: null });
    expect(getResource(db, "sub-old")?.isAi).toBeNull();
    db.close();
  });

  it("замеры: последний по ресурсу, чистка старых и внешний ключ на ресурс", () => {
    const db = openDb(":memory:");
    expect(latestMeasurements(db)).toEqual([]);
    upsertResource(db, server());

    const base = {
      resourceId: "srv",
      cpuPercent: 4,
      memoryUsedGb: 5.7,
      memoryTotalGb: 11.6,
      diskPercent: 86,
      containers: 17,
      startedAt: "2026-11-16T21:28:00.000Z",
      rebootPending: false,
    };
    insertMeasurement(db, { ...base, id: "m1", measuredAt: "2026-11-18T09:00:00.000Z", cpuPercent: 1 });
    insertMeasurement(db, { ...base, id: "m2", measuredAt: "2026-11-18T09:05:00.000Z", cpuPercent: 2 });

    expect(latestMeasurements(db)).toEqual([
      expect.objectContaining({ id: "m2", resourceId: "srv", cpuPercent: 2 }),
    ]);
    expect(pruneMeasurements(db, "2026-11-18T09:05:00.000Z")).toBe(1);
    expect(latestMeasurements(db)).toHaveLength(1);

    expect(() =>
      insertMeasurement(db, {
        ...base,
        id: "m-bad",
        resourceId: "missing",
        measuredAt: "2026-11-18T09:06:00.000Z",
      }),
    ).toThrow();
    db.close();
  });

  it("проверки, лимиты моделей и происшествия сохраняются; старый замер лимита не затирает свежий", () => {
    const db = openDb(":memory:");
    upsertResource(db, server());

    const check = {
      id: "backup-main",
      kind: "backup" as const,
      target: "taskless",
      resourceId: "srv",
      lastSuccessAt: null,
      lastErrorAt: "2026-11-18T03:00:00.000Z",
      lastError: "нет места",
      manual: false,
    };
    upsertCheck(db, check);
    expect(getCheck(db, "backup-main")).toEqual(check);
    upsertCheck(db, { ...check, lastErrorAt: null, lastError: null, manual: true });
    expect(listChecks(db)).toHaveLength(1);
    expect(listChecks(db)[0]).toMatchObject({ lastErrorAt: null, manual: true });

    const fresh = {
      resourceId: "srv",
      window: "5 часов",
      fraction: 0.3,
      resetsAt: "2026-11-18T14:30:00.000Z",
      measuredAt: "2026-11-18T10:00:00.000Z",
    };
    upsertModelLimit(db, fresh);
    upsertModelLimit(db, { ...fresh, fraction: 0.9, measuredAt: "2026-11-18T09:00:00.000Z" });
    expect(listModelLimits(db)).toEqual([fresh]);
    upsertModelLimit(db, { ...fresh, fraction: 0.9, measuredAt: "2026-11-18T11:00:00.000Z" });
    expect(listModelLimits(db)).toEqual([expect.objectContaining({ fraction: 0.9 })]);

    const incident = {
      id: "inc-1",
      kind: "server" as const,
      title: "firstvds-main не отвечал",
      resourceId: "srv",
      startedAt: "2026-11-16T08:28:00.000Z",
      endedAt: null,
    };
    upsertIncident(db, incident);
    upsertIncident(db, { ...incident, endedAt: "2026-11-16T21:28:00.000Z" });
    expect(listIncidents(db)).toEqual([
      { ...incident, endedAt: "2026-11-16T21:28:00.000Z" },
    ]);
    db.close();
  });

  it("проверка хранит срок сертификата, счётчик неудач и время проверки", () => {
    const db = openDb(":memory:");
    upsertResource(db, server());
    upsertCheck(db, {
      id: "site-new",
      kind: "site",
      target: "https://example.com",
      resourceId: "srv",
      lastSuccessAt: null,
      lastErrorAt: "2026-12-26T10:00:00+03:00",
      lastError: "таймаут",
      manual: false,
      certificateExpiresAt: "2026-12-30T10:00:00+03:00",
      consecutiveFailures: 2,
      checkedAt: "2026-12-26T10:00:00+03:00",
    });
    const stored = getCheck(db, "site-new");
    expect(stored).toMatchObject({
      kind: "site",
      lastErrorAt: "2026-12-26T07:00:00.000Z",
      certificateExpiresAt: "2026-12-30T07:00:00.000Z",
      consecutiveFailures: 2,
      checkedAt: "2026-12-26T07:00:00.000Z",
    });
    expect(listChecks(db)).toHaveLength(1);
    db.close();
  });

  it("входы: создаётся, истекает по сроку, удаляется по одному и пачкой", () => {
    const db = openDb(":memory:");
    createSession(db, {
      id: "s1",
      sub: "owner",
      createdAt: "2026-11-18T00:00:00.000Z",
      expiresAt: "2026-12-18T00:00:00.000Z",
    });
    createSession(db, {
      id: "s2",
      sub: "owner",
      createdAt: "2026-11-18T00:00:00.000Z",
      expiresAt: "2026-11-19T00:00:00.000Z",
    });

    expect(getSession(db, "s1", new Date("2026-11-19T00:00:00.000Z"))?.sub).toBe("owner");
    expect(getSession(db, "s2", new Date("2026-11-19T00:00:00.000Z"))).toBeNull();
    expect(deleteExpiredSessions(db, new Date("2026-11-19T00:00:00.000Z"))).toBe(1);
    expect(getSession(db, "s2", new Date("2026-11-18T12:00:00.000Z"))).toBeNull();
    expect(deleteSession(db, "s1")).toBe(true);
    expect(deleteSession(db, "s1")).toBe(false);
    db.close();
  });

  it("входы: имя сохраняется, у старых строк без имени — null", () => {
    const db = openDb(":memory:");
    createSession(db, {
      id: "with-name",
      sub: "owner",
      name: "Илья",
      createdAt: "2026-11-18T00:00:00.000Z",
      expiresAt: "2026-12-18T00:00:00.000Z",
    });
    createSession(db, {
      id: "without-name",
      sub: "owner",
      createdAt: "2026-11-18T00:00:00.000Z",
      expiresAt: "2026-12-18T00:00:00.000Z",
    });
    const now = new Date("2026-11-19T00:00:00.000Z");
    expect(getSession(db, "with-name", now)?.name).toBe("Илья");
    expect(getSession(db, "without-name", now)?.name).toBeNull();
    db.close();
  });

  it("ключи сборщиков: создание, поиск по хэшу, отзыв и отметка визита", () => {
    const db = openDb(":memory:");
    upsertResource(db, server());
    const key = {
      id: "key-1",
      resourceId: "srv",
      tokenHash: "hash-1",
      createdAt: "2026-11-18T00:00:00.000Z",
      revokedAt: null,
      lastSeenAt: null,
    };
    createBuilderKey(db, key);
    expect(findBuilderKeyByTokenHash(db, "hash-1")).toEqual(key);
    expect(findBuilderKeyByTokenHash(db, "nope")).toBeNull();
    expect(touchBuilderKey(db, "key-1", "2026-11-18T10:00:00.000Z")).toBe(true);
    expect(listBuilderKeys(db, "srv")[0]?.lastSeenAt).toBe("2026-11-18T10:00:00.000Z");
    expect(revokeBuilderKey(db, "key-1", "2026-11-18T11:00:00.000Z")).toBe(true);
    expect(findBuilderKeyByTokenHash(db, "hash-1")?.revokedAt).toBe("2026-11-18T11:00:00.000Z");
    db.close();
  });

  it("тревоги: одно событие пишется один раз, статус доводится до sent/failed", () => {
    const db = openDb(":memory:");
    upsertResource(db, server());
    expect(
      claimAlert(db, {
        eventKey: "payment:srv:2026-11-21:due",
        kind: "payment",
        resourceId: "srv",
        createdAt: "2026-11-18T10:00:00.000Z",
      }),
    ).toBe(true);
    expect(
      claimAlert(db, {
        eventKey: "payment:srv:2026-11-21:due",
        kind: "payment",
        resourceId: "srv",
        createdAt: "2026-11-18T10:01:00.000Z",
      }),
    ).toBe(false);
    expect(markAlertSent(db, "payment:srv:2026-11-21:due", "2026-11-18T10:00:05.000Z")).toBe(true);
    expect(getAlert(db, "payment:srv:2026-11-21:due")).toMatchObject({
      status: "sent",
      channel: "taskless",
      sentAt: "2026-11-18T10:00:05.000Z",
      attempts: 1,
    });

    claimAlert(db, {
      eventKey: "payment:srv:2026-11-21:red",
      kind: "payment",
      resourceId: "srv",
      createdAt: "2026-11-18T10:00:00.000Z",
    });
    markAlertFailed(db, "payment:srv:2026-11-21:red", "вебхук не ответил");
    expect(getAlert(db, "payment:srv:2026-11-21:red")).toMatchObject({
      status: "failed",
      attempts: 1,
      lastError: "вебхук не ответил",
    });
    expect(listAlerts(db)).toHaveLength(2);

    claimAlert(db, {
      eventKey: "payment:srv:2026-11-21:skip",
      kind: "payment",
      resourceId: "srv",
      createdAt: "2026-11-18T10:00:00.000Z",
    });
    expect(skipAlert(db, "payment:srv:2026-11-21:skip")).toBe(true);
    expect(markAlertFailed(db, "payment:srv:2026-11-21:skip", "поздно")).toBe(false);
    expect(getAlert(db, "payment:srv:2026-11-21:skip")?.status).toBe("skipped");
    db.close();
  });

  it("замеры: последний по моменту, даже если время записано с offset", () => {
    const db = openDb(":memory:");
    upsertResource(db, server());
    const base = {
      resourceId: "srv",
      cpuPercent: 4,
      memoryUsedGb: 5.7,
      memoryTotalGb: 11.6,
      diskPercent: 86,
      containers: 17,
      startedAt: "2026-11-16T21:28:00.000Z",
      rebootPending: false,
    };
    insertMeasurement(db, { ...base, id: "m-fresh", measuredAt: "2026-11-18T10:00:00.000Z" });
    insertMeasurement(db, { ...base, id: "m-old-offset", measuredAt: "2026-11-18T12:30:00+03:00" });

    expect(latestMeasurements(db).map((measurement) => measurement.id)).toEqual(["m-fresh"]);
    db.close();
  });

  it("замеры: чистка удаляет старый замер с offset", () => {
    const db = openDb(":memory:");
    upsertResource(db, server());
    const base = {
      resourceId: "srv",
      cpuPercent: 4,
      memoryUsedGb: 5.7,
      memoryTotalGb: 11.6,
      diskPercent: 86,
      containers: 17,
      startedAt: "2026-11-16T21:28:00.000Z",
      rebootPending: false,
    };
    insertMeasurement(db, { ...base, id: "m-fresh", measuredAt: "2026-11-18T10:00:00.000Z" });
    insertMeasurement(db, { ...base, id: "m-old-offset", measuredAt: "2026-11-18T12:00:00+03:00" });

    expect(pruneMeasurements(db, "2026-11-18T10:00:00.000Z")).toBe(1);
    expect(latestMeasurements(db).map((measurement) => measurement.id)).toEqual(["m-fresh"]);
    db.close();
  });

  it("лимиты: старый замер с offset не затирает свежий", () => {
    const db = openDb(":memory:");
    upsertResource(db, server());
    const fresh = {
      resourceId: "srv",
      window: "5 часов",
      fraction: 0.3,
      resetsAt: "2026-11-18T14:30:00.000Z",
      measuredAt: "2026-11-18T10:00:00.000Z",
    };
    upsertModelLimit(db, fresh);
    upsertModelLimit(db, {
      ...fresh,
      fraction: 0.9,
      measuredAt: "2026-11-18T12:30:00+03:00",
    });

    expect(listModelLimits(db)).toEqual([fresh]);
    db.close();
  });

  it("входы: чистка удаляет истёкшую сессию с offset и не трогает живую", () => {
    const db = openDb(":memory:");
    createSession(db, {
      id: "s-expired-offset",
      sub: "owner",
      createdAt: "2026-11-18T00:00:00.000Z",
      expiresAt: "2026-11-19T03:00:00+03:00",
    });
    createSession(db, {
      id: "s-live-offset",
      sub: "owner",
      createdAt: "2026-11-18T00:00:00.000Z",
      expiresAt: "2026-11-19T04:00:00+03:00",
    });

    expect(deleteExpiredSessions(db, new Date("2026-11-19T00:00:00.000Z"))).toBe(1);
    expect(getSession(db, "s-expired-offset", new Date("2026-11-18T12:00:00.000Z"))).toBeNull();
    expect(getSession(db, "s-live-offset", new Date("2026-11-19T00:00:00.000Z"))?.sub).toBe(
      "owner",
    );
    db.close();
  });

  it("журнал оплат: окно по времени учитывает offset", () => {
    const db = openDb(":memory:");
    upsertResource(db, server());
    recordPayment(db, {
      resourceId: "srv",
      paidAt: "2026-12-01T02:00:00+03:00",
      fromPaidUntil: "2026-10-21",
      toPaidUntil: "2026-11-21",
      paymentDay: 21,
      source: "manual",
    });

    expect(listPayments(db, { from: "2026-12-01T00:00:00.000Z" })).toEqual([]);
    expect(
      listPayments(db, {
        from: "2026-12-01T00:00:00.000Z",
        to: "2026-12-02T00:00:00.000Z",
      }),
    ).toEqual([]);
    db.close();
  });

  it("журнал оплат: сортировка по моменту, а не по строке", () => {
    const db = openDb(":memory:");
    upsertResource(db, server());
    recordPayment(db, {
      resourceId: "srv",
      paidAt: "2026-12-01T10:00:00+03:00",
      fromPaidUntil: "2026-10-21",
      toPaidUntil: "2026-11-21",
      paymentDay: 21,
      source: "manual",
    });
    recordPayment(db, {
      resourceId: "srv",
      paidAt: "2026-12-01T08:00:00.000Z",
      fromPaidUntil: "2026-11-21",
      toPaidUntil: "2026-12-21",
      paymentDay: 21,
      source: "auto",
    });

    expect(listPayments(db).map((payment) => payment.paidAt)).toEqual([
      "2026-12-01T07:00:00.000Z",
      "2026-12-01T08:00:00.000Z",
    ]);
    db.close();
  });

  it("замеры: offset без двоеточия (+0300) не дублирует последний и чистится", () => {
    const db = openDb(":memory:");
    upsertResource(db, server());
    const base = {
      resourceId: "srv",
      cpuPercent: 4,
      memoryUsedGb: 5.7,
      memoryTotalGb: 11.6,
      diskPercent: 86,
      containers: 17,
      startedAt: "2026-11-16T21:28:00.000Z",
      rebootPending: false,
    };
    insertMeasurement(db, { ...base, id: "m-fresh", measuredAt: "2026-11-18T10:00:00.000Z" });
    insertMeasurement(db, { ...base, id: "m-no-colon", measuredAt: "2026-11-18T12:30:00+0300" });

    expect(latestMeasurements(db).map((measurement) => measurement.id)).toEqual(["m-fresh"]);
    expect(pruneMeasurements(db, "2026-11-18T13:00:00+0300")).toBe(1);
    expect(latestMeasurements(db).map((measurement) => measurement.id)).toEqual(["m-fresh"]);
    db.close();
  });

  it("лимиты: замер с offset без двоеточия (+0300) не затирает свежий и обновляет старый", () => {
    const db = openDb(":memory:");
    upsertResource(db, server());
    const fresh = {
      resourceId: "srv",
      window: "5 часов",
      fraction: 0.3,
      resetsAt: "2026-11-18T14:30:00.000Z",
      measuredAt: "2026-11-18T10:00:00.000Z",
    };
    upsertModelLimit(db, fresh);
    upsertModelLimit(db, { ...fresh, fraction: 0.9, measuredAt: "2026-11-18T12:30:00+0300" });
    expect(listModelLimits(db)).toEqual([fresh]);

    upsertModelLimit(db, { ...fresh, fraction: 0.5, measuredAt: "2026-11-18T13:30:00+0300" });
    expect(listModelLimits(db)).toEqual([
      expect.objectContaining({ fraction: 0.5, measuredAt: "2026-11-18T10:30:00.000Z" }),
    ]);
    db.close();
  });

  it("входы: чистка удаляет истёкшую сессию с offset без двоеточия (+0300)", () => {
    const db = openDb(":memory:");
    createSession(db, {
      id: "s-expired",
      sub: "owner",
      createdAt: "2026-11-18T00:00:00.000Z",
      expiresAt: "2026-11-19T01:00:00+0300",
    });
    createSession(db, {
      id: "s-live",
      sub: "owner",
      createdAt: "2026-11-18T00:00:00.000Z",
      expiresAt: "2026-11-19T04:00:00+0300",
    });

    expect(deleteExpiredSessions(db, new Date("2026-11-19T00:00:00.000Z"))).toBe(1);
    expect(getSession(db, "s-expired", new Date("2026-11-18T12:00:00.000Z"))).toBeNull();
    expect(getSession(db, "s-live", new Date("2026-11-19T00:00:00.000Z"))?.sub).toBe("owner");
    db.close();
  });

  it("журнал оплат: окно и сортировка учитывают offset без двоеточия (+0300)", () => {
    const db = openDb(":memory:");
    upsertResource(db, server());
    recordPayment(db, {
      resourceId: "srv",
      paidAt: "2026-12-01T12:00:00+0300",
      fromPaidUntil: "2026-10-21",
      toPaidUntil: "2026-11-21",
      paymentDay: 21,
      source: "manual",
    });
    recordPayment(db, {
      resourceId: "srv",
      paidAt: "2026-12-01T08:00:00.000Z",
      fromPaidUntil: "2026-11-21",
      toPaidUntil: "2026-12-21",
      paymentDay: 21,
      source: "auto",
    });

    expect(listPayments(db).map((payment) => payment.paidAt)).toEqual([
      "2026-12-01T08:00:00.000Z",
      "2026-12-01T09:00:00.000Z",
    ]);
    expect(
      listPayments(db, {
        from: "2026-12-01T11:00:00+0300",
        to: "2026-12-01T12:30:00+0300",
      }).map((payment) => payment.paidAt),
    ).toEqual(["2026-12-01T08:00:00.000Z", "2026-12-01T09:00:00.000Z"]);
    db.close();
  });

  it("непарсящееся смещение (+2400) отклоняется, а не пишется сырой строкой", () => {
    const db = openDb(":memory:");
    upsertResource(db, server());
    const base = {
      resourceId: "srv",
      cpuPercent: 4,
      memoryUsedGb: 5.7,
      memoryTotalGb: 11.6,
      diskPercent: 86,
      containers: 17,
      startedAt: "2026-11-16T21:28:00.000Z",
      rebootPending: false,
    };
    expect(() =>
      insertMeasurement(db, { ...base, id: "m-bad", measuredAt: "2026-11-18T13:30:00+2400" }),
    ).toThrow();
    expect(latestMeasurements(db)).toEqual([]);
    expect(() =>
      recordPayment(db, {
        resourceId: "srv",
        paidAt: "2026-12-01T12:00:00+2400",
        fromPaidUntil: "2026-10-21",
        toPaidUntil: "2026-11-21",
        paymentDay: 21,
        source: "manual",
      }),
    ).toThrow();
    expect(listPayments(db)).toEqual([]);
    db.close();
  });

  it("сортировки происшествий, тревог и ключей учитывают offset без двоеточия (+0300)", () => {
    const db = openDb(":memory:");
    upsertResource(db, server());
    const base = { kind: "server" as const, title: "сбой", resourceId: "srv", endedAt: null };
    upsertIncident(db, { ...base, id: "inc-fresh", startedAt: "2026-11-18T10:00:00.000Z" });
    upsertIncident(db, { ...base, id: "inc-offset", startedAt: "2026-11-18T13:30:00+0300" });
    expect(listIncidents(db).map((incident) => incident.id)).toEqual(["inc-offset", "inc-fresh"]);

    claimAlert(db, {
      eventKey: "alert-fresh",
      kind: "payment",
      resourceId: "srv",
      createdAt: "2026-11-18T10:00:00.000Z",
    });
    claimAlert(db, {
      eventKey: "alert-offset",
      kind: "payment",
      resourceId: "srv",
      createdAt: "2026-11-18T13:30:00+0300",
    });
    expect(listAlerts(db).map((alert) => alert.eventKey)).toEqual(["alert-fresh", "alert-offset"]);

    const keyBase = { resourceId: "srv", revokedAt: null, lastSeenAt: null };
    createBuilderKey(db, {
      ...keyBase,
      id: "key-fresh",
      tokenHash: "hash-fresh",
      createdAt: "2026-11-18T10:00:00.000Z",
    });
    createBuilderKey(db, {
      ...keyBase,
      id: "key-offset",
      tokenHash: "hash-offset",
      createdAt: "2026-11-18T13:30:00+0300",
    });
    expect(listBuilderKeys(db, "srv").map((key) => key.id)).toEqual(["key-fresh", "key-offset"]);
    db.close();
  });

  it("происшествия сортируются по моменту, а не по строке", () => {
    const db = openDb(":memory:");
    upsertResource(db, server());
    const base = {
      kind: "server" as const,
      title: "сбой",
      resourceId: "srv",
      endedAt: null,
    };
    upsertIncident(db, { ...base, id: "inc-fresh", startedAt: "2026-11-18T10:00:00.000Z" });
    upsertIncident(db, { ...base, id: "inc-old-offset", startedAt: "2026-11-18T12:30:00+03:00" });

    expect(listIncidents(db).map((incident) => incident.id)).toEqual([
      "inc-fresh",
      "inc-old-offset",
    ]);
    db.close();
  });

  it("тревоги сортируются по моменту, а не по строке", () => {
    const db = openDb(":memory:");
    upsertResource(db, server());
    claimAlert(db, {
      eventKey: "alert-fresh",
      kind: "payment",
      resourceId: "srv",
      createdAt: "2026-11-18T10:00:00.000Z",
    });
    claimAlert(db, {
      eventKey: "alert-old-offset",
      kind: "payment",
      resourceId: "srv",
      createdAt: "2026-11-18T12:30:00+03:00",
    });

    expect(listAlerts(db).map((alert) => alert.eventKey)).toEqual([
      "alert-old-offset",
      "alert-fresh",
    ]);
    db.close();
  });

  it("ключи сборщиков сортируются по моменту, а не по строке", () => {
    const db = openDb(":memory:");
    upsertResource(db, server());
    const base = {
      resourceId: "srv",
      revokedAt: null,
      lastSeenAt: null,
    };
    createBuilderKey(db, {
      ...base,
      id: "key-fresh",
      tokenHash: "hash-fresh",
      createdAt: "2026-11-18T10:00:00.000Z",
    });
    createBuilderKey(db, {
      ...base,
      id: "key-old-offset",
      tokenHash: "hash-old-offset",
      createdAt: "2026-11-18T12:30:00+03:00",
    });

    expect(listBuilderKeys(db, "srv").map((key) => key.id)).toEqual([
      "key-old-offset",
      "key-fresh",
    ]);
    db.close();
  });

  it("запись баланса пересчитывает paidUntil из остатка, расхода и даты записи; расход 0 — null", () => {
    const db = openDb(":memory:");
    upsertResource(
      db,
      resourceSchema.parse({
        id: "bal",
        kind: "balance",
        name: "Anthropic",
        price: null,
        currency: "USD",
        period: null,
        paidUntil: "2020-01-01",
        payment: "manual",
        ownership: "own",
        balance: {
          amount: 38,
          dailySpend: 2,
          recordedAt: "2026-11-10T10:00:00+03:00",
        },
      }),
    );
    expect(getResource(db, "bal")?.paidUntil).toBe("2026-11-29");

    upsertResource(
      db,
      resourceSchema.parse({
        id: "bal-zero",
        kind: "balance",
        name: "Zero",
        price: null,
        currency: "RUB",
        period: null,
        paidUntil: "2026-11-20",
        payment: "manual",
        ownership: "own",
        balance: {
          amount: 500,
          dailySpend: 0,
          recordedAt: "2026-11-18T10:00:00+03:00",
        },
      }),
    );
    expect(getResource(db, "bal-zero")?.paidUntil).toBeNull();
    db.close();
  });

  it("журнал оплат хранит source и фильтруется по времени", () => {
    const db = openDb(":memory:");
    upsertResource(db, server());
    recordPayment(db, {
      resourceId: "srv",
      paidAt: "2026-11-18T10:00:00.000Z",
      fromPaidUntil: "2026-10-21",
      toPaidUntil: "2026-11-21",
      paymentDay: 21,
      source: "manual",
    });
    recordPayment(db, {
      resourceId: "srv",
      paidAt: "2026-12-21T00:05:00.000Z",
      fromPaidUntil: "2026-11-21",
      toPaidUntil: "2026-12-21",
      paymentDay: 21,
      source: "auto",
    });
    expect(listPayments(db)).toHaveLength(2);
    expect(listPayments(db, { from: "2026-12-01T00:00:00.000Z" })).toEqual([
      expect.objectContaining({ source: "auto", paidAt: "2026-12-21T00:05:00.000Z" }),
    ]);
    db.close();
  });
});
