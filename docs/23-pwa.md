# Design: Minimal Offline-Ready PWA & Immersive Shell (`Upstream`)

Upstream is already 90% offline-ready: `SQLite-WASM` persists to OPFS (`opfs-sahpool`, no `COOP`/`COEP` headers required), local attachments live in OPFS (`src/media/opfs-store.ts`), edits queue in a persistent outbox (`src/sync/outbox.ts`), `SyncEngine` handles `online`/`offline` transitions gracefully, and the app uses zero external fonts, CDNs, or audio files.

This document specifies the **bare-minimum**, Vite-native PWA architecture plus **native-grade immersive shell polish** (icon suite, app identity, zero-seam dark/light chrome, single-bar desktop titlebar overlay, edge-to-edge safe areas, and single-window relaunch) while staying resilient to frequent deploys and avoiding every classic PWA footgun.

---

## 1. Design Contract & Invariants

1. **Atomic App-Shell Precache (~2.1 MiB total):**
   - Precaches every built JS, CSS, HTML, WASM, SVG, and PNG asset in `dist/` (19 files in `dist/assets/` + `index.html` + icons).
   - `index.html`, lazy chunks (`detail-form`, `markdown-editor`, `settings-dialog`, `preview-dialog`, `audio/engine`), `sqlite.worker-*.js`, and `sqlite3-*.wasm` (909 KB) always resolve from the **same immutable build snapshot**.
   - **Differential updates:** Workbox diffs the precache manifest per file. A routine TS/CSS commit only downloads the changed `index.html` (536 B) and `main-*.js` (~70 KB gz) — never re-downloading the unchanged 909 KB `sqlite3-*.wasm` or 521 KB `markdown-editor-*.js`.
2. **Zero Runtime Caching for API / Cross-Origin Traffic:**
   - The Service Worker **never** intercepts or caches `api.github.com`, `github.com`, or `private-user-images.githubusercontent.com`.
   - SQLite + OPFS remain the single source of truth for issues, comments, and media; `SyncEngine` owns offline detection and retry.
3. **Safe, Zero-Surprise Updates (`registerType: "prompt"`):**
   - A new deploy downloads in the background and pauses in `waiting` state — **never** calling `skipWaiting()` mid-session.
   - Open tabs keep their full v1 precache intact (lazy imports never 404; unsaved `DetailFormSession` drafts and in-flight GitHub writes are never wiped by a surprise reload).
   - A single unobtrusive **`Update`** button appears in the topbar only when a new build is ready. Clicking it activates the waiting SW and reloads cleanly in ~50 ms; ignoring it activates v2 automatically the next time all Upstream tabs close and reopen.
4. **Immersive, Minimum App Shell:**
   - **Zero redundant chrome:** Desktop Chrome/Edge collapse the OS title bar directly into Upstream's existing `44px` `.topbar-component` via `window-controls-overlay` (one `44px` bar total, not `36px + 44px`); macOS Safari ("Add to Dock"), iOS, Android, and Firefox fall back cleanly to `standalone` (zero address bar or browser toolbars).
   - **Zero visual seam & zero first-paint flash:** `theme-color` matches `--bgColor-inset` (`#010409` dark / `#f6f8fa` light — the exact `.topbar-component` surface), sets synchronously before first paint, and updates live whenever the user clicks Upstream's Dark/Light toggle.
   - **Single-window launch:** `launch_handler: { client_mode: ["focus-existing", "auto"] }` focuses an already-open Upstream window instead of opening a second window that immediately collides with Upstream's single-writer OPFS SQLite lock (`sqlite-opfs-lock`).
5. **Zero Dev-Workflow Interference:**
   - Service Worker is completely disabled in `vite dev` (`devOptions.enabled: false`) and in `vitest run` (`disable: Boolean(process.env.VITEST)`).
   - A 4-line `import.meta.env.DEV` guard unregisters any stray SW on the dev origin so HMR can never be hijacked by stale cache.
   - Offline and install behavior are verified exclusively against `npm run build && npm run preview` (`localhost:4173`, a separate origin from `vite dev`'s `localhost:5173`).

```text
Deploy v2 to GitHub Pages
        │
        ▼ (boot check or visibilitychange, throttled 5 min)
SW v2 fetches only changed files (diff precache) ──▶ enters `waiting`
        │                                                 │
        │ (open v1 tabs keep v1 lazy chunks intact)       ▼
        │                                    Topbar shows `Update` button
        │                                                 │
        ├─ User ignores ──▶ closes all tabs ──▶ next open activates v2
        └─ User clicks `Update` ──▶ SKIP_WAITING ──▶ `controllerchange` reloads all open tabs to v2
```

---

## 2. Immersive Design Polish Specification

### 2.1 App Identity & Launch Behavior

| Field / Tag                                | Value                                                         | Why                                                                                                                                                              |
| ------------------------------------------ | ------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name` / `short_name`                      | `"Upstream"` / `"Upstream"`                                   | 8 characters — fits macOS Dock, Windows Taskbar, iOS Home Screen, and Android launcher without ellipsis truncation.                                              |
| `description`                              | `"Local-first GitHub Projects client backed by SQLite-WASM."` | Rendered in desktop Chrome/Edge install dialogs and Android install sheets.                                                                                      |
| `categories`                               | `["productivity", "developer"]`                               | Standard W3C manifest taxonomy.                                                                                                                                  |
| `id`, `start_url`, `scope`                 | `"/upstream/"`                                                | Anchors app identity permanently across URL query changes and isolates Upstream from sibling repos on `chuanqisun.github.io`.                                    |
| `display`                                  | `"standalone"`                                                | Zero browser chrome on every platform.                                                                                                                           |
| `display_override`                         | `["window-controls-overlay", "standalone"]`                   | Merges desktop OS titlebar into Upstream's `44px` topbar on Chromium; graceful fallback to `standalone` on Safari/iOS/Android/Firefox.                           |
| `launch_handler`                           | `{ client_mode: ["focus-existing", "auto"] }`                 | Relaunching from Dock/Taskbar/Launcher focuses the active Upstream window instead of spawning a second tab that hits `locked-by-other-tab` (`sqlite-opfs-lock`). |
| `<meta name="apple-mobile-web-app-title">` | `"Upstream"`                                                  | Keeps iOS Home Screen label clean regardless of dynamic `document.title` changes.                                                                                |

### 2.2 Icon System (Derived from "Invertocat Twin — Cutout Disc")

Upstream's tab favicon (`public/favicon.svg`, Concept 03 from `docs/17-favicon.html`) is a circular disc with opposing push/pull arrows punched out via `fill-rule="evenodd"` and an adaptive dark/light CSS `@media` query. OS launchers, however, ignore CSS media queries inside SVGs, reject SVG for `apple-touch-icon`, and either frame transparent icons in a "white box" (Android) or clip tight artwork.

To look crisp and native everywhere with **zero native image-generation deps in CI**, commit **4 static PNGs** (~15 KB combined, flat Primer style — zero gradients or drop shadows) derived from the exact `public/favicon.svg` path:

- **Palette:** Primer dark canvas **`#0d1117`** (intentionally not pure `#000000`, so the tile remains legible inside OLED-black folders and dark docks) with **`#f0f6fc`** cutout disc (the knocked-out arrows naturally reveal `#0d1117` with crisp contrast).

| File (`public/`)           | Size             | Manifest `purpose` | Geometry & Rationale                                                                                                                                                                                                                                                                                              |
| -------------------------- | ---------------- | ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `favicon.svg` _(existing)_ | `32×32` (vector) | —                  | Browser tabs only; keeps adaptive `#24292e` / `#ffffff` tab styling untouched.                                                                                                                                                                                                                                    |
| `pwa-192.png`              | `192×192`        | `"any"`            | Desktop Dock, Windows Taskbar, Linux panel, Chromium install baseline. Rounded squircle (`rx ≈ 22.5%`, ~4% outer transparent margin so Dock optical size matches native macOS apps), `#0d1117` fill, `1px` `#30363d` hairline rim, `#f0f6fc` disc at ~64% diameter.                                               |
| `pwa-512.png`              | `512×512`        | `"any"`            | High-DPI desktop install dialog & splash screen. Exact vector scale-up of `pwa-192.png`.                                                                                                                                                                                                                          |
| `pwa-maskable-512.png`     | `512×512`        | `"maskable"`       | Android Adaptive Icons. **100% opaque edge-to-edge `#0d1117` square** (no rounded corners, no border, no transparency). `#f0f6fc` disc sized at **62% diameter (~318px)** centered — comfortably inside Android's **80% circular safe zone (410px diameter)** so circles, squircles, and teardrops never clip it. |
| `apple-touch-icon.png`     | `180×180`        | — (`<link>`)       | iOS / iPadOS Home Screen & macOS Safari Dock. **100% opaque edge-to-edge `#0d1117` square** (no manual corner rounding — Apple applies its own continuous superellipse curve), `#f0f6fc` disc at **66% diameter (~119px)**.                                                                                       |

> Never combine `"any maskable"` on a single icon entry: keeping `purpose: "any"` separate from `purpose: "maskable"` prevents double-shrunk icons on desktop docks, clipped circles on Android, and Chrome DevTools Lighthouse warnings.

### 2.3 App Shell Color Scheme & Zero-Flash Boot

Match every OS chrome surface to Upstream's exact Primer semantic tokens (`src/styles/tokens.css`):

| Surface                               | Dark (`data-color-mode="dark"`)     | Light (`data-color-mode="light"`)   | Controlled By                                                                    |
| ------------------------------------- | ----------------------------------- | ----------------------------------- | -------------------------------------------------------------------------------- |
| **OS Titlebar / Status Bar / Topbar** | **`#010409`** (`--bgColor-inset`)   | **`#f6f8fa`** (`--bgColor-inset`)   | `<meta name="theme-color">`, manifest `theme_color`, `html`, `.topbar-component` |
| **App Canvas / Splash Screen**        | **`#0d1117`** (`--bgColor-default`) | **`#ffffff`** (`--bgColor-default`) | manifest `background_color`, `body`, `#app`, `.app-component`                    |

Three surgical details eliminate every theme seam and launch flash:

1. **Match `theme-color` to `--bgColor-inset`, not `--bgColor-default`:**
   - Because `.topbar-component` renders with `background: var(--bgColor-inset)` (`#010409` / `#f6f8fa`), setting `theme-color` to `--bgColor-inset` makes the desktop window titlebar (Chrome/Edge standalone fallback & macOS Safari Web App) and Android status bar merge into the topbar with **zero visible seam**.
2. **Pre-paint inline theme boot script (eliminates Flash of Wrong Theme):**
   - Currently `index.html` lacks `data-color-mode` until `createUiStore()` executes in `main-*.js`, so cold PWA launches briefly paint an unstyled canvas before JS runs.
   - A 6-line synchronous `<script>` in `index.html`'s `<head>` reads `localStorage.getItem("ui.colorMode.v1")` (falling back to `prefers-color-scheme`), sets `document.documentElement.dataset.colorMode`, and sets `<meta name="theme-color">` **before CSS or `<body>` paints**. Because `main-*.css` is render-blocking, the exact Primer dark or light palette renders on frame 0.
3. **Live `theme-color` sync + modern iOS contrast handling:**
   - Centralize `applyColorMode(mode)` in `src/state/config.ts` so toggling Dark/Light inside Upstream immediately updates both `document.documentElement.dataset.colorMode` and `<meta name="theme-color">`.
   - **Omit `<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">`**: `black-translucent` hard-locks iOS status-bar text/icons to **white**, making them unreadable in Upstream's `#f6f8fa` Light mode. Instead, rely on manifest `display: "standalone"` + `viewport-fit=cover` + `html { background: var(--bgColor-inset); }` — modern iOS samples the top viewport background and automatically flips clock/battery icons between white (on `#010409`) and black (on `#f6f8fa`).

### 2.4 Immersive Minimum App Shell (WCO, Safe Areas & Native Feel)

1. **Pin `TopbarComponent` to `y = 0` (Swap Row 1 & Row 2 in `app.component`):**
   - Currently `LockBannerComponent` sits at Grid Row 1 _above_ `TopbarComponent`. If a lock or schema banner appears while desktop `window-controls-overlay` is active (or on a notched iPhone), Row 1 collides directly with macOS traffic lights / Windows close buttons / Dynamic Island.
   - Placing `TopbarComponent` at Row 1 (`minmax(var(--topbar-h), auto)`) and `LockBannerComponent` at Row 2 (`auto`, between Topbar and Facetbar) keeps `.topbar-component` permanently anchored at `y = 0` and stops the topbar from jumping downward whenever a banner appears.
2. **Single-Bar Desktop Chrome (`window-controls-overlay`):**
   - Progressive enhancement inside `@media (display-mode: window-controls-overlay)` placed **at the end of `src/components/topbar.component.css`** (after the `860px` and `480px` width breakpoints so narrow-window padding overrides never push controls underneath OS window buttons):
     - Pads left/right strictly by `env(titlebar-area-x, 0px)` and `calc(100vw - env(titlebar-area-x, 0px) - env(titlebar-area-width, 100vw))` (automatically clearing left-side macOS traffic lights, right-side Windows/Linux `— □ ×`, and Chrome's PWA menu button).
     - Marks `.topbar-component` as `app-region: drag` (`-webkit-app-region: drag`) and all interactive controls (`a`, `button`, `input`, `.omnibox-component`) as `no-drag`, turning the empty topbar surface into a native draggable window bar.
     - Relaxes desktop Column 1 from `minmax(140px, 1fr)` to `minmax(0, 1fr)` inside `@media (display-mode: window-controls-overlay) and (min-width: 861px)` so `.brand` truncates smoothly instead of crowding the right-side window controls on medium widths.
3. **Edge-to-Edge Mobile Safe Areas & Native Touch Feel:**
   - `index.html`: `<meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" />` (never add `user-scalable=no` or `maximum-scale=1.0` — keeps accessibility pinch-zoom intact).
   - Top inset: `.topbar-component` absorbs `env(safe-area-inset-top, 0px)` into `padding-top` and `min-height: calc(var(--topbar-h) + env(safe-area-inset-top, 0px))` so `--bgColor-inset` bleeds seamlessly behind the iOS Dynamic Island / notch.
   - Lateral & bottom insets: outer chrome edges respect `env(safe-area-inset-left/right, 0px)` (for landscape notches), and scrollable panes (`.master-table-component`, `.detail-pane`) add `padding-bottom: env(safe-area-inset-bottom, 0px)` so the last row/comment never hides under the iOS home indicator.
   - `overscroll-behavior: none;` on `html, body` (already `height: 100dvh; overflow: hidden;`) stops whole-window rubber-band bounce and accidental pull-to-refresh in standalone mode.
   - `user-select: none;` on `.topbar-component` and `.facetbar-component` (with `.omnibox-component input` explicitly `user-select: text`) keeps chrome crisp on drag/long-press while leaving all issue text, tables, and Markdown selectable.

---

## 3. Why `vite-plugin-pwa` (`generateSW` + `prompt`)?

| Criterion                                               | `vite-plugin-pwa` (`generateSW` + `prompt`) — **Recommended**      | `vite-plugin-pwa` (`autoUpdate`)                                                                 | Hand-rolled SW + custom Vite plugin                                                    |
| ------------------------------------------------------- | ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------- |
| Fits Vite 8 toolchain                                   | Native plugin (`v2.x` supports Vite 8 + Node 22+)                  | Native plugin                                                                                    | Custom `closeBundle` script to maintain                                                |
| Custom SW code to maintain                              | **0 lines**                                                        | 0 lines                                                                                          | ~60–100 lines of cache/lifecycle code                                                  |
| Frequent TS/CSS deploys                                 | **Diff-only** (~70 KB gz; skips 909 KB `.wasm`)                    | Diff-only                                                                                        | Naive `cache.addAll` re-downloads full 2.1 MB every deploy                             |
| Lazy-chunk safety (`detail-form`, CodeMirror, Settings) | **Safe** (v1 cache kept until reload)                              | **Broken** (evicts v1 chunks on `activate`, crashing open tabs unless forced to reload mid-edit) | Safe only if you manually re-implement waiting + versioned cache GC                    |
| GitHub Pages `Cache-Control: max-age=600`               | **Handled** (Workbox cache-busts unhashed `index.html` on install) | Handled                                                                                          | Easy footgun (`cache.addAll` can silently precache stale `index.html` from HTTP cache) |
| Critical boot JS overhead                               | **0 bytes** (`virtual:pwa-register` dynamically imported)          | 0 bytes                                                                                          | 0 bytes                                                                                |
| Emergency kill-switch                                   | Built-in (`selfDestroying: true`)                                  | Built-in                                                                                         | Must write & ship manually                                                             |

**Only trade-off:** Adds `vite-plugin-pwa` (and its Workbox build tooling) to `devDependencies`. None of `workbox-build` enters the browser bundle; `workbox-window` (~4 KB) loads asynchronously after initial render, and `workbox-*.js` runs only inside the Service Worker thread.

---

## 4. Exact Minimal Changes (File by File)

Total footprint: **1 devDependency, 4 tiny static PNG icons, 1 new ~45-line module (`src/pwa.ts`), and surgical edits across config/shell files.** Zero CI/CD workflow changes (`.github/workflows/deploy.yml` already builds and publishes `dist/`).

### 4.1 `package.json`

Install `vite-plugin-pwa` v2 (supports Vite 8 `peerDependencies` and Node 22+ / CI Node 26):

```bash
npm i -D vite-plugin-pwa@^2.0.0
```

### 4.2 `tsconfig.json`

Add `"vite-plugin-pwa/client"` to `compilerOptions.types` (otherwise `tsc` fails with `TS2307` on `virtual:pwa-register` because `"types"` is explicitly listed):

```json
"types": ["vite/client", "vite-plugin-pwa/client", "node"],
```

### 4.3 `public/` Icons

Commit the 4 static PNGs specified in §2.2 alongside existing `public/favicon.svg`:

- `public/pwa-192.png` (`192×192`, squircle `#0d1117` + `#30363d` hairline + `#f0f6fc` disc)
- `public/pwa-512.png` (`512×512`, vector scale-up of `pwa-192.png`)
- `public/pwa-maskable-512.png` (`512×512`, full-bleed opaque `#0d1117` + `#f0f6fc` disc at 62% inside the 80% safe zone)
- `public/apple-touch-icon.png` (`180×180`, full-bleed opaque `#0d1117` + `#f0f6fc` disc at 66%)

### 4.4 `index.html`

`<link rel="manifest">` is injected automatically by `vite-plugin-pwa` with `/upstream/` base prefix — do not hand-write it:

```html
<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <link rel="icon" type="image/svg+xml" href="/favicon.svg" />
    <link rel="apple-touch-icon" href="/apple-touch-icon.png" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" />
    <meta name="color-scheme" content="dark light" />
    <meta name="theme-color" content="#010409" />
    <meta name="apple-mobile-web-app-title" content="Upstream" />
    <title>Upstream</title>
    <script>
      (() => {
        let m = null;
        try {
          m = localStorage.getItem("ui.colorMode.v1");
        } catch {}
        if (m !== "dark" && m !== "light") m = matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
        document.documentElement.dataset.colorMode = m;
        const meta = document.querySelector('meta[name="theme-color"]');
        if (meta) meta.content = m === "dark" ? "#010409" : "#f6f8fa";
      })();
    </script>
  </head>
  <body>
    <div id="app"></div>
    <script type="module" src="/src/app.component.ts"></script>
  </body>
</html>
```

### 4.5 `vite.config.ts`

```ts
import { resolve } from "node:path";
import { defineConfig } from "vite";
import { VitePWA } from "vite-plugin-pwa";

const BASE = "/upstream/";

export default defineConfig({
  base: BASE,
  plugins: [
    VitePWA({
      disable: Boolean(process.env.VITEST),
      strategies: "generateSW",
      registerType: "prompt",
      injectRegister: null,
      manifest: {
        id: BASE,
        name: "Upstream",
        short_name: "Upstream",
        description: "Local-first GitHub Projects client backed by SQLite-WASM.",
        categories: ["productivity", "developer"],
        start_url: BASE,
        scope: BASE,
        display: "standalone",
        display_override: ["window-controls-overlay", "standalone"],
        launch_handler: {
          client_mode: ["focus-existing", "auto"],
        },
        background_color: "#0d1117",
        theme_color: "#010409",
        icons: [
          { src: "pwa-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
          { src: "pwa-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
          { src: "pwa-maskable-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
        ],
      },
      workbox: {
        // Default is **/*.{js,css,html}, which OMITS sqlite3-*.wasm and icons.
        // Intentionally excludes *.sqlite3 so real users don't precache demo/vektor.sqlite3 (393 KB).
        globPatterns: ["**/*.{js,css,html,wasm,svg,png}"],
        // Default is 2 MiB; sqlite3-*.wasm is ~0.9 MiB today, 4 MiB adds safe headroom.
        maximumFileSizeToCacheInBytes: 4 * 1024 * 1024,
        cleanupOutdatedCaches: true,
        navigateFallback: `${BASE}index.html`,
        // Workbox matches allowlist against `url.pathname + url.search`.
        // Matches /upstream/ and /upstream/index.html with any ?view=...&item=... query string,
        // while refusing to serve index.html for missing asset/file URLs.
        navigateFallbackAllowlist: [/^\/upstream\/(?:index\.html)?(?:\?.*)?$/],
      },
      devOptions: {
        enabled: false,
      },
    }),
  ],
  build: {
    rollupOptions: {
      input: {
        main: resolve(import.meta.dirname, "index.html"),
      },
    },
  },
  optimizeDeps: {
    exclude: ["@sqlite.org/sqlite-wasm"],
  },
  worker: {
    format: "es",
  },
});
```

### 4.6 `src/state/config.ts` & `src/state/ui-store.ts` (Dynamic `theme-color` Sync)

In `src/state/config.ts`, centralize DOM + `<meta name="theme-color">` application so OS chrome stays synced with Upstream's in-app theme toggle:

```ts
const THEME_COLORS: Record<ColorMode, string> = {
  dark: "#010409",
  light: "#f6f8fa",
};

export function applyColorMode(mode: ColorMode): void {
  if (typeof document === "undefined") return;
  document.documentElement.dataset.colorMode = mode;
  const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (meta) meta.content = THEME_COLORS[mode];
}

export function saveColorMode(mode: ColorMode): void {
  applyColorMode(mode);
  try {
    localStorage.setItem(COLOR_MODE_STORAGE_KEY, mode);
  } catch {
    // Ignore storage write failure
  }
}
```

In `src/state/ui-store.ts`, replace the raw `document.documentElement.dataset.colorMode = initialMode` line with `applyColorMode(initialMode)`.

### 4.7 `src/pwa.ts` (New Self-Contained Module, ~45 LOC)

Keeps `app.component.ts` high-level and keeps `workbox-window` (~4 KB) out of the synchronous boot bundle:

```ts
import { BehaviorSubject, type Observable } from "rxjs";

export interface PwaController {
  readonly updateAvailable$: Observable<boolean>;
  applyUpdate(): void;
}

const UPDATE_CHECK_INTERVAL_MS = 5 * 60_000;

export function initPwa(): PwaController {
  const updateAvailable$ = new BehaviorSubject(false);
  let triggerUpdate: ((reloadPage?: boolean) => Promise<void>) | null = null;

  if (typeof window === "undefined" || !("serviceWorker" in navigator)) {
    return { updateAvailable$: updateAvailable$.asObservable(), applyUpdate: () => {} };
  }

  if (import.meta.env.DEV) {
    // Defensive cleanup: remove any stray SW on the dev origin so HMR is never hijacked.
    // Tree-shaken to 0 bytes in production builds.
    void navigator.serviceWorker.getRegistrations().then((regs) => {
      for (const reg of regs) void reg.unregister();
    });
    return { updateAvailable$: updateAvailable$.asObservable(), applyUpdate: () => {} };
  }

  // Reload all open tabs together ONLY when replacing an existing controller (never on first install).
  const hadController = Boolean(navigator.serviceWorker.controller);
  let reloading = false;
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    if (!hadController || reloading) return;
    reloading = true;
    window.location.reload();
  });

  void import("virtual:pwa-register").then(({ registerSW }) => {
    let lastCheckAt = Date.now();
    triggerUpdate = registerSW({
      onNeedRefresh() {
        updateAvailable$.next(true);
      },
      onRegisteredSW(_swUrl, reg) {
        if (!reg) return;
        document.addEventListener("visibilitychange", () => {
          if (document.visibilityState !== "visible" || !navigator.onLine) return;
          const now = Date.now();
          if (now - lastCheckAt < UPDATE_CHECK_INTERVAL_MS) return;
          lastCheckAt = now;
          void reg.update().catch(() => {});
        });
      },
    });
  });

  return {
    updateAvailable$: updateAvailable$.asObservable(),
    applyUpdate() {
      void triggerUpdate?.(true);
    },
  };
}
```

### 4.8 App Shell Layout, Topbar Update Button, WCO & Safe Areas

1. **`src/app.component.ts` & `src/app.component.css`:**
   - Initialize `const pwa = initPwa()` once at boot and pass `updateAvailable$: pwa.updateAvailable$` and `onApplyUpdate: pwa.applyUpdate` to `TopbarComponent`.
   - Move `TopbarComponent` to Grid Row 1 (`y = 0`) and `LockBannerComponent` to Grid Row 2 (immediately below Topbar):
     ```css
     .app-component {
       display: grid;
       grid-template-rows: minmax(var(--topbar-h), auto) auto auto 1fr;
       height: 100dvh;
       overflow: hidden;
       background: var(--bgColor-default);

       & .detail-pane {
         /* existing rules + bottom/right safe area */
         padding-bottom: env(safe-area-inset-bottom, 0px);
         padding-right: env(safe-area-inset-right, 0px);
       }
     }
     ```
2. **`src/styles/reset.css`:**
   - Set `html { background: var(--bgColor-inset); overscroll-behavior: none; }` and `body { overscroll-behavior: none; }` (iOS status bar sampling matches `--bgColor-inset`; prevents standalone rubber-band bounce).
3. **`src/components/topbar.component.ts`:**
   - Render an inline `Update` button inside `.topbar-right` (next to `#sync-trigger`) **only** when `updateAvailable$` emits `true`:
     ```ts
     ${observe(
       props.updateAvailable$.pipe(
         map((ready) =>
           ready
             ? html`
                 <button
                   id="pwa-update"
                   type="button"
                   class="btn pwa-update"
                   title="A new version of Upstream is ready — click to reload"
                   @click=${props.onApplyUpdate}
                 >
                   Update
                 </button>
               `
             : nothing,
         ),
       ),
     )}
     ```
4. **`src/components/topbar.component.css`:**
   - Safe areas + non-selectable chrome on `.topbar-component`:
     ```css
     .topbar-component {
       min-height: calc(var(--topbar-h) + env(safe-area-inset-top, 0px));
       padding: env(safe-area-inset-top, 0px) max(var(--s4), env(safe-area-inset-right, 0px)) 0 max(var(--s4), env(safe-area-inset-left, 0px));
       user-select: none;

       & .omnibox-component input {
         user-select: text;
       }

       & .pwa-update {
         border-color: var(--fgColor-accent);
         background: var(--bgColor-accent-muted);
         color: var(--fgColor-accent);
       }
     }
     ```
   - Append WCO rules **at the very end of `topbar.component.css`** (below `@media (max-width: 860px)` and `@media (max-width: 480px)` so window-control insets always win at every width):
     ```css
     @media (display-mode: window-controls-overlay) {
       .topbar-component {
         min-height: max(var(--topbar-h), env(titlebar-area-height, 0px));
         padding-left: calc(env(titlebar-area-x, 0px) + var(--s3));
         padding-right: calc(100vw - env(titlebar-area-x, 0px) - env(titlebar-area-width, 100vw) + var(--s3));
         app-region: drag;
         -webkit-app-region: drag;

         & a,
         & button,
         & input,
         & .omnibox-component {
           app-region: no-drag;
           -webkit-app-region: no-drag;
         }
       }
     }

     @media (display-mode: window-controls-overlay) and (min-width: 861px) {
       .topbar-component {
         grid-template-columns: minmax(0, 1fr) minmax(240px, 560px) minmax(max-content, 1fr);
       }
     }
     ```
5. **`src/components/facetbar.component.css` & `src/components/master-table.component.css`:**
   - `.facetbar-component`: `user-select: none;` and horizontal safe-area padding (`padding-left: env(safe-area-inset-left, 0px); padding-right: max(var(--s4), env(safe-area-inset-right, 0px));`).
   - `.master-table-component`: `padding-bottom: env(safe-area-inset-bottom, 0px); padding-left: env(safe-area-inset-left, 0px);`.

---

## 5. Common PWA Footguns & Dev Traps Avoided

1. **Default `globPatterns` silently omits `sqlite3-*.wasm`:**
   - Workbox defaults to `**/*.{js,css,html}`. Without `wasm`, the app opens offline and immediately crashes in `sqlite.worker.ts`. Because `sqlite.worker` is a same-origin Dedicated Worker under `/upstream/assets/`, modern Chrome, Firefox, and Safari route its `fetch()` for `sqlite3-*.wasm` through the `/upstream/` Service Worker, preserving `Content-Type: application/wasm` for `WebAssembly.instantiateStreaming`.
2. **`registerType: "autoUpdate"` breaks lazy chunks or wipes unsaved edits:**
   - Upstream lazy-loads 5 subsystems (`detail-form`, `markdown-editor`, `settings-dialog`, `preview-dialog`, `audio/engine`). With `autoUpdate`, Workbox evicts v1 precache entries immediately on `activate`, crashing open v1 tabs with `Failed to fetch dynamically imported module` — or, if paired with auto-reload on `controllerchange`, wiping ephemeral `DetailFormSession` drafts and risking interrupted outbox writes. `registerType: "prompt"` eliminates both failure modes.
3. **Standard waiting SW feels "stuck" on Refresh (`Cmd+R` / `F5`):**
   - Browsers never activate a `waiting` SW on a normal reload. The inline Topbar `Update` button gives an immediate 1-click escape hatch, while throttled `visibilitychange` `reg.update()` ensures long-lived standalone windows detect deploys without polling timers.
4. **Multi-tab lock + update race:**
   - Upstream coordinates multiple tabs via `sqlite-opfs-lock`. Guarded `controllerchange` (`if (!hadController || reloading) return`) reloads sibling tabs together when a user clicks `Update` in one tab, without ever double-reloading on first-ever visit.
5. **Workbox `NavigationRoute` allowlist includes `url.search`:**
   - Workbox matches `navigateFallbackAllowlist` against `url.pathname + url.search`. Including `(?:\?.*)?$` ensures bookmarked/deep-linked URLs (`/upstream/?view=2&item=66&sort=updated:desc`) open offline while missing asset URLs still return real 404s.
6. **GitHub Pages subpath, trailing slash (`/upstream` vs `/upstream/`), and `max-age=600`:**
   - SW scope `/upstream/` intercepts `/upstream/` and `/upstream/?...`, not bare `/upstream` (which relies on a server 301 when online). `start_url`, `scope`, and `id` all use `/upstream/`.
   - Browsers bypass HTTP cache when revalidating `sw.js` (`updateViaCache: "imports"`), and Workbox cache-busts unhashed precache entries (`index.html`), so frequent deploys within GitHub Pages' 10-minute cache window propagate cleanly.
7. **Never caching authenticated GitHub API responses:**
   - Zero `runtimeCaching` rules keep PAT-bearing `api.github.com` requests and remote media completely outside Cache Storage.
8. **Design-polish traps avoided:**
   - **`any maskable` combined icon:** Split into separate `any` (desktop squircle) and `maskable` (full-bleed 80% safe-zone square) assets.
   - **`black-translucent` breaking Light mode on iOS:** Omitted in favor of `display: "standalone"` + `html { background: var(--bgColor-inset) }` so iOS auto-contrasts status bar text in both Dark and Light modes.
   - **WCO CSS cascade clobbering:** `@media (display-mode: window-controls-overlay)` sits _after_ responsive width breakpoints, and `TopbarComponent` moves to Row 1 so `LockBannerComponent` can never overlap window buttons.
   - **Flash of Wrong Theme (FOWT):** 6-line pre-paint `<script>` sets `data-color-mode` and `theme-color` before frame 0.
   - **Duplicate locked window on desktop relaunch:** `launch_handler: { client_mode: ["focus-existing", "auto"] }` focuses the existing window instead of hitting `sqlite-opfs-lock`.
   - **Accessibility regression:** Viewport uses `viewport-fit=cover` without `user-scalable=no` or `maximum-scale=1.0`.
9. **Dev-server (`vite dev`) & test-runner (`vitest`) hygiene:**
   - `devOptions.enabled: false` + `DEV` unregister cleanup keep `npm run dev` (`:5173`) and HMR spotless; `disable: Boolean(process.env.VITEST)` + `"vite-plugin-pwa/client"` in `tsconfig.json` keep `npm run check` fast and green.
10. **Emergency kill-switch:**
    - Flipping `selfDestroying: true` in `VitePWA({ ... })` emits a self-unregistering `sw.js` that cleans caches and restores plain web hosting in one deploy.

---

## 6. Honest Scope & Explicit Non-Goals

### What Works Offline

- Cold-opening `/upstream/`, `/upstream/?view=...&item=...`, or the installed desktop/mobile PWA with Wi-Fi completely off (after at least one online visit).
- Full local workspace: SQLite FTS5 search, views, filters, sorting, creating/editing issues and comments, CodeMirror Markdown editor, Settings/Preview dialogs, procedural Web Audio SFX, local `opfs://` attachments, and previously viewed GitHub repo images cached in OPFS.
- Reconnecting automatically resumes `SyncEngine` and drains the persistent outbox.

### Known Offline Boundaries

- **First-ever visit:** Requires one online load for the SW to finish installing (~2.1 MiB precache).
- **Bare `/upstream` without trailing slash:** Outside `/upstream/` SW scope when offline; open `/upstream/` or launch the installed PWA icon.
- **Uncached remote images & GitHub API:** Remote images never opened online and live GitHub sync require connectivity.
- **Demo mode (`?demo=true`):** `public/demo/vektor.sqlite3` (393 KB) is excluded from precaching so production users do not pay for demo storage.
- **Safari/iOS 7-day storage cap:** Uninstalled Safari tabs may evict Cache Storage + OPFS after ~7 days of inactivity; installing via **Add to Home Screen** exempts Upstream from the cap.

### Intentionally Skipped

- Custom `beforeinstallprompt` install banners (rely on native browser install icon / Share → Add to Home Screen).
- Per-device iOS `apple-touch-startup-image` splash-screen `<link>` matrices (dozens of fragile device-dimension media queries; clean `#0d1117` launch canvas + fast boot is simpler and maintenance-free).
- Background Sync API / Push Notifications / App Badging / Share Target / Shortcut menus.
- "App ready to work offline" toast spam (`onOfflineReady` omitted).
- `purpose: "monochrome"` icon variant and native build-time icon generators.

---

## 7. Verification Plan (Post-Implementation)

1. **Automated pipeline (`npm run check`):**
   - `oxfmt`, `tsc`, `vite build`, and `vitest run` all pass with zero warnings.
   - Verify `dist/sw.js`, `dist/workbox-*.js`, `dist/manifest.webmanifest`, and `<link rel="manifest" href="/upstream/manifest.webmanifest">` in `dist/index.html`.
   - Verify `dist/sw.js` precache manifest includes `index.html`, `assets/sqlite3-*.wasm`, `assets/sqlite.worker-*.js`, `assets/markdown-editor-*.js`, and the 4 PNG icons, while excluding `demo/vektor.sqlite3`.
2. **Design polish & installability (`npm run build && npm run preview` on `http://localhost:4173/upstream/`):**
   - **Manifest & Icons:** DevTools → Application → Manifest reports zero warnings/errors; toggle **"Show only the minimum safe area for maskable icons"** on `pwa-maskable-512.png` to confirm the entire cutout disc stays well inside the safe circle.
   - **Desktop immersive shell (Chrome/Edge):** Install the preview app → confirm OS titlebar collapses into the single `44px` `.topbar-component`, empty topbar space drags the window, all buttons + Omnibox remain clickable, resizing from wide → `<860px` → `<480px` never pushes controls under OS window buttons, and relaunching the app icon focuses the existing window instead of opening a locked second tab.
   - **Zero-seam color scheme & zero flash:** Toggle Dark ↔ Light inside Upstream → confirm desktop titlebar / status bar color flips immediately between `#010409` and `#f6f8fa` with zero seam against `.topbar-component`. Hard-reload in both modes → zero flash of opposite background color.
   - **Mobile safe areas (iOS / Android or DevTools device emulation):** Verify `viewport-fit=cover` extends `--bgColor-inset` cleanly into the top safe area without clipping controls, status-bar text remains legible in both Dark and Light modes, and the last table row / comment clears the bottom home indicator.
3. **Offline boot & lazy chunks:**
   - Open once online until SW is `activated and is running`, then switch DevTools → Network → **Offline**.
   - Reload `/upstream/` and open `/upstream/?view=1&item=1` → boots offline with SQLite OPFS ready.
   - Trigger every lazy chunk offline: **New / Edit** (`detail-form` + CodeMirror), **Settings**, **Preview**, and **SFX toggle** → zero network errors.
4. **Frequent-update resilience:**
   - With `localhost:4173/upstream/` open and an unsaved draft in the editor, make a trivial change, run `npm run build`, and trigger SW update check.
   - Verify: no surprise reload, unsaved draft intact, lazy chunks in old tab still work, Topbar shows **`Update`**, clicking **`Update`** cleanly reloads all open tabs into the new build (~50 ms).
5. **Dev workflow hygiene:**
   - Open `npm run dev` (`http://localhost:5173/upstream/`), verify DevTools → Application → Service Workers shows **no** registered SW, and confirm HMR works normally.
