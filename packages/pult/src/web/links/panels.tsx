// TAS-1362/TAS-1364: панели проекта и «Без проекта» остаются в виде «Связи»
// и открывают ресурс общей панелью resource/. Содержимое читает живое
// состояние оболочки, поэтому после «Оплачено» и опроса список обновляется.
import { useMemo } from "react";
import type { Resource } from "../../contract/index";
import { usePult } from "../pultContext";
import type { PanelOpenOptions, PanelSpec } from "../panels";
import {
  buildLinksModel,
  parseStateNow,
  type LinkProject,
  type LinkResourceRow,
} from "./model";

export function ResourceRowButton({
  row,
  onOpen,
}: {
  row: LinkResourceRow;
  onOpen: (resource: Resource) => void;
}) {
  return (
    <button className="li" type="button" onClick={() => onOpen(row.resource)}>
      <span>{row.name}</span>
      <span
        className="num"
        style={row.tone ? { color: `var(--${row.tone}-ink)` } : undefined}
      >
        {row.hoverDate && row.dueText && row.dateText ? (
          <span className="wh">
            <span>{row.dueText}</span>
            <span>{row.dateText}</span>
          </span>
        ) : (
          row.say
        )}
      </span>
    </button>
  );
}

export function ProjectPanelContent({
  project,
  onOpenResource,
}: {
  project: LinkProject;
  onOpenResource: (resource: Resource) => void;
}) {
  const rows = [...project.rows].sort(
    (a, b) => a.dueSort - b.dueSort || a.id.localeCompare(b.id),
  );
  if (rows.length === 0) {
    return <p className="note">Нет ресурсов</p>;
  }
  return (
    <>
      {rows.map((row) => (
        <ResourceRowButton key={row.id} row={row} onOpen={onOpenResource} />
      ))}
    </>
  );
}

export function FreeListPanelContent({
  rows,
  onOpenResource,
}: {
  rows: LinkResourceRow[];
  onOpenResource: (resource: Resource) => void;
}) {
  if (rows.length === 0) {
    return <p className="note">Ресурсов без проекта нет</p>;
  }
  return (
    <>
      {rows.map((row) => (
        <ResourceRowButton key={row.id} row={row} onOpen={onOpenResource} />
      ))}
    </>
  );
}

function LiveProjectPanel({
  project,
  onOpenResource,
}: {
  project: LinkProject;
  onOpenResource: (resource: Resource) => void;
}) {
  const { state } = usePult();
  const now = useMemo(() => parseStateNow(state.now), [state.now]);
  const model = useMemo(() => buildLinksModel(state, now), [state, now]);
  const current = model.projects.find((item) => item.id === project.id) ?? project;
  return <ProjectPanelContent project={current} onOpenResource={onOpenResource} />;
}

function LiveFreePanel({
  onOpenResource,
}: {
  onOpenResource: (resource: Resource) => void;
}) {
  const { state } = usePult();
  const now = useMemo(() => parseStateNow(state.now), [state.now]);
  const model = useMemo(() => buildLinksModel(state, now), [state, now]);
  return <FreeListPanelContent rows={model.free} onOpenResource={onOpenResource} />;
}

export function openProjectPanel(
  openPanel: (spec: PanelSpec, options?: PanelOpenOptions) => void,
  project: LinkProject,
  onOpenResource: (resource: Resource) => void,
  options: PanelOpenOptions = {},
): void {
  openPanel(
    {
      title: project.name,
      ariaLabel: project.name,
      content: <LiveProjectPanel project={project} onOpenResource={onOpenResource} />,
    },
    options,
  );
}

export function openFreePanel(
  openPanel: (spec: PanelSpec, options?: PanelOpenOptions) => void,
  onOpenResource: (resource: Resource) => void,
  options: PanelOpenOptions = {},
): void {
  openPanel(
    {
      title: "Без проекта",
      ariaLabel: "Без проекта",
      content: <LiveFreePanel onOpenResource={onOpenResource} />,
    },
    options,
  );
}
