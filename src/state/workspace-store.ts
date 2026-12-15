import { BehaviorSubject, distinctUntilChanged, filter, from, of, shareReplay, startWith, Subject, switchMap, type Observable } from "rxjs";
import { createLocalComment, discardLocalComment, getCommentsForItem, retryFailedComment } from "../db/comments";
import {
  createLocalItem,
  createLocalLabel,
  resolveItemConflict,
  retryFailedItem,
  revertItemToServerState,
  updateLocalItem,
  type ConflictResolution,
} from "../db/mutations";
import { getOutboxJobs } from "../db/outbox";
import type { DatabasePort, TableName } from "../db/port";
import {
  findPotentialDuplicates,
  getAllSyncMeta,
  getBacklinks,
  getItemByIssueNumber,
  getItemByLocalId,
  getLabels,
  getProjectFields,
  getProjectViews,
  getSyncBindingState,
  queryAllItems,
  searchItemsFts,
} from "../db/queries";
import { createWorkerSqliteDb } from "../db/worker-db";
import type { CommentRecord, ItemDraft, ItemRef, ItemSnapshot, KnowledgeItem, KnowledgeItemSummary, LabelRecord, ProjectFieldRecord } from "../domain/item";
import { createGitHubClient } from "../github/client";
import { validateBootstrapPermissions } from "../github/mapper";
import type { GitHubConfig, GitHubGateway } from "../github/types";
import { registerMediaUrlResolver } from "../media/media-img.element";
import { createOpfsMediaStore, type MediaStore } from "../media/opfs-store";
import { createMediaUrlResolver, saveLocalMedia } from "../media/resolver";
import { createSyncEngine } from "../sync/engine";
import { derive, slice } from "../ui-kit";
import { clearGitHubToken, isConfigReady, loadGitHubConfig, saveGitHubConfig } from "./config";

export type RemoteSwitchStrategy = "pull_from_remote" | "pull_replace_local" | "merge_into_remote" | "overwrite_remote";

export interface SaveConfigOptions {
  strategy?: RemoteSwitchStrategy;
}

export interface DbStats {
  byteSize: number;
  freeBytes: number;
  itemCount: number;
}

export type WorkspaceStore = ReturnType<typeof createWorkspaceStore>;

let singleton: WorkspaceStore | null = null;
export const getWorkspaceStore = (): WorkspaceStore => (singleton ??= createWorkspaceStore());

export function createWorkspaceStore(deps?: { db?: DatabasePort; mediaStore?: MediaStore; initialConfig?: GitHubConfig }) {
  const db = deps?.db ?? createWorkerSqliteDb();
  const mediaStore = deps?.mediaStore ?? createOpfsMediaStore();
  const config$ = new BehaviorSubject<GitHubConfig>(deps?.initialConfig ?? loadGitHubConfig());
  let cachedGateway: GitHubGateway | null = null;
  let suppressAutoStart = false;

  function getGateway(): GitHubGateway | null {
    const cfg = config$.value;
    if (!isConfigReady(cfg)) return null;
    if (
      !cachedGateway ||
      cachedGateway.config.token !== cfg.token ||
      cachedGateway.config.owner !== cfg.owner ||
      cachedGateway.config.repo !== cfg.repo ||
      cachedGateway.config.projectNumber !== cfg.projectNumber
    ) {
      cachedGateway = createGitHubClient(cfg);
    }
    return cachedGateway;
  }

  const mediaResolver = createMediaUrlResolver(db, mediaStore, getGateway);
  registerMediaUrlResolver(mediaResolver);
  const syncEngine = createSyncEngine({ db, mediaStore, getGateway });

  const lockSub = db.lockState$
    .pipe(
      distinctUntilChanged(),
      filter((s) => s === "ready" && !suppressAutoStart),
    )
    .subscribe(() => void syncEngine.start());

  const onOnline = () => void syncEngine.handleReconnect();
  const onOffline = () => syncEngine.handleOffline();
  const onVisibility = () => {
    if (document.visibilityState === "visible") void syncEngine.handleVisibilityVisible();
  };

  if (typeof window !== "undefined") {
    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);
  }
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", onVisibility);
  }

  function applyConfig(next: GitHubConfig): void {
    saveGitHubConfig(next);
    cachedGateway = null;
    config$.next(next);
  }

  const watch = <T>(tables: readonly TableName[], load: () => Promise<T>): Observable<T> =>
    db.tableChanges$.pipe(
      filter((changed) => changed.some((t) => tables.includes(t))),
      startWith(null),
      switchMap(() => from(load())),
      shareReplay({ bufferSize: 1, refCount: true }),
    );

  const allItems$ = watch(["items", "item_links"], () => queryAllItems(db));
  const itemsByRef$ = slice(allItems$, (items): ReadonlyMap<ItemRef, KnowledgeItemSummary> => {
    const map = new Map<ItemRef, KnowledgeItemSummary>();
    for (const it of items) {
      map.set(`local:${it.localId}`, it);
      if (it.issueNumber != null) map.set(`${it.issueNumber}`, it);
    }
    return map;
  });
  const labels$ = watch(["labels"], () => getLabels(db));
  const labelMap$ = slice(labels$, (labels): ReadonlyMap<string, LabelRecord> => new Map(labels.map((l) => [l.name.toLowerCase(), l])));
  const fields$ = watch(["project_fields"], () => getProjectFields(db));
  const fieldMap$ = slice(fields$, (fields): ReadonlyMap<string, ProjectFieldRecord> => new Map(fields.map((f) => [f.id, f])));
  const views$ = watch(["project_views"], () => getProjectViews(db));
  const outboxJobs$ = watch(["outbox"], () => getOutboxJobs(db));
  const workspaceChanged$ = new Subject<void>();

  function resolveItemRef(ref: ItemRef): Promise<KnowledgeItem | null> {
    return ref.startsWith("local:") ? getItemByLocalId(db, ref.slice(6)) : getItemByIssueNumber(db, Number(ref));
  }

  const projectInfo$ = derive([watch(["sync_meta"], () => getAllSyncMeta(db)), config$], (meta, cfg) => ({
    title: meta.project_title || (cfg.projectNumber > 0 ? `#${cfg.projectNumber}` : ""),
    url: meta.project_url || (cfg.owner && cfg.projectNumber > 0 ? `https://github.com/users/${cfg.owner}/projects/${cfg.projectNumber}` : ""),
  })).pipe(distinctUntilChanged((a, b) => a.title === b.title && a.url === b.url));

  const projectUrl$ = slice(projectInfo$, (p) => p.url || "https://github.com");
  const isConfigured$ = slice(config$, isConfigReady);

  async function resetLocalStorage(): Promise<void> {
    suppressAutoStart = true;
    try {
      await db.resetDatabase();
      await mediaStore.clear();
      mediaResolver.revokeAll();
    } finally {
      suppressAutoStart = false;
    }
  }

  return {
    mediaResolver,
    config$: config$.asObservable(),
    isConfigured$,
    syncStatus$: syncEngine.status$,
    workspaceChanged$: workspaceChanged$.asObservable(),
    lockState$: db.lockState$,
    schemaError$: db.schemaError$,
    storageBackend$: db.storageBackend$,
    allItems$,
    itemsByRef$,
    labels$,
    labelMap$,
    fields$,
    fieldMap$,
    views$,
    projectInfo$,
    projectUrl$,
    outboxJobs$,
    getConfig: () => config$.value,

    watchItem$: (ref$: Observable<ItemRef | null>) =>
      derive([ref$, itemsByRef$], (ref, map) => ({ ref, item: ref ? (map.get(ref) ?? null) : null })).pipe(
        switchMap(({ ref, item }) => {
          if (!ref) return of(null);
          if (item) return of(item);
          return from(resolveItemRef(ref).then((found) => (found ? { ...found, outgoingCount: 0, incomingCount: 0 } : null)));
        }),
        distinctUntilChanged(isSameItemSummary),
        shareReplay({ bufferSize: 1, refCount: true }),
      ),

    watchBacklinks$: (item$: Observable<KnowledgeItemSummary | null>) =>
      item$.pipe(
        distinctUntilChanged(
          (a, b) =>
            a?.localId === b?.localId &&
            a?.issueNumber === b?.issueNumber &&
            a?.outgoingCount === b?.outgoingCount &&
            a?.incomingCount === b?.incomingCount &&
            a?.localUpdatedAt === b?.localUpdatedAt,
        ),
        switchMap((item) => {
          if (!item || (item.outgoingCount === 0 && item.incomingCount === 0)) return of({ outgoing: [], incoming: [] });
          return from(getBacklinks(db, item));
        }),
        shareReplay({ bufferSize: 1, refCount: true }),
      ),

    watchComments$: (itemLocalId$: Observable<string | null>): Observable<CommentRecord[]> =>
      itemLocalId$.pipe(
        distinctUntilChanged(),
        switchMap((localId) => (localId ? watch(["item_comments"], () => getCommentsForItem(db, localId)) : of([]))),
        shareReplay({ bufferSize: 1, refCount: true }),
      ),

    ensureCommentsFresh: (itemLocalId: string, opts?: { force?: boolean }) => syncEngine.ensureCommentsFresh(itemLocalId, opts),

    async createComment(itemLocalId: string, body: string) {
      const comment = await createLocalComment(db, itemLocalId, body);
      syncEngine.schedulePush();
      return comment;
    },

    async retryComment(commentLocalId: string) {
      await retryFailedComment(db, commentLocalId);
      syncEngine.schedulePush();
    },

    discardComment: (commentLocalId: string) => discardLocalComment(db, commentLocalId),

    searchFts: (query: string, limit = 8) => searchItemsFts(db, query, limit),
    findDuplicates: (input: { texts?: readonly string[]; title?: string; excludeLocalId?: string }) => findPotentialDuplicates(db, input),
    resolveItemRef,

    async createItem(draft: ItemDraft) {
      const item = await createLocalItem(db, draft);
      syncEngine.schedulePush();
      return item;
    },

    async updateItem(localId: string, patch: Partial<ItemSnapshot>) {
      const item = await updateLocalItem(db, localId, patch);
      syncEngine.schedulePush();
      return item;
    },

    async createLabel(name: string) {
      const label = await createLocalLabel(db, { name });
      syncEngine.schedulePush();
      return label;
    },

    async attachImage(file: File) {
      const asset = await saveLocalMedia(db, mediaStore, new Uint8Array(await file.arrayBuffer()), file.type || "image/png");
      syncEngine.schedulePush();
      return asset;
    },

    async resolveConflict(localId: string, resolution: ConflictResolution) {
      const item = await resolveItemConflict(db, localId, resolution);
      if (item.syncStatus === "pending_update") syncEngine.schedulePush();
      return item;
    },

    async retryItem(localId: string) {
      await retryFailedItem(db, localId);
      syncEngine.schedulePush();
    },

    revertItem: (localId: string) => revertItemToServerState(db, localId),
    getSyncBinding: () => getSyncBindingState(db),
    discoverWorkspace: async (token: string) => (await import("../github/discovery")).discoverWorkspace(token),
    discoverProjectByUrl: async (token: string, url: string) => (await import("../github/discovery")).discoverProjectByUrl(token, url),

    async saveConfig(next: GitHubConfig, opts?: SaveConfigOptions) {
      const strategy = opts?.strategy;
      if (strategy) {
        await syncEngine.waitForIdle();
        const targetGateway = createGitHubClient(next);
        const boot = await targetGateway.bootstrap();
        const perm = validateBootstrapPermissions(boot);
        if (!perm.ok || !boot.project) throw new Error(perm.summary || "Target GitHub Project not accessible.");

        if (strategy === "merge_into_remote" || strategy === "overwrite_remote") {
          const { clearRemoteProjectItems, rehomeLocalForRemote } = await import("../sync/rehome");
          const binding = await getSyncBindingState(db);
          let keptIssueIds: Set<string> | undefined;
          if (binding.bound) {
            const sameRepo = Boolean(binding.bound.repoId && boot.repository?.id && binding.bound.repoId === boot.repository.id);
            ({ keptIssueIds } = await rehomeLocalForRemote(db, mediaStore, boot, { sameRepo }));
          }
          if (strategy === "overwrite_remote") {
            await clearRemoteProjectItems(targetGateway, boot.project.id, { keepIssueIds: keptIssueIds });
          }
        }

        applyConfig(next);

        if (strategy === "pull_replace_local") await resetLocalStorage();
        if (strategy !== "pull_from_remote") workspaceChanged$.next();
      } else {
        applyConfig(next);
      }

      if (isConfigReady(next)) await syncEngine.syncNow({ forceFullCold: Boolean(strategy) });
    },

    disconnectToken() {
      cachedGateway = null;
      config$.next(clearGitHubToken());
    },

    syncNow: (opts?: { forceFullCold?: boolean }) => syncEngine.syncNow(opts),
    setAutoSyncPaused: (paused: boolean) => syncEngine.setAutoSyncPaused(paused),
    takeOverLock: async () => {
      await db.takeOverLock?.();
    },

    async getDbStats(): Promise<DbStats> {
      const rows = await db.query<{ byteSize: number; freeBytes: number; itemCount: number }>(
        `SELECT
          (SELECT page_count FROM pragma_page_count) * (SELECT page_size FROM pragma_page_size) AS byteSize,
          (SELECT freelist_count FROM pragma_freelist_count) * (SELECT page_size FROM pragma_page_size) AS freeBytes,
          (SELECT COUNT(*) FROM items) AS itemCount`,
      );
      const r = rows[0];
      return { byteSize: Number(r?.byteSize ?? 0), freeBytes: Number(r?.freeBytes ?? 0), itemCount: Number(r?.itemCount ?? 0) };
    },

    exportDatabase: () => db.exportBytes(),
    async importDatabase(bytes: Uint8Array) {
      if (!db.importBytes) throw new Error("Database import is not supported in this environment.");
      await syncEngine.waitForIdle();
      suppressAutoStart = true;
      try {
        await db.importBytes(bytes);
        await mediaStore.clear();
        mediaResolver.revokeAll();
        applyConfig({ token: config$.value.token, owner: "", repo: "", projectNumber: 0 });
        workspaceChanged$.next();
      } finally {
        suppressAutoStart = false;
      }
    },
    cleanDatabase: () => db.vacuum(),

    async wipeLocalDatabase() {
      await syncEngine.waitForIdle();
      applyConfig({ token: config$.value.token, owner: "", repo: "", projectNumber: 0 });
      await resetLocalStorage();
      workspaceChanged$.next();
    },

    async forceResetDatabase() {
      await syncEngine.waitForIdle();
      await resetLocalStorage();
      if (isConfigReady(config$.value)) await syncEngine.syncNow({ forceFullCold: true });
    },

    dispose() {
      lockSub.unsubscribe();
      if (typeof window !== "undefined") {
        window.removeEventListener("online", onOnline);
        window.removeEventListener("offline", onOffline);
      }
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibility);
      }
      syncEngine.dispose();
      workspaceChanged$.complete();
    },
  };
}

function isSameItemSummary(a: KnowledgeItemSummary | null, b: KnowledgeItemSummary | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.localId === b.localId &&
    a.localUpdatedAt === b.localUpdatedAt &&
    a.remoteUpdatedAt === b.remoteUpdatedAt &&
    a.syncStatus === b.syncStatus &&
    a.syncError === b.syncError &&
    a.commentsCount === b.commentsCount &&
    a.commentsFetchedAt === b.commentsFetchedAt &&
    a.isLocked === b.isLocked &&
    a.outgoingCount === b.outgoingCount &&
    a.incomingCount === b.incomingCount &&
    a.issueNumber === b.issueNumber &&
    a.isArchived === b.isArchived &&
    a.title === b.title &&
    a.body === b.body &&
    a.state === b.state &&
    a.dirtyFields.length === b.dirtyFields.length &&
    Boolean(a.conflictRemote) === Boolean(b.conflictRemote)
  );
}
