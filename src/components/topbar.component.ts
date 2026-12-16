import { html, nothing } from "lit";
import { map, type Observable } from "rxjs";
import type { KnowledgeItem, SyncStatus } from "../domain/item";
import type { ColorMode } from "../state/config";
import type { SyncPulseKind } from "../state/ui-store";
import { component, derive, icon, observe } from "../ui-kit";
import { OmniboxComponent } from "./omnibox.component";
import "./topbar.component.css";

export interface TopbarProps {
  projectInfo$: Observable<{ title: string; url: string }>;
  syncStatus$: Observable<SyncStatus>;
  syncPulse$: Observable<SyncPulseKind>;
  isConfigured$: Observable<boolean>;
  colorMode$: Observable<ColorMode>;
  sfxEnabled$: Observable<boolean>;
  focusOmnibox$: Observable<void>;
  searchFts: (query: string, limit?: number) => Promise<KnowledgeItem[]>;
  onSelectItem: (item: KnowledgeItem) => void;
  onStartCreate: (rawQuery: string) => void;
  onToggleColorMode: () => void;
  onToggleSfx: () => void;
  onSyncNow: () => void;
  onOpenSettingsDialog: () => void;
  demoExitUrl?: string;
}

function formatSyncTime(iso: string | null): string {
  if (!iso) return "";
  try {
    return new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  } catch {
    return "";
  }
}

function formatSyncTrigger(status: SyncStatus, configured: boolean): { state: string; label: string; title: string } {
  const out = status.outgoing.total;
  if (!configured) {
    return { state: "offline", label: out > 0 ? `Local · ${out}` : "Local", title: "Local only — configure GitHub in Settings to sync" };
  }
  if (status.outgoing.conflicts > 0) {
    const n = status.outgoing.conflicts;
    const label = `${n} ${n === 1 ? "conflict" : "conflicts"}`;
    return { state: "attention", label, title: `${label} — click to sync now` };
  }
  if (status.outgoing.failed > 0) {
    const n = status.outgoing.failed;
    const label = `${n} ${n === 1 ? "error" : "errors"}`;
    return { state: "danger", label, title: `${label} — click to retry sync` };
  }
  if (status.connection === "offline" || status.phase === "paused_offline") {
    return { state: "offline", label: out > 0 ? `Offline · ${out}` : "Offline", title: "Offline — click to retry sync" };
  }
  if (status.phase === "pulling_meta") return { state: "syncing", label: "Syncing", title: "Syncing with GitHub…" };
  if (status.phase === "pulling_items" || status.incoming.active) {
    const { fetchedCount, totalCount } = status.incoming;
    return { state: "syncing", label: totalCount > 0 ? `Syncing ${fetchedCount}/${totalCount}` : "Syncing", title: "Syncing with GitHub…" };
  }
  if (status.phase === "pushing" || out > 0) return { state: "syncing", label: `Syncing · ${out}`, title: "Syncing with GitHub…" };
  if (status.autoSyncPaused) return { state: "offline", label: "Paused", title: "Auto-sync paused — click to sync now" };
  const at = formatSyncTime(status.lastSyncedAt);
  return { state: "synced", label: "Synced", title: at ? `Sync now · Last synced ${at}` : "Sync now" };
}

export const TopbarComponent = component((props: TopbarProps) => {
  const brandView$ = props.projectInfo$.pipe(
    map(({ title, url }) => {
      if (!title) return nothing;
      const inner = html`${icon("mark-github", 24)}<span>${title}</span>`;
      return url
        ? html`<a class="brand" href=${url} target="_blank" rel="noopener" title=${title}>${inner}</a>`
        : html`<span class="brand" title=${title}>${inner}</span>`;
    }),
  );

  const syncTrigger$ = derive([props.syncStatus$, props.isConfigured$], formatSyncTrigger);

  return html`
    <header class="topbar-component">
      <div class="topbar-left">${observe(brandView$)}</div>

      <div class="topbar-center">
        ${OmniboxComponent({
          focus$: props.focusOmnibox$,
          searchFts: props.searchFts,
          onSelectItem: props.onSelectItem,
          onStartCreate: props.onStartCreate,
        })}
      </div>

      <div class="topbar-right">
        <up-pwa-update hidden></up-pwa-update>
        ${
          props.demoExitUrl
            ? nothing
            : html`
                <button
                  id="sync-trigger"
                  type="button"
                  class="btn sync-trigger"
                  ?disabled=${observe(props.isConfigured$.pipe(map((c) => !c)))}
                  title=${observe(syncTrigger$.pipe(map((v) => v.title)))}
                  aria-label="Sync now"
                  data-state=${observe(syncTrigger$.pipe(map((v) => v.state)))}
                  data-pulse=${observe(props.syncPulse$.pipe(map((p) => p ?? nothing)))}
                  @click=${props.onSyncNow}
                >
                  <span class="dot"></span>
                  <span class="tabular">${observe(syncTrigger$.pipe(map((v) => v.label)))}</span>
                </button>
              `
        }

        <button
          id="sfx-toggle"
          type="button"
          class="btn btn-icon sfx-toggle"
          data-sfx="none"
          aria-pressed=${observe(props.sfxEnabled$.pipe(map(String)))}
          title=${observe(props.sfxEnabled$.pipe(map((on) => (on ? "Mute sound effects" : "Enable sound effects"))))}
          aria-label="Toggle sound effects"
          @click=${props.onToggleSfx}
        >
          ${observe(props.sfxEnabled$.pipe(map((on) => icon(on ? "unmute" : "mute"))))}
        </button>

        <button
          id="theme-toggle"
          type="button"
          class="btn btn-icon"
          data-sfx="none"
          title=${observe(props.colorMode$.pipe(map((m) => (m === "dark" ? "Switch to light mode" : "Switch to dark mode"))))}
          aria-label="Toggle color mode"
          @click=${props.onToggleColorMode}
        >
          ${observe(props.colorMode$.pipe(map((m) => icon(m === "dark" ? "sun" : "moon"))))}
        </button>

        ${
          props.demoExitUrl
            ? html`<a id="exit-demo" class="btn" href=${props.demoExitUrl}>Exit demo</a>`
            : html`
                <button
                  id="open-settings"
                  type="button"
                  class="btn btn-icon"
                  data-sfx="none"
                  title="Settings"
                  aria-label="Settings"
                  @click=${props.onOpenSettingsDialog}
                >
                  ${icon("gear")}
                </button>
              `
        }
      </div>
    </header>
  `;
});
