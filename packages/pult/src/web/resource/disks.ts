// TAS-1367: последнее известное состояние дисков сервера из истории замеров.
// `disks: null` и `percent: null` — «данных о диске нет», а не 0 %: держим
// прежнее известное значение (приглушённо), а если его не было — «нет данных».
// Один расчёт и для строки «Нагрузки», и для панели сервера.
import type { Measurement } from "../../contract/index";

export type ResolvedDisk = {
  mount: string;
  percent: number | null;
  totalGb: number | null;
  freeGb: number | null;
  /** Есть ли хоть какое-то известное значение процента (сейчас или раньше). */
  known: boolean;
  /** Значение взято из последнего замера, а не из прежнего известного. */
  current: boolean;
  measuredAt: string | null;
};

export type ResolvedDisks = {
  latest: Measurement | null;
  latestTime: number | null;
  disks: ResolvedDisk[];
};

type KnownDisk = {
  mount: string;
  percent: number;
  totalGb: number | null;
  freeGb: number | null;
  measuredAt: string;
  current: boolean;
};

type RawDisk = {
  mount: string;
  percent: number | null;
  totalGb: number | null;
  freeGb: number | null;
};

function finiteTime(value: string): number | null {
  const time = Date.parse(value);
  return Number.isFinite(time) ? time : null;
}

function rawDisksOf(measurement: Measurement): {
  explicit: RawDisk[] | null;
  legacyRoot: RawDisk | null;
  legacyUnknownRoot: boolean;
} {
  if (measurement.disks === null) {
    return { explicit: null, legacyRoot: null, legacyUnknownRoot: false };
  }
  const explicitList = Array.isArray(measurement.disks) ? measurement.disks : null;
  const explicit = explicitList
    ? explicitList.map((disk) => ({
        mount: disk.mount,
        percent: disk.percent,
        totalGb: disk.totalGb ?? null,
        freeGb: disk.freeGb ?? null,
      }))
    : null;
  const hasRoot = (explicit ?? []).some((disk) => disk.mount === "/");
  const legacyPercent = measurement.diskPercent;
  // Старый сборщик без `disks` (или `disks: []` без корня): корень из старых
  // полей. Ноль — маркер «данных о диске не было», а не настоящая занятость.
  const legacyAvailable =
    !hasRoot &&
    typeof legacyPercent === "number" &&
    Number.isFinite(legacyPercent);
  const legacyRoot: RawDisk | null =
    legacyAvailable && legacyPercent > 0
      ? {
          mount: "/",
          percent: Math.min(100, Math.max(0, legacyPercent)),
          totalGb: measurement.diskTotalGb ?? null,
          freeGb: measurement.diskFreeGb ?? null,
        }
      : null;
  const legacyUnknownRoot = legacyAvailable && legacyPercent <= 0;
  return { explicit, legacyRoot, legacyUnknownRoot };
}

function hasNoDiskInfo(measurement: Measurement): boolean {
  if (measurement.disks === null) return true;
  const { explicit, legacyUnknownRoot } = rawDisksOf(measurement);
  if (!legacyUnknownRoot) return false;
  return explicit === null || explicit.length === 0;
}

function presentMounts(
  measurement: Measurement,
): Array<{ mount: string; raw: RawDisk | null }> {
  const { explicit, legacyRoot, legacyUnknownRoot } = rawDisksOf(measurement);
  if (measurement.disks === null) return [];
  const list: Array<{ mount: string; raw: RawDisk | null }> = [];
  const seen = new Set<string>();
  if (explicit) {
    for (const disk of explicit) {
      if (seen.has(disk.mount)) continue;
      seen.add(disk.mount);
      list.push({ mount: disk.mount, raw: disk.percent === null ? null : disk });
    }
  }
  if (legacyRoot && !seen.has("/")) {
    list.push({ mount: "/", raw: legacyRoot });
  } else if (legacyUnknownRoot && !seen.has("/")) {
    list.push({ mount: "/", raw: null });
  }
  return list;
}

/**
 * Диски сервера на момент `nowMs`: последний замер и последние известные
 * значения по каждому точке монтирования. Будущие замеры игнорируются.
 */
export function resolveServerDisks(
  measurements: readonly Measurement[],
  resourceId: string,
  nowMs: number,
): ResolvedDisks {
  const ordered = measurements
    .map((measurement, index) => ({
      measurement,
      index,
      time: finiteTime(measurement.measuredAt),
    }))
    .filter(
      (entry): entry is { measurement: Measurement; index: number; time: number } =>
        entry.measurement.resourceId === resourceId &&
        entry.time !== null &&
        entry.time <= nowMs,
    )
    .sort((a, b) => a.time - b.time || a.index - b.index);

  const known = new Map<string, KnownDisk>();
  let latest: Measurement | null = null;
  let latestTime: number | null = null;

  for (const { measurement, time } of ordered) {
    latest = measurement;
    latestTime = time;
    for (const disk of known.values()) disk.current = false;

    if (hasNoDiskInfo(measurement)) continue;

    const { explicit, legacyRoot } = rawDisksOf(measurement);
    const present = presentMounts(measurement);
    const presentSet = new Set(present.map((item) => item.mount));
    const authoritative =
      explicit !== null ? explicit.length > 0 || Boolean(legacyRoot) : Boolean(legacyRoot);

    if (authoritative) {
      for (const mount of [...known.keys()]) {
        if (!presentSet.has(mount)) known.delete(mount);
      }
    }

    for (const item of present) {
      if (item.raw && item.raw.percent !== null) {
        known.set(item.mount, {
          mount: item.mount,
          percent: item.raw.percent,
          totalGb: item.raw.totalGb,
          freeGb: item.raw.freeGb,
          measuredAt: measurement.measuredAt,
          current: true,
        });
        continue;
      }
      // Диск есть в списке, но не опросился: прежнее значение оставляем
      // приглушённым; если его не было — строка «нет данных».
      const previous = known.get(item.mount);
      if (previous) {
        previous.current = false;
      }
    }
  }

  if (!latest) return { latest: null, latestTime: null, disks: [] };

  let disks: ResolvedDisk[];
  if (hasNoDiskInfo(latest)) {
    disks = [...known.values()].map((disk) => ({
      mount: disk.mount,
      percent: disk.percent,
      totalGb: disk.totalGb,
      freeGb: disk.freeGb,
      known: true,
      current: false,
      measuredAt: disk.measuredAt,
    }));
  } else {
    const present = presentMounts(latest);
    const seen = new Set<string>();
    disks = [];
    for (const item of present) {
      if (seen.has(item.mount)) continue;
      seen.add(item.mount);
      const previous = known.get(item.mount);
      if (item.raw && item.raw.percent !== null) {
        disks.push({
          mount: item.mount,
          percent: item.raw.percent,
          totalGb: item.raw.totalGb,
          freeGb: item.raw.freeGb,
          known: true,
          current: true,
          measuredAt: latest.measuredAt,
        });
      } else if (previous) {
        disks.push({
          mount: previous.mount,
          percent: previous.percent,
          totalGb: previous.totalGb,
          freeGb: previous.freeGb,
          known: true,
          current: false,
          measuredAt: previous.measuredAt,
        });
      } else {
        disks.push({
          mount: item.mount,
          percent: null,
          totalGb: null,
          freeGb: null,
          known: false,
          current: false,
          measuredAt: null,
        });
      }
    }
    // Если в последнем замере нет ни одного диска, но прежние значения были
    // (например, `disks: []` + старый ноль), не прячем их — показываем stale.
    if (disks.length === 0) {
      disks = [...known.values()].map((disk) => ({
        mount: disk.mount,
        percent: disk.percent,
        totalGb: disk.totalGb,
        freeGb: disk.freeGb,
        known: true,
        current: false,
        measuredAt: disk.measuredAt,
      }));
    }
  }

  return { latest, latestTime, disks };
}

/** Самый заполненный известный диск сервера (для строки «Нагрузки»). */
export function mostFilledDisk(disks: readonly ResolvedDisk[]): ResolvedDisk | null {
  let best: ResolvedDisk | null = null;
  for (const disk of disks) {
    if (!disk.known || disk.percent === null) continue;
    if (!best || disk.percent > (best.percent ?? -1)) best = disk;
  }
  return best;
}
