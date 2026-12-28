// TAS-1362: данные кадров макета «Связи» в схеме Пульта. Только для
// тестов, harness и снимков рядом с кадрами; в прод-сборку не входит.
// День макета: 18 ноября 2026, 10:00 МСК; плохой день: 16 ноября 2026, 10:00.
import {
  checkSchema,
  incidentSchema,
  measurementSchema,
  modelLimitSchema,
  projectSchema,
  resourceSchema,
  settingsSchema,
  type Check,
  type Incident,
  type Measurement,
  type ModelLimit,
  type Project,
  type Resource,
  type ResourceKind,
  type Settings,
} from "../../contract/index";
import type { PultStateResponse } from "../state";


const DAY_MS = 86_400_000;

function dayNumber(month: number, day: number, year = 2026): number {
  return Date.UTC(year, month - 1, day) / DAY_MS;
}

function isoDay(value: number): string {
  return new Date(value * DAY_MS).toISOString().slice(0, 10);
}

// Поля кадров макета (снимков): вид их не читает, данные остаются только
// здесь для кадров/harness и в прод-сборку не входят.
type FrameExtras = {
  linkDueSort?: number;
  linkPhoneNote?: string;
  linkFell?: Record<string, string>;
  linkDown?: boolean;
  size?: string;
  holds?: string[];
  also?: string;
  disk?: number;
  diskNote?: string;
  diskWarn?: boolean;
  back?: number;
  cpu?: number;
  cpuNote?: string;
  mem?: [number, number];
  since?: string;
};

type ServerLoad = {
  disk: number;
  cpu: number;
  mem: [number, number];
  containers?: number | null;
  startedAt?: string | null;
  rebootPending?: boolean;
  measuredAt?: string;
};

type Def = {
  id: string;
  kind: ResourceKind;
  hoster?: string | null;
  location?: string | null;
  due?: number | null;
  price?: number | null;
  currency?: "RUB" | "USD" | "EUR" | null;
  year?: boolean;
  period?: "month" | "year" | null;
  projects?: string[];
  ownership?: "own" | "other";
  required?: boolean;
  server?: ServerLoad;
  extras?: FrameExtras;
  note?: string | null;
  breaksWithout?: string | null;
};

const PROJECTS: Project[] = [
  projectSchema.parse({ id: "roy", name: "Рой", order: 0 }),
  projectSchema.parse({ id: "ag", name: "Личные агенты", order: 1 }),
  projectSchema.parse({ id: "px", name: "Proxyness", order: 2 }),
  projectSchema.parse({ id: "tl", name: "Taskless", order: 3 }),
  projectSchema.parse({ id: "ans", name: "Ансамблист", order: 4 }),
  projectSchema.parse({ id: "site", name: "Сайт и Tacet", order: 5 }),
  projectSchema.parse({ id: "alex", name: "AlexGPT", order: 6 }),
];

const BASE_DEFS: Def[] = [
  {
    id: "firstvds-main",
    kind: "server",
    hoster: "FirstVDS",
    location: "Москва",
    due: dayNumber(11, 21),
    price: 2989,
    currency: "RUB",
    projects: ["ans", "px", "site", "alex"],
    server: {
      disk: 86,
      cpu: 4,
      mem: [5.7, 11.6],
      containers: 17,
      startedAt: "2026-11-16T21:28:00+03:00",
      rebootPending: false,
    },
    breaksWithout: "Ансамблист, Управление Proxyness, smurov.com, Tacet",
    note: "Ещё здесь ночная копия AlexGPT.",
    extras: {
      size: "8 ядер, 12 ГБ, диск 120 ГБ",
      holds: ["Ансамблист", "Управление Proxyness", "smurov.com", "Tacet"],
      also: "Ещё здесь ночная копия AlexGPT.",
      disk: 86,
      diskNote: "Свободно 17 ГБ. Чистка Docker вернёт около 43 ГБ.",
      diskWarn: true,
      back: 36,
      cpu: 4,
      cpuNote: "",
      mem: [5.7, 11.6],
      since: "16 ноября, 21:28",
      linkFell: { ans: "лежит", site: "лежит", px: "без управления", alex: "без копии" },
    },
  },
  {
    id: "ci-runners",
    kind: "server",
    hoster: "FirstVDS",
    location: "Москва",
    due: dayNumber(11, 29),
    price: 5400,
    currency: "RUB",
    projects: ["tl", "ans"],
    server: {
      disk: 55,
      cpu: 1,
      mem: [2, 31.2],
      containers: 6,
      startedAt: "2026-11-10T10:00:00+03:00",
      rebootPending: true,
    },
    breaksWithout: "Сборка и выкатка Taskless\nСборка и выкатка Ансамблиста",
    extras: {
      size: "16 ядер, 32 ГБ, диск 119 ГБ",
      disk: 55,
      cpu: 1,
      mem: [2, 31.2],
      since: "10 ноября",
    },
  },
  {
    id: "swarm-box",
    kind: "server",
    hoster: "Hostkey",
    location: "Амстердам",
    due: dayNumber(12, 11),
    price: 24640,
    currency: "RUB",
    projects: ["roy"],
    server: {
      disk: 8,
      cpu: 50,
      mem: [31.2, 251.5],
      startedAt: "2026-11-11T10:00:00+03:00",
      rebootPending: false,
    },
    breaksWithout: "Рой ИИ-агентов",
    extras: {
      size: "72 ядра, 257 ГБ, диск 1,8 ТБ",
      disk: 8,
      cpu: 50,
      cpuNote: "для роя это обычно",
      mem: [31.2, 251.5],
      since: "11 ноября",
    },
  },
  {
    id: "taskless-next",
    kind: "server",
    hoster: "EdgeCenter",
    location: "Москва",
    due: null,
    price: null,
    period: null,
    projects: ["tl"],
    server: {
      disk: 32,
      cpu: 2,
      mem: [11.9, 31.3],
      containers: 17,
      startedAt: "2026-11-02T10:00:00+03:00",
      rebootPending: true,
    },
    breaksWithout: "Taskless",
    extras: {
      size: "16 ядер, 32 ГБ, диск 188 ГБ",
      disk: 32,
      cpu: 2,
      mem: [11.9, 31.3],
      since: "2 ноября",
    },
  },
  {
    id: "proxyness-aeza",
    kind: "server",
    hoster: "Aeza",
    location: "Амстердам",
    due: dayNumber(12, 2),
    price: 5,
    currency: "EUR",
    projects: ["px"],
    server: {
      disk: 29,
      cpu: 1,
      mem: [0.6, 1.9],
      startedAt: "2026-10-15T10:00:00+03:00",
      rebootPending: false,
    },
    breaksWithout: "Выход Proxyness",
    extras: { disk: 29, cpu: 1, mem: [0.6, 1.9], since: "15 октября" },
  },
  {
    id: "proxyness-zrh",
    kind: "server",
    hoster: "RUVDS",
    location: "Цюрих",
    due: dayNumber(11, 27),
    price: null,
    projects: ["px"],
    server: {
      disk: 16,
      cpu: 1,
      mem: [0.7, 1.9],
      startedAt: "2026-09-29T10:00:00+03:00",
      rebootPending: false,
    },
    breaksWithout: "Выход Proxyness",
    extras: { disk: 16, cpu: 1, mem: [0.7, 1.9], since: "29 сентября" },
  },
  {
    id: "proxyness-ee",
    kind: "server",
    hoster: "FastVPS",
    location: "Таллин",
    due: dayNumber(12, 12),
    price: 6,
    currency: "EUR",
    projects: ["ag", "px", "tl"],
    server: {
      disk: 30,
      cpu: 1,
      mem: [0.7, 2],
      startedAt: "2026-10-12T10:00:00+03:00",
      rebootPending: false,
    },
    breaksWithout: "Общий вход к моделям Claude\nВыход Proxyness\nВыход Taskless наружу",
    extras: { disk: 30, cpu: 1, mem: [0.7, 2], since: "12 октября" },
  },
  {
    id: "Hunt-gaming-laptop",
    kind: "server",
    hoster: "Ноутбук дома",
    location: null,
    due: null,
    price: null,
    period: null,
    projects: ["roy"],
    required: false,
    server: {
      disk: 10,
      cpu: 0,
      mem: [0, 8],
      containers: null,
      startedAt: "2026-11-01T10:00:00+03:00",
      rebootPending: false,
      measuredAt: "2026-11-11T10:00:00+03:00",
    },
    breaksWithout: "Часть роя",
    extras: { linkPhoneNote: "ноутбук молчит" },
  },
  {
    id: "taskless-old",
    kind: "server",
    hoster: "Хостер неизвестен",
    location: null,
    due: null,
    price: null,
    period: null,
    projects: ["tl"],
    breaksWithout: "Проброс на новый Taskless",
    note: "Данных нет, сборщик не стоит.",
  },
  {
    id: "alexgpt-prod",
    kind: "server",
    hoster: "Timeweb Cloud",
    location: "Москва",
    due: null,
    price: null,
    period: null,
    projects: ["alex"],
    ownership: "other",
    server: {
      disk: 21,
      cpu: 1,
      mem: [1.7, 7.8],
      startedAt: "2026-10-19T10:00:00+03:00",
      rebootPending: true,
    },
    breaksWithout: "AlexGPT, прод и стенд",
    extras: { disk: 21, cpu: 1, mem: [1.7, 7.8], since: "19 октября" },
  },
  {
    id: "ansamblist.ru",
    kind: "domain",
    hoster: "REG.RU",
    location: null,
    due: dayNumber(5, 13, 2027),
    price: null,
    period: "year",
    projects: ["ans"],
    breaksWithout: "Ансамблист",
  },
  {
    id: "taskless.ru",
    kind: "domain",
    hoster: "RU-CENTER",
    location: null,
    due: dayNumber(5, 21, 2027),
    price: null,
    period: "year",
    projects: ["tl"],
    breaksWithout: "Taskless",
  },
  {
    id: "alex-gpt.com",
    kind: "domain",
    hoster: "PDR",
    location: null,
    due: dayNumber(10, 19, 2027),
    price: null,
    period: "year",
    projects: ["alex"],
    ownership: "other",
    breaksWithout: "AlexGPT",
  },
  {
    id: "smurov.com",
    kind: "domain",
    hoster: "RU-CENTER",
    location: null,
    due: dayNumber(12, 11, 2027),
    price: null,
    period: "year",
    projects: ["ag", "px", "site"],
    breaksWithout: "smurov.com\nTacet\nProxyness\nЛичные агенты",
  },
  {
    id: "Claude Max 20x",
    kind: "subscription",
    hoster: "Подписка",
    location: null,
    due: dayNumber(11, 24),
    price: 200,
    currency: "USD",
    projects: ["ag"],
    breaksWithout: "Личные агенты",
  },
  {
    id: "Claude Max 5x",
    kind: "subscription",
    hoster: "Подписка",
    location: null,
    due: dayNumber(12, 6),
    price: 100,
    currency: "USD",
    projects: ["ag"],
    breaksWithout: "Личные агенты",
  },
  {
    id: "Kimi Code",
    kind: "subscription",
    hoster: "Подписка",
    location: null,
    due: dayNumber(12, 3),
    price: null,
    projects: ["roy"],
    breaksWithout: "Рой",
  },
  {
    id: "SuperGrok Heavy",
    kind: "subscription",
    hoster: "Подписка",
    location: null,
    due: dayNumber(11, 30),
    price: null,
    projects: ["roy"],
    breaksWithout: "Рой",
  },
  {
    id: "GLM для кода",
    kind: "subscription",
    hoster: "Подписка",
    location: null,
    due: null,
    price: null,
    period: null,
    projects: [],
    note: "Лимит не подключён.",
  },
  {
    id: "Timeweb Cloud",
    kind: "balance",
    hoster: "Баланс",
    location: null,
    due: dayNumber(11, 25),
    price: null,
    period: null,
    projects: ["alex"],
    ownership: "other",
    breaksWithout: "AlexGPT, прод и стенд",
  },
  {
    id: "Ключ Anthropic",
    kind: "balance",
    hoster: "Баланс",
    location: null,
    due: dayNumber(12, 7),
    price: null,
    period: null,
    projects: ["tl"],
    breaksWithout: "Модели в Taskless",
  },
  {
    id: "Deepgram",
    kind: "balance",
    hoster: "Баланс",
    location: null,
    due: dayNumber(3, 18, 2027),
    price: null,
    period: null,
    projects: [],
    breaksWithout: "Распознавание речи",
  },
];

const COPY_DEFS: Def[] = [
  {
    id: "Вторая копия Taskless",
    kind: "other",
    hoster: "Лежит на firstvds-main",
    location: null,
    due: null,
    price: null,
    period: null,
    projects: ["tl"],
    extras: { linkDueSort: 0, linkPhoneNote: "копия не проходит" },
  },
  {
    id: "Копия Ансамблиста",
    kind: "other",
    hoster: "Регулярной копии нет",
    location: null,
    due: null,
    price: null,
    period: null,
    projects: ["ans"],
    extras: { linkDueSort: 0, linkPhoneNote: "копия вручную" },
  },
];

function makeResource(def: Def, extras: FrameExtras): Resource {
  const currency = def.currency ?? null;
  const period =
    def.period !== undefined
      ? def.period
      : def.kind === "balance"
        ? null
        : def.year
          ? "year"
          : def.due !== null && def.due !== undefined
            ? "month"
            : null;
  const parsed = resourceSchema.parse({
    id: def.id,
    kind: def.kind,
    name: def.id,
    hoster: def.hoster ?? null,
    location: def.location ?? null,
    required: def.required ?? true,
    price: def.price ?? null,
    currency: def.price !== null && def.price !== undefined ? currency : null,
    period,
    paidUntil:
      def.due !== null && def.due !== undefined ? isoDay(def.due) : null,
    payment: "manual",
    ownership: def.ownership ?? "own",
    projectIds: def.projects ?? [],
    breaksWithout: def.breaksWithout ?? null,
    note: def.note ?? null,
  });
  return Object.assign(parsed, extras) as Resource;
}

function makeServerMeasurement(
  def: Def,
  nowIso: string,
  nowDate: Date,
): Measurement | null {
  if (!def.server) return null;
  const measuredAt =
    def.server.measuredAt ??
    new Date(nowDate.getTime() - 60_000).toISOString();
  const server = def.server;
  return measurementSchema.parse({
    id: `m-${def.id}-${measuredAt}`,
    resourceId: def.id,
    measuredAt,
    cpuPercent: server.cpu,
    memoryUsedGb: server.mem[0],
    memoryTotalGb: server.mem[1],
    diskPercent: server.disk,
    containers: server.containers ?? null,
    startedAt: server.startedAt ?? null,
    rebootPending: server.rebootPending ?? false,
  });
}

function makeModelLimits(nowIso: string): ModelLimit[] {
  const resets = new Date(Date.parse(nowIso) + 4 * 3_600_000).toISOString();
  return [
    modelLimitSchema.parse({
      resourceId: "Claude Max 20x",
      window: "5 часов",
      fraction: 0.03,
      resetsAt: resets,
      measuredAt: nowIso,
    }),
    modelLimitSchema.parse({
      resourceId: "Claude Max 20x",
      window: "Неделя",
      fraction: 0.01,
      resetsAt: resets,
      measuredAt: nowIso,
    }),
    modelLimitSchema.parse({
      resourceId: "Claude Max 5x",
      window: "5 часов",
      fraction: 0.07,
      resetsAt: resets,
      measuredAt: nowIso,
    }),
    modelLimitSchema.parse({
      resourceId: "Claude Max 5x",
      window: "Неделя",
      fraction: 0.09,
      resetsAt: resets,
      measuredAt: nowIso,
    }),
    modelLimitSchema.parse({
      resourceId: "Kimi Code",
      window: "5 часов",
      fraction: 0.41,
      resetsAt: resets,
      measuredAt: nowIso,
    }),
    modelLimitSchema.parse({
      resourceId: "Kimi Code",
      window: "Месяц",
      fraction: 0.63,
      resetsAt: resets,
      measuredAt: nowIso,
    }),
    modelLimitSchema.parse({
      resourceId: "SuperGrok Heavy",
      window: "Неделя",
      fraction: 0.04,
      resetsAt: null,
      measuredAt: nowIso,
    }),
  ];
}

function makeChecks(kind: "day" | "bad", nowIso: string): Check[] {
  const nowTime = Date.parse(nowIso);
  const day = new Date(nowTime);
  const sameDay = (hour: number, minute: number) => {
    const date = new Date(day);
    date.setUTCHours(hour - 3, minute, 0, 0);
    return date.toISOString();
  };
  const failedAt = sameDay(6, 30);
  return [
    checkSchema.parse({
      id: "copy-taskless-check",
      kind: "backup",
      target: "Вторая копия Taskless",
      resourceId: "Вторая копия Taskless",
      lastSuccessAt: "2026-10-28T06:30:00+03:00",
      lastErrorAt: failedAt,
      lastError: "pg_dump: connection refused",
      manual: false,
    }),
    checkSchema.parse({
      id: "copy-ans-check",
      kind: "backup",
      target: "Копия Ансамблиста",
      resourceId: "Копия Ансамблиста",
      lastSuccessAt: "2026-11-09T10:00:00+03:00",
      lastErrorAt: null,
      manual: true,
    }),
    ...(kind === "bad"
      ? []
      : [
          checkSchema.parse({
            id: "copy-taskless-main",
            kind: "backup",
            target: "Taskless основная",
            resourceId: "ci-runners",
            lastSuccessAt: sameDay(6, 30),
            lastErrorAt: null,
            manual: false,
          }),
        ]),
  ];
}

function makeIncidents(kind: "day" | "bad"): Incident[] {
  const ended = incidentSchema.parse({
    id: "inc-firstvds-nov16",
    kind: "server",
    title: "firstvds-main не отвечал 13 часов",
    resourceId: "firstvds-main",
    startedAt: "2026-11-16T08:28:00+03:00",
    endedAt: kind === "bad" ? null : "2026-11-16T21:28:00+03:00",
  });
  return [ended];
}

export function buildLinksMockState(
  kind: "day" | "bad" = "day",
  options: { showForeign?: boolean; thresholds?: Partial<Settings["thresholds"]> } = {},
): PultStateResponse {
  const nowIso = kind === "bad" ? "2026-11-16T10:00:00+03:00" : "2026-11-18T10:00:00+03:00";
  const now = new Date(nowIso);
  const defs = BASE_DEFS.map((def) => {
    if (kind === "bad" && def.id === "proxyness-ee") {
      return { ...def, due: dayNumber(11, 12) };
    }
    return def;
  });
  const allDefs = [...defs, ...COPY_DEFS];
  const resources = allDefs.map((def) => {
    const extras: FrameExtras = { ...(def.extras ?? {}) };
    if (def.id === "firstvds-main" && kind === "day") {
      // История аварии 16 ноября нужна панели и на обычном дне.
    }
    return makeResource(def, extras);
  });
  const measurements = defs
    .map((def) => makeServerMeasurement(def, nowIso, now))
    .filter((item): item is Measurement => item !== null);
  const settings = settingsSchema.parse({
    thresholds: { serverDays: 7, domainDays: 30, otherDays: 3, ...options.thresholds },
    showForeign: options.showForeign ?? true,
    locale: "ru",
  });
  return {
    resources,
    projects: PROJECTS,
    measurements,
    checks: makeChecks(kind, nowIso),
    modelLimits: makeModelLimits(nowIso),
    incidents: makeIncidents(kind),
    payments: [],
    paymentLog: [],
    settings,
    now: nowIso,
  };
}

/** 40 ресурсов и 20 проектов для браузерной проверки линий и прокрутки. */
export function buildLinksStressState(
  resourceCount = 40,
  projectCount = 20,
): PultStateResponse {
  const nowIso = "2026-11-18T10:00:00+03:00";
  const now = new Date(nowIso);
  const projects: Project[] = Array.from({ length: projectCount }, (_, index) =>
    projectSchema.parse({
      id: `p${index + 1}`,
      name: `Проект ${index + 1}`,
      order: index,
    }),
  );
  const resources: Resource[] = [];
  const measurements: Measurement[] = [];
  for (let index = 0; index < resourceCount; index += 1) {
    const id = `r${index + 1}`;
    const projectIds = [
      `p${(index % projectCount) + 1}`,
      ...(index % 3 === 0 ? [`p${((index + 5) % projectCount) + 1}`] : []),
    ];
    const dueDay = dayNumber(11, 18) + (index % 45) - 5;
    const resource = resourceSchema.parse({
      id,
      kind: index % 5 === 0 ? "domain" : index % 5 === 1 ? "subscription" : "server",
      name: `Ресурс ${index + 1}`,
      hoster: "Хостер",
      location: "Москва",
      required: true,
      price: index % 4 === 0 ? null : 100 + index,
      currency: "RUB",
      period: "month",
      paidUntil: isoDay(dueDay),
      payment: "manual",
      ownership: index % 11 === 0 ? "other" : "own",
      projectIds,
    });
    resources.push(resource);
    if (resource.kind === "server") {
      measurements.push(
        measurementSchema.parse({
          id: `m-${id}`,
          resourceId: id,
          measuredAt: new Date(now.getTime() - 60_000).toISOString(),
          cpuPercent: index % 60,
          memoryUsedGb: 2,
          memoryTotalGb: 8,
          diskPercent: index % 90,
          containers: 3,
          startedAt: "2026-11-01T10:00:00+03:00",
          rebootPending: false,
        }),
      );
    }
  }
  return {
    resources,
    projects,
    measurements,
    checks: [],
    modelLimits: [],
    incidents: [],
    payments: [],
    paymentLog: [],
    settings: settingsSchema.parse({
      thresholds: { serverDays: 7, domainDays: 30, otherDays: 3 },
      showForeign: true,
      locale: "ru",
    }),
    now: nowIso,
  };
}
