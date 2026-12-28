// TAS-1352: шапка Пульта — имя, счёт красных и жёлтых строк (counts),
// переключатель видов, «Ресурсы» с числом и настройки.
import { counts, rows } from "../contract/index";
import { Icon } from "./icons";
import { offlineLabel, type PultStateResponse } from "./state";
import { visibleResources } from "./resources/model";
import { hasFreshMeasurement } from "./dates/format";
import { useLocale, useT } from "./i18n";
import type { Messages } from "../i18n";

export type ViewName = "time" | "links" | "cal" | "load";

const VIEW_ORDER: readonly ViewName[] = ["time", "links", "cal", "load"];

function viewTitle(t: Messages, view: ViewName): string {
  if (view === "time") return t.dates.title;
  if (view === "links") return t.links.title;
  if (view === "cal") return t.calendar.title;
  return t.load.title;
}

export function ViewSwitch({
  view,
  onView,
}: {
  view: ViewName | "resources";
  onView: (view: ViewName) => void;
}) {
  const t = useT();
  return (
    <div className="seg views" role="group" aria-label={t.common.viewGroup}>
      {VIEW_ORDER.map((value) => (
        <button
          key={value}
          type="button"
          aria-pressed={view === value}
          onClick={() => onView(value)}
        >
          {viewTitle(t, value)}
        </button>
      ))}
    </div>
  );
}

export function visibleResourceCount(state: PultStateResponse): number {
  return visibleResources(state).length;
}

export function Header({
  state,
  view,
  phone,
  offlineSince,
  firstRun = false,
  onView,
  onResources,
  onSettings,
}: {
  state: PultStateResponse;
  view: ViewName | "resources";
  phone: boolean;
  offlineSince: number | null;
  /** Первый вход: шапка как в макете — без счёта, видов и поиска на телефоне. */
  firstRun?: boolean;
  onView: (view: ViewName) => void;
  onResources: () => void;
  onSettings: () => void;
}) {
  const t = useT();
  const locale = useLocale();
  const now = new Date(state.now);
  const rowList = rows(
    {
      resources: state.resources,
      projects: state.projects,
      measurements: state.measurements,
      checks: state.checks,
      modelLimits: state.modelLimits,
      incidents: state.incidents,
      outages: state.outages ?? [],
    },
    state.settings,
    now,
    locale,
  );
  const cnt = counts(rowList);
  const calmLabel = hasFreshMeasurement(rowList, state, now)
    ? t.common.statusCalm
    : t.common.statusNoData;
  const label =
    cnt.red || cnt.yellow
      ? t.common.statusCounts(cnt.red, cnt.yellow)
      : calmLabel;
  const resourceCount = visibleResourceCount(state);

  return (
    <>
      <header className="top">
        <h1>{t.common.appName}</h1>
        {firstRun ? null : (
          <span className="sg" role="img" aria-label={label}>
            {cnt.red ? (
              <>
                <i className="red" />
                {cnt.red}
              </>
            ) : null}
            {cnt.yellow ? (
              <>
                <i className="yellow" />
                {cnt.yellow}
              </>
            ) : null}
            {!cnt.red && !cnt.yellow ? <i className="green" /> : null}
          </span>
        )}
        {phone || firstRun ? null : <ViewSwitch view={view} onView={onView} />}
        <span className="gap" />
        {phone ? (
          firstRun ? null : (
            <button
              className="x"
              type="button"
              aria-label={t.common.allResources}
              onClick={onResources}
            >
              <Icon name="search" size={20} />
            </button>
          )
        ) : (
          <button className="pill" type="button" onClick={onResources}>
            {t.common.resources} <span className="num">{resourceCount}</span>
          </button>
        )}
        <button
          className="x"
          type="button"
          aria-label={t.common.settings}
          onClick={onSettings}
        >
          <Icon name="settings" size={20} />
        </button>
      </header>
      {offlineSince !== null ? (
        <p className="net" role="status">
          {offlineLabel(offlineSince, locale)}
        </p>
      ) : null}
    </>
  );
}
