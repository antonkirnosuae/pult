// TAS-1356/TAS-1364: панели, которых нет в общей resource/ — проверка копии
// и список «Без срока». Открывают ресурс общей панелью.
import type { CSSProperties } from "react";
import { rows, type Resource } from "../../contract/index";
import { daysLabel, toDayNumber } from "../../contract/dates";
import type { PultStateResponse } from "../state";

export function CheckPanelContent({
  checkId,
  state,
}: {
  checkId: string;
  state: PultStateResponse;
}) {
  const check = (state.checks ?? []).find((candidate) => candidate.id === checkId);
  if (!check) return <p className="note">Проверка не найдена.</p>;
  const now = new Date(state.now);
  const row = rows(state, state.settings, now).find(
    (candidate) => candidate.id === `backup:${check.id}`,
  );
  const failedFrom = check.lastSuccessAt ?? check.lastErrorAt;
  const failedSince = failedFrom ? toDayNumber(failedFrom) : null;
  const days = failedSince === null ? 0 : toDayNumber(now) - failedSince;
  const tone = row?.status === "red" ? "red" : "yellow";
  const title =
    tone === "red"
      ? days >= 1
        ? `Не проходит ${daysLabel(days)}`
        : "Не проходит"
      : check.manual && check.lastSuccessAt
        ? (() => {
            const days = Math.max(0, toDayNumber(now) - toDayNumber(check.lastSuccessAt));
            return days >= 1 ? `Вручную, ${daysLabel(days)} назад` : "Вручную, сегодня";
          })()
        : "Копии нет по расписанию";
  return (
    <section className="when" style={{ "--tone": `var(--${tone})` } as CSSProperties}>
      <b>{title}</b>
    </section>
  );
}

export function ResourceListPanel({
  resources,
  onOpen,
}: {
  resources: Resource[];
  onOpen: (resource: Resource) => void;
}) {
  if (resources.length === 0) return <p className="note">Ничего нет.</p>;
  return (
    <>
      {resources.map((resource) => (
        <button
          key={resource.id}
          className="li"
          type="button"
          onClick={() => onOpen(resource)}
        >
          <span>{resource.name}</span>
          <span className="num">{resource.note ?? ""}</span>
        </button>
      ))}
    </>
  );
}
