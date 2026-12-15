<p align="center">
  <img src="media/readme-hero-16x9.gif" alt="Upstream — local-first GitHub Projects client" width="100%" />
</p>

# Upstream

GitHub Projects is a great database trapped behind a painfully slow UI. **Upstream** is a tiny, frontend-only web app that mirrors a GitHub ProjectV2 into SQLite-WASM in your browser so searching, filtering, editing, and triaging feel instant while GitHub stays your source of truth. Works offline too!

No backend server. No hosted sync service. Authenticate with GitHub PAT.

Try the [live demo](https://chuanqisun.github.io/upstream/?demo=true&item=66).

---

## What It Does

<table>
  <tbody>
    <tr>
      <td width="33%" valign="top">
        <img src="media/tile-01-instant-search.gif" alt="Instant SQLite FTS5 search" width="100%" /><br />
        <strong>Instant FTS5 Search</strong><br />
        <sub><code>Ctrl+P</code> across titles, numbers, Markdown bodies, and custom fields in milliseconds.</sub>
      </td>
      <td width="33%" valign="top">
        <img src="media/tile-02-keyboard-facets.gif" alt="GitHub Project views and multi-select status filter" width="100%" /><br />
        <strong>Views &amp; Filters</strong><br />
        <sub>Mirrors your ProjectV2 views and custom fields with <code>j</code>/<code>k</code> triage and multi-select status filters.</sub>
      </td>
      <td width="33%" valign="top">
        <img src="media/tile-07-inline-issue-search.gif" alt="Inline # issue search inside Markdown editor" width="100%" /><br />
        <strong>Inline <code>#</code> Search</strong><br />
        <sub>Type <code>#</code> in the CodeMirror editor to fuzzy-link issues with live bidirectional backlinks.</sub>
      </td>
    </tr>
    <tr>
      <td width="33%" valign="top">
        <img src="media/tile-04-live-sync.gif" alt="Offline edits queued locally and synced when back online" width="100%" /><br />
        <strong>Offline Queue &amp; Live Sync</strong><br />
        <sub>Keep creating issues and comments without Wi-Fi; the local outbox drains automatically once you're back online.</sub>
      </td>
      <td width="33%" valign="top">
        <img src="media/tile-05-conflict-merge.gif" alt="Field-level 3-way conflict resolution" width="100%" /><br />
        <strong>Field-Level Conflict Merge</strong><br />
        <sub>Detects remote collisions per field against the base snapshot with <em>Keep Mine</em>, <em>Take GitHub's</em>, or inline <em>Merge</em>.</sub>
      </td>
      <td width="33%" valign="top">
        <img src="media/tile-06-split-drag.gif" alt="Master-detail split pane drag with magnetic detent" width="100%" /><br />
        <strong>Split-Pane &amp; Micro-Acoustics</strong><br />
        <sub>Draggable split pane (56% detent), Primer light/dark modes, and opt-in procedural Web Audio (<code>0 kB</code> audio files, off by default).</sub>
      </td>
    </tr>
  </tbody>
</table>

---

## Benchmarks vs. GitHub Projects

Measured on the same live 42-item GitHub ProjectV2 against GitHub Pages (`chuanqisun.github.io/upstream`) vs. `github.com` using Lighthouse Desktop (`40 ms` RTT, `10 Mbps`). Raw traces and the chart script live in [`docs/21-perf-analysis/`](docs/21-perf-analysis/).

<p align="center">
  <img src="docs/21-perf-analysis/load-time-comparison.svg" alt="Load time comparison between Upstream and GitHub Projects" width="100%" />
</p>

<p align="center">
  <img src="docs/21-perf-analysis/bundle-size-comparison.svg" alt="Bundle size comparison between Upstream and GitHub Projects" width="100%" />
</p>

---

## Design Principles

### 1. Local First (`SQLite-WASM` + `OPFS`)

- **Real SQLite in a Web Worker:** Runs `@sqlite.org/sqlite-wasm` on the `opfs-sahpool` VFS (`src/db/sqlite.worker.ts`), so persistent local storage works on plain static hosting (including GitHub Pages) without requiring `COOP`/`COEP` headers.
- **Single-Writer Tab Safety:** Coordinates ownership across browser tabs via the Web Locks API + `BroadcastChannel`, with an explicit take-over banner if another tab holds the DB.
- **Own Your Cache:** Export or import the raw `.sqlite3` file, compact with `VACUUM`, or destroy and re-pull from Settings at any time.

### 2. Explicit, Resilient Sync

- **Local Write + Outbox:** Mutations commit to SQLite first and enqueue into a persistent outbox (`src/sync/outbox.ts`) so UI latency is decoupled from GitHub API latency.
- **Inspect Before You Push:** Dry-run **Preview** (`Confirm Write`) lets you inspect the exact outgoing mutation payload and pending media uploads before hitting GitHub.
- **Three-Way Merge, Not Blind Overwrite:** Conflicts are computed per field against the stored base revision (`src/domain/merge.ts`), with comments synced independently on demand.

### 3. Stay Native to the GitHub Ecosystem

- **Zero Backend, Zero Lock-In:** Static frontend (`~67 kB` gzipped boot JS; CodeMirror, Settings, and Web Audio DSP are lazy-loaded). Your token stays in `localStorage` and talks straight to `api.github.com`.
- **Standard GitHub Primitives:** Issues, labels, comments, ProjectV2 views, and custom fields are read from and written back to GitHub directly. Stop using Upstream tomorrow and nothing is trapped in a proprietary format.
- **Honest Scope:** Built around one GitHub ProjectV2 at a time. `DRAFT_ISSUE` items are preserved during sync so nothing is lost on remote writes, but intentionally hidden from the UI to keep issue modeling simple.

---

## Developer Guide

### Prerequisites

- **Node.js 22+** (CI builds on Node 26)
- A classic GitHub Personal Access Token with **`repo`** and **`project`** scopes (only needed for live sync. You can demo without a token)

### Quick Start

```bash
git clone https://github.com/chuanqisun/upstream.git
cd upstream
npm install
npm run dev
```

Open Settings (gear icon) and paste your GitHub PAT + Project URL (e.g. `https://github.com/users/<you>/projects/<n>`), or click **Demo** to explore with a pre-populated SQLite snapshot.

### Verification

```bash
npm run check
```

`npm run check` runs the full pipeline in one shot:

1. `oxfmt --write .` — formatting
2. `tsc && vite build` — TypeScript check + production bundle
3. `vitest run` — unit & sync engine tests (runs against a fast in-process SQLite port in `src/db/node-db.ts` without needing a browser)

### Codebase Map

```text
src/
├── app.component.ts      # Top-level composition shell (lazy-loads editor, dialogs, SFX)
├── components/           # Self-contained Lit + RxJS UI components & co-located CSS
├── ui-kit/               # Thin reactive component/observe helpers + <up-dialog>, <up-split-pane>
├── state/                # WorkspaceStore (DB/sync state), UiStore (views/selection/forms), config
├── db/                   # SQLite schema, FTS5 queries, outbox, Web Worker + Node test adapter
├── sync/                 # Pull, outbox push, comment sync, conflict resolution, project rehome
├── github/               # GraphQL/REST client, project auto-discovery, mappers
├── domain/               # Pure item types, view filtering, 3-way field merge, text/backlinks
├── editor/               # Lazy CodeMirror 6 wrapper, # hash completion, inline opfs:// media chips
├── media/                # OPFS binary store, URL resolver, <up-media-img> element
└── audio/                # Default-off thin facade + lazy procedural Web Audio synthesizer
```

### Architecture Conventions

- **Reactive Components:** UI pieces use Lit templates bound to RxJS observables via `component()` and `observe()` (`src/ui-kit/`), keeping state transitions declarative and isolated.
- **CSS in `.css` Files:** Component styles live beside their component (or imported as raw stylesheets into Shadow DOM `CSSStyleSheet`), never authored inline inside TypeScript strings.
- **Lazy Heavy Subsystems:** CodeMirror (`src/editor/`), Settings/Preview dialogs, and the procedural Web Audio DSP engine (`src/audio/engine.ts`) are dynamically imported only when invoked.
- **Deployment:** Pushing to `master` builds and deploys `dist/` directly to GitHub Pages via `.github/workflows/deploy.yml` (`base: "/upstream/"` in `vite.config.ts`).
