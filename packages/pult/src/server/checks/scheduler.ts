import type { PultDb } from "../db.js";
import type { HubDb } from "../hub.js";
import type { Spaces } from "../spaces.js";
import { openSpaceTargets, type SpaceTarget } from "../space-jobs.js";
import {
  ChecksRunner,
  DOMAIN_INTERVAL_MS,
  SITE_INTERVAL_MS,
  type ChecksRunnerOptions,
} from "./runner.js";

export type ChecksSchedulerOptions = Omit<ChecksRunnerOptions, "db"> & {
  siteIntervalMs?: number;
  /** Запускать ли первый проход сразу при старте (по умолчанию да). */
  startImmediately?: boolean;
  /** Пространства для прохода по всем людям (вместе с `spaces`). */
  hub?: HubDb;
  spaces?: Spaces;
  ownerSub?: string;
};

export type ChecksSpacesSource = {
  spaces: Spaces;
  hub: HubDb;
  ownerSub?: string;
};

export type ChecksScheduler = {
  runner: ChecksRunner;
  tickSites(): Promise<void>;
  tickDomains(options?: { force?: boolean }): Promise<void>;
  stop(): void;
};

function isDbSource(value: PultDb | ChecksSpacesSource): value is PultDb {
  return typeof (value as PultDb).raw === "object" && "ping" in value;
}

/**
 * Фоновые проверки Пульта: сайт раз в минуту, домен — по суточному ритму
 * каждого домена. Проход по доменам идёт чаще суток (не реже минуты), чтобы
 * новый домен без попыток (`checkedAt` пуст) проверился в ближайший проход,
 * а не ждал до суток. Повторный запуск того же адреса пропускает `ChecksRunner`.
 *
 * Можно передать одну базу (`startChecks(db, …)`) или все пространства из hub
 * (`startChecks({ hub, spaces }, …)`). Во втором случае у каждого пространства
 * свой `ChecksRunner` и свой тик; ошибка/зависание одного не останавливает
 * остальные, а общий семафор сети живёт в `runner.ts`.
 */
export function startChecks(db: PultDb, options?: ChecksSchedulerOptions): ChecksScheduler;
export function startChecks(
  source: ChecksSpacesSource,
  options?: ChecksSchedulerOptions,
): ChecksScheduler;
export function startChecks(
  source: PultDb | ChecksSpacesSource,
  options: ChecksSchedulerOptions = {},
): ChecksScheduler {
  const spacesSource: { hub: HubDb; spaces: Spaces; ownerSub: string } | null = !isDbSource(source)
    ? {
        hub: source.hub,
        spaces: source.spaces,
        ownerSub: source.ownerSub ?? options.ownerSub ?? "",
      }
    : options.hub && options.spaces
      ? {
          hub: options.hub,
          spaces: options.spaces,
          ownerSub: options.ownerSub ?? "",
        }
      : null;
  const singleDb = isDbSource(source) && spacesSource === null ? source : null;
  if (singleDb === null && spacesSource === null) {
    throw new Error("startChecks: нужна база или пара hub+spaces");
  }
  const {
    hub: _hub,
    spaces: _spaces,
    ownerSub: _ownerSub,
    siteIntervalMs,
    startImmediately,
    ...runnerOptions
  } = options;
  const report = (error: unknown, context: string) => {
    options.onError?.(error, context);
  };

  const runners = new Map<PultDb, ChecksRunner>();
  const runnerFor = (target: SpaceTarget): ChecksRunner => {
    const existing = runners.get(target.db);
    if (existing) return existing;
    const created = new ChecksRunner({ ...runnerOptions, db: target.db, spaceId: target.spaceId });
    runners.set(target.db, created);
    return created;
  };
  let lastTargets: SpaceTarget[] = singleDb
    ? [{ spaceId: "default", db: singleDb, isOwner: true }]
    : [];

  const resolveTargets = (): SpaceTarget[] => {
    if (singleDb) return [{ spaceId: "default", db: singleDb, isOwner: true }];
    try {
      const { targets, failures } = openSpaceTargets(spacesSource!);
      for (const failure of failures) {
        report(failure.error, `space ${failure.spaceId}`);
      }
      lastTargets = targets;
      return targets;
    } catch (error) {
      report(error, "spaces");
      return [];
    }
  };

  const tickSitesAll = async (): Promise<void> => {
    const targets = resolveTargets();
    await Promise.allSettled(
      targets.map(async (target) => {
        try {
          await runnerFor(target).tickSites();
        } catch (error) {
          report(error, `tickSites space ${target.spaceId}`);
        }
      }),
    );
  };

  const tickDomainsAll = async (tickOptions: { force?: boolean } = {}): Promise<void> => {
    const targets = resolveTargets();
    await Promise.allSettled(
      targets.map(async (target) => {
        try {
          await runnerFor(target).tickDomains(tickOptions);
        } catch (error) {
          report(error, `tickDomains space ${target.spaceId}`);
        }
      }),
    );
  };

  let stopped = false;
  const siteTimer = setInterval(() => {
    if (stopped) return;
    void tickSitesAll().catch((error) => report(error, "tickSites"));
  }, siteIntervalMs ?? SITE_INTERVAL_MS);
  if (typeof siteTimer.unref === "function") siteTimer.unref();

  const domainInterval = runnerOptions.domainIntervalMs ?? DOMAIN_INTERVAL_MS;
  const domainTickInterval = Math.min(domainInterval, siteIntervalMs ?? SITE_INTERVAL_MS);
  let domainTimer: ReturnType<typeof setTimeout> | undefined;
  const runDomainTick = async () => {
    try {
      await tickDomainsAll();
    } catch (error) {
      report(error, "tickDomains");
    }
  };
  // Следующий тик назначаем после завершения текущего: `checkedAt` пишется в
  // конце проверки, и тик через фиксированный интервал от старта таймера иначе
  // пропускался бы условием «прошло меньше интервала».
  const scheduleDomainTick = () => {
    if (stopped) return;
    domainTimer = setTimeout(() => {
      if (stopped) return;
      void runDomainTick().finally(scheduleDomainTick);
    }, domainTickInterval);
    if (typeof domainTimer.unref === "function") domainTimer.unref();
  };

  if (startImmediately !== false) {
    void runDomainTick().finally(scheduleDomainTick);
    void tickSitesAll().catch((error) => report(error, "tickSites"));
  } else {
    scheduleDomainTick();
  }

  return {
    get runner() {
      const first = lastTargets[0] ?? resolveTargets()[0];
      if (!first) throw new Error("Нет пространств для проверок");
      return runnerFor(first);
    },
    tickSites: () => tickSitesAll(),
    tickDomains: (tickOptions) => tickDomainsAll(tickOptions),
    stop() {
      stopped = true;
      clearInterval(siteTimer);
      if (domainTimer !== undefined) clearTimeout(domainTimer);
    },
  };
}
