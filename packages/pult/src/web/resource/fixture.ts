// TAS-1355: данные-примеры для снимков рядом с кадрами макета и браузерных
// проверок панели. В прод-сборку не входят (используются только harness/тесты).
import type { Resource } from "../../contract/index";
import type { PultStateResponse } from "../state";

const NOW_SERVER = "2026-11-18T07:00:00.000Z"; // 18 ноября 2026, 10:00 МСК
const NOW_BAD = "2026-11-16T07:00:00.000Z"; // 16 ноября 2026, 10:00 МСК

const PROJECTS = [
  { id: "ans", name: "Ансамблист", order: 0 },
  { id: "px", name: "Управление Proxyness", order: 1 },
  { id: "site", name: "smurov.com", order: 2 },
  { id: "tacet", name: "Tacet", order: 3 },
];

function firstvds(patch: Partial<Resource> = {}): Resource {
  return {
    id: "firstvds-main",
    kind: "server",
    name: "firstvds-main",
    hoster: "FirstVDS",
    location: "Москва",
    required: true,
    price: 2989,
    currency: "RUB",
    period: "month",
    paidUntil: "2026-11-21",
    payment: "manual",
    ownership: "own",
    projectIds: ["ans", "px", "site", "tacet"],
    breaksWithout: null,
    note: "Ещё здесь ночная копия AlexGPT.",
    quotaAccount: null,
    isAi: null,
    ...patch,
  };
}

export type ResourceFixtureKind =
  | "server"
  | "old-server"
  | "bad-server"
  | "edit"
  | "empty-fields";

export function resourceFixtureState(kind: ResourceFixtureKind): PultStateResponse {
  const bad = kind === "bad-server";
  const now = bad ? NOW_BAD : NOW_SERVER;
  const withNewFields =
    kind === "old-server"
      ? {}
      : { cpuCount: 8, diskTotalGb: 120, diskFreeGb: 17 };
  const resource =
    kind === "empty-fields"
      ? firstvds({
          id: "empty-fields",
          name: "empty-fields",
          price: null,
          currency: null,
          paidUntil: null,
          period: null,
          projectIds: [],
          note: null,
        })
      : firstvds();
  return {
    resources: [resource],
    projects: PROJECTS,
    measurements: [
      {
        id: "m-firstvds",
        resourceId: resource.id,
        measuredAt: now,
        cpuPercent: 4,
        memoryUsedGb: 5.7,
        memoryTotalGb: 11.6,
        diskPercent: 86,
        ...withNewFields,
        containers: 17,
        startedAt: "2026-11-16T18:28:00.000Z",
        rebootPending: false,
      },
    ],
    checks: [],
    modelLimits: [],
    incidents: [
      {
        id: "inc-firstvds",
        kind: "server",
        title: "не отвечал 13 часов, работы у хостера.",
        resourceId: "firstvds-main",
        startedAt: "2026-11-16T05:28:00.000Z",
        endedAt: bad ? null : "2026-11-16T18:28:00.000Z",
      },
    ],
    payments: [],
    paymentLog: [],
    settings: {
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
    },
    now,
  };
}
