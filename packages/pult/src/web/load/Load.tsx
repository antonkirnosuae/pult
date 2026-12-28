// TAS-1367: четвёртый вид «Нагрузка» — все серверы на одном экране.
// Слева история (процессор/память/место за период), справа — свободное место,
// память и процессор. Сверху хуже по месту или памяти; без замеров — внизу.
import {
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
} from "react";
import type { LoadRange } from "../../contract/index";
import { Icon } from "../icons";
import type { PanelOpenOptions, PanelSpec } from "../panels";
import { useResourcePanels } from "../resource/useResourcePanels";
import type { PultStateResponse } from "../state";
import { LoadChart, LoadTicks, ProbeTime } from "./charts";
import { useLoadAutoRefresh, useLoadOptional } from "./context";
import {
  LoadController,
  loadRangeLabels,
  localizedLoadError,
} from "./controller";
import { useLocale, useT } from "../i18n";
import { formatDecimal } from "../dates/format";
import type { Locale } from "../../contract/index";
import {
  buildLoadRows,
  formatGb,
  formatLoadPercent,
  loadAtLabel,
  toneFor,
  type LoadMetric,
  type LoadServerRow,
} from "./model";

export type LoadViewProps = {
  state: PultStateResponse;
  phone: boolean;
  compact: boolean;
  openPanel: (spec: PanelSpec, options?: PanelOpenOptions) => void;
};

function useLoadValue() {
  const optional = useLoadOptional();
  const [fallback] = useState(() => (optional ? null : new LoadController()));
  const controller = optional?.controller ?? fallback!;
  const snapshot = useSyncExternalStore(
    controller.subscribe,
    controller.getSnapshot,
    controller.getSnapshot,
  );
  return { controller, snapshot };
}

function percentText(value: number | null, locale: Locale): string {
  return value === null ? "" : formatLoadPercent(value, locale);
}

function rowSize(row: LoadServerRow): "big2" | "mid2" {
  return row.hot || row.outage ? "big2" : "mid2";
}

function freeText(row: LoadServerRow, locale: Locale, m: ReturnType<typeof useT>["load"]): string | null {
  if (row.outage || !row.measurement) return null;
  if (row.freeGb !== null) return formatGb(row.freeGb, locale);
  if (row.leftPercent !== null) return formatLoadPercent(row.leftPercent, locale);
  return m.noData;
}

function DesktopRow({
  row,
  compact,
  onOpen,
}: {
  row: LoadServerRow;
  compact: boolean;
  onOpen: (id: string) => void;
}) {
  const t = useT();
  const locale = useLocale();
  const W = compact ? 2.5 : 4.1;
  const size = rowSize(row);
  const liveData = row.measurement !== null && !row.outage;
  const barPx = liveData && row.leftPercent !== null ? Math.max(3, row.leftPercent) * W : 0;
  const fs = size === "big2" ? 22 : 16;
  const inner = barPx >= row.name.length * fs * 0.55 + 30;
  const free = freeText(row, locale, t.load);
  const mount =
    row.primary && row.primary.mount !== "/" && row.measurement ? row.primary.mount : null;
  const barTone =
    liveData && row.leftPercent !== null && row.leftPercent <= 15
      ? "yellow"
      : row.resource.ownership === "other"
        ? "soft"
        : "strip";
  const style = {
    "--w": `${barPx}px`,
    "--tone": `var(--${barTone})`,
  } as CSSProperties;
  return (
    <div
      className={`lr ${size} ${inner ? "in" : "out"} ${row.stale ? "stale" : ""} ${
        row.resource.ownership === "other" ? "alien" : ""
      }`}
      style={style}
    >
      <button
        className="hit"
        type="button"
        data-load-row={row.id}
        onClick={() => onOpen(row.id)}
      >
        <i className="bar" data-f={`b${row.id}`} />
        <span className="nm" data-f={`n${row.id}`}>
          {row.name}
        </span>
        {free !== null ? <span className="fr">{free}</span> : null}
        {mount ? <span className="when2 mnt">{mount}</span> : null}
        {row.reason ? (
          <span
            className="when2 sy"
            style={
              row.reasonTone === "red"
                ? { color: "var(--red-ink)" }
                : row.reasonTone === "yellow"
                  ? { color: "var(--yellow-ink)" }
                  : undefined
            }
          >
            {row.reason}
          </span>
        ) : null}
        {compact ? null : (
          <span className="nums">
            <span className={(row.memoryPercent ?? 0) >= 90 ? "y" : undefined}>
              {liveData ? percentText(row.memoryPercent, locale) : ""}
            </span>
            <span>{liveData ? percentText(row.cpuPercent, locale) : ""}</span>
          </span>
        )}
      </button>
    </div>
  );
}

function OffRow({
  row,
  onOpen,
}: {
  row: LoadServerRow;
  onOpen: (id: string) => void;
}) {
  const t = useT();
  return (
    <div className="lr off">
      <button className="hit" type="button" onClick={() => onOpen(row.id)}>
        <span className="nm" data-f={`n${row.id}`}>
          {row.name}
        </span>
        <span className="when2">{row.reason}</span>
      </button>
      {row.canConnect ? (
        <button className="pill act" type="button" onClick={() => onOpen(row.id)}>
          <Icon name="plus" size={16} />
          {t.load.connect}
        </button>
      ) : null}
    </div>
  );
}

function PhoneRow({
  row,
  metric,
  history,
  range,
  nowMs,
  onOpen,
}: {
  row: LoadServerRow;
  metric: LoadMetric;
  history: ReturnType<typeof useLoadValue>["snapshot"]["data"];
  range: LoadRange;
  nowMs: number;
  onOpen: (id: string) => void;
}) {
  const t = useT();
  const locale = useLocale();
  if (row.status === "nodata") {
    return (
      <div className="ph off">
        <button className="hit" type="button" onClick={() => onOpen(row.id)}>
          <span className="tx">
            <span className="nm">{row.name}</span>
            <span className="cap">{row.reason}</span>
          </span>
        </button>
        {row.canConnect ? (
          <button className="pill act" type="button" onClick={() => onOpen(row.id)}>
            <Icon name="plus" size={16} />
            {t.load.connect}
          </button>
        ) : null}
      </div>
    );
  }
  const liveData = row.measurement !== null && !row.outage;
  const value =
    metric === "disk"
      ? freeText(row, locale, t.load) ?? ""
      : row.outage || row.measurement === null
        ? ""
        : metric === "mem"
          ? percentText(row.memoryPercent, locale)
          : percentText(row.cpuPercent, locale);
  const memoryText =
    row.memoryUsedGb !== null && row.memoryTotalGb !== null
      ? `${formatDecimal(row.memoryUsedGb, locale)} ${t.load.of(formatGb(row.memoryTotalGb, locale))}`
      : null;
  const metricDetail =
    metric === "mem"
      ? memoryText
      : metric === "disk" && row.primary?.totalGb != null
        ? t.load.of(formatGb(row.primary.totalGb, locale))
        : "";
  const mountPrefix =
    metric === "disk" && row.primary && row.primary.mount !== "/"
      ? `${row.primary.mount}${row.reason ? ", " : ""}`
      : "";
  const cap = `${mountPrefix}${row.reason || metricDetail || ""}`;
  const barWidth =
    liveData && metric === "disk" && row.leftPercent !== null
      ? Math.max(3, row.leftPercent)
      : 0;
  const lowDisk =
    liveData && row.leftPercent !== null && row.leftPercent <= 15;
  const classes = [
    "ph",
    row.hot || row.outage ? "hot" : "",
    lowDisk ? "lowd" : "",
    row.stale ? "stale" : "",
    row.resource.ownership === "other" ? "alien" : "",
  ]
    .filter(Boolean)
    .join(" ");
  const phoneTone = lowDisk ? "yellow" : row.resource.ownership === "other" ? "soft" : "strip";
  return (
    <div
      className={classes}
      style={{ "--tone": `var(--${phoneTone})` } as CSSProperties}
    >
      <button
        className="hit"
        type="button"
        data-load-row={row.id}
        onClick={() => onOpen(row.id)}
      >
        {liveData && metric === "disk" ? (
          <span className="mb2">
            <i data-f={`b${row.id}`} style={{ width: `${barWidth}%` }} />
          </span>
        ) : null}
        <span className="tx">
          <span className="nm" data-f={`n${row.id}`}>
            {row.name}
          </span>
          <span
            className="cap"
            style={
              row.reasonTone === "red"
                ? { color: "var(--red-ink)" }
                : row.reasonTone === "yellow"
                  ? { color: "var(--yellow-ink)" }
                  : undefined
            }
          >
            {cap}
          </span>
        </span>
        {liveData && metric !== "disk" ? (
          <LoadChart
            history={history}
            serverId={row.id}
            range={range}
            metric={metric}
            mount={row.primary?.mount}
            nowMs={nowMs}
            tone={toneFor(row, metric)}
          />
        ) : null}
        <b className="fr">{value}</b>
      </button>
    </div>
  );
}

export function LoadView({ state, phone, compact }: LoadViewProps) {
  const t = useT();
  const locale = useLocale();
  const { controller, snapshot } = useLoadValue();
  const { openResource } = useResourcePanels();
  const openLoadResource = (id: string) =>
    openResource(id, { loadFirst: true, replace: true });
  const [metric, setMetric] = useState<LoadMetric>(() => (phone ? "disk" : "cpu"));
  const [probe, setProbe] = useState<number | null>(null);
  const now = useMemo(() => new Date(state.now), [state.now]);
  const nowMs = now.getTime();
  const nowIso = now.toISOString();
  const history = snapshot.data;
  const range = snapshot.range;

  useEffect(() => {
    void controller.ensure(controller.getSnapshot().range);
  }, [controller]);
  useLoadAutoRefresh(controller, true);

  const rows = useMemo(
    () => buildLoadRows(state, history, now, locale),
    [state, history, now, locale],
  );
  const onRows = rows.filter((row) => row.status !== "nodata");
  const offRows = rows.filter((row) => row.status === "nodata");

  const onPointerMove = (event: ReactPointerEvent<HTMLElement>) => {
    const chart = event.currentTarget.querySelector<HTMLElement>(".lch");
    if (!chart) return;
    const rect = chart.getBoundingClientRect();
    if (rect.width <= 0) return;
    setProbe(Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width)));
  };

  const periodButtons = (
    <div className="seg rg" role="group" aria-label={t.load.periodAria}>
      {loadRangeLabels(t.load).map(([value, label]) => (
        <button
          key={value}
          type="button"
          aria-pressed={range === value}
          onClick={() => void controller.setRange(value)}
        >
          {label}
        </button>
      ))}
    </div>
  );

  const errorText = localizedLoadError(snapshot, t.load);
  const errorNote = errorText ? (
    <p className="note err load-err" role="alert">
      {errorText}{" "}
      <button className="pill" type="button" onClick={() => void controller.retry()}>
        {t.load.retry}
      </button>
    </p>
  ) : null;
  const loadingNote =
    snapshot.loading && !history ? (
      <p className="note load-loading" role="status">
        {t.load.loadingHistory}
      </p>
    ) : null;

  if (phone) {
    const metrics: ReadonlyArray<readonly [LoadMetric, string]> = [
      ["disk", t.load.metricDisk],
      ["mem", t.load.metricMem],
      ["cpu", t.load.metricCpu],
    ];
    const periodWord =
      range === "day" ? t.load.forDay : range === "week" ? t.load.forWeek : t.load.forMonth;
    return (
      <div className="load-view">
        {errorNote}
        {loadingNote}
        <div className="pm1">
          <div className="seg mt" role="group" aria-label={t.load.showAria}>
            {metrics.map(([value, label]) => (
              <button
                key={value}
                type="button"
                aria-pressed={metric === value}
                onClick={() => setMetric(value)}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
        <p className="pcap">
          {metric === "disk" ? (
            <>
              <span />
              <span>{t.load.free}</span>
            </>
          ) : (
            <>
              <span>{periodWord}</span>
              <span>{t.load.now}</span>
            </>
          )}
        </p>
        <div className="phs">
          {rows.map((row) => (
            <PhoneRow
              key={row.id}
              row={row}
              metric={metric}
              history={history}
              range={range}
              nowMs={nowMs}
              onOpen={openLoadResource}
            />
          ))}
          {rows.length === 0 ? <p className="none">{t.load.noServers}</p> : null}
        </div>
      </div>
    );
  }

  const metrics: ReadonlyArray<readonly [LoadMetric, string]> = [
    ["cpu", t.load.metricCpu],
    ["mem", t.load.metricMem],
  ];

  return (
    <div className="load-view">
      {errorNote}
      {loadingNote}
      <div className="axis">
        <section
          className={`past ${probe !== null ? "pr1" : ""}`}
          data-probe="1"
          onPointerMove={onPointerMove}
          onPointerLeave={() => setProbe(null)}
        >
          <div className="ldh">
            <div className="seg mt" role="group" aria-label={t.load.showAria}>
              {metrics.map(([value, label]) => (
                <button
                  key={value}
                  type="button"
                  aria-pressed={metric === value}
                  onClick={() => setMetric(value)}
                >
                  {label}
                </button>
              ))}
            </div>
            {compact ? null : periodButtons}
          </div>
          <div className="lch">
            {onRows.map((row) => (
              <div
                key={row.id}
                className={`lr ${rowSize(row)} ${row.stale ? "stale" : ""}`}
              >
                <LoadChart
                  history={history}
                  serverId={row.id}
                  range={range}
                  metric={metric}
                  mount={row.primary?.mount}
                  nowMs={nowMs}
                  tone={toneFor(row, metric)}
                  probe={probe}
                />
              </div>
            ))}
            {probe !== null ? (
              <ProbeTime probe={probe} label={loadAtLabel(range, nowMs, probe, nowIso, locale)} />
            ) : null}
            <LoadTicks range={range} nowMs={nowMs} />
          </div>
        </section>
        <div className="line" data-f="line">
          <span>{t.load.current}</span>
        </div>
        <section className="next">
          <div className="ldr">
            <h2>
              <span>{t.load.freeHeading}</span>
            </h2>
            {compact ? null : (
              <span className="nums hd">
                <span>{t.load.memory}</span>
                <span>{t.load.cpu}</span>
              </span>
            )}
          </div>
          {onRows.map((row) => (
            <DesktopRow key={row.id} row={row} compact={compact} onOpen={openLoadResource} />
          ))}
          {offRows.length > 0 ? (
            <div className="offs">
              {offRows.map((row) => (
                <OffRow key={row.id} row={row} onOpen={openLoadResource} />
              ))}
            </div>
          ) : null}
          {rows.length === 0 ? <p className="none">{t.load.noServers}</p> : null}
        </section>
      </div>
    </div>
  );
}
