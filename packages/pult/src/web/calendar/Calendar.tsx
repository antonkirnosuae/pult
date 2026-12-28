// TAS-1356: вид «Календарь» — оплаты по дням месяца (десктоп: сетка с
// понедельника и живыми линиями; телефон: маленький месяц с метками и
// список по дням), месяц в адресе /calendar/ГГГГ-ММ.
import {
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import { dayOfMonth } from "../../contract/dates";
import type { Check, Locale } from "../../contract/index";
import { Icon } from "../icons";
import type { PanelOpenOptions, PanelSpec } from "../panels";
import { Strand } from "../Strand";
import type { StrandSpec, StrandTone } from "../strandEngine";
import type { PultStateResponse } from "../state";
import {
  buildDesktopLayout,
  buildPhoneLayout,
  FRAME_WIDTH,
  measureText,
  type PhoneLayout,
} from "./layout";
import {
  buildCalendarData,
  dayMonthLabel,
  monthShortLabel,
  monthTitle,
  shiftMonth,
  summaryParts,
  weekdayHeaders,
  weekdayShort,
  type CalendarData,
  type CalendarItem,
  type CalendarMonthParam,
} from "./model";
import { CheckPanelContent, ResourceListPanel } from "./panels";
import { KindIcon, resourceIconName, useResourcePanels } from "../resource";
import { useLocale, useT } from "../i18n";

export type CalendarViewProps = {
  state: PultStateResponse;
  phone: boolean;
  compact: boolean;
  month: CalendarMonthParam | null;
  onMonthChange: (month: CalendarMonthParam | null) => void;
  openPanel: (spec: PanelSpec, options?: PanelOpenOptions) => void;
};

function CalendarHead({
  data,
  onMonthChange,
}: {
  data: CalendarData;
  onMonthChange: (month: CalendarMonthParam | null) => void;
}) {
  const t = useT();
  const summary = summaryParts(data);
  const showSummary = summary.amounts.length > 0 || summary.withoutPrice !== null;
  const current = { year: data.year, month: data.month };
  return (
    <div className="ch0">
      <div className="cnav">
        <button
          className="x"
          type="button"
          aria-label={t.calendar.prevMonth}
          onClick={() => onMonthChange(shiftMonth(current, -1))}
        >
          <Icon name="chevron-left" size={20} />
        </button>
        <h2 aria-live="polite">{monthTitle(data.year, data.month, data.locale)}</h2>
        <button
          className="x"
          type="button"
          aria-label={t.calendar.nextMonth}
          onClick={() => onMonthChange(shiftMonth(current, 1))}
        >
          <Icon name="chevron-right" size={20} />
        </button>
        {data.cur ? null : (
          <button className="pill" type="button" onClick={() => onMonthChange(null)}>
            {t.calendar.today}
          </button>
        )}
      </div>
      <p className="sum">
        {showSummary ? (
          <>
            <span className="num">{summary.label}</span>
            {summary.amounts.map((amount) => (
              <b key={amount}>{amount}</b>
            ))}
            {summary.withoutPrice ? (
              <span className="num">{summary.withoutPrice}</span>
            ) : null}
          </>
        ) : null}
      </p>
    </div>
  );
}

function capStyle(item: CalendarItem): CSSProperties | undefined {
  if (item.tone === "red" && (item.long || item.past || item.down)) {
    return { color: "var(--red-ink)" };
  }
  return undefined;
}

function PhoneRow({
  item,
  showDate,
  A,
  dataF,
  onOpen,
  locale,
}: {
  item: CalendarItem;
  showDate: boolean;
  A: number;
  dataF?: string | undefined;
  onOpen: (item: CalendarItem) => void;
  locale: Locale;
}) {
  const big = item.tone !== "green" && !item.past;
  const capText = item.kind === "pay" ? item.hover ?? item.cap : item.cap;
  const priceText =
    item.kind === "pay" ? item.cap : item.kind === "paid" ? item.priceCap ?? "" : "";
  return (
    <button
      type="button"
      className={`cr hit ${big ? "hot" : ""} ${item.forecast || item.alien ? "fc" : ""}`}
      {...(item.past ? {} : { "data-t": item.tone })}
      data-k={item.key}
      {...(item.forecast ? { "data-dash": "1" } : {})}
      {...(showDate ? { "data-day": String(item.d) } : {})}
      onClick={() => onOpen(item)}
    >
      <span className="dd">
        {showDate ? (
          <>
            <b>{dayOfMonth(item.d)}</b>
            <small>{item.d < A ? monthShortLabel(item.d, locale) : weekdayShort(item.d, locale)}</small>
          </>
        ) : null}
      </span>
      <span className="tx">
        <span className="nm" {...(dataF ? { "data-f": dataF } : {})}>
          {item.icon ? <KindIcon name={item.icon} size={16} /> : null}
          {item.name}
        </span>
        <span className="cap" style={capStyle(item)}>
          {capText}
        </span>
      </span>
      <span className="pr">{priceText}</span>
    </button>
  );
}

function DesktopView({
  data,
  checks,
  compact,
  onMonthChange,
  openItem,
  openNoneList,
  openResource,
}: {
  data: CalendarData;
  checks: readonly Check[];
  compact: boolean;
  onMonthChange: (month: CalendarMonthParam | null) => void;
  openItem: (item: CalendarItem) => void;
  openNoneList: () => void;
  openResource: (resource: CalendarData["none"][number]) => void;
}) {
  const t = useT();
  const locale = useLocale();
  const weekdays = weekdayHeaders(locale);
  const gridRef = useRef<HTMLDivElement | null>(null);
  const [viewport, setViewport] = useState(FRAME_WIDTH);
  useLayoutEffect(() => {
    const scroll = gridRef.current?.closest<HTMLElement>(".scroll");
    if (!scroll) return;
    const update = () => {
      if (scroll.clientWidth > 0) setViewport(scroll.clientWidth);
    };
    update();
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, []);
  const layout = useMemo(
    () => buildDesktopLayout(data, compact, measureText, viewport),
    [data, compact, viewport],
  );
  const tailItems = data.none.slice(0, data.none.length > 6 ? 5 : 6);
  const renderedNames = new Set<string>();
  return (
    <>
      <CalendarHead data={data} onMonthChange={onMonthChange} />
      <div className="cgrid" ref={gridRef} style={{ height: layout.height }}>
        <Strand lines={layout.strands} rects={layout.rects} phone={false} />
        <div className="wd">
          {weekdays.map((title, index) => (
            <span key={title} style={{ left: layout.weekdayX[index] }}>
              {title}
            </span>
          ))}
        </div>
        {layout.weeks.map((week) => (
          <div className="wk" key={week.start} style={{ top: week.y, height: week.h }}>
            {week.days.map((day, index) => (
              <span
                key={day.d}
                className={`dn ${day.isToday ? "td" : ""} ${day.inMonth ? "" : "ot"}`}
                style={{ left: layout.weekdayX[index] }}
              >
                {day.label}
              </span>
            ))}
            {week.todayWeek ? (
              <i
                className={`tl ${data.now.length > 0 ? "dn1" : ""}`}
                style={{ left: week.tx }}
                data-f="line"
              />
            ) : null}
            {week.entries.map((entry) => {
              if (entry.x0 === null) return null;
              const item = entry.item;
              const markName =
                (item.first || item.long || item.now || item.down) &&
                !renderedNames.has(item.id);
              if (markName) renderedNames.add(item.id);
              return (
                <button
                  key={`${item.key}:${entry.lane}:${item.date}`}
                  type="button"
                  className={`ci ${entry.hot ? "hot" : ""} ${
                    item.forecast || item.alien ? "fc" : ""
                  }`}
                  style={{ left: entry.x0, top: entry.cy - 12 }}
                  data-k={item.key}
                  onClick={() => openItem(item)}
                >
                  <span className="nm" {...(markName ? { "data-f": `n${item.id}` } : {})}>
                    {item.icon ? <KindIcon name={item.icon} size={16} /> : null}
                    {item.name}
                  </span>
                  {compact ? null : (
                    <span className="cap" style={capStyle(item)}>
                      {item.kind === "pay" && item.hover !== null ? (
                        <span className="wh">
                          <span>{item.cap}</span>
                          <span>{item.hover}</span>
                        </span>
                      ) : (
                        item.cap
                      )}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        ))}
      </div>
      <div className="tail one">
        {data.none.length > 0 ? (
          <div className="rest">
            <h3>
              <span>
                {t.calendar.noDateTitle} <span className="num">{data.none.length}</span>
              </span>
            </h3>
            <div>
              {tailItems.map((resource) => (
                <button key={resource.id} type="button" onClick={() => openResource(resource)}>
                  <KindIcon name={resourceIconName(resource, checks)} size={14} />
                  {resource.name}
                </button>
              ))}
              {data.none.length > 6 ? (
                <button className="num" type="button" onClick={openNoneList}>
                  {t.calendar.more(data.none.length - 5)}
                </button>
              ) : null}
            </div>
          </div>
        ) : (
          <div />
        )}
      </div>
    </>
  );
}

function PhoneView({
  data,
  onMonthChange,
  openItem,
  openNoneList,
  openResource,
}: {
  data: CalendarData;
  onMonthChange: (month: CalendarMonthParam | null) => void;
  openItem: (item: CalendarItem) => void;
  openNoneList: () => void;
  openResource: (resource: CalendarData["none"][number]) => void;
}) {
  const t = useT();
  const locale = useLocale();
  const weekdays = weekdayHeaders(locale);
  const layout: PhoneLayout = useMemo(() => buildPhoneLayout(data), [data]);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const crsRef = useRef<HTMLDivElement | null>(null);
  const [lines, setLines] = useState<StrandSpec[]>([]);

  useLayoutEffect(() => {
    const crs = crsRef.current;
    if (!crs) return;
    const crsRect = crs.getBoundingClientRect();
    const next: StrandSpec[] = [];
    crs.querySelectorAll<HTMLElement>("[data-t]").forEach((row) => {
      const nm = row.querySelector<HTMLElement>(".nm");
      const cp = row.querySelector<HTMLElement>(".cap,.when2");
      const pr = row.querySelector<HTMLElement>(".pr");
      if (!nm || !pr) return;
      const nmRect = nm.getBoundingClientRect();
      const cpRect = cp ? cp.getBoundingClientRect() : null;
      const prRect = pr.getBoundingClientRect();
      const rowRect = row.getBoundingClientRect();
      const e = Math.max(nmRect.right, cpRect ? cpRect.right : 0) + 12;
      const to = prRect.left - 10;
      if (to - e <= 8) return;
      next.push({
        k: row.dataset.k ?? `${row.dataset.t}-${next.length}`,
        tone: (row.dataset.t as StrandTone | undefined) ?? "green",
        t: "h",
        x: e - crsRect.left,
        y: rowRect.top + rowRect.height / 2 - crsRect.top,
        dir: 1,
        len: to - e,
        both: true,
        dash: row.dataset.dash === "1",
      });
    });
    setLines((previous) =>
      JSON.stringify(previous) === JSON.stringify(next) ? previous : next,
    );
  });

  const scrollToDay = (d: number) => {
    const root = rootRef.current;
    if (!root) return;
    const row = root.querySelector<HTMLElement>(`.crs [data-day="${d}"]`);
    if (!row) return;
    const scroller = root.closest<HTMLElement>(".scroll");
    if (scroller) {
      const top =
        row.getBoundingClientRect().top -
        scroller.getBoundingClientRect().top +
        scroller.scrollTop -
        80;
      const reduced =
        typeof window !== "undefined" &&
        typeof window.matchMedia === "function" &&
        window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      try {
        scroller.scrollTo({ top: Math.max(0, top), behavior: reduced ? "auto" : "smooth" });
      } catch {
        scroller.scrollTop = Math.max(0, top);
      }
    }
    try {
      row.focus({ preventScroll: true });
    } catch {
      row.focus();
    }
  };

  const content: ReactNode[] = [];
  let previousDay: number | null = null;
  const renderedNames = new Set<string>();
  const pushRows = (items: CalendarItem[], prefix: string) => {
    items.forEach((item, index) => {
      const showDate = item.d !== previousDay;
      previousDay = item.d;
      const markName =
        (item.first || item.long) && !renderedNames.has(item.id);
      if (markName) renderedNames.add(item.id);
      content.push(
        <PhoneRow
          key={`${prefix}:${item.key}:${index}`}
          item={item}
          showDate={showDate}
          A={data.A}
          dataF={markName ? `n${item.id}` : undefined}
          onOpen={openItem}
          locale={locale}
        />,
      );
    });
  };
  pushRows(layout.before, "before");
  if (data.cur) {
    content.push(
      <div key="band" className="band">
        <span>{dayMonthLabel(data.T, locale)}</span>
      </div>,
    );
  }
  if (layout.after.length > 0) {
    pushRows(layout.after, "after");
  } else if (layout.before.length === 0) {
    content.push(
      <p key="none" className="none">
        {t.calendar.noPayments}
      </p>,
    );
  }

  return (
    <div className="calendar-view" ref={rootRef}>
      <CalendarHead data={data} onMonthChange={onMonthChange} />
      <div className="mini">
        <div className="mw">
          {weekdays.map((title) => (
            <span key={title}>{title}</span>
          ))}
        </div>
        <div className="mg">
          {layout.cells.map((cell) => {
            const inner = (
              <>
                <span>{cell.out ? "" : cell.day}</span>
                <em>
                  {cell.items.slice(0, 3).map((item, index) => (
                    <i
                      key={`${item.key}:${index}`}
                      className={item.forecast ? "fc" : item.tone}
                    />
                  ))}
                </em>
              </>
            );
            const classes = `md ${cell.isToday ? "td" : ""} ${cell.weekend ? "we" : ""}`;
            if (cell.items.length === 0) {
              return (
                <span key={cell.d} className={classes}>
                  {inner}
                </span>
              );
            }
            return (
              <button
                key={cell.d}
                type="button"
                className={classes}
                aria-label={`${dayMonthLabel(cell.d, locale)}, ${t.calendar.entriesAria(cell.items.length)}`}
                onClick={() => scrollToDay(cell.d)}
              >
                {inner}
              </button>
            );
          })}
        </div>
      </div>
      <div className="crs" ref={crsRef}>
        <Strand lines={lines} phone />
        {content}
      </div>
      <div className="tail">
        {data.none.length > 0 ? (
          <button className="more" type="button" onClick={openNoneList}>
            {t.calendar.noDateTitle} <span className="num">{data.none.length}</span>
            <Icon name="chevron-right" size={16} />
          </button>
        ) : (
          <div />
        )}
      </div>
    </div>
  );
}

export function CalendarView({
  state,
  phone,
  compact,
  month,
  onMonthChange,
  openPanel,
}: CalendarViewProps) {
  const t = useT();
  const locale = useLocale();
  const { openResource: openResourcePanel } = useResourcePanels();
  const data = useMemo(
    () => buildCalendarData(state, month, undefined, locale),
    [state, month, locale],
  );
  const openResource = (resource: CalendarData["none"][number]) => {
    openResourcePanel(resource.id, { replace: true });
  };
  const openNestedResource = (resource: CalendarData["none"][number]) => {
    openResourcePanel(resource.id);
  };
  const openItem = (item: CalendarItem) => {
    if (item.checkId && !item.resourceId) {
      openPanel(
        {
          title: item.name,
          sub: t.calendar.checkTitle,
          variant: "res",
          content: <CheckPanelContent checkId={item.checkId} state={state} />,
        },
        { replace: true },
      );
      return;
    }
    if (item.resourceId) {
      const resource = state.resources.find((candidate) => candidate.id === item.resourceId);
      if (resource) {
        openResource(resource);
        return;
      }
    }
    openPanel(
      {
        title: item.name,
        variant: "res",
        content: <p className="note">{t.calendar.noResourceData}</p>,
      },
      { replace: true },
    );
  };
  const openNoneList = () => {
    openPanel(
      {
        title: t.calendar.noDateTitle,
        variant: "res",
        content: (
          <ResourceListPanel
            resources={data.none}
            checks={state.checks ?? []}
            onOpen={openNestedResource}
          />
        ),
      },
      { replace: true },
    );
  };
  return phone ? (
    <PhoneView
      data={data}
      onMonthChange={onMonthChange}
      openItem={openItem}
      openNoneList={openNoneList}
      openResource={openResource}
    />
  ) : (
    <div className="calendar-view">
      <DesktopView
        data={data}
        checks={state.checks ?? []}
        compact={compact}
        onMonthChange={onMonthChange}
        openItem={openItem}
        openNoneList={openNoneList}
        openResource={openResource}
      />
    </div>
  );
}
