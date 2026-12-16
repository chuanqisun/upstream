import { html, nothing } from "lit";
import { ref } from "lit/directives/ref.js";
import { repeat } from "lit/directives/repeat.js";
import { BehaviorSubject, debounceTime, distinctUntilChanged, from, map, Observable, skip, switchMap } from "rxjs";
import { playSfx } from "../audio/sfx";
import { orderProjectFields, type FieldValue, type ItemDraft, type ItemRef, type LabelRecord, type ProjectFieldRecord } from "../domain/item";
import type { UiStore } from "../state/ui-store";
import type { WorkspaceStore } from "../state/workspace-store";
import { component, derive, icon, observe, renderFlash, renderPillPicker, slice, withEffect } from "../ui-kit";
import "./detail-form.component.css";
import { MarkdownFieldComponent } from "./markdown-field.component";
import { labelColorCss, renderFieldControl, renderItemRefLink } from "./project-field";

const DISCRETE_FIELD_TYPES = new Set(["SINGLE_SELECT", "MULTI_SELECT", "ITERATION", "DATE"]);

export const DetailFormComponent = component(({ ws, ui }: { ws: WorkspaceStore; ui: UiStore }) => {
  const newLabelText$ = new BehaviorSubject<string>("");
  const sessionCustomLabels$ = new BehaviorSubject<readonly string[]>([]);
  let titleInputEl: HTMLInputElement | null = null;
  let latestMode: "draft" | "edit" = "draft";
  let latestRepoLabels: readonly LabelRecord[] = [];

  const patchDraft = (patch: Partial<ItemDraft>) => ui.updateDraft((prev) => ({ ...prev, ...patch }));

  function setFieldValue(field: ProjectFieldRecord, val: FieldValue): void {
    ui.updateDraft(
      (prev) => {
        const nextFields = { ...prev.fields };
        if (val === null || val === "" || (Array.isArray(val) && val.length === 0)) delete nextFields[field.id];
        else nextFields[field.id] = val;
        return { ...prev, fields: nextFields };
      },
      { immediate: DISCRETE_FIELD_TYPES.has(field.dataType) },
    );
  }

  function toggleLabel(label: string): void {
    ui.updateDraft(
      (prev) => {
        const has = prev.labels.some((x) => x.toLowerCase() === label.toLowerCase());
        return { ...prev, labels: has ? prev.labels.filter((x) => x.toLowerCase() !== label.toLowerCase()) : [...prev.labels, label] };
      },
      { immediate: true },
    );
  }

  function handleAddNewLabel(): void {
    const raw = newLabelText$.value.trim();
    if (!raw) return;
    const canonical = latestRepoLabels.find((l) => l.name.toLowerCase() === raw.toLowerCase())?.name ?? raw;
    newLabelText$.next("");
    if (!sessionCustomLabels$.value.some((l) => l.toLowerCase() === canonical.toLowerCase())) {
      sessionCustomLabels$.next([...sessionCustomLabels$.value, canonical]);
    }
    ui.updateDraft((prev) => (prev.labels.some((l) => l.toLowerCase() === canonical.toLowerCase()) ? prev : { ...prev, labels: [...prev.labels, canonical] }), {
      immediate: true,
    });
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
        key: `${s.localId ?? ""}\0${s.draft.title}\0${s.draft.body}\0${urlFields}`,
        texts: [s.draft.body, ...Object.values(s.draft.fields).filter((v): v is string => typeof v === "string")],
        title: s.draft.title,
        excludeLocalId: s.localId ?? undefined,
      };
    }),
    distinctUntilChanged((a, b) => a.key === b.key),
    debounceTime(160),
    switchMap((inp) => from(ws.findDuplicates({ texts: inp.texts, title: inp.title, excludeLocalId: inp.excludeLocalId }))),
    map((res) => {
      if (res.exact.length === 0 && res.similar.length === 0) return nothing;
      const jump = (ref: ItemRef) => ui.selectItem(ref, { resetFilters: true });
      return renderFlash({
        role: "status",
        title: res.exact.length > 0 ? `Exact match (${res.exact.length})` : `Similar (${res.similar.length})`,
        body: html`
          <div class="dedup-list">
            ${res.exact.map((it) => renderItemRefLink(it, jump))} ${res.similar.slice(0, 3).map((it) => renderItemRefLink(it, jump))}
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
  const saveState$ = slice(ui.activeFormSession$, (s) => (s.mode === "draft" ? s.saveState : null));
  const hasPersistedOrEdit$ = slice(ui.activeFormSession$, (s) => s.mode === "edit" || s.localId !== null);
  const sessionStart$ = slice(
    ui.activeFormSession$,
    (s) => s,
    (a, b) => a.id === b.id,
  );

  const headerView$ = formMode$.pipe(
    map((mode) =>
      mode === "draft"
        ? html`
            <button type="button" class="btn btn-invisible mobile-back" data-sfx="none" @click=${ui.closeDetail}>${icon("arrow-left")}<span>Back</span></button>
            <div class="d-head">
              <div class="d-head-left">
                <span class="state-pill" data-state="DRAFT">${icon("issue-draft", 14)}<span>Draft</span></span>
                ${observe(
                  saveState$.pipe(
                    map((st) =>
                      st === "saving"
                        ? html`<span class="draft-status">Saving…</span>`
                        : st === "saved"
                          ? html`<span class="draft-status">Saved locally</span>`
                          : nothing,
                    ),
                  ),
                )}
              </div>
              <button
                type="button"
                class="btn btn-invisible btn-icon desktop-close"
                data-sfx="none"
                title="Close (Esc) — draft is kept"
                aria-label="Close draft"
                @click=${ui.closeDetail}
              >
                ${icon("x")}
              </button>
            </div>
          `
        : html`
            <div class="d-head">
              <strong>Edit Item</strong>
            </div>
          `,
    ),
  );

  const labelsView$ = derive([ws.labels$, ws.labelMap$, draftLabels$, sessionCustomLabels$], (repoLabels, labelMap, draftLabels, customLabels) => {
    const names = [...new Set([...repoLabels.map((l) => l.name), ...customLabels, ...draftLabels])];
    return renderPillPicker({
      ariaLabel: "Labels",
      options: names.map((name) => ({ value: name.toLowerCase(), label: name, color: labelColorCss(labelMap.get(name.toLowerCase())?.color), dot: true })),
      selected: new Set(draftLabels.map((l) => l.toLowerCase())),
      onToggle: (lower) => toggleLabel(names.find((n) => n.toLowerCase() === lower) ?? lower),
    });
  });

  const renderField = (f: ProjectFieldRecord) =>
    observe(slice(draftFields$, (vals) => vals[f.id]).pipe(map((val) => renderFieldControl(f, val, (next) => setFieldValue(f, next)))));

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

  const effect$ = new Observable<void>(() => {
    const labelsSub = ws.labels$.subscribe((l) => {
      latestRepoLabels = l;
    });
    const sessionSub = sessionStart$.subscribe((s) => {
      latestMode = s.mode;
      sessionCustomLabels$.next([]);
      newLabelText$.next("");
      if (s.autoFocus) queueMicrotask(() => titleInputEl?.focus());
    });
    return () => {
      labelsSub.unsubscribe();
      sessionSub.unsubscribe();
    };
  });

  const template = html`
    <div class="detail-form-component" @focusout=${ui.flushDraft}>
      ${observe(headerView$)} ${observe(dedupView$)}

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

      ${MarkdownFieldComponent({
        ws,
        value$: draftBody$,
        placeholder: "Description...",
        resetMode$: sessionStart$.pipe(skip(1)),
        onChange: (body) => patchDraft({ body }),
        onAttachImage: async (file) => (await ws.attachImage(file, { deferUpload: latestMode === "draft" })).filename,
        onSubmit: () => void ui.commitForm(),
      })}

      <div class="form-field">
        <label>Labels</label>
        ${observe(labelsView$)}
        <div class="add-label-row">
          <input
            type="text"
            class="input-sm"
            placeholder="New label..."
            .value=${observe(newLabelText$)}
            @input=${(e: InputEvent) => newLabelText$.next((e.currentTarget as HTMLInputElement).value)}
            @keydown=${(e: KeyboardEvent) => {
              if (e.key === "Enter") {
                e.preventDefault();
                handleAddNewLabel();
              }
            }}
          />
          <button type="button" class="btn btn-sm" data-sfx="none" ?disabled=${observe(newLabelText$.pipe(map((t) => !t.trim())))} @click=${handleAddNewLabel}>
            Add
          </button>
        </div>
      </div>

      ${observe(dynamicFieldsView$)}

      <div class="d-foot">
        ${observe(
          hasPersistedOrEdit$.pipe(
            map((show) =>
              show ? html`<button type="button" class="btn btn-danger" data-sfx="none" @click=${() => void ui.discardForm()}>Discard</button>` : nothing,
            ),
          ),
        )}
        <button
          type="button"
          class="btn btn-primary"
          data-sfx="none"
          ?disabled=${observe(hasPersistedOrEdit$.pipe(map((ok) => !ok)))}
          @click=${() => void ui.commitForm()}
        >
          ${observe(formMode$.pipe(map((m) => (m === "draft" ? "Create" : "Update"))))}
        </button>
      </div>
    </div>
  `;

  return withEffect(template, effect$);
});
