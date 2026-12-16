import { html, nothing, type TemplateResult } from "lit";
import { ref } from "lit/directives/ref.js";
import { BehaviorSubject, catchError, EMPTY, from, map, Observable, scan, shareReplay, startWith, Subject, switchMap, tap } from "rxjs";
import { playSfx } from "../audio/sfx";
import { formatFieldValue, formatItemNum, formatItemTitle, type KnowledgeItem } from "../domain/item";
import { escapeRegExp, normalizeUrlForDedup } from "../domain/text";
import { component, derive, icon, observe, withEffect } from "../ui-kit";
import "./omnibox.component.css";
import { renderItemStateIcon } from "./project-field";

type QuickOption =
  | { kind: "create"; query: string; label: string; exactNote: string }
  | { kind: "item"; item: KnowledgeItem; isExact: boolean; tokens: string[] };

interface MenuState {
  raw: string;
  options: QuickOption[];
  statusText: string;
  activeIdx: number;
}

export interface OmniboxProps {
  focus$: Observable<void>;
  searchFts: (query: string, limit?: number) => Promise<KnowledgeItem[]>;
  onSelectItem: (item: KnowledgeItem) => void;
  onStartCreate: (rawQuery: string) => void;
}

const IS_MAC = typeof navigator !== "undefined" && /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent);

function highlight(text: string, tokens: readonly string[]): Array<string | TemplateResult> {
  const valid = tokens.filter((t) => t.length >= 2);
  if (!valid.length || !text) return [text];
  const re = new RegExp(`(${valid.map(escapeRegExp).join("|")})`, "ig");
  return text.split(re).map((part, idx) => (idx % 2 === 1 ? html`<mark>${part}</mark>` : part));
}

function buildSearchResult(raw: string, hits: KnowledgeItem[], elapsedMs: number): Omit<MenuState, "activeIdx"> {
  const normRaw = raw ? normalizeUrlForDedup(raw) : "";
  const exactDup = normRaw
    ? hits.find(
        (it) =>
          it.body.toLowerCase().includes(raw.toLowerCase()) ||
          Object.values(it.fields).some((v) => typeof v === "string" && (normalizeUrlForDedup(v) === normRaw || v.toLowerCase().includes(raw.toLowerCase()))),
      )
    : undefined;

  const tokens = raw.toLowerCase().split(/\s+/).filter(Boolean);
  const createOpt: QuickOption = {
    kind: "create",
    query: raw,
    label: raw ? `Create "${raw.slice(0, 56)}${raw.length > 56 ? "…" : ""}"` : "New item…",
    exactNote: exactDup ? `Duplicate of ${formatItemNum(exactDup)}` : "",
  };
  const itemOpts: QuickOption[] = hits.map((item) => ({ kind: "item", item, isExact: exactDup?.localId === item.localId, tokens }));
  const prioritizeCreate = Boolean(raw && !exactDup && (hits.length === 0 || /^https?:\/\//i.test(raw) || raw.length > 32));
  return {
    raw,
    options: prioritizeCreate ? [createOpt, ...itemOpts] : [...itemOpts, createOpt],
    statusText: raw ? `${hits.length} ${hits.length === 1 ? "match" : "matches"} (${elapsedMs.toFixed(1)} ms)` : `Recent (${hits.length})`,
  };
}

export const OmniboxComponent = component((props: OmniboxProps) => {
  const query$ = new BehaviorSubject<string>("");
  const menuOpen$ = new BehaviorSubject<boolean>(false);
  const refresh$ = new Subject<void>();
  const setActiveIdx$ = new Subject<number | ((idx: number, len: number) => number)>();

  let inputEl: HTMLInputElement | null = null;
  let wrapEl: HTMLElement | null = null;
  let menuEl: HTMLElement | null = null;
  let latest: MenuState = { raw: "", options: [], statusText: "Recent", activeIdx: 0 };

  function positionFallback(): void {
    if (!menuEl || !wrapEl || (typeof CSS !== "undefined" && CSS.supports("top", "anchor(bottom)"))) return;
    const rect = wrapEl.getBoundingClientRect();
    Object.assign(menuEl.style, { top: `${rect.bottom + 4}px`, left: `${rect.left}px`, width: `${rect.width}px` });
  }

  function setMenuOpen(open: boolean, silent = false): void {
    if (open) positionFallback();
    const domOpen = menuEl?.matches?.(":popover-open") ?? menuOpen$.value;
    if (open !== menuOpen$.value || open !== domOpen) {
      try {
        open ? menuEl?.showPopover() : menuEl?.hidePopover();
      } catch {
        // Ignore duplicate popover transitions
      }
      menuOpen$.next(open);
      if (!silent) playSfx(open ? "open" : "close");
    }
    if (open) refresh$.next();
  }

  function executeOption(opt: QuickOption | undefined): void {
    if (!opt) return;
    setMenuOpen(false, true);
    inputEl?.blur();
    if (opt.kind === "item") {
      playSfx("click", "tap");
      props.onSelectItem(opt.item);
    } else {
      const q = query$.value.trim();
      query$.next("");
      props.onStartCreate(q || opt.query);
    }
  }

  const menuState$ = refresh$.pipe(
    switchMap(() => {
      const raw = query$.value.trim();
      const t0 = performance.now();
      return from(props.searchFts(raw, 6)).pipe(
        map((hits) => buildSearchResult(raw, hits, performance.now() - t0)),
        catchError(() => EMPTY),
      );
    }),
    switchMap((res) =>
      setActiveIdx$.pipe(
        scan((idx, action) => (typeof action === "function" ? action(idx, res.options.length) : action), 0),
        startWith(0),
        map((activeIdx): MenuState => ({ ...res, activeIdx })),
      ),
    ),
    startWith(latest),
    tap((s) => {
      latest = s;
    }),
    shareReplay({ bufferSize: 1, refCount: true }),
  );

  const activeDescendant$ = derive([menuOpen$, menuState$], (open, s) => (open && s.options.length > 0 ? `qm-opt-${s.activeIdx}` : nothing));

  const listView$ = menuState$.pipe(
    map(({ options, activeIdx }) =>
      options.map((opt, idx) => {
        const isCreate = opt.kind === "create";
        const iconTpl = isCreate ? html`<span class="qm-ic-create">${icon("plus")}</span>` : renderItemStateIcon(opt.item);
        const titleTpl = isCreate ? opt.label : html`${highlight(formatItemTitle(opt.item), opt.tokens)}${opt.isExact ? " [EXACT]" : nothing}`;
        const subTpl = isCreate ? opt.exactNote : opt.item.body ? highlight(opt.item.body.slice(0, 88), opt.tokens) : "";
        const meta = isCreate
          ? "NEW"
          : [
              opt.item.syncStatus === "draft" ? "DRAFT" : formatItemNum(opt.item),
              opt.item.labels[0] || Object.values(opt.item.fields).map(formatFieldValue).find(Boolean),
            ]
              .filter(Boolean)
              .join(" · ");

        return html`
          <li
            id=${`qm-opt-${idx}`}
            class="menu-item qm-opt"
            role="option"
            aria-selected=${String(idx === activeIdx)}
            @mouseenter=${() => setActiveIdx$.next(idx)}
            @mousedown=${(e: MouseEvent) => {
              e.preventDefault();
              executeOption(opt);
            }}
          >
            <div class="qm-main">
              ${iconTpl}
              <div class="qm-text">
                <div class="qm-title">${titleTpl}</div>
                ${subTpl ? html`<div class="qm-sub">${subTpl}</div>` : nothing}
              </div>
            </div>
            <div class=${isCreate ? "qm-meta" : "qm-meta tabular"}>${meta}</div>
          </li>
        `;
      }),
    ),
  );

  function onInputKeyDown(e: KeyboardEvent): void {
    if (!menuOpen$.value) {
      if (e.key === "ArrowDown" || e.key === "Enter") setMenuOpen(true);
      return;
    }
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (latest.options.length > 1) playSfx("nav");
      const delta = e.key === "ArrowDown" ? 1 : -1;
      setActiveIdx$.next((i, len) => (len ? (i + delta + len) % len : 0));
      queueMicrotask(() => menuEl?.querySelector<HTMLElement>('.qm-opt[aria-selected="true"]')?.scrollIntoView({ block: "nearest" }));
    } else if (e.key === "Enter") {
      e.preventDefault();
      const raw = query$.value.trim();
      if (latest.raw !== raw) void props.searchFts(raw, 6).then((hits) => executeOption(buildSearchResult(raw, hits, 0).options[0]));
      else executeOption(latest.options[latest.activeIdx]);
    } else if (e.key === "Escape") {
      e.preventDefault();
      setMenuOpen(false);
      inputEl?.blur();
    }
  }

  const effects$ = new Observable<void>(() => {
    const focusSub = props.focus$.subscribe(() => {
      if (!inputEl) return;
      inputEl.focus();
      inputEl.select();
      setMenuOpen(true);
    });
    const onResize = () => menuOpen$.value && positionFallback();
    const onPointerDownDoc = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (!target || (!wrapEl?.contains(target) && !menuEl?.contains(target))) {
        if (menuOpen$.value) setMenuOpen(false);
        if (document.activeElement === inputEl) inputEl?.blur();
      }
    };
    window.addEventListener("resize", onResize);
    document.addEventListener("pointerdown", onPointerDownDoc, true);
    return () => {
      window.removeEventListener("resize", onResize);
      document.removeEventListener("pointerdown", onPointerDownDoc, true);
      focusSub.unsubscribe();
    };
  });

  return withEffect(
    html`
      <div
        class="omnibox-component"
        ${ref((el) => {
          wrapEl = (el as HTMLElement) || null;
        })}
        @focusout=${(e: FocusEvent) => {
          const next = e.relatedTarget as Node | null;
          if (!next || (!wrapEl?.contains(next) && !menuEl?.contains(next))) setMenuOpen(false);
        }}
      >
        <span class="glyph">${icon("search")}</span>
        <input
          id="omnibox-input"
          type="search"
          autocomplete="off"
          role="combobox"
          aria-expanded=${observe(menuOpen$.pipe(map(String)))}
          aria-controls="quick-menu-list"
          aria-activedescendant=${observe(activeDescendant$)}
          aria-autocomplete="list"
          placeholder="Search or create..."
          .value=${observe(query$)}
          ${ref((el) => {
            inputEl = (el as HTMLInputElement) || null;
          })}
          @focus=${() => setMenuOpen(true)}
          @input=${(e: InputEvent) => {
            query$.next((e.currentTarget as HTMLInputElement).value);
            setMenuOpen(true);
          }}
          @keydown=${onInputKeyDown}
        />
        <span class="shortcut"><kbd>${IS_MAC ? "⌘P" : "Ctrl+P"}</kbd></span>
      </div>

      <div
        id="quick-menu"
        popover="manual"
        data-sfx="none"
        class="menu quick-menu-popover"
        tabindex="-1"
        ${ref((el) => {
          menuEl = (el as HTMLElement) || null;
        })}
        @mousedown=${(e: MouseEvent) => e.preventDefault()}
      >
        <div class="menu-head">
          <span>${observe(menuState$.pipe(map((s) => s.statusText)))}</span>
          <span><kbd>↑↓</kbd> <kbd>↵</kbd> <kbd>Esc</kbd></span>
        </div>
        <ul id="quick-menu-list" class="menu-list" role="listbox" aria-label="Search and capture">
          ${observe(listView$)}
        </ul>
      </div>
    `,
    effects$,
  );
});
