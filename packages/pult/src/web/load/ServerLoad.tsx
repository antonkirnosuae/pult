// TAS-1367: блок «Нагрузка» в панели сервера — те же графики крупнее,
// переключатель периода, все диски сервера (в строке — самый заполненный) и
// прогноз по forecast из /api/load. Без провайдера истории (изолированные
// тесты панели) ничего не рисует, чтобы не ломать прежние показатели.
import {
  useEffect,
  useMemo,
  useState,
  type PointerEvent as ReactPointerEvent,
} from "react";
import {
  LOAD_RANGES,
  daysLabel,
  type LoadHistory,
  type LoadRange,
  type Locale,
} from "../../contract/index";
import { useLoadOptional } from "./context";
import { loadRangeLabels, localizedLoadError } from "./controller";
import { useLocale, useT } from "../i18n";
import type { Messages } from "../../i18n";
import { formatDecimal } from "../dates/format";
import { LoadChart, LoadTicks, ProbeTime } from "./charts";
import {
  buildLoadRows,
  formatGb,
  formatLoadPercent,
  loadAtLabel,
  LOAD_NBSP,
  toneFor,
  type LoadMetric,
  type LoadServerRow,
} from "./model";
import type { PultStateResponse } from "../state";

function peakNote(
  history: LoadHistory | null,
  row: LoadServerRow,
  range: LoadRange,
  metric: LoadMetric,
  nowMs: number,
  nowIso: string,
  locale: Locale,
  m: Messages["load"],
): string | null {
  const points = history?.servers[row.id] ?? [];
  let best: { value: number; at: string } | null = null;
  for (const point of points) {
    const time = Date.parse(point.at);
    if (!Number.isFinite(time) || time > nowMs) continue;
    const value =
      metric === "cpu"
        ? point.cpuMax
        : metric === "mem"
          ? point.memoryPercent
          : point.disks.find((disk) => disk.mount === row.primary?.mount)?.percent ?? null;
    if (value === null) continue;
    if (!best || value > best.value) best = { value, at: point.at };
  }
  if (!best) return null;
  const time = Date.parse(best.at);
  const durationMs = LOAD_RANGES[range].durationMs;
  const fraction = Math.max(0, Math.min(1, 1 - Math.max(0, nowMs - time) / durationMs));
  const label = loadAtLabel(range, nowMs, fraction, nowIso, locale);
  const percent = formatLoadPercent(best.value, locale);
  return range === "day" ? m.peakInDay(percent, label) : m.peak(percent, label);
}

export function ServerLoadCharts({
  state,
  resourceId,
  nowMs,
}: {
  state: PultStateResponse;
  resourceId: string;
  nowMs: number;
}) {
  const t = useT();
  const locale = useLocale();
  const load = useLoadOptional();
  const controller = load?.controller ?? null;
  useEffect(() => {
    if (controller) void controller.ensure(controller.getSnapshot().range);
  }, [controller]);

  const snapshot = load?.snapshot ?? null;
  const range = snapshot?.range ?? "day";
  const history = snapshot?.data ?? null;
  const rows = useMemo(
    () => (history ? buildLoadRows(state, history, new Date(nowMs), locale) : []),
    [state, history, nowMs, locale],
  );
  const row = rows.find((item) => item.id === resourceId) ?? null;
  const nowIso = new Date(nowMs).toISOString();
  const [probe, setProbe] = useState<number | null>(null);

  if (!load) return null;
  const errorText = snapshot ? localizedLoadError(snapshot, t.load) : null;
  const errorBlock = errorText ? (
    <>
      <p className="note err" role="alert">
        {errorText}
      </p>
      <button className="pill" type="button" onClick={() => void load.controller.retry()}>
        {t.load.retry}
      </button>
    </>
  ) : null;
  if (!history || !row) {
    if (errorBlock) {
      return (
        <div className="lsec" data-probe="1">
          {errorBlock}
        </div>
      );
    }
    return snapshot?.loading ? <p className="note">{t.load.loadingHistory}</p> : null;
  }
  if (row.outage || !row.measurement) return null;

  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const chart = event.currentTarget.querySelector<HTMLElement>(".lc .ct");
    if (!chart) return;
    const rect = chart.getBoundingClientRect();
    if (rect.width <= 0) return;
    setProbe(Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width)));
  };

  const stale = row.status === "stale";
  const memoryText =
    row.memoryUsedGb !== null && row.memoryTotalGb !== null
      ? `${formatDecimal(row.memoryUsedGb, locale)} ${t.load.of(
          `${formatDecimal(row.memoryTotalGb, locale)}${LOAD_NBSP}${t.load.gb}`,
        )}`
      : null;
  const cpuText = row.cpuPercent !== null ? formatLoadPercent(row.cpuPercent, locale) : null;

  return (
    <div
      className={`lsec ${stale ? "stale" : ""}`}
      data-probe="1"
      onPointerMove={onPointerMove}
      onPointerLeave={() => setProbe(null)}
    >
      {errorBlock}
      <div className="seg" role="group" aria-label={t.load.periodAria}>
        {loadRangeLabels(t.load).map(([value, label]) => (
          <button
            key={value}
            type="button"
            aria-pressed={range === value}
            onClick={() => void load.controller.setRange(value)}
          >
            {label}
          </button>
        ))}
      </div>
      <div className="tmw">
        {probe !== null ? (
          <ProbeTime probe={probe} label={loadAtLabel(range, nowMs, probe, nowIso, locale)} />
        ) : null}
      </div>

      {row.disks.length === 0 ? (
        <div className="lc w">
          <div className="lh">
            <span>{t.load.disk}</span>
            <b>{t.load.noData}</b>
          </div>
          <p>{t.load.diskUnknown}</p>
        </div>
      ) : (
        row.disks.map((disk) => {
          const label =
            disk.mount === "/"
              ? row.disks.length > 1
                ? t.load.diskRoot
                : t.load.disk
              : disk.mount;
          if (!disk.known || disk.percent === null) {
            return (
              <div className="lc dim" key={disk.mount}>
                <div className="lh">
                  <span>{label}</span>
                  <b>{t.load.noData}</b>
                </div>
                <p>{t.load.diskUnknown}</p>
              </div>
            );
          }
          const free = disk.freeGb;
          const freeText =
            free !== null
              ? t.load.freeGb(formatGb(free, locale))
              : t.load.freePercent(formatLoadPercent(100 - disk.percent, locale));
          const forecast = history.forecast[row.id]?.find((item) => item.mount === disk.mount);
          const forecastText =
            forecast && forecast.days !== null
              ? t.load.forecastNote(daysLabel(forecast.days, locale).replace(" ", LOAD_NBSP))
              : "";
          const warn = disk.percent >= 85;
          return (
            <div
              className={`lc ${warn ? "w" : ""} ${disk.current ? "" : "dim"}`}
              key={disk.mount}
            >
              <div className="lh">
                <span>{label}</span>
                <b>{freeText}</b>
              </div>
              <LoadChart
                history={history}
                serverId={row.id}
                range={range}
                metric="disk"
                mount={disk.mount}
                nowMs={nowMs}
                tone={warn ? "yellow" : "green"}
                probe={probe}
              />
              <p>
                {t.load.usedDisk(
                  formatLoadPercent(disk.percent, locale),
                  disk.totalGb !== null ? formatGb(disk.totalGb, locale) : null,
                )}
                {forecastText}
                {disk.current ? "" : t.load.lastKnown}
              </p>
            </div>
          );
        })
      )}

      <div className={`lc ${(row.memoryPercent ?? 0) >= 90 ? "w" : ""}`}>
        <div className="lh">
          <span>{t.load.memory}</span>
          <b>{memoryText ?? t.load.noData}</b>
        </div>
        {memoryText ? (
          <LoadChart
            history={history}
            serverId={row.id}
            range={range}
            metric="mem"
            mount={row.primary?.mount}
            nowMs={nowMs}
            tone={toneFor(row, "mem")}
            probe={probe}
          />
        ) : null}
        <p>{peakNote(history, row, range, "mem", nowMs, nowIso, locale, t.load) ?? t.load.noMeasurementsPeriod}</p>
      </div>

      <div className={`lc ${(row.cpuPercent ?? 0) >= 90 ? "w" : ""}`}>
        <div className="lh">
          <span>{t.load.cpu}</span>
          <b>{cpuText ?? t.load.noData}</b>
        </div>
        {cpuText ? (
          <LoadChart
            history={history}
            serverId={row.id}
            range={range}
            metric="cpu"
            mount={row.primary?.mount}
            nowMs={nowMs}
            tone={toneFor(row, "cpu")}
            probe={probe}
          />
        ) : null}
        <p>{peakNote(history, row, range, "cpu", nowMs, nowIso, locale, t.load) ?? t.load.noMeasurementsPeriod}</p>
      </div>

      <LoadTicks range={range} nowMs={nowMs} />
    </div>
  );
}
