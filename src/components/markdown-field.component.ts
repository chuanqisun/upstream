import { html, nothing } from "lit";
import { ref } from "lit/directives/ref.js";
import { BehaviorSubject, map, Observable, of, switchMap } from "rxjs";
import { playSfx } from "../audio/sfx";
import "../editor/markdown-editor.element";
import type { UpMarkdownEditorElement } from "../editor/markdown-editor.element";
import type { WorkspaceStore } from "../state/workspace-store";
import { component, handleRovingKeyDown, observe, slice, withEffect } from "../ui-kit";
import "./markdown-field.component.css";
import { renderMarkdownBlocks, type MarkdownRenderHandlers } from "./markdown-view";

export type MarkdownFieldMode = "write" | "preview";

export interface MarkdownFieldProps {
  ws: WorkspaceStore;
  value$: Observable<string>;
  placeholder: string;
  lazy?: boolean;
  disabled$?: Observable<boolean>;
  resetMode$?: Observable<unknown>;
  emptyPreviewText?: string;
  onChange: (next: string) => void;
  onAttachImage: (file: File) => Promise<string | null>;
  onSubmit: () => void;
  onJumpIssueNumber?: (num: number) => void;
  onJumpLocalId?: (localId: string) => void;
}

const EMPTY_DRAFT_TITLES: ReadonlyMap<string, string> = new Map();

export const MarkdownFieldComponent = component((props: MarkdownFieldProps) => {
  const mode$ = new BehaviorSubject<MarkdownFieldMode>("write");
  const isPreview$ = slice(mode$, (m) => m === "preview");
  let editorEl: UpMarkdownEditorElement | null = null;

  const setMode = (next: MarkdownFieldMode, focusEditor = false) => {
    if (mode$.value === next) return;
    mode$.next(next);
    if (next === "write" && focusEditor) queueMicrotask(() => editorEl?.focus());
  };

  const onTabKeyDown = (e: KeyboardEvent) => {
    handleRovingKeyDown<HTMLButtonElement>(e, '[role="tab"]', {
      onMove: (target) => {
        const next = target.dataset.mode as MarkdownFieldMode | undefined;
        if (!next) return;
        setMode(next);
        playSfx("nav");
      },
    });
  };

  const handlers: MarkdownRenderHandlers = {
    draftTitles: EMPTY_DRAFT_TITLES,
    onJumpIssueNumber: props.onJumpIssueNumber ?? (() => {}),
    onJumpLocalId: props.onJumpLocalId ?? (() => {}),
  };

  // Only invoke marked.lexer() while Preview tab is active (zero parsing while typing)
  const previewView$ = isPreview$.pipe(
    switchMap((isPrev) =>
      isPrev
        ? props.value$.pipe(
            map((body) => html`<div class="mf-preview md-body">${renderMarkdownBlocks(body, handlers, props.emptyPreviewText ?? "Nothing to preview.")}</div>`),
          )
        : of(nothing),
    ),
  );

  const resetEffect$ = new Observable<void>(() => {
    const sub = props.resetMode$?.subscribe(() => {
      if (mode$.value !== "write") mode$.next("write");
    });
    return () => sub?.unsubscribe();
  });

  const template = html`
    <div class="markdown-field-component" data-mode=${observe(mode$)}>
      <div class="mf-head" role="tablist" aria-label="Editor mode" @keydown=${onTabKeyDown}>
        <button
          type="button"
          class="mf-tab"
          role="tab"
          data-mode="write"
          aria-selected=${observe(isPreview$.pipe(map((p) => String(!p))))}
          tabindex=${observe(isPreview$.pipe(map((p) => (p ? "-1" : "0"))))}
          @click=${() => setMode("write", true)}
        >
          Write
        </button>
        <button
          type="button"
          class="mf-tab"
          role="tab"
          data-mode="preview"
          aria-selected=${observe(isPreview$.pipe(map(String)))}
          tabindex=${observe(isPreview$.pipe(map((p) => (p ? "0" : "-1"))))}
          @click=${() => setMode("preview")}
        >
          Preview
        </button>
      </div>
      <div class="mf-body">
        <up-markdown-editor
          ?lazy=${Boolean(props.lazy)}
          ?hidden=${observe(isPreview$)}
          ?disabled=${props.disabled$ ? observe(props.disabled$) : false}
          placeholder=${props.placeholder}
          .value=${observe(props.value$)}
          .searchItems=${props.ws.searchFts}
          .mediaResolver=${props.ws.mediaResolver}
          .onAttachImage=${props.onAttachImage}
          ${ref((el) => {
            editorEl = (el as UpMarkdownEditorElement) || null;
          })}
          @value-change=${(e: CustomEvent<string>) => props.onChange(e.detail)}
          @editor-submit=${props.onSubmit}
        ></up-markdown-editor>
        ${observe(previewView$)}
      </div>
    </div>
  `;

  return withEffect(template, resetEffect$);
});
