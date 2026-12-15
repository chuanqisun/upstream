import { html, nothing, render, type TemplateResult } from "lit";
import { BehaviorSubject, map, Observable } from "rxjs";
import type { SfxClickPhase, SfxCue } from "./audio/sfx";
import "./components/markdown-view.css";
import "./design-system.component.css";
import "./style.css";
import tokensCssRaw from "./styles/tokens.css?raw";
import {
  component,
  icon,
  observe,
  onShadowRootConnect,
  renderConfirmBox,
  renderFlash,
  renderKvTable,
  renderPill,
  renderPillPicker,
  withEffect,
  type IconName,
} from "./ui-kit";

type ColorMode = "dark" | "light";
type EngineModule = typeof import("./audio/engine");

interface TokenEntry {
  name: string;
  raw: string;
}

const SECTIONS: ReadonlyArray<readonly [string, string]> = [
  ["tokens", "Tokens"],
  ["type", "Type"],
  ["icons", "Icons"],
  ["controls", "Controls"],
  ["pills", "Pills"],
  ["inputs", "Inputs"],
  ["overlays", "Overlays"],
  ["markdown", "Markdown"],
  ["layout", "Layout"],
  ["sounds", "Sounds"],
];

const ALL_ICONS = {
  "mark-github": true,
  search: true,
  project: true,
  table: true,
  "issue-opened": true,
  "issue-closed": true,
  "issue-draft": true,
  gear: true,
  "link-external": true,
  x: true,
  "arrow-up": true,
  "arrow-down": true,
  "arrow-left": true,
  plus: true,
  alert: true,
  sun: true,
  moon: true,
  "triangle-down": true,
  sync: true,
  unmute: true,
  mute: true,
} satisfies Record<IconName, true>;

const ICON_NAMES = Object.keys(ALL_ICONS) as IconName[];
const ICON_SIZES: readonly (12 | 14 | 16 | 24)[] = [12, 14, 16, 24];

const PUBLIC_ASSETS: ReadonlyArray<{ file: string; dim: string; size: number }> = [
  { file: "favicon.svg", dim: "32×32 svg", size: 32 },
  { file: "apple-touch-icon.png", dim: "180×180", size: 40 },
  { file: "pwa-192.png", dim: "192×192 any", size: 40 },
  { file: "pwa-512.png", dim: "512×512 any", size: 48 },
  { file: "pwa-maskable-512.png", dim: "512×512 maskable", size: 48 },
];

const OPTION_COLORS = ["gray", "blue", "green", "yellow", "orange", "red", "pink", "purple"] as const;

const HEX_STRESS_LABELS: ReadonlyArray<readonly [string, string]> = [
  ["#000000", "#000000"],
  ["#ffffff", "#ffffff"],
  ["#f9f900", "#f9f900"],
  ["#ff00aa", "#ff00aa"],
  ["#e4e669", "#e4e669"],
  ["#001b44", "#001b44"],
  ["#d73a4a", "bug"],
  ["#0075ca", "docs"],
  ["#008672", "help"],
  ["#7057ff", "feature"],
  ["#cfd3d7", "neutral"],
  ["var(--fgColor-muted)", "fallback"],
];

const ITEM_STATES: ReadonlyArray<{ kind: "OPEN" | "CLOSED" | "DRAFT"; label: string; ic: IconName }> = [
  { kind: "OPEN", label: "Open", ic: "issue-opened" },
  { kind: "CLOSED", label: "Closed", ic: "issue-closed" },
  { kind: "DRAFT", label: "Draft", ic: "issue-draft" },
];

const ALL_SFX = {
  hover: true,
  focus: true,
  nav: true,
  click: true,
  toggle_on: true,
  toggle_off: true,
  open: true,
  close: true,
  save: true,
  sync: true,
  error: true,
  wake: true,
} satisfies Record<SfxCue, true>;

const SFX_CUES = Object.keys(ALL_SFX) as SfxCue[];
const SCROLL_ROWS = Array.from({ length: 24 }, (_, i) => `row-${String(i + 1).padStart(2, "0")}`);
const PARSED_TOKENS = parseRootTokens(tokensCssRaw);

const COLOR_GROUPS: ReadonlyArray<{ label: string; kind: "bg" | "fg" | "border"; match: (n: string) => boolean }> = [
  { label: "Surfaces & Backdrop", kind: "bg", match: (n) => n.startsWith("--bgColor-") || n.startsWith("--overlay-") },
  { label: "Foreground", kind: "fg", match: (n) => n.startsWith("--fgColor-") },
  { label: "Borders & Chrome", kind: "border", match: (n) => n.startsWith("--borderColor-") || n.startsWith("--underlineNav-") },
  { label: "Controls & Buttons", kind: "bg", match: (n) => n.startsWith("--control-bgColor-") || n.startsWith("--button-") },
  { label: "Option Palette", kind: "bg", match: (n) => n.startsWith("--opt-") },
  { label: "Syntax Highlighting", kind: "bg", match: (n) => n.startsWith("--syn-") },
];

const SPACING_TOKENS = PARSED_TOKENS.filter(
  (t) => /^--s\d+$/.test(t.name) || t.name.startsWith("--control-h-") || t.name === "--control-gap" || t.name === "--dot-size" || t.name.endsWith("-h"),
);
const RADIUS_TOKENS = PARSED_TOKENS.filter((t) => t.name.startsWith("--radius-"));
const FONT_TOKENS = PARSED_TOKENS.filter((t) => t.name.startsWith("--fontStack-"));
const TYPE_TOKENS = PARSED_TOKENS.filter((t) => t.name.startsWith("--text-"));

const DesignSystemComponent = component(() => {
  const initialMode: ColorMode = window.matchMedia?.("(prefers-color-scheme: light)").matches ? "light" : "dark";
  document.documentElement.dataset.colorMode = initialMode;

  const colorMode$ = new BehaviorSubject<ColorMode>(initialMode);
  const resolvedColors$ = new BehaviorSubject<ReadonlyMap<string, string>>(resolveColorTokens(PARSED_TOKENS));
  const sfxOn$ = new BehaviorSubject<boolean>(false);
  const multiSelected$ = new BehaviorSubject<ReadonlySet<string>>(new Set(["bug", "feature"]));
  const singleSelected$ = new BehaviorSubject<string | null>("blue");
  const confirmTyped$ = new BehaviorSubject<string>("");
  const splitCollapsed$ = new BehaviorSubject<boolean>(false);
  const openDialog$ = new BehaviorSubject<"basic" | "footer" | null>(null);

  let enginePromise: Promise<EngineModule> | null = null;
  let activeEngine: EngineModule | null = null;
  const managedShadows = new Set<ShadowRoot>();

  function loadEngine(): Promise<EngineModule> {
    return (enginePromise ??= import("./audio/engine").then((m) => {
      activeEngine = m;
      return m;
    }));
  }

  function toggleColorMode(): void {
    const next: ColorMode = colorMode$.value === "dark" ? "light" : "dark";
    document.documentElement.dataset.colorMode = next;
    colorMode$.next(next);
    resolvedColors$.next(resolveColorTokens(PARSED_TOKENS));
  }

  function toggleSfx(): void {
    const next = !sfxOn$.value;
    sfxOn$.next(next);
    if (next) {
      void loadEngine().then((m) => {
        if (sfxOn$.value) m.activate(document, managedShadows, true);
      });
    } else {
      activeEngine?.deactivate();
    }
  }

  function auditionCue(cue: SfxCue, phase?: SfxClickPhase): void {
    void loadEngine().then((m) => {
      m.activate(sfxOn$.value ? document : null, sfxOn$.value ? managedShadows : new Set(), true);
      m.playSfx(cue, phase);
    });
  }

  function openModal(kind: "basic" | "footer"): void {
    void import("./ui-kit/up-dialog").then(() => openDialog$.next(kind));
  }

  const shadowEffect$ = new Observable<void>(() => {
    const unhook = onShadowRootConnect((shadow) => {
      managedShadows.add(shadow);
      if (sfxOn$.value) activeEngine?.bindShadow(shadow);
      return () => {
        managedShadows.delete(shadow);
        activeEngine?.unbindShadow(shadow);
      };
    });
    return () => {
      unhook();
      activeEngine?.deactivate();
    };
  });

  const colorTokensView$ = resolvedColors$.pipe(
    map((resolved) =>
      COLOR_GROUPS.map((g) => {
        const items = PARSED_TOKENS.filter((t) => g.match(t.name));
        return html`
          <div class="ds-lbl">${g.label} (${items.length})</div>
          <div class="ds-swatches">
            ${items.map((t) => {
              const val = resolved.get(t.name) ?? t.raw;
              const chip =
                g.kind === "fg"
                  ? html`<span class=${t.name === "--fgColor-onEmphasis" ? "ds-chip is-fg is-on-emphasis" : "ds-chip is-fg"} style=${`color:var(${t.name})`}
                      >Aa</span
                    >`
                  : g.kind === "border"
                    ? html`<span class="ds-chip is-border" style=${`--sw:var(${t.name})`}><i></i></span>`
                    : html`<span class="ds-chip"><i style=${`background:var(${t.name})`}></i></span>`;
              return html`
                <div class="ds-swatch-row" title=${t.raw}>
                  ${chip}
                  <span class="ds-tok-name">${t.name}</span>
                  <span class="ds-tok-val">${val}</span>
                </div>
              `;
            })}
          </div>
        `;
      }),
    ),
  );

  const multiPickerView$ = multiSelected$.pipe(
    map((selected) =>
      renderPillPicker({
        ariaLabel: "Multi-select labels",
        options: [
          { value: "bug", label: "bug", color: "#d73a4a", dot: true },
          { value: "feature", label: "feature", color: "#7057ff", dot: true },
          { value: "docs", label: "docs", color: "#0075ca", dot: true },
          { value: "help", label: "help wanted", color: "#008672", dot: true },
        ],
        selected,
        onToggle: (v) => {
          const next = new Set(multiSelected$.value);
          if (next.has(v)) next.delete(v);
          else next.add(v);
          multiSelected$.next(next);
        },
      }),
    ),
  );

  const singlePickerView$ = singleSelected$.pipe(
    map((cur) =>
      renderPillPicker({
        ariaLabel: "Single-select options",
        options: OPTION_COLORS.slice(0, 6).map((c) => ({ value: c, label: c, color: `var(--opt-${c})` })),
        selected: cur ? new Set([cur]) : new Set(),
        onToggle: (v) => singleSelected$.next(singleSelected$.value === v ? null : v),
      }),
    ),
  );

  const phraseConfirmView$ = confirmTyped$.pipe(
    map((typedValue) =>
      renderConfirmBox({
        message: html`Type <span class="mono">upstream/#1</span> to unlock.`,
        danger: true,
        confirmPhrase: "upstream/#1",
        typedValue,
        confirmLabel: "Confirm",
        onType: (v) => confirmTyped$.next(v),
        onConfirm: () => confirmTyped$.next(""),
        onCancel: () => confirmTyped$.next(""),
      }),
    ),
  );

  const dialogView$ = openDialog$.pipe(
    map((kind) =>
      kind
        ? html`
            <up-dialog heading=${kind === "footer" ? "Dialog with Footer" : "Dialog"} open @close=${() => openDialog$.next(null)}>
              <div class="ds-stack">
                <div>Native top-layer <code>&lt;up-dialog&gt;</code> with <code>--overlay-backdrop-bgColor</code>.</div>
                ${renderKvTable([
                  ["Width", html`<span class="mono">var(--up-dialog-width, 500px)</span>`],
                  ["Max body", html`<span class="mono">var(--up-dialog-body-max-h, 68dvh)</span>`],
                ])}
              </div>
              ${
                kind === "footer"
                  ? html`
                      <button slot="footer" type="button" class="btn" @click=${() => openDialog$.next(null)}>Cancel</button>
                      <button slot="footer" type="button" class="btn btn-primary" @click=${() => openDialog$.next(null)}>Confirm</button>
                    `
                  : nothing
              }
            </up-dialog>
          `
        : nothing,
    ),
  );

  const base = import.meta.env.BASE_URL;

  const template = html`
    <div class="design-system-component">
      <header class="ds-bar">
        <nav class="ds-nav" aria-label="Sections">
          <strong>design-system</strong>
          ${SECTIONS.map(([id, label]) => html`<a href=${`#${id}`}>${label}</a>`)}
        </nav>
        <div class="ds-tools">
          <button type="button" class="ds-ctl" data-sfx="none" @click=${toggleColorMode}>mode:${observe(colorMode$)}</button>
          <button type="button" class="ds-ctl" data-sfx="none" aria-pressed=${observe(sfxOn$.pipe(map(String)))} @click=${toggleSfx}>
            sfx:${observe(sfxOn$.pipe(map((on) => (on ? "on" : "off"))))}
          </button>
        </div>
      </header>

      <main class="ds-main">
        <!-- 1. TOKENS -->
        <section id="tokens" class="ds-sec">
          <h2>Tokens (${PARSED_TOKENS.length})</h2>
          ${observe(colorTokensView$)}

          <div class="ds-lbl">Spacing &amp; Control Sizing (${SPACING_TOKENS.length})</div>
          <div class="ds-bars">
            ${SPACING_TOKENS.map(
              (t) => html`
                <div class="ds-bar-item">
                  <span>${t.name}</span>
                  <span class="ds-tok-val">${t.raw}</span>
                  <span class="ds-bar-fill" style=${`width:min(52px, var(${t.name}))`}></span>
                </div>
              `,
            )}
          </div>

          <div class="ds-lbl">Radii (${RADIUS_TOKENS.length})</div>
          <div class="ds-bars">
            ${RADIUS_TOKENS.map(
              (t) => html`
                <div class="ds-bar-item">
                  <span>${t.name}</span>
                  <span class="ds-tok-val">${t.raw}</span>
                  <span class="ds-rad-sample" style=${`border-radius:var(${t.name})`}></span>
                </div>
              `,
            )}
          </div>
        </section>

        <!-- 2. TYPOGRAPHY & BASE HTML -->
        <section id="type" class="ds-sec">
          <h2>Typography &amp; Base HTML</h2>
          <table class="ds-type-table">
            ${TYPE_TOKENS.map(
              (t) => html`
                <tr>
                  <td class="ds-type-meta">${t.name} · ${t.raw}</td>
                  <td style=${`font-size:var(${t.name});font-weight:${t.name === "--text-title" || t.name === "--text-subtitle" ? 600 : 400}`}>
                    The quick brown fox jumps over 0123456789
                  </td>
                </tr>
              `,
            )}
            ${FONT_TOKENS.map(
              (t) => html`
                <tr>
                  <td class="ds-type-meta">${t.name}</td>
                  <td style=${`font-family:var(${t.name})`}>AaBbCc 0123456789 — #42 @local:abc123</td>
                </tr>
              `,
            )}
            <tr>
              <td class="ds-type-meta">.tabular vs proportional</td>
              <td><span class="tabular">111,111 / 888,888</span> · <span>111,111 / 888,888</span></td>
            </tr>
            <tr>
              <td class="ds-type-meta">a · code · mark · kbd · details</td>
              <td>
                <div class="ds-row">
                  <a href="#type">Link</a>
                  <code>inline code</code>
                  <mark>highlight</mark>
                  <kbd>⌘P</kbd><kbd>↑↓</kbd><kbd>↵</kbd><kbd>Esc</kbd>
                  <details>
                    <summary>Summary</summary>
                    <div>Disclosure body</div>
                  </details>
                </div>
              </td>
            </tr>
          </table>
        </section>

        <!-- 3. ICONS & ASSETS -->
        <section id="icons" class="ds-sec">
          <h2>Icons (${ICON_NAMES.length}) &amp; Assets (${PUBLIC_ASSETS.length})</h2>
          <div class="ds-icons">${ICON_NAMES.map((name) => html`<div class="ds-ic-cell">${icon(name)}<span>${name}</span></div>`)}</div>
          <div class="ds-lbl">Sizes (12 / 14 / 16 / 24)</div>
          <div class="ds-row">${ICON_SIZES.map((sz) => html`<span class="ds-row">${icon("mark-github", sz)}<span class="mono">${sz}px</span></span>`)}</div>
          <div class="ds-lbl">Public Assets</div>
          <div class="ds-assets">
            ${PUBLIC_ASSETS.map(
              (a) => html`
                <div class="ds-asset">
                  <img src=${`${base}${a.file}`} width=${a.size} height=${a.size} alt=${a.file} />
                  <span>${a.file}</span>
                  <span>${a.dim}</span>
                </div>
              `,
            )}
          </div>
        </section>

        <!-- 4. CONTROLS, BADGES & STATES -->
        <section id="controls" class="ds-sec">
          <h2>Buttons, Badges &amp; States</h2>
          <div class="ds-lbl">.btn variants (rest / disabled)</div>
          <div class="ds-btn-grid">
            ${renderBtnPair(".btn", "btn", "Default")} ${renderBtnPair(".btn-primary", "btn btn-primary", "Primary")}
            ${renderBtnPair(".btn-invisible", "btn btn-invisible", "Invisible")} ${renderBtnPair(".btn-danger", "btn btn-danger", "Danger")}
            ${renderBtnPair(".btn-sm", "btn btn-sm", "Small")} ${renderBtnPair(".btn-sm.btn-primary", "btn btn-primary btn-sm", "Small Primary")}
            ${renderBtnPair(".btn-sm.btn-danger", "btn btn-danger btn-sm", "Small Danger")}
            ${renderBtnPair(".btn-sm.btn-invisible", "btn btn-invisible btn-sm", "Small Ghost")}
            <div class="ds-btn-cell">
              <button type="button" class="btn btn-icon" aria-label="Settings">${icon("gear")}</button>
              <button type="button" class="btn btn-icon" disabled aria-label="Settings">${icon("gear")}</button>
              <button type="button" class="btn btn-invisible btn-icon btn-sm" aria-label="Sync">${icon("sync", 14)}</button>
              <button type="button" class="btn btn-invisible btn-icon btn-sm" disabled aria-label="Sync">${icon("sync", 14)}</button>
            </div>
            <div class="ds-btn-cell">
              <button type="button" class="btn">${icon("plus")}<span>Icon</span></button>
              <a class="btn" href="#controls">${icon("link-external")}<span>Anchor</span></a>
            </div>
          </div>

          <div class="ds-lbl">.state-ic · .state-pill · .counter · .badge · .ref-chip</div>
          <div class="ds-row">
            ${ITEM_STATES.map((s) => html`<span class="state-ic" data-state=${s.kind}>${icon(s.ic)}</span>`)}
            ${ITEM_STATES.map((s) => html`<span class="state-pill" data-state=${s.kind}>${icon(s.ic, 14)}<span>${s.label}</span></span>`)}
            <span class="counter">0</span>
            <span class="counter">7</span>
            <span class="counter">42</span>
            <span class="counter">1280</span>
            <span class="badge">Archived</span>
            <span class="badge">Pending</span>
            <span class="badge badge-danger">Failed</span>
            <button type="button" class="ref-chip">#42</button>
            <span class="ref-chip is-static">@Draft:abc123</span>
          </div>

          <div class="ds-lbl">.item-ref &amp; .item-ref-card</div>
          <div class="ds-cols">
            <div class="ds-stack ds-box">
              <button type="button" class="item-ref"><span class="ref-num mono tabular">#42</span><span class="lbl">Inline item reference link</span></button>
              <button type="button" class="item-ref">
                <span class="ref-num mono tabular">draft</span>
                <span class="lbl">Very long truncated item title to verify ellipsis behavior inside narrow containers</span>
              </button>
            </div>
            <div class="ds-stack ds-box">
              <button type="button" class="item-ref item-ref-card">
                <span class="ref-num mono tabular">#42</span><span class="lbl">Card item reference</span>
              </button>
              <button type="button" class="item-ref item-ref-card">
                <span class="ref-num mono tabular">#108</span>
                <span class="lbl">Very long truncated card title to verify ellipsis behavior inside narrow containers</span>
              </button>
            </div>
          </div>
        </section>

        <!-- 5. PILLS -->
        <section id="pills" class="ds-sec">
          <h2>Pills (.gh-label · .pill-wrap · .pill-row · .pill-picker)</h2>
          <div class="ds-lbl">--opt-* (8 option colors)</div>
          <div class="pill-wrap">${OPTION_COLORS.map((c) => renderPill({ label: c, color: `var(--opt-${c})` }))}</div>

          <div class="ds-lbl">Hex contrast stress test (OKLCH clamp + .dot)</div>
          <div class="pill-wrap">${HEX_STRESS_LABELS.map(([color, label]) => renderPill({ label, color, dot: true }))}</div>

          <div class="ds-lbl">Truncation · .pill-row (fit vs overflow fade)</div>
          <div class="ds-row">
            <div class="ds-narrow-pill">${renderPill({ label: "extremely-long-label-name", color: "#0075ca", dot: true })}</div>
            <div class="ds-box">
              <div class="pill-row">
                ${renderPill({ label: "bug", color: "#d73a4a", dot: true })} ${renderPill({ label: "docs", color: "#0075ca", dot: true })}
              </div>
            </div>
            <div class="ds-pill-clip">
              <div class="pill-row" title="bug, feature, docs, help wanted, neutral">
                ${renderPill({ label: "bug", color: "#d73a4a", dot: true })} ${renderPill({ label: "feature", color: "#7057ff", dot: true })}
                ${renderPill({ label: "docs", color: "#0075ca", dot: true })} ${renderPill({ label: "help wanted", color: "#008672", dot: true })}
                ${renderPill({ label: "neutral", color: "#cfd3d7", dot: true })}
              </div>
            </div>
          </div>

          <div class="ds-lbl">.pill-picker (interactive + roving + .bold-stable)</div>
          <div class="ds-cols">
            <div class="ds-box">${observe(multiPickerView$)}</div>
            <div class="ds-box">${observe(singlePickerView$)}</div>
          </div>
        </section>

        <!-- 6. FORM INPUTS -->
        <section id="inputs" class="ds-sec">
          <h2>Form Controls (.form-field)</h2>
          <div class="ds-cols">
            <div class="form-field">
              <label for="ds-text">Text</label>
              <input id="ds-text" type="text" value="Sample value" placeholder="Text..." />
            </div>
            <div class="form-field">
              <label for="ds-url">URL</label>
              <input id="ds-url" type="url" value="https://github.com/chuanqisun/upstream" />
            </div>
            <div class="form-field">
              <label for="ds-num">Number</label>
              <input id="ds-num" type="number" value="42" />
            </div>
            <div class="form-field">
              <label for="ds-date">Date</label>
              <input id="ds-date" type="date" value="2026-12-15" />
            </div>
            <div class="form-field">
              <label for="ds-pw">Password</label>
              <input id="ds-pw" type="password" value="ghp_exampletoken" />
            </div>
            <div class="form-field">
              <label for="ds-sel">Select (rest / disabled)</label>
              <div class="ds-inline-align">
                <select id="ds-sel">
                  <option>In Progress</option>
                  <option>Done</option>
                </select>
                <select disabled aria-label="Disabled select">
                  <option>Disabled</option>
                </select>
              </div>
            </div>
          </div>

          <div class="ds-cols">
            <div class="form-field">
              <label for="ds-align-md">--control-h-md alignment (input + .btn)</label>
              <div class="ds-inline-align">
                <input id="ds-align-md" type="text" placeholder="ghp_..." />
                <button type="button" class="btn">Clear</button>
              </div>
            </div>
            <div class="form-field">
              <label for="ds-align-sm">--control-h-sm alignment (.input-sm + .btn-sm)</label>
              <div class="ds-inline-align">
                <input id="ds-align-sm" type="text" class="input-sm" placeholder="New label..." />
                <button type="button" class="btn btn-sm">Add</button>
              </div>
            </div>
          </div>

          <div class="ds-cols">
            <div class="form-field">
              <label for="ds-ta">.form-field textarea</label>
              <textarea id="ds-ta">
Monospace textarea
Line two</textarea>
            </div>
            <div class="form-field">
              <label for="ds-stub">up-markdown-editor .cm-stub (normal / disabled)</label>
              <div class="ds-stack">
                <up-markdown-editor style="--cm-min-h: 56px">
                  <textarea id="ds-stub" class="cm-stub" placeholder="Description...">Stub textarea</textarea>
                </up-markdown-editor>
                <up-markdown-editor disabled style="--cm-min-h: 44px">
                  <textarea class="cm-stub" disabled>Disabled stub</textarea>
                </up-markdown-editor>
              </div>
            </div>
          </div>
        </section>

        <!-- 7. OVERLAYS, FLASH, CONFIRM, MENU & KV -->
        <section id="overlays" class="ds-sec">
          <h2>Flash, Confirm, Menu &amp; KV</h2>
          <div class="ds-cols">
            ${renderFlash({
              title: "Attention flash",
              body: html`<div>Neutral body copy inside <code>.flash</code>.</div>`,
              actions: html`<button type="button" class="btn btn-primary btn-sm">Primary</button><button type="button" class="btn btn-sm">Secondary</button>`,
            })}
            ${renderFlash({
              tone: "danger",
              title: "Danger flash",
              body: html`<div class="mono">Remote write rejected (422).</div>`,
              actions: html`<button type="button" class="btn btn-primary btn-sm">Retry</button><button type="button" class="btn btn-sm">Revert</button>`,
            })}
          </div>

          <div class="ds-cols">
            <div class="ds-stack ds-box">
              ${renderConfirmBox({
                message: "Simple attention confirmation?",
                confirmLabel: "Confirm",
                onConfirm: () => {},
                onCancel: () => {},
              })}
              ${renderConfirmBox({
                message: "Busy confirmation state",
                danger: true,
                busy: true,
                confirmLabel: "Confirm",
                busyLabel: "Working…",
                onConfirm: () => {},
                onCancel: () => {},
              })}
            </div>
            <div class="ds-box">${observe(phraseConfirmView$)}</div>
          </div>

          <div class="ds-cols">
            <div class="menu">
              <div class="menu-head">
                <span>.menu-head</span><span><kbd>↑↓</kbd> <kbd>↵</kbd></span>
              </div>
              <ul class="menu-list">
                <li class="menu-item">Rest item</li>
                <li class="menu-item" aria-selected="true">Selected item (aria-selected)</li>
                <li class="menu-item" data-active="true">Active item (data-active)</li>
              </ul>
            </div>

            <div class="menu">
              <div class="menu-head"><span>Filter menu</span><a href="#overlays">Clear</a></div>
              <div class="menu-list">
                <label class="menu-item"><input type="checkbox" checked /><span class="ds-dot" style="--c:var(--opt-green)"></span><span>Done</span></label>
                <label class="menu-item"><input type="checkbox" /><span class="ds-dot" style="--c:var(--opt-blue)"></span><span>In Progress</span></label>
              </div>
            </div>

            ${renderKvTable([
              [
                "Labels",
                html`<div class="pill-wrap">
                  ${renderPill({ label: "bug", color: "#d73a4a", dot: true })}${renderPill({ label: "docs", color: "#0075ca", dot: true })}
                </div>`,
              ],
              ["Status", renderPill({ label: "In Progress", color: "var(--opt-blue)" })],
              ["Reference", html`<a class="mono" href="#overlays">https://doi.org/10.1000/xyz</a>`],
              ["Estimate", html`<span class="mono tabular">8</span>`],
              ["Empty", "—"],
            ])}
          </div>
        </section>

        <!-- 8. MARKDOWN PROSE -->
        <section id="markdown" class="ds-sec">
          <h2>Markdown Prose (.md-body)</h2>
          <div class="ds-cols">
            <div class="ds-box md-body">
              <h2>Heading 2</h2>
              <h3>Heading 3</h3>
              <h4>Heading 4</h4>
              <p>
                Body text with <strong>bold</strong>, <em>italic</em>, <del>strikethrough</del>, <code class="inline-code">inline_code()</code>,
                <a href="#markdown">link</a>, and <button type="button" class="ref-chip">#42</button>.
              </p>
              <pre class="code-block"><code>const x = lightDark("#fff", "#0d1117");</code></pre>
              <blockquote>
                <p>Blockquote line one.</p>
                <p>Blockquote line two.</p>
              </blockquote>
              <hr />
              <ul class="md-list">
                <li>Unordered item</li>
                <li>
                  Nested list
                  <ol class="md-list" start="3">
                    <li>Ordered start 3</li>
                  </ol>
                </li>
              </ul>
              <ul class="md-list is-task-list">
                <li class="task-item">
                  <input type="checkbox" checked disabled />
                  <div class="task-body"><p>Completed task</p></div>
                </li>
                <li class="task-item">
                  <input type="checkbox" disabled />
                  <div class="task-body"><p>Open task</p></div>
                </li>
              </ul>
            </div>

            <div class="ds-box md-body">
              <div class="md-alert" data-kind="note">
                <div class="md-alert-title">Note</div>
                <p>Accent alert.</p>
              </div>
              <div class="md-alert" data-kind="tip">
                <div class="md-alert-title">Tip</div>
                <p>Open / success alert.</p>
              </div>
              <div class="md-alert" data-kind="important">
                <div class="md-alert-title">Important</div>
                <p>Done / purple alert.</p>
              </div>
              <div class="md-alert" data-kind="warning">
                <div class="md-alert-title">Warning</div>
                <p>Attention alert.</p>
              </div>
              <div class="md-alert" data-kind="caution">
                <div class="md-alert-title">Caution</div>
                <p>Danger alert.</p>
              </div>
              <div class="md-table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>Column</th>
                      <th style="text-align:right">Count</th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr>
                      <td>Row A</td>
                      <td class="tabular" style="text-align:right">12</td>
                    </tr>
                    <tr>
                      <td>Row B</td>
                      <td class="tabular" style="text-align:right">240</td>
                    </tr>
                  </tbody>
                </table>
              </div>
              <details class="md-details">
                <summary>Collapsible details</summary>
                <div class="md-details-body"><p>Inner body content.</p></div>
              </details>
              <span class="empty-body">No description.</span>
            </div>
          </div>
        </section>

        <!-- 9. LAYOUT PRIMITIVES -->
        <section id="layout" class="ds-sec">
          <h2>Layout Primitives (&lt;up-split-pane&gt; · &lt;up-dialog&gt;)</h2>
          <div class="ds-row">
            <button type="button" class="btn btn-sm" @click=${() => splitCollapsed$.next(!splitCollapsed$.value)}>
              collapsed:${observe(splitCollapsed$.pipe(map(String)))}
            </button>
            <button type="button" class="btn btn-sm" data-sfx="none" @click=${() => openModal("basic")}>Open &lt;up-dialog&gt;</button>
            <button type="button" class="btn btn-sm" data-sfx="none" @click=${() => openModal("footer")}>Open &lt;up-dialog&gt; (footer)</button>
          </div>
          <div class="ds-split-stage">
            <up-split-pane default-pct="56" ?collapsed=${observe(splitCollapsed$)}>
              <div slot="primary" class="ds-pane">slot="primary" (drag divider / dblclick 56% / ArrowLeft·Right)</div>
              <div slot="secondary" class="ds-pane ds-pane-alt">slot="secondary"</div>
            </up-split-pane>
          </div>
        </section>

        <!-- 10. SOUNDS -->
        <section id="sounds" class="ds-sec">
          <h2>Sounds (${SFX_CUES.length} cues + tactile)</h2>
          <div class="ds-sfx-grid">
            ${SFX_CUES.map((cue) =>
              cue === "click"
                ? html`
                    <div class="ds-pad-phases">
                      <button type="button" data-sfx="none" @click=${() => auditionCue("click", "press")}>click:dn</button>
                      <button type="button" data-sfx="none" @click=${() => auditionCue("click", "release")}>up</button>
                      <button type="button" data-sfx="none" @click=${() => auditionCue("click", "tap")}>tap</button>
                    </div>
                  `
                : html`<button type="button" class="ds-pad" data-sfx="none" @click=${() => auditionCue(cue)}><span>${cue}</span>${icon("unmute", 12)}</button>`,
            )}
          </div>

          <div class="ds-lbl">Tactile delegation (enable sfx:on in top bar)</div>
          <div class="ds-cols">
            <div class="ds-scroll-box">${SCROLL_ROWS.map((r) => html`<div>${r}</div>`)}</div>
            <div class="ds-stack ds-box">
              <div class="ds-row">
                <label class="ds-row"><input type="checkbox" /><span>checkbox</span></label>
                <select aria-label="Sound test select">
                  <option>option A</option>
                  <option>option B</option>
                </select>
                <button type="button" class="btn btn-sm" popovertarget="ds-sfx-pop" data-sfx="none">popover</button>
                <div id="ds-sfx-pop" popover class="ds-pop">popover open/close cue</div>
              </div>
              <details>
                <summary>details toggle cue</summary>
                <div>open</div>
              </details>
            </div>
          </div>
        </section>
      </main>
    </div>
    ${observe(dialogView$)}
  `;

  return withEffect(template, shadowEffect$);
});

function renderBtnPair(label: string, cls: string, text: string): TemplateResult {
  return html`
    <div class="ds-btn-cell" title=${label}>
      <button type="button" class=${cls}>${text}</button>
      <button type="button" class=${cls} disabled>${text}</button>
    </div>
  `;
}

function parseRootTokens(css: string): TokenEntry[] {
  const out: TokenEntry[] = [];
  const block = css.match(/:root\s*\{([\s\S]*?)\}/)?.[1] ?? "";
  for (const m of block.matchAll(/(--[a-zA-Z0-9_-]+)\s*:\s*([^;]+);/g)) {
    out.push({ name: m[1].trim(), raw: m[2].trim() });
  }
  return out;
}

function formatCssColor(cssColor: string): string {
  const m = cssColor.match(/^rgb\(\s*(\d+),\s*(\d+),\s*(\d+)\s*\)$/);
  if (!m) return cssColor;
  return `#${[m[1], m[2], m[3]].map((n) => Number(n).toString(16).padStart(2, "0")).join("")}`;
}

function resolveColorTokens(tokens: readonly TokenEntry[]): ReadonlyMap<string, string> {
  const mapOut = new Map<string, string>();
  const probe = document.createElement("span");
  probe.style.display = "none";
  document.body.appendChild(probe);
  try {
    for (const t of tokens) {
      if (!COLOR_GROUPS.some((g) => g.match(t.name))) continue;
      probe.style.color = `var(${t.name})`;
      mapOut.set(t.name, formatCssColor(getComputedStyle(probe).color));
    }
  } finally {
    probe.remove();
  }
  return mapOut;
}

render(DesignSystemComponent(), document.querySelector<HTMLDivElement>("#ds-app")!);
