// TAS-1353: вид «Сроки». Строки и статусы приходят только из contract/rows;
// здесь раскладка, подписи, недели, дата по наведению/фокусу и живые линии.
import {
  Fragment,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
} from "react";
import {
  counts,
  rows as buildRows,
  toDayNumber,
  type Currency,
  type Row,
} from "../../contract/index";
import { Icon, type PultIconName } from "../icons";
import type { PanelOpenOptions, PanelSpec } from "../panels";
import { Strand } from "../Strand";
import type { StrandSpec } from "../strandEngine";
import type { PultStateResponse } from "../state";
import {
  activeServerIncident,
  describeBadRow,
  displayLabel,
  hasFreshMeasurement,
  payVerb,
  pluralServers,
  resourceForRow,
  resourceName,
  rowCaption,
  rowKindIcon,
  rowLeadingIcon,
  serverAnswers,
  serverWithoutData,
  todayLabel,
} from "./format";
import { computeMainLines, emptyDesktopLines, emptyPhoneLines } from "./geometry";
import {
  ApiError,
  KindIcon,
  ServerConnect,
  apiErrorMessage,
  findCreatedResource,
  isPlaceholderServer,
  postJson,
  useResourcePanels,
  useServerConnect,
  type PendingResourceCreate,
} from "../resource";
import { usePult } from "../pultContext";
import { useLocale, useT } from "../i18n";
import { FirstRunAi } from "./FirstRunAi";

export type DatesViewProps = {
  state: PultStateResponse;
  phone: boolean;
  compact: boolean;
  openPanel: (spec: PanelSpec, options?: PanelOpenOptions) => void;
  /** Перечитать состояние с сервера после создания ресурса. */
  onRefresh?: () => unknown;
};

const HORIZON = 30;

let measureCtx: CanvasRenderingContext2D | null | undefined;

function textWidth(text: string, px: number, weight: number): number {
  if (typeof document === "undefined") return text.length * px * 0.55;
  if (measureCtx === undefined) {
    try {
      measureCtx = document.createElement("canvas").getContext("2d");
    } catch {
      measureCtx = null;
    }
  }
  if (!measureCtx) return text.length * px * 0.55;
  measureCtx.font = `${weight} ${px}px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif`;
  return measureCtx.measureText(text).width * 1.02;
}

function cssVars(vars: Record<string, string | number>): CSSProperties {
  return vars as CSSProperties;
}

function PayAction({
  row,
  state,
  onOpen,
}: {
  row: Row;
  state: PultStateResponse;
  onOpen: (row: Row) => void;
}) {
  const t = useT();
  const locale = useLocale();
  const resource = resourceForRow(row, state);
  const url = resource?.consoleUrl?.trim();
  const label = payVerb(row, locale);
  if (url) {
    return (
      <a className="pill act" href={url} target="_blank" rel="noopener noreferrer">
        {label}
        <Icon name="external" size={16} />
      </a>
    );
  }
  return (
    <button
      className="pill act"
      type="button"
      aria-label={t.dates.payLinkMissing(label)}
      onClick={() => onOpen(row)}
    >
      {label}
      <Icon name="external" size={16} />
    </button>
  );
}

function When({ row }: { row: Row }) {
  const locale = useLocale();
  if (!row.dueLabel || !row.dateLabel) return null;
  return (
    <span className="when2">
      <span className="wh">
        <span>{displayLabel(row.dueLabel, locale)}</span>
        <span>{displayLabel(row.dateLabel, locale)}</span>
      </span>
    </span>
  );
}

function RowDetails({ row }: { row: Row }) {
  const locale = useLocale();
  return (
    <section
      className="when plain"
      style={cssVars({
        "--tone":
          row.status === "red"
            ? "var(--red)"
            : row.status === "yellow"
              ? "var(--yellow-line)"
              : "var(--strip)",
      })}
    >
      <b>{displayLabel(row.label, locale)}</b>
      {row.dueLabel ? (
        <p>
          <span>{displayLabel(row.dueLabel, locale)}</span>
          {row.dateLabel ? <span>{displayLabel(row.dateLabel, locale)}</span> : null}
        </p>
      ) : null}
    </section>
  );
}

function DatesMain({ state, phone, compact, openPanel }: DatesViewProps) {
  const { openResource } = useResourcePanels();
  const t = useT();
  const locale = useLocale();
  const m = t.dates;
  const now = useMemo(() => new Date(state.now), [state.now]);
  const rowList = useMemo(
    () => buildRows(state, state.settings, now, locale),
    [state, now, locale],
  );
  const today = toDayNumber(now);
  const [openWeek, setOpenWeek] = useState<number | null>(null);

  const bad = useMemo(() => {
    const badRows = rowList
      .filter((row) => row.section === "bad")
      // Как в макете: у лежащего сервера замер диска не показываем отдельной
      // строкой — его место занимает крупная строка поломки.
      .filter(
        (row) =>
          row.kind !== "disk" || !activeServerIncident(row.resourceId, state, now),
      );
    const outage: Row[] = [];
    const overdue: Row[] = [];
    const rest: Row[] = [];
    for (const row of badRows) {
      const incident =
        row.kind === "resource" && row.label === m.notResponding
          ? activeServerIncident(row.resourceId, state, now)
          : undefined;
      if (incident) outage.push(row);
      else if (
        row.kind === "resource" &&
        row.status === "red" &&
        row.due !== null &&
        toDayNumber(row.due) < today
      ) {
        overdue.push(row);
      } else {
        rest.push(row);
      }
    }
    const rank = (row: Row) => {
      if (row.kind === "backup") return 0;
      if (row.kind === "resource") return 1;
      if (row.kind === "disk") return 2;
      return 3;
    };
    rest.sort((a, b) => rank(a) - rank(b));
    return [...outage, ...overdue, ...rest];
  }, [rowList, state, now, today, m]);

  // Справа — все оплаты на 30 дней вперёд и все строки раздела pay (например,
  // при пороге доменов 60 дней срок через 45 дней), включая ресурс, который
  // сейчас лежит: строка берётся из rows(...), статус у неё свой (красный).
  const pay = useMemo(() => {
    const dueSoon = rowList.filter((row) => {
      if (row.kind !== "resource" || row.due === null) return false;
      const diff = toDayNumber(row.due) - today;
      return (diff >= 0 && diff <= HORIZON) || row.section === "pay";
    });
    return [...dueSoon].sort((a, b) => {
      const byDue = toDayNumber(a.due!) - toDayNumber(b.due!);
      if (byDue !== 0) return byDue;
      if (a.name !== b.name) return a.name < b.name ? -1 : 1;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
  }, [rowList, today]);
  const none = useMemo(() => {
    const list = rowList.filter((row) => row.section === "none");
    const order = new Map(state.resources.map((resource, index) => [resource.id, index]));
    return [...list].sort(
      (a, b) =>
        (order.get(a.resourceId ?? "") ?? Number.MAX_SAFE_INTEGER) -
        (order.get(b.resourceId ?? "") ?? Number.MAX_SAFE_INTEGER),
    );
  }, [rowList, state.resources]);
  const far = useMemo(() => rowList.filter((row) => row.section === "far"), [rowList]);

  const alive = useMemo(
    () => rowList.filter((row) => serverAnswers(row, state, now)).length,
    [rowList, state, now],
  );
  const withoutData = useMemo(
    () => rowList.filter((row) => serverWithoutData(row, state, now)).length,
    [rowList, state, now],
  );
  const freshMeasurement = useMemo(
    () => hasFreshMeasurement(rowList, state, now),
    [rowList, state, now],
  );
  const rowCounts = useMemo(() => counts(rowList), [rowList]);
  const calm =
    freshMeasurement && rowCounts.red === 0 && rowCounts.yellow === 0
      ? m.calm
      : t.common.statusNoData;
  const aliveLine = (
    <>
      {alive} {pluralServers(alive, locale)}
      {withoutData > 0 ? (
        <>
          {" "}
          <span className="nodata">{m.noDataCount(withoutData)}</span>
        </>
      ) : null}
    </>
  );

  const firstBig = useMemo(() => pay.find((row) => row.status === "yellow"), [pay]);
  // Геометрия сетки и шага горизонта повторяет CSS-правила вида: на узком
  // десктопе (701–1023) и с открытой панелью правая колонка уже, а запас под
  // срок/цену не даёт строке вылезти за экран или под панель.
  const viewportWidth = typeof window === "undefined" ? 1440 : window.innerWidth;
  let padLeft = 60;
  let leftCol = 504;
  let W = 19;
  if (phone) {
    W = 4.4;
  } else if (compact) {
    if (viewportWidth >= 1424) {
      padLeft = 24;
      leftCol = 360;
      W = 13;
    } else {
      padLeft = 16;
      const content = Math.max(0, viewportWidth - padLeft - 460);
      leftCol = content * 0.26;
      const rightCol = content - leftCol;
      W = Math.min(13, Math.max(0, rightCol - 230) / HORIZON);
    }
  } else if (viewportWidth < 1024) {
    padLeft = 16;
    leftCol = Math.min(504, viewportWidth * 0.42);
    const rightCol = Math.max(0, viewportWidth - padLeft * 2 - leftCol);
    W = Math.min(19, Math.max(0, rightCol - 230) / HORIZON);
  } else {
    const rightCol = Math.max(0, viewportWidth - 120 - 504);
    W = Math.min(19, rightCol / HORIZON);
  }
  const axisX = padLeft + leftCol;

  const openRow = useCallback(
    (row: Row, replace = true) => {
      const resource = resourceForRow(row, state);
      if (resource) {
        openResource(resource.id, replace ? { replace: true } : {});
        return;
      }
      openPanel(
        {
          title: resourceName(row, locale),
          content: <RowDetails row={row} />,
        },
        replace ? { replace: true } : undefined,
      );
    },
    [openPanel, openResource, state, locale],
  );

  const openList = useCallback(
    (title: string, list: Row[]) => {
      openPanel(
        {
          title,
          content: (
            <>
              {list.map((row) => {
                const icon = rowLeadingIcon(row, state, locale);
                return (
                  <button className="li" type="button" key={row.id} onClick={() => openRow(row, false)}>
                    <span>
                      {icon ? <KindIcon name={icon} size={18} /> : null}
                      {row.name}
                    </span>
                    <span className="num">
                      {displayLabel(row.dueLabel ?? row.label, locale)}
                    </span>
                  </button>
                );
              })}
            </>
          ),
        },
        { replace: true },
      );
    },
    [openPanel, openRow, locale, state],
  );

  const renderPayRow = (row: Row) => {
    const name = row.name;
    const due = row.due === null ? 0 : toDayNumber(row.due);
    const diff = due - today;
    const w = Math.min(HORIZON, Math.max(0, diff)) * W;
    const z: "big" | "mid" | "low" =
      row === firstBig ? "big" : row.status === "yellow" || diff <= 7 ? "mid" : "low";
    const px = { big: 28, mid: phone ? 16 : 17, low: 14 }[z];
    const weight = { big: 600, mid: 500, low: 400 }[z];
    const iconSize = { big: 24, mid: 18, low: 16 }[z];
    const icon = rowLeadingIcon(row, state, locale);
    const inner =
      !phone && w >= textWidth(name, px, weight) + 26 + (icon ? iconSize + 8 : 0);
    const tone =
      row.status === "red"
        ? "red"
        : row.status === "yellow"
          ? "yellow"
          : row.ownership === "other"
            ? "soft"
            : "strip";
    const className = [
      "row",
      "pay",
      z,
      inner ? "in" : "out",
      row.ownership === "other" ? "alien" : "",
    ]
      .filter(Boolean)
      .join(" ");
    return (
      <div
        key={row.id}
        className={className}
        data-t={row.status}
        data-k={name}
        style={cssVars({ "--w": `${w}px`, "--tone": `var(--${tone})` })}
      >
        <button className="hit" type="button" onClick={() => openRow(row)}>
          <i className="bar" data-f={`b${row.id}`} />
          <span className="nm" data-f={`n${row.id}`} title={name}>
            {icon ? <KindIcon name={icon} size={iconSize} /> : null}
            {name}
          </span>
          <When row={row} />
          <span className="pr">{rowCaption(row, locale)}</span>
        </button>
        {z === "big" && !compact ? (
          <PayAction row={row} state={state} onOpen={openRow} />
        ) : null}
      </div>
    );
  };

  const renderWeek = (range: [number, number], index: number, later: Row[]) => {
    const [a, b] = range;
    const group = later.filter((row) => {
      const diff = toDayNumber(row.due!) - today;
      return diff >= a && diff <= b;
    });
    if (group.length === 0) return null;
    const open = openWeek === index;
    const label = m.inDaysRange(a, b);
    const inner = !phone && b * W >= textWidth(label, 17, 500) + 26;
    const tone = group.some((row) => row.status === "yellow") ? "yellow" : "green";
    return (
      <Fragment key={`week-${index}`}>
        <div
          className={`row pay mid week ${inner ? "in" : "out"}`}
          data-t={tone}
          data-k={`w${index}`}
          style={cssVars({ "--w": `${b * W}px`, "--tone": "var(--strip)" })}
        >
          <button
            className="hit"
            type="button"
            aria-expanded={open}
            onClick={() => setOpenWeek(open ? null : index)}
          >
            <i className="bar" />
            <span className="nm">{label}</span>
            <span className="pr">
              {group.length}
              <Icon name={open ? "chevron-up" : "chevron-down"} size={16} />
            </span>
          </button>
        </div>
        {open ? group.map((row) => renderPayRow(row)) : null}
      </Fragment>
    );
  };

  const payRows = useMemo(() => {
    if (pay.length <= 14) return null;
    const near = pay.filter((row) => {
      const diff = toDayNumber(row.due!) - today;
      return row.status === "yellow" || diff <= 7;
    });
    const later = pay.filter((row) => !near.includes(row));
    return (
      <>
        {near.map((row) => renderPayRow(row))}
        {(
          [
            [8, 14],
            [15, 21],
            [22, 30],
          ] as Array<[number, number]>
        ).map((range, index) => renderWeek(range, index, later))}
      </>
    );
  }, [pay, today, openWeek, firstBig, phone, compact, state, now, W, locale, m]);

  const renderBadRow = (row: Row) => {
    const view = describeBadRow(row, state, now, locale);
    const fell = view.outage;
    const fullW = view.days > 0 && !fell ? view.days * W : 0;
    const pxName = fell ? 28 : 16;
    const weightName = fell ? 600 : 500;
    const nameWidth = textWidth(view.name, pxName, weightName);
    const leadingIcon = rowLeadingIcon(row, state, locale);
    const leadingSize = fell ? 24 : 18;
    const nw = nameWidth + (leadingIcon ? leadingSize + 8 : 0);
    const inner = !phone && fullW >= nw + 26;
    // С открытой панелью колонка узкая: имя важнее, поэтому полоса короче на
    // столько, сколько имени не хватает. Имя поверх полосы не кладём.
    const w = compact && !inner ? Math.min(fullW, Math.max(0, leftCol - nw - 26)) : fullW;
    const cin = inner && w >= nw + textWidth(view.say, 14, 400) + 38;
    const tone = row.status === "yellow" ? "pale" : row.status;
    const kindIcon = rowKindIcon(row, locale);
    const className = [
      "row",
      "bad",
      fell ? "big down" : "mid",
      inner ? "in" : "out",
      cin ? "cin" : "",
      view.overdue ? "haspay" : "",
    ]
      .filter(Boolean)
      .join(" ");
    return (
      <div
        key={row.id}
        className={className}
        data-t={row.status}
        data-k={view.name}
        style={cssVars({ "--w": `${w}px`, "--tone": `var(--${tone})` })}
      >
        <button className="hit" type="button" onClick={() => openRow(row)}>
          <i className={`bar${view.days > 0 ? "" : " dot"}`} data-f={`b${view.name}`} />
          <span className="nm" data-f={`n${view.name}`} title={view.name}>
            {leadingIcon ? <KindIcon name={leadingIcon} size={leadingSize} /> : null}
            {view.name}
          </span>
          <span className="cap">
            {kindIcon ? <KindIcon name={kindIcon} size={16} className="ic" /> : null}
            {view.say}
          </span>
        </button>
        {view.overdue && !compact ? (
          <PayAction row={row} state={state} onOpen={openRow} />
        ) : null}
        {fell && view.fell.length > 0 ? (
          <ul className="fell" aria-label={m.downWith}>
            {view.fell.map((item, index) => (
              <li key={`${item}-${index}`}>{item}</li>
            ))}
          </ul>
        ) : null}
      </div>
    );
  };

  const rest = (title: string, list: Row[], id: string) => {
    if (list.length === 0) return <div key={id} />;
    if (phone) {
      return (
        <button className="more" type="button" key={id} onClick={() => openList(title, list)}>
          {title} <span className="num">{list.length}</span>
          <Icon name="chevron-right" size={16} />
        </button>
      );
    }
    const shown = list.slice(0, list.length > 6 ? 5 : 6);
    return (
      <div className="rest" key={id}>
        <h3>
          <span>
            {title} <span className="num">{list.length}</span>
          </span>
        </h3>
        <div>
          {shown.map((row) => {
            const icon = rowLeadingIcon(row, state, locale);
            return (
              <button key={row.id} type="button" onClick={() => openRow(row)}>
                {icon ? <KindIcon name={icon} size={14} /> : null}
                {row.name}
              </button>
            );
          })}
          {list.length > 6 ? (
            <button className="num" type="button" onClick={() => openList(title, list)}>
              {m.more(list.length - 5)}
            </button>
          ) : null}
        </div>
      </div>
    );
  };

  const rootRef = useRef<HTMLDivElement | null>(null);
  const linesKeyRef = useRef("");
  const [lines, setLines] = useState<StrandSpec[]>([]);
  const [canvasHeight, setCanvasHeight] = useState<number | undefined>(undefined);
  const [layoutTick, setLayoutTick] = useState(0);

  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const scroll = root.closest(".scroll") as HTMLElement | null;
    if (!scroll) return;
    const next = computeMainLines(root, phone);
    const key = JSON.stringify(
      next.map((line) => [
        line.k,
        line.tone,
        line.t,
        line.t === "h" ? line.x : null,
        line.t === "h" ? line.y : null,
        line.t === "h" ? line.dir : null,
        line.t === "h" ? line.len : null,
        line.t === "h" ? line.dash : null,
      ]),
    );
    if (key !== linesKeyRef.current) {
      linesKeyRef.current = key;
      setLines(next);
    }
    const height = scroll.scrollHeight;
    setCanvasHeight((prev) => (prev === height ? prev : height));
  }, [state, phone, compact, openWeek, layoutTick]);

  useEffect(() => {
    let alive = true;
    const bump = () => {
      if (alive) setLayoutTick((tick) => tick + 1);
    };
    const root = rootRef.current;
    const scroll = root?.closest(".scroll") as HTMLElement | null;
    let observer: ResizeObserver | undefined;
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(bump);
      if (root) observer.observe(root);
      if (scroll) observer.observe(scroll);
    }
    if (typeof window !== "undefined") window.addEventListener("resize", bump);
    if (typeof document !== "undefined" && document.fonts?.ready) {
      void document.fonts.ready.then(bump).catch(() => {});
    }
    return () => {
      alive = false;
      observer?.disconnect();
      if (typeof window !== "undefined") window.removeEventListener("resize", bump);
    };
  }, []);

  return (
    <>
      <Strand
        lines={lines}
        phone={phone}
        axisX={axisX}
        {...(canvasHeight !== undefined ? { style: { height: canvasHeight } } : {})}
      />
      <div className={`dates-body${phone ? "" : " colm"}`} ref={rootRef}>
        <div className="axis">
          <section className="past">
            {bad.length > 0 ? (
              <>
                <h2>
                  <span>
                    {m.fixTitle} <span className="num">{bad.length}</span>
                  </span>
                </h2>
                {bad.map((row) => renderBadRow(row))}
                <p className="alive">
                  <Icon name="check" size={16} />
                  {aliveLine}
                </p>
              </>
            ) : (
              <div className="calm">
                <h2>
                  <span>
                    <Icon name="check-circle" size={28} />
                    {calm}
                  </span>
                </h2>
                <p className="alive">{aliveLine}</p>
              </div>
            )}
          </section>
          {phone ? (
            <div className="band">
              <span>{todayLabel(now, locale)}</span>
            </div>
          ) : (
            <div className="line" data-f="line">
              <span>{todayLabel(now, locale)}</span>
            </div>
          )}
          <section className="next">
            <h2>
              <span>
                {m.payTitle} <span className="num">{pay.length}</span>
              </span>
            </h2>
            {payRows ?? pay.map((row) => renderPayRow(row))}
          </section>
        </div>
        <div className="tail">
          {rest(m.noDueTitle, none, "none")}
          {rest(m.laterTitle, far, "far")}
        </div>
      </div>
    </>
  );
}

type AddKind = "server" | "domain" | "subscription" | "balance";

function parseAmount(raw: string): { price: number; currency: Currency } | null | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const currency: Currency = /[$]|usd|долл/i.test(trimmed)
    ? "USD"
    : /€|eur|евро/i.test(trimmed)
      ? "EUR"
      : "RUB";
  const cleaned = trimmed
    .replace(/\s+/g, "")
    .replace(/[₽$€]/g, "")
    .replace(/(?:руб\.?|р\.|usd|eur|долл\.?|евро)/gi, "")
    .replace(",", ".");
  if (!/^\d+(?:\.\d+)?$/.test(cleaned)) return null;
  const price = Number(cleaned);
  return Number.isFinite(price) && price >= 0 ? { price, currency } : null;
}

function FirstRunLanding({
  phone,
  onAi,
  onManual,
}: {
  phone: boolean;
  onAi: () => void;
  onManual: () => void;
}) {
  const m = useT().dates;
  const width = typeof window !== "undefined" ? window.innerWidth : 390;
  const desktopLines = useMemo(() => emptyDesktopLines(), []);
  const desktopAxisX = width < 1024 ? 16 + Math.min(504, width * 0.42) : 564;
  if (phone) {
    return (
      <div className="connect-flow s1">
        <div className="fb">
          <h2>{m.emptyTitle}</h2>
          <p className="ld">{m.emptyDescPhone}</p>
          <div className="bt">
            <button className="pill main lg" type="button" onClick={onAi}>
              {m.connectAi}
            </button>
            <button className="pill lg" type="button" onClick={onManual}>
              {m.addManual}
            </button>
          </div>
        </div>
      </div>
    );
  }
  return (
    <>
      <Strand lines={desktopLines} axisX={desktopAxisX} />
      <div className="connect-landing">
        <div className="lgd">
          <div>
            <h1>{m.emptyTitle}</h1>
            <p>{m.emptyDescShort}</p>
          </div>
          <i></i>
          <div>
            <p className="ld2">{m.emptyDescAi}</p>
            <div className="bt">
              <button className="pill main lg" type="button" onClick={onAi}>
                {m.connectAi}
              </button>
              <button className="pill lg" type="button" onClick={onManual}>
                {m.addManual}
              </button>
            </div>
          </div>
        </div>
      </div>
    </>
  );
}

function ManualAdd({
  state,
  phone,
  initialResourceId,
  onRefresh,
}: {
  state: PultStateResponse;
  phone: boolean;
  initialResourceId: string | null;
  onRefresh?: () => unknown;
}) {
  const t = useT();
  const locale = useLocale();
  const m = t.dates;
  const addKinds: Array<{
    kind: AddKind;
    label: string;
    icon: PultIconName;
    title: string;
    namePlaceholder: string;
  }> = [
    { kind: "server", label: m.kindServer, icon: "server", title: m.kindTitleServer, namePlaceholder: "" },
    { kind: "domain", label: m.kindDomain, icon: "globe", title: m.kindTitleDomain, namePlaceholder: "taskless.ru" },
    { kind: "subscription", label: m.kindSubscription, icon: "subscription", title: m.kindTitleSubscription, namePlaceholder: "Kimi Code" },
    { kind: "balance", label: m.kindBalance, icon: "wallet", title: m.kindTitleBalance, namePlaceholder: "Deepgram" },
  ];
  const now = useMemo(() => new Date(state.now), [state.now]);
  const [kind, setKind] = useState<AddKind>("server");
  const width = typeof window !== "undefined" ? window.innerWidth : 390;
  const desktopLines = useMemo(() => emptyDesktopLines(), []);
  const phoneLines = useMemo(() => emptyPhoneLines(width), [width]);
  const active = addKinds.find((item) => item.kind === kind) ?? addKinds[0]!;
  const desktopAxisX = width < 1024 ? 16 + Math.min(504, width * 0.42) : 564;

  const { controller } = usePult();
  const sessionExpired =
    useSyncExternalStore(
      controller.subscribe,
      controller.getSnapshot,
      controller.getSnapshot,
    ).phase === "login";
  const connect = useServerConnect(initialResourceId, onRefresh, {
    getResources: () => controller.getSnapshot().data?.resources ?? null,
    reloadResources: async () => {
      const loaded = await controller.load();
      return loaded ? controller.getSnapshot().data?.resources ?? null : null;
    },
  });
  const mountedRef = useRef(true);
  const uncertainCreateRef = useRef<{
    pending: PendingResourceCreate;
    payloadKey: string;
  } | null>(null);
  const patchTargetRef = useRef<{ id: string; kind: AddKind; name: string } | null>(null);

  const [name, setName] = useState("");
  const [due, setDue] = useState("");
  const [amount, setAmount] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Введённое в первую форму тоже не теряем, когда истекла сессия.
  useEffect(
    () => controller.watchPageInput(() => Boolean(name || due || amount)),
    [controller, name, due, amount],
  );

  const chooseKind = (next: AddKind) => {
    setKind(next);
    setFormError(null);
  };

  const patchResource = async (id: string, body: Record<string, unknown>): Promise<void> => {
    const response = await controller.request(`/api/resources/${encodeURIComponent(id)}`, {
      method: "PATCH",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(body),
    });
    if (response.ok) return;
    let code = "";
    try {
      const data = (await response.json()) as { error?: unknown };
      if (typeof data?.error === "string") code = data.error;
    } catch {
      // тело ответа не JSON — достаточно статуса
    }
    throw new ApiError(response.status, code);
  };

  const submitForm = async () => {
    if (submitting || sessionExpired) return;
    const trimmedName = name.trim();
    if (!trimmedName) {
      setFormError(m.nameRequired);
      return;
    }
    const parsedAmount = parseAmount(amount);
    if (parsedAmount === null) {
      setFormError(kind === "balance" ? m.balanceNumber : m.priceNumber);
      return;
    }
    const payload: Record<string, unknown> = {
      kind,
      name: trimmedName,
      period: kind === "balance" ? "none" : kind === "domain" ? "year" : "month",
    };
    if (due) payload.paidUntil = due;
    if (parsedAmount !== undefined && kind === "balance") {
      // Срок баланса сервер считает из остатка и расхода, поэтому дату
      // переводим в расход за день: иначе она потеряется.
      const days = due ? toDayNumber(due) - toDayNumber(now) : null;
      if (days !== null && (days <= 0 || parsedAmount.price === 0)) {
        setFormError(
          days <= 0 ? m.dateFuture : m.zeroBalanceNoDate,
        );
        return;
      }
      delete payload.paidUntil;
      payload.currency = parsedAmount.currency;
      payload.balance = {
        amount: parsedAmount.price,
        dailySpend: days === null ? null : parsedAmount.price / days,
        recordedAt: state.now,
        source: "manual",
      };
    } else if (parsedAmount !== undefined) {
      payload.price = parsedAmount.price;
      payload.currency = parsedAmount.currency;
    }
    const payloadKey = JSON.stringify(payload);
    setSubmitting(true);
    setFormError(null);

    // Форма уже переведена в правку найденного после потерянного ответа
    // ресурса: дальше только PATCH, без второго POST.
    const currentPatch = patchTargetRef.current;
    if (currentPatch && (currentPatch.kind !== kind || currentPatch.name !== trimmedName)) {
      patchTargetRef.current = null;
    }
    const activePatch = patchTargetRef.current;
    try {
      if (activePatch) {
        try {
          await patchResource(activePatch.id, payload);
        } catch (error) {
          if (!mountedRef.current || (error instanceof ApiError && error.status === 401)) return;
          setFormError(
            error instanceof ApiError
              ? apiErrorMessage(error, m.saveChangesFailed, locale)
              : m.saveChangesOffline,
          );
          return;
        }
        patchTargetRef.current = null;
        if (!mountedRef.current) return;
        setName("");
        setDue("");
        setAmount("");
        onRefresh?.();
        return;
      }

      const pendingCreate: PendingResourceCreate = {
        kind,
        name: trimmedName,
        hoster: null,
        baselineIds: new Set(),
      };
      if (uncertainCreateRef.current) {
        const pending = uncertainCreateRef.current;
        const reloaded = await controller.load();
        if (!reloaded) {
          if (mountedRef.current) {
            setFormError(m.checkAddedOffline);
          }
          return;
        }
        const fresh = controller.getSnapshot().data;
        const created = fresh ? findCreatedResource(fresh.resources, pending.pending) : null;
        uncertainCreateRef.current = null;
        if (created) {
          // Тот же ресурс (вид и имя совпали)? Тогда не заводим дубль: без
          // правок закрываем форму, с правками — PATCH найденного.
          if (pending.pending.kind === kind && pending.pending.name === trimmedName) {
            if (pending.payloadKey === payloadKey) {
              if (!mountedRef.current) return;
              setName("");
              setDue("");
              setAmount("");
              return;
            }
            patchTargetRef.current = { id: created.id, kind, name: trimmedName };
            try {
              await patchResource(created.id, payload);
            } catch (error) {
              if (!mountedRef.current || (error instanceof ApiError && error.status === 401)) return;
              setFormError(
                error instanceof ApiError
                  ? apiErrorMessage(error, m.saveChangesFailed, locale)
                  : m.saveChangesOffline,
              );
              return;
            }
            patchTargetRef.current = null;
            if (!mountedRef.current) return;
            setName("");
            setDue("");
            setAmount("");
            onRefresh?.();
            return;
          }
          // В перед повторе ввели совсем другой ресурс (другое имя или вид):
          // найденный оставляем как есть и создаём новый ниже.
        }
      }
      pendingCreate.baselineIds = new Set(
        (controller.getSnapshot().data ?? state).resources.map((item) => item.id),
      );
      try {
        await postJson("/api/resources", payload);
        uncertainCreateRef.current = null;
        patchTargetRef.current = null;
        if (!mountedRef.current) return;
        setName("");
        setDue("");
        setAmount("");
        onRefresh?.();
      } catch (error) {
        if (error instanceof ApiError && error.status === 401) {
          controller.expireSession();
          return;
        }
        if (!mountedRef.current) return;
        // 5xx и потеря связи — неопределённый исход: ресурс мог создаться.
        // Повтор сначала перечитает состояние. Явные 4xx — отказ.
        const uncertain = !(error instanceof ApiError) || error.status >= 500;
        if (uncertain) {
          uncertainCreateRef.current = { pending: pendingCreate, payloadKey };
        }
        setFormError(
          uncertain
            ? m.addUncertain
            : apiErrorMessage(error, m.addFailed, locale),
        );
      }
    } finally {
      if (mountedRef.current) setSubmitting(false);
    }
  };

  return (
    <>
      {!phone ? <Strand lines={desktopLines} axisX={desktopAxisX} /> : null}
      <div className="axis first">
        <section className="past">
          <h2 className="huge">{m.addTitle}</h2>
          <div className="kinds" role="group" aria-label={m.addKindsAria}>
            {addKinds.map((item) => (
              <button
                key={item.kind}
                type="button"
                data-a="kind"
                data-v={item.kind}
                aria-pressed={kind === item.kind}
                onClick={() => chooseKind(item.kind)}
              >
                <Icon name={item.icon} size={20} />
                {item.label}
              </button>
            ))}
          </div>
        </section>
        {phone ? (
          <div className="band live">
            <Strand lines={phoneLines} phone />
            <span>{todayLabel(now, locale)}</span>
          </div>
        ) : (
          <div className="line">
            <span>{todayLabel(now, locale)}</span>
          </div>
        )}
        <section className="next">
          {kind === "server" ? (
            <>
              <h2>{m.kindTitleServer}</h2>
              <ServerConnect connect={connect} />
            </>
          ) : (
            <>
              <h2>{active.title}</h2>
              <label className="fld">
                {m.nameLabel}
                <input
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                  placeholder={active.namePlaceholder}
                />
              </label>
              <label className="fld">
                {kind === "balance" ? m.balanceUntilLabel : m.paidUntilLabel}
                <input
                  type="date"
                  value={due}
                  onChange={(event) => setDue(event.target.value)}
                />
              </label>
              <label className="fld">
                {kind === "balance" ? m.balanceLabel : m.priceLabel}
                <input
                  inputMode="decimal"
                  value={amount}
                  onChange={(event) => setAmount(event.target.value)}
                  placeholder={m.pricePlaceholder}
                />
              </label>
              {formError ? (
                <p className="note" role="alert">
                  {formError}
                </p>
              ) : null}
              <button
                className="pill main"
                type="button"
                disabled={submitting || sessionExpired}
                onClick={() => void submitForm()}
              >
                {submitting ? m.adding : m.addButton}
              </button>
            </>
          )}
        </section>
      </div>
    </>
  );
}

/** Первый запуск: пусто или единственный ещё не подключённый сервер-заглушка. */
export function isFirstRunState(state: PultStateResponse): boolean {
  // Появился проект — ИИ уже начал заводить записи, показываем обычный экран
  // даже если ресурсов ещё нет.
  if (state.projects.length > 0) return false;
  if (state.resources.length === 0) return true;
  if (state.resources.length !== 1) return false;
  return isPlaceholderServer(state, state.resources[0]!);
}

function FirstRun({
  state,
  phone,
  initialResourceId,
  onRefresh,
}: {
  state: PultStateResponse;
  phone: boolean;
  initialResourceId: string | null;
  onRefresh?: () => unknown;
}) {
  const [step, setStep] = useState<"landing" | "ai" | "manual">("landing");
  if (step === "ai") return <FirstRunAi />;
  if (step === "manual") {
    return (
      <ManualAdd
        state={state}
        phone={phone}
        initialResourceId={initialResourceId}
        {...(onRefresh ? { onRefresh } : {})}
      />
    );
  }
  return (
    <FirstRunLanding
      phone={phone}
      onAi={() => setStep("ai")}
      onManual={() => setStep("manual")}
    />
  );
}

export function DatesView(props: DatesViewProps) {
  if (isFirstRunState(props.state)) {
    const initialResourceId =
      props.state.resources.length === 1 ? props.state.resources[0]!.id : null;
    return (
      <FirstRun
        state={props.state}
        phone={props.phone}
        initialResourceId={initialResourceId}
        {...(props.onRefresh ? { onRefresh: props.onRefresh } : {})}
      />
    );
  }
  return <DatesMain {...props} />;
}
