import type { PultDb } from "../db.js";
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
};

export type ChecksScheduler = {
  runner: ChecksRunner;
  tickSites(): Promise<void>;
  tickDomains(options?: { force?: boolean }): Promise<void>;
  stop(): void;
};

/**
 * Фоновые проверки Пульта: сайт раз в минуту, домен — по суточному ритму
 * каждого домена. Проход по доменам идёт чаще суток (не реже минуты), чтобы
 * новый домен без попыток (`checkedAt` пуст) проверился в ближайший проход,
 * а не ждал до суток. Повторный запуск того же адреса пропускает `ChecksRunner`.
 */
export function startChecks(
  db: PultDb,
  options: ChecksSchedulerOptions = {},
): ChecksScheduler {
  const runner = new ChecksRunner({ ...options, db });
  const report = (error: unknown, context: string) => {
    options.onError?.(error, context);
  };

  let stopped = false;
  const siteTimer = setInterval(() => {
    if (stopped) return;
    void runner.tickSites().catch((error) => report(error, "tickSites"));
  }, options.siteIntervalMs ?? SITE_INTERVAL_MS);
  if (typeof siteTimer.unref === "function") siteTimer.unref();

  const domainInterval = options.domainIntervalMs ?? DOMAIN_INTERVAL_MS;
  const domainTickInterval = Math.min(domainInterval, options.siteIntervalMs ?? SITE_INTERVAL_MS);
  let domainTimer: ReturnType<typeof setTimeout> | undefined;
  const runDomainTick = async () => {
    try {
      await runner.tickDomains();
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

  if (options.startImmediately !== false) {
    void runDomainTick().finally(scheduleDomainTick);
    void runner.tickSites().catch((error) => report(error, "tickSites"));
  } else {
    scheduleDomainTick();
  }

  return {
    runner,
    tickSites: () => runner.tickSites(),
    tickDomains: (tickOptions) => runner.tickDomains(tickOptions),
    stop() {
      stopped = true;
      clearInterval(siteTimer);
      if (domainTimer !== undefined) clearTimeout(domainTimer);
    },
  };
}
