import { buildUpdateItemStmts } from "../db/item-writer";
import type { DatabasePort, SqlStatement } from "../db/port";
import { getLabels, getProjectFields } from "../db/queries";
import {
  buildDeleteSyncedCommentsStmt,
  buildRehomeOutboxStmt,
  buildRehomePreludeStmts,
  buildRequeueCommentStmt,
  buildResetMediaLocalStmt,
  loadRehomeSnapshot,
} from "../db/rehome-store";
import { allMergeKeys, type FieldValue, type ItemSnapshot, type MergeableField, type ProjectFieldRecord } from "../domain/item";
import { extractLocalRefs, extractOpfsMediaFilenames, rewriteInternalIssueRefs } from "../domain/text";
import type { BootstrapData, GitHubGateway } from "../github/types";
import type { MediaStore } from "../media/opfs-store";

const REMOTE_BINDING_META_KEYS = [
  "owner",
  "repo",
  "project_number",
  "repo_id",
  "project_id",
  "project_url",
  "project_title",
  "default_branch",
  "last_schema_sync_at",
  "last_items_sync_at",
  "remote_total_count",
] as const;

function remapFieldsForTarget(
  fields: Record<string, FieldValue>,
  oldFieldsById: ReadonlyMap<string, ProjectFieldRecord>,
  targetFieldsByKey: ReadonlyMap<string, ProjectFieldRecord>,
): Record<string, FieldValue> {
  const out: Record<string, FieldValue> = {};
  for (const [oldId, val] of Object.entries(fields)) {
    if (val === null || val === undefined || val === "") continue;
    const oldField = oldFieldsById.get(oldId);
    if (!oldField) continue;
    const targetField = targetFieldsByKey.get(`${oldField.name.trim().toLowerCase()}:${oldField.dataType}`);
    if (!targetField) continue;

    if ((targetField.dataType === "SINGLE_SELECT" || targetField.dataType === "ITERATION") && typeof val === "string") {
      const opt = targetField.options.find((o) => o.name.toLowerCase() === val.toLowerCase());
      if (opt) out[targetField.id] = opt.name;
    } else if (targetField.dataType === "MULTI_SELECT" && Array.isArray(val)) {
      const mapped = val.map((v) => targetField.options.find((o) => o.name.toLowerCase() === v.toLowerCase())?.name).filter((v): v is string => Boolean(v));
      if (mapped.length > 0) out[targetField.id] = [...new Set(mapped)];
    } else if (targetField.dataType === "TEXT" || targetField.dataType === "NUMBER" || targetField.dataType === "DATE") {
      out[targetField.id] = val;
    }
  }
  return out;
}

export interface RehomeResult {
  itemCount: number;
  keptIssueIds: Set<string>;
}

/**
 * Atomically detaches local items from any previous GitHub remote and rebuilds a clean,
 * acyclic outbox targeting `targetBoot`. When `sameRepo` is true, existing repo issues
 * skip `createIssue` via the `ISSUE_CREATED` checkpoint to avoid duplicate repository issues.
 */
export async function rehomeLocalForRemote(
  db: DatabasePort,
  mediaStore: MediaStore,
  targetBoot: BootstrapData,
  opts: { sameRepo: boolean },
): Promise<RehomeResult> {
  const [{ items, pendingComments, mediaRows }, oldFields, oldLabels] = await Promise.all([loadRehomeSnapshot(db), getProjectFields(db), getLabels(db)]);
  const oldLabelsByLower = new Map(oldLabels.map((l) => [l.name.toLowerCase(), l]));

  const opfsAvailable = new Set<string>();
  if (!opts.sameRepo) {
    for (const m of mediaRows) {
      if (await mediaStore.read(m.filename)) opfsAvailable.add(m.asset_id);
    }
  }

  const publishedItems = items.filter((it) => it.syncStatus !== "draft");
  const draftItems = items.filter((it) => it.syncStatus === "draft");

  const oldFieldsById = new Map(oldFields.map((f) => [f.id, f]));
  const targetFieldsByKey = new Map((targetBoot.project?.fields ?? []).map((f) => [`${f.name.trim().toLowerCase()}:${f.dataType}`, f]));
  const oldNumToLocalId = new Map<number, string>();
  for (const it of publishedItems) {
    if (it.issueNumber != null) oldNumToLocalId.set(it.issueNumber, it.localId);
  }

  const keptIssueIds = new Set<string>();
  const now = new Date().toISOString();

  // Single atomic execBatch eliminates N*5 sequential worker RPCs during rehome
  let nextOutboxId = 1;

  const targetLabels = targetBoot.repository?.labels ?? [];
  const targetLabelLower = new Set(targetLabels.map((l) => l.name.toLowerCase()));
  const labelsToInsert = [...targetLabels];

  let lastLabelJobId: number | null = null;
  const labelOutboxStmts: SqlStatement[] = [];
  for (const it of publishedItems) {
    for (const name of it.labels) {
      const lower = name.toLowerCase();
      if (targetLabelLower.has(lower)) continue;
      targetLabelLower.add(lower);
      const old = oldLabelsByLower.get(lower);
      const color = old?.color || "525252";
      const description = old?.description || "";
      const localLabelId = `local:label:${crypto.randomUUID()}`;
      labelsToInsert.push({ id: localLabelId, name, color, description });
      const jobId = nextOutboxId++;
      labelOutboxStmts.push(buildRehomeOutboxStmt(jobId, "CREATE_LABEL", localLabelId, null, { name, color, description }, now));
      lastLabelJobId = jobId;
    }
  }
  const stmts: SqlStatement[] = [...buildRehomePreludeStmts(REMOTE_BINDING_META_KEYS, labelsToInsert), ...labelOutboxStmts];

  const mediaUrlToOpfs = new Map<string, string>();
  const mediaJobByFilename = new Map<string, number>();
  if (!opts.sameRepo) {
    const publishedBodies = [...publishedItems.map((it) => it.body), ...pendingComments.map((c) => c.body)];
    for (const m of mediaRows) {
      if (!opfsAvailable.has(m.asset_id)) continue;
      if (m.remote_url) mediaUrlToOpfs.set(m.remote_url, `opfs://${m.filename}`);
      stmts.push(buildResetMediaLocalStmt(m.asset_id));
      const referencedByPublished = publishedBodies.some((b) => b.includes(`opfs://${m.filename}`) || (m.remote_url ? b.includes(m.remote_url) : false));
      if (referencedByPublished) {
        const jobId = nextOutboxId++;
        stmts.push(buildRehomeOutboxStmt(jobId, "UPLOAD_MEDIA", m.asset_id, null, { filename: m.filename, repoPath: m.repo_path, mimeType: m.mime_type }, now));
        mediaJobByFilename.set(m.filename, jobId);
      }
    }
  }

  const createJobByLocalId = new Map<string, number>();

  const rewriteBodyForTarget = (raw: string): string => {
    let next = raw;
    for (const [remoteUrl, opfsUrl] of mediaUrlToOpfs) {
      if (next.includes(remoteUrl)) next = next.split(remoteUrl).join(opfsUrl);
    }
    return opts.sameRepo ? next : rewriteInternalIssueRefs(next, oldNumToLocalId);
  };

  const resolveDepId = (body: string, baseDeps: Array<number | null | undefined>): number | null => {
    const deps = baseDeps.filter((id): id is number => id != null);
    for (const fname of extractOpfsMediaFilenames(body)) {
      const mid = mediaJobByFilename.get(fname);
      if (mid != null) deps.push(mid);
    }
    for (const refId of extractLocalRefs(body)) {
      const cid = createJobByLocalId.get(refId);
      if (cid != null) deps.push(cid);
    }
    return deps.length > 0 ? Math.max(...deps) : null;
  };

  for (const it of publishedItems) {
    const nextBody = rewriteBodyForTarget(it.body);
    const nextFields = remapFieldsForTarget(it.fields, oldFieldsById, targetFieldsByKey);
    const nextSnap: ItemSnapshot = {
      title: it.title,
      body: nextBody,
      state: it.state,
      labels: it.labels,
      fields: nextFields,
    };

    const reuseExistingIssue = Boolean(opts.sameRepo && it.issueId && it.issueNumber != null);
    if (reuseExistingIssue && it.issueId) keptIssueIds.add(it.issueId);

    stmts.push(
      ...buildUpdateItemStmts(it.localId, nextSnap, {
        projectItemId: null,
        fullDatabaseId: null,
        issueId: reuseExistingIssue ? it.issueId : null,
        issueNumber: reuseExistingIssue ? it.issueNumber : null,
        url: reuseExistingIssue ? it.url : "",
        baseSnapshot: null,
        dirtyFields: allMergeKeys(nextSnap),
        conflictRemote: null,
        syncStatus: "pending_create",
        syncError: "",
        ...(!opts.sameRepo ? { commentsCount: 0, commentsFetchedAt: "", isLocked: false } : {}),
      }),
    );

    const depId = resolveDepId(nextSnap.body, [lastLabelJobId]);
    const step = reuseExistingIssue ? "ISSUE_CREATED" : "INIT";
    const issueDirty = reuseExistingIssue ? it.dirtyFields.filter((f): f is MergeableField => !f.startsWith("field:")) : [];
    const checkpoint = reuseExistingIssue
      ? { issueId: it.issueId, issueNumber: it.issueNumber, url: it.url, ...(issueDirty.length > 0 ? { issueDirty } : {}) }
      : {};

    const jobId = nextOutboxId++;
    stmts.push(buildRehomeOutboxStmt(jobId, "CREATE_ITEM", it.localId, depId, nextSnap, now, { step, checkpoint }));
    createJobByLocalId.set(it.localId, jobId);
  }

  for (const it of draftItems) {
    const nextSnap: ItemSnapshot = {
      title: it.title,
      body: rewriteBodyForTarget(it.body),
      state: it.state,
      labels: it.labels,
      fields: remapFieldsForTarget(it.fields, oldFieldsById, targetFieldsByKey),
    };
    stmts.push(...buildUpdateItemStmts(it.localId, nextSnap, { syncStatus: "draft", syncError: "" }, { skipLinks: true }));
  }

  if (!opts.sameRepo) stmts.push(buildDeleteSyncedCommentsStmt());
  const lastCommentJobByItem = new Map<string, number>();
  for (const c of pendingComments) {
    const nextBody = rewriteBodyForTarget(c.body);
    stmts.push(buildRequeueCommentStmt(c.localId, nextBody));
    const depId = resolveDepId(nextBody, [createJobByLocalId.get(c.itemLocalId), lastCommentJobByItem.get(c.itemLocalId)]);
    const jobId = nextOutboxId++;
    stmts.push(buildRehomeOutboxStmt(jobId, "CREATE_COMMENT", c.localId, depId, { itemLocalId: c.itemLocalId, body: nextBody }, now));
    lastCommentJobByItem.set(c.itemLocalId, jobId);
  }

  await db.execBatch(["items", "item_comments", "item_links", "item_urls", "labels", "outbox", "media_assets", "sync_meta"], stmts);

  return { itemCount: publishedItems.length, keptIssueIds };
}

export async function clearRemoteProjectItems(
  gateway: GitHubGateway,
  projectId: string,
  opts?: { closeIssues?: boolean; keepIssueIds?: ReadonlySet<string> },
): Promise<{ removedItems: number; closedIssues: number }> {
  const itemIds: string[] = [];
  const openIssueIds = new Set<string>();
  let cursor: string | null = null;

  while (true) {
    const page = await gateway.fetchProjectItemIdsPage(cursor);
    for (const id of page.ids) itemIds.push(id);
    for (const issueId of page.openIssueIds ?? []) openIssueIds.add(issueId);
    if (!page.hasNextPage || !page.endCursor) break;
    cursor = page.endCursor;
  }

  for (const itemId of itemIds) {
    await gateway.deleteProjectItem(projectId, itemId);
  }

  let closedIssues = 0;
  if (opts?.closeIssues) {
    for (const issueId of openIssueIds) {
      if (opts.keepIssueIds?.has(issueId)) continue;
      await gateway.updateIssue({ id: issueId, state: "CLOSED" });
      closedIssues += 1;
    }
  }

  return { removedItems: itemIds.length, closedIssues };
}
