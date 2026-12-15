import { noChange, type ElementPart } from "lit";
import { Directive, directive } from "lit/directive.js";

export interface RovingOptions<T extends HTMLElement = HTMLElement> {
  syncTabIndex?: boolean;
  scrollIntoView?: boolean;
  onMove?: (target: T) => void;
}

function applyTabStop(items: Iterable<HTMLElement>, active: HTMLElement): void {
  for (const el of items) {
    const next = el === active ? 0 : -1;
    if (el.getAttribute?.("tabindex") !== String(next)) el.tabIndex = next;
  }
}

export function syncRovingTabStop(container: HTMLElement, selector: string): HTMLElement | null {
  const items = [...container.querySelectorAll<HTMLElement>(selector)];
  if (items.length === 0) return null;
  const active =
    items.find((i) => i.getAttribute?.("tabindex") === "0") ?? items.find((i) => i.matches?.('[aria-pressed="true"],[aria-selected="true"]')) ?? items[0];
  applyTabStop(items, active);
  return active;
}

export function handleRovingKeyDown<T extends HTMLElement>(e: KeyboardEvent, selector: string, opts?: RovingOptions<T>): T | null {
  const key = e.key;
  if (key !== "ArrowRight" && key !== "ArrowLeft" && key !== "Home" && key !== "End") return null;
  const container = e.currentTarget as HTMLElement;
  const all = [...container.querySelectorAll<T>(selector)];
  const visible = all.filter((el) => typeof el.getClientRects !== "function" || el.getClientRects().length > 0);
  const items = visible.length > 0 ? visible : all;
  if (items.length <= 1) return null;
  const current = (e.target as HTMLElement | null)?.closest<T>(selector);
  const idx = current ? items.indexOf(current) : -1;
  if (idx < 0) return null;

  e.preventDefault();
  const nextIdx =
    key === "ArrowRight" ? (idx + 1) % items.length : key === "ArrowLeft" ? (idx - 1 + items.length) % items.length : key === "Home" ? 0 : items.length - 1;
  if (nextIdx === idx) return null;
  const target = items[nextIdx];

  if (opts?.syncTabIndex !== false) applyTabStop(all, target);
  opts?.onMove?.(target);
  target.focus();
  if (opts?.scrollIntoView) target.scrollIntoView({ block: "nearest", inline: "nearest" });
  return target;
}

class RovingDirective extends Directive {
  private el: HTMLElement | null = null;
  private selector = "";
  private opts: RovingOptions | undefined;
  private syncQueued = false;

  render(_selector: string, _opts?: RovingOptions) {
    return noChange;
  }

  override update(part: ElementPart, [selector, opts]: [string, RovingOptions?]) {
    this.selector = selector;
    this.opts = opts;
    const el = part.element as HTMLElement;
    const sync = opts?.syncTabIndex !== false;
    if (this.el !== el) {
      this.el = el;
      el.addEventListener("keydown", (e) => handleRovingKeyDown(e, this.selector, this.opts));
      if (sync) {
        const adopt = (e: Event) => {
          const item = (e.target as HTMLElement | null)?.closest<HTMLElement>(this.selector);
          if (item && el.contains(item)) applyTabStop(el.querySelectorAll<HTMLElement>(this.selector), item);
        };
        el.addEventListener("focusin", adopt);
        el.addEventListener("click", adopt);
      }
    }
    if (sync && !this.syncQueued) {
      this.syncQueued = true;
      queueMicrotask(() => {
        this.syncQueued = false;
        if (this.el?.isConnected) syncRovingTabStop(this.el, this.selector);
      });
    }
    return noChange;
  }
}

export const roving = directive(RovingDirective);
