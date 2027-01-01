import { installCollaborationHost } from "../collaboration/client";
import { reportServerVersion } from "./app-update";
import {
  ensureFreshMountTickets,
  getRemoteMount,
  isMountScope,
  markRemoteMountStatus,
  requestForScope,
  translateIncomingPageRecord,
  wireScopeOf,
} from "./remote-mounts";

let installed = false;

/** Wires platform transport/mount/update capabilities into the collaboration
 *  layer so `src/collaboration` never imports `src/platform`. */
export function ensureCollaborationHost(): void {
  if (installed) return;
  installed = true;
  installCollaborationHost({
    isMountScope,
    wireScopeOf,
    translateIncomingPageRecord,
    getRemoteMount,
    ensureFreshMountTickets,
    markRemoteMountStatus,
    requestForScope,
    reportServerVersion,
  });
}
