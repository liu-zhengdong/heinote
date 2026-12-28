import { Plus } from "lucide-react";
import type { DatabaseProperty } from "../../../core/types";
import { CalendarGrid } from "./CalendarGrid";
import { fullPage, type LayoutProps } from "./shared";

export function CalendarLayout({
  rows,
  property,
  onOpen,
  onAdd,
  readOnly,
}: LayoutProps & { property: DatabaseProperty }) {
  return (
    <CalendarGrid
      rows={rows}
      property={property}
      renderDayAction={readOnly ? undefined : (key, label) => (
        <button
          type="button"
          className="db-cal__add"
          aria-label={`New row on ${label}`}
          onClick={() => onAdd({ [property.id]: key })}
        >
          <Plus size={12} />
        </button>
      )}
      renderItem={(row) => (
        <button
          type="button"
          key={row.id}
          className="db-cal__item"
          data-page-id={row.id}
          data-block-name={row.id}
          onClick={(event) => onOpen(row.id, fullPage(event))}
        >
          {row.title || "Untitled"}
        </button>
      )}
    />
  );
}
