import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { Compartment, EditorState, Prec } from "@codemirror/state";
import { EditorView, keymap, placeholder } from "@codemirror/view";
import { tags } from "@lezer/highlight";
import type { KnowledgeItem } from "../domain/item";
import type { MediaUrlResolver } from "../media/resolver";
import { createHashCompletionExtension } from "./hash-completion";
import "./markdown-editor.css";
import { createMediaWidgetsExtension } from "./media-widgets";

export interface MarkdownEditorOptions {
  initialValue: string;
  initialSelection?: { anchor: number; head: number };
  placeholderText?: string;
  disabled?: boolean;
  searchItems: (query: string) => Promise<KnowledgeItem[]>;
  mediaResolver: MediaUrlResolver;
  onAttachImage: (file: File) => Promise<string | null>;
  onChange: (value: string) => void;
  onSubmit?: () => void;
}

export interface MarkdownEditorHandle {
  setValue(next: string): void;
  reset(next: string): void;
  setDisabled(disabled: boolean): void;
  focus(): void;
  destroy(): void;
}

/* Primer semantic syntax tokens automatically adapt to [data-color-mode] without remounting */
const primerHighlight = HighlightStyle.define([
  { tag: [tags.heading1, tags.heading2, tags.heading3, tags.heading], color: "var(--syn-heading)", fontWeight: "600" },
  { tag: tags.strong, fontWeight: "600", color: "var(--fgColor-default)" },
  { tag: tags.emphasis, fontStyle: "italic", color: "var(--fgColor-default)" },
  { tag: tags.monospace, color: "var(--fgColor-default)", backgroundColor: "var(--syn-code-bg)" },
  { tag: [tags.link, tags.url], color: "var(--fgColor-accent)", textDecoration: "underline" },
  { tag: [tags.keyword, tags.operator], color: "var(--syn-keyword)", fontWeight: "500" },
  { tag: [tags.string, tags.number], color: "var(--syn-string)" },
  { tag: [tags.comment, tags.quote, tags.meta], color: "var(--syn-comment)" },
]);

export function mountMarkdownEditor(container: HTMLElement, opts: MarkdownEditorOptions): MarkdownEditorHandle {
  // Use the DOM tree root (not assignedSlot's shadow root, which CodeMirror's default getRoot() walks into
  // when slotted inside <up-split-pane>, breaking root.activeElement and DOM selection sync after dispatch).
  const rootNode = container.getRootNode();
  const root = rootNode instanceof Document || rootNode instanceof ShadowRoot ? rootNode : document;
  const editableComp = new Compartment();
  const editableExt = (disabled: boolean) => [EditorState.readOnly.of(disabled), EditorView.editable.of(!disabled)];
  let isDisabled = Boolean(opts.disabled);

  const createState = (doc: string, selection?: { anchor: number; head: number }) =>
    EditorState.create({
      doc,
      selection,
      extensions: [
        history(),
        Prec.highest(
          keymap.of([
            {
              key: "Mod-Enter",
              run: () => {
                if (!opts.onSubmit) return false;
                opts.onSubmit();
                return true;
              },
            },
          ]),
        ),
        keymap.of([...defaultKeymap, ...historyKeymap]),
        editableComp.of(editableExt(isDisabled)),
        markdown({ base: markdownLanguage }),
        syntaxHighlighting(primerHighlight),
        EditorView.lineWrapping,
        placeholder(opts.placeholderText || "Description..."),
        createHashCompletionExtension(opts.searchItems),
        createMediaWidgetsExtension(opts.mediaResolver, opts.onAttachImage),
        EditorView.updateListener.of((update) => {
          if (update.docChanged) opts.onChange(update.state.doc.toString());
        }),
      ],
    });

  const view = new EditorView({
    parent: container,
    root,
    state: createState(opts.initialValue, opts.initialSelection),
  });

  return {
    setValue(next: string) {
      const current = view.state.doc.toString();
      if (current !== next) view.dispatch({ changes: { from: 0, to: current.length, insert: next } });
    },
    reset(next: string) {
      view.setState(createState(next));
    },
    setDisabled(disabled: boolean) {
      isDisabled = disabled;
      view.dispatch({ effects: editableComp.reconfigure(editableExt(disabled)) });
    },
    focus() {
      view.focus();
    },
    destroy() {
      view.destroy();
    },
  };
}
