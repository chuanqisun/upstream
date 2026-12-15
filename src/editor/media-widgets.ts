import { RangeSetBuilder, type Extension } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, WidgetType, type DecorationSet, type ViewUpdate } from "@codemirror/view";
import type { UpMediaImgElement } from "../media/media-img.element";
import "../media/media-img.element";
import type { MediaUrlResolver } from "../media/resolver";

const MEDIA_MD_RE = /!\[([^\]]*)\]\((opfs:\/\/[a-zA-Z0-9._-]+|https:\/\/github\.com\/[^\s)]+\/assets\/[^\s)]+)\)/g;
const LOCAL_REF_RE = /#local:([a-zA-Z0-9-]+)/g;

class InlineMediaWidget extends WidgetType {
  readonly alt: string;
  readonly src: string;
  readonly resolver: MediaUrlResolver;

  constructor(alt: string, src: string, resolver: MediaUrlResolver) {
    super();
    this.alt = alt;
    this.src = src;
    this.resolver = resolver;
  }

  eq(other: InlineMediaWidget): boolean {
    return this.alt === other.alt && this.src === other.src;
  }

  toDOM(view: EditorView): HTMLElement {
    const wrap = document.createElement("span");
    wrap.className = "cm-media-chip";
    wrap.title = "Click to edit Markdown link";

    const img = document.createElement("up-media-img") as UpMediaImgElement;
    img.className = "cm-media-thumb";
    img.resolver = this.resolver;
    img.setAttribute("alt", this.alt || "attachment");
    img.setAttribute("src", this.src);

    const filename = this.src.split("/").pop()?.split("?")[0] || this.alt || "image";
    const badge = this.src.startsWith("opfs://") ? "OPFS" : "GitHub";

    const label = document.createElement("span");
    label.className = "cm-media-name";
    label.textContent = `${filename} · ${badge}`;

    const removeBtn = document.createElement("button");
    removeBtn.type = "button";
    removeBtn.className = "cm-media-rm";
    removeBtn.textContent = "×";
    removeBtn.title = "Remove attachment";
    removeBtn.onmousedown = (e) => {
      e.preventDefault();
      e.stopPropagation();
      const needle = `![${this.alt}](${this.src})`;
      const pos = view.posAtDOM(wrap);
      const line = view.state.doc.lineAt(pos);
      const relPos = pos - line.from;
      // Pick the occurrence closest to this widget's document position (handles duplicate images on one line)
      let bestIdx = -1;
      let bestDist = Infinity;
      let scan = line.text.indexOf(needle);
      while (scan >= 0) {
        const dist = Math.abs(scan - relPos);
        if (dist < bestDist) {
          bestDist = dist;
          bestIdx = scan;
        }
        scan = line.text.indexOf(needle, scan + 1);
      }
      if (bestIdx >= 0) {
        const start = line.from + bestIdx;
        view.dispatch({ changes: { from: start, to: start + needle.length, insert: "" } });
      }
    };

    wrap.append(img, label, removeBtn);
    return wrap;
  }

  ignoreEvent(event: Event): boolean {
    return (event.target as HTMLElement | null)?.classList?.contains("cm-media-rm") ?? false;
  }
}

class LocalRefWidget extends WidgetType {
  readonly localId: string;

  constructor(localId: string) {
    super();
    this.localId = localId;
  }

  eq(other: LocalRefWidget): boolean {
    return this.localId === other.localId;
  }

  toDOM(): HTMLElement {
    const span = document.createElement("span");
    span.className = "ref-chip is-static";
    span.textContent = `@Draft:${this.localId.slice(0, 6)}`;
    return span;
  }
}

function buildDecorations(view: EditorView, resolver: MediaUrlResolver): DecorationSet {
  const builder = new RangeSetBuilder<Decoration>();
  const sel = view.state.selection.main;
  const spans: Array<{ from: number; to: number; deco: Decoration }> = [];

  for (const { from, to } of view.visibleRanges) {
    const text = view.state.doc.sliceString(from, to);

    for (const match of text.matchAll(MEDIA_MD_RE)) {
      const mFrom = from + (match.index ?? 0);
      const mTo = mFrom + match[0].length;
      if (sel.from <= mTo && sel.to >= mFrom) continue;
      spans.push({
        from: mFrom,
        to: mTo,
        deco: Decoration.replace({ widget: new InlineMediaWidget(match[1], match[2], resolver) }),
      });
    }

    for (const match of text.matchAll(LOCAL_REF_RE)) {
      const mFrom = from + (match.index ?? 0);
      const mTo = mFrom + match[0].length;
      if (sel.from <= mTo && sel.to >= mFrom) continue;
      spans.push({
        from: mFrom,
        to: mTo,
        deco: Decoration.replace({ widget: new LocalRefWidget(match[1]) }),
      });
    }
  }

  spans.sort((a, b) => a.from - b.from || a.to - b.to);
  let lastTo = -1;
  for (const s of spans) {
    if (s.from < lastTo) continue;
    builder.add(s.from, s.to, s.deco);
    lastTo = s.to;
  }

  return builder.finish();
}

export function createMediaWidgetsExtension(resolver: MediaUrlResolver, onAttachImage: (file: File) => Promise<string | null>): Extension {
  const widgetPlugin = ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;

      constructor(view: EditorView) {
        this.decorations = buildDecorations(view, resolver);
      }

      update(update: ViewUpdate): void {
        if (update.docChanged || update.selectionSet || update.viewportChanged) {
          this.decorations = buildDecorations(update.view, resolver);
        }
      }
    },
    { decorations: (v) => v.decorations },
  );

  function handleImageFile(view: EditorView, file: File): void {
    void onAttachImage(file).then((filename) => {
      if (!filename) return;
      const pos = view.state.selection.main.head;
      const docLen = view.state.doc.length;
      const prefix = pos > 0 && view.state.doc.sliceString(pos - 1, pos) !== "\n" ? "\n" : "";
      const snippet = `${prefix}![screenshot](opfs://${filename})\n`;
      const insertAt = Math.min(pos, docLen);
      view.dispatch({
        changes: { from: insertAt, to: insertAt, insert: snippet },
        selection: { anchor: insertAt + snippet.length },
      });
    });
  }

  const pasteAndDrop = EditorView.domEventHandlers({
    paste(event, view) {
      if (view.state.readOnly) return false;
      const items = [...(event.clipboardData?.items ?? [])];
      const imageItem = items.find((i) => i.type.startsWith("image/"));
      if (!imageItem) return false;
      const file = imageItem.getAsFile();
      if (!file) return false;
      event.preventDefault();
      handleImageFile(view, file);
      return true;
    },
    drop(event, view) {
      if (view.state.readOnly) return false;
      const files = [...(event.dataTransfer?.files ?? [])];
      const imageFile = files.find((f) => f.type.startsWith("image/"));
      if (!imageFile) return false;
      event.preventDefault();
      handleImageFile(view, imageFile);
      return true;
    },
  });

  return [widgetPlugin, pasteAndDrop];
}
