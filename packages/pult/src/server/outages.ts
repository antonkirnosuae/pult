import type { Outage } from "../contract/index.js";
import { getHubMeta, setHubMeta, type HubDb } from "./hub.js";

/** Отметка «Пульт жив»: обновляется раз в минуту, пока процесс работает. */
export const PULT_ALIVE_META_KEY = "pult_alive_at";
export const PULT_OUTAGES_META_KEY = "pult_outages";
export const PULT_ALIVE_INTERVAL_MS = 60_000;
const MAX_STORED_OUTAGES = 50;

export function markPultAlive(hub: HubDb, now: Date): void {
  setHubMeta(hub, PULT_ALIVE_META_KEY, now.toISOString());
}

export function readOutages(hub: HubDb): Outage[] {
  const raw = getHubMeta(hub, PULT_OUTAGES_META_KEY);
  if (raw === null) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is Outage =>
        Number.isFinite(item?.from) && Number.isFinite(item?.to) && item.from < item.to,
    );
  } catch {
    return [];
  }
}

/**
 * Старт Пульта: время от последней отметки жизни до этого запуска дописывается
 * в список перерывов. Записываем и короткие: серия быстрых перезапусков в
 * сумме легко набирает пять минут. Перерывы встык сливаются в один.
 */
export function recordPultStart(hub: HubDb, now: Date): Outage[] {
  const outages = readOutages(hub);
  const from = Date.parse(getHubMeta(hub, PULT_ALIVE_META_KEY) ?? "");
  const to = now.getTime();
  if (from < to) {
    const last = outages.at(-1);
    if (last && last.to >= from) last.to = Math.max(last.to, to);
    else outages.push({ from, to });
    outages.splice(0, outages.length - MAX_STORED_OUTAGES);
    setHubMeta(hub, PULT_OUTAGES_META_KEY, JSON.stringify(outages));
  }
  markPultAlive(hub, now);
  return outages;
}

/** Отмечать Пульт живым раз в минуту; ошибка записи не роняет Пульт. */
export function startPultAliveHeartbeat(hub: HubDb): () => void {
  const timer = setInterval(() => {
    try {
      markPultAlive(hub, new Date());
    } catch (error) {
      console.error("Пульт: не удалось записать отметку жизни:", error);
    }
  }, PULT_ALIVE_INTERVAL_MS);
  timer.unref?.();
  return () => clearInterval(timer);
}
