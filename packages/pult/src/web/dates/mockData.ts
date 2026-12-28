// TAS-1353: данные кадров макета «Пульта» (18 ноября 2026, 10:00 МСК; плохой
// день — 16 ноября) в форме ответа /api/state. Только для тестов, браузерной
// проверки и снимков рядом с кадрами; в прод-сборку не импортируется.
import {
  checkSchema,
  incidentSchema,
  measurementSchema,
  projectSchema,
  resourceSchema,
  settingsSchema,
  type Check,
  type Incident,
  type Measurement,
  type Project,
  type Resource,
  type Settings,
} from "../../contract/index";
import type { PultStateResponse } from "../state";

export type MockKind = "day" | "quiet" | "bad" | "many" | "empty";

const DAY_MS = 86_400_000;

function dayNumber(month: number, day: number, year = 2026): number {
  return Date.UTC(year, month - 1, day) / DAY_MS;
}

function isoDate(day: number): string {
  return new Date(day * DAY_MS).toISOString().slice(0, 10);
}

const NOW_DAY = "2026-11-18T07:00:00.000Z";
const NOW_BAD = "2026-11-16T07:00:00.000Z";

const PROJECTS: Project[] = [
  { id: "roy", name: "Рой", order: 0 },
  { id: "ag", name: "Личные агенты", order: 1 },
  { id: "px", name: "Proxyness", order: 2 },
  { id: "tl", name: "Taskless", order: 3 },
  { id: "ans", name: "Ансамблист", order: 4 },
  { id: "site", name: "Сайт и Tacet", order: 5 },
  { id: "alex", name: "AlexGPT", order: 6 },
].map((project) => projectSchema.parse(project));

type BaseSpec = {
  id: string;
  kind: Resource["kind"];
  hoster?: string;
  price?: number | null;
  currency?: Resource["currency"];
  period?: Resource["period"];
  due?: number | null;
  ownership?: Resource["ownership"];
  projects?: string[];
  breaks?: string;
  required?: boolean;
  note?: string;
  disk?: number;
  cpu?: number;
  mem?: [number, number];
  containers?: number;
  reboot?: boolean;
  silentAt?: string;
  year?: boolean;
};

const BASE: BaseSpec[] = [
  {
    id: "firstvds-main",
    kind: "server",
    hoster: "FirstVDS, Москва",
    price: 2989,
    currency: "RUB",
    period: "month",
    due: dayNumber(11, 21),
    projects: ["ans", "px", "site", "alex"],
    breaks: "Ансамблист\nУправление Proxyness\nsmurov.com\nTacet",
    note: "Ещё здесь ночная копия AlexGPT.",
    disk: 86,
    cpu: 4,
    mem: [5.7, 11.6],
    containers: 17,
  },
  {
    id: "ci-runners",
    kind: "server",
    hoster: "FirstVDS, Москва",
    price: 5400,
    currency: "RUB",
    period: "month",
    due: dayNumber(11, 29),
    projects: ["tl", "ans"],
    breaks: "Сборка и выкатка Taskless\nСборка и выкатка Ансамблиста",
    disk: 55,
    cpu: 1,
    mem: [2, 31.2],
    containers: 6,
    reboot: true,
  },
  {
    id: "swarm-box",
    kind: "server",
    hoster: "Hostkey, Амстердам",
    price: 24640,
    currency: "RUB",
    period: "month",
    due: dayNumber(12, 11),
    projects: ["roy"],
    breaks: "Рой ИИ-агентов",
    disk: 8,
    cpu: 50,
    mem: [31.2, 251.5],
  },
  {
    id: "taskless-next",
    kind: "server",
    hoster: "EdgeCenter, Москва",
    price: null,
    currency: null,
    period: "month",
    due: null,
    projects: ["tl"],
    breaks: "Taskless",
    note: "Платит другая компания",
    disk: 32,
    cpu: 2,
    mem: [11.9, 31.3],
    reboot: true,
  },
  {
    id: "proxyness-aeza",
    kind: "server",
    hoster: "Aeza, Амстердам",
    price: 5,
    currency: "EUR",
    period: "month",
    due: dayNumber(12, 2),
    projects: ["px"],
    breaks: "Выход Proxyness",
    disk: 29,
    cpu: 1,
    mem: [0.6, 1.9],
  },
  {
    id: "proxyness-zrh",
    kind: "server",
    hoster: "RUVDS, Цюрих",
    price: null,
    currency: null,
    period: "month",
    due: dayNumber(11, 27),
    projects: ["px"],
    breaks: "Выход Proxyness",
    disk: 16,
    cpu: 1,
    mem: [0.7, 1.9],
  },
  {
    id: "proxyness-ee",
    kind: "server",
    hoster: "FastVPS, Таллин",
    price: 6,
    currency: "EUR",
    period: "month",
    due: dayNumber(12, 12),
    projects: ["ag", "px", "tl"],
    breaks: "Общий вход к моделям Claude\nВыход Proxyness\nВыход Taskless наружу",
    disk: 30,
    cpu: 1,
    mem: [0.7, 2],
  },
  {
    id: "Hunt-gaming-laptop",
    kind: "server",
    hoster: "Ноутбук дома",
    price: null,
    currency: null,
    period: "none",
    due: null,
    projects: ["roy"],
    breaks: "Часть роя",
    required: false,
    silentAt: "2026-11-11T07:00:00.000Z",
    disk: 10,
    cpu: 0,
    mem: [0.2, 1],
  },
  {
    id: "taskless-old",
    kind: "server",
    hoster: "Хостер неизвестен",
    price: null,
    currency: null,
    period: "month",
    due: null,
    projects: ["tl"],
    breaks: "Проброс на новый Taskless",
    note: "Данных нет, сборщик не стоит.",
  },
  {
    id: "alexgpt-prod",
    kind: "server",
    hoster: "Timeweb Cloud, Москва",
    price: null,
    currency: null,
    period: "month",
    due: null,
    ownership: "other",
    projects: ["alex"],
    breaks: "AlexGPT, прод и стенд",
    disk: 21,
    cpu: 1,
    mem: [1.7, 7.8],
    reboot: true,
  },
  {
    id: "ansamblist.ru",
    kind: "domain",
    hoster: "REG.RU",
    price: null,
    currency: null,
    period: "year",
    due: dayNumber(5, 13, 2027),
    projects: ["ans"],
    breaks: "Ансамблист",
  },
  {
    id: "taskless.ru",
    kind: "domain",
    hoster: "RU-CENTER",
    price: null,
    currency: null,
    period: "year",
    due: dayNumber(5, 21, 2027),
    projects: ["tl"],
    breaks: "Taskless",
  },
  {
    id: "alex-gpt.com",
    kind: "domain",
    hoster: "PDR",
    price: null,
    currency: null,
    period: "year",
    due: dayNumber(10, 19, 2027),
    ownership: "other",
    projects: ["alex"],
    breaks: "AlexGPT",
  },
  {
    id: "smurov.com",
    kind: "domain",
    hoster: "RU-CENTER",
    price: null,
    currency: null,
    period: "year",
    due: dayNumber(12, 11, 2027),
    projects: ["ag", "px", "site"],
    breaks: "smurov.com\nTacet\nProxyness\nЛичные агенты",
  },
  {
    id: "Claude Max 20x",
    kind: "subscription",
    hoster: "Подписка",
    price: 200,
    currency: "USD",
    period: "month",
    due: dayNumber(11, 24),
    projects: ["ag"],
    breaks: "Личные агенты",
  },
  {
    id: "Claude Max 5x",
    kind: "subscription",
    hoster: "Подписка",
    price: 100,
    currency: "USD",
    period: "month",
    due: dayNumber(12, 6),
    projects: ["ag"],
    breaks: "Личные агенты",
  },
  {
    id: "Kimi Code",
    kind: "subscription",
    hoster: "Подписка",
    price: null,
    currency: null,
    period: "month",
    due: dayNumber(12, 3),
    projects: ["roy"],
    breaks: "Рой",
  },
  {
    id: "SuperGrok Heavy",
    kind: "subscription",
    hoster: "Подписка",
    price: null,
    currency: null,
    period: "month",
    due: dayNumber(11, 30),
    projects: ["roy"],
    breaks: "Рой",
  },
  {
    id: "GLM для кода",
    kind: "subscription",
    hoster: "Подписка",
    price: null,
    currency: null,
    period: "month",
    due: null,
    projects: [],
  },
  {
    id: "Timeweb Cloud",
    kind: "balance",
    hoster: "Баланс",
    price: null,
    currency: null,
    period: "none",
    due: dayNumber(11, 25),
    ownership: "other",
    projects: ["alex"],
    breaks: "AlexGPT, прод и стенд",
  },
  {
    id: "Ключ Anthropic",
    kind: "balance",
    hoster: "Баланс",
    price: null,
    currency: null,
    period: "none",
    due: dayNumber(12, 7),
    projects: ["tl"],
    breaks: "Модели в Taskless",
  },
  {
    id: "Deepgram",
    kind: "balance",
    hoster: "Баланс",
    price: null,
    currency: null,
    period: "none",
    due: dayNumber(3, 18, 2027),
    projects: [],
    breaks: "Распознавание речи",
  },
];

// Придумано только для кадра «много ресурсов».
const MORE: Array<[string, Resource["kind"], number | null, number | null, Resource["currency"], boolean]> = [
  ["proxyness-fi", "server", dayNumber(11, 26), 4, "EUR", false],
  ["proxyness-pl", "server", dayNumber(12, 4), 5, "EUR", false],
  ["ansamblist-stage", "server", dayNumber(12, 1), 1290, "RUB", false],
  ["backup-store", "server", dayNumber(12, 14), 890, "RUB", false],
  ["mail-box", "server", dayNumber(12, 14), 640, "RUB", false],
  ["Figma", "subscription", dayNumber(11, 22), 20, "USD", false],
  ["GitHub", "subscription", dayNumber(12, 5), 4, "USD", false],
  ["Почта", "subscription", dayNumber(12, 14), 390, "RUB", false],
  ["OpenRouter", "balance", dayNumber(1, 20, 2027), null, null, false],
  ["proxyness.app", "domain", dayNumber(2, 3, 2027), null, null, true],
  ["tacet.dev", "domain", dayNumber(8, 30, 2027), null, null, true],
  ["Sentry", "subscription", null, null, null, false],
];

function buildResource(spec: BaseSpec): Resource {
  const due = spec.due ?? null;
  return resourceSchema.parse({
    id: spec.id,
    kind: spec.kind,
    name: spec.id,
    hoster: spec.hoster ?? null,
    location: null,
    consoleUrl: null,
    siteUrl: null,
    required: spec.required ?? true,
    price: spec.price ?? null,
    currency: spec.currency ?? null,
    period: spec.period ?? null,
    paidUntil: due === null ? null : isoDate(due),
    paymentDay: null,
    payment: "manual",
    ownership: spec.ownership ?? "own",
    projectIds: spec.projects ?? [],
    breaksWithout: spec.breaks ?? null,
    note: spec.note ?? null,
    balance: null,
    quotaAccount: null,
  });
}

// Объёмы дисков из макета «Нагрузки»: сборщик присылает и корень, и список.
const DISK_TOTAL_GB: Record<string, number> = {
  "firstvds-main": 120,
  "ci-runners": 119,
  "swarm-box": 1830,
  "taskless-next": 188,
  "proxyness-aeza": 30,
  "proxyness-zrh": 40,
  "proxyness-ee": 20,
  "alexgpt-prod": 77,
};

function buildMeasurement(spec: BaseSpec, nowMs: number): Measurement | null {
  if (spec.disk === undefined) return null;
  const measuredAt = spec.silentAt ?? new Date(nowMs - 60_000).toISOString();
  const totalGb = DISK_TOTAL_GB[spec.id] ?? 100;
  const freeGb = Math.round(totalGb * (1 - spec.disk / 100) * 10) / 10;
  return measurementSchema.parse({
    id: `m-${spec.id}`,
    resourceId: spec.id,
    measuredAt,
    cpuPercent: spec.cpu ?? 0,
    memoryUsedGb: spec.mem?.[0] ?? 0,
    memoryTotalGb: spec.mem?.[1] ?? 1,
    diskPercent: spec.disk,
    diskTotalGb: totalGb,
    diskFreeGb: freeGb,
    disks: [{ mount: "/", totalGb, freeGb, percent: spec.disk }],
    containers: spec.containers ?? null,
    startedAt: null,
    rebootPending: spec.reboot ?? false,
  });
}

export function mockState(kind: MockKind = "day"): PultStateResponse {
  const nowIso = kind === "bad" ? NOW_BAD : NOW_DAY;
  const now = new Date(nowIso);
  const nowMs = now.getTime();

  if (kind === "empty") {
    return {
      resources: [],
      projects: [],
      measurements: [],
      checks: [],
      modelLimits: [],
      incidents: [],
      payments: [],
      paymentLog: [],
      settings: settingsSchema.parse({ locale: "ru" }),
      now: nowIso,
    };
  }

  let specs = BASE.map((spec) => ({ ...spec }));
  if (kind === "quiet") {
    specs = specs.filter((spec) => spec.id !== "Hunt-gaming-laptop");
    specs = specs.map((spec) =>
      spec.id === "firstvds-main" ? { ...spec, due: dayNumber(12, 21), disk: 50 } : spec,
    );
  }
  if (kind === "bad") {
    specs = specs.map((spec) =>
      spec.id === "proxyness-ee" ? { ...spec, due: dayNumber(11, 12) } : spec,
    );
  }
  if (kind === "many") {
    for (const [id, rkind, due, price, currency, year] of MORE) {
      specs.push({
        id,
        kind: rkind,
        hoster: { server: "Сервер", domain: "Домен", subscription: "Подписка", balance: "Баланс", other: "Другое" }[rkind],
        price,
        currency,
        period: year ? "year" : rkind === "balance" ? "none" : "month",
        due,
        projects: [],
      });
    }
  }

  const resources = specs.map((spec) => buildResource(spec));
  const measurements: Measurement[] = [];
  for (const spec of specs) {
    const measurement = buildMeasurement(spec, nowMs);
    if (measurement) measurements.push(measurement);
  }

  const checks: Check[] = [];
  if (kind !== "quiet") {
    checks.push(
      checkSchema.parse({
        id: "copy-taskless",
        kind: "backup",
        target: "Вторая копия Taskless",
        resourceId: null,
        lastSuccessAt: "2026-10-28T03:30:00.000Z",
        lastErrorAt: nowIso,
        lastError: "не проходит",
        manual: false,
      }),
      checkSchema.parse({
        id: "copy-ansamblist",
        kind: "backup",
        target: "Копия Ансамблиста",
        resourceId: null,
        lastSuccessAt: "2026-11-09T07:00:00.000Z",
        lastErrorAt: null,
        lastError: null,
        manual: true,
      }),
    );
  }

  const incidents: Incident[] = [];
  if (kind === "bad") {
    incidents.push(
      incidentSchema.parse({
        id: "inc-firstvds-main",
        kind: "server",
        title: "Не отвечает",
        resourceId: "firstvds-main",
        startedAt: "2026-11-16T08:28:00+03:00",
        endedAt: null,
      }),
    );
  }

  const settings: Settings = settingsSchema.parse({ locale: "ru" });
  return {
    resources,
    projects: PROJECTS,
    measurements,
    checks,
    modelLimits: [],
    incidents,
    payments: [],
    paymentLog: [],
    settings,
    now: nowIso,
  };
}
