import { afterEach, describe, expect, it } from "vitest";
import { createLocalComment, discardLocalComment, getCommentsForItem, retryFailedComment } from "../db/comments";
import { createLocalItem, resolveItemConflict, retryFailedItem, revertItemToServerState, saveLocalDraft, updateLocalItem } from "../db/mutations";
import { createNodeSqliteDb } from "../db/node-db";
import type { DatabasePort } from "../db/port";
import { getItemByLocalId, getOutboxJobs, getProjectViews, getSyncBindingState, queryAllItems } from "../db/queries";
import { fieldKey, type ItemDraft, type ItemSnapshot, type LabelRecord, type ProjectFieldRecord, type ProjectViewRecord } from "../domain/item";
import { GitHubApiError, type BootstrapData, type GitHubGateway, type RemoteComment, type RemoteMappedItem } from "../github/types";
import { createMemoryMediaStore } from "../media/opfs-store";
import { saveLocalMedia } from "../media/resolver";
import { isSameRemote } from "../state/config";
import { COMMENT_SWR_TTL_MS, isCommentsStale, pullIssueComments } from "./comments";
import { createSyncEngine } from "./engine";
import { threeWayMerge } from "../domain/merge";
import { drainOutbox } from "./outbox";
import { formatWarmDeltaQuery } from "./pull";
import { clearRemoteProjectItems, rehomeLocalForRemote } from "./rehome";

interface FakeGitHubState {
  items: RemoteMappedItem[];
  commentsByIssueId: Map<string, RemoteComment[]>;
  commentPageSize: number;
  labels: LabelRecord[];
  fields: ProjectFieldRecord[];
  views: ProjectViewRecord[];
  uploadedMedia: Map<string, string>;
  nextIssueNumber: number;
  nextCommentId: number;
  calls: string[];
  failOnceOn?: string;
  failAfterCommitOnceOn?: string;
  permanentFailOn?: string;
}

function makeDraft(overrides: Partial<ItemDraft> = {}): ItemDraft {
  return {
    title: "",
    body: "",
    state: "OPEN",
    labels: [],
    fields: {},
    ...overrides,
  };
}

function createFakeGitHub(initialItems: RemoteMappedItem[] = []): { gateway: GitHubGateway; state: FakeGitHubState } {
  const state: FakeGitHubState = {
    items: structuredClone(initialItems),
    commentsByIssueId: new Map(),
    commentPageSize: 100,
    labels: [
      { id: "LA_Idea", name: "Idea", color: "ffffff", description: "" },
      { id: "LA_UROP", name: "UROP", color: "ffffff", description: "" },
      { id: "LA_Tech", name: "Tech", color: "ffffff", description: "" },
      { id: "LA_Paper", name: "Paper", color: "ffffff", description: "" },
      { id: "LA_Research", name: "Research", color: "ffffff", description: "" },
    ],
    fields: [
      {
        id: "F_STATUS",
        name: "Status",
        dataType: "SINGLE_SELECT",
        options: [
          { id: "OPT_TODO", name: "Todo" },
          { id: "OPT_REF", name: "Reference" },
          { id: "OPT_DONE", name: "Done" },
        ],
      },
      {
        id: "F_SIZE",
        name: "Size",
        dataType: "SINGLE_SELECT",
        options: [
          { id: "OPT_S", name: "S" },
          { id: "OPT_M", name: "M" },
          { id: "OPT_L", name: "L" },
        ],
      },
      {
        id: "F_DOMAINS",
        name: "Domains",
        dataType: "MULTI_SELECT",
        options: [
          { id: "DOM_ART", name: "Art" },
          { id: "DOM_AI", name: "GenAI" },
          { id: "DOM_FAB", name: "Fab" },
        ],
      },
      { id: "F_SCORE", name: "Score", dataType: "NUMBER", options: [] },
      { id: "F_LINK", name: "Link", dataType: "TEXT", options: [] },
      { id: "F_DUE", name: "Due Date", dataType: "DATE", options: [] },
      {
        id: "F_SPRINT",
        name: "Sprint",
        dataType: "ITERATION",
        options: [
          { id: "IT_1", name: "Sprint 1", description: "2026-12-01" },
          { id: "IT_2", name: "Sprint 2", description: "2026-12-15" },
        ],
      },
    ],
    views: [
      { id: "V_1", number: 1, name: "Kanban", layout: "BOARD_LAYOUT", filter: "", visibleFieldIds: ["F_STATUS", "F_SIZE"] },
      { id: "V_2", number: 2, name: " Research", layout: "TABLE_LAYOUT", filter: "label:Research", visibleFieldIds: ["F_STATUS", "F_LINK"] },
      { id: "V_3", number: 3, name: "UROP", layout: "TABLE_LAYOUT", filter: "label:UROP", visibleFieldIds: ["F_STATUS", "F_SIZE", "F_DOMAINS"] },
    ],
    uploadedMedia: new Map(),
    nextIssueNumber: 500,
    nextCommentId: 100,
    calls: [],
  };

  function maybeFail(op: string): void {
    if (state.failOnceOn === op) {
      state.failOnceOn = undefined;
      throw new GitHubApiError(`Simulated transient failure on ${op}`, { status: 503, transient: true });
    }
    if (state.permanentFailOn === op) {
      throw new GitHubApiError(`Simulated permanent 422 on ${op}`, { status: 422, transient: false });
    }
  }

  const gateway: GitHubGateway = {
    config: { token: "test-token", owner: "chuanqisun", repo: "paper-db-dev", projectNumber: 9 },

    async bootstrap(): Promise<BootstrapData> {
      state.calls.push("bootstrap");
      maybeFail("bootstrap");
      return {
        viewer: { id: "U_1", login: "chuanqisun", name: "Sun" },
        rateLimit: { cost: 1, remaining: 4999, resetAt: "2026-12-12T04:00:00Z" },
        oauthScopes: "project, repo",
        repository: {
          id: "REPO_DEV",
          name: "paper-db-dev",
          nameWithOwner: "chuanqisun/paper-db-dev",
          url: "https://github.com/chuanqisun/paper-db-dev",
          isPrivate: true,
          isArchived: false,
          hasIssuesEnabled: true,
          viewerPermission: "ADMIN",
          defaultBranch: "main",
          labels: [...state.labels],
        },
        project: {
          id: "PROJ_9",
          number: 9,
          title: "Kanban [DEV]",
          url: "https://github.com/users/chuanqisun/projects/9",
          public: false,
          closed: false,
          viewerCanUpdate: true,
          totalItems: state.items.length,
          fields: [...state.fields],
          views: [...state.views],
        },
      };
    },

    async fetchColdItemsPage(after) {
      state.calls.push(`cold:${after ?? "0"}`);
      const pageSize = 2;
      const start = after ? Number(after) : 0;
      const slice = state.items.slice(start, start + pageSize);
      const next = start + pageSize;
      return {
        items: structuredClone(slice),
        totalCount: state.items.length,
        hasNextPage: next < state.items.length,
        endCursor: next < state.items.length ? String(next) : null,
        rateLimit: { cost: 2, remaining: 4990, resetAt: "2026-12-12T04:00:00Z" },
      };
    },

    async fetchWarmDeltaPage(deltaQuery, _after) {
      state.calls.push(`warm:${deltaQuery}`);
      return {
        allTotalCount: state.items.length,
        items: structuredClone(state.items),
        hasNextPage: false,
        endCursor: null,
        rateLimit: { cost: 1, remaining: 4989, resetAt: "2026-12-12T04:00:00Z" },
      };
    },

    async fetchProjectItemIdsPage() {
      state.calls.push("ids");
      return {
        ids: state.items.map((i) => i.projectItemId),
        openIssueIds: state.items.filter((i) => i.issueId && i.snapshot.state === "OPEN").map((i) => i.issueId!),
        hasNextPage: false,
        endCursor: null,
        rateLimit: { cost: 1, remaining: 4988, resetAt: "2026-12-12T04:00:00Z" },
      };
    },

    async fetchSingleProjectItem(projectItemId) {
      state.calls.push(`single:${projectItemId}`);
      maybeFail("fetchSingleProjectItem");
      const found = state.items.find((i) => i.projectItemId === projectItemId) ?? null;
      return {
        item: found ? structuredClone(found) : null,
        rateLimit: { cost: 1, remaining: 4987, resetAt: "2026-12-12T04:00:00Z" },
      };
    },

    async fetchRecentRepoIssues() {
      state.calls.push("recentIssues");
      return [];
    },

    async fetchIssueCommentsPage(issueId, after, signal) {
      if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
      state.calls.push(`comments:${issueId}:${after ?? "0"}`);
      maybeFail("fetchIssueCommentsPage");
      const item = state.items.find((i) => i.issueId === issueId);
      if (!item) {
        return {
          exists: false,
          isLocked: false,
          comments: [],
          totalCount: 0,
          hasNextPage: false,
          endCursor: null,
          rateLimit: { cost: 1, remaining: 4985, resetAt: "2026-12-12T04:00:00Z" },
        };
      }
      const list = state.commentsByIssueId.get(issueId) ?? [];
      const start = after ? Number(after) : 0;
      const slice = list.slice(start, start + state.commentPageSize);
      const next = start + state.commentPageSize;
      return {
        exists: true,
        isLocked: Boolean(item.isLocked),
        comments: structuredClone(slice),
        totalCount: list.length,
        hasNextPage: next < list.length,
        endCursor: next < list.length ? String(next) : null,
        rateLimit: { cost: 1, remaining: 4985, resetAt: "2026-12-12T04:00:00Z" },
      };
    },

    async fetchRecentIssueComments(issueId, last = 10) {
      state.calls.push(`recentComments:${issueId}`);
      const list = state.commentsByIssueId.get(issueId) ?? [];
      return structuredClone(list.slice(-last));
    },

    async addComment(input) {
      state.calls.push(`addComment:${input.subjectId}`);
      maybeFail("addComment");
      const list = state.commentsByIssueId.get(input.subjectId) ?? [];
      const id = `IC_${state.nextCommentId++}`;
      const created: RemoteComment = {
        id,
        authorLogin: "chuanqisun",
        body: input.body.replace(/\n/g, "\r\n"),
        url: `https://github.com/chuanqisun/paper-db-dev/issues/1#issuecomment-${id}`,
        createdAt: new Date().toISOString(),
        isMinimized: false,
      };
      list.push(created);
      state.commentsByIssueId.set(input.subjectId, list);
      const item = state.items.find((i) => i.issueId === input.subjectId);
      if (item) item.commentsCount = list.length;
      if (state.failAfterCommitOnceOn === "addComment") {
        state.failAfterCommitOnceOn = undefined;
        throw new GitHubApiError("Network dropped after commit", { status: 0, transient: true });
      }
      return structuredClone(created);
    },

    async createLabel(input) {
      state.calls.push(`createLabel:${input.name}`);
      maybeFail("createLabel");
      const created: LabelRecord = { id: `LA_${input.name}`, name: input.name, color: input.color, description: input.description ?? "" };
      state.labels.push(created);
      return created;
    },

    async createIssue(input) {
      state.calls.push(`createIssue:${input.title}`);
      maybeFail("createIssue");
      const num = state.nextIssueNumber++;
      const issueId = `I_${num}`;
      const labelNames = input.labelIds.map((id) => state.labels.find((l) => l.id === id)?.name).filter((n): n is string => Boolean(n));
      const now = new Date().toISOString();
      state.items.unshift({
        projectItemId: `UNATTACHED_${num}`,
        fullDatabaseId: null,
        issueId,
        issueNumber: num,
        itemType: "ISSUE",
        isArchived: false,
        url: `https://github.com/chuanqisun/paper-db-dev/issues/${num}`,
        remoteUpdatedAt: now,
        snapshot: {
          title: input.title,
          body: input.body,
          state: "OPEN",
          labels: labelNames,
          fields: {},
        },
      });
      return { issueId, issueNumber: num, url: `https://github.com/chuanqisun/paper-db-dev/issues/${num}`, updatedAt: now };
    },

    async addProjectItem(input) {
      state.calls.push(`addProjectItem:${input.contentId}`);
      maybeFail("addProjectItem");
      let item = state.items.find((i) => i.issueId === input.contentId);
      const now = new Date().toISOString();
      if (!item) {
        const num = Number(input.contentId.replace(/\D+/g, "")) || state.nextIssueNumber++;
        item = {
          projectItemId: `PVTI_${input.projectId}_${num}`,
          fullDatabaseId: String(10000 + num),
          issueId: input.contentId,
          issueNumber: num,
          itemType: "ISSUE",
          isArchived: false,
          url: `https://github.com/chuanqisun/paper-db-dev/issues/${num}`,
          remoteUpdatedAt: now,
          snapshot: { title: `Issue ${num}`, body: "", state: "OPEN", labels: [], fields: {} },
        };
        state.items.unshift(item);
      } else {
        item.projectItemId = `PVTI_${item.issueNumber}`;
        item.fullDatabaseId = String(10000 + (item.issueNumber ?? 0));
        item.remoteUpdatedAt = now;
      }
      return { projectItemId: item.projectItemId, fullDatabaseId: item.fullDatabaseId, updatedAt: item.remoteUpdatedAt };
    },

    async updateIssue(input) {
      state.calls.push(`updateIssue:${input.id}`);
      maybeFail("updateIssue");
      const item = state.items.find((i) => i.issueId === input.id);
      if (!item) return { updatedAt: new Date().toISOString() };
      if (input.title !== undefined) item.snapshot.title = input.title;
      if (input.body !== undefined) item.snapshot.body = input.body;
      if (input.state !== undefined) item.snapshot.state = input.state;
      if (input.labelIds !== undefined) {
        item.snapshot.labels = input.labelIds.map((id) => state.labels.find((l) => l.id === id)?.name).filter((n): n is string => Boolean(n));
      }
      item.remoteUpdatedAt = new Date().toISOString();
      return { updatedAt: item.remoteUpdatedAt };
    },

    async batchUpdateItemFields(_projectId, itemId, ops) {
      state.calls.push(`batchUpdate:${itemId}:${ops.length}`);
      maybeFail("batchUpdateItemFields");
      const item = state.items.find((i) => i.projectItemId === itemId)!;
      for (const op of ops) {
        const field = state.fields.find((f) => f.id === op.fieldId);
        if (!field) continue;
        if (op.kind === "clear") {
          delete item.snapshot.fields[op.fieldId];
        } else if ("singleSelectOptionId" in op.value) {
          const opt = field.options.find((o) => o.id === (op.value as { singleSelectOptionId: string }).singleSelectOptionId);
          if (opt) item.snapshot.fields[op.fieldId] = opt.name;
        } else if ("multiSelectOptionIds" in op.value) {
          const ids = (op.value as { multiSelectOptionIds: string[] }).multiSelectOptionIds;
          item.snapshot.fields[op.fieldId] = ids.map((id) => field.options.find((o) => o.id === id)?.name || "").filter(Boolean);
        } else if ("number" in op.value) {
          item.snapshot.fields[op.fieldId] = op.value.number;
        } else if ("text" in op.value) {
          item.snapshot.fields[op.fieldId] = op.value.text;
        } else if ("date" in op.value) {
          item.snapshot.fields[op.fieldId] = op.value.date;
        } else if ("iterationId" in op.value) {
          const opt = field.options.find((o) => o.id === (op.value as { iterationId: string }).iterationId);
          if (opt) item.snapshot.fields[op.fieldId] = opt.name;
        }
      }
      item.remoteUpdatedAt = new Date().toISOString();
      return { updatedAt: item.remoteUpdatedAt };
    },

    async uploadMediaAsset(input) {
      state.calls.push(`uploadMedia:${input.repoPath}`);
      maybeFail("uploadMediaAsset");
      state.uploadedMedia.set(input.repoPath, input.base64Content);
      return { remoteUrl: `https://github.com/chuanqisun/paper-db-dev/blob/${input.branch}/${input.repoPath}?raw=true` };
    },

    async downloadRawMediaAsset() {
      return new Uint8Array([1, 2, 3]);
    },

    async deleteProjectItem(_projectId, itemId) {
      state.calls.push(`deleteProjectItem:${itemId}`);
      state.items = state.items.filter((i) => i.projectItemId !== itemId);
    },
  };

  return { gateway, state };
}

function makeRemoteItem(id: number, overrides: Partial<ItemSnapshot> = {}): RemoteMappedItem {
  return {
    projectItemId: `PVTI_${id}`,
    fullDatabaseId: String(9000 + id),
    issueId: `I_${id}`,
    issueNumber: id,
    itemType: "ISSUE",
    isArchived: false,
    url: `https://github.com/chuanqisun/paper-db-dev/issues/${id}`,
    remoteUpdatedAt: "2026-12-10T12:00:00Z",
    snapshot: {
      title: `Item ${id}`,
      body: `Body for item ${id}`,
      state: "OPEN",
      labels: ["Idea"],
      fields: { F_STATUS: "Reference", F_DOMAINS: ["Art"] },
      ...overrides,
    },
  };
}

describe("3-Way Field Merge", () => {
  const base: ItemSnapshot = {
    title: "Base Title",
    body: "Base Body",
    state: "OPEN",
    labels: ["Idea", "UROP"],
    fields: { F_STATUS: "Reference", F_SIZE: "M", F_DOMAINS: ["Art"], F_SCORE: 3 },
  };

  it("silently auto-merges disjoint scalar edits and 3-way set-unions labels and any MULTI_SELECT field", () => {
    const local: ItemSnapshot = {
      ...base,
      body: "Local richer notes",
      labels: ["Idea", "UROP", "MAS.S61"],
      fields: { ...base.fields, F_DOMAINS: ["Art", "Fab"] },
    };
    const remote: ItemSnapshot = {
      ...base,
      labels: ["Idea", "UROP", "Research"],
      fields: { ...base.fields, F_STATUS: "Done", F_DOMAINS: ["Art", "GenAI"] },
    };

    const res = threeWayMerge(base, local, remote, ["body", "labels", fieldKey("F_DOMAINS")]);
    expect(res.conflicts).toHaveLength(0);
    expect(res.merged.fields.F_STATUS).toBe("Done");
    expect(res.merged.body).toBe("Local richer notes");
    expect(res.merged.labels.sort()).toEqual(["Idea", "MAS.S61", "Research", "UROP"]);
    expect((res.merged.fields.F_DOMAINS as string[]).sort()).toEqual(["Art", "Fab", "GenAI"]);
    expect(res.fieldsToPush).toEqual(["body", "labels", fieldKey("F_DOMAINS")]);
  });

  it("flags conflict only on colliding scalar/text fields while auto-applying non-conflicting fields", () => {
    const local: ItemSnapshot = { ...base, title: "Local Title" };
    const remote: ItemSnapshot = { ...base, title: "Remote Title", fields: { ...base.fields, F_STATUS: "Done" } };

    const res = threeWayMerge(base, local, remote, ["title"]);
    expect(res.conflicts).toHaveLength(1);
    expect(res.conflicts[0].field).toBe("title");
    expect(res.merged.title).toBe("Local Title");
    expect(res.merged.fields.F_STATUS).toBe("Done");
  });

  it("formats warm delta queries strictly as YYYY-MM-DD with 24h overlap", () => {
    expect(formatWarmDeltaQuery("2026-12-12T03:00:00Z")).toBe("updated:>=2026-12-11");
  });
});

describe("Sync Engine (Pull, Outbox Checkpoints, Cross-Refs, Media, Conflicts & Offline)", () => {
  let db: DatabasePort;

  afterEach(async () => {
    if (db) await db.close();
  });

  it("streams cold sync pages, persists view visibleFieldIds, uses warm delta on subsequent sync, and prunes deletions only when count shrinks", async () => {
    db = createNodeSqliteDb();
    const media = createMemoryMediaStore();
    const { gateway, state } = createFakeGitHub([makeRemoteItem(418), makeRemoteItem(417), makeRemoteItem(416)]);
    state.views = [state.views[2], state.views[0], state.views[1]];
    const engine = createSyncEngine({ db, mediaStore: media, getGateway: () => gateway, isNavigatorOnline: () => true });

    await engine.start();
    expect(state.calls).toContain("cold:0");
    expect(state.calls).toContain("cold:2");
    expect(await getItemByLocalId(db, "PVTI_417")).not.toBeNull();
    const views = await getProjectViews(db);
    expect(views.map((v) => v.id)).toEqual(["V_3", "V_1", "V_2"]);
    expect(views.find((v) => v.id === "V_3")?.visibleFieldIds).toEqual(["F_STATUS", "F_SIZE", "F_DOMAINS"]);

    state.calls.length = 0;
    await engine.syncNow();
    expect(state.calls.some((c) => c.startsWith("warm:updated:>="))).toBe(true);
    expect(state.calls).not.toContain("ids");

    state.items = state.items.filter((i) => i.issueNumber !== 416);
    state.calls.length = 0;
    await engine.syncNow();
    expect(state.calls).toContain("ids");
    expect(await getItemByLocalId(db, "PVTI_416")).toBeNull();
    engine.dispose();
  });

  it("checkpoints CREATE_ITEM across mid-pipeline failure and syncs DATE and ITERATION fields without duplicate issues", async () => {
    db = createNodeSqliteDb();
    const media = createMemoryMediaStore();
    const { gateway, state } = createFakeGitHub([]);
    const engine = createSyncEngine({ db, mediaStore: media, getGateway: () => gateway, isNavigatorOnline: () => true });
    await engine.start();

    const local = await createLocalItem(
      db,
      makeDraft({
        title: "Checkpointed Item",
        labels: ["UROP"],
        fields: {
          F_DOMAINS: ["Art", "GenAI"],
          F_SCORE: 42.5,
          F_DUE: "2026-12-20",
          F_SPRINT: "Sprint 2",
        },
      }),
    );

    state.failOnceOn = "addProjectItem";
    const firstDrain = await drainOutbox(db, gateway, media);
    expect(firstDrain.pushed).toBe(0);

    const midJobs = await getOutboxJobs(db);
    expect(midJobs).toHaveLength(1);
    expect(midJobs[0].step).toBe("ISSUE_CREATED");
    expect(midJobs[0].checkpoint.issueNumber).toBe(500);

    await db.execBatch(["outbox"], [{ sql: "UPDATE outbox SET next_retry_at = NULL" }]);
    const secondDrain = await drainOutbox(db, gateway, media);
    expect(secondDrain.pushed).toBe(1);

    expect(state.calls.filter((c) => c.startsWith("createIssue:"))).toHaveLength(1);

    const finalItem = await getItemByLocalId(db, local.localId);
    expect(finalItem?.syncStatus).toBe("synced");
    expect(finalItem?.issueNumber).toBe(500);
    const remote500 = state.items.find((i) => i.projectItemId === "PVTI_500")!;
    expect(remote500.snapshot.fields.F_SCORE).toBe(42.5);
    expect(remote500.snapshot.fields.F_DUE).toBe("2026-12-20");
    expect(remote500.snapshot.fields.F_SPRINT).toBe("Sprint 2");
    engine.dispose();
  });

  it("rewrites offline #local:<uuid> cross-refs and uploads opfs:// media before creating GitHub issues", async () => {
    db = createNodeSqliteDb();
    const media = createMemoryMediaStore();
    const { gateway, state } = createFakeGitHub([]);
    let online = true;
    const engine = createSyncEngine({ db, mediaStore: media, getGateway: () => gateway, isNavigatorOnline: () => online });
    await engine.start();

    online = false;
    engine.handleOffline();

    const bytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
    const asset = await saveLocalMedia(db, media, bytes, "image/png", new Date("2026-12-12T00:00:00Z"));

    const itemA = await createLocalItem(db, makeDraft({ title: "Offline Parent", body: `Screenshot:\n![shot](opfs://${asset.filename})`, labels: ["Idea"] }));
    const itemB = await createLocalItem(db, makeDraft({ title: "Offline Child", body: `Extends #local:${itemA.localId}`, labels: ["Tech"] }));

    online = true;
    await engine.handleReconnect();

    expect(state.uploadedMedia.size).toBe(1);
    const remoteA = state.items.find((i) => i.snapshot.title === "Offline Parent")!;
    const remoteB = state.items.find((i) => i.snapshot.title === "Offline Child")!;

    expect(remoteA.snapshot.body).toContain("https://github.com/chuanqisun/paper-db-dev/blob/main/assets/2026/12/");
    expect(remoteA.snapshot.body).not.toContain("opfs://");
    expect(remoteB.snapshot.body).toBe(`Extends #${remoteA.issueNumber}`);

    const localB = await getItemByLocalId(db, itemB.localId);
    expect(localB?.body).toBe(`Extends #${remoteA.issueNumber}`);
    expect(localB?.syncStatus).toBe("synced");
    engine.dispose();
  });

  it("isolates conflicts per item, allows other items to drain, and resolves via Keep Mine / Take GitHub's / Manual Merge", async () => {
    db = createNodeSqliteDb();
    const media = createMemoryMediaStore();
    const { gateway, state } = createFakeGitHub([makeRemoteItem(10, { title: "Alpha" }), makeRemoteItem(11, { title: "Beta" })]);
    let online = true;
    const engine = createSyncEngine({ db, mediaStore: media, getGateway: () => gateway, isNavigatorOnline: () => online });
    await engine.start();

    online = false;
    engine.handleOffline();
    await updateLocalItem(db, "PVTI_10", { title: "Alpha Local Edit" });
    await updateLocalItem(db, "PVTI_11", { title: "Beta Local Edit" });

    const remote10 = state.items.find((i) => i.projectItemId === "PVTI_10")!;
    remote10.snapshot.title = "Alpha Remote Edit";
    remote10.snapshot.fields.F_STATUS = "Done";
    remote10.remoteUpdatedAt = "2026-12-12T12:00:00Z";

    online = true;
    await engine.handleReconnect();

    const local10 = await getItemByLocalId(db, "PVTI_10");
    const local11 = await getItemByLocalId(db, "PVTI_11");
    expect(local10?.syncStatus).toBe("conflict");
    expect(local10?.fields.F_STATUS).toBe("Done");
    expect(local10?.conflictRemote?.title).toBe("Alpha Remote Edit");
    expect(local11?.syncStatus).toBe("synced");
    expect(state.items.find((i) => i.projectItemId === "PVTI_11")?.snapshot.title).toBe("Beta Local Edit");

    await resolveItemConflict(db, "PVTI_10", {
      kind: "manual_merge",
      merged: { ...local10!.conflictRemote!, title: "Alpha Merged Title" },
    });
    await engine.syncNow();

    const resolved10 = await getItemByLocalId(db, "PVTI_10");
    expect(resolved10?.syncStatus).toBe("synced");
    expect(resolved10?.title).toBe("Alpha Merged Title");
    engine.dispose();
  });

  it("surfaces permanent errors cleanly and supports both Retry and Revert to Server State", async () => {
    db = createNodeSqliteDb();
    const media = createMemoryMediaStore();
    const { gateway, state } = createFakeGitHub([makeRemoteItem(20, { title: "Stable Title" })]);
    const engine = createSyncEngine({ db, mediaStore: media, getGateway: () => gateway, isNavigatorOnline: () => true });
    await engine.start();

    state.permanentFailOn = "updateIssue";
    await updateLocalItem(db, "PVTI_20", { title: "Failing Title" });
    await engine.syncNow();

    let item = await getItemByLocalId(db, "PVTI_20");
    expect(item?.syncStatus).toBe("error");
    expect(item?.syncError).toContain("422");

    state.permanentFailOn = undefined;
    await retryFailedItem(db, "PVTI_20");
    await engine.syncNow();
    item = await getItemByLocalId(db, "PVTI_20");
    expect(item?.syncStatus).toBe("synced");
    expect(item?.title).toBe("Failing Title");

    state.permanentFailOn = "updateIssue";
    await updateLocalItem(db, "PVTI_20", { title: "Bad Local Edit" });
    await engine.syncNow();
    expect((await getItemByLocalId(db, "PVTI_20"))?.syncStatus).toBe("error");

    const reverted = await revertItemToServerState(db, "PVTI_20");
    expect(reverted?.title).toBe("Failing Title");
    expect(reverted?.syncStatus).toBe("synced");
    engine.dispose();
  });

  it("creates ad-hoc labels before dependent items, clears unset custom fields on update, and handles Keep Mine & Take GitHub's", async () => {
    db = createNodeSqliteDb();
    const media = createMemoryMediaStore();
    const { gateway, state } = createFakeGitHub([makeRemoteItem(30, { title: "Conflict Base", fields: { F_STATUS: "Reference", F_SIZE: "M", F_SCORE: 4 } })]);
    let online = true;
    const engine = createSyncEngine({ db, mediaStore: media, getGateway: () => gateway, isNavigatorOnline: () => online });
    await engine.start();

    const created = await createLocalItem(db, makeDraft({ title: "With New Label", labels: ["Idea", "Quantum"] }));
    await engine.syncNow();

    expect(state.calls.indexOf("createLabel:Quantum")).toBeGreaterThan(-1);
    expect(state.calls.indexOf("createLabel:Quantum")).toBeLessThan(state.calls.indexOf("createIssue:With New Label"));
    const remoteCreated = state.items.find((i) => i.snapshot.title === "With New Label")!;
    expect(remoteCreated.snapshot.labels).toContain("Quantum");
    expect((await getItemByLocalId(db, created.localId))?.syncStatus).toBe("synced");

    // Clearing previously set custom fields emits clear ops
    await updateLocalItem(db, "PVTI_30", { fields: { F_STATUS: "Reference" } });
    await engine.syncNow();
    const remote30 = state.items.find((i) => i.projectItemId === "PVTI_30")!;
    expect(remote30.snapshot.fields.F_SIZE).toBeUndefined();
    expect(remote30.snapshot.fields.F_SCORE).toBeUndefined();

    // Keep Mine
    online = false;
    engine.handleOffline();
    await updateLocalItem(db, "PVTI_30", { title: "Local Winner" });
    remote30.snapshot.title = "Remote Loser";
    remote30.remoteUpdatedAt = "2026-12-12T15:00:00Z";
    online = true;
    await engine.handleReconnect();
    expect((await getItemByLocalId(db, "PVTI_30"))?.syncStatus).toBe("conflict");

    await resolveItemConflict(db, "PVTI_30", { kind: "keep_mine" });
    await engine.syncNow();
    expect(remote30.snapshot.title).toBe("Local Winner");
    expect((await getItemByLocalId(db, "PVTI_30"))?.syncStatus).toBe("synced");

    // Take GitHub's
    online = false;
    engine.handleOffline();
    await updateLocalItem(db, "PVTI_30", { title: "Local Discarded" });
    remote30.snapshot.title = "Remote Winner";
    remote30.remoteUpdatedAt = "2026-12-12T16:00:00Z";
    online = true;
    await engine.handleReconnect();
    expect((await getItemByLocalId(db, "PVTI_30"))?.syncStatus).toBe("conflict");

    await resolveItemConflict(db, "PVTI_30", { kind: "take_remote" });
    const afterTake = await getItemByLocalId(db, "PVTI_30");
    expect(afterTake?.title).toBe("Remote Winner");
    expect(afterTake?.syncStatus).toBe("synced");
    engine.dispose();
  });

  it("merges unbound local-first items, media, matching labels, and forward/backward #local refs on first connect", async () => {
    db = createNodeSqliteDb();
    const media = createMemoryMediaStore();
    expect(await getSyncBindingState(db)).toEqual({ bound: null, totalItems: 0, unsyncedItems: 0, draftItems: 0, outboxCount: 0 });

    // Create local data completely offline before any remote binding exists
    const asset = await saveLocalMedia(db, media, new Uint8Array([1, 2, 3, 4]), "image/png");
    const itemA = await createLocalItem(db, makeDraft({ title: "Local A", body: `Img ![pic](opfs://${asset.filename})`, labels: ["idea", "FreshLocal"] }));
    const itemB = await createLocalItem(db, makeDraft({ title: "Local B", body: `Backref #local:${itemA.localId}` }));
    // Forward reference: A created before B, then edited to link to B
    await updateLocalItem(db, itemA.localId, { body: `${itemA.body} & fwd #local:${itemB.localId}` });

    const beforeConnect = await getSyncBindingState(db);
    expect(beforeConnect.bound).toBeNull();
    expect(beforeConnect.unsyncedItems).toBe(2);
    expect(beforeConnect.outboxCount).toBeGreaterThan(0);

    // Connect to Remote A (which already has existing item #101)
    const { gateway, state } = createFakeGitHub([makeRemoteItem(101, { title: "Existing Remote Item" })]);
    const engine = createSyncEngine({ db, mediaStore: media, getGateway: () => gateway, isNavigatorOnline: () => true });
    await engine.syncNow();

    // Existing remote item pulled, local items pushed, matching label deduplicated without createLabel call
    expect((await getItemByLocalId(db, "PVTI_101"))?.title).toBe("Existing Remote Item");
    expect(state.calls.filter((c) => c.startsWith("createLabel:"))).toEqual(["createLabel:FreshLocal"]);

    const syncedA = await getItemByLocalId(db, itemA.localId);
    const syncedB = await getItemByLocalId(db, itemB.localId);
    expect(syncedA?.syncStatus).toBe("synced");
    expect(syncedB?.syncStatus).toBe("synced");
    expect(syncedA?.body).toContain(`#${syncedB!.issueNumber}`);
    expect(syncedA?.body).toContain("https://github.com/chuanqisun/paper-db-dev/blob/main/");
    expect(syncedB?.body).toContain(`#${syncedA!.issueNumber}`);

    // Verify forward #local ref was also pushed to GitHub on item A
    const remoteA = state.items.find((i) => i.issueNumber === syncedA!.issueNumber)!;
    const remoteB = state.items.find((i) => i.issueNumber === syncedB!.issueNumber)!;
    expect(remoteA.snapshot.body).toContain(`#${syncedB!.issueNumber}`);
    expect(remoteB.snapshot.body).toContain(`#${syncedA!.issueNumber}`);

    expect(await getSyncBindingState(db)).toEqual({
      bound: { owner: "chuanqisun", repo: "paper-db-dev", projectNumber: 9, repoId: "REPO_DEV", projectId: "PROJ_9" },
      totalItems: 3,
      unsyncedItems: 0,
      draftItems: 0,
      outboxCount: 0,
    });
    engine.dispose();
  });

  it("treats owner/repo casing changes as the same remote and stops in-flight pulls cleanly on waitForIdle", async () => {
    expect(isSameRemote({ owner: "ChuanqiSun", repo: "Paper-DB-Dev", projectNumber: 9 }, { owner: "chuanqisun", repo: "paper-db-dev", projectNumber: 9 })).toBe(
      true,
    );
    expect(isSameRemote({ owner: "chuanqisun", repo: "paper-db-dev", projectNumber: 9 }, { owner: "chuanqisun", repo: "paper-db-dev", projectNumber: 7 })).toBe(
      false,
    );

    db = createNodeSqliteDb();
    const media = createMemoryMediaStore();
    const { gateway, state } = createFakeGitHub([makeRemoteItem(1, { title: "Alpha" })]);
    let currentGateway: GitHubGateway = gateway;
    const engine = createSyncEngine({ db, mediaStore: media, getGateway: () => currentGateway, isNavigatorOnline: () => true });
    await engine.start();

    state.calls.length = 0;
    currentGateway = { ...gateway, config: { ...gateway.config, owner: "ChuanqiSun", repo: "Paper-DB-Dev" } };
    await engine.syncNow();
    expect(state.calls).not.toContain("bootstrap");
    expect(state.calls).not.toContain("fetchColdItemsPage");

    // In-flight multi-page cold pull interrupted by waitForIdle() does not write post-abort page
    let releasePage2!: () => void;
    const page2Blocked = new Promise<void>((r) => {
      releasePage2 = r;
    });
    let page1Done!: () => void;
    const waitPage1 = new Promise<void>((r) => {
      page1Done = r;
    });

    currentGateway = {
      ...gateway,
      async fetchColdItemsPage(cursor) {
        if (!cursor) {
          page1Done();
          return { items: [makeRemoteItem(1, { title: "Alpha" })], totalCount: 2, hasNextPage: true, endCursor: "p2", rateLimit: null };
        }
        await page2Blocked;
        return { items: [makeRemoteItem(2, { title: "Should Not Write" })], totalCount: 2, hasNextPage: false, endCursor: null, rateLimit: null };
      },
    };

    const pullPromise = engine.syncNow({ forceFullCold: true });
    await waitPage1;
    const idlePromise = engine.waitForIdle();
    releasePage2();
    await Promise.all([pullPromise, idlePromise]);

    expect(await getItemByLocalId(db, "PVTI_2")).toBeNull();
    engine.dispose();
  });

  it("re-homes bound Remote A items cleanly onto Remote B (cross-repo merge + overwrite + field/link/media remapping)", async () => {
    db = createNodeSqliteDb();
    const media = createMemoryMediaStore();

    // Sync Remote A with 2 items (#10 closed, #11 referencing #10 + external #999 + OPFS image + custom fields)
    const img = await saveLocalMedia(db, media, new Uint8Array([9, 8, 7]), "image/png");
    const remoteA = createFakeGitHub([
      makeRemoteItem(10, { title: "Source A1", state: "CLOSED", labels: ["Idea", "OnlyOnA"], fields: { F_STATUS: "Reference", F_SCORE: 7, F_SIZE: "M" } }),
      makeRemoteItem(11, { title: "Source A2", body: `See #10 and external #999`, labels: ["Idea"], fields: { F_STATUS: "Todo" } }),
    ]);
    const engineA = createSyncEngine({ db, mediaStore: media, getGateway: () => remoteA.gateway, isNavigatorOnline: () => true });
    await engineA.start();

    // Attach local image + pending edit on Remote A so we also prove Remote A's outbox is NEVER replayed against Remote A
    await updateLocalItem(db, "PVTI_11", { body: `See #10 and external #999 ![img](opfs://${img.filename})` });
    await engineA.syncNow();
    remoteA.state.calls.length = 0;
    await updateLocalItem(db, "PVTI_10", { title: "Source A1 Edited" });
    engineA.dispose();

    // Build Target Remote B (different repo/project, different field IDs, already has 1 existing item #700)
    const remoteB = createFakeGitHub([makeRemoteItem(700, { title: "Existing B Item" })]);
    remoteB.gateway.config.repo = "paper-db-target";
    remoteB.gateway.config.projectNumber = 12;
    remoteB.state.labels = [{ id: "LB_Idea", name: "Idea", color: "ffffff", description: "" }];
    remoteB.state.fields = [
      {
        id: "FB_STATUS",
        name: "Status",
        dataType: "SINGLE_SELECT",
        options: [
          { id: "OB_REF", name: "Reference" },
          { id: "OB_TODO", name: "Todo" },
        ],
      },
      { id: "FB_SCORE", name: "Score", dataType: "NUMBER", options: [] },
      // Notice F_SIZE does NOT exist on Target B -> must be dropped cleanly
    ];
    const origBootB = remoteB.gateway.bootstrap.bind(remoteB.gateway);
    remoteB.gateway.bootstrap = async () => {
      const b = await origBootB();
      return {
        ...b,
        repository: { ...b.repository!, id: "R_B", name: "paper-db-target", nameWithOwner: "chuanqisun/paper-db-target" },
        project: { ...b.project!, id: "PVT_B", number: 12 },
      };
    };

    const bootB = await remoteB.gateway.bootstrap();
    await rehomeLocalForRemote(db, media, bootB, { sameRepo: false });

    const engineB = createSyncEngine({ db, mediaStore: media, getGateway: () => remoteB.gateway, isNavigatorOnline: () => true });
    await engineB.syncNow({ forceFullCold: true });

    // Zero calls hit Remote A
    expect(remoteA.state.calls).toEqual([]);
    // Remote B kept existing #700 AND added both re-homed items
    expect(remoteB.state.items.map((i) => i.snapshot.title).sort()).toEqual(["Existing B Item", "Source A1 Edited", "Source A2"]);
    // Missing label created once; matching "Idea" label not re-created
    expect(remoteB.state.calls.filter((c) => c.startsWith("createLabel:"))).toEqual(["createLabel:OnlyOnA"]);

    const bA1 = remoteB.state.items.find((i) => i.snapshot.title === "Source A1 Edited")!;
    const bA2 = remoteB.state.items.find((i) => i.snapshot.title === "Source A2")!;
    expect(bA1.snapshot.state).toBe("CLOSED");
    expect(bA1.snapshot.fields).toEqual({ FB_STATUS: "Reference", FB_SCORE: 7 }); // F_SIZE dropped cleanly!
    expect(bA2.snapshot.fields).toEqual({ FB_STATUS: "Todo" });
    // Internal #10 rewritten to Target B's new issue number; external #999 preserved; OPFS media re-uploaded!
    expect(bA2.snapshot.body).toContain(`#${bA1.issueNumber}`);
    expect(bA2.snapshot.body).toContain("#999");
    expect(remoteB.state.uploadedMedia.size).toBe(1);

    // Now test Overwrite Remote (clearRemoteProjectItems with closeIssues=true & keepIssueIds)
    const cleared = await clearRemoteProjectItems(remoteB.gateway, "PVT_B", { closeIssues: true, keepIssueIds: new Set([bA2.issueId!]) });
    expect(cleared.removedItems).toBe(3);
    // bA1 was already CLOSED, bA2 was in keepIssueIds -> only Existing B Item (#700) was closed!
    expect(cleared.closedIssues).toBe(1);
    expect(remoteB.state.items).toEqual([]);
    expect(remoteB.state.calls).toContain("updateIssue:I_700");
    expect(remoteB.state.calls).not.toContain(`updateIssue:${bA2.issueId}`);
    engineB.dispose();
  });

  it("re-homes same-repo project switch via ISSUE_CREATED checkpoint without creating duplicate repo issues", async () => {
    db = createNodeSqliteDb();
    const media = createMemoryMediaStore();
    const proj9 = createFakeGitHub([makeRemoteItem(42, { title: "Shared Issue", fields: { F_STATUS: "Reference" } })]);
    const engine9 = createSyncEngine({ db, mediaStore: media, getGateway: () => proj9.gateway, isNavigatorOnline: () => true });
    await engine9.start();
    await updateLocalItem(db, "PVTI_42", { title: "Shared Issue Updated Offline" });
    engine9.dispose();

    const proj10 = createFakeGitHub([]);
    proj10.gateway.config.projectNumber = 10;
    proj10.state.fields = [{ id: "F10_STATUS", name: "Status", dataType: "SINGLE_SELECT", options: [{ id: "O10_REF", name: "Reference" }] }];
    const origBoot10 = proj10.gateway.bootstrap.bind(proj10.gateway);
    proj10.gateway.bootstrap = async () => {
      const b = await origBoot10();
      return { ...b, project: { ...b.project!, id: "PVT_10", number: 10 } };
    };

    const boot10 = await proj10.gateway.bootstrap();
    const { keptIssueIds } = await rehomeLocalForRemote(db, media, boot10, { sameRepo: true });
    expect(keptIssueIds.has("I_42")).toBe(true);

    const engine10 = createSyncEngine({ db, mediaStore: media, getGateway: () => proj10.gateway, isNavigatorOnline: () => true });
    await engine10.syncNow({ forceFullCold: true });

    // ZERO createIssue calls — attached existing I_42 to Project #10 and pushed the offline title edit + remapped field!
    expect(proj10.state.calls.some((c) => c.startsWith("createIssue:"))).toBe(false);
    expect(proj10.state.calls).toContain("addProjectItem:I_42");
    expect(proj10.state.calls).toContain("updateIssue:I_42");
    const attached = proj10.state.items.find((i) => i.issueId === "I_42")!;
    expect(attached.snapshot.title).toBe("Shared Issue Updated Offline");
    expect(attached.snapshot.fields).toEqual({ F10_STATUS: "Reference" });
    engine10.dispose();
  });

  it("persists remote DRAFT_ISSUEs for rehome/overwrite without surfacing them in queryAllItems", async () => {
    db = createNodeSqliteDb();
    const media = createMemoryMediaStore();
    const draftRemote: RemoteMappedItem = {
      projectItemId: "PVTI_DRAFT_9",
      fullDatabaseId: "9009",
      issueId: null,
      issueNumber: null,
      itemType: "DRAFT_ISSUE",
      isArchived: false,
      url: "",
      remoteUpdatedAt: "2026-12-01T00:00:00Z",
      snapshot: { title: "Remote Draft Card", body: "", state: "OPEN", labels: [], fields: { F_STATUS: "Reference" } },
    };
    const remoteA = createFakeGitHub([makeRemoteItem(10, { title: "Real Issue", fields: { F_STATUS: "Todo" } }), draftRemote]);
    const engineA = createSyncEngine({ db, mediaStore: media, getGateway: () => remoteA.gateway, isNavigatorOnline: () => true });
    await engineA.start();
    engineA.dispose();

    // Hidden from UI list, but persisted in DB
    expect((await queryAllItems(db)).map((i) => i.title)).toEqual(["Real Issue"]);
    expect((await getItemByLocalId(db, "PVTI_DRAFT_9"))?.itemType).toBe("DRAFT_ISSUE");

    // Rehome / overwrite writes both the issue and the persisted draft to target remote
    const remoteB = createFakeGitHub([]);
    remoteB.gateway.config.repo = "paper-db-target";
    remoteB.gateway.config.projectNumber = 12;
    const bootB = await remoteB.gateway.bootstrap();
    await rehomeLocalForRemote(db, media, bootB, { sameRepo: false });

    const engineB = createSyncEngine({ db, mediaStore: media, getGateway: () => remoteB.gateway, isNavigatorOnline: () => true });
    await engineB.syncNow({ forceFullCold: true });
    expect(remoteB.state.items.map((i) => i.snapshot.title).sort()).toEqual(["Real Issue", "Remote Draft Card"]);
    engineB.dispose();
  });

  it("handles lazy SWR comment caching, safe multi-page pruning, and retry-dedup without double-posting", async () => {
    db = createNodeSqliteDb();
    const media = createMemoryMediaStore();
    const item = makeRemoteItem(350, { title: "Advisory" });
    item.commentsCount = 3;
    const { gateway, state } = createFakeGitHub([item]);
    state.commentPageSize = 2;
    state.commentsByIssueId.set("I_350", [
      { id: "IC_1", authorLogin: "alice", body: "Done", url: "https://gh/1", createdAt: "2026-12-01T10:00:00Z", isMinimized: false },
      { id: "IC_2", authorLogin: "bob", body: "Second", url: "https://gh/2", createdAt: "2026-12-02T10:00:00Z", isMinimized: true },
      { id: "IC_3", authorLogin: "ghost", body: "Third", url: "https://gh/3", createdAt: "2026-12-03T10:00:00Z", isMinimized: false },
    ]);

    const engine = createSyncEngine({ db, mediaStore: media, getGateway: () => gateway, isNavigatorOnline: () => true });
    await engine.start();

    // 1. Lazy SWR pulls all 2 pages and caches all 3 comments
    const res1 = await engine.ensureCommentsFresh("PVTI_350");
    expect(res1?.fetched).toBe(true);
    expect((await getCommentsForItem(db, "PVTI_350")).map((c) => c.remoteCommentId)).toEqual(["IC_1", "IC_2", "IC_3"]);

    // 2. Fresh cache skips redundant fetch (even after a ProjectV2 field edit!)
    const callsBefore = state.calls.length;
    const freshItem = (await getItemByLocalId(db, "PVTI_350"))!;
    expect(isCommentsStale(freshItem, 3, new Date().toISOString())).toBe(false);
    expect((await engine.ensureCommentsFresh("PVTI_350"))?.fetched).toBe(false);
    expect(state.calls.length).toBe(callsBefore);

    // 3. Soft 60s TTL picks up silent remote edit + deletion (even when Issue.updatedAt did not change)
    state.commentsByIssueId.set("I_350", [
      { id: "IC_1", authorLogin: "alice", body: "Done (edited)", url: "https://gh/1", createdAt: "2026-12-01T10:00:00Z", isMinimized: false },
      { id: "IC_3", authorLogin: "ghost", body: "Third", url: "https://gh/3", createdAt: "2026-12-03T10:00:00Z", isMinimized: false },
    ]);
    const resTtl = await pullIssueComments(db, gateway, "PVTI_350", { nowMs: Date.now() + COMMENT_SWR_TTL_MS + 1000 });
    expect(resTtl.fetched).toBe(true);
    const afterPrune = await getCommentsForItem(db, "PVTI_350");
    expect(afterPrune.map((c) => [c.remoteCommentId, c.body])).toEqual([
      ["IC_1", "Done (edited)"],
      ["IC_3", "Third"],
    ]);

    // 4. Aborting mid-pagination preserves already-cached comments (never prunes on incomplete fetch)
    const ac = new AbortController();
    const origFetch = gateway.fetchIssueCommentsPage.bind(gateway);
    gateway.fetchIssueCommentsPage = async (id, after, sig) => {
      const p = await origFetch(id, after, sig);
      if (!after) ac.abort();
      return p;
    };
    state.commentPageSize = 1;
    await pullIssueComments(db, gateway, "PVTI_350", { force: true, signal: ac.signal });
    gateway.fetchIssueCommentsPage = origFetch;
    state.commentPageSize = 100;
    expect((await getCommentsForItem(db, "PVTI_350")).map((c) => c.remoteCommentId)).toEqual(["IC_1", "IC_3"]);

    // 5. Retry after network drop AFTER GitHub commit deduplicates without double-posting (including CRLF normalization)
    state.failAfterCommitOnceOn = "addComment";
    await createLocalComment(db, "PVTI_350", "Line 1\nLine 2");
    await engine.syncNow(); // commits on fake GitHub, then throws status 0
    expect(state.calls.filter((c) => c === "addComment:I_350")).toHaveLength(1);
    expect((await getCommentsForItem(db, "PVTI_350")).some((c) => c.syncStatus === "pending_create")).toBe(true);

    // Next drain recovers via fetchRecentIssueComments without calling addComment a second time!
    await engine.syncNow();
    expect(state.calls.filter((c) => c === "addComment:I_350")).toHaveLength(1);
    expect(state.calls).toContain("recentComments:I_350");
    expect((await getCommentsForItem(db, "PVTI_350")).every((c) => c.syncStatus === "synced")).toBe(true);
    expect(state.commentsByIssueId.get("I_350")).toHaveLength(3);

    // 6. Permanent error -> inline retry recovers cleanly
    state.permanentFailOn = "addComment";
    const cFail = await createLocalComment(db, "PVTI_350", "Will fail once");
    await engine.syncNow();
    expect((await getCommentsForItem(db, "PVTI_350")).find((c) => c.localId === cFail.localId)?.syncStatus).toBe("error");
    state.permanentFailOn = undefined;
    await retryFailedComment(db, cFail.localId);
    await engine.syncNow();
    expect((await getCommentsForItem(db, "PVTI_350")).find((c) => c.localId === cFail.localId)?.syncStatus).toBe("synced");

    engine.dispose();
  });

  it("chains offline comment dependencies, repoints on discard, cleans on revert, and rehomes across repos", async () => {
    db = createNodeSqliteDb();
    const media = createMemoryMediaStore();
    const remoteA = createFakeGitHub([makeRemoteItem(10, { title: "Existing A" })]);
    remoteA.state.commentsByIssueId.set("I_10", [
      { id: "IC_A1", authorLogin: "alice", body: "Synced on A", url: "https://gh/a1", createdAt: "2026-12-01T00:00:00Z", isMinimized: false },
    ]);
    remoteA.state.items[0].commentsCount = 1;

    const engineA = createSyncEngine({ db, mediaStore: media, getGateway: () => remoteA.gateway, isNavigatorOnline: () => true });
    await engineA.start();
    await engineA.ensureCommentsFresh("PVTI_10");
    engineA.dispose();

    // Create offline item + 2 offline replies -> discard reply 1 -> reply 2 must stay chained to CREATE_ITEM!
    const localDraft = await createLocalItem(db, makeDraft({ title: "Offline Parent" }));
    const c1 = await createLocalComment(db, localDraft.localId, "First reply");
    const c2 = await createLocalComment(db, localDraft.localId, `Second reply referencing #10`);
    const jobsBefore = await getOutboxJobs(db);
    const parentJob = jobsBefore.find((j) => j.opType === "CREATE_ITEM" && j.entityLocalId === localDraft.localId)!;
    const c1Job = jobsBefore.find((j) => j.entityLocalId === c1.localId)!;
    const c2Job = jobsBefore.find((j) => j.entityLocalId === c2.localId)!;
    expect(c1Job.dependsOnId).toBe(parentJob.id);
    expect(c2Job.dependsOnId).toBe(c1Job.id);

    await discardLocalComment(db, c1.localId);
    const c2AfterDiscard = (await getOutboxJobs(db)).find((j) => j.entityLocalId === c2.localId)!;
    expect(c2AfterDiscard.dependsOnId).toBe(parentJob.id);

    // Reverting another unsynced item also cleans its queued comment outbox jobs
    const doomed = await createLocalItem(db, makeDraft({ title: "Will Revert" }));
    await createLocalComment(db, doomed.localId, "Orphan candidate");
    await revertItemToServerState(db, doomed.localId);
    expect((await getOutboxJobs(db)).some((j) => j.payload.itemLocalId === doomed.localId)).toBe(false);

    // Cross-repo rehome drops synced Repo A comments, resets commentsCount, and preserves + re-queues pending reply onto Repo B
    const remoteB = createFakeGitHub([]);
    remoteB.gateway.config.repo = "paper-db-target";
    remoteB.gateway.config.projectNumber = 12;
    const bootB = await remoteB.gateway.bootstrap();
    await rehomeLocalForRemote(db, media, bootB, { sameRepo: false });

    expect(await getCommentsForItem(db, "PVTI_10")).toEqual([]);
    expect((await getItemByLocalId(db, "PVTI_10"))?.commentsCount).toBe(0);
    expect((await getCommentsForItem(db, localDraft.localId)).map((c) => c.localId)).toEqual([c2.localId]);

    const engineB = createSyncEngine({ db, mediaStore: media, getGateway: () => remoteB.gateway, isNavigatorOnline: () => true });
    await engineB.syncNow({ forceFullCold: true });

    const createdParentB = remoteB.state.items.find((i) => i.snapshot.title === "Offline Parent")!;
    const createdExistingB = remoteB.state.items.find((i) => i.snapshot.title === "Existing A")!;
    const commentsOnParentB = remoteB.state.commentsByIssueId.get(createdParentB.issueId!) ?? [];
    expect(commentsOnParentB).toHaveLength(1);
    expect(commentsOnParentB[0].body).toContain(`#${createdExistingB.issueNumber}`);
    engineB.dispose();
  });

  it("enters pulling_meta synchronously on start() and syncNow() with no idle gap before pull", async () => {
    db = createNodeSqliteDb();
    const { gateway } = createFakeGitHub([makeRemoteItem(1, { title: "Remote item" })]);
    const engine = createSyncEngine({ db, mediaStore: createMemoryMediaStore(), getGateway: () => gateway, isNavigatorOnline: () => true });

    const phases: string[] = [];
    const sub = engine.status$.subscribe((s) => {
      if (phases[phases.length - 1] !== s.phase) phases.push(s.phase);
    });

    const startPromise = engine.start();
    // Synchronously busy before first SQLite await resolves
    expect(engine.getStatus().phase).toBe("pulling_meta");
    await startPromise;
    expect(phases).toEqual(["idle", "pulling_meta", "pulling_items", "idle"]);

    const syncPromise = engine.syncNow();
    expect(engine.getStatus().phase).toBe("pulling_meta");
    await syncPromise;
    expect(engine.getStatus().phase).toBe("idle");

    sub.unsubscribe();
    engine.dispose();
  });

  it("keeps local drafts untouched across pull/push, rewrites #local refs inside drafts, and remaps without publishing on rehome", async () => {
    db = createNodeSqliteDb();
    const media = createMemoryMediaStore();
    const remoteA = createFakeGitHub([makeRemoteItem(10, { title: "Existing Remote", fields: { F_STATUS: "Todo" } })]);
    const engineA = createSyncEngine({ db, mediaStore: media, getGateway: () => remoteA.gateway, isNavigatorOnline: () => true });
    await engineA.start();

    // Create a pending_create item AND a local draft with deferred media + new label + #local ref to the pending item
    const pending = await createLocalItem(db, makeDraft({ title: "Will Sync" }));
    const draftImg = await saveLocalMedia(db, media, new Uint8Array([7, 8, 9]), "image/png", undefined, { deferUpload: true });
    const draftId = "local-draft-1";
    await saveLocalDraft(
      db,
      draftId,
      makeDraft({
        title: "Unfinished Thought",
        body: `See #local:${pending.localId} and #10 ![img](opfs://${draftImg.filename})`,
        labels: ["DraftOnlyLabel"],
        fields: { F_STATUS: "Todo" },
      }),
    );

    // Sync pushes pending item, pulls remote, and NEVER pushes the draft, its label, or its deferred image
    await engineA.syncNow({ forceFullCold: true });
    expect(remoteA.state.items.some((i) => i.snapshot.title === "Unfinished Thought")).toBe(false);
    expect(remoteA.state.calls.some((c) => c.includes("DraftOnlyLabel"))).toBe(false);
    expect(remoteA.state.calls.some((c) => c.startsWith("uploadMedia:"))).toBe(false);

    // Draft survives cold pull AND has its #local:<pending> ref cleanly rewritten to the synced issue number
    const syncedPending = (await getItemByLocalId(db, pending.localId))!;
    const draftAfterSync = (await getItemByLocalId(db, draftId))!;
    expect(draftAfterSync.syncStatus).toBe("draft");
    expect(draftAfterSync.body).toContain(`#${syncedPending.issueNumber}`);
    expect(await getOutboxJobs(db)).toEqual([]);
    engineA.dispose();

    // Rehoming to Remote B (different project field IDs) remaps draft fields while keeping sync_status = 'draft' and zero draft outbox jobs
    const remoteB = createFakeGitHub([]);
    remoteB.gateway.config.repo = "paper-db-target";
    remoteB.gateway.config.projectNumber = 12;
    remoteB.state.fields = [{ id: "FB_STATUS", name: "Status", dataType: "SINGLE_SELECT", options: [{ id: "OB_1", name: "Todo", color: "BLUE" }] }];
    const bootB = await remoteB.gateway.bootstrap();
    const rehomeRes = await rehomeLocalForRemote(db, media, bootB, { sameRepo: false });
    expect(rehomeRes.itemCount).toBe(2);

    const draftAfterRehome = (await getItemByLocalId(db, draftId))!;
    expect(draftAfterRehome.syncStatus).toBe("draft");
    expect(draftAfterRehome.fields).toEqual({ FB_STATUS: "Todo" });
    const outboxAfterRehome = await getOutboxJobs(db);
    expect(outboxAfterRehome.some((j) => j.entityLocalId === draftId)).toBe(false);
    expect(outboxAfterRehome.some((j) => j.opType === "UPLOAD_MEDIA")).toBe(false);
    expect(outboxAfterRehome.some((j) => j.opType === "CREATE_LABEL" && j.payload.name === "DraftOnlyLabel")).toBe(false);
  });
});
