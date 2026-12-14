export interface RovingOptions<T extends HTMLElement> {
  syncTabIndex?: boolean;
  scrollIntoView?: boolean;
  onMove?: (target: T, items: T[]) => void;
}

export function syncRovingTabIndex(container: HTMLElement, selector: string, active: HTMLElement): void {
  for (const el of container.querySelectorAll<HTMLElement>(selector)) {
    el.tabIndex = el === active ? 0 : -1;
  }
}

export function handleRovingKeyDown<T extends HTMLElement>(e: KeyboardEvent, selector: string, opts?: RovingOptions<T>): T | null {
  const key = e.key;
  if (key !== "ArrowRight" && key !== "ArrowLeft" && key !== "Home" && key !== "End") return null;
  const container = e.currentTarget as HTMLElement;
  const items = [...container.querySelectorAll<T>(selector)];
  if (items.length <= 1) return null;
  const current = (e.target as HTMLElement | null)?.closest<T>(selector);
  const idx = current ? items.indexOf(current) : -1;
  if (idx < 0) return null;

  e.preventDefault();
  let nextIdx = idx;
  if (key === "ArrowRight") nextIdx = (idx + 1) % items.length;
  else if (key === "ArrowLeft") nextIdx = (idx - 1 + items.length) % items.length;
  else if (key === "Home") nextIdx = 0;
  else if (key === "End") nextIdx = items.length - 1;

  const target = items[nextIdx];
  if (!target || nextIdx === idx) return null;

  if (opts?.syncTabIndex) syncRovingTabIndex(container, selector, target);
  opts?.onMove?.(target, items);
  target.focus();
  if (opts?.scrollIntoView) target.scrollIntoView({ block: "nearest", inline: "nearest" });
  return target;
}
