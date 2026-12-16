import type { FieldValue, ItemSnapshot, KnowledgeItem, MergeableField, OutboxOpType } from "../domain/item";
import type { BootstrapData } from "../github/types";
import { markCommentErrorStmt, rewritePendingCommentBodiesInTx } from "./comments";
import { buildSyncItemIndexStmts, syncItemIndexes } from "./item-writer";
import { buildOutboxDeleteStmt, buildOutboxUpdateStmt, execOutboxStmt, hasFollowUpOutboxJob, requeueOrInsertUpdateOutbox } from "./outbox";
import type { DatabasePort, SqlParam, SqlStatement, TableName } from "./port";
import { hydrateItem, type RawItemRow } from "./queries";

export interface SyncedItemRefRow {
  local_id: string;
  project_item_id: string;
  remote_updated_at: string;
}

export interface ReferencingItemRow {
  local_id: string;
  body: string;
  fields_json: string;
  issue_id: string | null;
  dirty_fields_json: string;
  sync_status: string;
}

export function getLocalPendingLabels(db: DatabasePort): Promise<Array<{ id: string; name: string }>> {
  return db.query<{ id: string; name: string }>("SELECT id, name FROM labels WHERE id LIKE 'local:label:%'");
}

export async function applySyncedMetadata(
  db: DatabasePort,
  boot: BootstrapData,
  meta: Record<string, string>,
  localByLower: ReadonlyMap<string, readonly string[]>,
): Promise<void> {
  const stmts: SqlStatement[] = [];

  if (boot.repository) {
    stmts.push({ sql: "DELETE FROM labels WHERE id NOT LIKE 'local:label:%'" });
    for (const l of boot.repository.labels) {
      for (const localId of localByLower.get(l.name.toLowerCase()) ?? []) {
        stmts.push({ sql: "DELETE FROM labels WHERE id = ?", params: [localId] });
        stmts.push(buildOutboxDeleteStmt({ entityLocalId: localId, opType: "CREATE_LABEL" }));
      }
      stmts.push({
        sql: `INSERT INTO labels (id, name, color, description) VALUES (?, ?, ?, ?)
              ON CONFLICT(id) DO UPDATE SET name = excluded.name, color = excluded.color, description = excluded.description`,
        params: [l.id, l.name, l.color, l.description],
      });
    }
  }

  if (boot.project) {
    stmts.push({ sql: "DELETE FROM project_fields" });
    for (const f of boot.project.fields) {
      stmts.push({
        sql: "INSERT INTO project_fields (id, name, data_type, options_json) VALUES (?, ?, ?, ?)",
        params: [f.id, f.name, f.dataType, JSON.stringify(f.options)],
      });
    }

    stmts.push({ sql: "DELETE FROM project_views" });
    for (const v of boot.project.views) {
      stmts.push({
        sql: "INSERT INTO project_views (id, number, name, layout, filter, visible_field_ids_json) VALUES (?, ?, ?, ?, ?, ?)",
        params: [v.id, v.number, v.name, v.layout, v.filter, JSON.stringify(v.visibleFieldIds)],
      });
    }
  }

  for (const [k, v] of Object.entries(meta)) {
    stmts.push({ sql: "INSERT INTO sync_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", params: [k, v] });
  }

  await db.execBatch(["sync_meta", "labels", "project_fields", "project_views", "outbox"], stmts);
}

export async function getItemsByRemoteIds(db: DatabasePort, projectItemIds: readonly string[], issueIds: readonly string[]): Promise<KnowledgeItem[]> {
  const whereParts: string[] = [];
  const params: SqlParam[] = [];
  if (projectItemIds.length > 0) {
    whereParts.push(`project_item_id IN (${projectItemIds.map(() => "?").join(", ")})`);
    params.push(...projectItemIds);
  }
  if (issueIds.length > 0) {
    whereParts.push(`issue_id IN (${issueIds.map(() => "?").join(", ")})`);
    params.push(...issueIds);
  }
  if (whereParts.length === 0) return [];
  const rows = await db.query<RawItemRow>(`SELECT * FROM items WHERE ${whereParts.join(" OR ")}`, params);
  return rows.map(hydrateItem);
}

export function getSyncedItemRefs(db: DatabasePort): Promise<SyncedItemRefRow[]> {
  return db.query<SyncedItemRefRow>(
    "SELECT local_id, project_item_id, remote_updated_at FROM items WHERE project_item_id IS NOT NULL AND sync_status = 'synced'",
  );
}

export async function countSyncedRemoteItems(db: DatabasePort): Promise<number> {
  const rows = await db.query<{ c: number }>("SELECT COUNT(*) AS c FROM items WHERE project_item_id IS NOT NULL AND sync_status = 'synced'");
  return Number(rows[0]?.c ?? 0);
}

export async function deleteItemsByLocalIds(db: DatabasePort, localIds: readonly string[]): Promise<void> {
  if (localIds.length === 0) return;
  const stmts: SqlStatement[] = [];
  for (let i = 0; i < localIds.length; i += 200) {
    const chunk = localIds.slice(i, i + 200);
    stmts.push({ sql: `DELETE FROM items WHERE local_id IN (${chunk.map(() => "?").join(", ")})`, params: chunk });
  }
  await db.execBatch(["items", "item_links", "item_urls"], stmts);
}

export async function persistResolvedItemBody(db: DatabasePort, localId: string, body: string, fields: Record<string, FieldValue>): Promise<void> {
  await db.execBatch(
    ["items", "item_links", "item_urls"],
    [{ sql: "UPDATE items SET body = ? WHERE local_id = ?", params: [body, localId] }, ...buildSyncItemIndexStmts(localId, body, fields)],
  );
}

export function getItemsMatchingBody(db: DatabasePort, likePattern: string): Promise<ReferencingItemRow[]> {
  return db.query<ReferencingItemRow>("SELECT local_id, body, fields_json, issue_id, dirty_fields_json, sync_status FROM items WHERE body LIKE ?", [
    likePattern,
  ]);
}

export async function applyResolvedLocalRefPropagation(
  db: DatabasePort,
  referencing: readonly ReferencingItemRow[],
  commentRows: ReadonlyArray<{ localId: string; body: string }>,
  likePattern: string,
  rewriteBody: (body: string) => string,
): Promise<void> {
  const tables: TableName[] = [
    ...(referencing.length > 0 ? (["items", "item_links", "item_urls", "outbox"] as const) : []),
    ...(commentRows.length > 0 ? (["item_comments"] as const) : []),
  ];
  const now = new Date().toISOString();
  await db.transaction(tables, async (tx) => {
    for (const row of referencing) {
      const updatedBody = rewriteBody(row.body);
      if (updatedBody === row.body) continue;

      const fields = JSON.parse(row.fields_json || "{}") as Record<string, FieldValue>;
      await tx.exec("UPDATE items SET body = ? WHERE local_id = ?", [updatedBody, row.local_id]);
      await syncItemIndexes(tx, row.local_id, updatedBody, fields, { skipLinks: row.sync_status === "draft" });

      if (row.issue_id && row.sync_status !== "pending_create") {
        const dirty = [...new Set<MergeableField>([...(JSON.parse(row.dirty_fields_json || "[]") as MergeableField[]), "body"])];
        if (row.sync_status !== "conflict") {
          await tx.exec("UPDATE items SET dirty_fields_json = ?, sync_status = 'pending_update', local_updated_at = ? WHERE local_id = ?", [
            JSON.stringify(dirty),
            now,
            row.local_id,
          ]);
        }
        await requeueOrInsertUpdateOutbox(tx, row.local_id, dirty, now);
      }
    }
    if (commentRows.length > 0) {
      await rewritePendingCommentBodiesInTx(tx, likePattern, rewriteBody, commentRows);
    }
  });
}

export function markMediaAssetUploading(db: DatabasePort, assetId: string): Promise<void> {
  return db.execBatch(["media_assets"], [{ sql: "UPDATE media_assets SET upload_state = 'uploading' WHERE asset_id = ?", params: [assetId] }]);
}

export async function finalizeMediaAssetUpload(
  db: DatabasePort,
  assetId: string,
  filename: string,
  remoteUrl: string,
  rewriteBody: (body: string) => string,
): Promise<void> {
  const likePattern = `%opfs://${filename}%`;
  await db.transaction(["media_assets", "items", "item_comments", "item_links", "item_urls", "outbox"], async (tx) => {
    await tx.exec("UPDATE media_assets SET remote_url = ?, upload_state = 'uploaded' WHERE asset_id = ?", [remoteUrl, assetId]);
    const rows = await tx.query<{ local_id: string; body: string; fields_json: string; sync_status: string }>(
      "SELECT local_id, body, fields_json, sync_status FROM items WHERE body LIKE ?",
      [likePattern],
    );
    for (const row of rows) {
      const nextBody = rewriteBody(row.body);
      await tx.exec("UPDATE items SET body = ? WHERE local_id = ?", [nextBody, row.local_id]);
      await syncItemIndexes(tx, row.local_id, nextBody, JSON.parse(row.fields_json || "{}") as Record<string, FieldValue>, {
        skipLinks: row.sync_status === "draft",
      });
    }
    await rewritePendingCommentBodiesInTx(tx, likePattern, rewriteBody);
    await execOutboxStmt(tx, buildOutboxDeleteStmt({ entityLocalId: assetId, opType: "UPLOAD_MEDIA" }));
  });
}

export async function promoteCreatedLabel(
  db: DatabasePort,
  localLabelId: string,
  jobId: number,
  created: { id: string; name: string; color: string; description: string },
): Promise<void> {
  await db.execBatch(
    ["labels", "outbox"],
    [
      { sql: "DELETE FROM labels WHERE id = ?", params: [localLabelId] },
      {
        sql: `INSERT INTO labels (id, name, color, description) VALUES (?, ?, ?, ?)
            ON CONFLICT(name) DO UPDATE SET id = excluded.id, color = excluded.color, description = excluded.description`,
        params: [created.id, created.name, created.color, created.description],
      },
      buildOutboxDeleteStmt({ id: jobId }),
    ],
  );
}

export function checkpointItemIssueCreated(
  db: DatabasePort,
  localId: string,
  jobId: number,
  issue: { issueId: string; issueNumber: number; url: string },
  step: string,
  checkpoint: Record<string, unknown>,
): Promise<void> {
  return db.execBatch(
    ["items", "outbox"],
    [
      {
        sql: "UPDATE items SET issue_id = ?, issue_number = ?, url = ?, item_type = 'ISSUE' WHERE local_id = ?",
        params: [issue.issueId, issue.issueNumber, issue.url, localId],
      },
      buildOutboxUpdateStmt({ id: jobId }, { step, checkpoint }),
    ],
  );
}

export function checkpointItemAttached(
  db: DatabasePort,
  localId: string,
  jobId: number,
  projectItemId: string,
  fullDatabaseId: string | null,
  step: string,
  checkpoint: Record<string, unknown>,
): Promise<void> {
  return db.execBatch(
    ["items", "outbox"],
    [
      {
        sql: "UPDATE items SET project_item_id = ?, full_database_id = ? WHERE local_id = ?",
        params: [projectItemId, fullDatabaseId, localId],
      },
      buildOutboxUpdateStmt({ id: jobId }, { step, checkpoint }),
    ],
  );
}

export async function finalizeCreatedItem(db: DatabasePort, localId: string, jobId: number, updatedAt: string, snapshot: ItemSnapshot): Promise<void> {
  await db.transaction(["items", "outbox"], async (tx) => {
    const follow = (await hasFollowUpOutboxJob(tx, localId, jobId)) ? 1 : 0;
    await tx.exec(
      `UPDATE items SET
        remote_updated_at = ?, base_snapshot_json = ?,
        dirty_fields_json = CASE WHEN ? THEN dirty_fields_json ELSE '[]' END,
        sync_status = CASE WHEN ? THEN 'pending_update' ELSE 'synced' END, sync_error = ''
       WHERE local_id = ?`,
      [updatedAt, JSON.stringify(snapshot), follow, follow, localId],
    );
    await execOutboxStmt(tx, buildOutboxDeleteStmt({ id: jobId }));
  });
}

export async function recordPermanentOutboxFailure(
  db: DatabasePort,
  jobId: number,
  opType: OutboxOpType,
  entityLocalId: string,
  errMsg: string,
): Promise<void> {
  const stmts: SqlStatement[] = [buildOutboxUpdateStmt({ id: jobId }, { status: "failed", incrementAttempts: true, lastError: errMsg })];
  const tables: TableName[] = ["outbox"];
  if (opType === "CREATE_ITEM" || opType === "UPDATE_ITEM") {
    stmts.push({ sql: "UPDATE items SET sync_status = 'error', sync_error = ? WHERE local_id = ?", params: [errMsg, entityLocalId] });
    tables.push("items");
  } else if (opType === "CREATE_COMMENT") {
    stmts.push(markCommentErrorStmt(entityLocalId, errMsg));
    tables.push("item_comments");
  } else if (opType === "UPLOAD_MEDIA") {
    stmts.push({ sql: "UPDATE media_assets SET upload_state = 'error' WHERE asset_id = ?", params: [entityLocalId] });
    tables.push("media_assets");
  }
  await db.execBatch(tables, stmts);
}
