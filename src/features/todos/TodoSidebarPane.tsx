import { Calendar, CheckCircle2, Circle } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { useUi } from "../../workspace/ui-context";
import { formatTodoDayLabel } from "../../core/todos";
import { listTodos, type TodoCounts, type TodoDaySummary } from "./todo-api";

export function TodoSidebarPane() {
  const { todoNav, setTodoNav, todoRefreshNonce, setDrawerOpen } = useUi();
  const [counts, setCounts] = useState<TodoCounts>({ active: 0, completed: 0, trashed: 0 });
  const [days, setDays] = useState<TodoDaySummary[]>([]);

  const loadSummary = useCallback(async (signal?: AbortSignal) => {
    try {
      const res = await listTodos({ status: "all", limit: 1, ...(signal ? { signal } : {}) });
      if (signal?.aborted) return;
      setCounts(res.counts);
      setDays(res.days);
    } catch {
      /* Preserve last loaded sidebar counts during transient offline periods. */
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void loadSummary(controller.signal);
    return () => controller.abort();
  }, [loadSummary, todoRefreshNonce]);

  const selectActive = () => {
    setTodoNav({ kind: "active" });
    setDrawerOpen(false);
  };

  const selectAllDone = () => {
    setTodoNav({ kind: "all-done" });
    setDrawerOpen(false);
  };

  const selectDay = (date: string) => {
    setTodoNav({ kind: "day", date });
    setDrawerOpen(false);
  };

  return (
    <div className="todo-sidebar" role="navigation" aria-label="极简待办导航">
      <div className="todo-sidebar__nav">
        <button
          type="button"
          className={`tree-row todo-sidebar__item ${todoNav.kind === "active" ? "is-selected" : ""}`}
          aria-current={todoNav.kind === "active" ? "page" : undefined}
          onClick={selectActive}
        >
          <span className="tree-row__glyph" aria-hidden="true"><Circle size={13} /></span>
          <span className="tree-row__title">待办</span>
          <span className="sidebar__view-count">{counts.active}</span>
        </button>
        <button
          type="button"
          className={`tree-row todo-sidebar__item ${todoNav.kind === "all-done" ? "is-selected" : ""}`}
          aria-current={todoNav.kind === "all-done" ? "page" : undefined}
          onClick={selectAllDone}
        >
          <span className="tree-row__glyph" aria-hidden="true"><CheckCircle2 size={13} /></span>
          <span className="tree-row__title">全部已完成</span>
          <span className="sidebar__view-count">{counts.completed}</span>
        </button>
      </div>

      <section className="sidebar__group todo-sidebar__days" aria-label="完成日志">
        <h3 className="sidebar__group-title"><span>完成日志</span></h3>
        {days.length ? (
          <div className="todo-sidebar__day-list">
            {days.map((day) => {
              const selected = todoNav.kind === "day" && todoNav.date === day.date;
              const label = formatTodoDayLabel(day.date);
              return (
                <button
                  key={day.date}
                  type="button"
                  data-todo-day={day.date}
                  className={`tree-row todo-sidebar__day ${selected ? "is-selected" : ""}`}
                  aria-current={selected ? "page" : undefined}
                  aria-label={`${label} (${day.date}) 完成 ${day.count} 项`}
                  onClick={() => selectDay(day.date)}
                >
                  <span className="tree-row__glyph" aria-hidden="true"><Calendar size={13} /></span>
                  <span className="tree-row__title">{label}</span>
                  <span className="sidebar__view-count">{day.count}</span>
                </button>
              );
            })}
          </div>
        ) : (
          <p className="sidebar__empty todo-sidebar__empty">完成待办后自动按日归档</p>
        )}
      </section>
    </div>
  );
}
