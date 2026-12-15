import { describe, expect, it } from "vitest";
import type { KnowledgeItemSummary, ProjectFieldRecord, ProjectViewRecord } from "./item";
import {
  createDraftFromContext,
  fieldSortKey,
  findPrimarySelectField,
  formatSortParam,
  getViewVisibleFields,
  matchesViewFilter,
  nextSortState,
  parseSortParam,
  sortItems,
} from "./view-filter";

const FIELDS: ProjectFieldRecord[] = [
  {
    id: "F_STATUS",
    name: "Status",
    dataType: "SINGLE_SELECT",
    options: [
      { id: "O_TODO", name: "Todo" },
      { id: "O_PROG", name: "In Progress" },
      { id: "O_DONE", name: "Done" },
    ],
  },
  { id: "F_PRIORITY", name: "Priority", dataType: "NUMBER", options: [] },
  {
    id: "F_TAGS",
    name: "Domains",
    dataType: "MULTI_SELECT",
    options: [
      { id: "O_AI", name: "GenAI" },
      { id: "O_FAB", name: "Fab" },
    ],
  },
  { id: "F_LINK", name: "Link", dataType: "TEXT", options: [] },
  { id: "F_DOI", name: "DOI", dataType: "TEXT", options: [] },
  { id: "F_TITLE", name: "Title", dataType: "TITLE", options: [] },
];

function makeItem(overrides: Partial<KnowledgeItemSummary> = {}): KnowledgeItemSummary {
  return {
    localId: "id-1",
    projectItemId: "PVTI_1",
    fullDatabaseId: "1001",
    issueId: "I_1",
    issueNumber: 1,
    itemType: "ISSUE",
    isArchived: false,
    url: "",
    remoteUpdatedAt: "",
    localUpdatedAt: "",
    baseSnapshot: null,
    dirtyFields: [],
    conflictRemote: null,
    syncStatus: "synced",
    syncError: "",
    commentsCount: 0,
    commentsFetchedAt: "",
    isLocked: false,
    title: "Embodied Prompt Instruments",
    body: "CHI paper about tangible AI",
    state: "OPEN",
    labels: ["Paper", "Research"],
    fields: { F_STATUS: "Todo", F_PRIORITY: 4, F_TAGS: ["GenAI"] },
    outgoingCount: 0,
    incomingCount: 0,
    ...overrides,
  };
}

describe("Dynamic GitHub ProjectV2 View Filter Engine", () => {
  it("evaluates labels, negation, comma OR, quotes, is:, no:/has:, numeric ranges, and free text", () => {
    const item = makeItem();

    expect(matchesViewFilter(item, "", FIELDS)).toBe(true);
    expect(matchesViewFilter(item, "label:paper", FIELDS)).toBe(true);
    expect(matchesViewFilter(item, "label:Tech,Paper", FIELDS)).toBe(true);
    expect(matchesViewFilter(item, "-label:UROP label:Paper", FIELDS)).toBe(true);
    expect(matchesViewFilter(item, "-label:Paper", FIELDS)).toBe(false);

    expect(matchesViewFilter(item, 'status:"Todo" is:open is:issue', FIELDS)).toBe(true);
    expect(matchesViewFilter(item, '-status:"In Progress"', FIELDS)).toBe(true);
    expect(matchesViewFilter(item, "is:closed", FIELDS)).toBe(false);

    expect(matchesViewFilter(item, "priority:>=4", FIELDS)).toBe(true);
    expect(matchesViewFilter(item, "priority:1..3", FIELDS)).toBe(false);
    expect(matchesViewFilter(item, "domains:GenAI", FIELDS)).toBe(true);
    expect(matchesViewFilter(item, "no:doi has:status", FIELDS)).toBe(true);
    expect(matchesViewFilter(item, "has:doi", FIELDS)).toBe(false);
    expect(matchesViewFilter(item, "tangible", FIELDS)).toBe(true);
    expect(matchesViewFilter(item, "assignee:@me label:Paper", FIELDS)).toBe(true); // Unknown qualifiers gracefully ignored
  });

  it("finds primary select field and respects view visibleFieldIds ordering", () => {
    expect(findPrimarySelectField(FIELDS)?.id).toBe("F_STATUS");

    const view: ProjectViewRecord = {
      id: "V_1",
      number: 2,
      name: "Papers",
      layout: "TABLE_LAYOUT",
      filter: "label:Paper",
      visibleFieldIds: ["F_TITLE", "F_DOI", "F_STATUS"],
    };
    expect(getViewVisibleFields(view, FIELDS).map((f) => f.id)).toEqual(["F_DOI", "F_STATUS"]);
    expect(getViewVisibleFields(null, FIELDS).map((f) => f.id)).toEqual(["F_STATUS", "F_PRIORITY", "F_TAGS", "F_LINK", "F_DOI"]);
  });

  it("pre-fills positive view constraints and URL/DOI text fields on create", () => {
    const paperView: ProjectViewRecord = {
      id: "V_PAPER",
      number: 3,
      name: "Papers",
      layout: "TABLE_LAYOUT",
      filter: 'label:paper status:"In Progress" -label:archive',
      visibleFieldIds: ["F_DOI", "F_STATUS"],
    };

    const doiDraft = createDraftFromContext("https://doi.org/10.1145/3706598.3713924", paperView, FIELDS, [{ name: "Paper" }]);
    expect(doiDraft.labels).toEqual(["Paper"]);
    expect(doiDraft.fields).toEqual({
      F_STATUS: "In Progress",
      F_DOI: "https://doi.org/10.1145/3706598.3713924",
    });
    expect(doiDraft.title).toBe("");

    const linkDraft = createDraftFromContext("Cactus https://cactuscompute.com/", null, FIELDS, []);
    expect(linkDraft.fields).toEqual({ F_LINK: "https://cactuscompute.com/" });
    expect(linkDraft.title).toBe("Cactus");
  });

  it("cycles sort states and sorts all column types with empty values pinned to the bottom", () => {
    expect(nextSortState(null, "title", "asc")).toEqual({ key: "title", dir: "asc" });
    expect(nextSortState({ key: "title", dir: "asc" }, "title", "asc")).toEqual({ key: "title", dir: "desc" });
    expect(nextSortState({ key: "title", dir: "desc" }, "title", "asc")).toBeNull();
    expect(nextSortState({ key: "title", dir: "asc" }, "num", "desc")).toEqual({ key: "num", dir: "desc" });

    const a = makeItem({
      localId: "a",
      issueNumber: 10,
      title: "Paper 10",
      labels: ["Tech"],
      fields: { F_STATUS: "Done", F_PRIORITY: 2 },
      remoteUpdatedAt: "2026-12-12T10:00:00Z",
    });
    const b = makeItem({
      localId: "b",
      issueNumber: 2,
      title: "paper 2",
      labels: [],
      fields: { F_STATUS: "Todo", F_PRIORITY: 10 },
      remoteUpdatedAt: "",
      localUpdatedAt: "",
    });
    const c = makeItem({
      localId: "c",
      issueNumber: null,
      title: "Alpha",
      labels: ["Idea"],
      fields: { F_STATUS: "In Progress" },
      syncStatus: "pending_create",
      localUpdatedAt: "2026-12-14T12:00:00Z",
    });
    const rows = [a, b, c];

    // Natural case-insensitive title sort (Paper 2 < Paper 10)
    expect(sortItems(rows, { key: "title", dir: "asc" }, FIELDS).map((i) => i.localId)).toEqual(["c", "b", "a"]);

    // Issue number: nulls (local drafts) always stay at bottom in both directions
    expect(sortItems(rows, { key: "num", dir: "desc" }, FIELDS).map((i) => i.localId)).toEqual(["a", "b", "c"]);
    expect(sortItems(rows, { key: "num", dir: "asc" }, FIELDS).map((i) => i.localId)).toEqual(["b", "a", "c"]);

    // Empty labels pinned to bottom even on descending sort
    expect(sortItems(rows, { key: "labels", dir: "desc" }, FIELDS).map((i) => i.localId)).toEqual(["a", "c", "b"]);

    // Updated: newest first on desc, oldest first on asc, empty timestamps pinned to bottom
    expect(sortItems(rows, { key: "updated", dir: "desc" }, FIELDS).map((i) => i.localId)).toEqual(["c", "a", "b"]);
    expect(sortItems(rows, { key: "updated", dir: "asc" }, FIELDS).map((i) => i.localId)).toEqual(["a", "c", "b"]);

    // SINGLE_SELECT sorts by GitHub option order (Todo < In Progress < Done), not alphabetically
    expect(sortItems(rows, { key: "status", dir: "asc" }, FIELDS).map((i) => i.localId)).toEqual(["b", "c", "a"]);

    // NUMBER sorts numerically (2 < 10) with missing values pinned to bottom
    expect(sortItems(rows, { key: "priority", dir: "asc" }, FIELDS).map((i) => i.localId)).toEqual(["a", "b", "c"]);
    expect(sortItems(rows, { key: "priority", dir: "desc" }, FIELDS).map((i) => i.localId)).toEqual(["b", "a", "c"]);

    // Human-readable sort keys, fallback on non-ASCII/built-in collision, and URL param round-trip
    expect(fieldSortKey({ id: "F_PUB", name: "Published on" })).toBe("published-on");
    expect(fieldSortKey({ id: "F_NUM", name: "Num" })).toBe("F_NUM");
    expect(fieldSortKey({ id: "F_EMOJI", name: "🔥" })).toBe("F_EMOJI");

    expect(parseSortParam("published-on.desc")).toEqual({ key: "published-on", dir: "desc" });
    expect(parseSortParam("updated.asc")).toEqual({ key: "updated", dir: "asc" });
    expect(parseSortParam("invalid")).toBeNull();
    expect(parseSortParam("status.up")).toBeNull();
    expect(formatSortParam({ key: "published-on", dir: "desc" })).toBe("published-on.desc");
    expect(formatSortParam(null)).toBeNull();
  });
});
