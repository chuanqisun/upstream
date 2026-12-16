# Design & Implementation Plan: Local Draft System

Support automatic, multi-item local drafting for new items so users can suspend creation at any moment, work on multiple new items in parallel, never lose work to accidental navigation or reloads, and effortlessly discard unwanted drafts — without introducing manual "Save as draft" rituals, schema migrations, or parallel storage debt.

---

## 1. Goals, Non-Goals & Core Invariant

| Goals                                                      | Non-Goals (Explicitly Excluded)                                                                       |
| ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| Prevent accidental data loss on navigation, Esc, or reload | Drafting edits to existing items (`mode === "edit"` stays ephemeral in memory)                        |
| Support multiple parallel new-item drafts                  | GitHub Projects server-side `DRAFT_ISSUE` items (separate remote concept; remains excluded in SQLite) |
| Zero manual "Save as draft" — content creates a draft      | Cross-device draft sync (drafts are local-only until explicitly saved/published)                      |
| Fast, unmistakable cleanup (abandon single or all drafts)  | Complex version history or conflict resolution for drafts                                             |

**Core Invariant (Eigen Solution):**
A local draft **is** a row in SQLite's existing `items` table with `sync_status = 'draft'` and **no `outbox` row**, addressed through the existing `ItemRef` (`local:<uuid>`) and URL parameter (`?item=local:<uuid>`).

- **No schema migration:** `SCHEMA_VERSION` stays `3`; `items.sync_status` is already `TEXT`, `idx_items_sync` (`WHERE sync_status != 'synced'`) already indexes `'draft'`, and existing OPFS databases, `.sqlite3` backups, and `demo/vektor.sqlite3` work untouched.
- **No duplicate infrastructure:** Drafts reuse `items`, `items_fts` (FTS5 search), `item_urls` (duplicate detection), `itemsByRef$`, `watchItem$`, `MasterTableComponent`, `OmniboxComponent`, `matchesViewFilter`, `?item=local:<uuid>`, and `promoteDraftRef$`.
- **Atomic in-place publish:** Publishing a draft transitions the exact same `local_id` from `'draft'` → `'pending_create'` in one SQLite transaction and enqueues `CREATE_ITEM` (+ missing labels and local media) in `outbox` — keeping the URL stable until GitHub assigns `#issueNumber`.

---

## 2. Current-State Audit (Why Data Gets Lost Today)

Today, new-item creation lives in an ephemeral in-memory `formSession$` (`BehaviorSubject<DetailFormSession | null>` in `src/state/ui-store.ts`). It has three structural problems:

### 2.1 Silent Data-Loss Paths

Every navigation action unconditionally runs `formSession$.next(null)` with zero persistence:

- Clicking any row in `MasterTable` (`selectItem`)
- Clicking a duplicate match inside `DetailForm`'s dedup flash banner (`ui.selectItem`)
- Picking an item or starting a second `"New item…"` in `Omnibox` (overwrites `formSession$`)
- Pressing `Escape` or clicking `Cancel` (`cancelForm`)
- Switching view tabs on mobile `<= 768px` (`selectView`)
- Browser `Back` / `Forward` (`onPopState`)
- Page refresh, PWA update reload, tab close, or browser crash

### 2.2 Premature Remote Side Effects During Creation

Before the user ever clicks **Create & Sync**, two actions already mutate GitHub via the outbox:

1. **Pasting an image (`DetailFormComponent` → `ws.attachImage` → `registerLocalMediaAsset`):** Immediately inserts an `UPLOAD_MEDIA` job into `outbox` and calls `syncEngine.schedulePush()`. If the user abandons the draft, the image is already committed to `assets/YYYY/MM/<hash>.<ext>` in the GitHub repo.
2. **Adding a new label (`DetailFormComponent.handleAddNewLabel` → `ws.createLabel`):** Immediately inserts `CREATE_LABEL` into `outbox` and pushes it to GitHub — even though `DetailFormComponent` already renders draft-only label names in the pill picker and `ensureMissingLabelsQueued()` in `src/db/mutations.ts` already creates missing labels atomically on save/publish.

### 2.3 Terminology Collision (`draft` vs `pending_create`)

Today, the UI labels **already-published offline items** (`sync_status = 'pending_create'`, queued in `outbox` awaiting a GitHub `#issueNumber`) as `"draft"` / `"Draft"` with the dashed `issue-draft` icon across `formatItemNum`, `itemStateMeta`, `MasterTable`, `DetailReader`, `Omnibox`, `markdown-view`, and `hash-completion`. Once true unpublished drafts exist, calling both states `"draft"` is actively misleading.

---

## 3. Storage Architecture Analysis

| Criterion                       | **Option A: `items` row with `sync_status = 'draft'` (Recommended)**                                           | Option B: Separate SQLite `drafts` table                                                                | Option C: `localStorage`                                                                     |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| **Schema & Demo Compatibility** | Zero migration (`SCHEMA_VERSION = 3`). Existing OPFS DBs, backups, and `demo/vektor.sqlite3` work immediately. | Requires `SCHEMA_VERSION = 4` + non-destructive migration path in `sqlite.worker.ts` + demo DB rebuild. | No SQLite change, but splits persistence outside DB lock, export/import, and workspace wipe. |
| **FTS5 Search & URL Dedup**     | Free via existing `items_fts` triggers and `item_urls`. Single query toggles drafts via `includeDrafts`.       | Needs second FTS table or manual JS scan merged into Omnibox and dedup queries.                         | Manual JS scan only; stale across project switches.                                          |
| **Addressing, URL & Table**     | Unified `?item=local:<uuid>`, `itemsByRef$`, `watchItem$`, `MasterTable`, `matchesViewFilter`.                 | Requires unioning `KnowledgeItem                                                                        | DraftItem` across stores, table, omnibox, and URL resolution.                                | Same union complexity plus out-of-sync multi-tab / project-switch risk. |
| **Publish Transition**          | Single atomic `UPDATE` on same `local_id` (`draft` → `pending_create`) + `INSERT INTO outbox`.                 | Cross-table `INSERT` + `DELETE` + URL handoff.                                                          | Non-atomic across SQLite + `localStorage` (crash can leave ghost draft after publish).       |
| **Multi-Tab & Backup Safety**   | Protected by `sqlite-opfs-lock`, included in `.sqlite3` Export/Import, cleared cleanly on Wipe.                | Protected by SQLite lock & backup.                                                                      | Leaks across projects on Wipe/Import/Overwrite Local unless manually synced.                 |
| **Required Guardrails**         | 6 explicit `sync_status != 'draft'` guards (audited below).                                                    | Fewer query filters, but `rehome` field remapping and media upload deferral are still identical.        | Needs manual lifecycle glue everywhere.                                                      |

### Audit of the 6 Isolation Guardrails for Option A

Option A stays clean and leak-free because every sync/reference boundary is already centralized in a handful of modules:

1. **Outbox & Sync Push (`src/sync/outbox.ts`, `src/db/outbox.ts`):** `drainOutbox` and `getOutboxCounts` read only `outbox` (and `sync_status = 'conflict'`). Drafts have **no `outbox` row**, so Topbar sync state remains `"Synced"` and zero network calls occur while drafting.
2. **Sync Pull (`src/sync/pull.ts`, `src/db/sync-store.ts`):** `applyRemoteItemsBatch` matches only `project_item_id` / `issue_id` (both `NULL` on drafts); `getSyncedItemRefs` and `countSyncedRemoteItems` filter `project_item_id IS NOT NULL AND sync_status = 'synced'`. Pull never touches or prunes drafts.
3. **`#` Autocomplete & Backlinks (`src/db/queries.ts`, `src/db/item-writer.ts`):**
   - `searchItemsFts(db, query, limit, opts?)` defaults to `includeDrafts: false` so `#` completion (`hash-completion.ts`) can **never** emit `#local:<draftId>` into a published item (which would push a broken UUID to GitHub or dangle if the draft is abandoned). Only `OmniboxComponent` opts into `includeDrafts: true`.
   - `buildSyncItemIndexStmts` accepts `{ skipLinks?: boolean }`. Draft writes pass `skipLinks: true` so `item_links` stays empty until publish — existing issues' `"Referenced By"` backlinks are never polluted by unpublished drafts, while `item_urls` **is** indexed so duplicate URL detection catches duplicate drafts immediately.
   - `applyResolvedLocalRefPropagation` (`src/db/sync-store.ts`) already checks `if (row.issue_id && row.sync_status !== "pending_create")` before queueing an update; drafts have `issue_id = NULL`, so if a draft cites a `pending_create` item `#local:X` that later becomes `#99`, the draft's body is cleanly rewritten to `#99` without flipping `sync_status` or creating an outbox job (passing `skipLinks: row.sync_status === 'draft'`).
4. **Settings Binding Counts (`src/db/queries.ts`, `src/components/settings-dialog.component.ts`):** `getSyncBindingState` splits `draftItems` (`sync_status = 'draft'`) out from `totalItems` (`sync_status != 'draft'`) and `unsyncedItems` (`sync_status NOT IN ('synced', 'draft')`). Thus `Push` stays disabled when only drafts exist, while destructive confirmations (`Overwrite Local`, `Import`, `Destroy`) explicitly warn about local drafts that will be lost.
5. **Project Rehome (`src/sync/rehome.ts`):** When switching remote projects (`Push` / `Overwrite Remote`), `rehomeLocalForRemote` remaps each draft's `fields` to the target project's schema and rewrites internal `#N` refs if changing repos, but keeps `sync_status = 'draft'` with **no** `CREATE_ITEM`, `CREATE_LABEL`, or `UPLOAD_MEDIA` outbox jobs. Drafts are never silently published by a workspace switch.
6. **Future Schema Safety (`src/db/sqlite.worker.ts`):** Guard auto-wipe on `version !== SCHEMA_VERSION` by checking both `outbox` count and `items WHERE sync_status = 'draft'` count so drafts are never silently wiped across future schema bumps.

---

## 4. Lifecycle State Machine & Domain Rules

### 4.1 Draft Lifecycle

```
        Omnibox "New item…" (empty query)
                       │
                       ▼
       ┌───────────────────────────────┐
       │   Blank Composer (In Memory)  │  localId = null, no SQLite row, URL untouched.
       │  (view defaults = baseline)   │  Esc / Close / Back / click away → closes cleanly
       └───────────────┬───────────────┘  with zero junk draft left behind.
                       │
      First user content change                 Omnibox "Create <non-empty text/URL>"
      (title/body/image/label/field)            ──────────────────────────────────┐
                       │                                                          │
                       ▼                                                          ▼
       ┌────────────────────────────────────────────────────────────────────────────┐
       │                   Persisted Local Draft (SQLite `items`)                   │
       │  sync_status = 'draft', NO outbox row, URL: ?item=local:<uuid> (pushState) │
       │  Autosaved on edits (250ms debounce / 1s maxWait + instant discrete flush) │
       └──────────────┬─────────────────────────┬─────────────────────────┬─────────┘
                      │                         │                         │
       Navigate away / Esc /              Create & Sync                Discard
       Close / Back / Reload /             (Cmd+Enter)              (inline confirm)
       New parallel draft                       │                         │
                      │                         │                         │
                      ▼                         ▼                         ▼
       ┌─────────────────────┐   ┌─────────────────────────┐   ┌────────────────────┐
       │  Suspended in DB    │   │   Published (In-Place)  │   │  Deleted + Media   │
       │  • Empty? auto-drop │   │  sync_status =          │   │  OPFS GC for any   │
       │  • Has content?     │   │    'pending_create'     │   │  unreferenced      │
       │    kept in table &  │   │  + CREATE_LABEL /       │   │  local_only blobs  │
       │    Drafts (N) tab   │   │    UPLOAD_MEDIA /       │   └────────────────────┘
       └──────────┬──────────┘   │    CREATE_ITEM outbox   │
                  │              │  Detail → DetailReader  │
        Click row / Omnibox /    └────────────┬────────────┘
        Drafts tab / Back                     │ Outbox drains
                  │                           ▼
                  │              ┌─────────────────────────┐
                  └─────────────▶│   Synced (#issueNumber) │
               (resumes in       │   URL replace → ?item=N │
                DetailForm)      └─────────────────────────┘
```

### 4.2 Exact "Has Content" & Empty-Auto-Prune Rules

Let `baseline` be the `ItemSnapshot` produced by `createDraftFromContext("", activeView, fields, labels)` (which may pre-fill view-filter defaults such as `Category: Tools` or `label: reading`, with empty `title` and `body`):

- **Materialize immediately on `startCreate(rawQuery)`** if `rawQuery.trim().length > 0` (the user typed a title or pasted a URL/DOI in the Omnibox).
- **Start as blank composer (`localId: null`)** if `rawQuery.trim().length === 0`.
- **Materialize on first user content** inside `updateDraft`:
  ```ts
  export function hasDraftContent(draft: ItemSnapshot, baseline: ItemSnapshot | null): boolean {
    if (draft.title.trim().length > 0 || draft.body.trim().length > 0) return true;
    if (baseline) return !isSameSnapshot(draft, baseline);
    return draft.labels.length > 0 || Object.keys(draft.fields).length > 0;
  }
  ```
- **Never delete mid-edit:** If a user selects all text in Title and hits Backspace before typing a replacement, the draft stays open and mounted.
- **Auto-prune only on suspend/leave:** When suspending or closing an open draft, if `!hasDraftContent(draft, baseline)` (for a draft created in this session that was reverted to its untouched view defaults, or a resumed draft whose title, body, labels, and fields are all completely empty), silently discard it instead of leaving behind an empty `"Untitled draft"`.
- **Verbatim title storage:** `saveLocalDraft` stores `draft.title` verbatim (`""` allowed) so resuming a body-only or URL-only draft does not pre-fill the literal word `"Untitled"` into the Title input. Display surfaces render `item.title.trim() || "Untitled draft"`. `publishLocalDraft` applies `draft.title.trim() || "Untitled"` at publish time (matching existing `createLocalItem`).

### 4.3 Clarified Item State Terminology

| State              | `syncStatus`                                               | `issueNumber` | `#` Cell              | State Icon / Pill                                             | On Select                          |
| ------------------ | ---------------------------------------------------------- | ------------- | --------------------- | ------------------------------------------------------------- | ---------------------------------- |
| **Local Draft**    | `"draft"`                                                  | `null`        | `draft`               | `issue-draft` (dashed) · `Draft`                              | Opens directly in **`DetailForm`** |
| **Pending Create** | `"pending_create"`                                         | `null`        | `local*`              | `issue-opened` (or `issue-closed`) · `Open` + `Pending` badge | Opens in **`DetailReader`**        |
| **Failed Create**  | `"error"`                                                  | `null`        | `local×`              | `issue-opened` + danger flash (`Retry` / `Revert`)            | Opens in **`DetailReader`**        |
| **Synced / Dirty** | `"synced"` / `"pending_update"` / `"conflict"` / `"error"` | `number`      | `#42` (+ `*`/`!`/`×`) | `issue-opened` / `issue-closed`                               | Opens in **`DetailReader`**        |

`itemStateMeta` reserves `{ kind: "DRAFT", label: "Draft", iconName: "issue-draft" }` exclusively for `syncStatus === "draft"` (and `itemType === "DRAFT_ISSUE"`), while `pending_create` renders its real `OPEN` / `CLOSED` icon and `"local"` fallback in `formatItemNum` and `@Local:` in `markdown-view.ts`.

---

## 5. UX & Surface Design

### 5.1 Master Table & Views (`MasterTableComponent`)

- **All-only visibility:** Drafts appear **only in the `All` view** (excluded from filtered GitHub Project views so remote view counts and lists stay 100% pure). Zero `Facetbar` or `viewCodec` changes are needed.
- **Pinned ordering:** `queryAllItems` orders `draft` → `pending_create` → synced, with drafts ordered by `local_updated_at DESC` (most recently edited on top). When an explicit column sort is active in `All`, drafts remain pinned above non-draft items so an active draft never vanishes to later pages.
- **Visual distinction:** Draft rows carry `data-sync="draft"` (already wired), dashed `issue-draft` icon + `draft` in `.col-num`, subtle muted surface tint, and muted/italic `"Untitled draft"` when `title` is blank.
- **Zero-click resume:** Clicking a draft row calls `ui.selectItem("local:<id>")`, which directly opens `DetailForm` for that draft — no read-only detour and no extra "Edit" click.
- **Keyboard harmony:** Moving with `j` / `k` / `ArrowUp` / `ArrowDown` across a draft row previews it in `DetailForm` **without stealing focus from `tbody`**; pressing `Enter` (`enterDetail`) moves focus into `#d-title`. Clicking a draft row or selecting it from Omnibox passes `{ focusDetail: true }` so `#d-title` focuses immediately.
- **Active row highlight:** `ui.selectedLocalId$` returns `null` while a blank unmaterialized composer is open, and the selected item's `localId` otherwise — so an active materialized draft stays highlighted in the table while its title, labels, and fields update live.

### 5.2 Omnibox (`OmniboxComponent`)

- `OmniboxComponent` calls `ws.searchFts(raw, 6, { includeDrafts: true })`.
- Empty query (`Recent`) sorts `draft` first so all parallel drafts are immediately accessible via `Cmd+P` from any view.
- Draft rows show the dashed `issue-draft` icon, `"Untitled draft"` fallback, and `DRAFT` metadata tag; selecting one resets filters (switching to `All`) and resumes it in `DetailForm`.
- Selecting `"New item…"` or `"Create \"...\""` flushes any active draft and starts a brand-new parallel draft.

### 5.3 Detail Form (`DetailFormComponent`)

Unambiguously separate **Draft** actions from **Edit existing item** actions:

| Area             | `mode === "draft"`                                                                                                      | `mode === "edit"`                          |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------- | ------------------------------------------ |
| **Header left**  | `.state-pill[data-state="DRAFT"]` (`issue-draft` + `Draft`) + quiet status (`Saving…` / `Saved locally` when persisted) | `<strong>Edit Item</strong>`               |
| **Header right** | `×` Close/Suspend icon button (`title="Close (Esc) — draft is kept"`) + mobile `← Back`                                 | _(empty)_                                  |
| **Escape key**   | Flushes & closes detail pane (draft stays saved; blank composer simply closes)                                          | Discards edits & returns to `DetailReader` |
| **Footer left**  | Once materialized: 1-click `Discard` (`.btn.btn-danger`)                                                                | 1-click `Discard` (`.btn.btn-danger`)      |
| **Footer right** | `Create` (`.btn-primary`, disabled while blank)                                                                         | `Update` (`.btn-primary`)                  |

### 5.4 CodeMirror Session Isolation (`markdown-editor.ts`)

Because switching directly from Draft A → Draft B keeps `DetailFormComponent` mounted, calling `handle.setValue(next)` today pushes Draft B's body onto Draft A's CodeMirror undo stack (`Cmd+Z` would undo back into Draft A!). Add a `reset(next: string)` method on `MarkdownEditorHandle` / `UpMarkdownEditorElement` that replaces `EditorState` via `view.setState(...)` whenever `sessionStart$` emits (new `session.id`), wiping undo history cleanly without tearing down the DOM element.

---

## 6. Autosave, Concurrency & Race-Free Persistence

### 6.1 Stable `session.id` on Materialization

```ts
export interface DetailFormSession {
  id: number; // increments ONLY when opening a different item/draft, NEVER when blank materializes
  mode: "draft" | "edit";
  localId: string | null; // null only for unmaterialized blank composer
  draft: ItemDraft;
  baseline: ItemSnapshot | null; // view-defaults baseline for empty detection on suspend
  saveState: "blank" | "saving" | "saved";
}
```

When a blank composer (`id: 5, localId: null`) receives its first content change:

1. Generate `localId = crypto.randomUUID()` synchronously on the main thread (0ms latency).
2. Update `formSession$` in-place with **the same `id: 5`**, `localId`, and `saveState: "saving"` — so `sessionStart$` does **not** refire (no focus jump back to `#d-title`, no CodeMirror reset, no `<details>` collapse).
3. Enqueue `workspace.saveDraft(localId, next)` into `createSerializedDb`'s FIFO write queue and call `selectedItemRef$.next("local:" + localId, "push")`.
4. When `selectedItem$` emits the newly persisted row for `localId`, `syncDraftSession$` sees `formSession$.value?.localId === item.localId` and treats it as a no-op (live buffer remains authoritative while open).

### 6.2 Autosave Cadence & Flush Triggers

- **Text typing (`title`, `body`, text/number/date fields):** Debounced `250ms` with `1000ms` maxWait (continuous typing still persists every second without hammering SQLite on every keystroke).
- **Discrete edits (label toggle, select/multi-select pill toggle, image paste):** Flush immediately (`0ms`).
- **Lifecycle flushes (all synchronous calls into the serialized write queue):**
  - Title/field `blur`
  - Any in-app navigation (`selectItem`, `closeDetail`, `startCreate`, mobile `selectView`)
  - `syncDraftSession$` transition out of a draft (makes `popstate` flushing order-independent regardless of listener order!)
  - `document` `visibilitychange` (`hidden`) — ensures OPFS SQLite has the latest draft before the user switches to another tab and clicks "Take Over"
  - `window` `pagehide` (flush only — no `beforeunload` confirmation prompts)
- **Lock-loss guard:** If `ws.lockState$` leaves `"ready"`, suspend autosave timers so typing in a backgrounded tab does not throw worker-closed errors.

### 6.3 Eliminating Two Subtle Async Races

1. **Late autosave after publish:** `saveLocalDraft` executes a single atomic `db.execBatch` with `ON CONFLICT(local_id) DO UPDATE ... WHERE items.sync_status = 'draft'` and `EXISTS (SELECT 1 FROM items WHERE local_id = ? AND sync_status = 'draft')` guards on `item_urls`; if the row already exists with `sync_status != 'draft'`, it is a strict no-op. A delayed autosave can never revert a published item back to `'draft'`.
2. **Instant switch-away-and-back (`< 2ms`):** Maintain a tiny `pendingDraftSnapshots = new Map<string, ItemSnapshot>()` in `WorkspaceStore` (set when `saveDraft` is called, cleared once the latest write for that `localId` commits and `allItems$` refreshes). When `syncDraftSession$` hydrates a resumed draft, it seeds from `pendingDraftSnapshots.get(item.localId) ?? extractSnapshot(item)`, guaranteeing zero stale reads even across 1ms round-trips.
3. **Zero flash on cold reload of `?item=local:<draftId>`:** While SQLite boots, `DetailReader` shows `"Loading local item…"`. As soon as `selectedItem$` emits a `syncStatus === "draft"` item, `DetailReader` returns `nothing` and `syncDraftSession$` opens `DetailForm` synchronously.
4. **Clean history on Discard:** Discarding the active draft uses `selectedItemRef$.replace(null)` so the deleted `?item=local:<uuid>` entry is replaced in browser history and pressing Back does not land on `"Local item not found"`.

---

## 7. Deferred Media Uploads, Labels & Orphan Cleanup

### 7.1 Media Assets (`opfs://`)

- Add `{ deferUpload?: boolean }` to `registerLocalMediaAsset`, `saveLocalMedia`, and `ws.attachImage`.
- **In drafts (`deferUpload: true`):** Write bytes to OPFS and insert into `media_assets` with `upload_state = 'local_only'`, with **no `UPLOAD_MEDIA` outbox job** and **no `schedulePush()`**. `MediaUrlResolver` already resolves `opfs://<filename>` directly from OPFS, so inline editor previews and the Preview tab work immediately offline.
- **Shared-hash safety:** If the same image (identical SHA-256 `assetId`) is later attached to a non-draft item or comment (`deferUpload: false`), `registerLocalMediaAsset` sees the existing `local_only` row and enqueues `UPLOAD_MEDIA` if none exists.
- **On publish (`publishLocalDraft`):** Extract `extractOpfsMediaFilenames(snapshot.body)`; inside the same transaction, enqueue `UPLOAD_MEDIA` for any referenced asset still in `upload_state = 'local_only'` with no queued/in-flight job, then compute `CREATE_ITEM.depends_on_id` via `findHighestDependencyId`.
- **On discard (`discardLocalDraft` / `discardAllLocalDrafts`):** Collect `opfs://` filenames from the deleted draft(s). After deleting the draft row(s), for each filename whose `media_assets` row is `local_only`, has no `UPLOAD_MEDIA` outbox job, and is not matched by `LIKE '%opfs://' || filename || '%'` in any remaining `items` or `item_comments` row: delete from `media_assets` and call `mediaStore.remove(filename)`.
- **On cross-repo rehome (`src/sync/rehome.ts`):** Only enqueue `UPLOAD_MEDIA` for assets referenced by non-draft items or pending comments; draft-only assets stay `local_only` until those drafts are published.

### 7.2 Custom Labels

- Remove eager `ws.createLabel(name)` from `DetailFormComponent.handleAddNewLabel` (its only UI caller) and delete `ws.createLabel` from `WorkspaceStore`.
- Adding a new label in `DetailFormComponent` matches existing `repoLabels` case-insensitively (using canonical casing if found), appends to `draft.labels`, and remembers it in a component-local `sessionCustomLabels$` set so unchecking and re-checking works within the session.
- `ensureMissingLabelsQueued()` in `src/db/mutations.ts` remains the single place that inserts local label rows and queues `CREATE_LABEL` on publish/save — eliminating orphan GitHub labels for both discarded drafts and cancelled edits.

---

## 8. Deletes, Simplifications & File-by-File Plan

### What Gets Deleted or Simplified

- **Delete** `PreviewDialogComponent` (`preview-dialog.component.ts/.css`) and `"preview"` dialog state.
- **Delete** `WorkspaceStore.createLabel`, `createLocalLabel`, and eager GitHub label writes in `DetailFormComponent`.
- **Delete** `isDetailReadMode$` prop from `MasterTableProps` (blank-composer unhighlight is handled inside `ui.selectedLocalId$`).
- **Replace** flat `DetailFormSession` with discriminated union `DraftFormSession | EditFormSession`.
- **Consolidate** `createLocalItem` to delegate to `publishLocalDraft`.

### Phased Implementation Sequence

#### Phase 1 — Domain & Database Layer

1. **`src/domain/item.ts`**
   - Extend `SyncItemStatus` to `"draft" | "synced" | "pending_create" | "pending_update" | "conflict" | "error"`.
   - Add `hasDraftContent(draft, baseline)` and `formatItemTitle(item)` (`item.title.trim() || (item.syncStatus === "draft" ? "Untitled draft" : "Untitled")`).
   - Change `formatItemNum` to return `"draft"` when `syncStatus === "draft"` and `"local"` for other unnumbered items.
2. **`src/db/item-writer.ts`**
   - Add optional `opts?: { skipLinks?: boolean }` to `buildSyncItemIndexStmts`, `buildInsertItemStmts`, `buildUpdateItemStmts`, `syncItemIndexes`, `insertItemRow`, `updateItemRow`. When `skipLinks: true`, delete any `item_links` for `localId` without inserting new ones, while still indexing `item_urls`.
3. **`src/db/mutations.ts`**
   - Update `registerLocalMediaAsset` with `opts?: { enqueueUpload?: boolean }` (default `true`; handles existing `local_only` upgrade when `enqueueUpload: true`).
   - Add internal `ensureLocalMediaQueued(tx, body, now)` and shared `queueCreateItemInTx(tx, localId, snapshot, existingDraft, now)`.
   - Add `saveLocalDraft(db, localId, draft)`: single-RPC `db.execBatch` upsert with `sync_status = 'draft'`, verbatim `title`, guarded `item_urls` sync, and `WHERE items.sync_status = 'draft'` safety guard.
   - Add `publishLocalDraft(db, localId, draft)`: transitions draft row (or inserts if unmaterialized) to `'pending_create'` via `queueCreateItemInTx` (re-populating `item_links`, queuing missing labels + `local_only` media + `CREATE_ITEM`).
   - Add `discardLocalDraft(db, localId)` returning orphan `local_only` media filenames to delete from `mediaStore`.
4. **`src/db/queries.ts` & `src/db/sync-store.ts` & `src/db/sqlite.worker.ts`**
   - `queryAllItems`: order `draft` (0) → `pending_create` (1) → synced (2), with `local_updated_at DESC` for drafts/pending; add `AND s.sync_status != 'draft'` safety filter on `incoming_count`.
   - `searchItemsFts(db, rawQuery, limit = 8, opts?: { includeDrafts?: boolean })`: exclude `sync_status = 'draft'` by default; when `includeDrafts: true`, rank `draft` → `pending_create` → synced on empty query and include drafts in FTS match.
   - `getBacklinks`: exclude `i.sync_status = 'draft'`.
   - `getSyncBindingState`: return `draftItems`, exclude `'draft'` from `totalItems` and `unsyncedItems`.
   - `applyResolvedLocalRefPropagation` (`src/db/sync-store.ts`): pass `{ skipLinks: row.sync_status === "draft" }` to `syncItemIndexes`.
   - `sqlite.worker.ts`: include `items WHERE sync_status = 'draft'` in the non-empty protection check on `version !== SCHEMA_VERSION`.
5. **`src/sync/rehome.ts`**
   - Skip drafts in `labelOutboxStmts` and `itemCount`; remap draft `fields` + rewrite internal `#N` refs while keeping `sync_status = 'draft'` with zero outbox jobs; skip `UPLOAD_MEDIA` for assets referenced only by drafts.
6. **`src/media/resolver.ts`**
   - Thread `opts?: { deferUpload?: boolean }` through `saveLocalMedia` → `registerLocalMediaAsset`.

#### Phase 2 — Stores & Editor Reset

7. **`src/state/workspace-store.ts`**
   - Expose `saveDraft(localId, draft)`, `getPendingDraft(localId, dbLocalUpdatedAt)`, `publishDraft(localId, draft)`, `discardDraft(localId)`.
   - Update `attachImage(file, opts?: { deferUpload?: boolean })` (only calls `syncEngine.schedulePush()` when `!opts?.deferUpload`).
   - Update `searchFts(query, limit?, opts?: { includeDrafts?: boolean })`.
   - Delete `createLabel`.
   - Include `sync_status != 'draft'` in `getDbStats` or keep raw row count (consistent with DB size).
8. **`src/state/ui-store.ts`**
   - Exclude drafts from filtered GitHub views (`view !== null`) in `viewCounts$` and `sortedItems$`; in `All` (`view === null`), pin drafts above sorted non-drafts.
   - Replace `formSession$` create lifecycle with the unified draft controller:
     - `startCreate(rawQuery)` (flush previous draft → materialize immediately if `rawQuery.trim()`, else blank composer with `baseline`)
     - `updateDraft(updater, opts?: { immediate?: boolean })` (lazy materialization on first content keeping `session.id`, debounced/maxWait autosave + immediate discrete flush)
     - `flushDraft()`, `suspendActiveDraft()` (flushes or auto-prunes empty draft)
     - `discardForm()` (1-click draft discard or edit cancel)
     - `commitForm()` (calls `ws.publishDraft` for drafts, `ws.updateItem` for edits)
     - `syncDraftSession$` reactive effect in `lifecycleEffect$` (opens `DetailForm` whenever `selectedItem$` is a draft, flushes previous draft on any switch/popstate)
     - `visibilitychange`, `pagehide`, and `lockState$` guards (no `beforeunload` prompting)
     - `selectedLocalId$` returns `null` during blank composer so no unrelated row stays highlighted in `MasterTable`
     - `Escape`: suspends/closes draft (never discards!); cancels edit mode as before.
9. **`src/editor/markdown-editor.ts`, `src/editor/markdown-editor.element.ts`, `src/components/markdown-field.component.ts`**
   - Add `reset(next: string)` on `MarkdownEditorHandle` / `UpMarkdownEditorElement` using `view.setState(...)` so switching directly between drafts resets CodeMirror undo history cleanly; call on `resetMode$` (`sessionStart$`).

#### Phase 3 — UI Components & Styling

10. **`src/components/project-field.ts` & `src/components/markdown-view.ts`**
    - Update `itemStateMeta` so `DRAFT` applies only to `syncStatus === "draft"` (or `DRAFT_ISSUE`); `pending_create` renders `OPEN`/`CLOSED`.
    - Update `renderItemRefLink` to use `formatItemTitle` / updated `formatItemNum`.
    - Update `markdown-view.ts` `#local:` chip prefix from `@Draft:` → `@Local:` (and update `markdown-view.test.ts`).
11. **`src/components/detail-form.component.ts` & `.css`**
    - Render Draft header (`.state-pill[data-state="DRAFT"]`, quiet save status, `×` close/suspend button, mobile `← Back`) vs Edit header (`Edit Item`).
    - Render unified footer (`Discard` on left when materialized or editing; `Create` / `Update` on right).
    - Defer image uploads via `ws.attachImage(file, { deferUpload: mode === "draft" })`.
    - Replace `ws.createLabel` with local `draft.labels` + `sessionCustomLabels$`.
    - Pass `excludeLocalId: s.localId ?? undefined` to `ws.findDuplicates`.
    - Call `ui.flushDraft()` on `#d-title` blur; pass `{ immediate: true }` on label/field discrete toggles.
    - Focus `#d-title` only when `sessionStart$` was triggered with focus intent (not during `MasterTable` arrow-key browsing).
12. **`src/components/detail-reader.component.ts`**
    - Return `nothing` when `item?.syncStatus === "draft"` (prevents 1-frame reader flash on draft load).
    - Update loading/missing copy for `local:` refs to `"Loading local item…"` / `"Local item not found on this device."`.
    - Display human-readable sync badge (`Pending` for `pending_create` / `pending_update`).
13. **`src/components/master-table.component.ts` & `.css`**
    - Accept `selectedLocalId$: ui.selectedLocalId$` (drop `isDetailReadMode$`).
    - Style `tr[data-sync="draft"]` and `.is-untitled` title fallback (`Untitled draft`).
    - Format `#` cell: `draft` for drafts, `local*` / `local×` for unnumbered `pending_create` / `error`.
14. **`src/components/omnibox.component.ts`, `src/components/settings-dialog.component.ts`, `src/app.component.ts`**
    - `Omnibox`: pass `{ includeDrafts: true }` to `searchFts`, display `DRAFT` tag and `"Untitled draft"` fallback.
    - `SettingsDialog`: show `(N drafts)` in local summary and destructive confirmation messages; keep `Push` gated on `unsyncedItems` (non-drafts) only.
    - `AppComponent`: wire updated props between `ui`, `MasterTable`, `Omnibox`, and remove `PreviewDialogComponent`.

---

## 9. Verification Plan

### Automated Tests (`npm run check`)

1. **`src/db/db.test.ts`:**
   - `saveLocalDraft` upsert + verbatim empty title + `WHERE sync_status = 'draft'` protection against overwriting published items.
   - `publishLocalDraft` atomic transition (`draft` → `pending_create`), populating `item_links`, queueing missing labels + deferred `local_only` media + `CREATE_ITEM` with correct `depends_on_id`.
   - `discardLocalDraft` deletes draft rows and returns only unreferenced `local_only` media filenames (preserving media referenced by another draft, item, or comment).
   - `searchItemsFts` excludes drafts by default (`#` completion safety) and includes/ranks drafts when `{ includeDrafts: true }`.
   - `getBacklinks` excludes drafts; `findPotentialDuplicates` matches other drafts while excluding `excludeLocalId`; `getSyncBindingState` separates `draftItems` from `unsyncedItems` and `totalItems`.
2. **`src/sync/sync.test.ts`:**
   - `drainOutbox` ignores drafts completely; `pullColdStreaming` and `pullWarmDelta` never modify or prune drafts.
   - `rehomeLocalForRemote` remaps draft fields to target project while keeping `sync_status = 'draft'` with zero `CREATE_ITEM` / `CREATE_LABEL` / draft-only `UPLOAD_MEDIA` jobs.
   - `applyResolvedLocalRefPropagation` rewrites `#local:<pendingId>` inside a draft's body to `#N` without flipping `sync_status`.
3. **`src/state/ui-store.test.ts`:**
   - Blank `"New item…"` + `Escape` leaves 0 drafts in DB and restores prior URL/item.
   - Typing first character materializes draft, keeps `session.id` stable, pushes `?item=local:<uuid>`, and autosaves.
   - Starting a second draft in parallel suspends & persists Draft 1; both appear pinned in `All` and are excluded from filtered GitHub Project views.
   - Navigating away (selecting another item, clicking duplicate, `Escape`, `popstate` Back/Forward, simulated page reload on `?item=local:<uuid>`) preserves and resumes drafts cleanly.
   - Reverting a new draft to empty auto-prunes on suspend (not mid-typing).
   - `commitForm` publishes draft in-place (`local:<uuid>` → `pending_create` → `#N` promotion with 1 history entry); `discardForm` deletes active drafts cleanly (cleaning URL via `replace`) and exits edit mode back to reader.
   - Existing-item `startEdit` → `cancelForm` remains unchanged and ephemeral.
4. **`src/components/markdown-view.test.ts`:** Update `@Draft:` expectation to `@Local:`.

### Manual Verification Checklist

- Paste screenshot into draft → verify Topbar stays `"Synced"` and Settings Outbox stays `0` → discard draft → verify OPFS blob deleted and zero GitHub API calls made.
- Create 2 drafts in parallel, refresh browser on Draft 2 → confirm Draft 2 reopens in `DetailForm` with content intact and Draft 1 visible in table & `Drafts (2)` tab.
- Switch directly from Draft 1 → Draft 2 and press `Cmd+Z` in Body → verify Draft 1 text does not appear.
- Test desktop + mobile (`<= 768px`) suspend (`← Back` / `×` / `Esc`), `Drafts` tab bulk discard, and Demo mode (`?demo=true`).

---

## 10. Finalized Design Decisions

1. **Drafts only in `All`:** Drafts pin at the top of `All` (and in Omnibox search/Recent) and are excluded from filtered GitHub Project views. No extra `Drafts` tab.
2. **One-click discard:** Clicking `Discard` in `DetailForm` deletes the draft immediately with no confirmation prompt.
3. **No `beforeunload` prompting:** Keep lifecycle persistence simple with debounced autosave + immediate flush on discrete edits, blur, navigation, `popstate`, `visibilitychange`, and `pagehide`.
