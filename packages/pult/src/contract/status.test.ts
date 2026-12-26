import { describe, expect, it } from "vitest";
import {
  checkSchema,
  counts,
  incidentSchema,
  measurementSchema,
  modelLimitSchema,
  projectStatus,
  resourceSchema,
  resourceStatus,
  rows,
  settingsSchema,
  type Check,
  type Incident,
  type Measurement,
  type ModelLimit,
  type PultState,
  type Resource,
  type Settings,
} from "./index.js";

const NOW = new Date("2026-11-18T10:00:00+03:00"); // 18 ноября 2026, 10:00 МСК

function dayPlus(days: number): string {
  const date = new Date(Date.UTC(2026, 10, 18) + days * 86_400_000);
  const y = String(date.getUTCFullYear()).padStart(4, "0");
  const m = String(date.getUTCMonth() + 1).padStart(2, "0");
  const d = String(date.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function makeResource(overrides: Partial<Record<string, unknown>> = {}): Resource {
  return resourceSchema.parse({
    id: "srv-1",
    kind: "server",
    name: "srv-1",
    price: 1000,
    currency: "RUB",
    period: "month",
    paidUntil: dayPlus(40),
    payment: "auto",
    ownership: "own",
    ...overrides,
  });
}

function makeSettings(overrides: Partial<Record<string, unknown>> = {}): Settings {
  return settingsSchema.parse(overrides);
}

function makeMeasurement(
  resourceId: string,
  measuredAt: string,
  diskPercent = 50,
): Measurement {
  return measurementSchema.parse({
    id: `m-${resourceId}-${measuredAt}-${diskPercent}`,
    resourceId,
    measuredAt,
    cpuPercent: 5,
    memoryUsedGb: 1,
    memoryTotalGb: 2,
    diskPercent,
    startedAt: "2026-11-01T00:00:00+03:00",
    rebootPending: false,
  });
}

function makeCheck(overrides: Partial<Record<string, unknown>> = {}): Check {
  return checkSchema.parse({
    id: "check-1",
    kind: "backup",
    target: "Копия",
    resourceId: "srv-1",
    lastSuccessAt: "2026-11-17T06:30:00+03:00",
    lastErrorAt: null,
    ...overrides,
  });
}

function makeLimit(overrides: Partial<Record<string, unknown>> = {}): ModelLimit {
  return modelLimitSchema.parse({
    resourceId: "sub-1",
    window: "5 часов",
    fraction: 0.9,
    resetsAt: "2026-11-18T14:30:00+03:00",
    measuredAt: "2026-11-18T09:59:00+03:00",
    ...overrides,
  });
}

function makeIncident(overrides: Partial<Record<string, unknown>> = {}): Incident {
  return incidentSchema.parse({
    id: "inc-1",
    kind: "server",
    title: "Не отвечает",
    resourceId: "srv-1",
    startedAt: "2026-11-18T09:00:00+03:00",
    endedAt: null,
    ...overrides,
  });
}

function makeState(partial: Partial<PultState> & { resources: Resource[] }): PultState {
  return {
    resources: partial.resources,
    projects: partial.projects ?? [],
    measurements: partial.measurements ?? [],
    checks: partial.checks ?? [],
    modelLimits: partial.modelLimits ?? [],
    incidents: partial.incidents ?? [],
  };
}

describe("contract/status: пороги", () => {
  it("порог 7: срок через 7 дней жёлтый, через 8 зелёный, вчерашний красный", () => {
    const settings = makeSettings({ thresholds: { serverDays: 7 } });
    const in7 = makeResource({ id: "in7", name: "in7", paidUntil: dayPlus(7) });
    const in8 = makeResource({ id: "in8", name: "in8", paidUntil: dayPlus(8) });
    const yesterday = makeResource({ id: "yesterday", name: "yesterday", paidUntil: dayPlus(-1) });
    const state = makeState({ resources: [in7, in8, yesterday] });

    expect(resourceStatus(in7, state, settings, NOW)).toBe("yellow");
    expect(resourceStatus(in8, state, settings, NOW)).toBe("green");
    expect(resourceStatus(yesterday, state, settings, NOW)).toBe("red");

    const list = rows(state, settings, NOW);
    expect(list.find((row) => row.resourceId === "in7")).toMatchObject({
      section: "pay",
      status: "yellow",
    });
    expect(list.find((row) => row.resourceId === "in8")).toMatchObject({
      section: "pay",
      status: "green",
    });
    expect(list.find((row) => row.resourceId === "yesterday")).toMatchObject({
      section: "bad",
      status: "red",
    });
  });

  it("пороги доменов и остального берутся из настроек", () => {
    const settings = makeSettings({ thresholds: { domainDays: 30, otherDays: 3 } });
    const domain30 = makeResource({ id: "dom30", name: "dom30", kind: "domain", paidUntil: dayPlus(30) });
    const domain31 = makeResource({ id: "dom31", name: "dom31", kind: "domain", paidUntil: dayPlus(31) });
    const sub3 = makeResource({ id: "sub3", name: "sub3", kind: "subscription", paidUntil: dayPlus(3) });
    const sub4 = makeResource({ id: "sub4", name: "sub4", kind: "subscription", paidUntil: dayPlus(4) });
    const state = makeState({ resources: [domain30, domain31, sub3, sub4] });

    expect(resourceStatus(domain30, state, settings, NOW)).toBe("yellow");
    expect(resourceStatus(domain31, state, settings, NOW)).toBe("green");
    expect(resourceStatus(sub3, state, settings, NOW)).toBe("yellow");
    expect(resourceStatus(sub4, state, settings, NOW)).toBe("green");
  });

  it("диск 84,9 % зелёный, 85 % жёлтый; оплата сервера от диска не желтеет", () => {
    const settings = makeSettings();
    const server = makeResource({ id: "disk-srv", name: "disk-srv", paidUntil: dayPlus(40) });
    const state849 = makeState({
      resources: [server],
      measurements: [makeMeasurement("disk-srv", "2026-11-18T09:59:00+03:00", 84.9)],
    });
    expect(resourceStatus(server, state849, settings, NOW)).toBe("green");
    const rows849 = rows(state849, settings, NOW);
    expect(rows849.some((row) => row.kind === "disk")).toBe(false);

    const state85 = makeState({
      resources: [server],
      measurements: [makeMeasurement("disk-srv", "2026-11-18T09:59:00+03:00", 85)],
    });
    expect(resourceStatus(server, state85, settings, NOW)).toBe("yellow");
    const rows85 = rows(state85, settings, NOW);
    const resourceRow = rows85.find((row) => row.kind === "resource" && row.resourceId === "disk-srv");
    expect(resourceRow).toMatchObject({ status: "green", section: "far" });
    const diskRow = rows85.find((row) => row.kind === "disk" && row.resourceId === "disk-srv");
    expect(diskRow).toMatchObject({ status: "yellow", section: "bad" });
    expect(diskRow?.label).toContain("85");
  });

  it("диски: корень 40 %, /mnt/backup 91 % → одна жёлтая строка с путём и жёлтый сервер", () => {
    const settings = makeSettings();
    const server = makeResource({ id: "multi-disk", name: "multi-disk", paidUntil: dayPlus(40) });
    const measurement = {
      ...makeMeasurement("multi-disk", "2026-11-18T09:59:00+03:00", 40),
      disks: [
        { mount: "/", totalGb: 120, freeGb: 72, percent: 40 },
        { mount: "/mnt/backup", totalGb: 100, freeGb: 9, percent: 91 },
      ],
    };
    const state = makeState({ resources: [server], measurements: [measurement] });

    expect(resourceStatus(server, state, settings, NOW)).toBe("yellow");
    const diskRows = rows(state, settings, NOW).filter((row) => row.kind === "disk");
    expect(diskRows).toHaveLength(1);
    expect(diskRows[0]).toMatchObject({
      id: "disk:multi-disk:/mnt/backup",
      status: "yellow",
      section: "bad",
      resourceId: "multi-disk",
    });
    expect(diskRows[0]?.label).toContain("/mnt/backup");
  });

  it("замер с disks:null не превращает прошлый диск в 0 % и не зеленеет сервер", () => {
    const settings = makeSettings();
    const server = makeResource({ id: "null-disk", name: "null-disk", paidUntil: dayPlus(40) });
    const known = {
      ...makeMeasurement("null-disk", "2026-11-18T09:58:00+03:00", 91),
      disks: [{ mount: "/", totalGb: 100, freeGb: 9, percent: 91 }],
    };
    const unknown = {
      ...makeMeasurement("null-disk", "2026-11-18T09:59:00+03:00", 0),
      disks: null,
    };
    const state = makeState({ resources: [server], measurements: [known, unknown] });

    expect(resourceStatus(server, state, settings, NOW)).toBe("yellow");
    const diskRows = rows(state, settings, NOW).filter((row) => row.kind === "disk");
    expect(diskRows).toHaveLength(1);
    expect(diskRows[0]).toMatchObject({
      id: "disk:null-disk",
      status: "yellow",
      section: "bad",
    });
    expect(diskRows[0]?.label).toContain("91");
  });

  it("замер с disks:null не теряет жёлтую строку некорневого диска /mnt/backup", () => {
    const settings = makeSettings();
    const server = makeResource({ id: "null-backup", name: "null-backup", paidUntil: dayPlus(40) });
    const known = {
      ...makeMeasurement("null-backup", "2026-11-18T09:58:00+03:00", 50),
      disks: [
        { mount: "/", totalGb: 120, freeGb: 60, percent: 50 },
        { mount: "/mnt/backup", totalGb: 100, freeGb: 9, percent: 91 },
      ],
    };
    const unknown = {
      ...makeMeasurement("null-backup", "2026-11-18T09:59:00+03:00", 50),
      disks: null,
    };
    const state = makeState({ resources: [server], measurements: [known, unknown] });

    expect(resourceStatus(server, state, settings, NOW)).toBe("yellow");
    const diskRows = rows(state, settings, NOW).filter((row) => row.kind === "disk");
    expect(diskRows).toHaveLength(1);
    expect(diskRows[0]).toMatchObject({
      id: "disk:null-backup:/mnt/backup",
      status: "yellow",
      section: "bad",
    });
    expect(diskRows[0]?.label).toContain("/mnt/backup");
    expect(diskRows[0]?.label).toContain("91");
  });

  it("диск с percent:null оставляет последнюю известную строку, а корень в том же замере обновляется", () => {
    const settings = makeSettings();
    const server = makeResource({ id: "partial-null", name: "partial-null", paidUntil: dayPlus(40) });
    const known = {
      ...makeMeasurement("partial-null", "2026-11-18T09:58:00+03:00", 50),
      disks: [
        { mount: "/", totalGb: 120, freeGb: 60, percent: 50 },
        { mount: "/mnt/backup", totalGb: 100, freeGb: 9, percent: 91 },
      ],
    };
    const withUnknownBackup = {
      ...makeMeasurement("partial-null", "2026-11-18T09:59:00+03:00", 90),
      disks: [
        { mount: "/", totalGb: 120, freeGb: 12, percent: 90 },
        { mount: "/mnt/backup", totalGb: null, freeGb: null, percent: null },
      ],
    };
    const state = makeState({
      resources: [server],
      measurements: [known, withUnknownBackup],
    });

    expect(resourceStatus(server, state, settings, NOW)).toBe("yellow");
    const diskRows = rows(state, settings, NOW).filter((row) => row.kind === "disk");
    expect(diskRows.map((row) => row.id).sort()).toEqual([
      "disk:partial-null",
      "disk:partial-null:/mnt/backup",
    ]);
    expect(diskRows.find((row) => row.id === "disk:partial-null:/mnt/backup")).toMatchObject({
      status: "yellow",
      section: "bad",
    });
    expect(diskRows.find((row) => row.id === "disk:partial-null:/mnt/backup")?.label).toContain("91");
    expect(diskRows.find((row) => row.id === "disk:partial-null")?.label).toContain("90");

    // Диск пропал из списка (размонтирован) — его строка уходит.
    const unmounted = {
      ...makeMeasurement("partial-null", "2026-11-18T09:59:30+03:00", 50),
      disks: [{ mount: "/", totalGb: 120, freeGb: 60, percent: 50 }],
    };
    const after = makeState({ resources: [server], measurements: [known, withUnknownBackup, unmounted] });
    expect(resourceStatus(server, after, settings, NOW)).toBe("green");
    expect(rows(after, settings, NOW).filter((row) => row.kind === "disk")).toEqual([]);
  });

  it("лимит 90 % жёлтый, 89,9 % зелёный; строка лимита своя", () => {
    const settings = makeSettings();
    const sub = makeResource({
      id: "sub-1",
      name: "sub-1",
      kind: "subscription",
      paidUntil: dayPlus(40),
    });
    const state90 = makeState({ resources: [sub], modelLimits: [makeLimit({ fraction: 0.9 })] });
    expect(resourceStatus(sub, state90, settings, NOW)).toBe("yellow");
    const rows90 = rows(state90, settings, NOW);
    expect(rows90.find((row) => row.kind === "resource")).toMatchObject({ status: "green" });
    const limitRow = rows90.find((row) => row.kind === "limit");
    expect(limitRow).toMatchObject({ status: "yellow", section: "bad" });
    expect(limitRow?.label).toContain("90");

    const state899 = makeState({
      resources: [sub],
      modelLimits: [makeLimit({ fraction: 0.899 })],
    });
    expect(resourceStatus(sub, state899, settings, NOW)).toBe("green");
    expect(rows(state899, settings, NOW).some((row) => row.kind === "limit")).toBe(false);
  });

  it("просроченный лимит модели (resetsAt в прошлом) не считается текущим", () => {
    const settings = makeSettings();
    const sub = makeResource({
      id: "sub-expired",
      name: "sub-expired",
      kind: "subscription",
      paidUntil: dayPlus(40),
    });
    const later = new Date("2026-11-18T20:00:00+03:00");
    const state = makeState({
      resources: [sub],
      modelLimits: [
        makeLimit({
          resourceId: "sub-expired",
          fraction: 0.95,
          measuredAt: "2026-11-18T10:00:00+03:00",
          resetsAt: "2026-11-18T14:00:00+03:00",
        }),
      ],
    });

    expect(resourceStatus(sub, state, settings, later)).toBe("green");
    expect(rows(state, settings, later).some((row) => row.kind === "limit")).toBe(false);
  });

  it("счёт в шапке считает строки, а не ресурсы", () => {
    const settings = makeSettings();
    const server = makeResource({ id: "double", name: "double", paidUntil: dayPlus(5) });
    const state = makeState({
      resources: [server],
      measurements: [makeMeasurement("double", "2026-11-18T09:59:00+03:00", 86)],
    });
    const list = rows(state, settings, NOW);
    expect(list.filter((row) => row.resourceId === "double")).toHaveLength(2);
    expect(counts(list)).toEqual({ red: 0, yellow: 2 });
  });
});

describe("contract/status: состояния строк", () => {
  it("ресурс без срока и замеров — none, а не green", () => {
    const settings = makeSettings();
    const resource = makeResource({ id: "empty", name: "empty", paidUntil: null });
    const state = makeState({ resources: [resource] });

    expect(resourceStatus(resource, state, settings, NOW)).toBe("none");
    const row = rows(state, settings, NOW).find((item) => item.resourceId === "empty");
    expect(row).toMatchObject({ section: "none", status: "none" });

    const fresh = makeState({
      resources: [resource],
      measurements: [makeMeasurement("empty", "2026-11-18T09:59:00+03:00", 10)],
    });
    expect(resourceStatus(resource, fresh, settings, NOW)).toBe("green");
    expect(rows(fresh, settings, NOW).find((item) => item.resourceId === "empty")).toMatchObject({
      section: "none",
      status: "green",
    });
  });

  it("сервер молчит 5 минут: обязательный красный, необязательный жёлтый", () => {
    const settings = makeSettings();
    const required = makeResource({ id: "req", name: "req", paidUntil: dayPlus(40) });
    const optional = makeResource({
      id: "opt",
      name: "opt",
      paidUntil: dayPlus(40),
      required: false,
    });
    const stale = "2026-11-18T09:54:00+03:00"; // 6 минут назад
    const state = makeState({
      resources: [required, optional],
      measurements: [makeMeasurement("req", stale, 10), makeMeasurement("opt", stale, 10)],
    });

    expect(resourceStatus(required, state, settings, NOW)).toBe("red");
    expect(resourceStatus(optional, state, settings, NOW)).toBe("yellow");
    const list = rows(state, settings, NOW);
    expect(list.find((row) => row.resourceId === "req")).toMatchObject({
      section: "bad",
      status: "red",
    });
    expect(list.find((row) => row.resourceId === "opt")).toMatchObject({
      section: "bad",
      status: "yellow",
    });

    const fresh = makeState({
      resources: [required],
      measurements: [makeMeasurement("req", "2026-11-18T09:58:00+03:00", 10)],
    });
    expect(resourceStatus(required, fresh, settings, NOW)).toBe("green");
  });

  it("молчание через полночь считается по длительности, а не по календарю", () => {
    const settings = makeSettings();
    const server = makeResource({ id: "midnight", name: "midnight", paidUntil: dayPlus(40) });
    const justAfterMidnight = new Date("2026-11-19T00:04:00+03:00");
    const state = makeState({
      resources: [server],
      measurements: [makeMeasurement("midnight", "2026-11-18T23:58:00+03:00", 10)],
    });

    expect(resourceStatus(server, state, settings, justAfterMidnight)).toBe("red");
    expect(
      rows(state, settings, justAfterMidnight).find((row) => row.kind === "resource")?.label,
    ).toBe("не отвечает");

    const longSilence = makeState({
      resources: [server],
      measurements: [makeMeasurement("midnight", "2026-11-17T09:00:00+03:00", 10)],
    });
    expect(
      rows(longSilence, settings, NOW).find((row) => row.kind === "resource")?.label,
    ).toBe("молчит 1 день");
  });

  it("копия: ручная жёлтая, упавшая красная, восстановленная зелёная", () => {
    const settings = makeSettings();
    const failed = makeResource({ id: "failed", name: "failed" });
    const manual = makeResource({ id: "manual", name: "manual" });
    const healthy = makeResource({ id: "healthy", name: "healthy" });
    const state = makeState({
      resources: [failed, manual, healthy],
      checks: [
        makeCheck({
          id: "c-failed",
          resourceId: "failed",
          lastSuccessAt: "2026-10-28T06:30:00+03:00",
          lastErrorAt: "2026-11-18T06:30:00+03:00",
        }),
        makeCheck({
          id: "c-manual",
          resourceId: "manual",
          manual: true,
          lastSuccessAt: "2026-11-09T06:30:00+03:00",
          lastErrorAt: null,
        }),
        makeCheck({
          id: "c-healthy",
          resourceId: "healthy",
          lastSuccessAt: "2026-11-18T06:30:00+03:00",
          lastErrorAt: "2026-11-17T06:30:00+03:00",
        }),
      ],
    });

    expect(resourceStatus(failed, state, settings, NOW)).toBe("red");
    expect(resourceStatus(manual, state, settings, NOW)).toBe("yellow");
    expect(resourceStatus(healthy, state, settings, NOW)).toBe("green");

    const list = rows(state, settings, NOW);
    expect(list.find((row) => row.id === "backup:c-failed")).toMatchObject({
      status: "red",
      section: "bad",
    });
    expect(list.find((row) => row.id === "backup:c-manual")).toMatchObject({
      status: "yellow",
      section: "bad",
    });
    expect(list.some((row) => row.id === "backup:c-healthy")).toBe(false);
  });

  it("сайт проверяется по siteUrl и краснеет только при открытом происшествии", () => {
    const settings = makeSettings();
    const site = makeResource({
      id: "site-1",
      name: "site-1",
      kind: "domain",
      siteUrl: "https://example.com",
      paidUntil: dayPlus(40),
    });
    const oneError = makeState({
      resources: [site],
      checks: [
        makeCheck({
          id: "site-check",
          kind: "site",
          target: "https://example.com",
          resourceId: null,
          lastSuccessAt: "2026-11-17T10:00:00+03:00",
          lastErrorAt: "2026-11-18T09:00:00+03:00",
        }),
      ],
    });
    // Ошибка новее успеха без открытого происшествия — ещё не красный.
    expect(resourceStatus(site, oneError, settings, NOW)).toBe("green");
    expect(rows(oneError, settings, NOW).some((row) => row.kind === "site")).toBe(false);

    const incidentOnly = makeState({
      resources: [site],
      incidents: [
        makeIncident({
          id: "site-inc",
          kind: "site",
          title: "сайт лёг",
          resourceId: "site-1",
        }),
      ],
    });
    expect(resourceStatus(site, incidentOnly, settings, NOW)).toBe("red");
    expect(rows(incidentOnly, settings, NOW).find((row) => row.kind === "site")).toMatchObject({
      status: "red",
      section: "bad",
      name: "site-1",
      resourceId: "site-1",
    });
  });

  it("упавшая unit-проверка красит сервер красным", () => {
    const settings = makeSettings();
    const srv = makeResource({ id: "unit-srv", name: "unit-srv" });
    const state = makeState({
      resources: [srv],
      checks: [
        makeCheck({
          id: "unit-c",
          kind: "unit",
          target: "очередь",
          resourceId: "unit-srv",
          lastSuccessAt: "2026-11-18T06:00:00+03:00",
          lastErrorAt: "2026-11-18T09:00:00+03:00",
        }),
      ],
    });
    expect(resourceStatus(srv, state, settings, NOW)).toBe("red");
    const row = rows(state, settings, NOW).find((item) => item.id === "resource:unit-srv");
    expect(row).toMatchObject({ status: "red", label: "служба не работает" });
  });

  it("домен желтеет только после трёх неудач подряд, одна осечка whois не тревожит", () => {
    const settings = makeSettings();
    const domain = makeResource({
      id: "dom-check",
      name: "taskless.ru",
      kind: "domain",
      siteUrl: "https://taskless.ru",
      paidUntil: dayPlus(40),
    });
    const failedTimes = (consecutiveFailures: number) =>
      makeState({
        resources: [domain],
        checks: [
          makeCheck({
            id: "domain-check",
            kind: "domain",
            target: "taskless.ru",
            resourceId: "dom-check",
            lastSuccessAt: "2026-11-15T10:00:00+03:00",
            lastErrorAt: "2026-11-18T09:00:00+03:00",
            lastError: "whois: срок не найден в ответе",
            consecutiveFailures,
          }),
        ],
      });
    expect(resourceStatus(domain, failedTimes(2), settings, NOW)).toBe("green");
    expect(rows(failedTimes(2), settings, NOW).some((row) => row.kind === "domain")).toBe(false);

    const failed = failedTimes(3);
    expect(resourceStatus(domain, failed, settings, NOW)).toBe("yellow");
    expect(rows(failed, settings, NOW).find((row) => row.kind === "domain")).toMatchObject({
      id: "domain:domain-check",
      status: "yellow",
      section: "bad",
      name: "taskless.ru",
      resourceId: "dom-check",
      label: "домен не проверен",
    });

    const healthy = makeState({
      resources: [domain],
      checks: [
        makeCheck({
          id: "domain-check",
          kind: "domain",
          target: "taskless.ru",
          resourceId: "dom-check",
          lastSuccessAt: "2026-11-18T09:00:00+03:00",
          lastErrorAt: null,
        }),
      ],
    });
    expect(resourceStatus(domain, healthy, settings, NOW)).toBe("green");
    expect(rows(healthy, settings, NOW).some((row) => row.kind === "domain")).toBe(false);
  });

  it("копия и соединение по-прежнему краснеют после одной ошибки новее успеха", () => {
    const settings = makeSettings();
    const backup = makeResource({ id: "backup-res", name: "backup-res", paidUntil: dayPlus(40) });
    const connection = makeResource({
      id: "conn-res",
      name: "conn-res",
      paidUntil: dayPlus(40),
    });
    const state = makeState({
      resources: [backup, connection],
      checks: [
        makeCheck({
          id: "backup-check",
          kind: "backup",
          target: "Копия",
          resourceId: "backup-res",
          lastSuccessAt: "2026-11-17T10:00:00+03:00",
          lastErrorAt: "2026-11-18T09:00:00+03:00",
        }),
        makeCheck({
          id: "conn-check",
          kind: "connection",
          target: "База",
          resourceId: "conn-res",
          lastSuccessAt: "2026-11-17T10:00:00+03:00",
          lastErrorAt: "2026-11-18T09:00:00+03:00",
        }),
      ],
    });

    expect(resourceStatus(backup, state, settings, NOW)).toBe("red");
    expect(resourceStatus(connection, state, settings, NOW)).toBe("red");
    expect(
      rows(state, settings, NOW).find((row) => row.id === "backup:backup-check"),
    ).toMatchObject({ status: "red", section: "bad" });
  });

  it("сертификат: строка только при остатке меньше 14 дней; после срока красная", () => {
    const settings = makeSettings();
    const site = makeResource({
      id: "cert-site",
      name: "cert-site",
      kind: "domain",
      siteUrl: "https://example.com",
      paidUntil: dayPlus(40),
    });
    const withCertificate = (certificateExpiresAt: string): PultState =>
      makeState({
        resources: [site],
        checks: [
          makeCheck({
            id: "site-cert-check",
            kind: "site",
            target: "https://example.com",
            resourceId: "cert-site",
            lastSuccessAt: "2026-11-18T09:00:00+03:00",
            lastErrorAt: null,
            certificateExpiresAt,
          }),
        ],
      });

    const exactly14 = new Date(NOW.getTime() + 14 * 86_400_000).toISOString();
    expect(resourceStatus(site, withCertificate(exactly14), settings, NOW)).toBe("green");
    expect(rows(withCertificate(exactly14), settings, NOW).some((row) => row.kind === "certificate")).toBe(
      false,
    );

    const in10Days = new Date(NOW.getTime() + 10 * 86_400_000).toISOString();
    const nearState = withCertificate(in10Days);
    expect(resourceStatus(site, nearState, settings, NOW)).toBe("yellow");
    expect(rows(nearState, settings, NOW).find((row) => row.kind === "certificate")).toMatchObject({
      status: "yellow",
      section: "bad",
      name: "cert-site",
      resourceId: "cert-site",
    });

    const expired = new Date(NOW.getTime() - 1000).toISOString();
    const expiredState = withCertificate(expired);
    expect(resourceStatus(site, expiredState, settings, NOW)).toBe("red");
    expect(
      rows(expiredState, settings, NOW).find((row) => row.kind === "certificate"),
    ).toMatchObject({ status: "red", section: "bad" });
  });

  it("происшествие вида server красит сервер, необязательный — жёлтым", () => {
    const settings = makeSettings();
    const required = makeResource({ id: "req-inc", name: "req-inc" });
    const optional = makeResource({ id: "opt-inc", name: "opt-inc", required: false });
    const state = makeState({
      resources: [required, optional],
      incidents: [
        makeIncident({ id: "i-req", kind: "server", resourceId: "req-inc" }),
        makeIncident({ id: "i-opt", kind: "server", resourceId: "opt-inc" }),
      ],
    });
    expect(resourceStatus(required, state, settings, NOW)).toBe("red");
    expect(resourceStatus(optional, state, settings, NOW)).toBe("yellow");
    const list = rows(state, settings, NOW);
    expect(list.find((row) => row.resourceId === "req-inc")).toMatchObject({
      status: "red",
      section: "bad",
      label: "не отвечает",
    });
    expect(list.find((row) => row.resourceId === "opt-inc")).toMatchObject({
      status: "yellow",
      section: "bad",
    });
  });

  it("разделы строк: оплатить, без срока, дальше месяца; чужие скрываются", () => {
    const settings = makeSettings();
    const overdue = makeResource({ id: "overdue", name: "overdue", paidUntil: dayPlus(-1) });
    const soon = makeResource({ id: "soon", name: "soon", paidUntil: dayPlus(5) });
    const later = makeResource({ id: "later", name: "later", paidUntil: dayPlus(20) });
    const far = makeResource({ id: "far", name: "far", paidUntil: dayPlus(60) });
    const noDue = makeResource({ id: "no-due", name: "no-due", paidUntil: null });
    const foreign = makeResource({
      id: "foreign",
      name: "foreign",
      paidUntil: dayPlus(3),
      ownership: "other",
    });
    const state = makeState({ resources: [overdue, soon, later, far, noDue, foreign] });

    const withForeign = rows(state, settings, NOW);
    expect(withForeign.find((row) => row.resourceId === "overdue")?.section).toBe("bad");
    expect(withForeign.find((row) => row.resourceId === "soon")?.section).toBe("pay");
    expect(withForeign.find((row) => row.resourceId === "later")).toMatchObject({
      section: "pay",
      status: "green",
    });
    expect(withForeign.find((row) => row.resourceId === "far")?.section).toBe("far");
    expect(withForeign.find((row) => row.resourceId === "no-due")?.section).toBe("none");
    expect(withForeign.some((row) => row.resourceId === "foreign")).toBe(true);
    expect(counts(withForeign)).toEqual({ red: 1, yellow: 2 });

    const ownOnly = rows(state, makeSettings({ showForeign: false }), NOW);
    expect(ownOnly.some((row) => row.resourceId === "foreign")).toBe(false);
    expect(counts(ownOnly)).toEqual({ red: 1, yellow: 1 });

    const soonRow = withForeign.find((row) => row.resourceId === "soon");
    expect(soonRow?.due).toBe(dayPlus(5));
    expect(soonRow?.dueLabel).toBe("через 5 дней");
    expect(soonRow?.dateLabel).toBe("23 ноября, понедельник");

    const empty = rows(makeState({ resources: [] }), settings, NOW);
    expect(empty).toEqual([]);
    expect(counts(empty)).toEqual({ red: 0, yellow: 0 });
  });
});

describe("contract/status: проекты", () => {
  it("projectStatus берёт худший из ресурсов проекта", () => {
    const settings = makeSettings();
    const green = makeResource({
      id: "p-green",
      name: "p-green",
      paidUntil: dayPlus(40),
      projectIds: ["p", "q"],
    });
    const yellow = makeResource({
      id: "p-yellow",
      name: "p-yellow",
      paidUntil: dayPlus(3),
      projectIds: ["p"],
    });
    const red = makeResource({
      id: "p-red",
      name: "p-red",
      paidUntil: dayPlus(-2),
      projectIds: ["p"],
    });
    const none = makeResource({
      id: "p-none",
      name: "p-none",
      paidUntil: null,
      projectIds: ["q"],
    });

    expect(
      projectStatus("p", makeState({ resources: [green, yellow] }), settings, NOW),
    ).toBe("yellow");
    expect(
      projectStatus("p", makeState({ resources: [green, yellow, red] }), settings, NOW),
    ).toBe("red");
    expect(
      projectStatus("q", makeState({ resources: [green, none] }), settings, NOW),
    ).toBe("green");
    expect(
      projectStatus("q", makeState({ resources: [none] }), settings, NOW),
    ).toBe("none");
    expect(projectStatus("missing", makeState({ resources: [green] }), settings, NOW)).toBe("none");
  });

  it("projectStatus учитывает диск и чужие ресурсы по showForeign", () => {
    const settings = makeSettings();
    const server = makeResource({
      id: "p-server",
      name: "p-server",
      paidUntil: dayPlus(40),
      projectIds: ["p"],
    });
    const foreign = makeResource({
      id: "p-foreign",
      name: "p-foreign",
      paidUntil: dayPlus(-1),
      ownership: "other",
      projectIds: ["p"],
    });
    const state = makeState({
      resources: [server, foreign],
      measurements: [makeMeasurement("p-server", "2026-11-18T09:59:00+03:00", 86)],
    });
    expect(projectStatus("p", state, settings, NOW)).toBe("red");
    expect(projectStatus("p", state, makeSettings({ showForeign: false }), NOW)).toBe("yellow");
  });
});
