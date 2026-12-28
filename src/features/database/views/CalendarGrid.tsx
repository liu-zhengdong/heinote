import { ChevronLeft, ChevronRight } from "lucide-react";
import { useMemo, useState, type ReactNode } from "react";
import { isoDate } from "../../../core/inline-content";
import type { DatabaseProperty, NotePage } from "../../../core/types";
import {
  dateRange,
  localeWeekStart,
  monthGrid,
  propertyValue,
} from "../database-model";

export interface CalendarGridProps {
  rows: readonly NotePage[];
  property: DatabaseProperty;
  /** Show month navigation controls (false in static HTML exports). */
  interactive?: boolean;
  /** Optional action rendered inside each day cell (e.g. "+ New row" in edit mode). */
  renderDayAction?(dayKey: string, dayLabel: string): ReactNode;
  /** Renders one row pill inside a day cell (button in workspace, link in public/export). */
  renderItem(row: NotePage): ReactNode;
}

/** Shared month calendar grid used by both workspace `CalendarLayout` and
 *  read-only `PublicDatabase` (live public shares & offline HTML exports). */
export function CalendarGrid({
  rows,
  property,
  interactive = true,
  renderDayAction,
  renderItem,
}: CalendarGridProps) {
  const [cursor, setCursor] = useState(() => {
    const now = new Date();
    return { year: now.getFullYear(), month: now.getMonth() };
  });
  const lang = typeof navigator !== "undefined" ? navigator.language : "en";
  const weekStart = useMemo(() => localeWeekStart(lang), [lang]);
  const days = monthGrid(cursor.year, cursor.month, weekStart);
  const today = isoDate(new Date());

  const byDay = useMemo(() => {
    const map = new Map<string, NotePage[]>();
    for (const row of rows) {
      const value = propertyValue(row, property);
      // A range sits on the day it starts.
      const start = dateRange(value)?.start;
      if (!start) continue;
      const bucket = map.get(start);
      if (bucket) bucket.push(row);
      else map.set(start, [row]);
    }
    return map;
  }, [property, rows]);

  const month = new Intl.DateTimeFormat(undefined, { month: "long", year: "numeric" })
    .format(new Date(cursor.year, cursor.month, 1));
  const weekdays = days.slice(0, 7).map((day) => new Intl.DateTimeFormat(undefined, { weekday: "short" }).format(day));
  const step = (delta: number) => setCursor(({ year, month: current }) => {
    const next = new Date(year, current + delta, 1);
    return { year: next.getFullYear(), month: next.getMonth() };
  });

  return (
    <div className="db-cal">
      <div className="db-cal__bar">
        <strong className="db-cal__month">{month}</strong>
        {interactive ? (
          <span className="db-cal__nav">
            <button type="button" className="icon-btn icon-btn--sm" aria-label="Previous month" onClick={() => step(-1)}>
              <ChevronLeft size={15} />
            </button>
            <button
              type="button"
              className="btn db-cal__today"
              onClick={() => {
                const now = new Date();
                setCursor({ year: now.getFullYear(), month: now.getMonth() });
              }}
            >
              Today
            </button>
            <button type="button" className="icon-btn icon-btn--sm" aria-label="Next month" onClick={() => step(1)}>
              <ChevronRight size={15} />
            </button>
          </span>
        ) : null}
      </div>
      <div className="db-cal__grid" role="grid" aria-label={month}>
        {weekdays.map((weekday) => <span key={weekday} className="db-cal__weekday" role="columnheader">{weekday}</span>)}
        {days.map((day) => {
          const key = isoDate(day);
          const items = byDay.get(key) ?? [];
          const outside = day.getMonth() !== cursor.month;
          const label = new Intl.DateTimeFormat(undefined, { month: "long", day: "numeric" }).format(day);
          return (
            <div
              key={key}
              role="gridcell"
              aria-label={label}
              className={`db-cal__day ${outside ? "is-outside" : ""} ${key === today ? "is-today" : ""}`}
            >
              <span className="db-cal__date">{day.getDate()}</span>
              {renderDayAction?.(key, label)}
              {items.slice(0, 3).map((row) => renderItem(row))}
              {items.length > 3 ? <span className="db-cal__more">+{items.length - 3} more</span> : null}
            </div>
          );
        })}
      </div>
    </div>
  );
}
