// TAS-1356/TAS-1364: панели, которых нет в общей resource/ — проверка копии
// и список «Без срока». Открывают ресурс общей панелью.
import type { CSSProperties } from "react";
import { rows, type Check, type Resource } from "../../contract/index";
import { daysLabel, toDayNumber } from "../../contract/dates";
import type { PultStateResponse } from "../state";
import { useLocale, useT } from "../i18n";
import { KindIcon, resourceIconName } from "../resource";

export function CheckPanelContent({
  checkId,
  state,
}: {
  checkId: string;
  state: PultStateResponse;
}) {
  const t = useT();
  const locale = useLocale();
  const m = t.calendar;
  const check = (state.checks ?? []).find((candidate) => candidate.id === checkId);
  if (!check) return <p className="note">{m.checkNotFound}</p>;
  const now = new Date(state.now);
  const row = rows(state, state.settings, now, locale).find(
    (candidate) => candidate.id === `backup:${check.id}`,
  );
  const failedFrom = check.lastSuccessAt ?? check.lastErrorAt;
  const failedSince = failedFrom ? toDayNumber(failedFrom) : null;
  const days = failedSince === null ? 0 : toDayNumber(now) - failedSince;
  const tone = row?.status === "red" ? "red" : "yellow";
  const title =
    tone === "red"
      ? days >= 1
        ? m.checkFailingDays(daysLabel(days, locale))
        : m.checkFailing
      : check.manual && check.lastSuccessAt
        ? (() => {
            const days = Math.max(0, toDayNumber(now) - toDayNumber(check.lastSuccessAt));
            return days >= 1
              ? m.checkManualDays(daysLabel(days, locale))
              : m.checkManualToday;
          })()
        : m.checkNotScheduled;
  return (
    <section className="when" style={{ "--tone": `var(--${tone})` } as CSSProperties}>
      <b>{title}</b>
    </section>
  );
}

export function ResourceListPanel({
  resources,
  checks,
  onOpen,
}: {
  resources: Resource[];
  checks?: readonly Check[];
  onOpen: (resource: Resource) => void;
}) {
  const t = useT();
  if (resources.length === 0) return <p className="note">{t.calendar.nothing}</p>;
  return (
    <>
      {resources.map((resource) => (
        <button
          key={resource.id}
          className="li"
          type="button"
          onClick={() => onOpen(resource)}
        >
          <span>
            <KindIcon name={resourceIconName(resource, checks)} size={18} />
            {resource.name}
          </span>
          <span className="num">{resource.note ?? ""}</span>
        </button>
      ))}
    </>
  );
}
