import { domainToASCII } from "node:url";
import { dictionaries, type Locale } from "../../i18n/index.js";
import { fitsPaymentDay } from "../../contract/dates.js";
import type { Check, Incident, Resource } from "../../contract/schema.js";
import { transaction, type PultDb } from "../db.js";
import { toUtcIso } from "../iso.js";
import { getResource, listResources, upsertResource } from "../resources.repo.js";
import {
  deleteCheck,
  getCheck,
  listChecks,
  listIncidents,
  upsertCheck,
  upsertIncident,
} from "../telemetry.repo.js";
import { fetchRdap, fetchWhois } from "./network.js";
import { isRuZone, parseRdapExpiration, parseWhoisPaidTill } from "./parsers.js";
import { probeSite, type SiteProbeResult } from "./site-probe.js";

export const SITE_INTERVAL_MS = 60_000;
export const DOMAIN_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const SITE_FAILURES_BEFORE_INCIDENT = 3;
export const SITE_TIMEOUT_MS = 10_000;
export const DOMAIN_TIMEOUT_MS = 10_000;
/**
 * Общий предел одновременных сетевых проверок на весь процесс (все
 * пространства вместе): на сервере 1 ГБ, и у каждого человека свои сайты.
 */
export const MAX_CONCURRENT_NETWORK_CHECKS = 4;

let activeNetworkChecks = 0;
/** Очередь ждущих слотов по пространствам: внутри пространства FIFO. */
const networkWaiters = new Map<string, Array<() => void>>();
/** Номер последнего обслуживания пространства: место отдаём давно не обслуженному. */
const networkLastServed = new Map<string, number>();
let networkServeCounter = 0;

function markNetworkServed(spaceId: string): void {
  networkServeCounter += 1;
  networkLastServed.set(spaceId, networkServeCounter);
}

function acquireNetworkSlot(spaceId: string): Promise<void> {
  if (activeNetworkChecks < MAX_CONCURRENT_NETWORK_CHECKS) {
    activeNetworkChecks += 1;
    markNetworkServed(spaceId);
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    const queue = networkWaiters.get(spaceId);
    if (queue) queue.push(resolve);
    else networkWaiters.set(spaceId, [resolve]);
  });
}

function releaseNetworkSlot(): void {
  let chosen: string | null = null;
  let chosenServed = Number.POSITIVE_INFINITY;
  for (const spaceId of networkWaiters.keys()) {
    const served = networkLastServed.get(spaceId) ?? 0;
    if (served < chosenServed) {
      chosen = spaceId;
      chosenServed = served;
    }
  }
  if (chosen === null) {
    activeNetworkChecks = Math.max(0, activeNetworkChecks - 1);
    return;
  }
  const queue = networkWaiters.get(chosen)!;
  const next = queue.shift()!;
  if (queue.length === 0) networkWaiters.delete(chosen);
  markNetworkServed(chosen);
  next();
}

async function withNetworkSlot<T>(spaceId: string, fn: () => Promise<T>): Promise<T> {
  await acquireNetworkSlot(spaceId);
  try {
    return await fn();
  } finally {
    releaseNetworkSlot();
  }
}

export type SiteProbeFn = (
  url: string,
  options: { timeoutMs: number },
) => Promise<SiteProbeResult>;
export type WhoisFn = (domain: string, timeoutMs: number) => Promise<string>;
export type RdapFn = (domain: string, timeoutMs: number) => Promise<unknown>;

export type ChecksRunnerOptions = {
  db: PultDb;
  /** Пространство раннера: общая очередь сети отдаёт места по кругу между пространствами. */
  spaceId?: string;
  now?: () => Date;
  probeSite?: SiteProbeFn;
  fetchWhois?: WhoisFn;
  fetchRdap?: RdapFn;
  siteTimeoutMs?: number;
  domainTimeoutMs?: number;
  domainIntervalMs?: number;
  /** Язык сохраняемых человекочитаемых ошибок; по умолчанию русский. */
  locale?: Locale;
  onError?: (error: unknown, context: string) => void;
};

export type SiteCheckOutcome =
  | { skipped: true }
  | {
      skipped: false;
      ok: true;
      status: number | null;
      certificateExpiresAt: string | null;
      incidentClosed: boolean;
    }
  | {
      skipped: false;
      ok: false;
      status: number | null;
      error: string;
      failures: number;
      incidentOpened: boolean;
    };

export type DomainCheckOutcome =
  | { skipped: true }
  | { skipped: false; ok: true; paidUntil: string; source: "whois" | "rdap" }
  | { skipped: false; ok: false; error: string };

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Адрес для лога без query/hash: в строке запроса могут быть токены. */
function siteLogAddress(value: string): string {
  try {
    const url = new URL(value);
    return `${url.origin}${url.pathname}`;
  } catch {
    return value.split(/[?#]/, 1)[0] ?? "";
  }
}

/** Нормализованный адрес сайта для блокировки повторного запуска. */
export function normalizeSiteAddress(value: string): string {
  const trimmed = value.trim();
  try {
    const url = new URL(trimmed);
    url.hash = "";
    const path = url.pathname === "/" ? "" : url.pathname;
    return `${url.protocol}//${url.host.toLowerCase()}${path}${url.search}`;
  } catch {
    return trimmed.toLowerCase();
  }
}

/**
 * Имя домена из строки: терпит URL, порт, путь, хвостовую точку и кириллицу.
 * Имя всегда возвращается в ASCII/punycode (`пример.рф` → `xn--e1afmkfd.xn--p1ai`),
 * потому что так его ждут и whois TCI, и RDAP.
 */
export function normalizeDomain(value: string): string | null {
  let raw = value.trim().toLowerCase();
  if (raw === "") return null;
  if (/^[a-z][a-z0-9+.-]*:\/\//.test(raw)) {
    try {
      raw = new URL(raw).hostname.toLowerCase();
    } catch {
      return null;
    }
  }
  raw = raw.replace(/\/.*$/, "").replace(/:\d+$/, "").replace(/\.+$/, "");
  const ascii = domainToASCII(raw).toLowerCase();
  if (ascii === "" || !/^[a-z0-9.-]+$/.test(ascii) || !ascii.includes(".")) return null;
  return ascii;
}

/**
 * Адрес домена для ресурса вида `domain`: из имени ресурса, а если имя не
 * похоже на домен — из `siteUrl` без `www.`. `siteUrl` может вести на другой
 * хост (редирект, поддомен), поэтому приоритет у имени.
 */
export function domainTargetFor(resource: Resource): string | null {
  if (resource.kind !== "domain") return null;
  const named = normalizeDomain(resource.name);
  if (named !== null) return named;
  if (resource.siteUrl !== null && resource.siteUrl !== undefined && resource.siteUrl !== "") {
    try {
      const host = normalizeDomain(new URL(resource.siteUrl).hostname);
      if (host !== null) {
        const withoutWww = host.replace(/^www\./, "");
        return withoutWww.includes(".") ? withoutWww : host;
      }
    } catch {
      // кривой siteUrl — домен неизвестен
    }
  }
  return null;
}

function uniqueCheckId(db: PultDb, base: string): string {
  let candidate = base;
  for (let suffix = 2; getCheck(db, candidate) !== null; suffix += 1) {
    candidate = `${base}-${suffix}`;
  }
  return candidate;
}

function ensureSiteCheck(db: PultDb, resource: Resource, target: string): Check {
  const checks = listChecks(db).filter((check) => check.kind === "site");
  const existing =
    checks.find((check) => check.resourceId === resource.id && check.target === target) ??
    checks.find((check) => check.target === target) ??
    checks.find((check) => check.resourceId === resource.id);
  if (existing !== undefined) {
    // Адрес сменили на уже проверяемый: прежняя проверка ресурса больше не
    // опрашивается, и её старый срок сертификата дал бы ложную тревогу.
    for (const check of checks) {
      if (check.id !== existing.id && check.resourceId === resource.id && check.target !== target) {
        deleteCheck(db, check.id);
      }
    }
    if (existing.target !== target || existing.resourceId !== resource.id) {
      return upsertCheck(db, { ...existing, target, resourceId: resource.id });
    }
    return existing;
  }
  const id = uniqueCheckId(db, `site:${resource.id}`);
  return upsertCheck(db, {
    id,
    kind: "site",
    target,
    resourceId: resource.id,
    lastSuccessAt: null,
    lastErrorAt: null,
    lastError: null,
    manual: false,
  });
}

function ensureDomainCheck(db: PultDb, resource: Resource, target: string): Check {
  const checks = listChecks(db).filter((check) => check.kind === "domain");
  const existing =
    checks.find((check) => check.resourceId === resource.id) ??
    checks.find((check) => check.target === target);
  if (existing !== undefined) {
    if (existing.target !== target || existing.resourceId !== resource.id) {
      return upsertCheck(db, { ...existing, target, resourceId: resource.id });
    }
    return existing;
  }
  const id = uniqueCheckId(db, `domain:${resource.id}`);
  return upsertCheck(db, {
    id,
    kind: "domain",
    target,
    resourceId: resource.id,
    lastSuccessAt: null,
    lastErrorAt: null,
    lastError: null,
    manual: false,
  });
}

function isActiveIncident(incident: Incident): boolean {
  return incident.endedAt === null || incident.endedAt === undefined;
}

function incidentsForSite(
  incidents: readonly Incident[],
  resourceId: string,
  checkResourceId: string | null | undefined,
): Incident[] {
  return incidents.filter(
    (incident) =>
      incident.kind === "site" &&
      isActiveIncident(incident) &&
      (incident.resourceId === resourceId ||
        (checkResourceId !== null &&
          checkResourceId !== undefined &&
          incident.resourceId === checkResourceId)),
  );
}

export class ChecksRunner {
  private readonly db: PultDb;
  private readonly spaceId: string;
  private readonly now: () => Date;
  private readonly probe: SiteProbeFn;
  private readonly whois: WhoisFn;
  private readonly rdap: RdapFn;
  private readonly siteTimeoutMs: number;
  private readonly domainTimeoutMs: number;
  private readonly domainIntervalMs: number;
  private readonly locale: Locale;
  private readonly onError: (error: unknown, context: string) => void;
  private readonly inFlight = new Set<string>();

  constructor(options: ChecksRunnerOptions) {
    this.db = options.db;
    this.spaceId = options.spaceId ?? "default";
    this.now = options.now ?? (() => new Date());
    this.probe =
      options.probeSite ??
      ((url, { timeoutMs }) => probeSite(url, { timeoutMs, locale: this.locale }));
    this.whois =
      options.fetchWhois ??
      ((domain, timeoutMs) => fetchWhois(domain, undefined, timeoutMs, this.locale));
    this.rdap =
      options.fetchRdap ?? ((domain, timeoutMs) => fetchRdap(domain, timeoutMs, this.locale));
    this.siteTimeoutMs = options.siteTimeoutMs ?? SITE_TIMEOUT_MS;
    this.domainTimeoutMs = options.domainTimeoutMs ?? DOMAIN_TIMEOUT_MS;
    this.domainIntervalMs = options.domainIntervalMs ?? DOMAIN_INTERVAL_MS;
    this.locale = options.locale ?? "ru";
    this.onError = options.onError ?? (() => {});
  }

  private async withAddressLock<T>(key: string, fn: () => Promise<T>, skipped: () => T): Promise<T> {
    if (this.inFlight.has(key)) return skipped();
    this.inFlight.add(key);
    try {
      return await fn();
    } finally {
      this.inFlight.delete(key);
    }
  }

  async checkSite(resource: Resource): Promise<SiteCheckOutcome> {
    const target = resource.siteUrl;
    if (target === null || target === undefined || target === "") return { skipped: true };
    const key = `site:${normalizeSiteAddress(target)}`;
    return this.withAddressLock(
      key,
      async () => {
        const check = ensureSiteCheck(this.db, resource, target);
        let result: SiteProbeResult;
        try {
          result = await withNetworkSlot(this.spaceId, () =>
            this.probe(target, { timeoutMs: this.siteTimeoutMs }),
          );
        } catch (error) {
          result = {
            ok: false,
            status: null,
            error: messageOf(error),
            certificateExpiresAt: null,
          };
        }
        return this.applySiteResult(resource, check.id, result);
      },
      () => ({ skipped: true }),
    );
  }

  private applySiteResult(
    resource: Resource,
    checkId: string,
    probe: SiteProbeResult,
  ): SiteCheckOutcome {
    const at = this.now();
    const nowIso = at.toISOString();
    const db = this.db;
    return transaction(db, (): SiteCheckOutcome => {
      const fresh = getCheck(db, checkId);
      if (fresh === null) return { skipped: true };
      // Успешный ответ без TLS (например, siteUrl сменили на http) стирает
      // прежний срок сертификата; при ошибке сети/TLS последний известный срок
      // сохраняем, чтобы не потерять предупреждение о нём.
      const certificateExpiresAt =
        probe.certificateExpiresAt !== null && probe.certificateExpiresAt !== undefined
          ? toUtcIso(probe.certificateExpiresAt)
          : probe.ok
            ? null
            : (fresh.certificateExpiresAt ?? null);

      if (probe.ok) {
        upsertCheck(db, {
          ...fresh,
          lastSuccessAt: nowIso,
          checkedAt: nowIso,
          consecutiveFailures: 0,
          certificateExpiresAt,
        });
        let incidentClosed = false;
        const incidents = listIncidents(db);
        for (const incident of incidentsForSite(incidents, resource.id, fresh.resourceId)) {
          upsertIncident(db, { ...incident, endedAt: nowIso });
          incidentClosed = true;
        }
        return {
          skipped: false,
          ok: true,
          status: probe.status,
          certificateExpiresAt,
          incidentClosed,
        };
      }

      const failures = (fresh.consecutiveFailures ?? 0) + 1;
      const error =
        probe.error ??
        (probe.status !== null
          ? `HTTP ${probe.status}`
          : dictionaries[this.locale].errors.noResponse);
      upsertCheck(db, {
        ...fresh,
        lastErrorAt: nowIso,
        lastError: error,
        checkedAt: nowIso,
        consecutiveFailures: failures,
        certificateExpiresAt,
      });

      let incidentOpened = false;
      if (failures >= SITE_FAILURES_BEFORE_INCIDENT) {
        const incidents = listIncidents(db);
        const active = incidentsForSite(incidents, resource.id, fresh.resourceId);
        if (active.length === 0) {
          const ids = new Set(incidents.map((incident) => incident.id));
          let id = `incident:site:${resource.id}:${at.getTime()}`;
          for (let suffix = 2; ids.has(id); suffix += 1) {
            id = `incident:site:${resource.id}:${at.getTime()}-${suffix}`;
          }
          upsertIncident(db, {
            id,
            kind: "site",
            title: `Сайт ${resource.name} не отвечает`,
            resourceId: resource.id,
            startedAt: nowIso,
            endedAt: null,
          });
          incidentOpened = true;
        }
      }

      return {
        skipped: false,
        ok: false,
        status: probe.status,
        error,
        failures,
        incidentOpened,
      };
    });
  }

  async checkDomain(resource: Resource): Promise<DomainCheckOutcome> {
    const target = domainTargetFor(resource);
    if (target === null) return { skipped: true };
    const key = `domain:${target}`;
    return this.withAddressLock(
      key,
      async () => {
        const check = ensureDomainCheck(this.db, resource, target);
        const source: "whois" | "rdap" = isRuZone(target) ? "whois" : "rdap";
        let paidUntil: string | null = null;
        let error: string | null = null;
        try {
          if (source === "whois") {
            const text = await withNetworkSlot(this.spaceId, () =>
              this.whois(target, this.domainTimeoutMs),
            );
            paidUntil = parseWhoisPaidTill(text);
            if (paidUntil === null) error = dictionaries[this.locale].errors.whoisExpiryNotFound;
          } else {
            const data = await withNetworkSlot(this.spaceId, () =>
              this.rdap(target, this.domainTimeoutMs),
            );
            paidUntil = parseRdapExpiration(data);
            if (paidUntil === null) error = dictionaries[this.locale].errors.rdapExpiryNotFound;
          }
        } catch (caught) {
          const raw = messageOf(caught);
          const prefix = `${source}: `;
          error = raw.toLowerCase().startsWith(prefix) ? raw : `${prefix}${raw}`;
        }
        return this.applyDomainResult(resource, check.id, source, paidUntil, error);
      },
      () => ({ skipped: true }),
    );
  }

  private applyDomainResult(
    resource: Resource,
    checkId: string,
    source: "whois" | "rdap",
    paidUntil: string | null,
    error: string | null,
  ): DomainCheckOutcome {
    const at = this.now();
    const nowIso = at.toISOString();
    const db = this.db;
    return transaction(db, (): DomainCheckOutcome => {
      const fresh = getCheck(db, checkId);
      if (fresh === null) return { skipped: true };

      if (paidUntil === null) {
        const fallbackError =
          source === "whois"
            ? dictionaries[this.locale].errors.whoisExpiryUnavailable
            : dictionaries[this.locale].errors.rdapExpiryUnavailable;
        const message = error ?? fallbackError;
        upsertCheck(db, {
          ...fresh,
          lastErrorAt: nowIso,
          lastError: message,
          checkedAt: nowIso,
          consecutiveFailures: (fresh.consecutiveFailures ?? 0) + 1,
        });
        // Прежняя дата у ресурса остаётся как была.
        return { skipped: false, ok: false, error: message };
      }

      upsertCheck(db, {
        ...fresh,
        lastSuccessAt: nowIso,
        checkedAt: nowIso,
        consecutiveFailures: 0,
      });
      const current = getResource(db, resource.id);
      if (current !== null) {
        const next: Resource = { ...current, paidUntil };
        if (!fitsPaymentDay(paidUntil, current.paymentDay)) {
          next.paymentDay = null;
        }
        upsertResource(db, next);
      }
      return { skipped: false, ok: true, paidUntil, source };
    });
  }

  /**
   * У ресурса убрали `siteUrl`: проверять больше нечего, и закрыть
   * происшествие некому. Закрываем его и убираем проверку, иначе строка
   * осталась бы красной навсегда.
   */
  private dropOrphanSites(resources: readonly Resource[]): void {
    const db = this.db;
    const withoutSite = new Set(
      resources.filter((resource) => !resource.siteUrl).map((resource) => resource.id),
    );
    const orphans = listChecks(db).filter(
      (check) =>
        check.kind === "site" &&
        check.resourceId !== null &&
        check.resourceId !== undefined &&
        withoutSite.has(check.resourceId),
    );
    if (orphans.length === 0) return;
    const nowIso = this.now().toISOString();
    transaction(db, () => {
      const incidents = listIncidents(db);
      for (const check of orphans) {
        for (const incident of incidentsForSite(incidents, check.resourceId!, check.resourceId)) {
          upsertIncident(db, { ...incident, endedAt: nowIso });
        }
        deleteCheck(db, check.id);
      }
    });
  }

  /**
   * Один проход по всем адресам сайтов из ресурсов (`siteUrl`). Дубликаты
   * того же адреса отсекает блокировка в `checkSite`, пока идёт первый.
   */
  async tickSites(): Promise<void> {
    const resources = listResources(this.db);
    this.dropOrphanSites(resources);
    const tasks: Array<Promise<unknown>> = [];
    for (const resource of resources) {
      const url = resource.siteUrl;
      if (url === null || url === undefined || url === "") continue;
      tasks.push(
        this.checkSite(resource).catch((error) => {
          this.onError(error, `site ${siteLogAddress(url)}`);
        }),
      );
    }
    await Promise.allSettled(tasks);
  }

  /** Один проход по доменам; уже проверенный меньше суток назад пропускается. */
  async tickDomains(options: { force?: boolean } = {}): Promise<void> {
    const nowTime = this.now().getTime();
    const resources = listResources(this.db);
    const checks = listChecks(this.db).filter((check) => check.kind === "domain");
    const lastChecked = new Map<string, number>();
    for (const check of checks) {
      if (check.resourceId === null || check.resourceId === undefined) continue;
      // Только checkedAt: домен без попыток (в т.ч. старые lastErrorAt/
      // lastSuccessAt без checkedAt) проверяем в ближайший проход. Неудача
      // тоже пишет checkedAt, поэтому дальше держится суточный ритм.
      const stamp = check.checkedAt;
      if (stamp === null || stamp === undefined) continue;
      const time = Date.parse(stamp);
      if (Number.isFinite(time)) {
        const prev = lastChecked.get(check.resourceId);
        if (prev === undefined || time > prev) lastChecked.set(check.resourceId, time);
      }
    }

    const seen = new Set<string>();
    const tasks: Array<Promise<unknown>> = [];
    for (const resource of resources) {
      const target = domainTargetFor(resource);
      if (target === null) continue;
      if (seen.has(target)) continue;
      seen.add(target);
      if (!options.force) {
        const previous = lastChecked.get(resource.id);
        if (previous !== undefined && nowTime - previous < this.domainIntervalMs) continue;
      }
      tasks.push(
        this.checkDomain(resource).catch((error) => {
          this.onError(error, `domain ${target}`);
        }),
      );
    }
    await Promise.allSettled(tasks);
  }
}
