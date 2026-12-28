// TAS-1362: вид «Связи». Слева ресурсы, справа проекты, между ними живые
// струны Strand из оболочки (второго цикла кадров нет). Цвет/движение строки
// ресурса — resourceStatus, линии справа от проекта — projectStatus.
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type FocusEvent,
  type PointerEvent,
  type ReactNode,
} from "react";
import { dueLabel, type Resource } from "../../contract/index";
import { Icon } from "../icons";
import { Strand } from "../Strand";
import type { PanelOpenOptions, PanelSpec } from "../panels";
import type { PultStateResponse } from "../state";
import { buildLinksGeometry, sameGeometry, type LinksGeometry } from "./geometry";
import {
  buildLinksModel,
  parseStateNow,
  rowHeight,
  type LinkProject,
  type LinkResourceRow,
} from "./model";
import { openFreePanel, openProjectPanel } from "./panels";
import { KindIcon, useResourcePanels } from "../resource";
import { useLocale, useT } from "../i18n";
import type { Locale } from "../../contract/index";

export type LinksViewProps = {
  state: PultStateResponse;
  phone: boolean;
  compact?: boolean;
  openPanel: (spec: PanelSpec, options?: PanelOpenOptions) => void;
};

const PHONE_COLUMN = 48;
const PHONE_ROW = 58;

function keyOf(id: string): string {
  return id.replace(/ /g, "_");
}

function resourceKey(id: string): string {
  return `r:${keyOf(id)}`;
}

function projectKey(id: string): string {
  return `p:${keyOf(id)}`;
}

function toneColor(tone: "red" | "yellow" | null): string | undefined {
  return tone ? `var(--${tone}-ink)` : undefined;
}

function phoneFoot(row: LinkResourceRow, now: Date, locale: Locale, m: ReturnType<typeof useT>["links"]): string {
  if (row.down) return m.phoneDown;
  if (row.tone === "red") return m.phoneDebt;
  if (row.due) {
    const text = dueLabel(row.due, now, locale);
    return locale === "en"
      ? text.replace(/^in\s+/, "").replace(/months?.*/, m.phoneMonthShort)
      : text.replace(/^через\s+/, "").replace(/месяц.*/, m.phoneMonthShort);
  }
  return m.phoneNoDate;
}

function rowDataL(row: LinkResourceRow): string {
  return [resourceKey(row.id), ...row.projectIds.map(projectKey)].join(" ");
}

function projectDataL(project: LinkProject): string {
  return [projectKey(project.id), ...project.rows.map((row) => resourceKey(row.id))].join(" ");
}

function rowLitBy(row: LinkResourceRow, active: string | null): boolean {
  if (!active) return false;
  if (active.startsWith("r:")) return keyOf(row.id) === active.slice(2);
  if (active.startsWith("p:")) {
    return row.projectIds.some((projectId) => keyOf(projectId) === active.slice(2));
  }
  return false;
}

function projectLitBy(project: LinkProject, active: string | null): boolean {
  if (!active) return false;
  if (active.startsWith("p:")) return keyOf(project.id) === active.slice(2);
  if (active.startsWith("r:")) {
    return project.rows.some((row) => keyOf(row.id) === active.slice(2));
  }
  return false;
}

function highlightExists(
  model: ReturnType<typeof buildLinksModel>,
  active: string | null,
): boolean {
  if (!active) return false;
  if (active.startsWith("r:")) {
    return model.rows.some((row) => keyOf(row.id) === active.slice(2));
  }
  if (active.startsWith("p:")) {
    return model.projects.some((project) => keyOf(project.id) === active.slice(2));
  }
  return false;
}

export function LinksView({ state, phone, compact = false, openPanel }: LinksViewProps) {
  const t = useT();
  const locale = useLocale();
  const m = t.links;
  const now = useMemo(() => parseStateNow(state.now), [state.now]);
  const model = useMemo(() => buildLinksModel(state, now, locale), [state, now, locale]);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const { openResource: openResourcePanel } = useResourcePanels();

  const [phoneColWidth, setPhoneColWidth] = useState(PHONE_COLUMN);
  const [hoverLit, setHoverLit] = useState<string | null>(null);
  const [focusLit, setFocusLit] = useState<string | null>(null);
  const [pinned, setPinned] = useState<string | null>(null);
  const [openedResourceId, setOpenedResourceId] = useState<string | null>(null);

  const [geometry, setGeometry] = useState<LinksGeometry>({
    lines: [],
    width: 0,
    height: 0,
  });

  useEffect(() => {
    if (!compact) setOpenedResourceId(null);
  }, [compact]);

  const openResourceFromPage = useCallback(
    (resource: Resource) => {
      setOpenedResourceId(resource.id);
      openResourcePanel(resource.id, { replace: true });
    },
    [openResourcePanel],
  );

  const openNestedResource = useCallback(
    (resource: Resource) => {
      setOpenedResourceId(resource.id);
      openResourcePanel(resource.id);
    },
    [openResourcePanel],
  );

  const openProject = useCallback(
    (project: LinkProject) => {
      openProjectPanel(openPanel, project, openNestedResource, { replace: true });
    },
    [openPanel, openNestedResource],
  );

  useLayoutEffect(() => {
    if (!phone) {
      setPhoneColWidth(PHONE_COLUMN);
      return;
    }
    const root = rootRef.current;
    if (!root) return;
    const update = () => {
      const mp = root.querySelector<HTMLElement>(".mp");
      if (!mp) return;
      const style = getComputedStyle(mp);
      const padding =
        (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0);
      const available = mp.clientWidth - padding;
      const count = model.shared.length;
      const next =
        count > 0 && available > 0
          ? Math.min(PHONE_COLUMN, available / count)
          : PHONE_COLUMN;
      setPhoneColWidth((prev) => (Math.abs(prev - next) > 0.01 ? next : prev));
    };
    update();
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(update);
      const mp = root.querySelector<HTMLElement>(".mp");
      if (mp) observer.observe(mp);
    }
    window.addEventListener("resize", update);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", update);
    };
  }, [model.shared.length, phone]);

  const recompute = useCallback(() => {
    const root = rootRef.current;
    if (!root) return;
    const scroll = root.closest(".scroll") as HTMLElement | null;
    if (!scroll) return;
    const next = buildLinksGeometry({
      root,
      scroll,
      model,
      phone,
      compact,
      phoneColumn: phoneColWidth,
    });
    setGeometry((prev) => (sameGeometry(prev, next) ? prev : next));
  }, [compact, model, phone, phoneColWidth]);

  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const scroll = root.closest(".scroll") as HTMLElement | null;
    if (!scroll) return;
    recompute();

    let raf = 0;
    const schedule = () => {
      if (raf !== 0) return;
      if (typeof requestAnimationFrame !== "function") {
        recompute();
        return;
      }
      raf = requestAnimationFrame(() => {
        raf = 0;
        recompute();
      });
    };

    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(schedule);
      observer.observe(scroll);
      observer.observe(root);
    }
    window.addEventListener("resize", schedule);
    if (typeof document !== "undefined" && document.fonts?.ready) {
      void document.fonts.ready.then(schedule).catch(() => {});
    }
    return () => {
      if (raf !== 0 && typeof cancelAnimationFrame === "function") cancelAnimationFrame(raf);
      observer?.disconnect();
      window.removeEventListener("resize", schedule);
    };
  }, [recompute]);

  const panelActive = compact && openedResourceId ? resourceKey(openedResourceId) : null;
  const active = hoverLit ?? focusLit ?? pinned ?? panelActive;
  const hl = highlightExists(model, active);

  const onPointerOver = (event: PointerEvent<HTMLDivElement>) => {
    if (event.pointerType === "touch") return;
    const element = event.target instanceof Element ? event.target.closest("[data-h]") : null;
    setHoverLit(element ? element.getAttribute("data-h") : null);
  };

  const onPointerLeave = () => {
    setHoverLit(null);
  };

  const onFocus = (event: FocusEvent<HTMLDivElement>) => {
    const element = event.target instanceof Element ? event.target.closest("[data-h]") : null;
    setFocusLit(element ? element.getAttribute("data-h") : null);
  };

  const onBlur = (event: FocusEvent<HTMLDivElement>) => {
    const next = event.relatedTarget as Node | null;
    if (!next || !rootRef.current?.contains(next)) setFocusLit(null);
  };

  const onProjectClick = (project: LinkProject) => {
    if (phone) {
      openProject(project);
      return;
    }
    const key = projectKey(project.id);
    setPinned((prev) => (prev === key ? null : key));
  };

  const canvas = (
    <Strand
      lines={geometry.lines}
      phone={phone}
      style={geometry.height ? { height: `${geometry.height}px` } : {}}
    />
  );

  if (phone) {
    const projectIndex = new Map(model.projects.map((project, index) => [project.id, index]));
    const svgWidth = model.shared.length * phoneColWidth;
    const svgHeight = model.projects.length * PHONE_ROW;
    return (
      <>
        {canvas}
        <div
          className="links-view"
          ref={rootRef}
          onPointerOver={onPointerOver}
          onPointerLeave={onPointerLeave}
          onFocus={onFocus}
          onBlur={onBlur}
        >
          <div className={`mp ${hl ? "hl" : ""}`}>
            <div className="mh" style={{ width: `${svgWidth}px` }}>
              {model.shared.map((row, index) => {
                const lit = rowLitBy(row, active);
                return (
                  <button
                    key={row.id}
                    type="button"
                    className={`mcol ${row.tone ? "on" : ""} ${lit ? "lit" : ""}`}
                    data-h={resourceKey(row.id)}
                    data-l={rowDataL(row)}
                    data-a="open"
                    data-v={row.id}
                    onClick={() => openResourceFromPage(row.resource)}
                    style={{
                      left: `${index * phoneColWidth}px`,
                      width: `${phoneColWidth}px`,
                      color: row.tone ? `var(--${row.tone}-ink)` : undefined,
                    }}
                  >
                    <span data-f={`n${row.id}`}>
                      <KindIcon name={row.icon} size={14} />
                      {row.name}
                    </span>
                  </button>
                );
              })}
            </div>
            <div className="mb">
              <div className="mrows" style={{ marginRight: `${-svgWidth}px` }}>
                {model.projects.map((project) => {
                  const lit = projectLitBy(project, active);
                  return (
                    <button
                      key={project.id}
                      type="button"
                      className={`mrow ${lit ? "lit" : ""}`}
                      data-link-project-row={project.id}
                      data-h={projectKey(project.id)}
                      data-l={projectDataL(project)}
                      data-a="proj"
                      data-v={project.id}
                      style={{ height: `${PHONE_ROW}px` }}
                      onClick={() => onProjectClick(project)}
                    >
                      <b data-f={`p${project.id}`}>{project.name}</b>
                      <span style={{ color: toneColor(project.phoneNoteTone) }}>
                        {project.phoneNote ?? ""}
                      </span>
                    </button>
                  );
                })}
              </div>
              <svg width={svgWidth} height={svgHeight} aria-hidden="true">
                {model.shared.map((row, index) => (
                  <g
                    key={row.id}
                    style={
                      {
                        "--c": `var(--w-${row.status === "none" ? "idle" : row.status})`,
                      } as CSSProperties
                    }
                    className={row.tone ? "on" : undefined}
                  >
                    {row.projectIds.map((projectId) => {
                      const indexOf = projectIndex.get(projectId);
                      if (indexOf === undefined) return null;
                      return (
                        <circle
                          key={projectId}
                          cx={index * phoneColWidth + phoneColWidth / 2}
                          cy={(indexOf + 0.5) * PHONE_ROW}
                          r={row.tone ? 8 : 6}
                        />
                      );
                    })}
                  </g>
                ))}
              </svg>
            </div>
            <div className="mf">
              {model.shared.map((row) => (
                <span
                  key={row.id}
                  style={{
                    width: `${phoneColWidth}px`,
                    color: toneColor(row.tone),
                  }}
                >
                  {phoneFoot(row, now, locale, m)}
                </span>
              ))}
            </div>
          </div>
          <div className="tail">
            {model.free.length > 0 ? (
              <button
                type="button"
                className="more"
                onClick={() => openFreePanel(openPanel, openNestedResource, { replace: true }, locale)}
              >
                {m.noProject} <span className="num">{model.free.length}</span>
                <Icon name="chevron-right" size={16} />
              </button>
            ) : (
              <div />
            )}
          </div>
        </div>
      </>
    );
  }

  const gridHeight = Math.max(
    model.totalHeight,
    model.projects.length > 0 ? model.projects.length * 44 : 0,
  );
  const projectStep = model.projects.length > 0 ? gridHeight / model.projects.length : 0;
  const projectTop = (index: number) => projectStep * (index + 0.5);

  const freeTail: ReactNode =
    model.free.length > 0 ? (
      <div className="rest">
        <h3>
          <span>
            {m.noProject} <span className="num">{model.free.length}</span>
          </span>
        </h3>
        <div>
          {model.free.map((row) => (
            <button key={row.id} type="button" onClick={() => openResourceFromPage(row.resource)}>
              <KindIcon name={row.icon} size={14} />
              {row.name}
            </button>
          ))}
        </div>
      </div>
    ) : (
      <div />
    );

  return (
    <>
      {canvas}
      <div
        className="links-view"
        ref={rootRef}
        onPointerOver={onPointerOver}
        onPointerLeave={onPointerLeave}
        onFocus={onFocus}
        onBlur={onBlur}
      >
        <div
          className={`gr ${hl ? "hl" : ""}`}
          style={{ height: `${gridHeight}px` }}
        >
          <div className="grl">
            {model.rows.map((row) => {
              const lit = rowLitBy(row, active);
              return (
                <button
                  key={row.id}
                  type="button"
                  className={`${row.size} ${lit ? "lit" : ""}`}
                  data-link-row={row.id}
                  data-h={resourceKey(row.id)}
                  data-l={rowDataL(row)}
                  data-a="open"
                  data-v={row.id}
                  style={{ height: `${rowHeight(row.size)}px` }}
                  onClick={() => openResourceFromPage(row.resource)}
                >
                  <span className="cap" style={{ color: toneColor(row.tone) }}>
                    {row.hoverDate && row.dueText && row.dateText ? (
                      <span className="wh">
                        <span>{row.dueText}</span>
                        <span>{row.dateText}</span>
                      </span>
                    ) : (
                      row.say
                    )}
                  </span>
                  <span className="nm" data-f={`n${row.id}`}>
                    <KindIcon
                      name={row.icon}
                      size={{ big: 24, mid: 18, low: 16 }[row.size]}
                    />
                    {row.name}
                  </span>
                </button>
              );
            })}
          </div>
          <div className="gsp" />
          <div className="grp">
            {model.projects.map((project, index) => {
              const lit = projectLitBy(project, active);
              return (
                <button
                  key={project.id}
                  type="button"
                  className={`pj ${lit ? "lit" : ""}`}
                  data-link-project={project.id}
                  data-h={projectKey(project.id)}
                  data-l={projectDataL(project)}
                  data-a="proj"
                  data-v={project.id}
                  style={{ top: `${projectTop(index)}px` }}
                  onClick={() => onProjectClick(project)}
                >
                  <b data-f={`p${project.id}`}>{project.name}</b>
                  {project.fell ? (
                    <span style={{ color: "var(--red-ink)" }}>{project.fell}</span>
                  ) : null}
                </button>
              );
            })}
          </div>
        </div>
        <div className="tail one">{freeTail}</div>
      </div>
    </>
  );
}
