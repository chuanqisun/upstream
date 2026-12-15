# Usability Round 22 — Eigen Plan: Focus Ring, Roving Groups & Focus Audio

## Guiding Design Architecture (3 Composable Eigen Solutions)

Rather than patching pills, tabs, table headers, and audio edge cases individually, all three requests dissolve into **three small, orthogonal, browser-native primitives** that compose with zero glue code and **delete more code than they add**:

1. **Eigen Focus Styling (`reset.css` + `outline` invariant):**
   - Declare one global `:focus-visible` rule in `src/styles/reset.css` and enforce a single stylesheet invariant: **`outline` belongs exclusively to `:focus-visible` (never to selection state)**.
   - Eliminates the pill selection-vs-focus collision _and_ every missing/inconsistent focus ring across the app while **deleting** duplicated `:focus-visible` blocks.
2. **Eigen Roving Primitive (`roving()` directive in `src/ui-kit/roving.ts`):**
   - One declarative Lit element directive (`${roving(selector, opts?)}`) shared by **all four** single-tab-stop groups: View Tabs, Write/Preview Tabs, Table Header, and Pill Pickers (`Labels`, `Category`, `SINGLE_SELECT`, `MULTI_SELECT`, Conflict Merge).
   - **Deletes** per-component keydown/focusin handlers and manual `activeHeadKey` state; adds a single attribute to `renderPillPicker`.
3. **Eigen Focus Audio (`:focus-visible` + foreground-priority coalescing in `src/audio/engine.ts`):**
   - Audio focus obeys the exact same browser truth as visual focus: `focusin` only triggers when `el.matches(":focus-visible")`.
   - Foreground semantic cues (`open`, `close`, `save`, `nav`, `click`, `wake`) preempt background focus cues in the same turn via a single microtask coalescer.
   - Eliminates all modality timers, `<label>` hacks, and hard-coded `data-sfx-focus="none"` opt-outs by construction.

```
[roving() moves focus] ──▶ Browser sets :focus-visible ──▶ Global CSS ring paints
                                       │
                                       ▼ (composed focusin)
                           Audio hears :focus-visible
                         (coalesced if foreground cue fires)
```

---

## 1. Edit Panel Pill Focus State (CSS Eigen Solution)

### Root Cause

In `src/styles/controls.css:345-370`:

- `.pill-picker button.gh-label` has no `:focus-visible` rule.
- `[aria-pressed="true"]` sets `outline: 1px solid var(--fgColor-accent)`, which overrides the browser UA focus ring — making a **focused selected pill identical to an unfocused selected pill**.
- Unselected pills set `opacity: 0.78`, dimming any focus ring drawn on them.
- `:root[data-color-mode="light"] .gh-label` (`controls.css:162`, specificity `0,3,0`) outranks `.pill-picker button.gh-label` (`0,2,1`), breaking light-mode overrides.

### Eigen Fix

1. **One global `:focus-visible` rule in `src/styles/reset.css`:**
   ```css
   :focus-visible {
     outline: 2px solid var(--fgColor-accent);
     outline-offset: 2px;
   }
   ```
   - Automatically gives pills, buttons, links, `<summary>`, checkboxes, `.dedup-item`, `.bl-item`, `.ref-chip`, and `.sort-btn` the exact same prominent Primer focus ring.
   - **Delete** redundant `&:focus-visible` declarations from `.btn`, `.filter-trigger`, and `.sort-btn` (keep `outline-offset: -2px` only on the three flush/clipped surfaces: `.facetbar-component .tab-inner`, `.markdown-field-component .mf-tab`, and `.master-table-component tbody`).
2. **Eliminate the specificity trap with `:where()` (`src/styles/controls.css`):**
   - Change `:root[data-color-mode="light"] .gh-label` to `:where(:root[data-color-mode="light"]) .gh-label` (specificity `0,1,0`, identical to `.gh-label`) and drive `.gh-label` fill/border alphas from two custom properties (`--pill-bg-a`, `--pill-bd-a`).
3. **Reserve `outline` for focus; express pill selection purely on surface & border (`src/styles/controls.css`):**
   - **Delete** `outline: 1px solid var(--fgColor-accent)` and `border-color: var(--fgColor-accent)` from `[aria-pressed="true"]`, and **delete** `opacity: 0.78` from unselected pills (so `:focus-visible` is never dimmed by element opacity).
   - **Unselected (`aria-pressed="false"`):** quiet tinted surface (`--pill-bg-a: 0.08`, `--pill-bd-a: 0.28`, muted text via `color-mix` or softer OKLCH contrast).
   - **Selected (`aria-pressed="true"`):** vivid tinted surface (`--pill-bg-a: 0.30`, `--pill-bd-a: 0.90`, full text contrast, `font-weight: 600` stabilized by `boldStable` for zero layout shift).
   - **Focused (`:focus-visible`):** inherited straight from `reset.css` (`2px solid var(--fgColor-accent)`, `outline-offset: 2px`) — **zero pill-specific `:focus-visible` CSS needed**. Even a selected blue pill gets a clean page-background halo separating its border from the outer `2px` accent ring.

| State                | Inside (Surface & Border)                    | Outside (`outline`)                               |
| -------------------- | -------------------------------------------- | ------------------------------------------------- |
| Unselected + Blurred | Quiet tint, soft border, weight `500`        | None                                              |
| Unselected + Focused | Quiet tint, soft border, weight `500`        | `2px solid var(--fgColor-accent)` (`offset: 2px`) |
| Selected + Blurred   | Vivid tint, crisp solid border, weight `600` | None                                              |
| Selected + Focused   | Vivid tint, crisp solid border, weight `600` | `2px solid var(--fgColor-accent)` (`offset: 2px`) |

---

## 2. Single-Tab-Stop Pill Groups (Roving Eigen Solution)

### Root Cause

Every interactive pill picker in the app (`Labels`, `Category`, `SINGLE_SELECT <= 6`, `MULTI_SELECT`, Conflict Merge) renders via `renderPillPicker` (`src/ui-kit/primitives.ts:22-47`), where every `<button>` has default `tabindex="0"`. Meanwhile, `Facetbar`, `MarkdownField`, and `MasterTable` each wire up `handleRovingKeyDown` differently (with `MasterTable` maintaining ~40 lines of manual `activeHeadKey` / `onHeadFocusIn` / `stopKey` bookkeeping).

### Eigen Fix — One Declarative `roving()` Directive (`src/ui-kit/roving.ts`)

Replace ad-hoc per-component roving plumbing with one Lit `ElementPart` `AsyncDirective` (following the exact pattern of `onIntersect` in `src/ui-kit/intersect.ts`):

```ts
roving(selector: string, opts?: {
  manageTabIndex?: boolean; // default true (free roving: pills, table header); false for reactive tabs
  scrollIntoView?: boolean;
  onMove?: (target: HTMLElement) => void;
})
```

How it works (~50 LOC total, pure DOM, zero `audio` imports):

- Attaches `keydown`, `focusin`, and `click` (handles Safari, which doesn't focus `<button>` on mouse click) directly on the container, cleaned up on `disconnected()`.
- **Keyboard:** `ArrowLeft` / `ArrowRight` (wrapping) and `Home` / `End` (clamped), identical across View Tabs, Write/Preview Tabs, Table Header, and Pill Pickers.
  - Optional: also treat `ArrowUp` / `ArrowDown` as prev / next (`-1` / `+1`) when `vertical: true` (or keep uniform `←/→/Home/End` everywhere — zero `getBoundingClientRect()` geometry hacks).
- **TabIndex ownership (`manageTabIndex: true`):**
  - Tracks `activeEl: HTMLElement | null` directly on the directive instance.
  - After render (coalesced via one microtask so Lit has committed children), ensures **exactly one** matching item has `tabIndex = 0` and all others `-1`:
    - If `activeEl` is still in `items`, keep it (toggling a pill never clobbers its `tabIndex = 0`!).
    - Otherwise (initial mount or focused draft-only label removed from DOM), promote the first `[aria-pressed="true"], [aria-selected="true"]` item, else `items[0]`.
- **Single-select & multi-select uniformity:**
  - All pill pickers share one simple mental model matching **Table Header**: `Tab` enters as 1 stop, arrows move focus across pills, `Space`/`Enter` toggles (for single-select, selecting an option replaces the previous one and re-activating clears to `null`).
  - _(If auto-select on arrow is preferred specifically for single-select fields like `Category`, `project-field.ts` only needs a 2-line `onMove` callback — zero architecture change.)_

### Code Deleted vs Added

- **`src/ui-kit/primitives.ts`**: Add `${roving("button")}` + `role="group"` + `aria-label` to `<div class="pill-picker">` (+2 lines; zero new directive class, zero `resetKey` plumbing).
- **`src/components/master-table.component.ts`**: **Delete** `activeHeadKey`, `onHeadKeyDown`, `onHeadFocusIn`, `stopKey`, `isTabStop`, `data-sort-key`, `tabindex=...`, and `playSfx` import (~40 lines deleted; replaced by `<thead ${roving(".sort-btn")}>`).
- **`src/components/facetbar.component.ts`**: **Delete** `onViewsKeyDown`; replace with `${roving('[role="tab"]', { manageTabIndex: false, scrollIntoView: true, onMove: ... })}`.
- **`src/components/markdown-field.component.ts`**: **Delete** `onTabKeyDown`; replace with `${roving('[role="tab"]', { manageTabIndex: false, onMove: ... })}`.
- **Net result:** Fewer lines across the codebase, all 4 roving surfaces unified under one primitive, zero `ui-kit → audio` circular imports.

---

## 3. Keyboard & Click Focus Sound Effects (Audio Eigen Solution)

### Root Cause

Today, mouse gliding plays `hover` and clicking buttons plays `click`/`toggle`/`open`, while **keyboard `Tab` traversal** and **clicking/Tabbing into text inputs and Markdown editors** are completely silent.

### Eigen Fix — Native `:focus-visible` + Foreground-Priority Coalescing

The W3C `:focus-visible` heuristic in Chrome, Firefox, and Safari **already implements the exact modality rule we want**:

| Interaction                                                                                                                               | `el.matches(":focus-visible")` | Focus SFX                                                                         |
| ----------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------ | --------------------------------------------------------------------------------- |
| Mouse click on button / pill / link / tab / checkbox / summary / select / table row                                                       | `false`                        | Silent (already plays `click`/`toggle`/`open`)                                    |
| Mouse click or touch tap on `<input>` (text/url/number/date/password), `<textarea>`, CodeMirror `.cm-content`, or `<label for="...">`     | `true`                         | **Plays focus cue** (once on entry; caret clicks inside do not re-fire `focusin`) |
| Keyboard `Tab` / `Shift+Tab` onto **any** focusable element (incl. Shadow DOM `.divider` & `.close-btn` via `focusin`'s `composed: true`) | `true`                         | **Plays focus cue**                                                               |
| Keyboard `Arrow*` / `Home` / `End` inside `roving()` (pills, table header)                                                                | `true`                         | **Plays focus cue**                                                               |
| Keyboard `Arrow*` inside View Tabs / Write-Preview Tabs                                                                                   | `true`                         | **Coalesced by `nav`** (foreground wins)                                          |
| Omnibox focus (click or Tab)                                                                                                              | `true`                         | **Coalesced by `open`** (foreground wins — zero `data-sfx-focus="none"` opt-out!) |
| Programmatic `.focus()` after `open` / `close` / `save` / `click` / `wake`                                                                | `true` or `false`              | **Coalesced by foreground cue**                                                   |

#### How Foreground-Priority Coalescing Works (~18 lines in `src/audio/engine.ts`)

1. **Two cue tiers:**
   - **Foreground cues** (`nav`, `click`, `toggle_on`, `toggle_off`, `open`, `close`, `save`, `sync`, `error`, `wake`): play immediately; non-toggle foreground transitions (`nav`, `click`, `open`, `close`, `save`, `wake`) cancel any queued focus microtask and stamp `lastTransitionAt = now`.
     _(Excluding `toggle_on`/`toggle_off` means pressing `Space` to toggle a pill followed immediately by `ArrowRight` plays both cleanly.)_
   - **Background focus cue** (`focus` / `focus_input`): on document capture `focusin`, resolve `el = e.composedPath()[0]`. If `el instanceof Element && el.matches(":focus-visible")` (and not an internal handoff within the same `up-markdown-editor`), schedule playback in `queueMicrotask`.
   - When the microtask runs (after synchronous bubble handlers like Omnibox `@focus` → `open` have executed!), skip if cancelled, within ~30ms of `lastTransitionAt`, or within `FOCUS_COOLDOWN_MS` (55ms, throttles held-Tab auto-repeat).
2. **Preventing the lazy editor upgrade edge case at its source (`src/editor/markdown-editor.element.ts`):**
   - Move `stub?.remove()` to run **after** `this.handle.focus()` (2-line reorder, 0 net lines).
   - Now `e.relatedTarget` is still connected inside `<up-markdown-editor>`, so checking `prev?.closest("up-markdown-editor") === next.closest("up-markdown-editor")` (when non-null) prevents double-triggering on both lazy CodeMirror upgrade and internal editor widget refocusing—without timers or flags.

### Soundboard Cleanup & Focus Sound Exploration (`docs/19-soundboard.html`)

Before wiring DSP constants into `src/audio/engine.ts`, clean up and update `docs/19-soundboard.html`:

1. **Delete unused legacy sounds (~3,400 lines removed):**
   - Remove rejected Concepts 01–06 (Material CDN loader, Obsidian & Sub, etc.), unused DSP helpers (`playAnalog`, `playFmPing`, `playServo`, `brownBuf`, `satCurveWarm`), and all unchosen variants from LAB A (Hover), LAB B (Resize), and LAB C (Scroll).
   - Keep **only** the live production palette (`Upstream Signature` 11 cues + `Anodized Knurled Wheel` scroll + `Magnetic Vernier Track` resize).
2. **Add Focus Sound Exploration (6 distinct options + live eigen Edit-Form Sandbox):**
   Audition **single-voice (pure eigen)** vs **size-scaled** vs **2-voice / 3-voice** concepts live with real Tab/Arrow/Click interactions (including Omnibox coalescing, inputs, editor, single-tab-stop Category & Labels pills, and buttons):
   - **01 · Unified Micro-Tap (1 Voice)** — One ultra-clean dry cue for _every_ `:focus-visible` element (zero target branching).
   - **02 · Scale-by-Mass Tap (1 Formula)** — Single DSP formula whose pitch/decay scales by widget size (`pill 1.25×` · `button 1.0×` · `input/editor 0.72×`).
   - **03 · Optical Reticle & Ink Well (2 Voices)** — Bone-dry optical reticle tick on controls/pills; soft felt nib breath + whisper `E5` on inputs/editors.
   - **04 · Ceramic Rest & Magnetic Slate (2 Voices)** — Warm matte low-mid body on controls/pills; soft magnetic slate cushion on inputs/editors (zero high-pitch sparkle).
   - **05 · Watchmaker Detent & Parchment (2 Voices, Zero Pitch)** — Pure mechanical caliper detent on controls/pills; archival parchment press on inputs/editors (zero tonal competition with `click`/`toggle`/`save`).
   - **06 · Cmaj9 Crystal Bead & Dewdrop (3 Voices)** — Musical Cmaj9 continuity (`G5·B5` button · `D6·E6` pill · `C4→G4` glass whisper on input/editor).

---

## 4. Implementation Sequence & Verification

| Phase                         | Scope                                                                     | Files                                                                                                                                                                                                                                                                                           |
| ----------------------------- | ------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Step 1 (Now)**              | Clean unused sounds in soundboard & add interactive Focus Exploration Lab | `docs/19-soundboard.html`                                                                                                                                                                                                                                                                       |
| **Step 2 (After sound pick)** | Global `:focus-visible` + pill selection cleanup                          | `src/styles/reset.css`, `src/styles/controls.css`, `src/components/master-table.component.css`, `src/components/facetbar.component.css`                                                                                                                                                         |
| **Step 3**                    | Unified `roving()` directive across Tabs, Table Header, and Pill Pickers  | `src/ui-kit/roving.ts`, `src/ui-kit/primitives.ts`, `src/components/master-table.component.ts`, `src/components/facetbar.component.ts`, `src/components/markdown-field.component.ts`, `src/components/detail-form.component.ts`, `src/components/project-field.ts`, `src/ui-kit/ui-kit.test.ts` |
| **Step 4**                    | `:focus-visible` + foreground-priority focus SFX in audio engine          | `src/audio/sfx.ts`, `src/audio/engine.ts`, `src/editor/markdown-editor.element.ts`, `src/audio/sfx.test.ts`                                                                                                                                                                                     |

### Verification

- `npm run check` (`oxfmt`, `tsc`, `vite build`, `vitest run`).
- Dark + Light mode keyboard walkthrough of Edit/Create form, Table Header, View Tabs, and Conflict Merge.
- Audio walkthrough confirming focus cues on Tab, pill/header roving, and input/editor click, with zero double-triggers on button clicks, Omnibox, dialogs, lazy comment composer mount, or Escape/Save transitions.
