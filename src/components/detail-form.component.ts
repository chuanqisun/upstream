import { html, nothing } from "lit";
import { ref } from "lit/directives/ref.js";
import { repeat } from "lit/directives/repeat.js";
import { BehaviorSubject, debounceTime, distinctUntilChanged, from, map, Observable, switchMap } from "rxjs";
import { playSfx } from "../audio/sfx";
import { orderProjectFields, type FieldValue, type ItemDraft, type ProjectFieldRecord } from "../domain/item";
import "../editor/markdown-editor.element";
import type { UiStore } from "../state/ui-store";
import type { WorkspaceStore } from "../state/workspace-store";
import { component, derive, observe, renderFlash, renderPillPicker, slice, withEffect } from "../ui-kit";
import "./detail-form.component.css";
import { labelColorCss, renderFieldControl, renderItemRefButton } from "./project-field";

export const DetailFormComponent = component(({ ws, ui }: { ws: WorkspaceStore; ui: UiStore }) => {
  const newLabelText$ = new BehaviorSubject<string>("");
  let titleInputEl: HTMLInputElement | null = null;

  const patchDraft = (patch: Partial<ItemDraft>) => ui.updateDraft((prev) => ({ ...prev, ...patch }));

  function setFieldValue(fieldId: string, val: FieldValue): void {
    ui.updateDraft((prev) => {
      const nextFields = { ...prev.fields };
      if (val === null || val === "" || (Array.isArray(val) && val.length === 0)) delete nextFields[fieldId];
      else nextFields[fieldId] = val;
      return { ...prev, fields: nextFields };
    });
  }

  function toggleLabel(label: string): void {
    ui.updateDraft((prev) => {
      const has = prev.labels.some((x) => x.toLowerCase() === label.toLowerCase());
      return { ...prev, labels: has ? prev.labels.filter((x) => x.toLowerCase() !== label.toLowerCase()) : [...prev.labels, label] };
    });
  }

  async function handleAddNewLabel(): Promise<void> {
    const name = newLabelText$.value.trim();
    if (!name) return;
    const created = await ws.createLabel(name);
    newLabelText$.next("");
    ui.updateDraft((prev) =>
      prev.labels.some((l) => l.toLowerCase() === created.name.toLowerCase()) ? prev : { ...prev, labels: [...prev.labels, created.name] },
    );
    playSfx("toggle_on");
  }

  // Only re-query duplicates when title, body, or URL/DOI text fields change (zero queries on label/select toggles)
  const dedupView$ = ui.activeFormSession$.pipe(
    map((s) => {
      const urlFields = Object.entries(s.draft.fields)
        .filter(([, v]) => typeof v === "string" && (v.includes("http") || v.includes("10.")))
        .map(([k, v]) => `${k}=${v}`)
        .sort()
        .join("\0");
      return {
        key: `${s.editingLocalId ?? ""}\0${s.draft.title}\0${s.draft.body}\0${urlFields}`,
        texts: [s.draft.body, ...Object.values(s.draft.fields).filter((v): v is string => typeof v === "string")],
        title: s.draft.title,
        excludeLocalId: s.editingLocalId ?? undefined,
      };
    }),
    distinctUntilChanged((a, b) => a.key === b.key),
    debounceTime(160),
    switchMap((inp) => from(ws.findDuplicates({ texts: inp.texts, title: inp.title, excludeLocalId: inp.excludeLocalId }))),
    map((res) => {
      if (res.exact.length === 0 && res.similar.length === 0) return nothing;
      const jump = (id: string) => ui.selectItem(id, true);
      return renderFlash({
        role: "status",
        title: res.exact.length > 0 ? `Exact match (${res.exact.length})` : `Similar (${res.similar.length})`,
        body: html`
          <div class="dedup-list">
            ${res.exact.map((it) => renderItemRefButton(it, "dedup-item", jump))}
            ${res.similar.slice(0, 3).map((it) => renderItemRefButton(it, "dedup-item", jump))}
          </div>
        `,
      });
    }),
  );

  const draftLabels$ = slice(ui.activeFormSession$, (s) => s.draft.labels);
  const draftFields$ = slice(ui.activeFormSession$, (s) => s.draft.fields);
  const draftTitle$ = slice(ui.activeFormSession$, (s) => s.draft.title);
  const draftBody$ = slice(ui.activeFormSession$, (s) => s.draft.body);
  const formMode$ = slice(ui.activeFormSession$, (s) => s.mode);
  const sessionStart$ = slice(
    ui.activeFormSession$,
    (s) => s,
    (a, b) => a.mode === b.mode && a.editingLocalId === b.editingLocalId,
  );

  const labelsView$ = derive([ws.labels$, ws.labelMap$, draftLabels$], (repoLabels, labelMap, draftLabels) => {
    const names = [...new Set([...repoLabels.map((l) => l.name), ...draftLabels])];
    return renderPillPicker({
      options: names.map((name) => ({ value: name.toLowerCase(), label: name, color: labelColorCss(labelMap.get(name.toLowerCase())?.color), dot: true })),
      selected: new Set(draftLabels.map((l) => l.toLowerCase())),
      onToggle: (lower) => toggleLabel(names.find((n) => n.toLowerCase() === lower) ?? lower),
    });
  });

  const renderField = (f: ProjectFieldRecord) =>
    observe(slice(draftFields$, (vals) => vals[f.id]).pipe(map((val) => renderFieldControl(f, val, (next) => setFieldValue(f.id, next)))));

  const dynamicFieldsView$ = derive([sessionStart$, ws.fields$, ui.activeView$], (session, fields, activeView) => {
    const { primary, extra } = orderProjectFields(fields, activeView, session.draft.fields);
    if (primary.length === 0 && extra.length === 0) return nothing;
    return html`
      ${repeat(primary, (f) => f.id, renderField)}
      ${
        extra.length > 0
          ? html`
              <details class="more-fields">
                <summary>More fields (${extra.length})</summary>
                <div class="more-fields-body">${repeat(extra, (f) => f.id, renderField)}</div>
              </details>
            `
          : nothing
      }
    `;
  });

  const focusEffect$ = new Observable<void>(() => {
    const sub = sessionStart$.subscribe(() => queueMicrotask(() => titleInputEl?.focus()));
    return () => sub.unsubscribe();
  });

  const template = html`
    <div class="detail-form-component">
      <div class="d-head">
        <strong>${observe(formMode$.pipe(map((m) => (m === "create" ? "New Item" : "Edit Item"))))}</strong>
        <button type="button" class="btn btn-invisible btn-sm" data-sfx="none" @click=${ui.cancelForm}>Cancel</button>
      </div>

      ${observe(dedupView$)}

      <div class="form-field">
        <label for="d-title">Title</label>
        <input
          id="d-title"
          type="text"
          placeholder="Title..."
          .value=${observe(draftTitle$)}
          ${ref((el) => {
            titleInputEl = (el as HTMLInputElement) || null;
          })}
          @input=${(e: InputEvent) => patchDraft({ title: (e.currentTarget as HTMLInputElement).value })}
        />
      </div>

      <up-markdown-editor
        placeholder="Description..."
        .value=${observe(draftBody$)}
        .searchItems=${ws.searchFts}
        .mediaResolver=${ws.mediaResolver}
        .onAttachImage=${async (file: File) => (await ws.attachImage(file)).filename}
        @value-change=${(e: CustomEvent<string>) => patchDraft({ body: e.detail })}
        @editor-submit=${() => void ui.commitForm()}
      ></up-markdown-editor>

      <div class="form-field">
        <label>Labels</label>
        ${observe(labelsView$)}
        <div class="add-label-row">
          <input
            type="text"
            placeholder="New label..."
            .value=${observe(newLabelText$)}
            @input=${(e: InputEvent) => newLabelText$.next((e.currentTarget as HTMLInputElement).value)}
            @keydown=${(e: KeyboardEvent) => {
              if (e.key === "Enter") {
                e.preventDefault();
                void handleAddNewLabel();
              }
            }}
          />
          <button
            type="button"
            class="btn btn-sm"
            data-sfx="none"
            ?disabled=${observe(newLabelText$.pipe(map((t) => !t.trim())))}
            @click=${() => void handleAddNewLabel()}
          >
            Add
          </button>
        </div>
      </div>

      ${observe(dynamicFieldsView$)}

      <div class="d-foot">
        <button type="button" class="btn" data-sfx="none" @click=${() => ui.openDialog("preview")}>Preview</button>
        <button type="button" class="btn btn-primary" data-sfx="none" @click=${() => void ui.commitForm()}>
          ${observe(formMode$.pipe(map((m) => (m === "create" ? "Create & Sync" : "Save"))))}
        </button>
      </div>
    </div>
  `;

  return withEffect(template, focusEffect$);
});
