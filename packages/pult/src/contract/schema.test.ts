import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  checkSchema,
  incidentSchema,
  isAiSubscription,
  isoDateTime,
  measurementSchema,
  modelLimitSchema,
  projectSchema,
  resourceSchema,
  settingsSchema,
  unknownable,
} from "./schema.js";

describe("contract/schema", () => {
  const resource = {
    id: "firstvds-main",
    kind: "server" as const,
    name: "firstvds-main",
    hoster: "FirstVDS",
    location: "Москва",
    consoleUrl: "https://panel.example.com/server/1",
    siteUrl: "https://smurov.com",
    price: 2989,
    currency: "RUB" as const,
    period: "month" as const,
    paidUntil: "2026-11-21",
    paymentDay: 21,
    payment: "auto" as const,
    ownership: "own" as const,
    projectIds: ["ansamblist", "proxyness"],
    breaksWithout: "Ансамблист, управление Proxyness",
    note: "17 контейнеров",
  };

  it("валидный ресурс разбирается целиком, required по умолчанию true", () => {
    const parsed = resourceSchema.parse(resource);
    expect(parsed.id).toBe("firstvds-main");
    expect(parsed.projectIds).toEqual(["ansamblist", "proxyness"]);
    expect(parsed.required).toBe(true);
    expect(parsed.siteUrl).toBe("https://smurov.com");
  });

  it("необязательный ресурс можно пометить required: false", () => {
    expect(resourceSchema.parse({ ...resource, required: false }).required).toBe(false);
  });

  it("цена, срок и период допускают только null как «неизвестно»", () => {
    const parsed = resourceSchema.parse({
      ...resource,
      price: null,
      currency: null,
      period: null,
      paidUntil: null,
    });
    expect(parsed.price).toBeNull();
    expect(parsed.period).toBeNull();
    expect(parsed.paidUntil).toBeNull();

    expect(
      resourceSchema.safeParse({ ...resource, price: "unknown" }).success,
      "строка unknown больше не обозначает неизвестность",
    ).toBe(false);
    expect(resourceSchema.safeParse({ ...resource, paidUntil: "unknown" }).success).toBe(false);
  });

  it("не принимает отрицательную цену, кривую дату и чужой вид", () => {
    expect(resourceSchema.safeParse({ ...resource, price: -1 }).success).toBe(false);
    expect(resourceSchema.safeParse({ ...resource, paidUntil: "21.11.2026" }).success).toBe(false);
    expect(resourceSchema.safeParse({ ...resource, kind: "planet" }).success).toBe(false);
    expect(resourceSchema.safeParse({ ...resource, name: "" }).success).toBe(false);
  });

  it("не принимает несуществующие календарные даты, а високосный февраль принимает", () => {
    for (const paidUntil of ["2026-02-31", "2026-13-45", "2026-04-31", "2026-02-29", "2026-00-10"]) {
      expect(resourceSchema.safeParse({ ...resource, paidUntil }).success, paidUntil).toBe(false);
    }
    expect(resourceSchema.safeParse({ ...resource, paidUntil: "2028-02-29" }).success).toBe(true);
  });

  it("isoDateTime: принимает валидные смещения (в том числе без двоеточия) и отклоняет непарсящиеся", () => {
    for (const value of [
      "2026-11-18T10:00:00Z",
      "2026-11-18T13:30:00+03:00",
      "2026-11-18T13:30:00+0300",
      "2026-11-18T05:30:00-0500",
    ]) {
      expect(isoDateTime.safeParse(value).success, value).toBe(true);
    }
    for (const value of [
      "2026-11-18T13:30:00+2400",
      "2026-11-18T13:30:00+0360",
      "2026-11-18T13:30:00-2500",
      "2026-11-18T13:30:00+9999",
      "вчера",
    ]) {
      expect(isoDateTime.safeParse(value).success, value).toBe(false);
    }
  });

  it("неизвестный период не принимает произвольную строку", () => {
    expect(resourceSchema.safeParse({ ...resource, period: "week" }).success).toBe(false);
    expect(resourceSchema.safeParse({ ...resource, period: "none" }).success).toBe(true);
  });

  it("баланс: остаток, расход в день и время замера", () => {
    const parsed = resourceSchema.parse({
      ...resource,
      kind: "balance",
      balance: { amount: 4450, dailySpend: 635.7, recordedAt: "2026-11-18T10:00:00+03:00" },
    });
    expect(parsed.balance?.amount).toBe(4450);
    expect(parsed.balance?.recordedAt).toBe("2026-11-18T10:00:00+03:00");
    expect(
      resourceSchema.safeParse({
        ...resource,
        balance: { amount: -1, dailySpend: 1, recordedAt: "2026-11-18T10:00:00Z" },
      }).success,
    ).toBe(false);
    expect(
      resourceSchema.safeParse({
        ...resource,
        balance: { amount: 1, dailySpend: 1, recordedAt: "вчера" },
      }).success,
    ).toBe(false);
  });

  it("баланс: источник timeweb и неизвестный расход допускаются, чужой источник — нет", () => {
    const parsed = resourceSchema.parse({
      ...resource,
      kind: "balance",
      balance: {
        amount: 100,
        dailySpend: null,
        recordedAt: "2026-11-18T10:00:00+03:00",
        source: "timeweb",
      },
    });
    expect(parsed.balance?.dailySpend).toBeNull();
    expect(parsed.balance?.source).toBe("timeweb");
    expect(
      resourceSchema.safeParse({
        ...resource,
        balance: {
          amount: 100,
          dailySpend: 1,
          recordedAt: "2026-11-18T10:00:00Z",
          source: "чутьё",
        },
      }).success,
    ).toBe(false);
  });

  it("подписка хранит quotaAccount", () => {
    const parsed = resourceSchema.parse({
      ...resource,
      kind: "subscription",
      quotaAccount: "claude-max-20x",
    });
    expect(parsed.quotaAccount).toBe("claude-max-20x");
    expect(resourceSchema.safeParse({ ...resource, quotaAccount: "" }).success).toBe(false);
  });

  it("проект: имя, порядок и id", () => {
    expect(projectSchema.parse({ id: "tl", name: "Taskless", order: 1 }).order).toBe(1);
    expect(projectSchema.safeParse({ id: "tl", name: "Taskless", order: -1 }).success).toBe(false);
  });

  it("замер сервера: проценты и память в границах", () => {
    const parsed = measurementSchema.parse({
      id: "m1",
      resourceId: "firstvds-main",
      measuredAt: "2026-11-18T10:00:00Z",
      cpuPercent: 4,
      memoryUsedGb: 5.7,
      memoryTotalGb: 11.6,
      diskPercent: 86,
      containers: 17,
      startedAt: "2026-11-16T21:28:00+03:00",
      rebootPending: false,
    });
    expect(parsed.diskPercent).toBe(86);
    expect(parsed.cpuCount).toBeUndefined();
    expect(parsed.diskTotalGb).toBeUndefined();
    expect(parsed.diskFreeGb).toBeUndefined();
    expect(
      measurementSchema.parse({
        ...parsed,
        cpuCount: 8,
        diskTotalGb: 120,
        diskFreeGb: 17,
      }),
    ).toMatchObject({ cpuCount: 8, diskTotalGb: 120, diskFreeGb: 17 });
    expect(
      measurementSchema.parse({
        ...parsed,
        cpuCount: null,
        diskTotalGb: null,
        diskFreeGb: null,
      }),
    ).toMatchObject({ cpuCount: null, diskTotalGb: null, diskFreeGb: null });
    expect(measurementSchema.safeParse({ ...parsed, cpuCount: 0 }).success).toBe(false);
    expect(measurementSchema.safeParse({ ...parsed, diskTotalGb: 0 }).success).toBe(false);
    expect(measurementSchema.safeParse({ ...parsed, diskFreeGb: -1 }).success).toBe(false);
    expect(
      measurementSchema.parse({
        ...parsed,
        failedServices: ["broken.service"],
      }).failedServices,
    ).toEqual(["broken.service"]);
    expect(
      measurementSchema.safeParse({
        ...parsed,
        diskPercent: 101,
      }).success,
    ).toBe(false);
    expect(
      measurementSchema.safeParse({
        ...parsed,
        memoryTotalGb: 0,
      }).success,
    ).toBe(false);
  });

  it("проверка: сайт, копия или соединение; копия по умолчанию не ручная", () => {
    const parsed = checkSchema.parse({
      id: "c1",
      kind: "backup",
      target: "Вторая копия Taskless",
      resourceId: "firstvds-main",
      lastSuccessAt: "2026-10-28T06:30:00Z",
      lastErrorAt: "2026-11-18T06:30:00Z",
      lastError: "pg_dump: connection refused",
    });
    expect(parsed.kind).toBe("backup");
    expect(parsed.manual).toBe(false);
    expect(checkSchema.parse({ ...parsed, kind: "unit" }).kind).toBe("unit");
    expect(checkSchema.parse({ ...parsed, manual: true }).manual).toBe(true);
    expect(checkSchema.parse({ ...parsed, kind: "domain" }).kind).toBe("domain");
    expect(checkSchema.safeParse({ ...parsed, kind: "sms" }).success).toBe(false);
    const site = checkSchema.parse({
      ...parsed,
      kind: "site",
      certificateExpiresAt: "2027-01-05T10:00:00Z",
      consecutiveFailures: 2,
      checkedAt: "2026-12-26T10:00:00Z",
    });
    expect(site.certificateExpiresAt).toBe("2027-01-05T10:00:00Z");
    expect(site.consecutiveFailures).toBe(2);
    expect(site.checkedAt).toBe("2026-12-26T10:00:00Z");
    expect(checkSchema.safeParse({ ...parsed, consecutiveFailures: -1 }).success).toBe(false);
  });

  it("лимит модели: ресурс, окно, доля 0..1, сброс и замер", () => {
    const parsed = modelLimitSchema.parse({
      resourceId: "claude-max-20x",
      window: "5 часов",
      fraction: 0.9,
      resetsAt: "2026-11-18T14:30:00+03:00",
      measuredAt: "2026-11-18T10:00:00+03:00",
    });
    expect(parsed.fraction).toBe(0.9);
    expect(modelLimitSchema.parse({ ...parsed, resetsAt: null }).resetsAt).toBeNull();
    expect(modelLimitSchema.safeParse({ ...parsed, fraction: -0.01 }).success).toBe(false);
    expect(modelLimitSchema.safeParse({ ...parsed, fraction: 1.01 }).success).toBe(false);
    expect(modelLimitSchema.safeParse({ ...parsed, window: "" }).success).toBe(false);
  });

  it("происшествие: вид, что, у чего, с какого и по какое время", () => {
    const parsed = incidentSchema.parse({
      id: "i1",
      kind: "server",
      title: "firstvds-main не отвечал 13 часов",
      resourceId: "firstvds-main",
      startedAt: "2026-11-16T08:28:00+03:00",
      endedAt: "2026-11-16T21:28:00+03:00",
    });
    expect(parsed.kind).toBe("server");
    expect(parsed.endedAt).toBe("2026-11-16T21:28:00+03:00");
    expect(incidentSchema.parse({ ...parsed, endedAt: null }).endedAt).toBeNull();
    expect(incidentSchema.safeParse({ ...parsed, kind: "planet" }).success).toBe(false);
    expect(incidentSchema.safeParse({ ...parsed, kind: undefined }).success).toBe(false);
  });

  it("настройки: без ownerSub и темы, пороги целые от 1, восемь видов тревог; память включена, процессор выключен", () => {
    const parsed = settingsSchema.parse({});
    expect(parsed.thresholds).toEqual({ serverDays: 7, domainDays: 30, otherDays: 3 });
    expect(parsed.alerts).toEqual({
      payment: true,
      server: true,
      site: true,
      backup: true,
      disk: true,
      modelLimit: true,
      memory: true,
      cpu: false,
    });
    expect(parsed.showForeign).toBe(true);
    expect(parsed.locale).toBeNull();
    expect("ownerSub" in parsed).toBe(false);
    expect("theme" in parsed).toBe(false);

    expect(settingsSchema.parse({ locale: "ru" }).locale).toBe("ru");
    expect(settingsSchema.parse({ locale: "en" }).locale).toBe("en");
    expect(settingsSchema.parse({ locale: null }).locale).toBeNull();
    for (const locale of ["de", "ru-RU", 1, true]) {
      expect(settingsSchema.safeParse({ locale }).success, String(locale)).toBe(false);
    }

    const off = settingsSchema.parse({
      thresholds: { serverDays: 10, domainDays: 14, otherDays: 2 },
      alerts: { payment: false, disk: false },
    });
    expect(off.thresholds.serverDays).toBe(10);
    expect(off.alerts.payment).toBe(false);
    expect(off.alerts.backup).toBe(true);

    // Старые сохранённые настройки без memory/cpu читаются, новые виды получают умолчания.
    const oldAlerts = settingsSchema.parse({
      alerts: { payment: false, server: true, site: true, backup: true, disk: true, modelLimit: true },
    } as Record<string, unknown>);
    expect(oldAlerts.alerts.memory).toBe(true);
    expect(oldAlerts.alerts.cpu).toBe(false);
    expect(oldAlerts.alerts.payment).toBe(false);

    // Старые поля отбрасываются, а не ломают разбор.
    const legacy = settingsSchema.parse({ ownerSub: "sub-123", theme: "dark" } as Record<string, unknown>);
    expect("ownerSub" in legacy).toBe(false);
    expect("theme" in legacy).toBe(false);

    for (const serverDays of [0, -1, 1.5, Number.NaN]) {
      expect(settingsSchema.safeParse({ thresholds: { serverDays } }).success, String(serverDays)).toBe(false);
    }
    expect(settingsSchema.safeParse({ thresholds: { domainDays: 1, otherDays: 1 } }).success).toBe(true);
  });

  it("unknownable: значение или null, без строки unknown", () => {
    const schema = unknownable(z.number().int());
    expect(schema.parse(5)).toBe(5);
    expect(schema.parse(null)).toBeNull();
    expect(schema.safeParse("unknown").success).toBe(false);
    expect(schema.safeParse("5").success).toBe(false);
  });

  it("подписка на ИИ: isAi nullable, старые записи читаются как null, название решает только при null", () => {
    const subscription = {
      ...resource,
      kind: "subscription" as const,
      name: "Claude Max 20x",
    };
    expect(resourceSchema.parse(subscription).isAi).toBeNull();
    expect(resourceSchema.parse({ ...subscription, isAi: true }).isAi).toBe(true);
    expect(resourceSchema.parse({ ...subscription, isAi: false }).isAi).toBe(false);
    expect(resourceSchema.parse({ ...subscription, isAi: null }).isAi).toBeNull();
    expect(resourceSchema.safeParse({ ...subscription, isAi: "yes" }).success).toBe(false);

    for (const name of [
      "Claude Max 20x",
      "chatgpt plus",
      "OpenAI API",
      "Gemini Pro",
      "Grok",
      "SuperGrok Heavy",
      "Kimi Code",
      "GLM для кода",
      "GitHub Copilot",
      "Cursor Pro",
      "Midjourney",
    ]) {
      expect(
        isAiSubscription({ kind: "subscription", name, isAi: null }),
        name,
      ).toBe(true);
    }
    expect(isAiSubscription({ kind: "subscription", name: "Figma", isAi: null })).toBe(false);
    expect(isAiSubscription({ kind: "subscription", name: "Claude Max 20x", isAi: false })).toBe(false);
    expect(isAiSubscription({ kind: "subscription", name: "Figma", isAi: true })).toBe(true);
    expect(isAiSubscription({ kind: "server", name: "Claude Max 20x", isAi: true })).toBe(false);
  });
});
