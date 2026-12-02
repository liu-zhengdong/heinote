import { request } from "../../platform/http";

export interface TodoLinkedPageDto {
  pageId: string;
  title: string;
  icon: string;
  status: "active" | "trashed" | "deleted";
}

export interface TodoDto {
  id: string;
  title: string;
  note: string;
  pinned: boolean;
  order: number;
  linkedPageIds: string[];
  linkedPages: TodoLinkedPageDto[];
  completed: boolean;
  completedAt: string | null;
  archived: boolean;
  archivedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface TodoDaySummary {
  date: string;
  count: number;
}

export interface TodoCounts {
  active: number;
  completed: number;
  trashed: number;
}

export interface TodoListResponse {
  todos: TodoDto[];
  counts: TodoCounts;
  days: TodoDaySummary[];
}

export type TodoNavTarget =
  | { kind: "active" }
  | { kind: "all-done" }
  | { kind: "day"; date: string };

export interface ListTodosOptions {
  space?: string;
  status?: "active" | "completed" | "all" | "trashed";
  date?: string;
  from?: string;
  to?: string;
  pageId?: string;
  q?: string;
  tzOffset?: number;
  limit?: number;
  signal?: AbortSignal;
}

export function listTodos(options: ListTodosOptions = {}): Promise<TodoListResponse> {
  const params = new URLSearchParams();
  if (options.space) params.set("space", options.space);
  if (options.status) params.set("status", options.status);
  if (options.date) params.set("date", options.date);
  if (options.from) params.set("from", options.from);
  if (options.to) params.set("to", options.to);
  if (options.pageId) params.set("pageId", options.pageId);
  if (options.q) params.set("q", options.q);
  const tzOffset = options.tzOffset ?? new Date().getTimezoneOffset();
  params.set("tzOffset", String(tzOffset));
  if (options.limit !== undefined) params.set("limit", String(options.limit));
  const qs = params.toString();
  return request<TodoListResponse>(qs ? `/api/v1/todos?${qs}` : "/api/v1/todos", {
    ...(options.signal ? { signal: options.signal } : {}),
  });
}

export function createTodo(input: {
  title: string;
  note?: string;
  pinned?: boolean;
  order?: number;
  linkedPageIds?: string[];
  completed?: boolean;
  completedAt?: string | null;
}): Promise<TodoDto> {
  return request<TodoDto>("/api/v1/todos", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function updateTodo(
  todoId: string,
  patch: {
    title?: string;
    note?: string;
    pinned?: boolean;
    order?: number;
    linkedPageIds?: string[];
    completed?: boolean;
    completedAt?: string | null;
  },
): Promise<TodoDto> {
  return request<TodoDto>(`/api/v1/todos/${encodeURIComponent(todoId)}`, {
    method: "PATCH",
    body: JSON.stringify(patch),
  });
}

export function trashTodo(todoId: string): Promise<{ ok: true; id: string; archived?: boolean }> {
  return request<{ ok: true; id: string; archived?: boolean }>(`/api/v1/todos/${encodeURIComponent(todoId)}`, {
    method: "DELETE",
  });
}

export function purgeTodo(todoId: string): Promise<{ ok: true; id: string; deleted?: boolean }> {
  return request<{ ok: true; id: string; deleted?: boolean }>(
    `/api/v1/todos/${encodeURIComponent(todoId)}?permanent=true`,
    { method: "DELETE" },
  );
}

export function restoreTodo(todoId: string): Promise<TodoDto> {
  return request<TodoDto>(`/api/v1/todos/${encodeURIComponent(todoId)}/restore`, {
    method: "POST",
  });
}
