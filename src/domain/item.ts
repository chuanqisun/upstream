export type SyncItemStatus = "draft" | "synced" | "pending_create" | "pending_update" | "conflict" | "error";

export type CommentSyncStatus = "synced" | "pending_create" | "error";

export type IssueState = "OPEN" | "CLOSED";

export type ItemType = "ISSUE" | "DRAFT_ISSUE" | "PULL_REQUEST";

export const WRITABLE_FIELD_TYPES = ["SINGLE_SELECT", "MULTI_SELECT", "TEXT", "NUMBER", "DATE", "ITERATION"] as const;

export type WritableFieldType = (typeof WRITABLE_FIELD_TYPES)[number];

export type FieldValue = string | string[] | number | null;

export const CORE_MERGE_FIELDS = ["title", "body", "state", "labels"] as const;

export type CoreMergeField = (typeof CORE_MERGE_FIELDS)[number];

export type MergeableField = CoreMergeField | `field:${string}`;

export interface ItemSnapshot {
  title: string;
  body: string;
  state: IssueState;
  labels: string[];
  fields: Record<string, FieldValue>;
}

export interface KnowledgeItem extends ItemSnapshot {
  localId: string;
  projectItemId: string | null;
  fullDatabaseId: string | null;
  issueId: string | null;
  issueNumber: number | null;
  itemType: ItemType;
  isArchived: boolean;
  url: string;
  remoteUpdatedAt: string;
  localUpdatedAt: string;
  baseSnapshot: ItemSnapshot | null;
  dirtyFields: MergeableField[];
  conflictRemote: ItemSnapshot | null;
  syncStatus: SyncItemStatus;
  syncError: string;
  commentsCount: number;
  commentsFetchedAt: string;
  isLocked: boolean;
}

export interface CommentRecord {
  localId: string;
  itemLocalId: string;
  remoteCommentId: string | null;
  authorLogin: string;
  body: string;
  url: string;
  createdAt: string;
  isMinimized: boolean;
  syncStatus: CommentSyncStatus;
  syncError: string;
}

export interface KnowledgeItemSummary extends KnowledgeItem {
  outgoingCount: number;
  incomingCount: number;
}

export type ItemDraft = ItemSnapshot;

export interface LabelRecord {
  id: string;
  name: string;
  color: string;
  description: string;
}

export interface ProjectFieldOption {
  id: string;
  name: string;
  color?: string;
  description?: string;
}

export interface ProjectFieldRecord {
  id: string;
  name: string;
  dataType: string;
  options: ProjectFieldOption[];
}

export interface ProjectViewRecord {
  id: string;
  number: number;
  name: string;
  layout: string;
  filter: string;
  visibleFieldIds: string[];
}

export type MediaUploadState = "local_only" | "uploading" | "uploaded" | "error";

export interface MediaAssetRecord {
  assetId: string;
  filename: string;
  repoPath: string;
  mimeType: string;
  byteSize: number;
  opfsPath: string;
  remoteUrl: string;
  uploadState: MediaUploadState;
  createdAt: string;
}

export type OutboxOpType = "CREATE_LABEL" | "UPLOAD_MEDIA" | "CREATE_ITEM" | "UPDATE_ITEM" | "CREATE_COMMENT";

export type OutboxStatus = "queued" | "in_flight" | "blocked_conflict" | "failed";

export interface OutboxRecord {
  id: number;
  opType: OutboxOpType;
  entityLocalId: string;
  dependsOnId: number | null;
  step: string;
  checkpoint: Record<string, unknown>;
  payload: Record<string, unknown>;
  status: OutboxStatus;
  attempts: number;
  nextRetryAt: string | null;
  lastError: string;
  createdAt: string;
  updatedAt: string;
}

export type SyncConnection = "online" | "offline";

export type SyncPhase = "idle" | "pulling_meta" | "pulling_items" | "pushing" | "paused_offline" | "error";

export interface SyncEvent {
  at: string;
  summary: string;
  kind: "pull" | "push" | "merge" | "conflict" | "error";
}

export type ItemRef = `${number}` | `local:${string}`;

export interface SyncStatus {
  connection: SyncConnection;
  phase: SyncPhase;
  autoSyncPaused: boolean;
  outgoing: {
    total: number;
    creates: number;
    updates: number;
    mediaUploads: number;
    conflicts: number;
    failed: number;
  };
  incoming: {
    active: boolean;
    fetchedCount: number;
    totalCount: number;
    lastAdded: number;
    lastUpdated: number;
    lastRemoved: number;
  };
  lastSyncedAt: string | null;
  rateLimitRemaining: number | null;
  recentEvents: SyncEvent[];
}

const WRITABLE_SET = new Set<string>(WRITABLE_FIELD_TYPES);

export function isWritableField(field: ProjectFieldRecord): boolean {
  return WRITABLE_SET.has(field.dataType);
}

export function fieldKey(fieldId: string): `field:${string}` {
  return `field:${fieldId}`;
}

export function fieldIdFromKey(key: MergeableField): string | null {
  return key.startsWith("field:") ? key.slice(6) : null;
}

export function normalizeFieldValue(val: FieldValue | undefined): FieldValue {
  if (val === undefined || val === null) return null;
  if (Array.isArray(val)) return [...new Set(val.map((v) => v.trim()).filter(Boolean))];
  if (typeof val === "number") return Number.isFinite(val) ? val : null;
  const trimmed = val.trim();
  return trimmed ? trimmed : null;
}

export function normalizeFieldsMap(fields: Record<string, FieldValue> | undefined): Record<string, FieldValue> {
  const out: Record<string, FieldValue> = {};
  if (!fields) return out;
  for (const [id, raw] of Object.entries(fields)) {
    const val = normalizeFieldValue(raw);
    if (val !== null && (!Array.isArray(val) || val.length > 0)) {
      out[id] = val;
    }
  }
  return out;
}

export function flattenFieldsText(fields: Record<string, FieldValue>): string {
  const parts: string[] = [];
  for (const val of Object.values(fields)) {
    if (val == null) continue;
    if (Array.isArray(val)) parts.push(...val);
    else parts.push(String(val));
  }
  return parts.join(" ");
}

export function formatFieldValue(val: FieldValue | undefined): string {
  if (val == null || val === "") return "";
  return Array.isArray(val) ? val.join(", ") : String(val);
}

export function extractSnapshot(item: ItemSnapshot): ItemSnapshot {
  return {
    title: item.title,
    body: item.body,
    state: item.state,
    labels: [...item.labels],
    fields: normalizeFieldsMap(item.fields),
  };
}

export function getSnapshotValue(snap: ItemSnapshot, key: MergeableField): unknown {
  const fid = fieldIdFromKey(key);
  if (fid) return snap.fields[fid] ?? null;
  return snap[key as CoreMergeField];
}

export function setSnapshotValue(snap: ItemSnapshot, key: MergeableField, value: unknown): void {
  const fid = fieldIdFromKey(key);
  if (fid) {
    const norm = normalizeFieldValue(value as FieldValue);
    if (norm === null || (Array.isArray(norm) && norm.length === 0)) {
      delete snap.fields[fid];
    } else {
      snap.fields[fid] = norm;
    }
    return;
  }
  if (key === "labels") snap.labels = Array.isArray(value) ? [...(value as string[])] : [];
  else if (key === "state") snap.state = value === "CLOSED" ? "CLOSED" : "OPEN";
  else if (key === "title" || key === "body") snap[key] = String(value ?? "");
}

export function isSameValue(a: unknown, b: unknown): boolean {
  if (Array.isArray(a) || Array.isArray(b)) {
    const aa = Array.isArray(a) ? [...a].sort() : [];
    const bb = Array.isArray(b) ? [...b].sort() : [];
    return aa.length === bb.length && aa.every((v, i) => v === bb[i]);
  }
  return (a ?? null) === (b ?? null);
}

export function allMergeKeys(...snaps: Array<ItemSnapshot | null | undefined>): MergeableField[] {
  const keys = new Set<MergeableField>(CORE_MERGE_FIELDS);
  for (const s of snaps) {
    if (!s?.fields) continue;
    for (const fid of Object.keys(s.fields)) keys.add(fieldKey(fid));
  }
  return [...keys];
}

export function isSameSnapshot(a: ItemSnapshot, b: ItemSnapshot): boolean {
  return allMergeKeys(a, b).every((k) => isSameValue(getSnapshotValue(a, k), getSnapshotValue(b, k)));
}

export function hasDraftContent(draft: ItemSnapshot, baseline: ItemSnapshot | null): boolean {
  if (draft.title.trim().length > 0 || draft.body.trim().length > 0) return true;
  if (baseline) return !isSameSnapshot(draft, baseline);
  return draft.labels.length > 0 || Object.keys(normalizeFieldsMap(draft.fields)).length > 0;
}

export function formatItemTitle(item: Pick<KnowledgeItem, "title" | "syncStatus">): string {
  const trimmed = item.title.trim();
  if (trimmed) return trimmed;
  return item.syncStatus === "draft" ? "Untitled draft" : "Untitled";
}

export function formatItemNum(item: Pick<KnowledgeItem, "issueNumber"> & { syncStatus?: SyncItemStatus }): string {
  if (item.issueNumber != null) return `#${item.issueNumber}`;
  return item.syncStatus === "draft" ? "draft" : "local";
}

export function itemRefFromItem(item: Pick<KnowledgeItem, "localId" | "issueNumber">): ItemRef {
  return item.issueNumber != null ? `${item.issueNumber}` : `local:${item.localId}`;
}

export function getItemUpdatedAt(item: Pick<KnowledgeItem, "remoteUpdatedAt" | "localUpdatedAt" | "syncStatus">): string {
  if (item.syncStatus !== "synced" && item.localUpdatedAt > item.remoteUpdatedAt) return item.localUpdatedAt;
  return item.remoteUpdatedAt || item.localUpdatedAt;
}

export function orderProjectFields(
  fields: readonly ProjectFieldRecord[],
  activeView: ProjectViewRecord | null,
  populatedValues?: Readonly<Record<string, FieldValue>>,
): { primary: ProjectFieldRecord[]; extra: ProjectFieldRecord[] } {
  const writable = fields.filter(isWritableField);
  if (!activeView?.visibleFieldIds.length) return { primary: writable, extra: [] };

  const byId = new Map(writable.map((f) => [f.id, f]));
  const seen = new Set<string>();
  const primary: ProjectFieldRecord[] = [];
  const add = (f: ProjectFieldRecord | undefined) => {
    if (f && !seen.has(f.id)) {
      seen.add(f.id);
      primary.push(f);
    }
  };

  for (const id of activeView.visibleFieldIds) add(byId.get(id));
  if (populatedValues) {
    for (const f of writable) if (formatFieldValue(populatedValues[f.id])) add(f);
  }
  const extra = writable.filter((f) => !seen.has(f.id));
  return primary.length > 0 ? { primary, extra } : { primary: writable, extra: [] };
}

export const MAX_COMMENT_BODY_LENGTH = 65_536;

export function buildProjectItemUrl(projectUrl: string, fullDatabaseId: string | null, viewNumber?: number): string {
  const base = viewNumber != null ? `${projectUrl.replace(/\/+$/, "")}/views/${viewNumber}` : projectUrl.replace(/\/+$/, "");
  return fullDatabaseId ? `${base}?pane=issue&itemId=${encodeURIComponent(fullDatabaseId)}` : base;
}
