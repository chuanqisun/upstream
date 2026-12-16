import { html, nothing, type TemplateResult } from "lit";
import { distinctUntilChanged, map } from "rxjs";
import {
  buildProjectItemUrl,
  formatFieldValue,
  formatItemNum,
  getItemUpdatedAt,
  orderProjectFields,
  type ItemRef,
  type KnowledgeItem,
  type LabelRecord,
  type ProjectFieldRecord,
  type ProjectViewRecord,
} from "../domain/item";
import { matchesViewFilter } from "../domain/view-filter";
import type { UiStore } from "../state/ui-store";
import type { WorkspaceStore } from "../state/workspace-store";
import { component, derive, icon, observe, renderFlash, renderKvTable, slice } from "../ui-kit";
import { CommentThreadComponent } from "./comment-thread.component";
import { ConflictPanelComponent } from "./conflict-panel.component";
import "./detail-reader.component.css";
import { renderMarkdownBlocks } from "./markdown-view";
import { formatFullTimestamp, itemStateMeta, renderFieldValue, renderItemRefLink, renderLabelPill } from "./project-field";

function resolveItemViewNumber(
  item: KnowledgeItem,
  activeView: ProjectViewRecord | null,
  views: readonly ProjectViewRecord[],
  fields: readonly ProjectFieldRecord[],
): number | undefined {
  if (activeView && matchesViewFilter(item, activeView.filter, fields)) return activeView.number;
  return views.find((v) => v.filter.trim() && matchesViewFilter(item, v.filter, fields))?.number ?? views[0]?.number;
}

function buildMetaRows(
  item: KnowledgeItem,
  labelMap: ReadonlyMap<string, LabelRecord>,
  fields: readonly ProjectFieldRecord[],
  fieldMap: ReadonlyMap<string, ProjectFieldRecord>,
  activeView: ProjectViewRecord | null,
): Array<[string, unknown]> {
  const rows: Array<[string, unknown]> = [
    ["Labels", item.labels.length ? html`<div class="pill-wrap">${item.labels.map((l) => renderLabelPill(l, labelMap))}</div>` : "—"],
  ];

  const { primary, extra } = orderProjectFields(fields, activeView, item.fields);
  const orderedIds = [...primary.map((f) => f.id), ...extra.map((f) => f.id)];
  const seen = new Set(orderedIds);
  for (const id of Object.keys(item.fields)) if (!seen.has(id)) orderedIds.push(id);

  for (const id of orderedIds) {
    const val = item.fields[id];
    if (!formatFieldValue(val)) continue;
    const field = fieldMap.get(id);
    rows.push([field?.name ?? id, renderFieldValue(field, val)]);
  }
  return rows;
}

function renderBacklinkGroup(title: string, items: readonly KnowledgeItem[], onJump: (ref: ItemRef) => void): TemplateResult {
  return html`
    <div class="bl-col">
      <div class="bl-h"><span>${title}</span><span class="counter">${items.length}</span></div>
      ${items.length ? items.map((o) => renderItemRefLink(o, onJump, "card")) : html`<span class="bl-empty">None</span>`}
    </div>
  `;
}

type ReaderState = { kind: "none" } | { kind: "found" } | { kind: "loading"; ref: ItemRef } | { kind: "missing"; ref: ItemRef; configured: boolean };

export const DetailReaderComponent = component(({ ws, ui }: { ws: WorkspaceStore; ui: UiStore }) => {
  const readerState$ = derive(
    [ui.selectedItemRef$, ui.selectedItem$, ws.lockState$, ws.syncStatus$, ws.isConfigured$],
    (ref, item, lock, sync, configured): ReaderState => {
      if (item?.syncStatus === "draft") return { kind: "none" };
      if (item) return { kind: "found" };
      if (!ref) return { kind: "none" };
      if (lock !== "ready" || sync.phase === "pulling_meta" || sync.phase === "pulling_items") return { kind: "loading", ref };
      return { kind: "missing", ref, configured };
    },
    (a, b) =>
      a.kind === b.kind &&
      ("ref" in a ? a.ref : null) === ("ref" in b ? b.ref : null) &&
      ("configured" in a ? a.configured : false) === ("configured" in b ? b.configured : false),
  );
  const jumpRef = (ref: ItemRef) => ui.selectItem(ref, { resetFilters: true });
  const jumpMarkdownRef = (ref: ItemRef) => void ui.jumpToItem(ref);

  const headerView$ = derive([ui.selectedItem$, ws.fields$, ws.views$, ui.activeView$, ws.projectUrl$], (item, fields, views, activeView, projectUrl) => {
    if (!item) return nothing;
    const viewNum = resolveItemViewNumber(item, activeView, views, fields);
    const isSyncedRemote = Boolean(item.fullDatabaseId || item.url);
    const githubHref = item.fullDatabaseId ? buildProjectItemUrl(projectUrl, item.fullDatabaseId, viewNum) : item.url || projectUrl;
    const stateMeta = itemStateMeta(item);
    const updatedIso = getItemUpdatedAt(item);
    const updatedLabel = formatFullTimestamp(updatedIso);

    return html`
      <div class="d-head">
        <div class="d-head-left">
          <span class="state-pill" data-state=${stateMeta.kind}>${icon(stateMeta.iconName, 14)}<span>${stateMeta.label}</span></span>
          <span class="issue-num tabular">${formatItemNum(item)}</span>
          ${updatedLabel ? html`<time class="updated-at tabular" datetime=${updatedIso} title=${updatedIso}>Updated ${updatedLabel}</time>` : nothing}
          ${item.isArchived ? html`<span class="badge">Archived</span>` : nothing}
          ${
            item.syncStatus !== "synced"
              ? html`<span class="badge">${item.syncStatus === "pending_create" || item.syncStatus === "pending_update" ? "Pending" : item.syncStatus}</span>`
              : nothing
          }
        </div>
        <div class="d-head-right">
          <button type="button" class="btn" data-sfx="none" @click=${() => ui.startEdit(item)}><span>Edit</span></button>
          <a class="btn" href=${githubHref} target="_blank" rel="noreferrer">${icon("link-external")}<span>${isSyncedRemote ? "GitHub" : "Project"}</span></a>
          <button
            type="button"
            class="btn btn-invisible btn-icon desktop-close"
            data-sfx="none"
            title="Close (Esc)"
            aria-label="Close detail panel"
            @click=${ui.closeDetail}
          >
            ${icon("x")}
          </button>
        </div>
      </div>
      <h1>${item.title}</h1>
    `;
  });

  const errorView$ = ui.selectedItem$.pipe(
    map((item) =>
      item && item.syncStatus === "error"
        ? renderFlash({
            tone: "danger",
            title: "Sync failed",
            body: html`<div class="err-msg mono">${item.syncError || "Remote write rejected."}</div>`,
            actions: html`
              <button type="button" class="btn btn-primary btn-sm" @click=${() => void ws.retryItem(item.localId)}>Retry</button>
              <button type="button" class="btn btn-sm" @click=${() => void ui.revertItem(item.localId)}>Revert</button>
            `,
          })
        : nothing,
    ),
  );

  const metaView$ = derive([ui.selectedItem$, ws.labelMap$, ws.fields$, ws.fieldMap$, ui.activeView$], (item, labelMap, fields, fieldMap, activeView) =>
    item ? renderKvTable(buildMetaRows(item, labelMap, fields, fieldMap, activeView)) : nothing,
  );

  const bodyInput$ = derive([slice(ui.selectedItem$, (it) => (it ? it.body : null)), ui.backlinks$], (body, backlinks) => ({
    body,
    draftTitles: body && body.includes("#local:") ? new Map(backlinks.outgoing.map((o) => [o.localId, o.title])) : null,
  })).pipe(
    distinctUntilChanged(
      (a, b) =>
        a.body === b.body &&
        a.draftTitles?.size === b.draftTitles?.size &&
        (!a.draftTitles || [...a.draftTitles].every(([k, v]) => b.draftTitles?.get(k) === v)),
    ),
  );

  const bodyView$ = bodyInput$.pipe(
    map(({ body, draftTitles }) =>
      body != null
        ? renderMarkdownBlocks(body, {
            draftTitles: draftTitles ?? undefined,
            onJumpItem: jumpMarkdownRef,
          })
        : nothing,
    ),
  );

  const backlinksView$ = ui.backlinks$.pipe(
    map((b) => html`${renderBacklinkGroup("Outgoing", b.outgoing, jumpRef)}${renderBacklinkGroup("Referenced By", b.incoming, jumpRef)}`),
  );

  const mobileBackBtn = html`
    <button type="button" class="btn btn-invisible mobile-back" data-sfx="none" @click=${ui.closeDetail}>${icon("arrow-left")}<span>Back</span></button>
  `;

  return html`
    <div class="detail-reader-component">
      ${observe(
        readerState$.pipe(
          map((st) => {
            if (st.kind === "none") return nothing;
            if (st.kind === "loading" || st.kind === "missing") {
              const isLocal = st.ref.startsWith("local:");
              const msg =
                st.kind === "loading"
                  ? isLocal
                    ? "Loading local item…"
                    : `Loading #${st.ref}…`
                  : isLocal
                    ? "Local item not found on this device."
                    : `Item #${st.ref} not found in this workspace.`;
              return html`
                ${mobileBackBtn}
                <div class="reader-empty">
                  <p>${msg}</p>
                  <div class="reader-empty-actions">
                    ${st.kind === "missing" && st.configured ? html`<button type="button" class="btn btn-sm" @click=${() => void ui.syncNow()}>Sync now</button>` : nothing}
                    <button type="button" class="btn btn-sm" data-sfx="none" @click=${ui.closeDetail}>Close</button>
                  </div>
                </div>
              `;
            }
            return html`
              ${mobileBackBtn} ${observe(headerView$)}
              ${ConflictPanelComponent({ item$: ui.selectedItem$, fieldMap$: ws.fieldMap$, onResolve: (id, res) => void ws.resolveConflict(id, res) })}
              ${observe(errorView$)} ${observe(metaView$)}
              <div class="md-body">${observe(bodyView$)}</div>
              <div class="backlinks">${observe(backlinksView$)}</div>
              ${CommentThreadComponent({
                item$: ui.selectedItem$,
                ws,
                onJumpItem: jumpMarkdownRef,
              })}
            `;
          }),
        ),
      )}
    </div>
  `;
});
