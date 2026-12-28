// Данные кадров макета (/srv/pult-mock/src/data.js), переведённые в состояние
// Пульта: 18 ноября 2026, 10:00 МСК (плохой день — 16 ноября 2026, 10:00 МСК).
// Используются тестами и снимками рядом с кадрами; в прод-сборку не входят.
import type { Check, Incident, Measurement, Project, Resource, Settings } from "../../contract/index";
import type { PultStateResponse } from "../state";

const DAY_MS = 86_400_000;
const D = (month: number, day: number, year = 2026) => Date.UTC(year, month - 1, day) / DAY_MS;

function dateOf(day: number): string {
  const date = new Date(day * DAY_MS);
  const year = String(date.getUTCFullYear()).padStart(4, "0");
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  const dom = String(date.getUTCDate()).padStart(2, "0");
  return `${year}-${month}-${dom}`;
}

const PROJ: Record<string, string> = {
  roy: "Рой",
  ag: "Личные агенты",
  px: "Proxyness",
  tl: "Taskless",
  ans: "Ансамблист",
  site: "Сайт и Tacet",
  alex: "AlexGPT",
};

type RawResource = {
  id: string;
  k: "srv" | "dom" | "sub" | "bal";
  where: string;
  size?: string;
  due?: number | null;
  price?: number;
  cur?: "₽" | "$" | "€";
  p?: string[];
  holds?: string[];
  also?: string;
  disk?: number;
  diskNote?: string;
  diskWarn?: number;
  back?: number;
  cpu?: number;
  cpuNote?: string;
  mem?: [number, number];
  since?: string;
  extra?: string;
  down?: number;
  outage?: string;
  silent?: number;
  nodata?: string;
  year?: boolean;
  alien?: boolean;
  lim?: Array<[string, number, string]>;
  bal?: string;
  approx?: boolean;
  pay?: string | number;
  free?: boolean;
  cert?: string;
  reboot?: boolean;
  auto?: boolean;
};

const BASE: RawResource[] = [
  {
    id: "firstvds-main",
    k: "srv",
    where: "FirstVDS, Москва",
    size: "8 ядер, 12 ГБ, диск 120 ГБ",
    due: D(11, 21),
    price: 2989,
    cur: "₽",
    p: ["ans", "px", "site", "alex"],
    holds: ["Ансамблист", "Управление Proxyness", "smurov.com", "Tacet"],
    also: "Ещё здесь ночная копия AlexGPT.",
    disk: 86,
    diskNote: "Свободно 17 ГБ. Чистка Docker вернёт около 43 ГБ.",
    diskWarn: 1,
    back: 36,
    cpu: 4,
    mem: [5.7, 11.6],
    since: "16 ноября, 21:28",
    extra: "17 контейнеров",
    down: 1,
  },
  {
    id: "ci-runners",
    k: "srv",
    where: "FirstVDS, Москва",
    size: "16 ядер, 32 ГБ, диск 119 ГБ",
    due: D(11, 29),
    price: 5400,
    cur: "₽",
    p: ["tl", "ans"],
    holds: ["Сборка и выкатка Taskless", "Сборка и выкатка Ансамблиста"],
    disk: 55,
    cpu: 1,
    mem: [2, 31.2],
    since: "10 ноября",
    extra: "6 раннеров",
    reboot: true,
  },
  {
    id: "swarm-box",
    k: "srv",
    where: "Hostkey, Амстердам",
    size: "72 ядра, 257 ГБ, диск 1,8 ТБ",
    due: D(12, 11),
    price: 24640,
    cur: "₽",
    p: ["roy"],
    holds: ["Рой ИИ-агентов"],
    disk: 8,
    cpu: 50,
    cpuNote: "для роя это обычно",
    mem: [31.2, 251.5],
    since: "11 ноября",
    extra: "занято 4 места из 12",
  },
  {
    id: "taskless-next",
    k: "srv",
    where: "EdgeCenter, Москва",
    size: "16 ядер, 32 ГБ, диск 188 ГБ",
    pay: "Платит другая компания",
    p: ["tl"],
    holds: ["Taskless"],
    disk: 32,
    cpu: 2,
    mem: [11.9, 31.3],
    since: "2 ноября",
    reboot: true,
  },
  {
    id: "proxyness-aeza",
    k: "srv",
    where: "Aeza, Амстердам",
    size: "1 ядро, 2 ГБ, диск 30 ГБ",
    due: D(12, 2),
    price: 5,
    cur: "€",
    p: ["px"],
    holds: ["Выход Proxyness"],
    disk: 29,
    cpu: 1,
    mem: [0.6, 1.9],
    since: "15 октября",
  },
  {
    id: "proxyness-zrh",
    k: "srv",
    where: "RUVDS, Цюрих",
    size: "2 ядра, 2 ГБ, диск 40 ГБ",
    due: D(11, 27),
    p: ["px"],
    holds: ["Выход Proxyness"],
    disk: 16,
    cpu: 1,
    mem: [0.7, 1.9],
    since: "29 сентября",
  },
  {
    id: "proxyness-ee",
    k: "srv",
    where: "FastVPS, Таллин",
    size: "1 ядро, 2 ГБ, диск 20 ГБ",
    due: D(12, 12),
    price: 6,
    cur: "€",
    p: ["ag", "px", "tl"],
    holds: ["Общий вход к моделям Claude", "Выход Proxyness", "Выход Taskless наружу"],
    disk: 30,
    cpu: 1,
    mem: [0.7, 2],
    since: "12 октября",
  },
  {
    id: "Hunt-gaming-laptop",
    k: "srv",
    where: "Ноутбук дома",
    pay: "Оплата не нужна",
    free: true,
    p: ["roy"],
    holds: ["Часть роя"],
    silent: D(11, 11),
  },
  {
    id: "taskless-old",
    k: "srv",
    where: "Хостер неизвестен",
    pay: "Срок неизвестен",
    p: ["tl"],
    holds: ["Проброс на новый Taskless"],
    nodata: "Данных нет, сборщик не стоит.",
  },
  {
    id: "alexgpt-prod",
    k: "srv",
    where: "Timeweb Cloud, Москва",
    size: "4 ядра, 8 ГБ, диск 77 ГБ",
    pay: "С баланса Timeweb Cloud",
    alien: true,
    p: ["alex"],
    holds: ["AlexGPT, прод и стенд"],
    disk: 21,
    cpu: 1,
    mem: [1.7, 7.8],
    since: "19 октября",
    reboot: true,
  },
  {
    id: "ansamblist.ru",
    k: "dom",
    where: "REG.RU",
    due: D(5, 13, 2027),
    year: true,
    p: ["ans"],
    holds: ["Ансамблист"],
    cert: "ansamblist.ru до 29 января, admin.ansamblist.ru до 2 февраля",
  },
  {
    id: "taskless.ru",
    k: "dom",
    where: "RU-CENTER",
    due: D(5, 21, 2027),
    year: true,
    p: ["tl"],
    holds: ["Taskless"],
    cert: "до 15 февраля",
  },
  {
    id: "alex-gpt.com",
    k: "dom",
    where: "PDR",
    due: D(10, 19, 2027),
    year: true,
    alien: true,
    p: ["alex"],
    holds: ["AlexGPT"],
    cert: "до 17 января",
  },
  {
    id: "smurov.com",
    k: "dom",
    where: "RU-CENTER",
    due: D(12, 11, 2027),
    year: true,
    p: ["ag", "px", "site"],
    holds: ["smurov.com", "Tacet", "Proxyness", "Личные агенты"],
    cert: "smurov.com до 13 января, tacet до 12 января, p5 до 10 января, proxyness до 12 февраля",
  },
  {
    id: "Claude Max 20x",
    k: "sub",
    where: "Подписка",
    due: D(11, 24),
    price: 200,
    cur: "$",
    p: ["ag"],
    holds: ["Личные агенты"],
    lim: [
      ["5 часов", 3, "сброс через 4 ч 30 мин"],
      ["Неделя", 1, "сброс через 3 дня 10 ч"],
    ],
  },
  {
    id: "Claude Max 5x",
    k: "sub",
    where: "Подписка",
    due: D(12, 6),
    price: 100,
    cur: "$",
    p: ["ag"],
    holds: ["Личные агенты"],
    lim: [
      ["5 часов", 7, "сброс через 54 мин"],
      ["Неделя", 9, "сброс через 3 дня 6 ч"],
    ],
  },
  {
    id: "Kimi Code",
    k: "sub",
    where: "Подписка",
    due: D(12, 3),
    p: ["roy"],
    holds: ["Рой"],
    lim: [
      ["5 часов", 41, ""],
      ["Месяц", 63, ""],
    ],
  },
  {
    id: "SuperGrok Heavy",
    k: "sub",
    where: "Подписка",
    due: D(11, 30),
    p: ["roy"],
    holds: ["Рой"],
    lim: [["Неделя", 4, "записано руками 11 ноября"]],
  },
  {
    id: "GLM для кода",
    k: "sub",
    where: "Подписка",
    pay: "Срок неизвестен",
    p: [],
    nodata: "Лимит не подключён.",
  },
  {
    id: "Timeweb Cloud",
    k: "bal",
    where: "Баланс",
    due: D(11, 25),
    bal: "4 450 ₽",
    alien: true,
    p: ["alex"],
    holds: ["AlexGPT, прод и стенд"],
  },
  {
    id: "Ключ Anthropic",
    k: "bal",
    where: "Баланс",
    due: D(12, 7),
    bal: "$38",
    p: ["tl"],
    holds: ["Модели в Taskless"],
  },
  {
    id: "Deepgram",
    k: "bal",
    where: "Баланс",
    due: D(3, 18, 2027),
    approx: true,
    bal: "$112",
    p: [],
    holds: ["Распознавание речи"],
  },
];

// Придумано только для кадра «много ресурсов».
const MORE: RawResource[] = (
  [
    ["proxyness-fi", "srv", D(11, 26), 4, "€"],
    ["proxyness-pl", "srv", D(12, 4), 5, "€"],
    ["ansamblist-stage", "srv", D(12, 1), 1290, "₽"],
    ["backup-store", "srv", D(12, 14), 890, "₽"],
    ["mail-box", "srv", D(12, 14), 640, "₽"],
    ["Figma", "sub", D(11, 22), 20, "$"],
    ["GitHub", "sub", D(12, 5), 4, "$"],
    ["Почта", "sub", D(12, 14), 390, "₽"],
    ["OpenRouter", "bal", D(1, 20, 2027)],
    ["proxyness.app", "dom", D(2, 3, 2027)],
    ["tacet.dev", "dom", D(8, 30, 2027)],
    ["Sentry", "sub", null],
  ] as Array<[string, RawResource["k"], number | null, number?, RawResource["cur"]?]>
).map(([id, k, due, price, cur]): RawResource => ({
  id,
  k,
  where: { srv: "Сервер", dom: "Домен", sub: "Подписка", bal: "Баланс" }[k],
  ...(due !== null ? { due } : {}),
  ...(price !== undefined ? { price } : {}),
  ...(cur !== undefined ? { cur } : {}),
  year: k === "dom",
  p: [],
  pay: due ? 0 : "Срок неизвестен",
}));

function splitWhere(where: string): { hoster: string; location: string | null } {
  const parts = where.split(", ");
  return { hoster: parts[0]!, location: parts.length > 1 ? parts.slice(1).join(", ") : null };
}

const CURRENCY: Record<string, "RUB" | "USD" | "EUR"> = { "₽": "RUB", $: "USD", "€": "EUR" };

function toResource(raw: RawResource, today: number): Resource {
  const { hoster, location } = splitWhere(raw.where);
  const currency = raw.cur ? CURRENCY[raw.cur]! : null;
  const period: Resource["period"] = raw.free
    ? "none"
    : raw.year
      ? "year"
      : raw.k === "bal"
        ? null
        : raw.k === "srv" || raw.k === "sub"
          ? "month"
          : null;
  const paidUntil = raw.due !== undefined && raw.due !== null ? dateOf(raw.due) : null;
  const paymentDay = raw.due !== undefined && raw.due !== null ? new Date(raw.due * DAY_MS).getUTCDate() : null;
  const resource: Resource = {
    id: raw.id,
    kind: raw.k === "srv" ? "server" : raw.k === "dom" ? "domain" : raw.k === "sub" ? "subscription" : "balance",
    name: raw.id,
    hoster,
    location,
    consoleUrl: null,
    siteUrl: null,
    required: raw.id !== "Hunt-gaming-laptop",
    price: raw.price ?? null,
    currency,
    period,
    paidUntil,
    paymentDay,
    payment: raw.auto ? "auto" : "manual",
    ownership: raw.alien ? "other" : "own",
    projectIds: raw.p ?? [],
    breaksWithout: raw.holds ? raw.holds.join(", ") : null,
    note: raw.also ?? raw.nodata ?? null,
    balance: null,
    quotaAccount: null,
    isAi: null,
  };
  const extra: Record<string, unknown> = {};
  if (raw.size !== undefined) extra.size = raw.size;
  if (raw.extra !== undefined) extra.extra = raw.extra;
  if (raw.since !== undefined) extra.since = raw.since;
  if (raw.reboot !== undefined) extra.reboot = raw.reboot;
  if (raw.cert !== undefined) extra.cert = raw.cert;
  if (raw.free) extra.free = true;
  if (raw.pay !== undefined) extra.pay = raw.pay;
  if (raw.bal !== undefined) extra.bal = raw.bal;
  if (raw.approx) extra.approx = true;
  if (raw.lim !== undefined) extra.lim = raw.lim;
  if (raw.disk !== undefined) extra.disk = raw.disk;
  if (raw.diskNote !== undefined) extra.diskNote = raw.diskNote;
  if (raw.diskWarn !== undefined) extra.diskWarn = raw.diskWarn;
  if (raw.back !== undefined) extra.back = raw.back;
  if (raw.cpuNote !== undefined) extra.cpuNote = raw.cpuNote;
  void today;
  return Object.assign(resource, extra) as Resource;
}

function toMeasurement(raw: RawResource, nowMs: number, today: number): Measurement | null {
  if (raw.k !== "srv") return null;
  if (raw.id === "taskless-old") return null;
  const measuredAt =
    raw.silent !== undefined
      ? new Date(raw.silent * DAY_MS + 7 * 3600_000).toISOString()
      : new Date(nowMs).toISOString();
  const measurement: Measurement = {
    id: `m-${raw.id}`,
    resourceId: raw.id,
    measuredAt,
    cpuPercent: raw.cpu ?? 0,
    memoryUsedGb: raw.mem?.[0] ?? 0,
    memoryTotalGb: raw.mem?.[1] ?? 1,
    diskPercent: raw.disk ?? 0,
    containers: raw.extra?.includes("контейнер")
      ? Number.parseInt(raw.extra, 10)
      : raw.id === "ci-runners"
        ? 6
        : null,
    startedAt: raw.since ? startedAtIso(raw.since, today) : null,
    rebootPending: Boolean(raw.reboot),
  };
  const extra: Record<string, unknown> = {};
  if (raw.diskNote !== undefined) extra.diskNote = raw.diskNote;
  if (raw.diskWarn !== undefined) extra.diskWarn = raw.diskWarn;
  if (raw.back !== undefined) extra.back = raw.back;
  if (raw.cpuNote !== undefined) extra.cpuNote = raw.cpuNote;
  return Object.assign(measurement, extra) as Measurement;
}

function startedAtIso(since: string, today: number): string {
  const withTime = /^(\d+)\s+([а-я]+),\s+(\d{2}:\d{2})$/.exec(since);
  if (withTime) {
    const day = Number(withTime[1]);
    const time = withTime[3]!;
    const year = new Date(today * DAY_MS).getUTCFullYear();
    const month = monthNumber(withTime[2]!);
    return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}T${time}:00+03:00`;
  }
  const plain = /^(\d+)\s+([а-я]+)$/.exec(since);
  if (plain) {
    const day = Number(plain[1]);
    const year = new Date(today * DAY_MS).getUTCFullYear();
    const month = monthNumber(plain[2]!);
    return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}T10:00:00+03:00`;
  }
  return new Date(today * DAY_MS).toISOString();
}

function monthNumber(name: string): number {
  const months = [
    "января",
    "февраля",
    "марта",
    "апреля",
    "мая",
    "июня",
    "июля",
    "августа",
    "сентября",
    "октября",
    "ноября",
    "декабря",
  ];
  return months.indexOf(name) + 1;
}

function projects(): Project[] {
  return Object.entries(PROJ).map(([id, name], order) => ({ id, name, order }));
}

const SETTINGS: Settings = {
  thresholds: { serverDays: 7, domainDays: 30, otherDays: 3 },
  alerts: {
    payment: true,
    server: true,
    site: true,
    backup: true,
    disk: true,
    modelLimit: true,
  },
  showForeign: true,
  locale: "ru",
};

export function mockState(kind: "day" | "quiet" | "bad" | "many" | "empty" = "day"): PultStateResponse {
  const today = kind === "bad" ? D(11, 16) : D(11, 18);
  const nowIso = kind === "bad" ? "2026-11-16T07:00:00.000Z" : "2026-11-18T07:00:00.000Z";
  const nowMs = Date.parse(nowIso);

  let raw: RawResource[] = BASE.map((item) => ({ ...item }));
  let copies = true;
  if (kind === "quiet") {
    const firstvds = raw.find((item) => item.id === "firstvds-main")!;
    Object.assign(firstvds, { due: D(12, 21), disk: 50, diskWarn: 0, back: 0, diskNote: "" });
    raw = raw.filter((item) => item.id !== "Hunt-gaming-laptop");
    copies = false;
  }
  if (kind === "bad") {
    raw.find((item) => item.id === "proxyness-ee")!.due = D(11, 12);
    raw.find((item) => item.id === "firstvds-main")!.outage = "1 ч 32 мин";
  }
  if (kind === "many") {
    raw = raw.concat(MORE.map((item) => ({ ...item })));
  }
  if (kind === "empty") {
    raw = [];
    copies = false;
  }

  const resources = raw.map((item) => toResource(item, today));
  const measurements: Measurement[] = [];
  for (const item of raw) {
    const measurement = toMeasurement(item, nowMs, today);
    if (measurement) measurements.push(measurement);
  }

  const incidents: Incident[] = [];
  const firstvds = raw.find((item) => item.id === "firstvds-main");
  if (firstvds?.outage) {
    incidents.push({
      id: "inc-firstvds-outage",
      kind: "server",
      title: "работы у хостера",
      resourceId: "firstvds-main",
      startedAt: "2026-11-16T05:28:00.000Z",
      endedAt: null,
    });
  } else if (firstvds?.down && kind !== "empty") {
    incidents.push({
      id: "inc-firstvds-16nov",
      kind: "server",
      title: "16 ноября не отвечал 13 часов, работы у хостера.",
      resourceId: "firstvds-main",
      startedAt: "2026-11-16T05:28:00.000Z",
      endedAt: "2026-11-16T18:28:00.000Z",
    });
  }

  const checks: Check[] = copies
    ? [
        {
          id: "copy-taskless-second",
          kind: "backup",
          target: "Вторая копия Taskless",
          resourceId: null,
          lastSuccessAt: null,
          lastErrorAt: "2026-10-28T07:00:00.000Z",
          lastError: "не проходит",
          manual: false,
          certificateExpiresAt: null,
          checkedAt: null,
        },
        {
          id: "copy-ansamblist",
          kind: "backup",
          target: "Копия Ансамблиста",
          resourceId: null,
          lastSuccessAt: "2026-11-09T07:00:00.000Z",
          lastErrorAt: null,
          lastError: null,
          manual: true,
          certificateExpiresAt: null,
          checkedAt: null,
        },
      ]
    : [];

  return {
    resources,
    projects: projects(),
    measurements,
    checks,
    modelLimits: [],
    incidents,
    payments: [],
    paymentLog: [],
    settings: SETTINGS,
    now: nowIso,
  };
}
