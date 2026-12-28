/** Столько сервер может молчать, пока Пульт работает; дольше — упал. */
export const SILENT_AFTER_MS = 5 * 60 * 1000;

/** Перерыв в работе самого Пульта, миллисекунды эпохи. */
export type Outage = { from: number; to: number };

/**
 * Момент, когда молчание стало падением: Пульт в сумме проработал пять минут
 * и не получил замера. `null` — столько ещё не набралось. Время, когда Пульт
 * не работал, пропускаем: замеры прийти не могли.
 */
export function silenceReachedAt(
  measuredMs: number,
  nowMs: number,
  outages: readonly Outage[] = [],
): number | null {
  let from = measuredMs;
  let left = SILENT_AFTER_MS;
  for (const outage of outages) {
    if (outage.to <= from) continue;
    const worked = Math.max(0, outage.from - from);
    if (worked >= left) break;
    left -= worked;
    from = outage.to;
  }
  return nowMs - from >= left ? from + left : null;
}
