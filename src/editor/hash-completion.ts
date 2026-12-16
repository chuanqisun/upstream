import { Prec, StateEffect, StateField, type Extension, type Text } from "@codemirror/state";
import { EditorView, keymap, showTooltip, ViewPlugin, type Tooltip, type ViewUpdate } from "@codemirror/view";
import { playSfx } from "../audio/sfx";
import { formatFieldValue, formatItemNum, type KnowledgeItem } from "../domain/item";

export interface HashSessionState {
  from: number;
  to: number;
  query: string;
  activeIdx: number;
  results: KnowledgeItem[] | null;
}

const HASH_LISTBOX_ID = "cm-hash-list";

export const closeHashSession = StateEffect.define<null>();
export const setHashResults = StateEffect.define<{ query: string; results: KnowledgeItem[] }>();
export const moveHashActive = StateEffect.define<number>();

export const hashSessionField = StateField.define<HashSessionState | null>({
  create: () => null,

  update(value, tr) {
    for (const eff of tr.effects) {
      if (eff.is(closeHashSession)) return null;
      if (eff.is(setHashResults) && value?.query === eff.value.query) {
        const len = eff.value.results.length;
        return { ...value, results: eff.value.results, activeIdx: len ? Math.min(value.activeIdx, len - 1) : 0 };
      }
      if (eff.is(moveHashActive) && value?.results?.length) {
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
        if (query != null) return { from: candidateFrom, to: head, query, activeIdx: 0, results: null };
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
          if (seq !== this.reqSeq || !update.view.dom.isConnected) return;
          if (update.view.state.field(hashSessionField)?.query === query) {
            update.view.dispatch({ effects: setHashResults.of({ query, results: results.slice(0, 8) }) });
          }
        });
      }
    },
  );

  return [hashSessionField, hashAriaExt, hashTooltipExt, queryPlugin, hashKeymap, hashDomHandlers];
}

const moveActive = (delta: number) => (view: EditorView) => {
  const s = view.state.field(hashSessionField);
  if (!s?.results?.length) return false;
  if (s.results.length > 1) playSfx("nav");
  view.dispatch({ effects: moveHashActive.of(delta) });
  return true;
};

const commitActive = (view: EditorView) => {
  const s = view.state.field(hashSessionField);
  if (!s?.results?.length) return false;
  commitHashChoice(view, s, s.results[s.activeIdx]);
  return true;
};

const hashKeymap = Prec.highest(
  keymap.of([
    { key: "ArrowDown", run: moveActive(1) },
    { key: "ArrowUp", run: moveActive(-1) },
    { key: "Enter", run: commitActive },
    { key: "Tab", run: commitActive },
  ]),
);

const hashDomHandlers = EditorView.domEventHandlers({
  keydown(event, view) {
    if (event.key !== "Escape" || !view.state.field(hashSessionField)) return false;
    event.preventDefault();
    event.stopPropagation();
    view.dispatch({ effects: closeHashSession.of(null) });
    return true;
  },
  blur(_event, view) {
    if (view.state.field(hashSessionField)) {
      setTimeout(() => {
        if (view.dom.isConnected && !view.hasFocus && view.state.field(hashSessionField)) {
          view.dispatch({ effects: closeHashSession.of(null) });
        }
      }, 120);
    }
    return false;
  },
});

const hashAriaExt = EditorView.contentAttributes.compute([hashSessionField], (state) => {
  const s = state.field(hashSessionField);
  if (!s || s.results === null) return {};
  const attrs: Record<string, string> = { "aria-autocomplete": "list", "aria-expanded": "true" };
  if (s.results.length) {
    attrs["aria-controls"] = HASH_LISTBOX_ID;
    attrs["aria-activedescendant"] = `cm-hash-opt-${s.activeIdx}`;
  }
  return attrs;
});

const hashTooltipExt = showTooltip.compute([hashSessionField], (state): Tooltip | null => {
  const session = state.field(hashSessionField);
  if (!session || session.results === null) return null;
  return { pos: session.from, above: false, strictSide: false, create: createHashTooltipView };
});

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
  playSfx("click", "tap");
  view.dispatch({
    changes: { from: session.from, to: session.to, insert: token },
    selection: { anchor: session.from + token.length },
    effects: closeHashSession.of(null),
  });
  view.focus();
}

function el(tag: string, className: string, text?: string): HTMLElement {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

// Stable module-level reference: CodeMirror matches existing tooltips via `other.create === tip.create`
// so `update()` runs in-place instead of destroying and recreating the DOM (which resets scrollTop to 0).
function createHashTooltipView(view: EditorView) {
  const dom = el("div", "menu cm-hash-tooltip");
  const head = el("div", "menu-head");
  const headTitle = el("span", "");
  const hints = el("span", "");
  hints.append(el("kbd", "", "↑↓"), " ", el("kbd", "", "↵"), " ", el("kbd", "", "Esc"));
  head.append(headTitle, hints);

  const list = el("div", "menu-list");
  list.id = HASH_LISTBOX_ID;
  list.setAttribute("role", "listbox");
  dom.append(head);

  let optionEls: HTMLButtonElement[] = [];
  let activeIdx = -1;

  function setActive(nextIdx: number): void {
    if (activeIdx === nextIdx) return;
    optionEls[activeIdx]?.setAttribute("aria-selected", "false");
    activeIdx = nextIdx;
    const nextEl = optionEls[activeIdx];
    if (!nextEl) return;
    nextEl.setAttribute("aria-selected", "true");
    nextEl.scrollIntoView({ block: "nearest" });
  }

  function renderResults(targetView: EditorView, session: HashSessionState): void {
    const results = session.results ?? [];
    headTitle.textContent = results.length ? "Link issue" : `No matches for "#${session.query}"`;
    if (!results.length) {
      optionEls = [];
      activeIdx = -1;
      list.remove();
      return;
    }

    optionEls = results.map((item, idx) => {
      const btn = el("button", "menu-item cm-hash-item") as HTMLButtonElement;
      btn.type = "button";
      btn.id = `cm-hash-opt-${idx}`;
      btn.setAttribute("role", "option");
      btn.setAttribute("aria-selected", String(idx === session.activeIdx));

      const titleWrap = el("span", "cm-hash-title");
      titleWrap.append(el("span", "cm-hash-num", formatItemNum(item, "Draft")), ` ${item.title}`);

      const tag = item.labels[0] || Object.values(item.fields).map(formatFieldValue).find(Boolean) || "";
      btn.append(titleWrap, el("span", "cm-hash-tag", tag));
      btn.onmousedown = (e) => {
        e.preventDefault();
        const latest = targetView.state.field(hashSessionField);
        if (latest) commitHashChoice(targetView, latest, item);
      };
      return btn;
    });
    activeIdx = session.activeIdx;
    list.replaceChildren(...optionEls);
    if (!list.parentNode) dom.append(list);
  }

  const initial = view.state.field(hashSessionField);
  if (initial) renderResults(view, initial);
  return {
    dom,
    update(update: ViewUpdate) {
      const next = update.state.field(hashSessionField);
      const prev = update.startState.field(hashSessionField);
      if (!next || next.results === null) return;
      if (prev?.results !== next.results) {
        renderResults(update.view, next);
        optionEls[activeIdx]?.scrollIntoView({ block: "nearest" });
      } else {
        if (prev?.query !== next.query && !next.results.length) headTitle.textContent = `No matches for "#${next.query}"`;
        if (prev?.activeIdx !== next.activeIdx) setActive(next.activeIdx);
      }
    },
  };
}
