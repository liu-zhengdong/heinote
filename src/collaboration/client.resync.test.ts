import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RichText } from "../platform/schema";
import { blockField, type DocumentSnapshot, type JsonRecord } from "./protocol";
import {
  acknowledgePageBatch,
  activeSessionRecords,
  applyAcceptedRawRecord,
  bindPendingRequest,
  closeCollaboration,
  collaborationFieldTick,
  connectedPage,
  consumePendingCaretOps,
  installUndoSubmitter,
  openCollaborativePage,
  pagePresenceAnchor,
  preparePendingSubmissions,
  projectRemotePresence,
  readSessionField,
  rebasePendingPageBatch,
  recordLocalSemanticOps,
  recordLocalTextEdit,
  refreshCollaborativePage,
  replayTextHistory,
  restoreJournalPageBatches,
  syncRemotePageMetadata,
} from "./client";

const runs = (text: string): RichText => (text ? [{ text }] : []);
const recordIdFor = (pageId: string, blockId = "block") => `${pageId.length}_${pageId}_${blockId}`;
const key = blockField(recordIdFor("page"));

function snapshotOf(
  pageId: string,
  epoch: string,
  blocks: Array<{ id: string; text: string; order?: number; parent_id?: string | null }>,
  options: { seq?: number; prunedBefore?: number; title?: string } = {},
): DocumentSnapshot {
  return {
    scope: "A",
    pageId,
    epoch,
    generation: epoch,
    seq: options.seq ?? 0,
    prunedBefore: options.prunedBefore ?? 0,
    revision: `rev-${epoch}-${options.seq ?? 0}`,
    canEdit: true,
    records: {
      page: { id: pageId, kind: "document", title_content: runs(options.title ?? "Title") },
      blocks: blocks.map((b, idx) => ({
        id: recordIdFor(pageId, b.id),
        value: {
          id: b.id,
          page: pageId,
          kind: "text",
          order: b.order ?? (idx + 1) * 1024,
          ...(b.parent_id ? { parent_id: b.parent_id } : {}),
          content: runs(b.text),
        },
      })),
    },
  };
}

function fetchTo(respond: (url: string) => object): void {
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => new Response(
    JSON.stringify(respond(String(input))),
    { status: 200, headers: { "content-type": "application/json" } },
  )));
}

beforeEach(() => {
  closeCollaboration();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("semantic PageSession truth-chain, rebase, presence & selective undo", () => {
  it("3-way merges pending text across an epoch reset and preserves orphan fields", async () => {
    const oldSnap = snapshotOf("page", "e1", [{ id: "block", text: "committed" }], { seq: 1 });
    fetchTo(() => oldSnap);
    await openCollaborativePage("A", "page");

    const before: JsonRecord = { id: "block", page: "page", content: runs("committed") };
    const after: JsonRecord = { ...before, content: runs("committed and more") };
    const change = recordLocalTextEdit("A", "blocks", recordIdFor("page"), before, after)!;
    expect(change).not.toBeNull();

    // Server resets epoch to e2 with collaborator's edit in the same block.
    const newSnap = snapshotOf("page", "e2", [{ id: "block", text: "committed theirs" }], { seq: 0 });
    fetchTo(() => newSnap);
    const rebased = await rebasePendingPageBatch({
      scope: "A",
      pageId: "page",
      epoch: change.epoch,
      baseSeq: change.baseSeq,
      ops: change.ops,
      fallbackFields: change.fallbackFields,
    }, [change]);

    expect(rebased).not.toBeNull();
    expect(rebased!.epoch).toBe("e2");
    expect(rebased!.baseSeq).toBe(0);
    const mergedText = readSessionField("page", key)?.map((r) => r.text ?? "").join("") ?? "";
    expect(mergedText).toContain("theirs");
    expect(mergedText).toContain("and more");
  });

  it("keeps own uncontested ACK silent (no externalFieldTick bump) and shifts carets on remote ops", async () => {
    const snap = snapshotOf("page", "e1", [{ id: "block", text: "world" }], { seq: 0 });
    fetchTo(() => snap);
    await openCollaborativePage("A", "page");

    const tickBefore = collaborationFieldTick("page", key);
    const change = recordLocalTextEdit("A", "blocks", recordIdFor("page"), { id: "block", page: "page", content: runs("world") }, { id: "block", page: "page", content: runs("world!") })!;
    expect(collaborationFieldTick("page", key)).toBe(tickBefore);

    bindPendingRequest([change], "req-1");
    await acknowledgePageBatch("req-1", [{
      scope: "A",
      pageId: "page",
      epoch: "e1",
      seq: 1,
      revision: "rev-1",
      ops: change.ops,
      orphaned: [],
    }]);
    // Uncontested own ACK must not bump externalFieldTick (zero DOM redraw / caret flicker).
    expect(collaborationFieldTick("page", key)).toBe(tickBefore);

    // Concurrent remote insert at offset 0 via gap sync shifts caret ops and bumps externalFieldTick.
    const second = recordLocalTextEdit("A", "blocks", recordIdFor("page"), { id: "block", page: "page", content: runs("world!") }, { id: "block", page: "page", content: runs("world!2") })!;
    bindPendingRequest([second], "req-2");
    fetchTo((url) => {
      if (url.includes("/ops?")) {
        return {
          scope: "A",
          pageId: "page",
          epoch: "e1",
          seq: 3,
          prunedBefore: 0,
          ops: [
            { seq: 2, epoch: "e1", requestId: "peer-1", ops: [{ type: "text", field: key, ops: [{ insert: "hi " }, { retain: 6 }] }] },
            { seq: 3, epoch: "e1", requestId: "req-2", ops: [{ type: "text", field: key, ops: [{ retain: 9 }, { insert: "2" }] }] },
          ],
        };
      }
      return snap;
    });
    await acknowledgePageBatch("req-2", [{
      scope: "A",
      pageId: "page",
      epoch: "e1",
      seq: 3,
      revision: "rev-3",
      ops: [{ type: "text", field: key, ops: [{ retain: 9 }, { insert: "2" }] }],
      orphaned: [],
    }]);
    expect(readSessionField("page", key)).toEqual(runs("hi world!2"));
    expect(collaborationFieldTick("page", key)).not.toBe(tickBefore);
    expect(consumePendingCaretOps("page", key)).toEqual([{ insert: "hi " }]);
  });

  it("prepares sequential dependent batch (typing in freshly split block) with updated ackSeq", async () => {
    const snap = snapshotOf("page", "e1", [{ id: "b1", text: "abcDEF" }], { seq: 0 });
    fetchTo(() => snap);
    await openCollaborativePage("A", "page");

    const split = recordLocalSemanticOps("A", "page", [{
      op: { type: "split_block", blockId: "b1", offset: 3, newBlockId: "b2", newKind: "text" },
    }])!;
    const typed = recordLocalSemanticOps("A", "page", [{
      textTarget: { field: blockField(recordIdFor("page", "b2")), content: runs("NEWDEF") },
    }])!;

    bindPendingRequest([split], "req-split");
    await acknowledgePageBatch("req-split", [{
      scope: "A",
      pageId: "page",
      epoch: "e1",
      seq: 1,
      revision: "rev-1",
      ops: split.ops,
      orphaned: [],
    }]);

    const prepared = preparePendingSubmissions([typed])!;
    expect(prepared).toHaveLength(1);
    expect(prepared[0].baseSeq).toBe(1);
    expect(readSessionField("page", blockField(recordIdFor("page", "b1")))).toEqual(runs("abc"));
    expect(readSessionField("page", blockField(recordIdFor("page", "b2")))).toEqual(runs("NEWDEF"));
  });

  it("anchors outgoing presence to confirmed seq and avoids dual-shift on receiver (M1)", async () => {
    const snap = snapshotOf("page", "e1", [{ id: "b1", text: "world" }], { seq: 5 });
    fetchTo(() => snap);
    await openCollaborativePage("A", "page");

    // Local user types "hi " at offset 0 (uncommitted); optimistic caret is at 3.
    const change = recordLocalSemanticOps("A", "page", [{
      textTarget: { field: blockField(recordIdFor("page", "b1")), content: runs("hi world") },
    }])!;
    const anchored = pagePresenceAnchor("A", "page", {
      anchor: { blockId: "b1", offset: 3 },
      focus: { blockId: "b1", offset: 3 },
    });
    expect(anchored.seq).toBe(5);
    expect(anchored.selection?.focus.offset).toBe(0);

    // Receiver projecting a peer anchored at seq=5 sees it shifted by local pending "hi " (+3).
    const projected = projectRemotePresence("A", "page", [{
      userId: "peer",
      online: true,
      state: { pageId: "page", epoch: "e1", seq: 5, status: "editing", selection: { anchor: { blockId: "b1", offset: 2 }, focus: { blockId: "b1", offset: 2 } } },
    }]);
    expect(projected[0].state?.selection?.focus.offset).toBe(5);

    // Once our op commits at seq=6, projection across recentCommitted(seq=6) yields the exact same offset 5 (zero jump).
    bindPendingRequest([change], "req-6");
    await acknowledgePageBatch("req-6", [{
      scope: "A",
      pageId: "page",
      epoch: "e1",
      seq: 6,
      revision: "rev-6",
      ops: change.ops,
      orphaned: [],
    }]);
    const projectedAfterAck = projectRemotePresence("A", "page", [{
      userId: "peer",
      online: true,
      state: { pageId: "page", epoch: "e1", seq: 5, status: "editing", selection: { anchor: { blockId: "b1", offset: 2 }, focus: { blockId: "b1", offset: 2 } } },
    }]);
    expect(projectedAfterAck[0].state?.selection?.focus.offset).toBe(5);
  });

  it("supports unified personal selective undo and redo across text and split ops", async () => {
    const submitted: unknown[] = [];
    installUndoSubmitter(async (c) => { submitted.push(c); return null; });
    const snap = snapshotOf("page", "e1", [{ id: "b1", text: "abcDEF" }], { seq: 0 });
    fetchTo(() => snap);
    await openCollaborativePage("A", "page");

    recordLocalSemanticOps("A", "page", [{
      op: { type: "split_block", blockId: "b1", offset: 3, newBlockId: "b2", newKind: "text" },
    }]);
    recordLocalSemanticOps("A", "page", [{
      textTarget: { field: blockField(recordIdFor("page", "b2")), content: runs("NEWDEF") },
    }]);

    await replayTextHistory("page", "undo");
    expect(readSessionField("page", blockField(recordIdFor("page", "b2")))).toEqual(runs("DEF"));
    await replayTextHistory("page", "undo");
    expect(readSessionField("page", blockField(recordIdFor("page", "b1")))).toEqual(runs("abcDEF"));
    expect(readSessionField("page", blockField(recordIdFor("page", "b2")))).toBeNull();
    await replayTextHistory("page", "redo");
    expect(readSessionField("page", blockField(recordIdFor("page", "b1")))).toEqual(runs("abc"));
    expect(readSessionField("page", blockField(recordIdFor("page", "b2")))).toEqual(runs("DEF"));
    expect(submitted).toHaveLength(3);
  });

  it.each([openCollaborativePage, refreshCollaborativePage])("ignores a late page fetch after the account closes (%#)", async (fetchPage) => {
    let reply!: (response: Response) => void;
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((resolve) => { reply = resolve; })));
    const pending = fetchPage("A", "page");
    closeCollaboration();
    reply(new Response(JSON.stringify(snapshotOf("page", "e1", [{ id: "block", text: "old" }])), { status: 200 }));
    await pending;
    expect(connectedPage("page")).toBe(false);
  });

  it("reflects accepted raw page patches in activeSessionRecords without clobbering pending OT title ops", async () => {
    const snap = snapshotOf("page", "e1", [], { seq: 0, title: "Old" });
    fetchTo(() => snap);
    await openCollaborativePage("A", "page");

    // Stage a pending OT title edit before a raw database metadata patch settles.
    recordLocalTextEdit("A", "pages", "page", { id: "page", title_content: runs("Old") }, { id: "page", title_content: runs("Old+") });

    applyAcceptedRawRecord(
      "A",
      "pages",
      "page",
      { id: "page", kind: "database", title_content: runs("Old"), database: { title_name: "任务" } },
      ["database", "updated_at"],
    );

    const active = activeSessionRecords("A", "pages");
    expect(active?.records.get("page")).toMatchObject({
      database: { title_name: "任务" },
      title_content: runs("Old+"),
    });
  });

  it("evicts already-committed journal batches on reload without transforming queued follow-ups authored on top of them", async () => {
    const snap = snapshotOf("page", "e1", [{ id: "block", text: "Web body text" }], { seq: 4 });
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/ops?after=3")) {
        return new Response(JSON.stringify({
          scope: "A",
          pageId: "page",
          epoch: "e1",
          seq: 4,
          prunedBefore: 0,
          ops: [{
            seq: 4,
            epoch: "e1",
            requestId: "req-1",
            ops: [{ type: "text", field: key, ops: [{ insert: "Web body text" }] }],
          }],
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response(JSON.stringify(snap), { status: 200, headers: { "content-type": "application/json" } });
    }));
    await openCollaborativePage("A", "page");

    const sub1 = { scope: "A", pageId: "page", epoch: "e1", baseSeq: 3, ops: [{ type: "text" as const, field: key, ops: [{ insert: "Web body text" }] }] };
    const sub2 = { scope: "A", pageId: "page", epoch: "e1", baseSeq: 3, ops: [{ type: "text" as const, field: key, ops: [{ delete: 13 }] }] };
    const sub3 = { scope: "A", pageId: "page", epoch: "e1", baseSeq: 3, ops: [{ type: "text" as const, field: key, ops: [{ insert: "Web body text" }] }] };

    const restored = await restoreJournalPageBatches([
      { requestId: "req-1", pageOps: [sub1] },
      { requestId: "req-2", pageOps: [sub2] },
      { requestId: "req-3", pageOps: [sub3] },
    ]);

    expect(restored.has(sub1)).toBe(false);
    const change2 = restored.get(sub2)!;
    const change3 = restored.get(sub3)!;
    expect(change2).toBeDefined();
    expect(change3).toBeDefined();
    expect(readSessionField("page", key)).toEqual(runs("Web body text"));

    const prep2 = preparePendingSubmissions([change2])!;
    expect(prep2).toHaveLength(1);
    expect(prep2[0].baseSeq).toBe(4);
    expect(prep2[0].ops).toEqual([{ type: "text", field: key, ops: [{ delete: 13 }] }]);

    bindPendingRequest([change2], "req-2");
    await acknowledgePageBatch("req-2", [{
      scope: "A",
      pageId: "page",
      epoch: "e1",
      seq: 5,
      revision: "rev-e1-5",
      ops: prep2[0].ops,
      orphaned: [],
    }]);

    const prep3 = preparePendingSubmissions([change3])!;
    expect(prep3).toHaveLength(1);
    expect(prep3[0].baseSeq).toBe(5);
    expect(prep3[0].ops).toEqual([{ type: "text", field: key, ops: [{ insert: "Web body text" }] }]);
  });

  it("transforms trailing journal batches across remote commits while evicting own committed prefix", async () => {
    const snap = snapshotOf("page", "e1", [{ id: "block", text: "REMOTEA" }], { seq: 5 });
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/ops?after=3")) {
        return new Response(JSON.stringify({
          scope: "A",
          pageId: "page",
          epoch: "e1",
          seq: 5,
          prunedBefore: 0,
          ops: [
            {
              seq: 4,
              epoch: "e1",
              requestId: "alice-1",
              actorId: "alice",
              ops: [{ type: "text", field: key, ops: [{ insert: "REMOTE" }] }],
            },
            {
              seq: 5,
              epoch: "e1",
              requestId: "req-1",
              ops: [{ type: "text", field: key, ops: [{ retain: 6 }, { insert: "A" }] }],
            },
          ],
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response(JSON.stringify(snap), { status: 200, headers: { "content-type": "application/json" } });
    }));
    await openCollaborativePage("A", "page");

    const sub1 = { scope: "A", pageId: "page", epoch: "e1", baseSeq: 3, ops: [{ type: "text" as const, field: key, ops: [{ insert: "A" }] }] };
    const sub2 = { scope: "A", pageId: "page", epoch: "e1", baseSeq: 3, ops: [{ type: "text" as const, field: key, ops: [{ retain: 1 }, { insert: "B" }] }] };

    const restored = await restoreJournalPageBatches([
      { requestId: "req-1", pageOps: [sub1] },
      { requestId: "req-2", pageOps: [sub2] },
    ]);

    expect(restored.has(sub1)).toBe(false);
    const change2 = restored.get(sub2)!;
    expect(change2).toBeDefined();
    expect(readSessionField("page", key)).toEqual(runs("REMOTEAB"));

    const prep2 = preparePendingSubmissions([change2])!;
    expect(prep2).toHaveLength(1);
    expect(prep2[0].baseSeq).toBe(5);
    expect(prep2[0].ops).toEqual([{ type: "text", field: key, ops: [{ retain: 7 }, { insert: "B" }] }]);
  });

  it("leaves session pending empty when opsSince responds with reset:true so caller falls back to rebase", async () => {
    const snap = snapshotOf("page", "e1", [{ id: "block", text: "Remote" }], { seq: 10 });
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/ops?after=3")) {
        return new Response(JSON.stringify({
          scope: "A",
          pageId: "page",
          epoch: "e1",
          seq: 10,
          prunedBefore: 6,
          reset: true,
          ops: [],
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response(JSON.stringify(snap), { status: 200, headers: { "content-type": "application/json" } });
    }));
    await openCollaborativePage("A", "page");

    const sub = { scope: "A", pageId: "page", epoch: "e1", baseSeq: 3, ops: [{ type: "text" as const, field: key, ops: [{ insert: "Local" }] }] };
    const restored = await restoreJournalPageBatches([{ requestId: "req-old", pageOps: [sub] }]);

    expect(restored.size).toBe(0);
    expect(readSessionField("page", key)).toEqual(runs("Remote"));
  });

  it("returns empty no-op submission instead of null when same-epoch rebase transforms pending ops to empty", async () => {
    const initial = snapshotOf("page", "e1", [{ id: "b1", text: "keep" }, { id: "b2", text: "gone" }], { seq: 1 });
    fetchTo(() => initial);
    await openCollaborativePage("A", "page");

    const change = recordLocalSemanticOps("A", "page", [{
      op: { type: "delete_blocks", blockIds: ["b2"] },
    }])!;

    // Peer already deleted b2 at seq 2 in the same epoch.
    const nextSnap = snapshotOf("page", "e1", [{ id: "b1", text: "keep" }], { seq: 2 });
    fetchTo(() => nextSnap);

    const rebased = await rebasePendingPageBatch({
      scope: "A",
      pageId: "page",
      epoch: change.epoch,
      baseSeq: change.baseSeq,
      ops: change.ops,
    }, [change]);

    expect(rebased).not.toBeNull();
    expect(rebased!.epoch).toBe("e1");
    expect(rebased!.baseSeq).toBe(2);
    expect(rebased!.ops).toEqual([]);
  });

  it("merges remote non-title page metadata into active session without resetting epoch or clobbering pending title", async () => {
    const snap = snapshotOf("page", "e1", [], { seq: 0, title: "原题" });
    fetchTo(() => snap);
    await openCollaborativePage("A", "page");

    recordLocalTextEdit("A", "pages", "page", { id: "page", title_content: runs("原题") }, { id: "page", title_content: runs("原题修改中") });
    syncRemotePageMetadata("A", "page", {
      id: "page",
      kind: "document",
      title_content: runs("陈旧远端标题"),
      full_width: true,
      icon: "🚀",
    });

    const active = activeSessionRecords("A", "pages");
    expect(active?.records.get("page")).toMatchObject({
      full_width: true,
      icon: "🚀",
      title_content: runs("原题修改中"),
    });
  });
});
