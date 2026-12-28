// TAS-1352: шапка Пульта — имя, счёт красных и жёлтых строк (counts),
// переключатель видов, «Ресурсы» с числом и настройки.
import { counts, rows } from "../contract/index";
import { Icon } from "./icons";
import { offlineLabel, type PultStateResponse } from "./state";
import { visibleResources } from "./resources/model";
import { hasFreshMeasurement } from "./dates/format";

export type ViewName = "time" | "links" | "cal" | "load";

export const VIEWS: ReadonlyArray<readonly [ViewName, string]> = [
  ["time", "Сроки"],
  ["links", "Связи"],
  ["cal", "Календарь"],
  ["load", "Нагрузка"],
];

export function ViewSwitch({
  view,
  onView,
}: {
  view: ViewName | "resources";
  onView: (view: ViewName) => void;
}) {
  return (
    <div className="seg views" role="group" aria-label="Вид">
      {VIEWS.map(([value, title]) => (
        <button
          key={value}
          type="button"
          aria-pressed={view === value}
          onClick={() => onView(value)}
        >
          {title}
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
  );
  const cnt = counts(rowList);
  const calmLabel = hasFreshMeasurement(rowList, state, now)
    ? "Всё в порядке"
    : "Проблем не видно, данных пока нет";
  const label =
    cnt.red || cnt.yellow
      ? `Красных ${cnt.red}, жёлтых ${cnt.yellow}`
      : calmLabel;
  const resourceCount = visibleResourceCount(state);

  return (
    <>
      <header className="top">
        <h1>Пульт</h1>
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
            <button className="x" type="button" aria-label="Все ресурсы" onClick={onResources}>
              <Icon name="search" size={20} />
            </button>
          )
        ) : (
          <button className="pill" type="button" onClick={onResources}>
            Ресурсы <span className="num">{resourceCount}</span>
          </button>
        )}
        <button className="x" type="button" aria-label="Настройки" onClick={onSettings}>
          <Icon name="settings" size={20} />
        </button>
      </header>
      {offlineSince !== null ? (
        <p className="net" role="status">
          {offlineLabel(offlineSince)}
        </p>
      ) : null}
    </>
  );
}
