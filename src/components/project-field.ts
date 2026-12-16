import { html, nothing, type TemplateResult } from "lit";
import {
  formatFieldValue,
  formatItemNum,
  formatItemTitle,
  itemRefFromItem,
  type FieldValue,
  type ItemRef,
  type KnowledgeItem,
  type LabelRecord,
  type ProjectFieldRecord,
  type SyncItemStatus,
} from "../domain/item";
import { icon, renderPill, renderPillPicker } from "../ui-kit";

const TEXT_LINK_RE = /(https?:\/\/[^\s<>]+|\b10\.\d{4,9}\/[^\s<>]+)/g;

function renderTextWithLinks(text: string): Array<string | TemplateResult> {
  if (!text) return [""];
  return text.split(TEXT_LINK_RE).map((part) => {
    if (!part) return "";
    if (/^https?:\/\//i.test(part)) {
      const clean = part.replace(/[),.;]+$/, "");
      return html`<a href=${clean} target="_blank" rel="noreferrer">${clean}</a>${part.slice(clean.length)}`;
    }
    if (/^10\.\d{4,9}\//.test(part)) {
      const clean = part.replace(/[),.;]+$/, "");
      return html`<a href=${`https://doi.org/${clean}`} target="_blank" rel="noreferrer">${clean}</a>${part.slice(clean.length)}`;
    }
    return part;
  });
}

const OPTION_COLORS = new Set(["gray", "blue", "green", "yellow", "orange", "red", "pink", "purple"]);

export function formatFullTimestamp(iso: string): string {
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? "" : new Date(ms).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

export function labelColorCss(colorHex: string | undefined): string {
  const clean = colorHex?.replace(/^#/, "").trim();
  return clean && /^[0-9a-f]{3,8}$/i.test(clean) ? `#${clean}` : "var(--fgColor-muted)";
}

export function optionColorCss(field: ProjectFieldRecord | undefined, optionName: string): string {
  const opt = field?.options.find((o) => o.name.toLowerCase() === optionName.toLowerCase());
  const c = opt?.color?.toLowerCase();
  return c && OPTION_COLORS.has(c) ? `var(--opt-${c})` : "var(--fgColor-muted)";
}

export function renderLabelPill(name: string, labelMap?: ReadonlyMap<string, LabelRecord>): TemplateResult {
  return renderPill({ label: name, color: labelColorCss(labelMap?.get(name.toLowerCase())?.color), dot: true });
}

export function itemStateMeta(item: Pick<KnowledgeItem, "state" | "itemType"> & { syncStatus?: SyncItemStatus }): {
  kind: "OPEN" | "CLOSED" | "DRAFT";
  label: string;
  iconName: "issue-opened" | "issue-closed" | "issue-draft";
} {
  if (item.syncStatus === "draft" || item.itemType === "DRAFT_ISSUE") {
    return { kind: "DRAFT", label: "Draft", iconName: "issue-draft" };
  }
  if (item.state === "CLOSED") {
    return { kind: "CLOSED", label: "Closed", iconName: "issue-closed" };
  }
  return { kind: "OPEN", label: "Open", iconName: "issue-opened" };
}

export function renderItemStateIcon(item: Pick<KnowledgeItem, "state" | "itemType"> & { syncStatus?: SyncItemStatus }, size: 14 | 16 = 16): TemplateResult {
  const meta = itemStateMeta(item);
  return html`<span class="state-ic" data-state=${meta.kind}>${icon(meta.iconName, size)}</span>`;
}

export function buildItemHref(ref: ItemRef): string {
  const params = new URLSearchParams();
  if (typeof location !== "undefined" && new URLSearchParams(location.search).get("demo") === "true") {
    params.set("demo", "true");
  }
  params.set("item", ref);
  const base = typeof location !== "undefined" ? location.pathname : "./";
  return `${base}?${params.toString()}`;
}

export function handleSpaLinkClick(e: MouseEvent, onNavigate: () => void): void {
  if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
  e.preventDefault();
  onNavigate();
}

export function renderItemRefLink(
  item: Pick<KnowledgeItem, "localId" | "issueNumber" | "title"> & { syncStatus?: SyncItemStatus },
  onNavigate: (ref: ItemRef) => void,
  variant: "inline" | "card" = "inline",
): TemplateResult {
  const ref = itemRefFromItem(item);
  return html`
    <a
      href=${buildItemHref(ref)}
      class=${variant === "card" ? "item-ref item-ref-card" : "item-ref"}
      @click=${(e: MouseEvent) => handleSpaLinkClick(e, () => onNavigate(ref))}
    >
      <span class="ref-num mono tabular">${formatItemNum(item)}</span>
      <span class="lbl">${formatItemTitle({ title: item.title, syncStatus: item.syncStatus ?? "synced" })}</span>
    </a>
  `;
}

export function renderFieldValue(field: ProjectFieldRecord | undefined, val: FieldValue | undefined, opts?: { compact?: boolean }): unknown {
  const formatted = formatFieldValue(val);
  if (!formatted) return html`<span class="empty-val">—</span>`;

  if (field?.dataType === "SINGLE_SELECT" && typeof val === "string") {
    return renderPill({ label: val, color: optionColorCss(field, val) });
  }
  if (field?.dataType === "MULTI_SELECT" && Array.isArray(val)) {
    const pills = val.map((v) => renderPill({ label: v, color: optionColorCss(field, v) }));
    return opts?.compact ? html`<div class="pill-row" title=${val.join(", ")}>${pills}</div>` : html`<div class="pill-wrap">${pills}</div>`;
  }
  if (opts?.compact) return formatted;
  if (field?.dataType === "TEXT" || (!field && typeof val === "string")) {
    return html`<span class="mono">${renderTextWithLinks(formatted)}</span>`;
  }
  return html`<span class="mono tabular">${formatted}</span>`;
}

export function renderFieldControl(
  field: ProjectFieldRecord,
  val: FieldValue | undefined,
  onChange: (next: FieldValue) => void,
  idPrefix = "f",
): TemplateResult | typeof nothing {
  if (field.dataType === "MULTI_SELECT" || (field.dataType === "SINGLE_SELECT" && field.options.length > 0 && field.options.length <= 6)) {
    const multi = field.dataType === "MULTI_SELECT";
    const current = multi ? (Array.isArray(val) ? val : []) : typeof val === "string" ? [val] : [];
    const selected = new Set(current);
    return html`
      <div class="form-field">
        <label>${field.name}</label>
        ${renderPillPicker({
          ariaLabel: field.name,
          options: field.options.map((opt) => ({ value: opt.name, label: opt.name, color: optionColorCss(field, opt.name) })),
          selected,
          onToggle: (name) => {
            const active = selected.has(name);
            const next = multi ? (active ? current.filter((x) => x !== name) : [...current, name]) : active ? null : name;
            onChange(next);
          },
        })}
      </div>
    `;
  }

  if (field.dataType === "SINGLE_SELECT" || field.dataType === "ITERATION") {
    const current = typeof val === "string" ? val : "";
    const inputId = `${idPrefix}-${field.id}`;
    return html`
      <div class="form-field">
        <label for=${inputId}>${field.name}</label>
        <select id=${inputId} @change=${(e: Event) => onChange((e.currentTarget as HTMLSelectElement).value || null)}>
          <option value="" ?selected=${!current}>—</option>
          ${field.options.map(
            (opt) =>
              html`<option value=${opt.name} ?selected=${current === opt.name}>
                ${opt.name}${field.dataType === "ITERATION" && opt.description ? ` (${opt.description})` : ""}
              </option>`,
          )}
        </select>
      </div>
    `;
  }

  if (field.dataType === "TEXT" || field.dataType === "NUMBER" || field.dataType === "DATE") {
    const type = field.dataType === "NUMBER" ? "number" : field.dataType === "DATE" ? "date" : "text";
    const strVal = typeof val === "number" ? String(val) : typeof val === "string" ? val : "";
    const inputId = `${idPrefix}-${field.id}`;
    return html`
      <div class="form-field">
        <label for=${inputId}>${field.name}</label>
        <input
          id=${inputId}
          type=${type}
          step=${type === "number" ? "any" : nothing}
          .value=${strVal}
          @input=${(e: InputEvent) => {
            const el = e.currentTarget as HTMLInputElement;
            if (type === "number" && el.validity.badInput) return;
            const raw = el.value;
            onChange(type === "number" ? (raw.trim() === "" ? null : Number(raw)) : raw || null);
          }}
        />
      </div>
    `;
  }

  return nothing;
}
