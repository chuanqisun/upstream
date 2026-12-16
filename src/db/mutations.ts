import {
  allMergeKeys,
  extractSnapshot,
  flattenFieldsText,
  getSnapshotValue,
  isSameValue,
  normalizeFieldsMap,
  type ItemDraft,
  type ItemSnapshot,
  type KnowledgeItem,
  type MediaAssetRecord,
  type MergeableField,
} from "../domain/item";
import { extractNormalizedUrls, extractOpfsMediaFilenames } from "../domain/text";
import { deleteItemCommentOutboxJobsInTx } from "./comments";
import { insertItemRow, updateItemRow } from "./item-writer";
import {
  buildOutboxDeleteStmt,
  buildOutboxUpdateStmt,
  deleteOutboxJobRepointing,
  enqueueOrCoalesceItemOutbox,
  execOutboxStmt,
  findHighestDependencyId,
  findLatestOutboxId,
  insertOutbox,
  requeueOrInsertUpdateOutbox,
} from "./outbox";
import type { DatabasePort, SqlStatement, SqlTx } from "./port";
import { hydrateItem, hydrateMediaAsset, type RawItemRow, type RawMediaAssetRow } from "./queries";

export async function setSyncMeta(db: DatabasePort, entries: Record<string, string>): Promise<void> {
  const statements = Object.entries(entries).map(([key, value]) => ({
    sql: "INSERT INTO sync_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    params: [key, value],
  }));
  if (statements.length > 0) await db.execBatch(["sync_meta"], statements);
}

async function ensureMissingLabelsQueued(tx: SqlTx, labels: readonly string[], now: string): Promise<number | null> {
  let lastLabelOutboxId: number | null = null;
  for (const rawName of new Set(labels.map((l) => l.trim()).filter(Boolean))) {
    const existing = await tx.query<{ id: string }>("SELECT id FROM labels WHERE lower(name) = lower(?)", [rawName]);
    if (existing[0]) {
      if (existing[0].id.startsWith("local:label:")) {
        const jobId = await findLatestOutboxId(tx, "CREATE_LABEL", existing[0].id);
        if (jobId != null) lastLabelOutboxId = jobId;
      }
      continue;
    }

    const localLabelId = `local:label:${crypto.randomUUID()}`;
    await tx.exec("INSERT INTO labels (id, name, color, description) VALUES (?, ?, '525252', '')", [localLabelId, rawName]);
    const res = await insertOutbox(tx, "CREATE_LABEL", localLabelId, null, { name: rawName, color: "525252", description: "" }, now);
    lastLabelOutboxId = res.lastInsertRowid;
  }
  return lastLabelOutboxId;
}

async function enqueueMediaUploadIfMissing(
  tx: SqlTx,
  asset: { asset_id: string; filename: string; repo_path: string; mime_type: string },
  now: string,
): Promise<void> {
  if ((await findLatestOutboxId(tx, "UPLOAD_MEDIA", asset.asset_id)) != null) return;
  await insertOutbox(tx, "UPLOAD_MEDIA", asset.asset_id, null, { filename: asset.filename, repoPath: asset.repo_path, mimeType: asset.mime_type }, now);
}

async function ensureLocalMediaQueued(tx: SqlTx, body: string, now: string): Promise<void> {
  const filenames = extractOpfsMediaFilenames(body);
  if (filenames.length === 0) return;
  const ph = filenames.map(() => "?").join(", ");
  const assets = await tx.query<RawMediaAssetRow>(`SELECT * FROM media_assets WHERE filename IN (${ph}) AND upload_state = 'local_only'`, filenames);
  for (const asset of assets) await enqueueMediaUploadIfMissing(tx, asset, now);
}

function normalizeDraftSnapshot(draft: ItemDraft): ItemSnapshot {
  return {
    title: draft.title,
    body: draft.body,
    state: draft.state || "OPEN",
    labels: [...new Set(draft.labels.map((l) => l.trim()).filter(Boolean))],
    fields: normalizeFieldsMap(draft.fields),
  };
}

function normalizePublishedSnapshot(draft: ItemDraft): ItemSnapshot {
  const snap = normalizeDraftSnapshot(draft);
  return { ...snap, title: snap.title.trim() || "Untitled" };
}

async function queueCreateItemInTx(tx: SqlTx, localId: string, snapshot: ItemSnapshot, existingDraft: boolean, now: string): Promise<KnowledgeItem> {
  const labelDepId = await ensureMissingLabelsQueued(tx, snapshot.labels, now);
  await ensureLocalMediaQueued(tx, snapshot.body, now);
  const dependsOnId = await findHighestDependencyId(tx, snapshot.body, labelDepId);
  const extras = { localUpdatedAt: now, dirtyFields: allMergeKeys(snapshot), syncStatus: "pending_create" as const, syncError: "" };
  if (existingDraft) await updateItemRow(tx, localId, snapshot, extras);
  else await insertItemRow(tx, localId, snapshot, extras);
  await insertOutbox(tx, "CREATE_ITEM", localId, dependsOnId, snapshot, now);
  return hydrateItem((await tx.query<RawItemRow>("SELECT * FROM items WHERE local_id = ?", [localId]))[0]);
}

export function createLocalItem(db: DatabasePort, draft: ItemDraft): Promise<KnowledgeItem> {
  return publishLocalDraft(db, crypto.randomUUID(), draft);
}

// Single atomic worker batch; WHERE/EXISTS guards ensure a late autosave can never overwrite a published item
export async function saveLocalDraft(db: DatabasePort, localId: string, draft: ItemDraft): Promise<string> {
  const now = new Date().toISOString();
  const snap = normalizeDraftSnapshot(draft);
  const textValues = [snap.body, ...Object.values(snap.fields).filter((v): v is string => typeof v === "string")];
  const isDraft = "EXISTS (SELECT 1 FROM items WHERE local_id = ? AND sync_status = 'draft')";
  const stmts: SqlStatement[] = [
    {
      sql: `INSERT INTO items (local_id, state, title, body, labels_json, labels_text, fields_json, fields_text, local_updated_at, sync_status)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft')
            ON CONFLICT(local_id) DO UPDATE SET
              state = excluded.state, title = excluded.title, body = excluded.body,
              labels_json = excluded.labels_json, labels_text = excluded.labels_text,
              fields_json = excluded.fields_json, fields_text = excluded.fields_text,
              local_updated_at = excluded.local_updated_at
            WHERE items.sync_status = 'draft'`,
      params: [
        localId,
        snap.state,
        snap.title,
        snap.body,
        JSON.stringify(snap.labels),
        snap.labels.join(" "),
        JSON.stringify(snap.fields),
        flattenFieldsText(snap.fields),
        now,
      ],
    },
    { sql: `DELETE FROM item_urls WHERE item_local_id = ? AND ${isDraft}`, params: [localId, localId] },
    ...extractNormalizedUrls(textValues).map((url) => ({
      sql: `INSERT OR IGNORE INTO item_urls (item_local_id, normalized_url) SELECT ?, ? WHERE ${isDraft}`,
      params: [localId, url, localId],
    })),
  ];
  await db.execBatch(["items", "item_urls"], stmts);
  return now;
}

export async function publishLocalDraft(db: DatabasePort, localId: string, draft: ItemDraft): Promise<KnowledgeItem> {
  const now = new Date().toISOString();
  const snapshot = normalizePublishedSnapshot(draft);
  return db.transaction(["items", "item_links", "item_urls", "labels", "outbox"], async (tx) => {
    const existing = await tx.query<RawItemRow>("SELECT * FROM items WHERE local_id = ?", [localId]);
    if (existing[0] && existing[0].sync_status !== "draft") return hydrateItem(existing[0]);
    return queueCreateItemInTx(tx, localId, snapshot, Boolean(existing[0]), now);
  });
}

export async function discardLocalDraft(db: DatabasePort, localId: string): Promise<{ deleted: boolean; orphanMediaFilenames: string[] }> {
  return db.transaction(["items", "item_urls", "media_assets"], async (tx) => {
    const rows = await tx.query<{ body: string; sync_status: string }>("SELECT body, sync_status FROM items WHERE local_id = ?", [localId]);
    if (!rows[0] || rows[0].sync_status !== "draft") return { deleted: false, orphanMediaFilenames: [] };

    const candidates = extractOpfsMediaFilenames(rows[0].body);
    await tx.exec("DELETE FROM items WHERE local_id = ? AND sync_status = 'draft'", [localId]);

    const orphanMediaFilenames: string[] = [];
    for (const filename of candidates) {
      const assets = await tx.query<{ asset_id: string }>(
        `SELECT m.asset_id FROM media_assets m
         WHERE m.filename = ? AND m.upload_state = 'local_only'
           AND NOT EXISTS (SELECT 1 FROM outbox o WHERE o.op_type = 'UPLOAD_MEDIA' AND o.entity_local_id = m.asset_id)`,
        [filename],
      );
      if (!assets[0]) continue;
      const like = `%opfs://${filename}%`;
      const refCount = await tx.query<{ c: number }>(
        `SELECT (SELECT COUNT(*) FROM items WHERE body LIKE ?) + (SELECT COUNT(*) FROM item_comments WHERE body LIKE ?) AS c`,
        [like, like],
      );
      if (Number(refCount[0]?.c ?? 0) === 0) {
        await tx.exec("DELETE FROM media_assets WHERE asset_id = ?", [assets[0].asset_id]);
        orphanMediaFilenames.push(filename);
      }
    }
    return { deleted: true, orphanMediaFilenames };
  });
}

export async function updateLocalItem(db: DatabasePort, localId: string, patch: Partial<ItemSnapshot>): Promise<KnowledgeItem> {
  const now = new Date().toISOString();

  return db.transaction(["items", "item_links", "item_urls", "labels", "outbox"], async (tx) => {
    const rows = await tx.query<RawItemRow>("SELECT * FROM items WHERE local_id = ?", [localId]);
    if (!rows[0]) throw new Error(`Item not found: ${localId}`);
    const current = hydrateItem(rows[0]);
    const currentSnap = extractSnapshot(current);

    const nextSnap: ItemSnapshot = {
      title: patch.title !== undefined ? patch.title.trim() || "Untitled" : currentSnap.title,
      body: patch.body !== undefined ? patch.body : currentSnap.body,
      state: patch.state !== undefined ? patch.state : currentSnap.state,
      labels: patch.labels !== undefined ? [...new Set(patch.labels.map((l) => l.trim()).filter(Boolean))] : currentSnap.labels,
      fields: patch.fields !== undefined ? normalizeFieldsMap(patch.fields) : currentSnap.fields,
    };

    const keys = allMergeKeys(currentSnap, nextSnap, current.baseSnapshot);
    const changed = keys.filter((k) => !isSameValue(getSnapshotValue(currentSnap, k), getSnapshotValue(nextSnap, k)));
    if (changed.length === 0) return current;

    const mergedDirty = new Set<MergeableField>([...current.dirtyFields, ...changed]);
    if (current.baseSnapshot) {
      for (const k of [...mergedDirty]) {
        if (isSameValue(getSnapshotValue(current.baseSnapshot, k), getSnapshotValue(nextSnap, k))) mergedDirty.delete(k);
      }
    }
    const nextDirty = [...mergedDirty];

    const labelDepId = await ensureMissingLabelsQueued(tx, nextSnap.labels, now);
    await ensureLocalMediaQueued(tx, nextSnap.body, now);
    const isPendingCreate = current.syncStatus === "pending_create" || !current.projectItemId;
    const existingCreateJobId = isPendingCreate ? await findLatestOutboxId(tx, "CREATE_ITEM", localId) : null;
    const bodyDepId = await findHighestDependencyId(tx, nextSnap.body, labelDepId, existingCreateJobId ?? undefined);
    const nextSyncStatus = isPendingCreate ? "pending_create" : nextDirty.length > 0 ? "pending_update" : "synced";

    await updateItemRow(tx, localId, nextSnap, { localUpdatedAt: now, dirtyFields: nextDirty, syncStatus: nextSyncStatus, syncError: "" });

    if (isPendingCreate) {
      await enqueueOrCoalesceItemOutbox(tx, localId, "CREATE_ITEM", nextSnap, { dirtyFields: nextDirty }, bodyDepId, now);
    } else if (nextDirty.length === 0) {
      await execOutboxStmt(tx, buildOutboxDeleteStmt({ entityLocalId: localId, opType: "UPDATE_ITEM", statuses: ["queued", "failed"] }));
    } else {
      await enqueueOrCoalesceItemOutbox(tx, localId, "UPDATE_ITEM", { dirtyFields: nextDirty }, { dirtyFields: nextDirty }, bodyDepId, now);
    }

    return hydrateItem((await tx.query<RawItemRow>("SELECT * FROM items WHERE local_id = ?", [localId]))[0]);
  });
}

export async function registerLocalMediaAsset(
  db: DatabasePort,
  asset: Omit<MediaAssetRecord, "remoteUrl" | "uploadState" | "createdAt">,
  opts?: { enqueueUpload?: boolean },
): Promise<MediaAssetRecord> {
  const enqueueUpload = opts?.enqueueUpload ?? true;
  const now = new Date().toISOString();
  return db.transaction(enqueueUpload ? ["media_assets", "outbox"] : ["media_assets"], async (tx) => {
    const existing = await tx.query<RawMediaAssetRow>("SELECT * FROM media_assets WHERE asset_id = ?", [asset.assetId]);
    if (existing[0]) {
      if (enqueueUpload && existing[0].upload_state === "local_only") await enqueueMediaUploadIfMissing(tx, existing[0], now);
      return hydrateMediaAsset(existing[0]);
    }

    await tx.exec(
      `INSERT INTO media_assets (asset_id, filename, repo_path, mime_type, byte_size, opfs_path, remote_url, upload_state, created_at)
       VALUES (?, ?, ?, ?, ?, ?, '', 'local_only', ?)`,
      [asset.assetId, asset.filename, asset.repoPath, asset.mimeType, asset.byteSize, asset.opfsPath, now],
    );
    if (enqueueUpload) {
      await enqueueMediaUploadIfMissing(tx, { asset_id: asset.assetId, filename: asset.filename, repo_path: asset.repoPath, mime_type: asset.mimeType }, now);
    }
    return { ...asset, remoteUrl: "", uploadState: "local_only", createdAt: now };
  });
}

export type ConflictResolution = { kind: "keep_mine" } | { kind: "take_remote" } | { kind: "manual_merge"; merged: ItemSnapshot };

export async function resolveItemConflict(db: DatabasePort, localId: string, resolution: ConflictResolution): Promise<KnowledgeItem> {
  const now = new Date().toISOString();

  return db.transaction(["items", "item_links", "item_urls", "outbox"], async (tx) => {
    const rows = await tx.query<RawItemRow>("SELECT * FROM items WHERE local_id = ?", [localId]);
    if (!rows[0]) throw new Error(`Item not found: ${localId}`);
    const item = hydrateItem(rows[0]);
    if (!item.conflictRemote) return item;
    const remote = item.conflictRemote;

    if (resolution.kind === "take_remote") {
      await updateItemRow(tx, localId, remote, {
        localUpdatedAt: now,
        baseSnapshot: remote,
        dirtyFields: [],
        conflictRemote: null,
        syncStatus: "synced",
        syncError: "",
      });
      await execOutboxStmt(tx, buildOutboxDeleteStmt({ entityLocalId: localId, statuses: ["blocked_conflict", "queued", "failed"] }));
    } else {
      const target = resolution.kind === "keep_mine" ? extractSnapshot(item) : resolution.merged;
      const dirty = allMergeKeys(target, remote).filter((k) => !isSameValue(getSnapshotValue(target, k), getSnapshotValue(remote, k)));
      await updateItemRow(tx, localId, target, {
        localUpdatedAt: now,
        baseSnapshot: remote,
        dirtyFields: dirty,
        conflictRemote: null,
        syncStatus: dirty.length > 0 ? "pending_update" : "synced",
        syncError: "",
      });

      if (dirty.length === 0) {
        await execOutboxStmt(tx, buildOutboxDeleteStmt({ entityLocalId: localId, statuses: ["blocked_conflict", "queued", "failed"] }));
      } else {
        await requeueOrInsertUpdateOutbox(tx, localId, dirty, now);
      }
    }

    return hydrateItem((await tx.query<RawItemRow>("SELECT * FROM items WHERE local_id = ?", [localId]))[0]);
  });
}

export async function retryFailedItem(db: DatabasePort, localId: string): Promise<void> {
  const now = new Date().toISOString();
  await db.transaction(["items", "outbox"], async (tx) => {
    const rows = await tx.query<RawItemRow>("SELECT * FROM items WHERE local_id = ?", [localId]);
    if (!rows[0]) return;
    const item = hydrateItem(rows[0]);
    await tx.exec("UPDATE items SET sync_status = ?, sync_error = '' WHERE local_id = ?", [item.projectItemId ? "pending_update" : "pending_create", localId]);
    await execOutboxStmt(tx, buildOutboxUpdateStmt({ entityLocalId: localId, status: "failed" }, { status: "queued", nextRetryAt: null, lastError: "" }, now));
  });
}

export async function revertItemToServerState(db: DatabasePort, localId: string): Promise<KnowledgeItem | null> {
  const now = new Date().toISOString();
  return db.transaction(["items", "item_comments", "item_links", "item_urls", "outbox"], async (tx) => {
    const rows = await tx.query<RawItemRow>("SELECT * FROM items WHERE local_id = ?", [localId]);
    if (!rows[0]) return null;
    const item = hydrateItem(rows[0]);
    const itemJobs = await tx.query<{ id: number }>("SELECT id FROM outbox WHERE entity_local_id = ? ORDER BY id ASC", [localId]);
    for (const j of itemJobs) await deleteOutboxJobRepointing(tx, Number(j.id));
    if (!item.baseSnapshot) {
      await deleteItemCommentOutboxJobsInTx(tx, localId);
      await tx.exec("DELETE FROM items WHERE local_id = ?", [localId]);
      return null;
    }
    await updateItemRow(tx, localId, item.baseSnapshot, {
      localUpdatedAt: now,
      baseSnapshot: item.baseSnapshot,
      dirtyFields: [],
      conflictRemote: null,
      syncStatus: "synced",
      syncError: "",
    });
    return hydrateItem((await tx.query<RawItemRow>("SELECT * FROM items WHERE local_id = ?", [localId]))[0]);
  });
}
