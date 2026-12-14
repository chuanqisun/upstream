import { BehaviorSubject, combineLatest, distinctUntilChanged, filter, map, Observable, Subject } from "rxjs";
import { installSfxDelegation, isSfxEnabled, playSfx, setSfxEnabled } from "../audio/sfx";
import {
  extractSnapshot,
  fieldKey,
  type ItemDraft,
  type KnowledgeItem,
  type KnowledgeItemSummary,
  type LabelRecord,
  type ProjectFieldRecord,
  type ProjectViewRecord,
  type SyncStatus,
} from "../domain/item";
import {
  createDraftFromContext,
  findPrimarySelectField,
  getViewVisibleFields,
  matchesViewFilter,
  nextSortState,
  sortItems,
  type SortDir,
  type SortKey,
  type SortState,
} from "../domain/view-filter";
import { derive, slice } from "../ui-kit";
import { loadColorMode, saveColorMode, type ColorMode } from "./config";
import type { WorkspaceStore } from "./workspace-store";

const INITIAL_LIMIT = 60;
const PAGE_INCREMENT = 60;
const FOCUSABLE_SEL = 'button:not(:disabled),a[href],input:not(:disabled),select:not(:disabled),textarea:not(:disabled),[tabindex]:not([tabindex="-1"])';

function isFocusInDetail(): boolean {
  return typeof document !== "undefined" && Boolean(document.activeElement?.closest("#detail-pane"));
}

function focusFirstInDetail(): void {
  if (typeof document === "undefined") return;
  const tryFocus = () => {
    const pane = document.getElementById("detail-pane");
    const target = pane && [...pane.querySelectorAll<HTMLElement>(FOCUSABLE_SEL)].find((el) => el.getClientRects().length > 0);
    if (target) target.focus();
    return Boolean(target);
  };
  queueMicrotask(() => {
    if (!tryFocus() && typeof requestAnimationFrame !== "undefined") requestAnimationFrame(tryFocus);
  });
}

function focusTableBody(): void {
  if (typeof document === "undefined") return;
  document.querySelector<HTMLElement>("#master-pane tbody")?.focus({ preventScroll: true });
}

export type DialogName = "settings" | "preview" | null;
export type SyncPulseKind = "synced" | "error" | null;

export interface DetailFormSession {
  mode: "create" | "edit";
  editingLocalId: string | null;
  draft: ItemDraft;
}

export type DetailPaneState =
  | { mode: "closed"; userClosed: boolean }
  | { mode: "read"; localId: string }
  | { mode: "create"; draft: ItemDraft }
  | { mode: "edit"; localId: string; draft: ItemDraft };

export type UiStore = ReturnType<typeof createUiStore>;

export function createUiStore(workspace: WorkspaceStore) {
  const initialMode = loadColorMode();
  if (typeof document !== "undefined") document.documentElement.dataset.colorMode = initialMode;

  const colorMode$ = new BehaviorSubject<ColorMode>(initialMode);
  const sfxEnabled$ = new BehaviorSubject<boolean>(isSfxEnabled());
  const syncPulse$ = new BehaviorSubject<SyncPulseKind>(null);
  const activeViewId$ = new BehaviorSubject<string>("ALL");
  const primaryFilterValues$ = new BehaviorSubject<ReadonlySet<string>>(new Set());
  const sort$ = new BehaviorSubject<SortState | null>(null);
  const rowLimit$ = new BehaviorSubject<number>(INITIAL_LIMIT);
  const detailPane$ = new BehaviorSubject<DetailPaneState>({ mode: "closed", userClosed: false });
  const activeDialog$ = new BehaviorSubject<DialogName>(null);
  const focusOmnibox$ = new Subject<void>();

  let latestVisible: KnowledgeItemSummary[] = [];
  let latestActiveView: ProjectViewRecord | null = null;
  let latestFields: ProjectFieldRecord[] = [];
  let latestLabels: LabelRecord[] = [];
  let manualSyncRequested = false;
  let pulseTimer: ReturnType<typeof setTimeout> | null = null;

  function triggerSyncPulse(kind: Exclude<SyncPulseKind, null>): void {
    if (pulseTimer) clearTimeout(pulseTimer);
    syncPulse$.next(null);
    syncPulse$.next(kind);
    pulseTimer = setTimeout(
      () => {
        pulseTimer = null;
        syncPulse$.next(null);
      },
      kind === "synced" ? 720 : 500,
    );
  }

  const activeView$ = derive([workspace.views$, activeViewId$], (views, id) => (id === "ALL" ? null : (views.find((v) => v.id === id) ?? null)));
  const primaryField$ = slice(workspace.fields$, findPrimarySelectField);

  const viewCounts$ = derive([workspace.allItems$, workspace.views$, workspace.fields$], (items, views, fields) => {
    const counts: Record<string, number> = { ALL: items.length };
    for (const v of views) counts[v.id] = items.reduce((acc, it) => (matchesViewFilter(it, v.filter, fields) ? acc + 1 : acc), 0);
    return counts;
  });

  const tableColumns$ = derive([activeView$, workspace.fields$], (view, fields) => getViewVisibleFields(view, fields).slice(0, 3));

  const activeSort$ = derive([sort$, tableColumns$], (sort, cols) =>
    sort && (!sort.key.startsWith("field:") || cols.some((c) => fieldKey(c.id) === sort.key)) ? sort : null,
  );

  const sortedItems$ = derive(
    [workspace.allItems$, activeView$, workspace.fields$, primaryField$, primaryFilterValues$, activeSort$],
    (allItems, view, fields, primaryField, primaryVals, sort) => {
      const filtered = allItems.filter((it) => {
        if (view && !matchesViewFilter(it, view.filter, fields)) return false;
        if (primaryField && primaryVals.size > 0) {
          const val = it.fields[primaryField.id];
          if (typeof val !== "string" || !primaryVals.has(val.toLowerCase())) return false;
        }
        return true;
      });
      return sortItems(filtered, sort, fields);
    },
  );

  const list$ = derive([sortedItems$, rowLimit$], (items, limit) => ({ items: items.slice(0, limit), totalCount: items.length }));
  const isDetailOpen$ = slice(detailPane$, (p) => p.mode !== "closed");
  const isDetailReadMode$ = slice(detailPane$, (p) => p.mode === "read" || p.mode === "closed");
  const selectedLocalId$ = slice(detailPane$, (p) => (p.mode === "read" || p.mode === "edit" ? p.localId : null));
  const formSession$ = slice(detailPane$, (p): DetailFormSession | null =>
    p.mode === "create"
      ? { mode: "create", editingLocalId: null, draft: p.draft }
      : p.mode === "edit"
        ? { mode: "edit", editingLocalId: p.localId, draft: p.draft }
        : null,
  );
  const activeFormSession$ = formSession$.pipe(filter((s): s is DetailFormSession => s !== null));
  const selectedItem$ = workspace.watchItem$(selectedLocalId$);
  const backlinks$ = workspace.watchBacklinks$(selectedItem$);

  function clearPrimaryFilter(resetPage = false): void {
    if (primaryFilterValues$.value.size === 0) return;
    if (resetPage) playSfx("toggle_off");
    primaryFilterValues$.next(new Set());
    if (resetPage) rowLimit$.next(INITIAL_LIMIT);
  }

  function selectItem(localId: string, resetFilters = false): void {
    if (resetFilters) {
      activeViewId$.next("ALL");
      clearPrimaryFilter();
    }
    detailPane$.next({ mode: "read", localId });
  }

  function closeDetail(restoreTableFocus = false): void {
    if (detailPane$.value.mode !== "closed") playSfx("close");
    detailPane$.next({ mode: "closed", userClosed: true });
    if (restoreTableFocus) queueMicrotask(focusTableBody);
  }

  function cancelForm(forceRestoreFocus = false): void {
    const cur = detailPane$.value;
    const restore = forceRestoreFocus || isFocusInDetail();
    if (cur.mode === "edit") {
      playSfx("close");
      detailPane$.next({ mode: "read", localId: cur.localId });
      if (restore) focusFirstInDetail();
    } else if (cur.mode === "create") {
      playSfx("close");
      const firstId = latestVisible[0]?.localId;
      detailPane$.next(firstId ? { mode: "read", localId: firstId } : { mode: "closed", userClosed: false });
      if (restore) {
        if (firstId) focusFirstInDetail();
        else queueMicrotask(focusTableBody);
      }
    }
  }

  async function commitForm(): Promise<void> {
    const cur = detailPane$.value;
    if (cur.mode !== "create" && cur.mode !== "edit") return;
    const restore = isFocusInDetail();
    try {
      if (cur.mode === "create") selectItem((await workspace.createItem(cur.draft)).localId);
      else {
        await workspace.updateItem(cur.localId, cur.draft);
        selectItem(cur.localId);
      }
      if (restore) focusFirstInDetail();
      playSfx("save");
    } catch (err) {
      playSfx("error");
      throw err;
    }
  }

  function selectVisibleIndex(resolveIdx: (curIdx: number, len: number) => number): void {
    const len = latestVisible.length;
    if (!len) return;
    const cur = detailPane$.value;
    const curId = cur.mode === "read" || cur.mode === "edit" ? cur.localId : null;
    const curIdx = curId ? latestVisible.findIndex((r) => r.localId === curId) : -1;
    const nextId = latestVisible[resolveIdx(curIdx, len)].localId;
    if (nextId !== curId) playSfx("nav");
    selectItem(nextId);
  }

  const stepSelection = (delta: 1 | -1) => selectVisibleIndex((idx, len) => (idx < 0 ? (delta > 0 ? 0 : len - 1) : (idx + delta + len) % len));

  const selectEdge = (edge: "first" | "last") => selectVisibleIndex((_idx, len) => (edge === "first" ? 0 : len - 1));

  function enterDetail(): void {
    if (!latestVisible.length) return;
    const cur = detailPane$.value;
    if (cur.mode === "closed") {
      playSfx("open");
      selectItem(latestVisible[0].localId);
    }
    focusFirstInDetail();
  }

  const lifecycleEffect$ = new Observable<void>(() => {
    const listSub = list$.subscribe(({ items }) => {
      latestVisible = items;
      const cur = detailPane$.value;
      if (cur.mode === "closed" && !cur.userClosed && items.length > 0) detailPane$.next({ mode: "read", localId: items[0].localId });
    });

    const ctxSub = combineLatest([activeView$, workspace.fields$, workspace.labels$]).subscribe(([v, f, l]) => {
      latestActiveView = v;
      latestFields = f;
      latestLabels = l;
    });

    const fieldResetSub = primaryField$
      .pipe(
        map((f) => f?.id ?? ""),
        distinctUntilChanged(),
      )
      .subscribe(() => clearPrimaryFilter());

    let prevStatus: SyncStatus | null = null;
    let activeRunHadWork = false;
    const syncAudioSub = workspace.syncStatus$.subscribe((status) => {
      if (prevStatus) {
        if (status.phase === "pushing") activeRunHadWork = true;
        const latestEvent = status.recentEvents[0];
        if (latestEvent && latestEvent.at !== prevStatus.recentEvents[0]?.at && (latestEvent.kind === "pull" || latestEvent.kind === "push")) {
          activeRunHadWork = true;
        }
        const hadError = status.phase === "error" && prevStatus.phase !== "error";
        const moreProblems = status.outgoing.conflicts > prevStatus.outgoing.conflicts || status.outgoing.failed > prevStatus.outgoing.failed;
        const wasBusy = prevStatus.phase === "pulling_meta" || prevStatus.phase === "pulling_items" || prevStatus.phase === "pushing";

        if (hadError || moreProblems) {
          activeRunHadWork = false;
          manualSyncRequested = false;
          triggerSyncPulse("error");
          playSfx("error");
        } else if (wasBusy && status.phase === "idle") {
          const shouldChime =
            (activeRunHadWork || manualSyncRequested) && status.outgoing.conflicts === 0 && status.outgoing.failed === 0 && status.lastSyncedAt !== null;
          activeRunHadWork = false;
          manualSyncRequested = false;
          if (shouldChime) {
            triggerSyncPulse("synced");
            playSfx("sync");
          }
        }
      }
      prevStatus = status;
    });

    const detachSfx = typeof document !== "undefined" ? installSfxDelegation(document) : null;

    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "p") {
        e.preventDefault();
        focusOmnibox$.next();
        return;
      }
      const pane = detailPane$.value;
      if (!e.defaultPrevented && (e.metaKey || e.ctrlKey) && e.key === "Enter" && (pane.mode === "create" || pane.mode === "edit")) {
        e.preventDefault();
        void commitForm();
        return;
      }

      if (e.key === "Escape") {
        let hasOpenPopover = false;
        try {
          hasOpenPopover = Boolean(document.querySelector(":popover-open"));
        } catch {
          // Ignore environments without :popover-open selector support
        }
        if (e.defaultPrevented || activeDialog$.value !== null || hasOpenPopover) return;
        const active = document.activeElement as HTMLElement | null;
        const inDetail = Boolean(active?.closest("#detail-pane"));
        const inUnrelatedField =
          !inDetail &&
          Boolean(active && (["INPUT", "TEXTAREA", "SELECT"].includes(active.tagName) || active.isContentEditable || active.closest(".cm-editor")));
        if (inUnrelatedField) return;
        if (pane.mode === "create" || pane.mode === "edit") {
          e.preventDefault();
          cancelForm(true);
        } else if (pane.mode === "read") {
          e.preventDefault();
          closeDetail(true);
        }
      }
    };

    if (typeof document !== "undefined") document.addEventListener("keydown", onKeyDown);
    return () => {
      listSub.unsubscribe();
      ctxSub.unsubscribe();
      fieldResetSub.unsubscribe();
      syncAudioSub.unsubscribe();
      detachSfx?.();
      if (pulseTimer) {
        clearTimeout(pulseTimer);
        pulseTimer = null;
      }
      if (typeof document !== "undefined") document.removeEventListener("keydown", onKeyDown);
    };
  });

  return {
    colorMode$: colorMode$.asObservable(),
    sfxEnabled$: sfxEnabled$.asObservable(),
    syncPulse$: syncPulse$.asObservable(),
    activeViewId$: activeViewId$.asObservable(),
    primaryFilterValues$: primaryFilterValues$.asObservable(),
    activeView$,
    primaryField$,
    viewCounts$,
    tableColumns$,
    activeSort$,
    list$,
    detailPane$: detailPane$.asObservable(),
    isDetailOpen$,
    isDetailReadMode$,
    selectedLocalId$,
    selectedItem$,
    backlinks$,
    formSession$,
    activeFormSession$,
    activeDialog$: activeDialog$.asObservable(),
    focusOmnibox$: focusOmnibox$.asObservable(),
    lifecycleEffect$,

    toggleColorMode() {
      const next: ColorMode = colorMode$.value === "dark" ? "light" : "dark";
      saveColorMode(next);
      colorMode$.next(next);
      playSfx(next === "light" ? "toggle_on" : "toggle_off");
    },

    toggleSfx() {
      const next = !sfxEnabled$.value;
      if (!next) playSfx("toggle_off");
      setSfxEnabled(next);
      sfxEnabled$.next(next);
      if (next) playSfx("toggle_on");
    },

    syncNow() {
      manualSyncRequested = true;
      return workspace.syncNow();
    },

    selectView(viewId: string) {
      activeViewId$.next(viewId);
      rowLimit$.next(INITIAL_LIMIT);
      if (typeof window !== "undefined" && window.matchMedia("(max-width: 768px)").matches) closeDetail();
    },

    togglePrimaryFilter(val: string) {
      const key = val.toLowerCase();
      const next = new Set(primaryFilterValues$.value);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      primaryFilterValues$.next(next);
      rowLimit$.next(INITIAL_LIMIT);
    },

    clearPrimaryFilter() {
      clearPrimaryFilter(true);
    },

    toggleSort(key: SortKey, defaultDir: SortDir) {
      sort$.next(nextSortState(sort$.value, key, defaultDir));
      rowLimit$.next(INITIAL_LIMIT);
    },

    loadMore() {
      rowLimit$.next(rowLimit$.value + PAGE_INCREMENT);
    },

    selectItem,
    closeDetail: () => closeDetail(false),
    stepSelection,
    selectEdge,
    enterDetail,

    startCreate(rawQuery: string) {
      playSfx("open");
      detailPane$.next({ mode: "create", draft: createDraftFromContext(rawQuery, latestActiveView, latestFields, latestLabels) });
    },

    startEdit(item: KnowledgeItem) {
      playSfx("open");
      detailPane$.next({ mode: "edit", localId: item.localId, draft: extractSnapshot(item) });
    },

    updateDraft(updater: (prev: ItemDraft) => ItemDraft) {
      const cur = detailPane$.value;
      if (cur.mode === "create" || cur.mode === "edit") detailPane$.next({ ...cur, draft: updater(cur.draft) });
    },

    cancelForm: () => cancelForm(false),
    commitForm,

    async jumpIssueNumber(num: number) {
      const found = await workspace.getItemByNumber(num);
      if (found) selectItem(found.localId, true);
    },

    async revertItem(localId: string) {
      const res = await workspace.revertItem(localId);
      const cur = detailPane$.value;
      if (!res && cur.mode === "read" && cur.localId === localId) {
        const next = latestVisible.find((r) => r.localId !== localId);
        detailPane$.next(next ? { mode: "read", localId: next.localId } : { mode: "closed", userClosed: false });
      }
    },

    openDialog(dialog: Exclude<DialogName, null>) {
      if (activeDialog$.value !== dialog) playSfx("open");
      activeDialog$.next(dialog);
    },

    closeDialog(silent = false) {
      if (!silent && activeDialog$.value !== null) playSfx("close");
      activeDialog$.next(null);
    },

    requestFocusOmnibox() {
      focusOmnibox$.next();
    },
  };
}
