# Implementation Plan: URL State Management (`Upstream`)

Shift view and item selection into URL query parameters (`?view=<number>&item=<number|local:uuid>`) using a decentralized, RxJS-native `UrlParamSubject<T>` abstraction backed by a single reactive `URLSearchParams` stream. Edit/create sessions remain ephemeral in memory.

---

## 1. Design Contract & Invariants

- **Immediate interactivity:**
  - `url.param(...)` hydrates synchronously at `t = 0 ms` before SQLite boots; shell controls (Omnibox, Settings, Theme, SFX, New Item, Close Detail) work immediately.
  - Warm OPFS hits (`~60 ms`) render the table and selected item immediately with zero wait for GitHub sync.
  - During cold pull or stale-cache warm sync, streamed items are immediately clickable/editable; selecting any loaded item immediately overrides a pending `"Loading #<ref>…"` state.
  - `#N` Markdown jumps check the synchronous in-memory `itemsByRef$` map first (0 ms) and only fall back to async SQLite lookup on miss (archived items).
- **Decentralized ownership, single source of truth:**
  - `src/ui-kit/url-param.ts` owns all `location`/`history`/`URLSearchParams` mechanics behind one reactive `params$: BehaviorSubject<URLSearchParams>`.
  - Each module declares only the URL params it owns — no centralized route schema file and no `route` prop-drilling:
    - `src/app.component.ts` owns `demo`.
    - `src/state/ui-store.ts` owns `view` and `item` (replacing its existing `BehaviorSubject`s in place).
    - Future persisted params (e.g., filters, sort) are added in 1 line inside whichever store owns them.
  - `UrlParamSubject<T>` is a real RxJS `Observable<T>` (`.pipe(...)`, `combineLatest`, `observe`, `.value`, `.next(v)`, `.replace(v)`) projecting declaratively from `params$` with zero duplicate state.
  - `DetailPaneState`, `userClosed`, and boot auto-select are **deleted**. Bare `/upstream/` means `All` view with detail closed on both desktop and mobile; Demo links target `?demo=true&item=66`.
- **Unified domain addressing:**
  - Views are keyed across the UI by `ProjectViewRecord.number` (`number | null`, where `null` is `All`), deleting opaque `view.id` (`PVTV_...`) and `"ALL"` string plumbing.
  - ``ItemRef = `${number}` | `local:${string}` `` lives in `src/domain/item.ts`, unifying URLs, Markdown `#N`/`#local:` chips, Backlinks, Comments, and `WorkspaceStore.watchItem$`.
- **Loop & garbage prevention by construction:**
  - `history.pushState`/`replaceState` never fires `popstate`; writes short-circuit on decoded equality and URL string equality, wrapped in `try/catch`.
  - Canonical serialization emits only registered param keys (in registration order: `demo` → `view` → `item`), omitting defaults and invalid values (`canon(canon(u)) === canon(u)`).
  - Multi-param updates use `url.batch(...)` to emit `params$` once and write `history` once (zero split history entries, zero RxJS `combineLatest` glitches).
  - Declarative repair streams only ever call `.replace(...)` and descend an acyclic order:
    1. Dirty URL → canonical URL (once on mount / `popstate`)
    2. `local:<uuid>` → `<issueNumber>` (once when outbox assigns `issueNumber`)
    3. Dead `view` → `null` (only after `ws.isSettled$ === true`, preserving `item`)
    4. Destructive workspace change → batch-replace `view` and `item` to `null`
  - Missing `item` never auto-redirects; `view` and `item` never automatically rewrite each other.

---

## 2. Step-by-Step Implementation

### Step 1 — Domain Primitive (`src/domain/item.ts`)

Add `ItemRef` and `itemRefFromItem` alongside `fieldKey` / `formatItemNum`:

```ts
export type ItemRef = `${number}` | `local:${string}`;

export function itemRefFromItem(item: Pick<KnowledgeItem, "localId" | "issueNumber">): ItemRef {
  return item.issueNumber != null ? `${item.issueNumber}` : `local:${item.localId}`;
}
```

### Step 2 — RxJS URL Param Primitive (`src/ui-kit/url-param.ts`, export from `src/ui-kit/index.ts`)

Implement a domain-agnostic, synchronous RxJS primitive (~110 LOC):

- **Interfaces & built-in codecs:**
  - `UrlCodec<T>`: `{ readonly defaultValue: T; decode(raw: string | null): T; encode(value: T): string | null; equals?(a: T, b: T): boolean }`
  - `posIntCodec`: `UrlCodec<number | null>` (`/^[1-9]\d{0,9}$/`)
  - `literalCodec(token: string)`: `UrlCodec<boolean>`
  - `patternCodec<T extends string>(re: RegExp)`: `UrlCodec<T | null>`
- **Ports:**
  - `UrlPort`: `{ getPathname(): string; getSearch(): string; getHash(): string; write(url: string, mode: "push" | "replace"): void; onPopState(listener: () => void): () => void }`
  - `createBrowserUrlPort()`: reads `location`, writes `history.pushState`/`replaceState` guarded by `nextUrl !== currentUrl` inside `try/catch`, subscribes to `window` `popstate`.
  - `createMemoryUrlPort(initialSearch?, pathname?)`: synchronous in-memory history stack (`history`, `index`, `back()`, `forward()`) for Vitest.
- **`UrlParamSubject<T>` (subclass of RxJS `Observable<T>`):**
  - Projects `params$.pipe(map((p) => codec.decode(p.get(key))), distinctUntilChanged(eq), shareReplay({ bufferSize: 1, refCount: true }))`.
  - Exposes `readonly value: T` (reads live from `draftParams ?? params$.value`), `next(value: T)` (`"push"`), and `replace(value: T)` (`"replace"`).
- **`createUrlContext(port?: UrlPort)` + default `browserUrl` singleton:**
  - Holds `codecs = new Map<string, UrlCodec<unknown>>()`, `params$ = new BehaviorSubject(new URLSearchParams(port.getSearch()))`, and `popstate$ = new Subject<void>()`.
  - `param<T>(key, codec)`: registers `key → codec` (idempotent if already registered) and returns `UrlParamSubject<T>`.
  - `batch(fn)`: increments `batchDepth`, accumulates writes into `draftParams` (with `"push"` dominating `"replace"` in the batch), and on outermost exit commits one canonical `port.write` + one `params$.next` synchronously (clearing `draftParams` on error). Single writes outside `batch` commit synchronously in one step.
  - `effect$: Observable<void>`: on subscribe, performs 1x mount canonicalization (`"replace"` if dirty) after boot-time params have registered, and attaches `popstate` (canonicalize if dirty → emit `popstate$` → emit `params$` if changed).
  - Note: register URL params only in always-mounted boot scopes (not inside lazy-loaded dialogs), so mount canonicalization sees the complete key set.

### Step 3 — Sync Settlement & Unified Item Lookup (`src/domain/item.ts`, `src/sync/engine.ts`, `src/state/workspace-store.ts`)

1. **`src/domain/item.ts` & `src/sync/engine.ts`:**
   - Add `initialSyncSettled: boolean` to `SyncStatus` (initial `false`).
   - In `syncEngine.start()`: after `getAllSyncMeta` / `getOutboxCounts`, if `!paused && isNavOnline() && opts.getGateway()`, wrap `await syncNow()` in `try { ... } finally { patchStatus((p) => ({ ...p, initialSyncSettled: true })); }`; otherwise set `initialSyncSettled: true` immediately.
   - Closes the ~15 ms startup window after `lockState$ === "ready"` where `allItems$` has emitted while `start()` is still awaiting `getAllSyncMeta()` and `phase` is `"idle"`.
2. **`src/state/workspace-store.ts`:**
   - Replace `itemsById$` with a single `itemsByRef$: Observable<ReadonlyMap<ItemRef, KnowledgeItemSummary>>` indexing both `local:${it.localId}` and `${it.issueNumber}` (when non-null).
   - Replace `watchItem$(localId$)` in place with `watchItem$(ref$: Observable<ItemRef | null>)`: O(1) lookup in `itemsByRef$`, falling back on miss to `getItemByLocalId` / `getItemByIssueNumber` (supports archived items).
   - Add `resolveItemRef(ref: ItemRef): Promise<KnowledgeItem | null>` (archived/cold fallback, replacing `getItemByNumber`).
   - Expose `isSettled$: Observable<boolean>` derived from `[db.lockState$, syncEngine.status$]`: `true` iff `lockState === "ready" && status.initialSyncSettled && status.phase !== "pulling_meta" && status.phase !== "pulling_items"`.
   - Expose `workspaceChanged$: Observable<void>` (`Subject<void>`), emitted after `saveConfig` with `strategy` in `["pull_replace_local", "merge_into_remote", "overwrite_remote"]`, `importDatabase`, and `wipeLocalDatabase` (not same-project `forceResetDatabase`).

### Step 4 — Rewrite `UiStore` with Declarative FRP (`src/state/ui-store.ts`)

Update signature to `createUiStore(workspace: WorkspaceStore, url: UrlContext = browserUrl)`:

- **Delete:**
  - `activeViewId$` (`BehaviorSubject<string>("ALL")`)
  - `DetailPaneState`, `detailPane$`, and `userClosed`
  - `listSub`'s boot auto-select block (`ui-store.ts:237-238`)
  - `jumpIssueNumber(num)`
- **State streams (URL-backed + ephemeral form):**
  - `const activeViewNumber$ = url.param("view", posIntCodec);`
  - `const selectedItemRef$ = url.param("item", patternCodec<ItemRef>(ITEM_REF_RE));`
  - `const formSession$ = new BehaviorSubject<DetailFormSession | null>(null);`
  - `activeView$ = derive([workspace.views$, activeViewNumber$], (views, num) => (num == null ? null : (views.find((v) => v.number === num) ?? null)))`
  - `viewCounts$: Observable<ReadonlyMap<number | null, number>>` keyed by `null` (`All`) and `v.number`
  - `selectedItem$ = workspace.watchItem$(selectedItemRef$)`
  - `selectedLocalId$ = slice(selectedItem$, (it) => it?.localId ?? null)`
  - `isDetailOpen$ = derive([selectedItemRef$, formSession$], (ref, form) => ref !== null || form !== null)`
  - `isDetailReadMode$ = slice(formSession$, (f) => f === null)`
- **Actions (explicit `push` vs `replace`):**
  - `selectView(viewNumber: number | null, mode: UrlWriteMode = "push")`: reset `rowLimit$`; call `url.batch(() => { write(activeViewNumber$, viewNumber, mode); if (isMobile()) { formSession$.next(null); write(selectedItemRef$, null, mode); } })`.
  - `selectItem(ref: ItemRef, opts?: { resetFilters?: boolean; mode?: UrlWriteMode })`: clear `formSession$`; if `resetFilters`, `clearPrimaryFilter()` and `url.batch(() => { write(activeViewNumber$, null, mode); write(selectedItemRef$, ref, mode); })`; else `write(selectedItemRef$, ref, mode)` (default `"push"`).
  - `stepSelection` / `selectEdge`: call `selectItem(itemRefFromItem(next), { mode: "replace" })`.
  - `closeDetail(restoreTableFocus?)`: play close sfx if open, `formSession$.next(null)`, `selectedItemRef$.next(null)`.
  - `startCreate` / `startEdit` / `updateDraft`: mutate `formSession$` only (zero URL writes).
  - `cancelForm`: `formSession$.next(null)` and restore focus to detail if `selectedItemRef$.value` else table body.
  - `commitForm`: `create` → `const created = await workspace.createItem(draft); formSession$.next(null); selectItem(itemRefFromItem(created));`; `edit` → `await workspace.updateItem(editingLocalId, draft); formSession$.next(null);`.
  - `jumpToItem(ref: ItemRef)`: if `latestItemsByRef.has(ref)`, call `selectItem(ref, { resetFilters: true })` synchronously (0 ms); otherwise `if (await workspace.resolveItemRef(ref)) selectItem(ref, { resetFilters: true })`.
  - `revertItem(localId)`: if reverted draft is deleted and was selected, `selectedItemRef$.replace(next ? itemRefFromItem(next) : null)`.
- **Declarative reactive effects (composed via `merge(...).pipe(ignoreElements())` in `lifecycleEffect$`):**
  - `url.effect$` — mount canonicalize + `popstate` sync.
  - `url.popstate$.pipe(tap(() => formSession$.next(null)))` — exit active form on Back/Forward.
  - **Draft promotion:** `selectedItem$.pipe(filter((it) => Boolean(it?.issueNumber != null && selectedItemRef$.value === "local:" + it.localId)), tap((it) => selectedItemRef$.replace(itemRefFromItem(it))))` (single source stream — immune to `combineLatest` diamond glitches).
  - **Dead view cleanup:** `combineLatest([activeViewNumber$, workspace.views$, workspace.isSettled$]).pipe(filter(([num, views, settled]) => num !== null && settled && !views.some((v) => v.number === num)), tap(() => activeViewNumber$.replace(null)))`.
  - **Workspace reset:** `workspace.workspaceChanged$.pipe(tap(() => { formSession$.next(null); clearPrimaryFilter(); url.batch(() => { activeViewNumber$.replace(null); selectedItemRef$.replace(null); }); }))`.

### Step 5 — Wire Components, Bootstrap & Demo Links

1. **`src/app.component.ts`:**
   - Declare `const demo$ = browserUrl.param("demo", literalCodec("true"));` at entry (registers `"demo"` first in canonical key order, replacing `new URLSearchParams(location.search)`).
   - Branch on `demo$.value`; pass `ui.activeViewNumber$` to `FacetbarComponent` and `ui.selectItem(itemRefFromItem(item), ...)` for row/omnibox selection.
2. **`src/demo/bootstrap.ts`:**
   - Replace `new URL(window.location.href)` / `searchParams.delete("demo")` with `demoExitUrl: typeof location !== "undefined" ? location.pathname : "./"` (strips `demo`, `view`, and `item`).
3. **`src/components/settings-dialog.component.ts`:**
   - Replace the `demoHref` IIFE with static `href="?demo=true&item=66"` (replaces query string cleanly on any pathname and works in Node).
4. **`src/components/facetbar.component.ts`:**
   - Accept `activeViewNumber$: Observable<number | null>` and `viewCounts$: Observable<ReadonlyMap<number | null, number>>`.
   - Key tabs by `num: number | null` (`data-view-num=${t.num ?? ""}`).
   - Call `onSelectView(t.num, "push")` on `@click` and `onSelectView(num, "replace")` on roving arrow `onMove`.
5. **`src/components/detail-reader.component.ts`:**
   - Derive the reader body branch directly from `[ui.selectedItemRef$, ui.selectedItem$, ws.isSettled$]` (replacing `hasItem$`):
     - `item` present → render reader immediately (0 ms wait on warm OPFS).
     - `!ref` → `nothing`.
     - `!settled` → loading state (`"Loading draft…"` or `"Loading #<ref>…"`).
     - `settled` → missing state (`"Local draft not found on this device."` or `"Item #<ref> not found in this workspace."`) with `[Sync now]` (when configured) and `[Close]` (`ui.closeDetail`).
6. **Unify item-jump callbacks (`src/components/project-field.ts`, `src/components/markdown-view.ts`, `src/components/comment-thread.component.ts`, `src/components/detail-reader.component.ts`, `src/components/detail-form.component.ts`):**
   - Replace `onJumpIssueNumber` + `onJumpLocalId` with a single `onJumpItem?: (ref: ItemRef) => void`.
   - Update `renderItemRefButton` to invoke `onClick(itemRefFromItem(item))`.
7. **`README.md`:**
   - Update live demo link to `https://chuanqisun.github.io/upstream/?demo=true&item=66`.

---

## 3. Verification Plan

### Unit Tests (`npm run check`)

1. **`src/ui-kit/url-param.test.ts` (new):**
   - Codec round-trip laws (`posIntCodec`, `literalCodec`, `patternCodec`).
   - Strict allowlist, registration-order canonicalization, and idempotency (`canon(canon(u)) === canon(u)`) across garbage, duplicates, negative/oversized values, and `?demo=true`.
   - `UrlParamSubject` behaves as a true RxJS `Observable` (`pipe`, `combineLatest`, `firstValueFrom`), synchronous `.value`, `.next()` vs `.replace()`, atomic `url.batch()` (1 `params$` emission, 1 history entry), and `popstate` via `createMemoryUrlPort`.
2. **`src/state/ui-store.test.ts` (updated):**
   - Inject `createUrlContext(createMemoryUrlPort(...))` into `createUiStore`.
   - Bare `/` starts closed; selecting item pushes `?item=...`; `j`/`k` uses `replace`; `closeDetail` pushes `/` and stays closed across new item arrivals and reloads.
   - Deep-link `?view=2&item=66` hydrates synchronously before DB emits; `?item=999` stays loading while `!isSettled$` and settles to missing without redirecting; clicking a cached row while `?item=999` is loading switches immediately; `?view=99&item=66` strips `view=99` once settled while preserving `item=66`.
   - Offline create writes `?item=local:<uuid>` and promotes via `replace` to `?item=67` when `issueNumber` arrives.
   - `selectItem(ref, { resetFilters: true })` batches into 1 history entry; `port.back()` restores both previous view and previous item.
   - `jumpToItem` navigates synchronously for cached `#N`, resolves archived `#N` via DB fallback, and ignores nonexistent prose `#N`.
   - `startEdit` / `updateDraft` / `cancelForm` perform zero history writes; `popstate` exits active form cleanly.
   - `workspaceChanged$` resets `view` and `item` via `replace` while preserving `demo`.

### Static & Manual Checks

- `npm run check` (`oxfmt`, `tsc`, `vite build`, `vitest run`) passes cleanly.
- `git grep -n "location\.\|history\.\|URLSearchParams" src/` matches only `src/ui-kit/url-param.ts` (plus `demoExitUrl`'s `location.pathname` in `src/demo/bootstrap.ts` and external URL normalization in `src/domain/text.ts`).
- Manual browser check: immediate interactivity on warm reload and during cold pull, Back/Forward across views and `#N` links, rapid `j`/`k` stepping, Demo enter/exit, offline draft create → reconnect promotion, mobile close/back, and two-tab Web Lock takeover.

---

## 4. Implementation Notes & Deviations

Small adjustments discovered during implementation and testing:

1. **Removed unused `UrlCodec.defaultValue`:** `decode(null)` already defines the default and `encode` returns `null` to omit defaults, so `defaultValue` was dead surface and was dropped from `UrlCodec<T>`.
2. **`erasableSyntaxOnly` (`TS1294`):** `UrlParamObservable` declares explicit private fields instead of TypeScript constructor parameter properties.
3. **`URLSearchParams` encoding of `local:` (`local%3A<uuid>`):** Standard `URLSearchParams.toString()` percent-encodes `:` as `%3A`. Both `local:<uuid>` and `local%3A<uuid>` decode identically via `URLSearchParams.get("item")`, preserving strict idempotency (`canon(canon(u)) === canon(u)`) until outbox promotion upgrades the URL to `?item=<issueNumber>`.
4. **Archived-item lookup without intermediate `null` flash:** `WorkspaceStore.watchItem$` intentionally does **not** emit `startWith(null)` while the async SQLite fallback (`resolveItemRef`) resolves an archived item; this prevents a 1-frame `"Item #N not found"` flash when `isSettled$` is already `true`. In addition, `UiStore.jumpToItem(ref)` canonicalizes cache hits with `itemRefFromItem(cached)` so stale `#local:<uuid>` Markdown references jump directly to `?item=<issueNumber>` in 0 ms.
5. **Unified `MarkdownFieldComponent` preview callbacks:** `src/components/markdown-field.component.ts` also forwarded the split `onJumpIssueNumber` / `onJumpLocalId` pair into its Preview tab and was collapsed onto `onJumpItem?: (ref: ItemRef) => void`.
6. **`popstate$` commit order:** `createUrlContext` commits the canonicalized `params$` _before_ firing `popstate$` so `popstate$` subscribers always observe updated `.value`s synchronously.

---

## 5. Post-Implementation Refactor Pass (Distributed, Eventual-Consistency Simplification)

Following `docs/16-refactor-workflow.md`, a post-implementation audit identified centralized machinery and boot-chunk regressions that were deleted in favor of a simpler distributed model:

1. **Deleted centralized `UrlContext`, `codecs` registry, `batch()` locking, `UrlPort`, `literalCodec`, and `createMemoryUrlPort` from production `src/ui-kit/url-param.ts`:**
   - Replaced with independent `createUrlParam(key, codec)` subjects backed by a 25-line microtask write coalescer (`pendingWrites`).
   - Same-tick writes to independent params (`activeViewNumber$.next(null); selectedItemRef$.next(ref);`) naturally merge into one `history.pushState` / `replaceState` with zero `batch()` calls and zero shared `UrlContext`.
   - Each param reads, cleans, and writes **only its own key**, so foreign params (`?demo=true` in `src/app.component.ts`) stay completely untouched and decoupled with zero registration.
   - Moved browser `location`/`history` stubbing into test-only `vi.stubGlobal` helpers (0 bytes in production).
2. **Deleted `SyncStatus.initialSyncSettled`, `WorkspaceStore.isSettled$`, and all `src/sync/engine.ts` edits:**
   - Replaced the cross-layer sync-settlement flag with a 500 ms eventual-consistency grace period in `DetailReaderComponent`.
   - Warm OPFS hits still render in `~60 ms` with zero delay; cold/warm sync startup handoffs stay in `"Loading…"` without flashing `"not found"`, and `src/sync/engine.ts` returns to 0 diff.
3. **Evicted RxJS `asyncScheduler` & `fromEvent` from the eager boot chunk (`main.js`):**
   - Measuring the build mid-refactor revealed that importing `fromEvent`, `debounceTime`, and `timer` pulled RxJS's `async-*.js` (2.42 kB) chunk out of lazy dialogs into eager `main.js` (+3.02 kB).
   - Using native `window.addEventListener("popstate", ...)` and a lightweight `setTimeout` observable restored `async-*.js` as lazy-only.

---

## 6. Extending to URL-Backed Column Sort (`?sort=<key>.<dir>`) & Final Cleanup

Added human-readable column sort persistence (`?sort=updated.desc`, `?sort=status.asc`, `?sort=published-on.desc`) carried across views, then ran one final deletion pass:

- **Zero percent-encoding:** Dot separator (`<key>.<dir>`) stays unencoded in `URLSearchParams` (unlike `:`, which encodes to `%3A`).
- **Human-readable custom keys (`src/domain/view-filter.ts`):** `fieldSortKey(field)` derives URL-safe slugs from field names via existing `slug()` (falling back to `field.id` only if empty or colliding with built-ins `"num" | "title" | "labels" | "updated"`), deleting `field:${string}` from `SortKey`.
- **Carries across views:** Deleted `activeSort$` column-visibility gating; `sort$` applies across all views via `workspace.fields$`.
- **Deleted `.effect$` via refcounted shared `popstate` (`src/ui-kit/url-param.ts`):** Subscribers refcount against a single module-level `popListeners` set that parses `new URLSearchParams(location.search)` once per `popstate` and runs `sync(params)` on `0 → 1` subscribe. Adding a new URL param now requires zero lifecycle wiring in `UiStore`.
- **Deleted duplicate view fallback & private `activeViewNumber$`:** `FacetbarComponent` now consumes `ui.activeView$` directly (removing `nums` / `effectiveActive$` duplication and keeping raw `activeViewNumber$` private inside `UiStore`).
- **Co-located single-use codecs:** Moved `viewCodec` and `itemRefCodec` alongside `sortCodec` in `src/state/ui-store.ts`, shrinking `src/ui-kit/url-param.ts` to 131 LOC and `ui-kit` URL exports to 4 symbols (`createUrlParam`, `UrlCodec`, `UrlParamSubject`, `UrlWriteMode`).
- **Deleted `cleanStaleParam` (`cleanDeadView$` + `cleanDeadSort$`):** Read-time fallbacks already handle unknown `?view=99` and `?sort=bogus.asc` cleanly; deleting background auto-cleanup cascaded away `isValidSortKey`, `WorkspaceStore.isPulling$`, and `ui-kit/state.ts`'s `afterMs` (returning `src/ui-kit/state.ts` to 0 diff) and cut `ui-store.test.ts` runtime from ~1.3 s to ~230 ms.
- **Deleted 500 ms `switchMap`/`setTimeout` timer in `DetailReaderComponent` by fixing the sync startup gap at the source (`src/sync/engine.ts`):** `syncEngine.start()` and `enqueueRun()` now transition `phase` synchronously to `"pulling_meta"` before their first SQLite `await` (whenever online and configured), eliminating the ~10–30 ms false `"idle"` window on boot/manual sync. `DetailReaderComponent.readerState$` collapses to a pure synchronous `derive(...)` with zero timers and zero delay on genuinely missing items.

### Final Metrics vs. First Implementation

| Metric                               |       First Implementation | Final (incl. `view`, `item`, `sort`) | Delta                   |
| ------------------------------------ | -------------------------: | -----------------------------------: | ----------------------- |
| `src/ui-kit/url-param.ts` LOC        |                        253 |                                  131 | **-122 LOC (-48%)**     |
| `src/ui-kit/index.ts` URL exports    |                         12 |                                    4 | **-67%**                |
| `src/ui-kit/state.ts` diff           |                      0 / 0 |                                0 / 0 | **Untouched**           |
| `src/app.component.ts` URL coupling  | `browserUrl.param("demo")` |                     None (unchanged) | **Decoupled**           |
| Production test mocks (`MemoryPort`) |                     50 LOC |                                0 LOC | **Deleted**             |
| Boot chunk `main-*.js` (raw / gzip)  |       287.31 kB / 89.22 kB |                 286.44 kB / 88.94 kB | **-0.87 kB / -0.28 kB** |
| Lazy `async-*.js` chunk preserved    |                        Yes |                                  Yes | **Preserved**           |
