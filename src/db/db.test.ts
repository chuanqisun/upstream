import { firstValueFrom } from "rxjs";
import { afterEach, describe, expect, it } from "vitest";
import { fieldKey, type ItemDraft } from "../domain/item";
import { normalizeUrlForDedup, rewriteLocalRef, rewriteOpfsMediaUrl } from "../domain/text";
import { createLocalItem, discardLocalDraft, publishLocalDraft, revertItemToServerState, saveLocalDraft, updateLocalItem } from "./mutations";
import { createNodeSqliteDb } from "./node-db";
import type { DatabasePort } from "./port";
import { findPotentialDuplicates, getBacklinks, getItemByLocalId, getOutboxJobs, getSyncBindingState, queryAllItems, searchItemsFts } from "./queries";
import { createMemoryMediaStore } from "../media/opfs-store";
import { saveLocalMedia } from "../media/resolver";

function makeDraft(overrides: Partial<ItemDraft> = {}): ItemDraft {
  return {
    title: "",
    body: "",
    state: "OPEN",
    labels: [],
    fields: {},
    ...overrides,
  };
}

describe("Domain & SQLite Local Layer", () => {
  let db: DatabasePort;

  afterEach(async () => {
    if (db) await db.close();
  });

  it("normalizes URLs/DOIs and rewrites local refs and opfs media links safely", () => {
    expect(normalizeUrlForDedup("https://dx.doi.org/10.1145/3706598.3713924")).toBe("doi:10.1145/3706598.3713924");
    expect(normalizeUrlForDedup("https://dl.acm.org/doi/10.1145/3706598.3713924")).toBe("doi:10.1145/3706598.3713924");
    expect(normalizeUrlForDedup("https://www.Example.com/path/?utm_source=x&a=1")).toBe("example.com/path?a=1");

    expect(rewriteLocalRef("Extends #local:abc-123 and #local:other.", "abc-123", 419)).toBe("Extends #419 and #local:other.");
    expect(rewriteOpfsMediaUrl("![shot](opfs://a1b2c3.png)", "a1b2c3.png", "https://github.com/o/r/blob/main/assets/2026/12/a1b2c3.png?raw=true")).toBe(
      "![shot](https://github.com/o/r/blob/main/assets/2026/12/a1b2c3.png?raw=true)",
    );
  });

  it("supports FTS5 multi-word prefix search across generic fields, indexed URL/DOI dedup, and bidirectional backlinks", async () => {
    db = createNodeSqliteDb();

    const paper = await createLocalItem(
      db,
      makeDraft({
        title: "AI-Instruments: Embodying Prompts as Instruments",
        body: "CHI 2025 paper about embodied prompt instruments.",
        labels: ["Paper"],
        fields: {
          F_DOI: "https://doi.org/10.1145/3706598.3713924",
          F_PUB: "2025-04-25",
        },
      }),
    );

    const urop = await createLocalItem(
      db,
      makeDraft({
        title: "A fictional device to steer AI models in realtime",
        body: `Tactile controller extending #local:${paper.localId} with https://cactuscompute.com/`,
        labels: ["UROP", "Idea"],
        fields: { F_DOMAINS: ["Art", "GenAI"], F_CUSTOM_NOTE: "haptic-rig" },
      }),
    );

    // Multi-word prefix search via FTS5 matches title AND custom field text
    expect((await searchItemsFts(db, "fict dev", 10)).map((h) => h.localId)).toEqual([urop.localId]);
    expect((await searchItemsFts(db, "haptic", 10)).map((h) => h.localId)).toEqual([urop.localId]);

    // Indexed item_urls dedup detects canonical DOI variants AND body URLs across any text field
    const doiDup = await findPotentialDuplicates(db, { texts: ["https://dl.acm.org/doi/10.1145/3706598.3713924"] });
    expect(doiDup.exact.map((i) => i.localId)).toEqual([paper.localId]);

    const bodyUrlDup = await findPotentialDuplicates(db, { texts: ["https://www.cactuscompute.com?utm_medium=share"] });
    expect(bodyUrlDup.exact.map((i) => i.localId)).toEqual([urop.localId]);

    // Bidirectional backlinks across offline local IDs
    expect((await getBacklinks(db, paper)).incoming.map((i) => i.localId)).toEqual([urop.localId]);
    expect((await getBacklinks(db, urop)).outgoing.map((i) => i.localId)).toEqual([paper.localId]);

    // Summary query includes link counts
    const all = await queryAllItems(db);
    expect(all).toHaveLength(2);
    expect(all.find((i) => i.localId === urop.localId)?.outgoingCount).toBe(1);
    expect(all.find((i) => i.localId === paper.localId)?.incomingCount).toBe(1);
  });

  it("coalesces outbox edits on generic field keys, chains in-flight updates, wires offline dependencies, and supports revert", async () => {
    db = createNodeSqliteDb();

    await db.execBatch(
      ["labels"],
      [
        { sql: "INSERT INTO labels (id, name, color, description) VALUES ('LA_1', 'Idea', 'aaaaaa', '')" },
        { sql: "INSERT INTO labels (id, name, color, description) VALUES ('LA_2', 'Tech', 'bbbbbb', '')" },
      ],
    );

    // 1. Editing a pending_create coalesces into the single CREATE_ITEM job
    const itemA = await createLocalItem(db, makeDraft({ title: "Draft A", labels: ["Idea"] }));
    await updateLocalItem(db, itemA.localId, { title: "Draft A v2", body: "Updated body" });

    let jobs = await getOutboxJobs(db);
    expect(jobs).toHaveLength(1);
    expect(jobs[0].opType).toBe("CREATE_ITEM");
    expect(jobs[0].payload.title).toBe("Draft A v2");

    // 2. Offline Item B referencing #local:<A> depends on Item A's CREATE_ITEM job
    const itemB = await createLocalItem(db, makeDraft({ title: "Draft B", body: `See #local:${itemA.localId}`, labels: ["Tech"] }));

    jobs = await getOutboxJobs(db);
    const jobA = jobs.find((j) => j.entityLocalId === itemA.localId)!;
    const jobB = jobs.find((j) => j.entityLocalId === itemB.localId)!;
    expect(jobB.dependsOnId).toBe(jobA.id);

    // 3. Simulate a synced item receiving multiple edits -> coalesced into 1 UPDATE_ITEM with field:<id> dirty key
    const baseSnap = {
      title: "Original",
      body: "Body 0",
      state: "OPEN",
      labels: ["Idea"],
      fields: { F_STATUS: "Todo" },
    };
    await db.execBatch(
      ["items"],
      [
        {
          sql: `INSERT INTO items (
            local_id, project_item_id, issue_id, issue_number, title, body,
            labels_json, labels_text, fields_json, fields_text,
            remote_updated_at, local_updated_at, base_snapshot_json, dirty_fields_json, sync_status
          ) VALUES (
            'PVTI_1', 'PVTI_1', 'I_1', 10, 'Original', 'Body 0',
            '["Idea"]', 'Idea', '{"F_STATUS":"Todo"}', 'Todo',
            '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z', ?, '[]', 'synced'
          )`,
          params: [JSON.stringify(baseSnap)],
        },
      ],
    );

    await updateLocalItem(db, "PVTI_1", { title: "Edited 1" });
    await updateLocalItem(db, "PVTI_1", { body: "Edited Body", fields: { F_STATUS: "Done" } });
    const updateJobs = (await getOutboxJobs(db)).filter((j) => j.entityLocalId === "PVTI_1");
    expect(updateJobs).toHaveLength(1);
    expect(updateJobs[0].opType).toBe("UPDATE_ITEM");
    expect(updateJobs[0].payload.dirtyFields).toEqual(expect.arrayContaining(["title", "body", fieldKey("F_STATUS")]));

    // 4. Editing while UPDATE_ITEM is in_flight queues a second dependent job
    await db.execBatch(["outbox"], [{ sql: "UPDATE outbox SET status = 'in_flight' WHERE id = ?", params: [updateJobs[0].id] }]);
    await updateLocalItem(db, "PVTI_1", { title: "Edited 2 while pushing" });

    const chainedJobs = (await getOutboxJobs(db)).filter((j) => j.entityLocalId === "PVTI_1");
    expect(chainedJobs).toHaveLength(2);
    expect(chainedJobs[1].status).toBe("queued");
    expect(chainedJobs[1].dependsOnId).toBe(updateJobs[0].id);

    // 5. Reverting restores base_snapshot and clears outbox rows
    const reverted = await revertItemToServerState(db, "PVTI_1");
    expect(reverted?.title).toBe("Original");
    expect(reverted?.fields.F_STATUS).toBe("Todo");
    expect(reverted?.syncStatus).toBe("synced");
    expect((await getOutboxJobs(db)).filter((j) => j.entityLocalId === "PVTI_1")).toHaveLength(0);
  });

  it("notifies tableChanges$, vacuums, and resets cleanly", async () => {
    db = createNodeSqliteDb();
    const changePromise = firstValueFrom(db.tableChanges$);
    await createLocalItem(db, makeDraft({ title: "Reactive Item", labels: ["Idea"] }));
    expect(await changePromise).toContain("items");

    await db.vacuum();
    await db.resetDatabase();
    const afterReset = await db.query<{ c: number }>("SELECT COUNT(*) AS c FROM items");
    expect(afterReset[0].c).toBe(0);
  });

  it("gates standalone reads behind active write transactions so uncommitted rows never leak", async () => {
    db = createNodeSqliteDb();
    let releaseTx!: () => void;
    const txGate = new Promise<void>((r) => {
      releaseTx = r;
    });

    const txPromise = db.transaction(["sync_meta"], async (tx) => {
      await tx.exec("INSERT INTO sync_meta (key, value) VALUES ('k', 'uncommitted')");
      await txGate;
      throw new Error("force rollback");
    });

    const readPromise = db.query<{ value: string }>("SELECT value FROM sync_meta WHERE key = 'k'");
    releaseTx();
    await expect(txPromise).rejects.toThrow("force rollback");
    expect(await readPromise).toEqual([]);
  });

  it("persists DRAFT_ISSUE rows for sync/rehome while hiding them from all UI read queries", async () => {
    db = createNodeSqliteDb();
    const issue = await createLocalItem(db, makeDraft({ title: "Visible Issue", body: "https://example.com/shared" }));
    await db.execBatch(["items"], [{ sql: "UPDATE items SET issue_number = 42 WHERE local_id = ?", params: [issue.localId] }]);

    // Insert a remote-synced DRAFT_ISSUE referencing #42 and sharing a URL
    await db.execBatch(
      ["items", "item_links", "item_urls"],
      [
        {
          sql: `INSERT INTO items (
            local_id, project_item_id, item_type, state, title, body,
            labels_json, labels_text, fields_json, fields_text,
            remote_updated_at, local_updated_at, sync_status
          ) VALUES (
            'PVTI_DRAFT_1', 'PVTI_DRAFT_1', 'DRAFT_ISSUE', 'OPEN', 'Hidden Draft Item', 'Mentions #42 https://example.com/shared',
            '[]', '', '{"F_STATUS":"Done"}', 'Done',
            '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z', 'synced'
          )`,
        },
        { sql: "INSERT INTO item_links (source_local_id, target_issue_number, target_local_id) VALUES ('PVTI_DRAFT_1', 42, '')" },
        { sql: "INSERT INTO item_urls (item_local_id, normalized_url) VALUES ('PVTI_DRAFT_1', 'example.com/shared')" },
      ],
    );

    // Persisted in SQLite and directly readable by sync/outbox/rehome
    expect((await getItemByLocalId(db, "PVTI_DRAFT_1"))?.itemType).toBe("DRAFT_ISSUE");
    expect((await db.query<{ c: number }>("SELECT COUNT(*) AS c FROM items"))[0].c).toBe(2);

    // Hidden from all UI-facing queries
    const listed = await queryAllItems(db);
    expect(listed.map((i) => i.localId)).toEqual([issue.localId]);
    expect(listed[0].incomingCount).toBe(0);
    expect((await searchItemsFts(db, "", 10)).map((i) => i.localId)).toEqual([issue.localId]);
    expect(await searchItemsFts(db, "Hidden Draft", 10)).toEqual([]);
    expect((await findPotentialDuplicates(db, { texts: ["https://example.com/shared"], title: "Hidden Draft", excludeLocalId: issue.localId })).exact).toEqual(
      [],
    );
    expect((await getBacklinks(db, { localId: issue.localId, issueNumber: 42 })).incoming).toEqual([]);
  });

  it("serializes reads behind queued second write transactions (no uncommitted-read race)", async () => {
    db = createNodeSqliteDb();
    let releaseTx1!: () => void;
    let releaseTx2!: () => void;
    const gate1 = new Promise<void>((r) => {
      releaseTx1 = r;
    });
    const gate2 = new Promise<void>((r) => {
      releaseTx2 = r;
    });

    const tx1 = db.transaction(["sync_meta"], async (tx) => {
      await tx.exec("INSERT INTO sync_meta (key, value) VALUES ('a', '1')");
      await gate1;
    });

    // Queue read while tx1 is active, then immediately queue tx2 which inserts & rolls back
    const readDuringQueue = db.query<{ value: string }>("SELECT value FROM sync_meta WHERE key = 'b'");
    const tx2 = db.transaction(["sync_meta"], async (tx) => {
      await tx.exec("INSERT INTO sync_meta (key, value) VALUES ('b', 'uncommitted')");
      await gate2;
      throw new Error("rollback tx2");
    });

    releaseTx1();
    await tx1;
    // Allow microtasks to settle so tx2 enters BEGIN IMMEDIATE before we release it
    await new Promise((r) => setTimeout(r, 15));
    releaseTx2();

    await expect(tx2).rejects.toThrow("rollback tx2");
    expect(await readDuringQueue).toEqual([]);
  });

  it("scopes FTS5 update trigger to searchable columns only", async () => {
    db = createNodeSqliteDb();
    const item = await createLocalItem(db, makeDraft({ title: "Alpha Searchable", body: "Initial body" }));

    // Metadata-only update should not touch FTS5 shadow tables
    const beforeDocsize = await db.query<{ total: number }>("SELECT COUNT(*) AS total FROM items_fts_data");
    await db.execBatch(["items"], [{ sql: "UPDATE items SET comments_fetched_at = '2026-12-14T00:00:00Z' WHERE local_id = ?", params: [item.localId] }]);
    const afterMetaDocsize = await db.query<{ total: number }>("SELECT COUNT(*) AS total FROM items_fts_data");
    expect(afterMetaDocsize[0].total).toBe(beforeDocsize[0].total);

    // Searchable column update still updates FTS5 index
    await db.execBatch(["items"], [{ sql: "UPDATE items SET title = 'Beta Renamed' WHERE local_id = ?", params: [item.localId] }]);
    expect((await searchItemsFts(db, "Beta", 5)).map((r) => r.localId)).toEqual([item.localId]);
    expect(await searchItemsFts(db, "Alpha", 5)).toEqual([]);
  });

  it("never downgrades outbox depends_on_id when coalescing updates", async () => {
    db = createNodeSqliteDb();
    const a = await createLocalItem(db, makeDraft({ title: "Item A" }));
    const b = await createLocalItem(db, makeDraft({ title: "Item B" }));
    const c = await createLocalItem(db, makeDraft({ title: "Item C", body: `Refs #local:${b.localId}` }));

    const jobsBefore = await getOutboxJobs(db);
    const jobA = jobsBefore.find((j) => j.entityLocalId === a.localId)!;
    const jobB = jobsBefore.find((j) => j.entityLocalId === b.localId)!;
    const jobC = jobsBefore.find((j) => j.entityLocalId === c.localId)!;
    expect(jobC.dependsOnId).toBe(jobB.id);
    expect(jobB.id).toBeGreaterThan(jobA.id);

    // Subsequent edit referencing only the earlier jobA must not downgrade depends_on_id from jobB.id to jobA.id
    await updateLocalItem(db, c.localId, makeDraft({ title: "Item C edited", body: `Refs #local:${a.localId}` }));
    const jobsAfter = await getOutboxJobs(db);
    const updatedJobC = jobsAfter.find((j) => j.entityLocalId === c.localId)!;
    expect(updatedJobC.dependsOnId).toBe(jobB.id);
  });

  it("persists local drafts without outbox jobs, isolates # search/backlinks, defers media uploads, and GCs orphaned media on discard", async () => {
    db = createNodeSqliteDb();
    const media = createMemoryMediaStore();

    const real = await createLocalItem(db, makeDraft({ title: "Published Target", body: "Existing" }));
    await db.execBatch(["items"], [{ sql: "UPDATE items SET issue_number = 42, sync_status = 'synced' WHERE local_id = ?", params: [real.localId] }]);
    await db.execBatch(["outbox"], [{ sql: "DELETE FROM outbox" }]);

    // Deferred draft media stays local_only with zero UPLOAD_MEDIA outbox jobs
    const sharedImg = await saveLocalMedia(db, media, new Uint8Array([1, 2, 3]), "image/png", undefined, { deferUpload: true });
    const orphanImg = await saveLocalMedia(db, media, new Uint8Array([4, 5, 6]), "image/png", undefined, { deferUpload: true });
    expect(await getOutboxJobs(db)).toEqual([]);

    // Draft A stores verbatim empty title, skips item_links, indexes item_urls, and creates zero outbox jobs
    const draftAId = "draft-a";
    await saveLocalDraft(
      db,
      draftAId,
      makeDraft({
        title: "",
        body: `Notes referencing #42 with https://example.com/draft-dup ![a](opfs://${orphanImg.filename}) ![s](opfs://${sharedImg.filename})`,
        labels: ["BrandNewDraftLabel"],
      }),
    );
    const draftA = await getItemByLocalId(db, draftAId);
    expect(draftA?.syncStatus).toBe("draft");
    expect(draftA?.title).toBe("");
    expect(await getOutboxJobs(db)).toEqual([]);

    const draftBId = "draft-b";
    await saveLocalDraft(
      db,
      draftBId,
      makeDraft({
        title: "Parallel Draft B",
        body: `Reuses ![s](opfs://${sharedImg.filename}) and mentions #42`,
      }),
    );

    // Search excludes drafts by default (# completion safety), includes them when includeDrafts: true (Omnibox)
    expect((await searchItemsFts(db, "", 10)).map((i) => i.localId)).toEqual([real.localId]);
    expect(await searchItemsFts(db, "Parallel", 10)).toEqual([]);
    expect((await searchItemsFts(db, "Parallel", 10, { includeDrafts: true })).map((i) => i.localId)).toEqual([draftBId]);
    const omniRecent = await searchItemsFts(db, "", 10, { includeDrafts: true });
    expect(omniRecent.slice(0, 2).map((i) => i.syncStatus)).toEqual(["draft", "draft"]);

    // Backlinks exclude unpublished drafts, while duplicate detection still catches duplicate draft URLs
    expect((await getBacklinks(db, { localId: real.localId, issueNumber: 42 })).incoming).toEqual([]);
    const dupRes = await findPotentialDuplicates(db, { texts: ["https://example.com/draft-dup"], excludeLocalId: draftBId });
    expect(dupRes.exact.map((i) => i.localId)).toEqual([draftAId]);

    // Binding counts separate draftItems from totalItems and unsyncedItems
    expect(await getSyncBindingState(db)).toEqual({ bound: null, totalItems: 1, unsyncedItems: 0, draftItems: 2, outboxCount: 0 });

    // Discarding draftA GCs orphanImg (unreferenced) while preserving sharedImg (still referenced by draftB)
    const discardedReal = await discardLocalDraft(db, real.localId);
    expect(discardedReal.deleted).toBe(false);
    const discardedA = await discardLocalDraft(db, draftAId);
    expect(discardedA).toEqual({ deleted: true, orphanMediaFilenames: [orphanImg.filename] });
    expect(await getItemByLocalId(db, draftAId)).toBeNull();
    expect(await db.query("SELECT * FROM media_assets WHERE filename = ?", [orphanImg.filename])).toEqual([]);
    expect(await db.query("SELECT * FROM media_assets WHERE filename = ?", [sharedImg.filename])).toHaveLength(1);

    // Publishing draftB transitions in-place to pending_create, populates item_links, and queues UPLOAD_MEDIA + CREATE_ITEM
    const published = await publishLocalDraft(
      db,
      draftBId,
      makeDraft({
        title: "Parallel Draft B",
        body: `Reuses ![s](opfs://${sharedImg.filename}) and mentions #42`,
        labels: ["NewOnPublish"],
      }),
    );
    expect(published.localId).toBe(draftBId);
    expect(published.syncStatus).toBe("pending_create");
    expect((await getBacklinks(db, { localId: real.localId, issueNumber: 42 })).incoming.map((i) => i.localId)).toEqual([draftBId]);

    const jobs = await getOutboxJobs(db);
    expect(jobs.map((j) => j.opType)).toEqual(["CREATE_LABEL", "UPLOAD_MEDIA", "CREATE_ITEM"]);
    const createJob = jobs.find((j) => j.opType === "CREATE_ITEM")!;
    const mediaJob = jobs.find((j) => j.opType === "UPLOAD_MEDIA")!;
    expect(createJob.dependsOnId).toBe(mediaJob.id);

    // Late autosave cannot overwrite or revert an already-published item or its item_urls back to draft
    await saveLocalDraft(db, draftBId, makeDraft({ title: "Stale autosave", body: "https://example.com/stale-draft-url" }));
    expect((await getItemByLocalId(db, draftBId))?.syncStatus).toBe("pending_create");
    expect((await getItemByLocalId(db, draftBId))?.title).toBe("Parallel Draft B");
    expect((await findPotentialDuplicates(db, { texts: ["https://example.com/stale-draft-url"] })).exact).toEqual([]);
  });
});
