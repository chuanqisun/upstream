import { html, nothing, type TemplateResult } from "lit";
import { BehaviorSubject, type Observable } from "rxjs";
import {
  allMergeKeys,
  extractSnapshot,
  fieldIdFromKey,
  formatFieldValue,
  getSnapshotValue,
  isSameValue,
  setSnapshotValue,
  type FieldValue,
  type ItemSnapshot,
  type KnowledgeItem,
  type MergeableField,
  type ProjectFieldRecord,
} from "../domain/item";
import { component, derive, observe, renderFlash } from "../ui-kit";
import { renderFieldControl } from "./project-field";

export type ConflictAction = { kind: "keep_mine" } | { kind: "take_remote" } | { kind: "manual_merge"; merged: ItemSnapshot };

export interface ConflictPanelProps {
  item$: Observable<KnowledgeItem | null>;
  fieldMap$: Observable<ReadonlyMap<string, ProjectFieldRecord>>;
  onResolve: (localId: string, resolution: ConflictAction) => void;
}

export const ConflictPanelComponent = component((props: ConflictPanelProps) => {
  const merge$ = new BehaviorSubject<{ localId: string; remoteSig: string; draft: ItemSnapshot } | null>(null);

  const view$ = derive([props.item$, props.fieldMap$, merge$], (item, fieldMap, mergeState) => {
    if (!item || item.syncStatus !== "conflict" || !item.conflictRemote) return nothing;

    const remote = item.conflictRemote;
    const local = extractSnapshot(item);
    const remoteSig = `${item.localId}:${item.remoteUpdatedAt}`;
    const activeDraft = mergeState && mergeState.localId === item.localId && mergeState.remoteSig === remoteSig ? mergeState.draft : null;
    const conflicts: MergeableField[] = allMergeKeys(local, remote).filter((k) => !isSameValue(getSnapshotValue(local, k), getSnapshotValue(remote, k)));

    const labelFor = (k: MergeableField) => {
      const fid = fieldIdFromKey(k);
      return fid ? (fieldMap.get(fid)?.name ?? fid) : k;
    };

    if (!activeDraft) {
      return renderFlash({
        title: `Conflict: ${conflicts.map(labelFor).join(", ") || "fields"}`,
        body: conflicts.map(
          (k) => html`
            <div class="conflict-diff">
              <div class="diff-col">
                <span class="diff-lbl">Mine · ${labelFor(k)}</span>
                <pre>${formatFieldValue(getSnapshotValue(local, k) as FieldValue) || "—"}</pre>
              </div>
              <div class="diff-col">
                <span class="diff-lbl">GitHub · ${labelFor(k)}</span>
                <pre>${formatFieldValue(getSnapshotValue(remote, k) as FieldValue) || "—"}</pre>
              </div>
            </div>
          `,
        ),
        actions: html`
          <button type="button" class="btn btn-primary btn-sm" data-sfx="save" @click=${() => props.onResolve(item.localId, { kind: "keep_mine" })}>
            Keep Mine
          </button>
          <button type="button" class="btn btn-sm" data-sfx="save" @click=${() => props.onResolve(item.localId, { kind: "take_remote" })}>Take GitHub's</button>
          <button
            type="button"
            class="btn btn-sm"
            data-sfx="open"
            @click=${() => merge$.next({ localId: item.localId, remoteSig, draft: extractSnapshot(item) })}
          >
            Merge
          </button>
        `,
      });
    }

    const updateKey = (k: MergeableField, nextVal: unknown) => {
      const next = extractSnapshot(activeDraft);
      setSnapshotValue(next, k, nextVal);
      merge$.next({ localId: item.localId, remoteSig, draft: next });
    };

    const renderMergeInput = (k: MergeableField): TemplateResult | typeof nothing => {
      const fid = fieldIdFromKey(k);
      const field = fid ? fieldMap.get(fid) : undefined;
      if (field) {
        return renderFieldControl(field, getSnapshotValue(activeDraft, k) as FieldValue, (val) => updateKey(k, val), "m");
      }
      if (k === "body") {
        return html`
          <div class="form-field">
            <label>Description</label>
            <textarea .value=${activeDraft.body} @input=${(e: InputEvent) => updateKey(k, (e.currentTarget as HTMLTextAreaElement).value)}></textarea>
          </div>
        `;
      }
      if (k === "state") {
        return html`
          <div class="form-field">
            <label>State</label>
            <select @change=${(e: Event) => updateKey(k, (e.currentTarget as HTMLSelectElement).value)}>
              <option value="OPEN" ?selected=${activeDraft.state === "OPEN"}>Open</option>
              <option value="CLOSED" ?selected=${activeDraft.state === "CLOSED"}>Closed</option>
            </select>
          </div>
        `;
      }
      const strVal = formatFieldValue(getSnapshotValue(activeDraft, k) as FieldValue);
      return html`
        <div class="form-field">
          <label>${labelFor(k)}</label>
          <input
            type="text"
            .value=${strVal}
            @input=${(e: InputEvent) => {
              const raw = (e.currentTarget as HTMLInputElement).value;
              updateKey(
                k,
                k === "labels"
                  ? raw
                      .split(",")
                      .map((s) => s.trim())
                      .filter(Boolean)
                  : raw,
              );
            }}
          />
        </div>
      `;
    };

    return renderFlash({
      title: `Merge: ${conflicts.map(labelFor).join(", ")}`,
      body: html`
        <div
          class="merge-box"
          @keydown=${(e: KeyboardEvent) => {
            if (e.key === "Escape") {
              e.preventDefault();
              e.stopPropagation();
              merge$.next(null);
            }
          }}
        >
          ${conflicts.map(renderMergeInput)}
        </div>
      `,
      actions: html`
        <button
          type="button"
          class="btn btn-primary btn-sm"
          data-sfx="save"
          @click=${() => {
            merge$.next(null);
            props.onResolve(item.localId, { kind: "manual_merge", merged: activeDraft });
          }}
        >
          Save &amp; Sync
        </button>
        <button type="button" class="btn btn-sm" data-sfx="close" @click=${() => merge$.next(null)}>Cancel</button>
      `,
    });
  });

  return html`${observe(view$)}`;
});
