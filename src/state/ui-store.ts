import { BehaviorSubject, combineLatest, distinctUntilChanged, filter, ignoreElements, map, merge, Observable, Subject, tap } from "rxjs";
import { installSfxDelegation, isSfxEnabled, playSfx, setSfxEnabled } from "../audio/sfx";
import {
  extractSnapshot,
  itemRefFromItem,
  type ItemDraft,
  type ItemRef,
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
  formatSortParam,
  getViewVisibleFields,
  matchesViewFilter,
  nextSortState,
  parseSortParam,
  sortItems,
  type SortDir,
  type SortKey,
  type SortState,
} from "../domain/view-filter";
import { createUrlParam, derive, slice, type UrlCodec, type UrlWriteMode } from "../ui-kit";
import { loadColorMode, saveColorMode, type ColorMode } from "./config";
import type { WorkspaceStore } from "./workspace-store";

const INITIAL_LIMIT = 60;
const PAGE_INCREMENT = 60;
const POS_INT_RE = /^[1-9]\d{0,9}$/;
const ITEM_REF_RE = /^(?:[1-9]\d{0,9}|local:[A-Za-z0-9_-]{1,64})$/;
const FOCUSABLE_SEL = ':is(a[href],[tabindex],:is(button,input,select,textarea):not(:disabled)):not([tabindex="-1"])';

const viewCodec: UrlCodec<number | null> = {
  decode(raw) {
    if (!raw || !POS_INT_RE.test(raw)) return null;
    const n = Number(raw);
    return Number.isSafeInteger(n) ? n : null;
  },
  encode: (v) => (v != null && Number.isSafeInteger(v) && v > 0 ? String(v) : null),
};

const itemRefCodec: UrlCodec<ItemRef | null> = {
  decode: (raw) => (raw && ITEM_REF_RE.test(raw) ? (raw as ItemRef) : null),
  encode: (v) => (v && ITEM_REF_RE.test(v) ? v : null),
};

const sortCodec: UrlCodec<SortState | null> = {
  decode: parseSortParam,
  encode: formatSortParam,
  equals: (a, b) => a?.key === b?.key && a?.dir === b?.dir,
};

export type DialogName = "settings" | "preview" | null;
export type SyncPulseKind = "synced" | "error" | null;

export interface DetailFormSession {
  id: number;
  mode: "create" | "edit";
  editingLocalId: string | null;
  draft: ItemDraft;
}

export type UiStore = ReturnType<typeof createUiStore>;

export function createUiStore(workspace: WorkspaceStore) {
  const initialMode = loadColorMode();
  if (typeof document !== "undefined") document.documentElement.dataset.colorMode = initialMode;

  const colorMode$ = new BehaviorSubject<ColorMode>(initialMode);
  const sfxEnabled$ = new BehaviorSubject<boolean>(isSfxEnabled());
  const syncPulse$ = new BehaviorSubject<SyncPulseKind>(null);
  const activeViewNumber$ = createUrlParam("view", viewCodec);
  const selectedItemRef$ = createUrlParam("item", itemRefCodec);
  const primaryFilterValues$ = new BehaviorSubject<ReadonlySet<string>>(new Set());
  const sort$ = createUrlParam("sort", sortCodec);
  const rowLimit$ = new BehaviorSubject<number>(INITIAL_LIMIT);
  const formSession$ = new BehaviorSubject<DetailFormSession | null>(null);
  const activeDialog$ = new BehaviorSubject<DialogName>(null);
  const focusOmnibox$ = new Subject<void>();

  let latestVisible: KnowledgeItemSummary[] = [];
  let latestItemsByRef: ReadonlyMap<ItemRef, KnowledgeItemSummary> = new Map();
  let latestActiveView: ProjectViewRecord | null = null;
  let latestFields: ProjectFieldRecord[] = [];
  let latestLabels: LabelRecord[] = [];
  let formSessionSeq = 0;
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

  const activeView$ = derive([workspace.views$, activeViewNumber$], (views, num) => (num == null ? null : (views.find((v) => v.number === num) ?? null)));
  const primaryField$ = slice(workspace.fields$, findPrimarySelectField);

  const viewCounts$ = derive([workspace.allItems$, workspace.views$, workspace.fields$], (items, views, fields) => {
    const counts = new Map<number | null, number>([[null, items.length]]);
    for (const v of views)
      counts.set(
        v.number,
        items.reduce((acc, it) => (matchesViewFilter(it, v.filter, fields) ? acc + 1 : acc), 0),
      );
    return counts as ReadonlyMap<number | null, number>;
  });

  const tableColumns$ = derive([activeView$, workspace.fields$], (view, fields) => getViewVisibleFields(view, fields).slice(0, 3));

  const sortedItems$ = derive(
    [workspace.allItems$, activeView$, workspace.fields$, primaryField$, primaryFilterValues$, sort$],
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
  const isDetailOpen$ = derive([selectedItemRef$, formSession$], (ref, form) => ref !== null || form !== null);
  const isDetailReadMode$ = slice(formSession$, (f) => f === null);
  const activeFormSession$ = formSession$.pipe(filter((s): s is DetailFormSession => s !== null));
  const selectedItem$ = workspace.watchItem$(selectedItemRef$);
  const selectedLocalId$ = slice(selectedItem$, (it) => it?.localId ?? null);
  const backlinks$ = workspace.watchBacklinks$(selectedItem$);

  function clearPrimaryFilter(resetPage = false): void {
    if (primaryFilterValues$.value.size === 0) return;
    if (resetPage) playSfx("toggle_off");
    primaryFilterValues$.next(new Set());
    if (resetPage) rowLimit$.next(INITIAL_LIMIT);
  }

  function selectItem(ref: ItemRef, opts?: { resetFilters?: boolean; mode?: UrlWriteMode; focusDetail?: boolean }): void {
    const mode = opts?.mode ?? "push";
    formSession$.next(null);
    if (opts?.resetFilters) {
      clearPrimaryFilter();
      activeViewNumber$.next(null, mode);
    }
    selectedItemRef$.next(ref, mode);
    if (opts?.focusDetail) focusFirstInDetail();
  }

  function closeDetail(restoreTableFocus = false): void {
    if (selectedItemRef$.value !== null || formSession$.value !== null) playSfx("close");
    formSession$.next(null);
    selectedItemRef$.next(null);
    if (restoreTableFocus) queueMicrotask(focusTableBody);
  }

  function cancelForm(forceRestoreFocus = false): void {
    if (!formSession$.value) return;
    const restore = forceRestoreFocus || isFocusInDetail();
    playSfx("close");
    formSession$.next(null);
    if (restore) {
      if (selectedItemRef$.value !== null) focusFirstInDetail();
      else queueMicrotask(focusTableBody);
    }
  }

  async function commitForm(): Promise<void> {
    const cur = formSession$.value;
    if (!cur) return;
    const restore = isFocusInDetail();
    try {
      if (cur.mode === "create") {
        const created = await workspace.createItem(cur.draft);
        formSession$.next(null);
        selectItem(itemRefFromItem(created));
      } else {
        await workspace.updateItem(cur.editingLocalId!, cur.draft);
        formSession$.next(null);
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
    const curRef = selectedItemRef$.value;
    const curId = curRef ? (latestItemsByRef.get(curRef)?.localId ?? null) : null;
    const curIdx = curId ? latestVisible.findIndex((r) => r.localId === curId) : -1;
    const next = latestVisible[resolveIdx(curIdx, len)];
    if (next.localId !== curId) playSfx("nav");
    selectItem(itemRefFromItem(next), { mode: "replace" });
  }

  const stepSelection = (delta: 1 | -1) => selectVisibleIndex((idx, len) => (idx < 0 ? (delta > 0 ? 0 : len - 1) : (idx + delta + len) % len));

  const selectEdge = (edge: "first" | "last") => selectVisibleIndex((_idx, len) => (edge === "first" ? 0 : len - 1));

  function enterDetail(): void {
    if (!latestVisible.length) return;
    if (selectedItemRef$.value === null && formSession$.value === null) {
      playSfx("open");
      selectItem(itemRefFromItem(latestVisible[0]));
    }
    focusFirstInDetail();
  }

  const promoteDraftRef$ = selectedItem$.pipe(
    filter((it): it is KnowledgeItemSummary => Boolean(it && it.issueNumber != null && selectedItemRef$.value === `local:${it.localId}`)),
    tap((it) => selectedItemRef$.replace(itemRefFromItem(it))),
  );

  const resetOnWorkspaceChange$ = workspace.workspaceChanged$.pipe(
    tap(() => {
      formSession$.next(null);
      clearPrimaryFilter();
      activeViewNumber$.replace(null);
      selectedItemRef$.replace(null);
      sort$.replace(null);
    }),
  );

  const fieldReset$ = primaryField$.pipe(
    map((f) => f?.id ?? ""),
    distinctUntilChanged(),
    tap(() => clearPrimaryFilter()),
  );

  const domAndSnapshotsEffect$ = new Observable<void>(() => {
    const listSub = list$.subscribe(({ items }) => {
      latestVisible = items;
    });

    const refMapSub = workspace.itemsByRef$.subscribe((m) => {
      latestItemsByRef = m;
    });

    const ctxSub = combineLatest([activeView$, workspace.fields$, workspace.labels$]).subscribe(([v, f, l]) => {
      latestActiveView = v;
      latestFields = f;
      latestLabels = l;
    });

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
      if (!e.defaultPrevented && (e.metaKey || e.ctrlKey) && e.key === "Enter" && formSession$.value !== null) {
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
        if (formSession$.value !== null) {
          e.preventDefault();
          cancelForm(true);
        } else if (selectedItemRef$.value !== null) {
          e.preventDefault();
          closeDetail(true);
        }
      }
    };

    const onPopState = () => formSession$.next(null);

    if (typeof document !== "undefined") document.addEventListener("keydown", onKeyDown);
    if (typeof window !== "undefined") window.addEventListener("popstate", onPopState);
    return () => {
      listSub.unsubscribe();
      refMapSub.unsubscribe();
      ctxSub.unsubscribe();
      syncAudioSub.unsubscribe();
      detachSfx?.();
      if (pulseTimer) {
        clearTimeout(pulseTimer);
        pulseTimer = null;
      }
      if (typeof document !== "undefined") document.removeEventListener("keydown", onKeyDown);
      if (typeof window !== "undefined") window.removeEventListener("popstate", onPopState);
    };
  });

  const lifecycleEffect$ = merge(promoteDraftRef$, resetOnWorkspaceChange$, fieldReset$, domAndSnapshotsEffect$).pipe(ignoreElements());

  return {
    colorMode$: colorMode$.asObservable(),
    sfxEnabled$: sfxEnabled$.asObservable(),
    syncPulse$: syncPulse$.asObservable(),
    selectedItemRef$: selectedItemRef$ as Observable<ItemRef | null>,
    primaryFilterValues$: primaryFilterValues$.asObservable(),
    activeView$,
    primaryField$,
    viewCounts$,
    tableColumns$,
    sort$: sort$ as Observable<SortState | null>,
    list$,
    isDetailOpen$,
    isDetailReadMode$,
    selectedLocalId$,
    selectedItem$,
    backlinks$,
    formSession$: formSession$.asObservable(),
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

    selectView(viewNumber: number | null, mode: UrlWriteMode = "push") {
      rowLimit$.next(INITIAL_LIMIT);
      activeViewNumber$.next(viewNumber, mode);
      if (typeof window !== "undefined" && window.matchMedia("(max-width: 768px)").matches) {
        if (selectedItemRef$.value !== null || formSession$.value !== null) playSfx("close");
        formSession$.next(null);
        selectedItemRef$.next(null, mode);
      }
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
      sort$.replace(nextSortState(sort$.value, key, defaultDir));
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
      formSession$.next({
        id: ++formSessionSeq,
        mode: "create",
        editingLocalId: null,
        draft: createDraftFromContext(rawQuery, latestActiveView, latestFields, latestLabels),
      });
    },

    startEdit(item: KnowledgeItem) {
      playSfx("open");
      formSession$.next({ id: ++formSessionSeq, mode: "edit", editingLocalId: item.localId, draft: extractSnapshot(item) });
    },

    updateDraft(updater: (prev: ItemDraft) => ItemDraft) {
      const cur = formSession$.value;
      if (cur) formSession$.next({ ...cur, draft: updater(cur.draft) });
    },

    cancelForm: () => cancelForm(false),
    commitForm,

    async jumpToItem(ref: ItemRef) {
      const cached = latestItemsByRef.get(ref);
      if (cached) {
        selectItem(itemRefFromItem(cached), { resetFilters: true });
        return;
      }
      const found = await workspace.resolveItemRef(ref);
      if (found) selectItem(itemRefFromItem(found), { resetFilters: true });
    },

    async revertItem(localId: string) {
      const res = await workspace.revertItem(localId);
      const curRef = selectedItemRef$.value;
      const curLocalId = curRef ? (latestItemsByRef.get(curRef)?.localId ?? (curRef.startsWith("local:") ? curRef.slice(6) : null)) : null;
      if (!res && formSession$.value === null && curLocalId === localId) {
        const next = latestVisible.find((r) => r.localId !== localId);
        selectedItemRef$.replace(next ? itemRefFromItem(next) : null);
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
