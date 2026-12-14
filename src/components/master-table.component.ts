import { html, nothing } from "lit";
import { ref } from "lit/directives/ref.js";
import { repeat } from "lit/directives/repeat.js";
import { combineLatest, map, Observable } from "rxjs";
import { playSfx } from "../audio/sfx";
import {
  fieldKey,
  formatFieldValue,
  formatItemNum,
  getItemUpdatedAt,
  type KnowledgeItemSummary,
  type LabelRecord,
  type ProjectFieldRecord,
} from "../domain/item";
import type { SortDir, SortKey, SortState } from "../domain/view-filter";
import { component, derive, icon, observe, onIntersect, withEffect } from "../ui-kit";
import "./master-table.component.css";
import { renderFieldValue, renderItemStateIcon, renderLabelPill } from "./project-field";

export interface MasterTableProps {
  list$: Observable<{ items: KnowledgeItemSummary[]; totalCount: number }>;
  columns$: Observable<ProjectFieldRecord[]>;
  labelMap$: Observable<ReadonlyMap<string, LabelRecord>>;
  sort$: Observable<SortState | null>;
  selectedLocalId$: Observable<string | null>;
  isDetailReadMode$: Observable<boolean>;
  isConfigured$: Observable<boolean>;
  onSelect: (item: KnowledgeItemSummary) => void;
  onStepSelection: (delta: 1 | -1) => void;
  onSelectEdge: (edge: "first" | "last") => void;
  onEnterItem: () => void;
  onToggleSort: (key: SortKey, defaultDir: SortDir) => void;
  onLoadMore: () => void;
  onOpenSettings: () => void;
}

function formatNumCell(it: KnowledgeItemSummary): string {
  const base = formatItemNum(it);
  if (it.syncStatus === "conflict") return `${base}!`;
  if (it.syncStatus === "error") return `${base}×`;
  if (it.syncStatus === "pending_create" || it.syncStatus === "pending_update") return `${base}*`;
  return base;
}

function formatRelativeTime(iso: string, nowMs: number): { label: string; full: string } {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return { label: "—", full: "" };
  const sec = Math.max(0, Math.floor((nowMs - ms) / 1000));
  let label: string;
  if (sec < 60) label = "now";
  else if (sec < 3600) label = `${Math.floor(sec / 60)}m`;
  else if (sec < 86400) label = `${Math.floor(sec / 3600)}h`;
  else if (sec < 2592000) label = `${Math.floor(sec / 86400)}d`;
  else if (sec < 31536000) label = `${Math.floor(sec / 2592000)}mo`;
  else label = `${Math.floor(sec / 31536000)}y`;
  const full = new Date(ms).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
  return { label, full };
}

export const MasterTableComponent = component((props: MasterTableProps) => {
  let rootEl: HTMLElement | null = null;
  let tbodyEl: HTMLElement | null = null;
  let activeSelectionId: string | null = null;
  let activeHeadKey: SortKey = "num";

  const activeSelectedId$ = derive([props.selectedLocalId$, props.isDetailReadMode$], (id, isRead) => (isRead ? id : null));

  function syncSelectedRowDom(nextId: string | null, scrollIntoView: boolean): void {
    activeSelectionId = nextId;
    if (!tbodyEl) return;
    const prev = tbodyEl.querySelector<HTMLElement>('tr[aria-selected="true"]');
    if (prev && prev.dataset.localId !== nextId) prev.setAttribute("aria-selected", "false");
    if (!nextId) {
      tbodyEl.removeAttribute("aria-activedescendant");
      return;
    }
    const target = tbodyEl.querySelector<HTMLElement>(`tr[data-local-id="${CSS.escape(nextId)}"]`);
    if (target) {
      target.setAttribute("aria-selected", "true");
      tbodyEl.setAttribute("aria-activedescendant", target.id);
      if (scrollIntoView) target.scrollIntoView({ block: "nearest" });
    } else {
      tbodyEl.removeAttribute("aria-activedescendant");
    }
  }

  function onHeadKeyDown(e: KeyboardEvent): void {
    const key = e.key;
    if (key !== "ArrowRight" && key !== "ArrowLeft" && key !== "Home" && key !== "End") return;
    const thead = e.currentTarget as HTMLElement;
    const btns = [...thead.querySelectorAll<HTMLButtonElement>(".sort-btn")];
    if (btns.length <= 1) return;
    const current = (e.target as HTMLElement | null)?.closest<HTMLButtonElement>(".sort-btn");
    const idx = current ? btns.indexOf(current) : -1;
    if (idx < 0) return;

    e.preventDefault();
    let nextIdx = idx;
    if (key === "ArrowRight") nextIdx = (idx + 1) % btns.length;
    else if (key === "ArrowLeft") nextIdx = (idx - 1 + btns.length) % btns.length;
    else if (key === "Home") nextIdx = 0;
    else if (key === "End") nextIdx = btns.length - 1;

    const target = btns[nextIdx];
    const nextKey = target?.dataset.sortKey as SortKey | undefined;
    if (!target || !nextKey || nextIdx === idx) return;

    activeHeadKey = nextKey;
    for (const b of btns) b.tabIndex = b === target ? 0 : -1;
    playSfx("nav");
    target.focus();
  }

  function onHeadFocusIn(e: FocusEvent): void {
    const btn = (e.target as HTMLElement | null)?.closest<HTMLButtonElement>(".sort-btn");
    const key = btn?.dataset.sortKey as SortKey | undefined;
    if (!btn || !key) return;
    activeHeadKey = key;
    const thead = e.currentTarget as HTMLElement;
    for (const b of thead.querySelectorAll<HTMLButtonElement>(".sort-btn")) {
      b.tabIndex = b === btn ? 0 : -1;
    }
  }

  function onBodyKeyDown(e: KeyboardEvent): void {
    if (e.key === "ArrowDown" || e.key === "j") {
      e.preventDefault();
      props.onStepSelection(1);
    } else if (e.key === "ArrowUp" || e.key === "k") {
      e.preventDefault();
      props.onStepSelection(-1);
    } else if (e.key === "Home") {
      e.preventDefault();
      props.onSelectEdge("first");
    } else if (e.key === "End") {
      e.preventDefault();
      props.onSelectEdge("last");
    } else if (e.key === "Enter") {
      e.preventDefault();
      props.onEnterItem();
    }
  }

  function renderHeaderCell(cls: string, label: string, key: SortKey, defaultDir: SortDir, sort: SortState | null, isTabStop: boolean, dataType?: string) {
    const active = sort?.key === key;
    const ariaSort = active ? (sort.dir === "asc" ? "ascending" : "descending") : "none";
    return html`
      <th class=${cls} data-type=${dataType ?? nothing} aria-sort=${ariaSort}>
        <button
          type="button"
          class="sort-btn"
          data-sort-key=${key}
          tabindex=${isTabStop ? "0" : "-1"}
          @click=${() => {
            if (rootEl) rootEl.scrollTop = 0;
            props.onToggleSort(key, defaultDir);
          }}
        >
          <span class="th-lbl">${label}</span>
          ${active ? html`<span class="sort-dir">${icon(sort.dir === "asc" ? "arrow-up" : "arrow-down", 12)}</span>` : nothing}
        </button>
      </th>
    `;
  }

  const isEmpty$ = derive(
    [props.list$, props.isConfigured$],
    ({ items }, isConfigured) => ({ empty: items.length === 0, isConfigured }),
    (a, b) => a.empty === b.empty && a.isConfigured === b.isConfigured,
  );

  const headView$ = derive([props.columns$, props.sort$], (columns, sort) => {
    const validKeys = new Set<SortKey>(["num", "title", "labels", ...columns.map((c) => fieldKey(c.id)), "updated"]);
    const stopKey: SortKey = validKeys.has(activeHeadKey) ? activeHeadKey : "num";
    return html`
      <tr>
        ${renderHeaderCell("col-num", "#", "num", "desc", sort, stopKey === "num")}
        ${renderHeaderCell("col-title", "Title", "title", "asc", sort, stopKey === "title")}
        ${renderHeaderCell("col-labels", "Labels", "labels", "asc", sort, stopKey === "labels")}
        ${columns.map((col, i) => {
          const key = fieldKey(col.id);
          return renderHeaderCell(
            `col-f${i}`,
            col.name,
            key,
            col.dataType === "NUMBER" || col.dataType === "DATE" ? "desc" : "asc",
            sort,
            stopKey === key,
            col.dataType,
          );
        })}
        ${renderHeaderCell("col-updated", "Updated", "updated", "desc", sort, stopKey === "updated")}
      </tr>
    `;
  });

  const rowsView$ = combineLatest([props.list$, props.columns$, props.labelMap$]).pipe(
    map(([{ items, totalCount }, columns, labelMap]) => {
      const hasMore = items.length < totalCount;
      const sentinelIdx = hasMore ? Math.max(0, items.length - 18) : -1;
      const nowMs = Date.now();

      return repeat(
        items,
        (it) => it.localId,
        (it, idx) => {
          const firstColVal = columns[0] ? formatFieldValue(it.fields[columns[0].id]) : "";
          const compactMeta = [it.labels.join(", "), firstColVal].filter(Boolean).join(" · ") || "—";
          const isSentinel = idx === sentinelIdx;
          const updatedIso = getItemUpdatedAt(it);
          const updated = formatRelativeTime(updatedIso, nowMs);
          return html`
            <tr
              id=${`row-${it.localId}`}
              role="option"
              data-local-id=${it.localId}
              data-sync=${it.syncStatus}
              aria-selected=${String(it.localId === activeSelectionId)}
              ${isSentinel ? onIntersect(props.onLoadMore, { root: rootEl, rootMargin: "200px 0px" }) : nothing}
              @click=${() => props.onSelect(it)}
            >
              <td class="col-num">
                <span class="num-cell">${renderItemStateIcon(it)}<span class="tabular">${formatNumCell(it)}</span></span>
              </td>
              <td class="col-title">
                <span class="title-text">${it.title}</span>
                <span class="compact-meta">${compactMeta}</span>
              </td>
              <td class="col-labels">
                ${
                  it.labels.length
                    ? html`
                        <div class="pill-row">
                          ${it.labels.slice(0, 2).map((l) => renderLabelPill(l, labelMap))}
                          ${it.labels.length > 2 ? html`<span class="counter">+${it.labels.length - 2}</span>` : nothing}
                        </div>
                      `
                    : html`<span class="empty-val">—</span>`
                }
              </td>
              ${columns.map((col, i) => html`<td class=${`col-f${i}`} data-type=${col.dataType}>${renderFieldValue(col, it.fields[col.id], { compact: true })}</td>`)}
              <td class="col-updated tabular" title=${updated.full || nothing}>
                ${updated.full ? html`<time datetime=${updatedIso}>${updated.label}</time>` : html`<span class="empty-val">—</span>`}
              </td>
            </tr>
          `;
        },
      );
    }),
  );

  const footView$ = props.list$.pipe(
    map(
      ({ items, totalCount }) => html`
        <span>${items.length} / ${totalCount}</span>
        ${items.length < totalCount ? html`<button type="button" class="btn btn-invisible btn-sm" @click=${props.onLoadMore}>Load more</button>` : nothing}
      `,
    ),
  );

  const contentView$ = isEmpty$.pipe(
    map(({ empty, isConfigured }) =>
      empty
        ? html`
            <div class="empty-state">
              <span>No items.</span>
              ${!isConfigured ? html`<button type="button" class="btn" data-sfx="none" @click=${props.onOpenSettings}>Settings</button>` : nothing}
            </div>
          `
        : html`
            <table>
              <thead @keydown=${onHeadKeyDown} @focusin=${onHeadFocusIn}>
                ${observe(headView$)}
              </thead>
              <tbody
                tabindex="0"
                role="listbox"
                aria-label="Items"
                @focus=${() => {
                  tbodyEl?.querySelector<HTMLElement>('tr[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
                }}
                @keydown=${onBodyKeyDown}
                ${ref((el) => {
                  tbodyEl = (el as HTMLElement) || null;
                  if (tbodyEl) syncSelectedRowDom(activeSelectionId, false);
                })}
              >
                ${observe(rowsView$)}
              </tbody>
            </table>
            <div class="table-foot tabular">${observe(footView$)}</div>
          `,
    ),
  );

  // O(1) DOM selection highlight + auto-scroll without re-rendering any table rows
  const selectionEffect$ = new Observable<void>(() => {
    let prevId: string | null = null;
    const sub = activeSelectedId$.subscribe((id) => {
      const changed = id !== prevId;
      prevId = id;
      syncSelectedRowDom(id, changed);
    });
    return () => sub.unsubscribe();
  });

  const template = html`
    <section
      class="master-table-component"
      id="master-pane"
      slot="primary"
      aria-label="Items table"
      ${ref((el) => {
        rootEl = (el as HTMLElement) || null;
      })}
    >
      ${observe(contentView$)}
    </section>
  `;

  return withEffect(template, selectionEffect$);
});
