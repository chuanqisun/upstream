import {
  flattenFieldsText,
  getItemUpdatedAt,
  orderProjectFields,
  type FieldValue,
  type ItemDraft,
  type KnowledgeItem,
  type KnowledgeItemSummary,
  type ProjectFieldRecord,
  type ProjectViewRecord,
} from "./item";
import { extractDoiCore } from "./text";

interface FilterClause {
  negated: boolean;
  qualifier: string | null;
  values: string[];
}

function slug(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

function tokenizeFilter(raw: string): FilterClause[] {
  const clauses: FilterClause[] = [];
  const re = /(-?)(?:([a-zA-Z0-9_-]+):)?(?:"([^"]*)"|([^\s]+))/g;

  for (const m of raw.matchAll(re)) {
    const negated = m[1] === "-";
    const qualifier = m[2] ? m[2].toLowerCase() : null;
    const rawVal = m[3] ?? m[4] ?? "";
    if (!rawVal) continue;
    const values =
      m[3] !== undefined
        ? [rawVal]
        : rawVal
            .split(",")
            .map((v) => v.trim())
            .filter(Boolean);
    clauses.push({ negated, qualifier, values });
  }
  return clauses;
}

function resolveFieldByQualifier(qualifier: string, fields: readonly ProjectFieldRecord[]): ProjectFieldRecord | undefined {
  const target = slug(qualifier);
  return fields.find((f) => slug(f.name) === target);
}

function valueMatchesToken(val: FieldValue | undefined, token: string): boolean {
  if (val == null) return false;
  const lower = token.toLowerCase();

  if (typeof val === "number") {
    const range = token.match(/^(-?\d+(?:\.\d+)?)\.\.(-?\d+(?:\.\d+)?)$/);
    if (range) return val >= Number(range[1]) && val <= Number(range[2]);
    const cmp = token.match(/^(>=|<=|>|<)(-?\d+(?:\.\d+)?)$/);
    if (cmp) {
      const n = Number(cmp[2]);
      if (cmp[1] === ">=") return val >= n;
      if (cmp[1] === "<=") return val <= n;
      if (cmp[1] === ">") return val > n;
      return val < n;
    }
    return val === Number(token);
  }

  if (Array.isArray(val)) {
    return val.some((v) => v.toLowerCase() === lower);
  }

  return val.toLowerCase() === lower || val.toLowerCase().includes(lower);
}

function evaluateClause(item: KnowledgeItem, clause: FilterClause, fields: readonly ProjectFieldRecord[]): boolean {
  const { qualifier, values } = clause;
  if (!qualifier) {
    const hay = `${item.title} ${item.body} ${item.labels.join(" ")} ${flattenFieldsText(item.fields)}`.toLowerCase();
    return values.some((v) => hay.includes(v.toLowerCase()));
  }

  if (qualifier === "label") {
    const itemLabels = new Set(item.labels.map((l) => l.toLowerCase()));
    return values.some((v) => itemLabels.has(v.toLowerCase()));
  }

  if (qualifier === "is") {
    return values.some((v) => {
      const lv = v.toLowerCase();
      if (lv === "open") return item.state === "OPEN";
      if (lv === "closed") return item.state === "CLOSED";
      if (lv === "issue") return item.itemType === "ISSUE";
      if (lv === "draft") return item.itemType === "DRAFT_ISSUE";
      if (lv === "pr") return item.itemType === "PULL_REQUEST";
      return true;
    });
  }

  if (qualifier === "no" || qualifier === "has") {
    const wantEmpty = qualifier === "no";
    return values.some((v) => {
      const lv = v.toLowerCase();
      if (lv === "label" || lv === "labels") return wantEmpty ? item.labels.length === 0 : item.labels.length > 0;
      const f = resolveFieldByQualifier(lv, fields);
      if (!f) return true;
      const val = item.fields[f.id];
      const empty = val == null || val === "" || (Array.isArray(val) && val.length === 0);
      return wantEmpty ? empty : !empty;
    });
  }

  const field = resolveFieldByQualifier(qualifier, fields);
  if (!field) return true; // Gracefully ignore unsupported server-only qualifiers (e.g. assignee/milestone)
  const val = item.fields[field.id];
  return values.some((v) => valueMatchesToken(val, v));
}

export function matchesViewFilter(item: KnowledgeItem, filter: string, fields: readonly ProjectFieldRecord[]): boolean {
  if (!filter.trim()) return true;
  for (const clause of tokenizeFilter(filter)) {
    const hit = evaluateClause(item, clause, fields);
    if (clause.negated ? hit : !hit) return false;
  }
  return true;
}

export function findPrimarySelectField(fields: readonly ProjectFieldRecord[]): ProjectFieldRecord | null {
  return (
    fields.find((f) => f.dataType === "SINGLE_SELECT" && f.name.trim().toLowerCase() === "status") ?? fields.find((f) => f.dataType === "SINGLE_SELECT") ?? null
  );
}

export function getViewVisibleFields(view: ProjectViewRecord | null, fields: readonly ProjectFieldRecord[]): ProjectFieldRecord[] {
  return orderProjectFields(fields, view).primary;
}

export function createDraftFromContext(
  rawInput: string,
  activeView: ProjectViewRecord | null,
  fields: readonly ProjectFieldRecord[],
  labels: readonly { name: string }[],
): ItemDraft {
  const draft: ItemDraft = {
    title: "",
    body: "",
    state: "OPEN",
    labels: [],
    fields: {},
  };

  // Pre-fill positive single-value constraints from the active GitHub view filter
  if (activeView?.filter) {
    const labelByLower = new Map(labels.map((l) => [l.name.toLowerCase(), l.name]));
    for (const clause of tokenizeFilter(activeView.filter)) {
      if (clause.negated || !clause.qualifier || clause.values.length !== 1) continue;
      const val = clause.values[0];
      if (clause.qualifier === "label") {
        const canonical = labelByLower.get(val.toLowerCase()) ?? val;
        if (!draft.labels.some((l) => l.toLowerCase() === canonical.toLowerCase())) {
          draft.labels.push(canonical);
        }
      } else {
        const field = resolveFieldByQualifier(clause.qualifier, fields);
        if (!field) continue;
        if (field.dataType === "SINGLE_SELECT" || field.dataType === "ITERATION") {
          const opt = field.options.find((o) => o.name.toLowerCase() === val.toLowerCase());
          if (opt) draft.fields[field.id] = opt.name;
        } else if (field.dataType === "MULTI_SELECT") {
          const opt = field.options.find((o) => o.name.toLowerCase() === val.toLowerCase());
          if (opt) draft.fields[field.id] = [opt.name];
        }
      }
    }
  }

  // If user pasted a URL/DOI and the project has a matching TEXT field, pre-fill it cleanly
  const text = rawInput.trim();
  const urlMatch = text.match(/https?:\/\/\S+/);
  const firstUrl = urlMatch ? urlMatch[0].replace(/[),.;]+$/, "") : "";
  const isDoi = Boolean(extractDoiCore(text)) && (/doi\.org|\/doi\//i.test(text) || text.startsWith("10."));

  if (firstUrl || isDoi) {
    const textFields = fields.filter((f) => f.dataType === "TEXT");
    const targetField = isDoi
      ? (textFields.find((f) => /\bdoi\b/i.test(f.name)) ?? textFields.find((f) => /\b(link|url)\b/i.test(f.name)))
      : textFields.find((f) => /\b(link|url)\b/i.test(f.name));
    const urlVal = firstUrl || `https://doi.org/${text}`;
    if (targetField) {
      draft.fields[targetField.id] = urlVal;
      draft.title = urlMatch ? text.replace(urlMatch[0], "").trim() : "";
      return draft;
    }
  }

  draft.title = text;
  return draft;
}

export type SortDir = "asc" | "desc";
export type SortKey = "num" | "title" | "labels" | "updated" | (string & {});
export interface SortState {
  key: SortKey;
  dir: SortDir;
}

const BUILTIN_SORT_KEYS = new Set<string>(["num", "title", "labels", "updated"]);
const SORT_PARAM_RE = /^([a-zA-Z0-9_-]{1,64})\.(asc|desc)$/;
const COLLATOR = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

export function fieldSortKey(field: Pick<ProjectFieldRecord, "id" | "name">): SortKey {
  const s = slug(field.name);
  return s && !BUILTIN_SORT_KEYS.has(s) ? s : field.id;
}

export function parseSortParam(raw: string | null): SortState | null {
  const m = raw ? raw.match(SORT_PARAM_RE) : null;
  return m ? { key: m[1], dir: m[2] as SortDir } : null;
}

export function formatSortParam(sort: SortState | null): string | null {
  return sort && SORT_PARAM_RE.test(`${sort.key}.${sort.dir}`) ? `${sort.key}.${sort.dir}` : null;
}

export function nextSortState(cur: SortState | null, key: SortKey, defaultDir: SortDir = "asc"): SortState | null {
  if (!cur || cur.key !== key) return { key, dir: defaultDir };
  if (cur.dir === defaultDir) return { key, dir: defaultDir === "asc" ? "desc" : "asc" };
  return null;
}

export function sortItems<T extends KnowledgeItemSummary>(items: readonly T[], sort: SortState | null, fields: readonly ProjectFieldRecord[]): T[] {
  if (!sort || items.length < 2) return [...items];

  const sign = sort.dir === "asc" ? 1 : -1;
  const field = BUILTIN_SORT_KEYS.has(sort.key) ? undefined : fields.find((f) => fieldSortKey(f) === sort.key);
  const optionRank =
    field && (field.dataType === "SINGLE_SELECT" || field.dataType === "ITERATION") && field.options.length > 0
      ? new Map(field.options.map((o, i) => [o.name.toLowerCase(), i]))
      : null;

  const extract = (it: T): number | string | null => {
    if (sort.key === "num") return it.issueNumber;
    if (sort.key === "title") return it.title.trim() || null;
    if (sort.key === "labels") return it.labels.length ? it.labels.join(", ") : null;
    if (sort.key === "updated") {
      const ms = Date.parse(getItemUpdatedAt(it));
      return Number.isNaN(ms) ? null : ms;
    }
    if (!field) return null;

    const val = it.fields[field.id];
    if (val == null || val === "") return null;
    if (typeof val === "number") return Number.isFinite(val) ? val : null;
    if (Array.isArray(val)) return val.length ? val.join(", ") : null;
    if (optionRank) {
      const rank = optionRank.get(val.toLowerCase());
      if (rank !== undefined) return rank;
    }
    return val;
  };

  const keyed = items.map((item) => ({ item, val: extract(item) }));
  keyed.sort((a, b) => {
    if (a.val === null && b.val === null) return 0;
    if (a.val === null) return 1;
    if (b.val === null) return -1;
    if (typeof a.val === "number" && typeof b.val === "number") return (a.val - b.val) * sign;
    return COLLATOR.compare(String(a.val), String(b.val)) * sign;
  });
  return keyed.map((k) => k.item);
}
