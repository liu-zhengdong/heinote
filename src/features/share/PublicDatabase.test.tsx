import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DatabaseProperty, NotePage } from "../../core/types";
import { CalendarGrid } from "../database/views/CalendarGrid";
import { CalendarLayout } from "../database/views/CalendarLayout";
import { PublicDatabase, type PublicDbContext } from "./PublicDatabase";

const DATE_PROP: DatabaseProperty = { id: "due", name: "日期", type: "date" };

function makePage(partial: Partial<NotePage> & { id: string }): NotePage {
  return {
    kind: "document",
    title: "",
    parent_id: null,
    archived: false,
    sort_order: 0,
    created_time: "2026-11-01T00:00:00Z",
    edited_time: "2026-11-01T00:00:00Z",
    ...partial,
  } as NotePage;
}

describe("CalendarGrid + CalendarLayout + PublicDatabase calendar parity", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 10, 15, 12, 0, 0));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const rows: NotePage[] = [
    makePage({ id: "r1", parent_id: "db1", title: "启动会", properties: { due: "2026-11-15" } }),
    makePage({ id: "r2", parent_id: "db1", title: "跨日评审", properties: { due: "2026-11-15/2026-11-18" } }),
    makePage({ id: "r3", parent_id: "db1", title: "", properties: { due: "2026-11-15" } }),
    makePage({ id: "r4", parent_id: "db1", title: "第四项溢出", properties: { due: "2026-11-15" } }),
    makePage({ id: "r5", parent_id: "db1", title: "无日期行", properties: { due: "" } }),
  ];

  it("buckets single/range start dates, caps 3 items per cell with overflow, and toggles nav by interactive", () => {
    const interactiveHtml = renderToStaticMarkup(
      <CalendarGrid
        rows={rows}
        property={DATE_PROP}
        renderItem={(row) => <span key={row.id} className="db-cal__item" data-page-id={row.id}>{row.title || "Untitled"}</span>}
      />,
    );
    expect(interactiveHtml).toContain("db-cal__nav");
    expect(interactiveHtml).toContain("is-today");
    expect(interactiveHtml).toContain("is-outside");
    expect(interactiveHtml).toContain("启动会");
    expect(interactiveHtml).toContain("跨日评审");
    expect(interactiveHtml).toContain("Untitled");
    expect(interactiveHtml).not.toContain("第四项溢出");
    expect(interactiveHtml).not.toContain("无日期行");
    expect(interactiveHtml).toContain("+1 more");

    const staticHtml = renderToStaticMarkup(
      <CalendarGrid
        rows={rows}
        property={DATE_PROP}
        interactive={false}
        renderItem={(row) => <span key={row.id} className="db-cal__item">{row.title}</span>}
      />,
    );
    expect(staticHtml).not.toContain("db-cal__nav");
  });

  it("CalendarLayout renders buttons and respects readOnly for day add controls", () => {
    const editableHtml = renderToStaticMarkup(
      <CalendarLayout
        rows={rows}
        properties={[DATE_PROP]}
        property={DATE_PROP}
        bare={new Set()}
        peekId={null}
        readOnly={false}
        reorderable={false}
        onOpen={() => {}}
        onAdd={() => {}}
        onReorderRow={() => {}}
      />,
    );
    expect(editableHtml).toContain("db-cal__add");
    expect(editableHtml).toContain('data-page-id="r1" data-block-name="r1"');

    const readOnlyHtml = renderToStaticMarkup(
      <CalendarLayout
        rows={rows}
        properties={[DATE_PROP]}
        property={DATE_PROP}
        bare={new Set()}
        peekId={null}
        readOnly
        reorderable={false}
        onOpen={() => {}}
        onAdd={() => {}}
        onReorderRow={() => {}}
      />,
    );
    expect(readOnlyHtml).not.toContain("db-cal__add");
    expect(readOnlyHtml).toContain("db-cal__nav");
  });

  it("PublicDatabase renders calendar view links via shared CalendarGrid in both live and offline modes", () => {
    const db = makePage({
      id: "db1",
      kind: "database",
      title: "排期日历",
      database: {
        title_name: "事项",
        properties: [DATE_PROP],
        views: [{ id: "cal", name: "日历", kind: "calendar", date_by: "due" }],
      },
    });
    const allPages = [db, ...rows];
    const context: PublicDbContext = {
      pages: new Map(allPages.map((p) => [p.id, p])),
      pageHref: (id) => `#page=${id}`,
      pageTitle: (p) => p.title,
      fileHref: (path) => `/files/${path}`,
    };

    const html = renderToStaticMarkup(
      <PublicDatabase database={db} pages={allPages} context={context} interactive={false} />,
    );
    expect(html).not.toContain("db-cal__nav");
    expect(html).not.toContain("db-cal__add");
    expect(html).toContain('<a class="db-cal__item" data-page-id="r1" href="#page=r1">启动会</a>');
    expect(html).toContain('<a class="db-cal__item" data-page-id="r3" href="#page=r3">Untitled</a>');
    expect(html).toContain("+1 more");
  });
});
