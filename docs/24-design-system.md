# Design: Standalone Design System Page (`design-system.html`)

A standalone, zero-decoration kitchen-sink page built alongside Upstream at `/upstream/design-system.html` using the exact same Vite infrastructure with zero special-case build or PWA config. It showcases **only low-level primitives** — CSS variables, base HTML typography, icons, shared CSS classes, data-free UI-kit primitives, and the production Web Audio SFX engine — with zero data-coupled app components.

---

## 1. Goals, Anti-Goals & Constraints

| Goals                                            | Anti-Goals (Explicitly Excluded)                                                              |
| ------------------------------------------------ | --------------------------------------------------------------------------------------------- |
| Holistic kitchen-sink assessment of primitives   | Developer code library — **zero** source snippets, prop tables, or copy-code UI               |
| Fast manual visual regression check (Dark/Light) | Data-coupled app components (`Topbar`, `MasterTable`, `DetailReader`, `SettingsDialog`, etc.) |
| Surface inconsistencies across sibling patterns  | Content design guide or motion design guide                                                   |
| Living reference bound directly to latest CSS    | Decorative showcase chrome — harness UI stays stark, plain, and unmistakable from app UI      |
| Audition every production sound & tactile cue    | Prose documentation — labels are short monospace identifiers only (token/class/state names)   |

**Core Invariants:**

1. **Single source of truth — zero cloned styles or tokens:**
   - Imports `src/style.css` and `src/components/markdown-view.css` directly.
   - Auto-parses `src/styles/tokens.css?raw` to enumerate all 68 global custom properties and resolves live computed color values in Dark and Light mode.
   - Enforces compile-time exhaustiveness against `IconName` (`src/ui-kit/icon.ts`) and `SfxCue` (`src/audio/sfx.ts`) via `satisfies Record<..., true>`.
2. **Completely separate from the main app:**
   - Zero imports of app components, stores, SQLite/OPFS workers, sync engine, GitHub client, CodeMirror, or `src/pwa.ts`.
   - Zero writes to shared origin `localStorage` keys (`github.config.v1`, `ui.colorMode.v1`, `ui.sfxEnabled.v1`, `ui.splitPct.v1`) and zero `window.history` mutations.
3. **Zero special-case build or PWA config:**
   - Uses the existing Vite multi-entry build (`rollupOptions.input.designSystem` in `vite.config.ts`) and deploys automatically to `/upstream/design-system.html` via `.github/workflows/deploy.yml`.
   - Dynamically imports lazy chunks (`src/ui-kit/up-dialog.ts`, `src/audio/engine.ts`) to match `src/app.component.ts`.

---

## 2. File Footprint

| File                              | Role                                                                                                 |
| --------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `design-system.html`              | Minimal HTML shell (`#ds-app`, `/favicon.svg`, `/src/design-system.component.ts`). No `/src/pwa.ts`. |
| `src/design-system.component.ts`  | Standalone Lit + RxJS primitive showcase, `tokens.css?raw` parser, and live SFX audition harness.    |
| `src/design-system.component.css` | Stark, minimal specimen layout/grid rules scoped under `.design-system-component`.                   |

---

## 3. Page Shell & Utility Chrome

- **Viewport shell:** 2-row CSS Grid (`grid-template-rows: auto 1fr; height: 100dvh`) compatible with `reset.css`.
  1. **Row 1 — Plain Sticky Utility Bar (`.ds-bar`):** Monospace identifier (`design-system`), inline anchor links to all 10 sections, and two plain dashed-border controls: `mode:dark|light` (flips `document.documentElement.dataset.colorMode` in-memory) and `sfx:off|on` (toggles `src/audio/engine.ts` delegation locally).
  2. **Row 2 — Full-Width Scrollable Specimen Canvas (`.ds-main`):** Dense CSS grids, `1px solid` section dividers, `1px dashed` specimen boundaries, and tiny muted monospace labels only.

---

## 4. Section Map (Low-Level Primitives Only)

| #   | Anchor      | Source                                                   | Contents                                                                                                                                                                                                                                      |
| --- | ----------- | -------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | `#tokens`   | `src/styles/tokens.css` (68 vars, `?raw` auto-parsed)    | Surfaces & Backdrop (11), Foreground (9), Borders & Chrome (5), Controls & Buttons (9), Option Palette (8), Syntax (5), Spacing & Control Sizing (11), Radii (3)                                                                              |
| 2   | `#type`     | `src/styles/tokens.css`, `src/styles/reset.css`          | `--text-title`..`--text-xs` ladder, `--fontStack-sansSerif` / `--fontStack-monospace`, `.tabular` vs proportional, `a`, `code`, `mark`, `kbd`, `<details><summary>`                                                                           |
| 3   | `#icons`    | `src/ui-kit/icon.ts`, `public/`                          | All 21 Octicons at `16px` + size scale (`12`, `14`, `16`, `24`) + 5 static assets (`favicon.svg`, `apple-touch-icon.png`, `pwa-192/512/maskable-512.png`)                                                                                     |
| 4   | `#controls` | `src/styles/controls.css`                                | `.btn` variants × rest/disabled (`.btn-primary`, `.btn-invisible`, `.btn-danger`, `.btn-sm`, `.btn-icon`, icon+label, `<a>`), `.state-ic`, `.state-pill`, `.counter`, `.badge` (`.badge-danger`), `.ref-chip`, `.item-ref` (`.item-ref-card`) |
| 5   | `#pills`    | `src/styles/controls.css`, `src/ui-kit/primitives.ts`    | `.gh-label` across 8 `--opt-*` colors, 12 hex contrast stress cases (OKLCH clamp + `.dot`), truncation, `.pill-wrap`, `.pill-row` fit vs overflow fade, interactive `.pill-picker` (`roving` + `.bold-stable`)                                |
| 6   | `#inputs`   | `src/styles/controls.css`                                | `.form-field` (`text`, `url`, `number`, `date`, `password`, `select` rest/disabled, `textarea`, `.input-sm`), `--control-h-md` & `--control-h-sm` alignment rows, `up-markdown-editor .cm-stub`                                               |
| 7   | `#overlays` | `src/styles/controls.css`, `src/ui-kit/primitives.ts`    | `.flash` / `.flash-danger` (`renderFlash`), `.confirm-box` / `.is-danger` / phrase gate / busy (`renderConfirmBox`), `.menu` (`.menu-head`, `.menu-list`, `.menu-item`), `.kv-card` (`renderKvTable`)                                         |
| 8   | `#markdown` | `src/components/markdown-view.css`                       | Pure CSS showcase of `.md-body`: `h2`–`h4`, inline formatting, `.ref-chip`, `pre.code-block`, `blockquote`, 5 `.md-alert[data-kind]`, `.md-list` (`ul`, `ol`, `.is-task-list`), `.md-table-wrap`, `hr`, `details.md-details`, `.empty-body`   |
| 9   | `#layout`   | `src/ui-kit/up-split-pane.ts`, `src/ui-kit/up-dialog.ts` | Live data-free `<up-split-pane>` (no `storage-key`, drag + dblclick + arrow keys + `collapsed` toggle) and `<up-dialog>` modal triggers (basic & footer slot)                                                                                 |
| 10  | `#sounds`   | `src/audio/engine.ts`                                    | All 12 `SfxCue` pads (`click` press/release/tap + 11 cues) + tactile delegation triggers (scroll box, `<details>`, checkbox, `<select>`, `[popover]`)                                                                                         |

---

## 5. Pre-Implementation Style Convergence Pass

Prior to implementing `design-system.html`, style proliferation across `src/` was converged onto Primer-aligned tokens and shared primitives (net -143 CSS lines):

- **Tokens:** Added `--s1: 4px`, `--control-h-sm: 24px`, `--control-h-md: 28px`, `--control-gap: 6px`, `--dot-size: 6px`, and `--overlay-backdrop-bgColor: light-dark(...)`; eliminated all raw colors outside `tokens.css` and all raw `10px` font sizes.
- **Primitives:** Parameterized `.btn` (`--btn-h`, fixing `.btn.btn-icon.btn-sm` square sizing), `.state-pill`, `.flash`, `.confirm-box`, `.badge` (replacing `.sync-tag` and `.ct-badge`), `.ref-chip` (replacing `.cm-local-ref-pill`), `.item-ref` (replacing `.bl-item` and `.dedup-item`), and `.menu` (converging `.filter-popover`, `.quick-menu-popover`, and `.cm-hash-tooltip`).
- **Forms & Disclosures:** Aligned `.form-field input/select` to `--control-h-md` (`28px`), added `.input-sm` (`24px`), hoisted `.form-field textarea` and base `summary` interaction into `controls.css` / `reset.css`, and replaced Settings' bespoke `.switch-notice` with `renderFlash()`.
