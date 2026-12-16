import { firstValueFrom } from "rxjs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createLocalItem, saveLocalDraft } from "../db/mutations";
import { createNodeSqliteDb } from "../db/node-db";
import type { DatabasePort } from "../db/port";
import { getItemByLocalId } from "../db/queries";
import { itemRefFromItem } from "../domain/item";
import { createMemoryMediaStore } from "../media/opfs-store";
import { createUiStore } from "./ui-store";
import { createWorkspaceStore } from "./workspace-store";

const tick = (ms = 20) => new Promise<void>((r) => setTimeout(r, ms));
const flushMicrotasks = () => Promise.resolve();

function installMockBrowserUrl(initialSearch = "", pathname = "/upstream/") {
  const stack = [`${pathname}${initialSearch}`];
  let idx = 0;
  const target = new EventTarget();
  const cur = () => new URL(stack[idx], "http://local");

  vi.stubGlobal("location", {
    get pathname() {
      return cur().pathname;
    },
    get search() {
      return cur().search;
    },
    get hash() {
      return cur().hash;
    },
  });
  vi.stubGlobal("history", {
    pushState(_s: unknown, _t: string, url: string) {
      stack.splice(idx + 1, stack.length - idx - 1, url);
      idx = stack.length - 1;
    },
    replaceState(_s: unknown, _t: string, url: string) {
      stack[idx] = url;
    },
  });
  vi.stubGlobal("window", {
    addEventListener: target.addEventListener.bind(target),
    removeEventListener: target.removeEventListener.bind(target),
    matchMedia: () => ({ matches: false }),
  });

  return {
    history: stack,
    get search() {
      return cur().search;
    },
    back() {
      if (idx > 0) {
        idx -= 1;
        target.dispatchEvent(new Event("popstate"));
      }
    },
  };
}

describe("UiStore URL-backed navigation and state transitions", () => {
  let db: DatabasePort;

  afterEach(async () => {
    await flushMicrotasks();
    vi.unstubAllGlobals();
    if (db) await db.close();
  });

  it("starts closed on bare /, manages push vs replace navigation, edit isolation, and close persistence", async () => {
    const env = installMockBrowserUrl("");
    db = createNodeSqliteDb();
    const first = await createLocalItem(db, { title: "First", body: "", state: "OPEN", labels: [], fields: {} });
    const second = await createLocalItem(db, { title: "Second", body: "", state: "OPEN", labels: [], fields: {} });

    const ws = createWorkspaceStore({ db, mediaStore: createMemoryMediaStore() });
    const ui = createUiStore(ws);
    const sub = ui.lifecycleEffect$.subscribe();

    try {
      await tick();

      // Bare / starts closed with no auto-select
      expect(await firstValueFrom(ui.isDetailOpen$)).toBe(false);
      expect(await firstValueFrom(ui.selectedItemRef$)).toBeNull();
      expect(env.search).toBe("");
      expect(env.history).toHaveLength(1);

      // Explicit select pushes to history
      const firstRef = itemRefFromItem(first);
      const secondRef = itemRefFromItem(second);
      ui.selectItem(firstRef);
      await flushMicrotasks();
      expect(await firstValueFrom(ui.isDetailOpen$)).toBe(true);
      expect(await firstValueFrom(ui.selectedLocalId$)).toBe(first.localId);
      expect(env.history).toHaveLength(2);

      // j/k stepping uses replace (zero extra history entries)
      ui.stepSelection(1);
      await flushMicrotasks();
      expect(await firstValueFrom(ui.selectedLocalId$)).toBe(second.localId);
      expect(env.history).toHaveLength(2);

      // Edit -> UpdateDraft -> Cancel performs zero history writes and preserves item URL
      const historyBeforeEdit = [...env.history];
      const item = await firstValueFrom(ui.selectedItem$);
      ui.startEdit(item!);
      expect(await firstValueFrom(ui.isDetailReadMode$)).toBe(false);
      ui.updateDraft((d) => ({ ...d, title: "Unsaved Title" }));
      ui.cancelForm();
      await flushMicrotasks();
      expect(await firstValueFrom(ui.isDetailReadMode$)).toBe(true);
      expect(await firstValueFrom(ui.selectedItemRef$)).toBe(secondRef);
      expect(env.history).toEqual(historyBeforeEdit);

      // Closing detail pushes / and stays closed when new items arrive
      ui.closeDetail();
      await flushMicrotasks();
      expect(await firstValueFrom(ui.isDetailOpen$)).toBe(false);
      expect(env.search).toBe("");
      await createLocalItem(db, { title: "Third", body: "", state: "OPEN", labels: [], fields: {} });
      await tick();
      expect(await firstValueFrom(ui.isDetailOpen$)).toBe(false);

      // Dialog visibility remains declarative and off-URL
      expect(await firstValueFrom(ui.activeDialog$)).toBeNull();
      ui.openDialog("settings");
      expect(await firstValueFrom(ui.activeDialog$)).toBe("settings");
      ui.closeDialog();
      expect(await firstValueFrom(ui.activeDialog$)).toBeNull();
    } finally {
      sub.unsubscribe();
      ws.dispose();
    }
  });

  it("hydrates deep links synchronously, falls back on unknown views, promotes local drafts, and handles popstate", async () => {
    const env = installMockBrowserUrl("?view=99&item=66");
    db = createNodeSqliteDb();
    await db.execBatch(
      ["project_views"],
      [
        {
          sql: "INSERT INTO project_views (id, number, name, layout, filter, visible_field_ids_json) VALUES (?, ?, ?, ?, ?, ?)",
          params: ["V_2", 2, "Research", "TABLE_LAYOUT", "", "[]"],
        },
      ],
    );
    const synced = await createLocalItem(db, { title: "Synced Issue", body: "", state: "OPEN", labels: [], fields: {} });
    await db.execBatch(["items"], [{ sql: "UPDATE items SET issue_number = 66, sync_status = 'synced' WHERE local_id = ?", params: [synced.localId] }]);
    const archived = await createLocalItem(db, { title: "Archived Issue", body: "", state: "CLOSED", labels: [], fields: {} });
    await db.execBatch(
      ["items"],
      [{ sql: "UPDATE items SET issue_number = 12, is_archived = 1, sync_status = 'synced' WHERE local_id = ?", params: [archived.localId] }],
    );

    const ws = createWorkspaceStore({ db, mediaStore: createMemoryMediaStore() });
    const ui = createUiStore(ws);

    // Synchronous hydration before lifecycleEffect$ / SQLite emits
    expect(await firstValueFrom(ui.selectedItemRef$)).toBe("66");

    const sub = ui.lifecycleEffect$.subscribe();
    try {
      await tick();
      // Unknown ?view=99 gracefully falls back to All (null) without needing background cleanup timers
      expect(await firstValueFrom(ui.activeView$)).toBeNull();
      expect(await firstValueFrom(ui.selectedItemRef$)).toBe("66");
      expect(await firstValueFrom(ui.selectedLocalId$)).toBe(synced.localId);
      expect(env.history).toHaveLength(1);

      // Select View 2 overwrites stale view=99 cleanly; create local draft and promote when issue_number arrives
      ui.selectView(2);
      await flushMicrotasks();
      expect((await firstValueFrom(ui.activeView$))?.number).toBe(2);
      expect(env.search).toBe("?view=2&item=66");
      const histLenBeforeCreate = env.history.length;

      ui.startCreate("Offline Draft");
      await ui.commitForm();
      await flushMicrotasks();
      const draftRef = await firstValueFrom(ui.selectedItemRef$);
      expect(draftRef?.startsWith("local:")).toBe(true);
      expect(env.history).toHaveLength(histLenBeforeCreate + 1);
      const draftLocalId = draftRef!.slice(6);

      // Simulate outbox assigning issue_number = 67 -> promotes via replace (no extra history entry)
      await db.execBatch(["items"], [{ sql: "UPDATE items SET issue_number = 67, sync_status = 'synced' WHERE local_id = ?", params: [draftLocalId] }]);
      await tick();
      expect(await firstValueFrom(ui.selectedItemRef$)).toBe("67");
      expect(env.search).toBe("?view=2&item=67");
      expect(env.history).toHaveLength(histLenBeforeCreate + 1);

      // Multi-param resetFilters jump coalesces into 1 history entry; archived #12 resolves via DB fallback
      const lenBeforeJump = env.history.length;
      await ui.jumpToItem("12");
      await tick();
      expect(await firstValueFrom(ui.activeView$)).toBeNull();
      expect(await firstValueFrom(ui.selectedItemRef$)).toBe("12");
      expect((await firstValueFrom(ui.selectedItem$))?.isArchived).toBe(true);
      expect(env.history).toHaveLength(lenBeforeJump + 1);

      // Nonexistent prose #9999 jump is ignored
      await ui.jumpToItem("9999");
      await flushMicrotasks();
      expect(await firstValueFrom(ui.selectedItemRef$)).toBe("12");

      // Edit mode exits cleanly on browser Back and restores both view=2 and item=67
      const curItem = await firstValueFrom(ui.selectedItem$);
      ui.startEdit(curItem!);
      expect(await firstValueFrom(ui.isDetailReadMode$)).toBe(false);
      env.back();
      expect(await firstValueFrom(ui.isDetailReadMode$)).toBe(true);
      expect((await firstValueFrom(ui.activeView$))?.number).toBe(2);
      expect(await firstValueFrom(ui.selectedItemRef$)).toBe("67");
    } finally {
      sub.unsubscribe();
      ws.dispose();
    }
  });

  it("preserves missing ?item=999 without redirecting, allows immediate override, and resets on workspaceChanged while preserving demo", async () => {
    const env = installMockBrowserUrl("?demo=true&item=999");
    db = createNodeSqliteDb();
    const existing = await createLocalItem(db, { title: "Real Item", body: "", state: "OPEN", labels: [], fields: {} });
    await db.execBatch(["items"], [{ sql: "UPDATE items SET issue_number = 10, sync_status = 'synced' WHERE local_id = ?", params: [existing.localId] }]);

    const ws = createWorkspaceStore({ db, mediaStore: createMemoryMediaStore() });
    const ui = createUiStore(ws);
    const sub = ui.lifecycleEffect$.subscribe();

    try {
      await tick();

      // Missing item=999 stays in URL (no auto-redirect to #10)
      expect(await firstValueFrom(ui.selectedItemRef$)).toBe("999");
      expect(await firstValueFrom(ui.selectedItem$)).toBeNull();
      expect(env.search).toBe("?demo=true&item=999");

      // Selecting #10 overrides immediately
      ui.selectItem("10");
      await flushMicrotasks();
      expect(await firstValueFrom(ui.selectedLocalId$)).toBe(existing.localId);
      expect(env.search).toBe("?demo=true&item=10");

      // Destructive workspace wipe resets view/item via replace while preserving foreign demo=true
      const lenBeforeWipe = env.history.length;
      await ws.wipeLocalDatabase();
      await tick();
      expect(await firstValueFrom(ui.selectedItemRef$)).toBeNull();
      expect(env.search).toBe("?demo=true");
      expect(env.history).toHaveLength(lenBeforeWipe);
    } finally {
      sub.unsubscribe();
      ws.dispose();
    }
  });

  it("supports multi-select primary field filtering and clear/reset", async () => {
    db = createNodeSqliteDb();
    await db.execBatch(
      ["project_fields"],
      [
        {
          sql: "INSERT INTO project_fields (id, name, data_type, options_json) VALUES (?, ?, ?, ?)",
          params: [
            "F_STATUS",
            "Status",
            "SINGLE_SELECT",
            JSON.stringify([
              { id: "O_1", name: "Todo", color: "GREEN" },
              { id: "O_2", name: "In Progress", color: "BLUE" },
              { id: "O_3", name: "Done", color: "PURPLE" },
            ]),
          ],
        },
      ],
    );

    const todo = await createLocalItem(db, { title: "Todo Item", body: "", state: "OPEN", labels: [], fields: { F_STATUS: "Todo" } });
    const prog = await createLocalItem(db, { title: "Progress Item", body: "", state: "OPEN", labels: [], fields: { F_STATUS: "In Progress" } });
    const done = await createLocalItem(db, { title: "Done Item", body: "", state: "OPEN", labels: [], fields: { F_STATUS: "Done" } });

    const ws = createWorkspaceStore({ db, mediaStore: createMemoryMediaStore() });
    const ui = createUiStore(ws);
    const sub = ui.lifecycleEffect$.subscribe();

    try {
      await tick();
      expect((await firstValueFrom(ui.list$)).totalCount).toBe(3);

      // Single selection
      ui.togglePrimaryFilter("Todo");
      expect((await firstValueFrom(ui.list$)).items.map((i) => i.localId)).toEqual([todo.localId]);

      // Multi-selection (OR across selected statuses)
      ui.togglePrimaryFilter("In Progress");
      const twoIds = (await firstValueFrom(ui.list$)).items.map((i) => i.localId);
      expect(twoIds).toHaveLength(2);
      expect(twoIds).toEqual(expect.arrayContaining([todo.localId, prog.localId]));

      // Toggle one off
      ui.togglePrimaryFilter("Todo");
      expect((await firstValueFrom(ui.list$)).items.map((i) => i.localId)).toEqual([prog.localId]);

      // Clear resets to All
      ui.clearPrimaryFilter();
      expect((await firstValueFrom(ui.list$)).totalCount).toBe(3);

      // Selecting an item with resetFilters clears multi-select filter and optionally focuses detail pane
      let detailFocused = false;
      const fakeEditBtn = {
        getClientRects: () => [{}],
        focus: () => {
          detailFocused = true;
        },
      };
      vi.stubGlobal("document", {
        documentElement: { dataset: {} },
        getElementById: (id: string) => (id === "detail-pane" ? { querySelectorAll: () => [fakeEditBtn] } : null),
        addEventListener: () => {},
        removeEventListener: () => {},
      });
      ui.togglePrimaryFilter("Done");
      expect((await firstValueFrom(ui.list$)).items.map((i) => i.localId)).toEqual([done.localId]);
      ui.selectItem(itemRefFromItem(todo), { resetFilters: true, focusDetail: true });
      await flushMicrotasks();
      expect((await firstValueFrom(ui.primaryFilterValues$)).size).toBe(0);
      expect((await firstValueFrom(ui.list$)).totalCount).toBe(3);
      expect(detailFocused).toBe(true);
    } finally {
      sub.unsubscribe();
      ws.dispose();
    }
  });

  it("persists human-readable sort in URL, carries sort across views, ignores unknown fields, and resets on workspace change", async () => {
    const env = installMockBrowserUrl("?sort=status.asc");
    db = createNodeSqliteDb();
    await db.execBatch(
      ["project_fields", "project_views"],
      [
        {
          sql: "INSERT INTO project_fields (id, name, data_type, options_json) VALUES (?, ?, ?, ?)",
          params: [
            "F_STATUS",
            "Status",
            "SINGLE_SELECT",
            JSON.stringify([
              { id: "O_1", name: "Todo", color: "GREEN" },
              { id: "O_2", name: "Done", color: "PURPLE" },
            ]),
          ],
        },
        {
          sql: "INSERT INTO project_views (id, number, name, layout, filter, visible_field_ids_json) VALUES (?, ?, ?, ?, ?, ?)",
          params: ["V_1", 1, "All Items", "TABLE_LAYOUT", "", "[]"],
        },
      ],
    );

    const done = await createLocalItem(db, { title: "Done Item", body: "", state: "OPEN", labels: [], fields: { F_STATUS: "Done" } });
    const todo = await createLocalItem(db, { title: "Todo Item", body: "", state: "OPEN", labels: [], fields: { F_STATUS: "Todo" } });

    const ws = createWorkspaceStore({ db, mediaStore: createMemoryMediaStore() });
    const ui = createUiStore(ws);
    const sub = ui.lifecycleEffect$.subscribe();

    try {
      await tick();

      // Hydrates ?sort=status.asc synchronously and sorts Todo before Done
      expect(await firstValueFrom(ui.sort$)).toEqual({ key: "status", dir: "asc" });
      expect((await firstValueFrom(ui.list$)).items.map((i) => i.localId)).toEqual([todo.localId, done.localId]);

      // Switching views carries sort across views
      ui.selectView(1);
      await flushMicrotasks();
      expect(env.search).toBe("?sort=status.asc&view=1");
      expect(await firstValueFrom(ui.sort$)).toEqual({ key: "status", dir: "asc" });

      // Toggling cycles asc -> desc -> null using replaceState (no extra history entries)
      const histLen = env.history.length;
      ui.toggleSort("status", "asc");
      await flushMicrotasks();
      expect(env.search).toBe("?sort=status.desc&view=1");
      expect((await firstValueFrom(ui.list$)).items.map((i) => i.localId)).toEqual([done.localId, todo.localId]);
      expect(env.history).toHaveLength(histLen);

      ui.toggleSort("status", "asc");
      await flushMicrotasks();
      expect(env.search).toBe("?view=1");
      expect(await firstValueFrom(ui.sort$)).toBeNull();

      // Unknown field sort is gracefully ignored at read time and resets cleanly on destructive workspace wipe
      ui.toggleSort("bogus-field", "asc");
      await flushMicrotasks();
      expect(env.search).toBe("?view=1&sort=bogus-field.asc");
      expect((await firstValueFrom(ui.list$)).totalCount).toBe(2);

      await ws.wipeLocalDatabase();
      await tick();
      expect(await firstValueFrom(ui.sort$)).toBeNull();
      expect(env.search).toBe("");
    } finally {
      sub.unsubscribe();
      ws.dispose();
    }
  });

  it("supports blank-to-draft materialization, parallel drafts, All-only visibility, suspend/resume, reload, and one-click discard", async () => {
    const env = installMockBrowserUrl("");
    db = createNodeSqliteDb();
    await db.execBatch(
      ["project_fields", "project_views"],
      [
        {
          sql: "INSERT INTO project_fields (id, name, data_type, options_json) VALUES (?, ?, ?, ?)",
          params: [
            "F_CAT",
            "Category",
            "SINGLE_SELECT",
            JSON.stringify([
              { id: "O_TOOLS", name: "Tools", color: "BLUE" },
              { id: "O_PAPER", name: "Paper", color: "GREEN" },
            ]),
          ],
        },
        {
          sql: "INSERT INTO project_views (id, number, name, layout, filter, visible_field_ids_json) VALUES (?, ?, ?, ?, ?, ?)",
          params: ["V_TOOLS", 2, "Tools", "TABLE_LAYOUT", "category:Tools", "[]"],
        },
      ],
    );
    const existing = await createLocalItem(db, { title: "Existing Tool", body: "", state: "OPEN", labels: [], fields: { F_CAT: "Tools" } });
    await db.execBatch(["items"], [{ sql: "UPDATE items SET issue_number = 5, sync_status = 'synced' WHERE local_id = ?", params: [existing.localId] }]);

    const ws = createWorkspaceStore({ db, mediaStore: createMemoryMediaStore() });
    const ui = createUiStore(ws);
    const sub = ui.lifecycleEffect$.subscribe();

    try {
      await tick();

      // 1. Blank New item in Tools view does NOT materialize until content is entered; closing leaves 0 drafts
      ui.selectView(2);
      await flushMicrotasks();
      ui.startCreate("");
      const blankSession = await firstValueFrom(ui.formSession$);
      expect(blankSession?.mode).toBe("draft");
      expect(blankSession?.localId).toBeNull();
      expect(blankSession?.draft.fields).toEqual({ F_CAT: "Tools" });
      expect(await firstValueFrom(ui.selectedLocalId$)).toBeNull();
      ui.closeDetail();
      await tick();
      expect((await firstValueFrom(ws.allItems$)).filter((i) => i.syncStatus === "draft")).toHaveLength(0);

      // 2. Typing content materializes draft keeping the same session.id and pushing ?item=local:<id>
      ui.startCreate("");
      const initialId = (await firstValueFrom(ui.formSession$))!.id;
      ui.updateDraft((d) => ({ ...d, title: "Draft One" }));
      await flushMicrotasks();
      const matSession = (await firstValueFrom(ui.formSession$))!;
      expect(matSession.id).toBe(initialId);
      expect(matSession.localId).toBeTruthy();
      const draft1Id = matSession.localId!;
      expect(env.search).toBe(`?view=2&item=local%3A${draft1Id}`);
      await tick();
      expect((await getItemByLocalId(db, draft1Id))?.title).toBe("Draft One");

      // 3. Starting a second draft in parallel suspends & persists Draft 1
      ui.updateDraft((d) => ({ ...d, body: "Draft 1 body before switching" }));
      ui.startCreate("Draft Two");
      await tick();
      const draft2Id = (await firstValueFrom(ui.formSession$))!.localId!;
      expect(draft2Id).not.toBe(draft1Id);
      expect((await getItemByLocalId(db, draft1Id))?.body).toBe("Draft 1 body before switching");
      expect((await getItemByLocalId(db, draft2Id))?.title).toBe("Draft Two");

      // 4. Drafts appear ONLY in All (pinned above sorted items) and are excluded from GitHub views & viewCounts
      const counts = await firstValueFrom(ui.viewCounts$);
      expect(counts.get(null)).toBe(3); // 1 synced + 2 drafts
      expect(counts.get(2)).toBe(1); // Tools view excludes both drafts even though both have F_CAT: Tools!
      expect((await firstValueFrom(ui.list$)).items.map((i) => i.localId)).toEqual([existing.localId]);

      ui.selectView(null);
      ui.toggleSort("title", "asc");
      await flushMicrotasks();
      const allSorted = (await firstValueFrom(ui.list$)).items;
      expect(allSorted.slice(0, 2).every((i) => i.syncStatus === "draft")).toBe(true);
      expect(allSorted[2].localId).toBe(existing.localId);

      // 5. Navigating away to #5 preserves Draft 2; browser Back resumes Draft 2 directly in DetailForm
      ui.updateDraft((d) => ({ ...d, body: "Autosaved on nav away" }));
      ui.selectItem("5");
      await tick();
      expect(await firstValueFrom(ui.isDetailReadMode$)).toBe(true);
      expect((await getItemByLocalId(db, draft2Id))?.body).toBe("Autosaved on nav away");

      env.back();
      await tick();
      const resumed = await firstValueFrom(ui.formSession$);
      expect(resumed?.mode).toBe("draft");
      expect(resumed?.localId).toBe(draft2Id);
      expect(resumed?.draft.body).toBe("Autosaved on nav away");

      // 6. One-click discard removes active Draft 2 cleanly and also handles Edit mode discard back to reader
      await ui.discardForm();
      await tick();
      expect(await getItemByLocalId(db, draft2Id)).toBeNull();
      expect(await firstValueFrom(ui.formSession$)).toBeNull();
      expect(await firstValueFrom(ui.selectedItemRef$)).toBeNull();
      expect(await getItemByLocalId(db, draft1Id)).not.toBeNull();

      ui.selectItem("5");
      await tick();
      const item5 = await firstValueFrom(ui.selectedItem$);
      ui.startEdit(item5!);
      expect((await firstValueFrom(ui.formSession$))?.mode).toBe("edit");
      await ui.discardForm();
      expect(await firstValueFrom(ui.formSession$)).toBeNull();
      expect(await firstValueFrom(ui.isDetailReadMode$)).toBe(true);
      expect(await firstValueFrom(ui.selectedItemRef$)).toBe("5");

      // 7. Reverting a newly materialized draft back to empty auto-prunes on close
      ui.startCreate("");
      ui.updateDraft((d) => ({ ...d, title: "Temp" }));
      const tempId = (await firstValueFrom(ui.formSession$))!.localId!;
      await tick();
      expect(await getItemByLocalId(db, tempId)).not.toBeNull();
      ui.updateDraft((d) => ({ ...d, title: "" }));
      ui.closeDetail();
      await tick();
      expect(await getItemByLocalId(db, tempId)).toBeNull();
    } finally {
      sub.unsubscribe();
      ws.dispose();
    }
  });

  it("resumes a persisted draft directly in DetailForm after cold reload on ?item=local:<id>", async () => {
    db = createNodeSqliteDb();
    await saveLocalDraft(db, "reload-draft-1", { title: "Survived Reload", body: "Important notes", state: "OPEN", labels: [], fields: {} });
    installMockBrowserUrl("?item=local:reload-draft-1");

    const ws = createWorkspaceStore({ db, mediaStore: createMemoryMediaStore() });
    const ui = createUiStore(ws);
    const sub = ui.lifecycleEffect$.subscribe();

    try {
      await tick();
      const session = await firstValueFrom(ui.formSession$);
      expect(session?.mode).toBe("draft");
      expect(session?.localId).toBe("reload-draft-1");
      expect(session?.draft.title).toBe("Survived Reload");
      expect(session?.draft.body).toBe("Important notes");
      expect(await firstValueFrom(ui.isDetailReadMode$)).toBe(false);
    } finally {
      sub.unsubscribe();
      ws.dispose();
    }
  });
});
