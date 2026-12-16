import {
  flattenFieldsText,
  normalizeFieldsMap,
  type FieldValue,
  type ItemSnapshot,
  type ItemType,
  type MergeableField,
  type SyncItemStatus,
} from "../domain/item";
import { extractIssueRefs, extractLocalRefs, extractNormalizedUrls } from "../domain/text";
import type { SqlParam, SqlStatement, SqlTx } from "./port";

export interface ItemRowWriteExtras {
  projectItemId?: string | null;
  fullDatabaseId?: string | null;
  issueId?: string | null;
  issueNumber?: number | null;
  itemType?: ItemType;
  isArchived?: boolean;
  url?: string;
  remoteUpdatedAt?: string;
  localUpdatedAt?: string;
  baseSnapshot?: ItemSnapshot | null;
  dirtyFields?: readonly MergeableField[];
  conflictRemote?: ItemSnapshot | null;
  syncStatus?: SyncItemStatus;
  syncError?: string;
  commentsCount?: number;
  commentsFetchedAt?: string;
  isLocked?: boolean;
}

export interface ItemIndexOptions {
  skipLinks?: boolean;
}

export function buildSyncItemIndexStmts(localId: string, body: string, fields: Record<string, FieldValue>, opts?: ItemIndexOptions): SqlStatement[] {
  const stmts: SqlStatement[] = [{ sql: "DELETE FROM item_links WHERE source_local_id = ?", params: [localId] }];
  if (!opts?.skipLinks) {
    for (const num of extractIssueRefs(body)) {
      stmts.push({ sql: "INSERT OR IGNORE INTO item_links (source_local_id, target_issue_number, target_local_id) VALUES (?, ?, '')", params: [localId, num] });
    }
    for (const targetLocalId of extractLocalRefs(body)) {
      if (targetLocalId !== localId) {
        stmts.push({
          sql: "INSERT OR IGNORE INTO item_links (source_local_id, target_issue_number, target_local_id) VALUES (?, 0, ?)",
          params: [localId, targetLocalId],
        });
      }
    }
  }

  stmts.push({ sql: "DELETE FROM item_urls WHERE item_local_id = ?", params: [localId] });
  const textValues = [body, ...Object.values(fields).filter((v): v is string => typeof v === "string")];
  for (const normUrl of extractNormalizedUrls(textValues)) {
    stmts.push({ sql: "INSERT OR IGNORE INTO item_urls (item_local_id, normalized_url) VALUES (?, ?)", params: [localId, normUrl] });
  }
  return stmts;
}

export function buildInsertItemStmts(localId: string, snap: ItemSnapshot, extras: ItemRowWriteExtras, indexOpts?: ItemIndexOptions): SqlStatement[] {
  const now = new Date().toISOString();
  const fields = normalizeFieldsMap(snap.fields);
  return [
    {
      sql: `INSERT INTO items (
        local_id, project_item_id, full_database_id, issue_id, issue_number,
        item_type, state, is_archived,
        title, body, url, labels_json, labels_text, fields_json, fields_text,
        remote_updated_at, local_updated_at, base_snapshot_json,
        dirty_fields_json, conflict_remote_json, sync_status, sync_error,
        comments_count, comments_fetched_at, is_locked
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      params: [
        localId,
        extras.projectItemId ?? null,
        extras.fullDatabaseId ?? null,
        extras.issueId ?? null,
        extras.issueNumber ?? null,
        extras.itemType ?? "ISSUE",
        snap.state,
        extras.isArchived ? 1 : 0,
        snap.title,
        snap.body,
        extras.url ?? "",
        JSON.stringify(snap.labels),
        snap.labels.join(" "),
        JSON.stringify(fields),
        flattenFieldsText(fields),
        extras.remoteUpdatedAt ?? "",
        extras.localUpdatedAt ?? now,
        extras.baseSnapshot ? JSON.stringify(extras.baseSnapshot) : null,
        JSON.stringify(extras.dirtyFields ?? []),
        extras.conflictRemote ? JSON.stringify(extras.conflictRemote) : null,
        extras.syncStatus ?? "synced",
        extras.syncError ?? "",
        extras.commentsCount ?? 0,
        extras.commentsFetchedAt ?? "",
        extras.isLocked ? 1 : 0,
      ],
    },
    ...buildSyncItemIndexStmts(localId, snap.body, fields, indexOpts),
  ];
}

export function buildUpdateItemStmts(localId: string, snap: ItemSnapshot, extras: ItemRowWriteExtras = {}, indexOpts?: ItemIndexOptions): SqlStatement[] {
  const fields = normalizeFieldsMap(snap.fields);
  const sets: string[] = ["state = ?", "title = ?", "body = ?", "labels_json = ?", "labels_text = ?", "fields_json = ?", "fields_text = ?"];
  const params: SqlParam[] = [
    snap.state,
    snap.title,
    snap.body,
    JSON.stringify(snap.labels),
    snap.labels.join(" "),
    JSON.stringify(fields),
    flattenFieldsText(fields),
  ];

  const pushCol = (col: string, val: SqlParam) => {
    sets.push(`${col} = ?`);
    params.push(val);
  };

  if (extras.projectItemId !== undefined) pushCol("project_item_id", extras.projectItemId);
  if (extras.fullDatabaseId !== undefined) pushCol("full_database_id", extras.fullDatabaseId);
  if (extras.issueId !== undefined) pushCol("issue_id", extras.issueId);
  if (extras.issueNumber !== undefined) pushCol("issue_number", extras.issueNumber);
  if (extras.itemType !== undefined) pushCol("item_type", extras.itemType);
  if (extras.isArchived !== undefined) pushCol("is_archived", extras.isArchived ? 1 : 0);
  if (extras.url !== undefined) pushCol("url", extras.url);
  if (extras.remoteUpdatedAt !== undefined) pushCol("remote_updated_at", extras.remoteUpdatedAt);
  if (extras.localUpdatedAt !== undefined) pushCol("local_updated_at", extras.localUpdatedAt);
  if (extras.baseSnapshot !== undefined) pushCol("base_snapshot_json", extras.baseSnapshot ? JSON.stringify(extras.baseSnapshot) : null);
  if (extras.dirtyFields !== undefined) pushCol("dirty_fields_json", JSON.stringify(extras.dirtyFields));
  if (extras.conflictRemote !== undefined) pushCol("conflict_remote_json", extras.conflictRemote ? JSON.stringify(extras.conflictRemote) : null);
  if (extras.syncStatus !== undefined) pushCol("sync_status", extras.syncStatus);
  if (extras.syncError !== undefined) pushCol("sync_error", extras.syncError);
  if (extras.commentsCount !== undefined) pushCol("comments_count", extras.commentsCount);
  if (extras.commentsFetchedAt !== undefined) pushCol("comments_fetched_at", extras.commentsFetchedAt);
  if (extras.isLocked !== undefined) pushCol("is_locked", extras.isLocked ? 1 : 0);

  params.push(localId);
  return [{ sql: `UPDATE items SET ${sets.join(", ")} WHERE local_id = ?`, params }, ...buildSyncItemIndexStmts(localId, snap.body, fields, indexOpts)];
}

async function execAll(tx: SqlTx, stmts: readonly SqlStatement[]): Promise<void> {
  for (const st of stmts) await tx.exec(st.sql, st.params);
}

export const syncItemIndexes = (tx: SqlTx, localId: string, body: string, fields: Record<string, FieldValue>, opts?: ItemIndexOptions) =>
  execAll(tx, buildSyncItemIndexStmts(localId, body, fields, opts));

export const insertItemRow = (tx: SqlTx, localId: string, snap: ItemSnapshot, extras: ItemRowWriteExtras, indexOpts?: ItemIndexOptions) =>
  execAll(tx, buildInsertItemStmts(localId, snap, extras, indexOpts));

export const updateItemRow = (tx: SqlTx, localId: string, snap: ItemSnapshot, extras: ItemRowWriteExtras = {}, indexOpts?: ItemIndexOptions) =>
  execAll(tx, buildUpdateItemStmts(localId, snap, extras, indexOpts));
