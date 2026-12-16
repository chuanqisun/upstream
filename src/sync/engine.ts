import { BehaviorSubject, filter, from, switchMap, type Observable, Subscription } from "rxjs";
import { setSyncMeta } from "../db/mutations";
import { getOutboxCounts } from "../db/outbox";
import type { DatabasePort } from "../db/port";
import { getAllSyncMeta } from "../db/queries";
import type { SyncEvent, SyncStatus } from "../domain/item";
import { GitHubApiError, isSameRemote, type GitHubGateway } from "../github/types";
import type { MediaStore } from "../media/opfs-store";
import { pullIssueComments, type PullCommentsResult } from "./comments";
import { drainOutbox } from "./outbox";
import { pullColdStreaming, pullWarmDelta, syncMetadata } from "./pull";

export interface SyncEngineOptions {
  db: DatabasePort;
  mediaStore: MediaStore;
  getGateway: () => GitHubGateway | null;
  isNavigatorOnline?: () => boolean;
  writeDebounceMs?: number;
  visibilityStaleMs?: number;
}

export interface SyncEngine {
  readonly status$: Observable<SyncStatus>;
  getStatus(): SyncStatus;
  start(): Promise<void>;
  syncNow(opts?: { forceFullCold?: boolean }): Promise<void>;
  ensureCommentsFresh(itemLocalId: string, opts?: { force?: boolean }): Promise<PullCommentsResult | null>;
  schedulePush(): void;
  handleReconnect(): Promise<void>;
  handleOffline(): void;
  handleVisibilityVisible(): Promise<void>;
  setAutoSyncPaused(paused: boolean): Promise<void>;
  waitForIdle(): Promise<void>;
  dispose(): void;
}

type RunKind = "push" | "sync" | "cold";

function mergeRunKind(a: RunKind | null, b: RunKind): RunKind {
  if (!a || a === "push") return b;
  if (a === "cold" || b === "cold") return "cold";
  return "sync";
}

function createInitialStatus(online: boolean): SyncStatus {
  return {
    connection: online ? "online" : "offline",
    phase: online ? "idle" : "paused_offline",
    autoSyncPaused: false,
    outgoing: { total: 0, creates: 0, updates: 0, mediaUploads: 0, conflicts: 0, failed: 0 },
    incoming: { active: false, fetchedCount: 0, totalCount: 0, lastAdded: 0, lastUpdated: 0, lastRemoved: 0 },
    lastSyncedAt: null,
    rateLimitRemaining: null,
    recentEvents: [],
  };
}

export function createSyncEngine(opts: SyncEngineOptions): SyncEngine {
  const isNavOnline = opts.isNavigatorOnline ?? (() => (typeof navigator !== "undefined" ? navigator.onLine : true));
  const writeDebounceMs = opts.writeDebounceMs ?? 300;
  const visibilityStaleMs = opts.visibilityStaleMs ?? 60_000;

  let inFlightSync: Promise<void> | null = null;
  let commentFetch: { localId: string; ac: AbortController; promise: Promise<PullCommentsResult | null> } | null = null;
  let queuedRun: RunKind | null = null;
  let pushTimer: ReturnType<typeof setTimeout> | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;
  let syncEpoch = 0;

  const status$ = new BehaviorSubject<SyncStatus>(createInitialStatus(isNavOnline()));

  function patchStatus(updater: (prev: SyncStatus) => SyncStatus): void {
    if (!disposed) status$.next(updater(status$.value));
  }

  function recordEvent(kind: SyncEvent["kind"], summary: string): void {
    patchStatus((prev) => ({ ...prev, recentEvents: [{ at: new Date().toISOString(), kind, summary }, ...prev.recentEvents].slice(0, 30) }));
  }

  function clearTimers(): void {
    if (pushTimer) {
      clearTimeout(pushTimer);
      pushTimer = null;
    }
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
  }

  // Reactive outgoing counts: every conflict transition also updates outbox, so draft/item-only writes skip recounting
  const countsSub: Subscription = opts.db.tableChanges$
    .pipe(
      filter((tables) => tables.includes("outbox")),
      switchMap(() => from(getOutboxCounts(opts.db))),
    )
    .subscribe((outgoing) => patchStatus((prev) => ({ ...prev, outgoing })));

  function scheduleRetryAt(nextRetryAt: string | null): void {
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    if (!nextRetryAt || disposed || !isNavOnline() || status$.value.autoSyncPaused) return;
    retryTimer = setTimeout(
      () => {
        retryTimer = null;
        void enqueueRun("push");
      },
      Math.max(500, Date.parse(nextRetryAt) - Date.now()),
    );
  }

  function handleTopLevelError(err: unknown): void {
    const apiErr = err instanceof GitHubApiError ? err : null;
    if (apiErr?.status === 0 || err instanceof TypeError) {
      patchStatus((p) => ({ ...p, connection: "offline", phase: "paused_offline", incoming: { ...p.incoming, active: false } }));
      return;
    }
    recordEvent("error", err instanceof Error ? err.message : String(err));
    patchStatus((p) => ({ ...p, phase: "error", incoming: { ...p.incoming, active: false } }));
  }

  async function runDrain(
    gateway: GitHubGateway,
    stampSyncedEvenIfEmpty: boolean,
    prefetchedCounts?: Awaited<ReturnType<typeof getOutboxCounts>>,
    prefetchedMeta?: Record<string, string>,
  ): Promise<void> {
    const initial = prefetchedCounts ?? (await getOutboxCounts(opts.db));
    patchStatus((p) => ({ ...p, outgoing: initial }));

    let failed = 0;
    let pausedOffline = false;
    let nextRetryAt: string | null = null;
    let pushed = 0;

    if (initial.total > 0) {
      patchStatus((p) => ({ ...p, connection: "online", phase: "pushing" }));
      const drain = await drainOutbox(
        opts.db,
        gateway,
        opts.mediaStore,
        {
          onJobDone: (_job, summary) => recordEvent("push", summary),
          onConflict: (_localId, summary) => recordEvent("conflict", summary),
          onPermanentError: (_job, error) => recordEvent("error", error),
          onOfflineDetected: () => {
            pausedOffline = true;
          },
          onRateLimit: (remaining) => patchStatus((p) => ({ ...p, rateLimitRemaining: remaining })),
        },
        prefetchedMeta,
      );
      ({ failed, pausedOffline, nextRetryAt, pushed } = drain);
    }

    const finalCounts = initial.total > 0 ? await getOutboxCounts(opts.db) : initial;
    if (pausedOffline) {
      patchStatus((p) => ({ ...p, outgoing: finalCounts, connection: "offline", phase: "paused_offline" }));
    } else {
      patchStatus((p) => ({
        ...p,
        outgoing: finalCounts,
        connection: "online",
        phase: failed > 0 ? "error" : "idle",
        lastSyncedAt: stampSyncedEvenIfEmpty || pushed > 0 ? new Date().toISOString() : p.lastSyncedAt,
      }));
      scheduleRetryAt(nextRetryAt);
    }
  }

  async function executePass(kind: RunKind, gateway: GitHubGateway, myEpoch: number): Promise<void> {
    const isAborted = () => disposed || syncEpoch !== myEpoch;

    if (kind === "push") {
      const counts = await getOutboxCounts(opts.db);
      patchStatus((p) => ({ ...p, outgoing: counts }));
      if (counts.total === 0) return;
      const meta = await getAllSyncMeta(opts.db);
      let readyMeta: Record<string, string> | undefined = meta;
      if (!meta.repo_id || !meta.project_id) {
        patchStatus((p) => ({ ...p, connection: "online", phase: "pulling_meta" }));
        const boot = await syncMetadata(opts.db, gateway);
        if (boot.rateLimit) patchStatus((p) => ({ ...p, rateLimitRemaining: boot.rateLimit!.remaining }));
        readyMeta = undefined;
      }
      if (isAborted()) return;
      await runDrain(gateway, false, counts, readyMeta);
      return;
    }

    const forceFullCold = kind === "cold";
    const meta = await getAllSyncMeta(opts.db);
    const configChanged =
      !meta.owner || !isSameRemote({ owner: meta.owner, repo: meta.repo || "", projectNumber: Number(meta.project_number) || 0 }, gateway.config);

    const syncedMeta = !meta.repo_id || !meta.project_id || configChanged || forceFullCold || !meta.last_schema_sync_at;
    if (syncedMeta) {
      patchStatus((p) => ({ ...p, connection: "online", phase: "pulling_meta" }));
      const boot = await syncMetadata(opts.db, gateway);
      if (isAborted()) return;
      patchStatus((p) => ({
        ...p,
        rateLimitRemaining: boot.rateLimit?.remaining ?? p.rateLimitRemaining,
        incoming: { ...p.incoming, totalCount: boot.project?.totalItems ?? p.incoming.totalCount },
      }));
    }

    const latestMeta = syncedMeta ? await getAllSyncMeta(opts.db) : meta;
    const shouldCold = Boolean(forceFullCold || !latestMeta.last_items_sync_at || configChanged);

    patchStatus((p) => ({ ...p, connection: "online", phase: "pulling_items", incoming: { ...p.incoming, active: true, fetchedCount: 0 } }));
    const onProgress = (prog: { fetchedCount: number; totalCount: number; rateLimitRemaining: number | null }) =>
      patchStatus((p) => ({
        ...p,
        rateLimitRemaining: prog.rateLimitRemaining ?? p.rateLimitRemaining,
        incoming: { ...p.incoming, active: true, fetchedCount: prog.fetchedCount, totalCount: prog.totalCount },
      }));

    const pull = shouldCold
      ? await pullColdStreaming(opts.db, gateway, onProgress, isAborted)
      : await pullWarmDelta(opts.db, gateway, latestMeta.last_items_sync_at, onProgress, isAborted);

    if (isAborted()) return;

    patchStatus((p) => ({
      ...p,
      rateLimitRemaining: pull.rateLimitRemaining ?? p.rateLimitRemaining,
      incoming: {
        active: false,
        fetchedCount: pull.totalCount,
        totalCount: pull.totalCount,
        lastAdded: pull.added,
        lastUpdated: pull.updated,
        lastRemoved: pull.removed,
      },
    }));

    if (pull.added || pull.updated || pull.removed || pull.conflicts) {
      const parts = [
        pull.added && `+${pull.added}`,
        pull.updated && `~${pull.updated}`,
        pull.removed && `-${pull.removed}`,
        pull.conflicts && `${pull.conflicts} conflict`,
      ].filter(Boolean);
      recordEvent(pull.conflicts ? "conflict" : "pull", `Pulled ${parts.join(", ")}`);
    }

    await runDrain(gateway, true);
  }

  // Coalescing single-flight runner: overlapping requests queue one follow-up pass instead of being dropped
  function enqueueRun(kind: RunKind): Promise<void> {
    if (inFlightSync) {
      queuedRun = mergeRunKind(queuedRun, kind);
      return inFlightSync;
    }
    const gateway = opts.getGateway();
    if (!gateway) return Promise.resolve();
    if (!isNavOnline()) {
      patchStatus((p) => ({ ...p, connection: "offline", phase: "paused_offline" }));
      return Promise.resolve();
    }

    const myEpoch = syncEpoch;
    if (kind !== "push") patchStatus((p) => ({ ...p, connection: "online", phase: "pulling_meta" }));
    inFlightSync = (async () => {
      let nextKind: RunKind | null = kind;
      try {
        while (nextKind && !disposed && syncEpoch === myEpoch) {
          const currentGateway = opts.getGateway();
          if (!currentGateway || !isNavOnline()) break;
          await executePass(nextKind, currentGateway, myEpoch);
          nextKind = queuedRun;
          queuedRun = null;
        }
      } catch (err) {
        queuedRun = null;
        handleTopLevelError(err);
      } finally {
        inFlightSync = null;
        if (syncEpoch !== myEpoch || !opts.getGateway() || !isNavOnline()) {
          patchStatus((p) =>
            p.phase === "pulling_meta" || p.phase === "pulling_items" || p.phase === "pushing"
              ? { ...p, phase: isNavOnline() ? "idle" : "paused_offline", incoming: { ...p.incoming, active: false } }
              : p,
          );
        }
      }
    })();
    return inFlightSync;
  }

  const syncNow = (syncOpts?: { forceFullCold?: boolean }) => enqueueRun(syncOpts?.forceFullCold ? "cold" : "sync");

  function ensureCommentsFresh(itemLocalId: string, fetchOpts?: { force?: boolean }): Promise<PullCommentsResult | null> {
    if (disposed || !itemLocalId) return Promise.resolve(null);
    const gateway = opts.getGateway();
    if (!gateway || !isNavOnline()) return Promise.resolve(null);
    if (status$.value.autoSyncPaused && !fetchOpts?.force) return Promise.resolve(null);
    if (commentFetch?.localId === itemLocalId && !fetchOpts?.force) return commentFetch.promise;

    commentFetch?.ac.abort();
    const ac = new AbortController();
    const myEpoch = syncEpoch;

    const promise = pullIssueComments(opts.db, gateway, itemLocalId, { force: fetchOpts?.force, signal: ac.signal })
      .then((res) => {
        if (!disposed && syncEpoch === myEpoch && res.rateLimitRemaining != null) {
          patchStatus((p) => ({ ...p, rateLimitRemaining: res.rateLimitRemaining }));
        }
        return res;
      })
      .catch((err) => {
        if ((err as { name?: string })?.name === "AbortError" || disposed || syncEpoch !== myEpoch) return null;
        const apiErr = err instanceof GitHubApiError ? err : null;
        if (apiErr?.status === 0 || err instanceof TypeError) {
          patchStatus((p) => ({ ...p, connection: "offline", phase: "paused_offline" }));
          return null;
        }
        recordEvent("error", `Comments: ${err instanceof Error ? err.message : String(err)}`);
        return null;
      })
      .finally(() => {
        if (commentFetch?.ac === ac) commentFetch = null;
      });

    commentFetch = { localId: itemLocalId, ac, promise };
    return promise;
  }

  return {
    status$: status$.asObservable(),
    getStatus: () => status$.value,

    async start(): Promise<void> {
      const canSync = isNavOnline() && Boolean(opts.getGateway());
      if (canSync && !inFlightSync) patchStatus((p) => ({ ...p, connection: "online", phase: "pulling_meta" }));
      try {
        const [meta, outgoing] = await Promise.all([getAllSyncMeta(opts.db), getOutboxCounts(opts.db)]);
        if (disposed) return;
        const paused = meta.auto_sync_paused === "1";
        const willSync = !paused && isNavOnline() && Boolean(opts.getGateway());
        patchStatus((p) => ({
          ...p,
          connection: isNavOnline() ? "online" : "offline",
          phase: inFlightSync ? p.phase : willSync ? "pulling_meta" : isNavOnline() ? "idle" : "paused_offline",
          outgoing,
          autoSyncPaused: paused,
          lastSyncedAt: meta.last_items_sync_at || null,
          incoming: { ...p.incoming, totalCount: Number(meta.remote_total_count || 0) },
        }));
        if (willSync) await syncNow();
      } catch (err) {
        if (canSync && !disposed) handleTopLevelError(err);
        throw err;
      }
    },

    syncNow,
    ensureCommentsFresh,

    schedulePush(): void {
      if (disposed || status$.value.autoSyncPaused) return;
      if (!isNavOnline()) {
        patchStatus((p) => ({ ...p, connection: "offline", phase: "paused_offline" }));
        return;
      }
      if (pushTimer) clearTimeout(pushTimer);
      pushTimer = setTimeout(() => {
        pushTimer = null;
        void enqueueRun("push");
      }, writeDebounceMs);
    },

    async handleReconnect(): Promise<void> {
      if (!isNavOnline()) return;
      patchStatus((p) => ({ ...p, connection: "online", phase: p.phase === "paused_offline" ? "idle" : p.phase }));
      if (!status$.value.autoSyncPaused) await syncNow();
    },

    handleOffline(): void {
      clearTimers();
      patchStatus((p) => ({ ...p, connection: "offline", phase: "paused_offline" }));
    },

    async handleVisibilityVisible(): Promise<void> {
      if (!isNavOnline() || status$.value.autoSyncPaused || !opts.getGateway()) return;
      const last = status$.value.lastSyncedAt;
      if (!last || Date.now() - Date.parse(last) > visibilityStaleMs) await syncNow();
    },

    async setAutoSyncPaused(paused: boolean): Promise<void> {
      await setSyncMeta(opts.db, { auto_sync_paused: paused ? "1" : "0" });
      patchStatus((p) => ({ ...p, autoSyncPaused: paused }));
      if (paused) clearTimers();
      else if (isNavOnline()) await syncNow();
    },

    async waitForIdle(): Promise<void> {
      syncEpoch += 1;
      queuedRun = null;
      clearTimers();
      commentFetch?.ac.abort();
      if (commentFetch) await commentFetch.promise.catch(() => undefined);
      if (inFlightSync) await inFlightSync;
    },

    dispose(): void {
      disposed = true;
      queuedRun = null;
      clearTimers();
      commentFetch?.ac.abort();
      countsSub.unsubscribe();
      status$.complete();
    },
  };
}
