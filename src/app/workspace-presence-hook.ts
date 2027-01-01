import { useEffect, useState } from "react";
import { pagePresenceAnchor, subscribeCollaboration } from "../collaboration/client";
import type { CollaboratorPresence } from "../core/types";
import { selectionPoints } from "../features/editor/selection";
import type { PlatformClient } from "../platform/client";

/** How often a window says where its caret is, at most: ten times a second,
 *  so a caret drawn elsewhere follows typing without a message a key. */
const SELECTION_MS = 100;

export function useWorkspacePresence(
  platform: PlatformClient | null,
  selectedPageId: string,
  presenceSpaceId: string | undefined,
): CollaboratorPresence[] {
  const [presence, setPresence] = useState<CollaboratorPresence[]>([]);

  useEffect(() => {
    if (!platform || !selectedPageId) {
      setPresence([]);
      return;
    }
    const spaceId = presenceSpaceId;
    let active = true;
    let unsubscribe: (() => void) | undefined;
    let selection = spaceId ? selectionPoints() : null;
    let said = "";
    let timer: ReturnType<typeof setTimeout> | null = null;
    let lastSaid = 0;

    const say = () => {
      timer = null;
      lastSaid = Date.now();
      const anchored = spaceId && selection ? pagePresenceAnchor(spaceId, selectedPageId, selection) : null;
      const nextPresence = anchored?.selection
        ? {
          pageId: selectedPageId,
          status: "editing" as const,
          ...(anchored.epoch !== undefined ? { epoch: anchored.epoch } : {}),
          ...(anchored.seq !== undefined ? { seq: anchored.seq } : {}),
          selection: anchored.selection,
        }
        : { pageId: selectedPageId, status: "viewing" as const };
      const text = JSON.stringify(nextPresence);
      if (text === said) return;
      said = text;
      void platform.presence.set(nextPresence, spaceId).catch(() => undefined);
    };

    const moved = () => {
      selection = selectionPoints();
      if (!timer) timer = setTimeout(say, Math.max(0, lastSaid + SELECTION_MS - Date.now()));
    };

    say();
    const stopCollab = spaceId ? subscribeCollaboration(moved, selectedPageId) : undefined;
    if (spaceId) window.document.addEventListener("selectionchange", moved);
    void platform.presence.watch((next) => {
      if (active) setPresence(next);
    }, spaceId).then((stop) => {
      if (active) unsubscribe = stop;
      else stop();
    }).catch(() => {
      if (active) setPresence([]);
    });

    return () => {
      active = false;
      stopCollab?.();
      window.document.removeEventListener("selectionchange", moved);
      if (timer) clearTimeout(timer);
      unsubscribe?.();
      void platform.presence.set(null, spaceId).catch(() => undefined);
    };
  }, [platform, presenceSpaceId, selectedPageId]);

  return presence;
}
