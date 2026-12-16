import { EditorState } from "@codemirror/state";
import { showTooltip } from "@codemirror/view";
import { describe, expect, it } from "vitest";
import type { KnowledgeItem } from "../domain/item";
import { closeHashSession, createHashCompletionExtension, hashSessionField, moveHashActive, setHashResults } from "./hash-completion";

describe("CodeMirror Space-Tolerant Modal # Completion StateField", () => {
  it("triggers on # + character, stays open across subsequent spaces, and closes on Esc, newline, or deleting back to #", () => {
    let state = EditorState.create({ doc: "See ", extensions: [hashSessionField] });
    expect(state.field(hashSessionField)).toBeNull();

    // Bare '#' alone does NOT trigger yet (prevents heading flicker)
    state = state.update({ changes: { from: 4, insert: "#" }, selection: { anchor: 5 } }).state;
    expect(state.field(hashSessionField)).toBeNull();

    // First non-space character after '#' triggers search
    state = state.update({ changes: { from: 5, insert: "f" }, selection: { anchor: 6 } }).state;
    expect(state.field(hashSessionField)).toMatchObject({ from: 4, to: 6, query: "f" });

    // Multi-word query WITH SPACE after initial char stays active!
    state = state.update({ changes: { from: 6, insert: "ictional device" }, selection: { anchor: 21 } }).state;
    expect(state.field(hashSessionField)).toMatchObject({ from: 4, to: 21, query: "fictional device" });

    // Explicit Escape effect closes cleanly and typing more does NOT re-trigger
    let closed = state.update({ effects: closeHashSession.of(null) }).state;
    expect(closed.field(hashSessionField)).toBeNull();
    closed = closed.update({ changes: { from: 21, insert: " extra" }, selection: { anchor: 27 } }).state;
    expect(closed.field(hashSessionField)).toBeNull();

    // Newline also closes session
    const withNewline = state.update({ changes: { from: 21, insert: "\n" }, selection: { anchor: 22 } }).state;
    expect(withNewline.field(hashSessionField)).toBeNull();

    // Deleting back to bare '#' closes session
    const backToHash = state.update({ changes: { from: 5, to: 21, insert: "" }, selection: { anchor: 5 } }).state;
    expect(backToHash.field(hashSessionField)).toBeNull();
  });

  it("treats # + space, ## + space, ### + space, and ##word as Markdown headings and never triggers or immediately ejects", () => {
    // H1: '# Heading'
    let state = EditorState.create({ doc: "", extensions: [hashSessionField] });
    state = state.update({ changes: { from: 0, insert: "#" }, selection: { anchor: 1 } }).state;
    expect(state.field(hashSessionField)).toBeNull();
    state = state.update({ changes: { from: 1, insert: " " }, selection: { anchor: 2 } }).state;
    expect(state.field(hashSessionField)).toBeNull();
    state = state.update({ changes: { from: 2, insert: "Heading" }, selection: { anchor: 9 } }).state;
    expect(state.field(hashSessionField)).toBeNull();

    // H2 & H3: '## Sub' and '### Subsub'
    let h2 = EditorState.create({ doc: "", extensions: [hashSessionField] });
    for (const ch of "### Subheading") {
      const pos = h2.doc.length;
      h2 = h2.update({ changes: { from: pos, insert: ch }, selection: { anchor: pos + 1 } }).state;
      expect(h2.field(hashSessionField)).toBeNull();
    }

    // Multiple hashes without space ('##foo') also never trigger
    let multi = EditorState.create({ doc: "", extensions: [hashSessionField] });
    for (const ch of "##foo") {
      const pos = multi.doc.length;
      multi = multi.update({ changes: { from: pos, insert: ch }, selection: { anchor: pos + 1 } }).state;
      expect(multi.field(hashSessionField)).toBeNull();
    }

    // Inserting space right after '#' in an active '#foo' ejects immediately
    let active = EditorState.create({ doc: "", extensions: [hashSessionField] });
    active = active.update({ changes: { from: 0, insert: "#foo" }, selection: { anchor: 4 } }).state;
    expect(active.field(hashSessionField)).toMatchObject({ from: 0, to: 4, query: "foo" });
    active = active.update({ changes: { from: 1, insert: " " }, selection: { anchor: 5 } }).state;
    expect(active.field(hashSessionField)).toBeNull();
  });

  it("does not trigger when typing # inside a word or URL", () => {
    let state = EditorState.create({ doc: "https://example.com/page", extensions: [hashSessionField] });
    state = state.update({ changes: { from: 24, insert: "#sec" }, selection: { anchor: 28 } }).state;
    expect(state.field(hashSessionField)).toBeNull();
  });

  it("defers tooltip mount until initial results resolve and keeps a stable tooltip create function across navigation", () => {
    const mockItem = (n: number) => ({ localId: `id-${n}`, issueNumber: n, title: `Item ${n}`, labels: [], fields: {} }) as unknown as KnowledgeItem;
    let state = EditorState.create({ doc: "", extensions: [createHashCompletionExtension(async () => [])] });
    state = state.update({ changes: { from: 0, insert: "#f" }, selection: { anchor: 2 } }).state;
    // Pending initial search does not flash an empty "No matches" tooltip
    expect(state.field(hashSessionField)?.results).toBeNull();
    expect(state.facet(showTooltip).find(Boolean)).toBeUndefined();

    // Once results resolve, tooltip appears and keeps the exact same `create` reference across navigation & refinement
    state = state.update({ effects: setHashResults.of({ query: "f", results: [mockItem(1), mockItem(2)] }) }).state;
    const tip1 = state.facet(showTooltip).find(Boolean);
    expect(tip1).toBeTruthy();

    state = state.update({ effects: moveHashActive.of(1) }).state;
    expect(state.field(hashSessionField)?.activeIdx).toBe(1);
    const tip2 = state.facet(showTooltip).find(Boolean);
    expect(tip2!.create).toBe(tip1!.create);

    state = state.update({ changes: { from: 2, insert: "o" }, selection: { anchor: 3 } }).state;
    const tip3 = state.facet(showTooltip).find(Boolean);
    expect(tip3!.create).toBe(tip1!.create);
  });
});
