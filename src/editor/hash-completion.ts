import { Prec, StateEffect, StateField, type Extension, type Text } from "@codemirror/state";
import { EditorView, keymap, showTooltip, ViewPlugin, type Tooltip, type ViewUpdate } from "@codemirror/view";
import { formatFieldValue, type KnowledgeItem } from "../domain/item";

export interface HashSessionState {
  from: number;
  to: number;
  query: string;
  activeIdx: number;
  results: KnowledgeItem[];
}

export const closeHashSession = StateEffect.define<null>();
const setHashResults = StateEffect.define<{ query: string; results: KnowledgeItem[] }>();
const moveHashActive = StateEffect.define<number>();

export const hashSessionField = StateField.define<HashSessionState | null>({
  create: () => null,

  update(value, tr) {
    for (const eff of tr.effects) {
      if (eff.is(closeHashSession)) return null;
      if (eff.is(setHashResults) && value?.query === eff.value.query) {
        const len = eff.value.results.length;
        return { ...value, results: eff.value.results, activeIdx: len ? Math.min(value.activeIdx, len - 1) : 0 };
      }
      if (eff.is(moveHashActive) && value?.results.length) {
        const len = value.results.length;
        return { ...value, activeIdx: (value.activeIdx + eff.value + len) % len };
      }
    }

    const { head, empty } = tr.state.selection.main;
    if (!empty) return null;

    if (value) {
      const from = tr.changes.mapPos(value.from, 1);
      const query = readHashQuery(tr.state.doc, from, head);
      if (query == null) return null;
      if (query === value.query && head === value.to && from === value.from) return value;
      return { ...value, from, to: head, query, activeIdx: query !== value.query ? 0 : value.activeIdx };
    }

    if (tr.docChanged && head >= 2) {
      const lineFrom = tr.state.doc.lineAt(head).from;
      let candidateFrom = -1;
      tr.changes.iterChanges((_fromA, _toA, fromB, toB, inserted) => {
        if (toB !== head || inserted.length === 0) return;
        const ins = inserted.toString();
        if (ins.startsWith("#") && ins.length >= 2) candidateFrom = fromB;
        else if (fromB > lineFrom && tr.state.doc.sliceString(fromB - 1, fromB) === "#") candidateFrom = fromB - 1;
      });
      if (candidateFrom >= lineFrom) {
        const query = readHashQuery(tr.state.doc, candidateFrom, head);
        if (query != null) return { from: candidateFrom, to: head, query, activeIdx: 0, results: [] };
      }
    }

    return null;
  },
});

export function createHashCompletionExtension(searchItems: (query: string) => Promise<KnowledgeItem[]>): Extension {
  const queryPlugin = ViewPlugin.fromClass(
    class {
      private lastQuery: string | null = null;
      private reqSeq = 0;

      update(update: ViewUpdate): void {
        const session = update.state.field(hashSessionField);
        if (!session) {
          this.lastQuery = null;
          return;
        }
        if (session.query === this.lastQuery) return;
        this.lastQuery = session.query;
        const seq = ++this.reqSeq;
        const { query } = session;

        void searchItems(query).then((results) => {
          if (seq !== this.reqSeq) return;
          const cur = update.view.state.field(hashSessionField);
          if (cur?.query === query) {
            update.view.dispatch({ effects: setHashResults.of({ query, results: results.slice(0, 8) }) });
          }
        });
      }
    },
  );

  const move = (delta: number) => (view: EditorView) => {
    const s = view.state.field(hashSessionField);
    if (!s?.results.length) return false;
    view.dispatch({ effects: moveHashActive.of(delta) });
    return true;
  };

  const commit = (view: EditorView) => {
    const s = view.state.field(hashSessionField);
    if (!s?.results.length) return false;
    commitHashChoice(view, s, s.results[s.activeIdx]);
    return true;
  };

  const hashKeymap = Prec.highest(
    keymap.of([
      { key: "ArrowDown", run: move(1) },
      { key: "ArrowUp", run: move(-1) },
      { key: "Enter", run: commit },
      { key: "Tab", run: commit },
    ]),
  );

  const domHandlers = EditorView.domEventHandlers({
    keydown(event, view) {
      if (event.key === "Escape" && view.state.field(hashSessionField)) {
        event.preventDefault();
        event.stopPropagation();
        view.dispatch({ effects: closeHashSession.of(null) });
        return true;
      }
      return false;
    },
    blur(_event, view) {
      if (view.state.field(hashSessionField)) {
        setTimeout(() => {
          if (!view.hasFocus && view.state.field(hashSessionField)) {
            view.dispatch({ effects: closeHashSession.of(null) });
          }
        }, 120);
      }
      return false;
    },
  });

  return [hashSessionField, hashTooltipExt, queryPlugin, hashKeymap, domHandlers];
}

function readHashQuery(doc: Text, from: number, to: number): string | null {
  if (to <= from + 1 || doc.sliceString(from, from + 1) !== "#") return null;
  const prev = from > 0 ? doc.sliceString(from - 1, from) : "";
  if (prev && !/[\s([\n]/.test(prev)) return null;
  const query = doc.sliceString(from + 1, to);
  if (!query || query.includes("\n") || /^[\s#]/.test(query)) return null;
  return query;
}

function commitHashChoice(view: EditorView, session: HashSessionState, item: KnowledgeItem): void {
  const token = item.issueNumber != null ? `#${item.issueNumber} ` : `#local:${item.localId} `;
  view.dispatch({
    changes: { from: session.from, to: session.to, insert: token },
    selection: { anchor: session.from + token.length },
    effects: closeHashSession.of(null),
  });
  view.focus();
}

function el(tag: string, className: string, text?: string): HTMLElement {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function renderTooltipDom(view: EditorView, session: HashSessionState): HTMLElement {
  const box = el("div", "menu cm-hash-tooltip");
  const head = el("div", "menu-head");
  head.append(el("span", "", session.results.length ? "Link issue" : `No matches for "#${session.query}"`), el("span", "", "↑↓ ↵ Esc"));
  box.appendChild(head);

  if (session.results.length > 0) {
    const list = el("div", "menu-list");
    session.results.forEach((item, idx) => {
      const btn = el("button", "menu-item cm-hash-item") as HTMLButtonElement;
      btn.type = "button";
      btn.dataset.active = String(idx === session.activeIdx);

      const titleWrap = el("span", "cm-hash-title");
      titleWrap.append(el("span", "cm-hash-num", item.issueNumber != null ? `#${item.issueNumber}` : "Draft"), ` ${item.title}`);

      const tag = item.labels[0] || Object.values(item.fields).map(formatFieldValue).find(Boolean) || "";
      btn.append(titleWrap, el("span", "cm-hash-tag", tag));
      btn.onmousedown = (e) => {
        e.preventDefault();
        const latest = view.state.field(hashSessionField);
        if (latest) commitHashChoice(view, latest, item);
      };
      list.appendChild(btn);
    });
    box.appendChild(list);
  }

  return box;
}

const hashTooltipExt = showTooltip.compute([hashSessionField], (state): Tooltip | null => {
  const session = state.field(hashSessionField);
  if (!session) return null;

  return {
    pos: session.from,
    above: false,
    strictSide: false,
    create(view) {
      const dom = renderTooltipDom(view, session);
      return {
        dom,
        update(update) {
          const next = update.state.field(hashSessionField);
          const prev = update.startState.field(hashSessionField);
          if (next && (prev?.query !== next.query || prev?.activeIdx !== next.activeIdx || prev?.results !== next.results)) {
            dom.replaceChildren(...renderTooltipDom(update.view, next).childNodes);
          }
        },
      };
    },
  };
});
