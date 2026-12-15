import "./pwa.css";

interface UpdateState {
  ready: boolean;
  apply: () => void;
  slots: Set<HTMLElement>;
}

const UPDATE_CHECK_INTERVAL_MS = 5 * 60_000;
const UPDATE_TAG = "up-pwa-update";

let updateState: UpdateState = createUpdateState();

export function initPwa(): () => void {
  updateState = createUpdateState();
  if (typeof window === "undefined") return () => {};

  const ac = new AbortController();
  defineUpdateElement();
  const stopTheme = observeThemeColor(ac.signal);
  if (typeof document !== "undefined") {
    // No-op passive touchstart opts the document into iOS WebKit's native CSS :active states without blocking scroll.
    document.addEventListener("touchstart", () => {}, { passive: true, signal: ac.signal });
  }

  if ("serviceWorker" in navigator) {
    if (import.meta.env.DEV) {
      // Defensive cleanup: remove stray SWs on the dev origin so HMR is never hijacked (tree-shaken in prod).
      void navigator.serviceWorker.getRegistrations().then((regs) => {
        for (const reg of regs) void reg.unregister();
      });
    } else {
      setupServiceWorker(updateState, ac.signal);
    }
  }

  return () => {
    ac.abort();
    stopTheme();
  };
}

function createUpdateState(): UpdateState {
  return { ready: false, apply: () => {}, slots: new Set() };
}

function syncUpdateSlot(el: HTMLElement, state: UpdateState): void {
  el.hidden = !state.ready;
  if (!state.ready) {
    if (el.firstElementChild) el.replaceChildren();
    return;
  }
  if (el.firstElementChild) return;
  const btn = Object.assign(document.createElement("button"), {
    id: "pwa-update",
    type: "button",
    className: "btn pwa-update",
    title: "A new version of Upstream is ready — click to reload",
    textContent: "Update",
  });
  btn.addEventListener("click", () => state.apply());
  el.append(btn);
}

function defineUpdateElement(): void {
  if (typeof customElements === "undefined" || typeof HTMLElement === "undefined" || customElements.get(UPDATE_TAG)) return;
  customElements.define(
    UPDATE_TAG,
    class extends HTMLElement {
      connectedCallback() {
        updateState.slots.add(this);
        syncUpdateSlot(this, updateState);
      }
      disconnectedCallback() {
        updateState.slots.delete(this);
      }
    },
  );
}

function toHexColor(cssColor: string): string {
  const m = cssColor.match(/^rgb\(\s*(\d+),\s*(\d+),\s*(\d+)\s*\)$/);
  if (!m) return cssColor;
  return `#${[m[1], m[2], m[3]].map((n) => Number(n).toString(16).padStart(2, "0")).join("")}`;
}

function observeThemeColor(signal: AbortSignal): () => void {
  if (typeof document === "undefined") return () => {};
  const root = document.documentElement;
  const sync = (force = false) => {
    if (!root.dataset.colorMode || typeof getComputedStyle !== "function") return;
    const bg = getComputedStyle(root).backgroundColor;
    if (!bg || bg === "rgba(0, 0, 0, 0)" || bg === "transparent") return;
    const hex = toHexColor(bg);
    for (const meta of document.querySelectorAll?.<HTMLMetaElement>('meta[name="theme-color"]') ?? []) {
      if (force) meta.content = "";
      meta.content = hex;
    }
  };
  sync();
  // Edge/Chromium on Linux can miss the initial <meta theme-color> on cold PWA launch.
  window.addEventListener?.("load", () => window.requestAnimationFrame?.(() => !signal.aborted && sync(true)), { once: true, signal });
  if (typeof MutationObserver === "undefined") return () => {};
  const observer = new MutationObserver(() => sync());
  observer.observe(root, { attributes: true, attributeFilter: ["data-color-mode"] });
  return () => observer.disconnect();
}

function setupServiceWorker(state: UpdateState, signal: AbortSignal): void {
  let hadController = Boolean(navigator.serviceWorker.controller);
  let reloading = false;
  const reloadOnce = () => {
    if (reloading) return;
    reloading = true;
    window.location.reload();
  };

  navigator.serviceWorker.addEventListener(
    "controllerchange",
    () => {
      if (!hadController) {
        hadController = true;
        return;
      }
      reloadOnce();
    },
    { signal },
  );

  void import("virtual:pwa-register").then(({ registerSW }) => {
    if (signal.aborted) return;
    let lastCheckAt = Date.now();
    const triggerUpdate = registerSW({
      onNeedRefresh() {
        state.ready = true;
        for (const el of state.slots) syncUpdateSlot(el, state);
      },
      onNeedReload: reloadOnce,
      onRegisteredSW(_swUrl, reg) {
        if (signal.aborted || !reg || typeof document === "undefined") return;
        document.addEventListener(
          "visibilitychange",
          () => {
            if (document.visibilityState !== "visible" || !navigator.onLine) return;
            const now = Date.now();
            if (now - lastCheckAt < UPDATE_CHECK_INTERVAL_MS) return;
            lastCheckAt = now;
            void reg.update().catch(() => {});
          },
          { signal },
        );
      },
    });
    state.apply = () => void triggerUpdate(true);
  });
}

if (typeof window !== "undefined") initPwa();
