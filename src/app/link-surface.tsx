import { createContext, useContext } from "react";
import type { PaneId } from "../core/tab-layout";

/** Identifies the container a document or database editor is mounted inside so
 *  clicking an internal page link follows the right target:
 *  - `"pane"`: navigate directly inside this workspace pane (or active pane)
 *  - `"peek"`: follow inside the open Side Peek drawer without displacing the
 *    database table or todo list underneath. */
export type LinkSurface =
  | { kind: "pane"; paneId?: PaneId }
  | { kind: "peek" };

const DEFAULT_SURFACE: LinkSurface = { kind: "pane" };

export const LinkSurfaceContext = createContext<LinkSurface>(DEFAULT_SURFACE);

export function useLinkSurface(): LinkSurface {
  return useContext(LinkSurfaceContext);
}
