import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { extname, resolve } from "node:path";
import vm from "node:vm";
import { build as viteBuild } from "vite";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { initPwa } from "./pwa";

const ROOT = resolve(import.meta.dirname, "..");
const DIST = resolve(ROOT, "dist");
const ORIGIN = "https://chuanqisun.github.io";
const BASE_PATH = "/upstream/";

type RegisterSwOptions = {
  onNeedRefresh?: () => void;
  onNeedReload?: () => void;
  onRegisteredSW?: (swUrl: string, reg: ServiceWorkerRegistration | undefined) => void;
};

let lastRegisterOptions: RegisterSwOptions | undefined;
const triggerUpdateSpy = vi.fn(async (_reloadPage?: boolean) => {});
const registerSWSpy = vi.fn((opts?: RegisterSwOptions) => {
  lastRegisterOptions = opts;
  return triggerUpdateSpy;
});

vi.mock("virtual:pwa-register", () => ({
  registerSW: (opts?: RegisterSwOptions) => registerSWSpy(opts),
}));

const flushMicrotasks = async () => {
  for (let i = 0; i < 4; i++) await Promise.resolve();
};

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".wasm": "application/wasm",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".webmanifest": "application/manifest+json",
  ".sqlite3": "application/x-sqlite3",
};

function parseTokensLightDark(name: string) {
  const css = readFileSync(resolve(ROOT, "src/styles/tokens.css"), "utf8");
  const m = css.match(new RegExp(`${name}:\\s*light-dark\\(\\s*([^,]+?)\\s*,\\s*([^)]+?)\\s*\\)`));
  if (!m) throw new Error(`Missing token ${name}`);
  return { light: m[1].trim(), dark: m[2].trim() };
}

function hexToRgb(hex: string) {
  const n = parseInt(hex.slice(1), 16);
  return `rgb(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255})`;
}

function stubBrowserEnv(
  opts: { hasSw?: boolean; controller?: object | null; registrations?: Array<{ unregister: () => Promise<boolean> }>; onLine?: boolean } = {},
) {
  const inset = parseTokensLightDark("--bgColor-inset");
  const swTarget = new EventTarget();
  const docTarget = new EventTarget();
  const winTarget = new EventTarget();
  const reload = vi.fn();
  const getRegistrations = vi.fn(async () => opts.registrations ?? []);
  let visibilityState: DocumentVisibilityState = "visible";
  let onLine = opts.onLine ?? true;
  let colorMode: "dark" | "light" = "dark";
  const rafQueue: FrameRequestCallback[] = [];
  const themeWrites: string[][] = [[], []];
  const makeMeta = (initial: string, media: string, log: string[]) => {
    let val = initial;
    return {
      media,
      get content() {
        return val;
      },
      set content(next: string) {
        val = next;
        log.push(next);
      },
    };
  };
  const themeMetas = [
    makeMeta(inset.dark, "(prefers-color-scheme: dark)", themeWrites[0]),
    makeMeta(inset.light, "(prefers-color-scheme: light)", themeWrites[1]),
  ];
  const observers = new Set<() => void>();
  const registry = new Map<string, CustomElementConstructor>();

  class FakeElement {
    hidden = true;
    id = "";
    children: FakeElement[] = [];
    private listeners = new Map<string, Array<() => void>>();
    get firstElementChild() {
      return this.children[0] ?? null;
    }
    append(...els: FakeElement[]) {
      this.children.push(...els);
    }
    replaceChildren(...els: FakeElement[]) {
      this.children = [...els];
    }
    addEventListener(type: string, fn: () => void) {
      this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
    }
    click() {
      for (const fn of this.listeners.get("click") ?? []) fn();
    }
  }

  class FakeMutationObserver {
    private cb: () => void;
    constructor(cb: () => void) {
      this.cb = cb;
    }
    observe() {
      observers.add(this.cb);
    }
    disconnect() {
      observers.delete(this.cb);
    }
  }

  const rootEl = { dataset: { colorMode: colorMode as "dark" | "light" } };
  vi.stubGlobal("HTMLElement", FakeElement);
  vi.stubGlobal("MutationObserver", FakeMutationObserver);
  vi.stubGlobal("customElements", { get: (n: string) => registry.get(n), define: (n: string, c: CustomElementConstructor) => registry.set(n, c) });
  vi.stubGlobal("getComputedStyle", () => ({ backgroundColor: hexToRgb(colorMode === "dark" ? inset.dark : inset.light) }));
  vi.stubGlobal("window", {
    location: { reload },
    requestAnimationFrame: (cb: FrameRequestCallback) => rafQueue.push(cb),
    addEventListener: winTarget.addEventListener.bind(winTarget),
    removeEventListener: winTarget.removeEventListener.bind(winTarget),
  });
  vi.stubGlobal(
    "navigator",
    opts.hasSw === false
      ? {}
      : {
          get onLine() {
            return onLine;
          },
          serviceWorker: {
            controller: opts.controller ?? null,
            getRegistrations,
            addEventListener: swTarget.addEventListener.bind(swTarget),
            removeEventListener: swTarget.removeEventListener.bind(swTarget),
          },
        },
  );
  vi.stubGlobal("document", {
    documentElement: rootEl,
    get visibilityState() {
      return visibilityState;
    },
    querySelectorAll: (sel: string) => (sel === 'meta[name="theme-color"]' ? themeMetas : []),
    createElement: () => new FakeElement(),
    addEventListener: docTarget.addEventListener.bind(docTarget),
    removeEventListener: docTarget.removeEventListener.bind(docTarget),
  });

  return {
    inset,
    reload,
    getRegistrations,
    themeMetas,
    themeWrites,
    registry,
    observers,
    flushRaf: () => {
      for (const cb of rafQueue.splice(0)) cb(0);
    },
    dispatchLoad: () => winTarget.dispatchEvent(new Event("load")),
    dispatchControllerChange: () => swTarget.dispatchEvent(new Event("controllerchange")),
    setVisibility: (s: DocumentVisibilityState) => {
      visibilityState = s;
      docTarget.dispatchEvent(new Event("visibilitychange"));
    },
    setOnline: (v: boolean) => {
      onLine = v;
    },
    setColorMode: (mode: "dark" | "light") => {
      colorMode = mode;
      rootEl.dataset.colorMode = mode;
      for (const cb of observers) cb();
    },
  };
}

async function createSwRuntime(
  distDir: string,
  opts: { sharedStore?: Map<string, Map<string, Response>>; swCodeOverride?: string; htmlOverride?: string } = {},
) {
  const store = opts.sharedStore ?? new Map<string, Map<string, Response>>();
  const listeners = new Map<string, Array<(e: any) => void>>();
  let offline = false;
  const skipWaiting = vi.fn(async () => {});
  const swLocation = new URL(`${ORIGIN}${BASE_PATH}sw.js`);
  const toHref = (i: RequestInfo | URL) => new URL(typeof i === "string" ? i : i instanceof URL ? i.href : i.url, ORIGIN).href;
  const bareUrl = (href: string) => href.split("?")[0];

  const openCache = (name: string) => {
    const map = store.get(name) ?? store.set(name, new Map()).get(name)!;
    return {
      async match(req: RequestInfo | URL, mOpts?: { ignoreSearch?: boolean }) {
        const key = toHref(req);
        if (map.has(key)) return map.get(key)!.clone();
        if (mOpts?.ignoreSearch) {
          const target = bareUrl(key);
          for (const [k, v] of map) if (bareUrl(k) === target) return v.clone();
        }
        return undefined;
      },
      put: async (req: RequestInfo | URL, res: Response) => void map.set(toHref(req), res.clone()),
      delete: async (req: RequestInfo | URL) => map.delete(toHref(req)),
      keys: async () => [...map.keys()].map((u) => new Request(u)),
    };
  };

  const caches = {
    open: async (name: string) => openCache(name),
    keys: async () => [...store.keys()],
    delete: async (name: string) => store.delete(name),
    async match(req: RequestInfo | URL, mOpts?: { cacheName?: string; ignoreSearch?: boolean }) {
      const names = mOpts?.cacheName ? (store.has(mOpts.cacheName) ? [mOpts.cacheName] : []) : [...store.keys()];
      for (const name of names) {
        const hit = await openCache(name).match(req, mOpts);
        if (hit) return hit;
      }
      return undefined;
    },
  };

  const networkFetch = vi.fn(async (input: RequestInfo | URL) => {
    if (offline) throw new TypeError("Failed to fetch");
    const url = new URL(toHref(input));
    if (url.origin !== ORIGIN || !url.pathname.startsWith(BASE_PATH)) return new Response("external", { status: 200 });
    const rel = url.pathname.slice(BASE_PATH.length) || "index.html";
    if (rel === "index.html" && opts.htmlOverride !== undefined)
      return new Response(opts.htmlOverride, { status: 200, headers: { "content-type": MIME[".html"] } });
    const filePath = resolve(distDir, rel);
    if (!existsSync(filePath)) return new Response("Not Found", { status: 404 });
    return new Response(readFileSync(filePath), { status: 200, headers: { "content-type": MIME[extname(filePath)] ?? "application/octet-stream" } });
  });

  class SwRequest extends Request {
    constructor(input: RequestInfo | URL, init?: RequestInit) {
      super(typeof input === "string" ? new URL(input, swLocation).href : input, init);
    }
  }
  class SwExtendableEvent {
    type: string;
    waitUntil: (p: Promise<unknown>) => void;
    constructor(type: string, waitUntil: (p: Promise<unknown>) => void) {
      this.type = type;
      this.waitUntil = waitUntil;
    }
  }
  class SwFetchEvent extends SwExtendableEvent {
    request: Request;
    respondWith: (p: Response | Promise<Response>) => void;
    constructor(request: Request, respondWith: (p: Response | Promise<Response>) => void, waitUntil: (p: Promise<unknown>) => void) {
      super("fetch", waitUntil);
      this.request = request;
      this.respondWith = respondWith;
    }
  }

  const sandbox: Record<string, any> = {
    URL,
    Request: SwRequest,
    Response,
    Headers,
    ExtendableEvent: SwExtendableEvent,
    FetchEvent: SwFetchEvent,
    console,
    setTimeout,
    clearTimeout,
    Promise,
    caches,
    fetch: networkFetch,
    skipWaiting,
    location: swLocation,
    registration: { scope: `${ORIGIN}${BASE_PATH}` },
    clients: { claim: vi.fn(async () => {}) },
    addEventListener: (type: string, fn: (e: any) => void) => listeners.set(type, [...(listeners.get(type) ?? []), fn]),
    importScripts: (...urls: string[]) => {
      for (const u of urls) {
        const rel = new URL(u, swLocation).pathname.slice(BASE_PATH.length);
        vm.runInContext(readFileSync(resolve(distDir, rel), "utf8"), ctx, { filename: rel });
      }
    },
  };
  sandbox.self = sandbox;
  const ctx = vm.createContext(sandbox);
  vm.runInContext(opts.swCodeOverride ?? readFileSync(resolve(distDir, "sw.js"), "utf8"), ctx, { filename: "sw.js" });
  await flushMicrotasks();

  return {
    store,
    skipWaiting,
    networkFetch,
    setOffline: (v: boolean) => {
      offline = v;
    },
    async dispatch(type: string) {
      const waits: Array<Promise<unknown>> = [];
      const ev = new SwExtendableEvent(type, (p) => waits.push(Promise.resolve(p)));
      for (const fn of listeners.get(type) ?? []) fn(ev);
      await Promise.all(waits);
    },
    async dispatchFetch(url: string, mode: RequestMode = "cors"): Promise<{ intercepted: boolean; response: Response | null }> {
      let pending: Promise<Response> | null = null;
      const waits: Array<Promise<unknown>> = [];
      const req = new Request(url);
      Object.defineProperty(req, "mode", { value: mode });
      const ev = new SwFetchEvent(
        req,
        (p) => {
          pending = Promise.resolve(p);
        },
        (p) => waits.push(Promise.resolve(p)),
      );
      for (const fn of listeners.get("fetch") ?? []) fn(ev);
      const resPromise = pending as Promise<Response> | null;
      const response = resPromise ? await resPromise : null;
      await Promise.all(waits);
      return { intercepted: resPromise !== null, response };
    },
    dispatchMessage: (data: unknown) => {
      for (const fn of listeners.get("message") ?? []) fn({ data });
    },
    allCachedUrls: () => [...store.values()].flatMap((m) => [...m.keys()]),
  };
}

describe("PWA progressive enhancement module (src/pwa.ts)", () => {
  const originalDev = import.meta.env.DEV;
  let dispose: (() => void) | null = null;

  afterEach(() => {
    dispose?.();
    dispose = null;
    (import.meta.env as { DEV: boolean }).DEV = originalDev;
    lastRegisterOptions = undefined;
    registerSWSpy.mockClear();
    triggerUpdateSpy.mockClear();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("syncs all theme-color meta tags as hex via MutationObserver even without Service Worker API", () => {
    const env = stubBrowserEnv({ hasSw: false });
    dispose = initPwa();

    expect(env.themeMetas.map((m) => m.content)).toEqual([env.inset.dark, env.inset.dark]);
    env.setColorMode("light");
    expect(env.themeMetas.map((m) => m.content)).toEqual([env.inset.light, env.inset.light]);
    env.setColorMode("dark");
    expect(env.themeMetas.map((m) => m.content)).toEqual([env.inset.dark, env.inset.dark]);
    expect(registerSWSpy).not.toHaveBeenCalled();

    dispose();
    expect(env.observers.size).toBe(0);
  });

  it("re-applies theme-color on load + animation frame so cold-launched PWAs repaint native chrome", () => {
    const env = stubBrowserEnv({ hasSw: false });
    dispose = initPwa();

    expect(env.themeWrites).toEqual([[env.inset.dark], [env.inset.dark]]);
    env.dispatchLoad();
    env.flushRaf();
    expect(env.themeWrites).toEqual([
      [env.inset.dark, "", env.inset.dark],
      [env.inset.dark, "", env.inset.dark],
    ]);

    dispose();
    expect(env.observers.size).toBe(0);
  });

  it("registers a passive touchstart listener for iOS :active states and cleans it up on dispose", () => {
    stubBrowserEnv({ hasSw: false });
    const spy = vi.spyOn(document, "addEventListener");
    dispose = initPwa();

    const call = spy.mock.calls.find(([type]) => type === "touchstart");
    expect(call).toBeDefined();
    const opts = call![2] as AddEventListenerOptions;
    expect(opts.passive).toBe(true);
    expect(opts.signal?.aborted).toBe(false);

    dispose();
    dispose = null;
    expect(opts.signal?.aborted).toBe(true);
  });

  it("unregisters stray service workers and skips registration in DEV mode", async () => {
    (import.meta.env as { DEV: boolean }).DEV = true;
    const unregister = vi.fn(async () => true);
    const env = stubBrowserEnv({ registrations: [{ unregister }, { unregister }] });

    dispose = initPwa();
    await flushMicrotasks();

    expect(env.getRegistrations).toHaveBeenCalledTimes(1);
    expect(unregister).toHaveBeenCalledTimes(2);
    expect(registerSWSpy).not.toHaveBeenCalled();
  });

  it("upgrades <up-pwa-update>, guards reloads, and throttles visibility update checks", async () => {
    (import.meta.env as { DEV: boolean }).DEV = false;
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-15T12:00:00Z"));

    const env = stubBrowserEnv({ controller: null, onLine: true });
    dispose = initPwa();
    await vi.waitFor(() => expect(registerSWSpy).toHaveBeenCalledTimes(1));

    const Ctor = env.registry.get("up-pwa-update") as any;
    const el = new Ctor();
    el.connectedCallback();
    expect(el.hidden).toBe(true);
    expect(el.firstElementChild).toBeNull();

    // First-ever SW install must NOT reload
    env.dispatchControllerChange();
    expect(env.reload).not.toHaveBeenCalled();

    // Waiting update reveals #pwa-update and click triggers update(true)
    lastRegisterOptions?.onNeedRefresh?.();
    expect(el.hidden).toBe(false);
    expect(el.firstElementChild?.id).toBe("pwa-update");
    el.firstElementChild.click();
    expect(triggerUpdateSpy).toHaveBeenCalledWith(true);

    // Subsequent controller change + onNeedReload reloads strictly once
    env.dispatchControllerChange();
    lastRegisterOptions?.onNeedReload?.();
    env.dispatchControllerChange();
    expect(env.reload).toHaveBeenCalledTimes(1);

    // 5-minute visibilitychange update throttle (online + visible only)
    const update = vi.fn(async () => {});
    lastRegisterOptions?.onRegisteredSW?.("/upstream/sw.js", { update } as unknown as ServiceWorkerRegistration);

    vi.advanceTimersByTime(4 * 60_000);
    env.setVisibility("visible");
    vi.advanceTimersByTime(2 * 60_000);
    env.setVisibility("hidden");
    env.setOnline(false);
    env.setVisibility("visible");
    expect(update).not.toHaveBeenCalled();

    env.setOnline(true);
    env.setVisibility("visible");
    env.setVisibility("visible");
    expect(update).toHaveBeenCalledTimes(1);

    update.mockRejectedValueOnce(new Error("offline"));
    vi.advanceTimersByTime(5 * 60_000);
    expect(() => env.setVisibility("visible")).not.toThrow();
    await flushMicrotasks();
    expect(update).toHaveBeenCalledTimes(2);
    el.disconnectedCallback();
  });

  it("reloads controlled sibling tabs once on controllerchange", async () => {
    (import.meta.env as { DEV: boolean }).DEV = false;
    const env = stubBrowserEnv({ controller: {} });
    dispose = initPwa();
    await flushMicrotasks();

    env.dispatchControllerChange();
    env.dispatchControllerChange();
    expect(env.reload).toHaveBeenCalledTimes(1);
  });
});

describe("Single-source tokens, icons, and decoupling contract", () => {
  it("keeps index.html script-free, vite.config.ts hex-free, and pwa.css free of duplicated breakpoints", () => {
    expect(readFileSync(resolve(ROOT, "index.html"), "utf8")).not.toMatch(/<script>/);
    const viteSrc = readFileSync(resolve(ROOT, "vite.config.ts"), "utf8");
    expect(viteSrc).not.toMatch(/#[0-9a-f]{6}/i);
    expect(viteSrc).toContain("src/styles/tokens.css");

    const appTs = readFileSync(resolve(ROOT, "src/app.component.ts"), "utf8");
    expect(appTs).not.toMatch(/pwa|initPwa|updateAvailable/);
    expect(appTs.indexOf("${TopbarComponent(")).toBeLessThan(appTs.indexOf("${LockBannerComponent("));

    const topbarTs = readFileSync(resolve(ROOT, "src/components/topbar.component.ts"), "utf8");
    expect(topbarTs).toContain("<up-pwa-update hidden></up-pwa-update>");
    expect(topbarTs).not.toMatch(/updateAvailable|onApplyUpdate/);

    const pwaCss = readFileSync(resolve(ROOT, "src/pwa.css"), "utf8");
    expect(pwaCss).toContain("@media (display-mode: window-controls-overlay)");
    expect(pwaCss).not.toMatch(/max-width:\s*(860|640)px/);
  });

  it("verifies PNG icon IHDR dimensions, color types, and compact footprint", () => {
    const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
    const specs = [
      ["pwa-192.png", 192, 6],
      ["pwa-512.png", 512, 6],
      ["pwa-maskable-512.png", 512, 2],
      ["apple-touch-icon.png", 180, 2],
    ] as const;

    let totalBytes = 0;
    for (const [file, size, colorType] of specs) {
      const buf = readFileSync(resolve(ROOT, "public", file));
      expect(buf.subarray(0, 8).equals(sig)).toBe(true);
      expect(buf.readUInt32BE(16)).toBe(size);
      expect(buf.readUInt32BE(20)).toBe(size);
      expect(buf[25]).toBe(colorType);
      totalBytes += buf.length;
    }
    expect(totalBytes).toBeLessThan(40_000);
  });
});

describe("Built PWA artifacts & live Service Worker execution (dist/)", () => {
  beforeAll(async () => {
    if (!existsSync(resolve(DIST, "sw.js"))) {
      const prevVitest = process.env.VITEST;
      const prevNodeEnv = process.env.NODE_ENV;
      delete process.env.VITEST;
      process.env.NODE_ENV = "production";
      try {
        await viteBuild({ root: ROOT, mode: "production", logLevel: "silent" });
      } finally {
        if (prevVitest !== undefined) process.env.VITEST = prevVitest;
        if (prevNodeEnv !== undefined) process.env.NODE_ENV = prevNodeEnv;
        else delete process.env.NODE_ENV;
      }
    }
  }, 30_000);

  it("emits token-synced dist/index.html, manifest.webmanifest, native light-dark() CSS, and deduplicated precache", () => {
    const inset = parseTokensLightDark("--bgColor-inset");
    const canvas = parseTokensLightDark("--bgColor-default");

    const distHtml = readFileSync(resolve(DIST, "index.html"), "utf8");
    expect(distHtml).toContain('<link rel="manifest" href="/upstream/manifest.webmanifest">');
    expect(distHtml).toContain('<link rel="apple-touch-icon" href="/upstream/apple-touch-icon.png" />');
    expect(distHtml).toContain('content="width=device-width, initial-scale=1.0, maximum-scale=1.0, viewport-fit=cover"');
    expect(distHtml).toContain(`<meta name="theme-color" content="${inset.dark}" media="(prefers-color-scheme: dark)">`);
    expect(distHtml).toContain(`<meta name="theme-color" content="${inset.light}" media="(prefers-color-scheme: light)">`);
    expect(distHtml).not.toMatch(/<script>|user-scalable=no|apple-mobile-web-app-status-bar-style|registerSW\.js/i);

    // Native light-dark() emitted cleanly without LightningCSS fallback shims
    const indexCss = [...distHtml.matchAll(/href="\/upstream\/(assets\/[^"]+\.css)"/g)].map((m) => readFileSync(resolve(DIST, m[1]), "utf8")).join("\n");
    expect(indexCss).toContain("light-dark(");
    expect(indexCss).not.toContain("--lightningcss");

    const manifest = JSON.parse(readFileSync(resolve(DIST, "manifest.webmanifest"), "utf8"));
    expect(manifest).toMatchObject({
      id: "/upstream/",
      name: "Upstream",
      short_name: "Upstream",
      start_url: "/upstream/",
      scope: "/upstream/",
      display: "standalone",
      display_override: ["window-controls-overlay", "standalone"],
      launch_handler: { client_mode: ["focus-existing", "auto"] },
      background_color: canvas.dark,
      theme_color: inset.dark,
      icons: [
        { src: "pwa-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
        { src: "pwa-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
        { src: "pwa-maskable-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
      ],
    });

    const swSrc = readFileSync(resolve(DIST, "sw.js"), "utf8");
    const entries = [...swSrc.matchAll(/\{url:"([^"]+)",revision:(null|"[^"]+")\}/g)].map((m) => ({
      url: m[1],
      revision: m[2] === "null" ? null : m[2].slice(1, -1),
    }));
    const urls = entries.map((e) => e.url);
    expect(new Set(urls).size).toBe(urls.length);
    for (const req of ["index.html", "manifest.webmanifest", "favicon.svg", "pwa-192.png", "pwa-512.png", "pwa-maskable-512.png", "apple-touch-icon.png"]) {
      expect(urls).toContain(req);
    }
    for (const pat of [
      /sqlite3-.*\.wasm$/,
      /sqlite\.worker-.*\.js$/,
      /markdown-editor-.*\.js$/,
      /detail-form\.component-.*\.js$/,
      /settings-dialog\.component-.*\.js$/,
      /preview-dialog\.component-.*\.js$/,
      /engine-.*\.js$/,
    ]) {
      expect(urls.some((u) => pat.test(u))).toBe(true);
    }
    expect(urls.some((u) => u.endsWith(".sqlite3"))).toBe(false);
    for (const e of entries) {
      expect(existsSync(resolve(DIST, e.url))).toBe(true);
      expect(e.url.startsWith("assets/") ? e.revision === null : typeof e.revision === "string").toBe(true);
    }
  });

  it("executes dist/sw.js end-to-end: offline boot/WASM/lazy chunks, zero API caching, SKIP_WAITING, and differential v2 update", async () => {
    const sw = await createSwRuntime(DIST);
    const staleUpstream = `workbox-precache-v1-${ORIGIN}${BASE_PATH}`;
    const siblingRepo = `workbox-precache-v1-${ORIGIN}/other-repo/`;
    sw.store.set(staleUpstream, new Map([["https://example.invalid/old", new Response("old")]]));
    sw.store.set(siblingRepo, new Map([["https://example.invalid/sibling", new Response("keep")]]));

    await sw.dispatch("install");
    expect(sw.skipWaiting).not.toHaveBeenCalled();

    await sw.dispatch("activate");
    expect(sw.store.has(staleUpstream)).toBe(false);
    expect(sw.store.has(siblingRepo)).toBe(true);

    sw.setOffline(true);
    const distHtml = readFileSync(resolve(DIST, "index.html"), "utf8");
    for (const nav of ["/upstream/", "/upstream/?view=2&item=66&sort=updated:desc", "/upstream/index.html?view=1"]) {
      const res = await sw.dispatchFetch(`${ORIGIN}${nav}`, "navigate");
      expect(res.intercepted).toBe(true);
      expect(await res.response?.text()).toBe(distHtml);
    }
    expect((await sw.dispatchFetch(`${ORIGIN}/upstream/assets/missing.js`, "navigate")).intercepted).toBe(false);

    const assets = readdirSync(resolve(DIST, "assets"));
    const findAsset = (re: RegExp) => assets.find((f) => re.test(f))!;
    const wasmFile = findAsset(/^sqlite3-.*\.wasm$/);
    const wasmRes = await sw.dispatchFetch(`${ORIGIN}/upstream/assets/${wasmFile}`);
    expect(wasmRes.response?.headers.get("content-type")).toBe("application/wasm");
    expect((await wasmRes.response!.arrayBuffer()).byteLength).toBe(statSync(resolve(DIST, "assets", wasmFile)).size);

    for (const re of [
      /^sqlite\.worker-.*\.js$/,
      /^detail-form\.component-.*\.js$/,
      /^markdown-editor-.*\.js$/,
      /^settings-dialog\.component-.*\.js$/,
      /^preview-dialog\.component-.*\.js$/,
      /^engine-.*\.js$/,
    ]) {
      const f = findAsset(re);
      const res = await sw.dispatchFetch(`${ORIGIN}/upstream/assets/${f}`);
      expect(res.intercepted).toBe(true);
      expect((await res.response!.arrayBuffer()).byteLength).toBe(statSync(resolve(DIST, "assets", f)).size);
    }

    for (const url of [
      "https://api.github.com/graphql",
      "https://github.com/chuanqisun/upstream",
      "https://private-user-images.githubusercontent.com/1/a.png",
      `${ORIGIN}/upstream/demo/vektor.sqlite3`,
    ]) {
      expect((await sw.dispatchFetch(url)).intercepted).toBe(false);
    }
    expect(sw.allCachedUrls().some((u) => /github\.com|githubusercontent\.com|\.sqlite3$/.test(u))).toBe(false);

    sw.dispatchMessage({ type: "PING" });
    expect(sw.skipWaiting).not.toHaveBeenCalled();
    sw.dispatchMessage({ type: "SKIP_WAITING" });
    expect(sw.skipWaiting).toHaveBeenCalledTimes(1);

    const v2SwCode = readFileSync(resolve(DIST, "sw.js"), "utf8").replace(/\{url:"index\.html",revision:"[^"]+"\}/, '{url:"index.html",revision:"v2"}');
    const v2Html = distHtml.replace("<title>Upstream</title>", "<title>Upstream v2</title>");
    const swV2 = await createSwRuntime(DIST, { sharedStore: sw.store, swCodeOverride: v2SwCode, htmlOverride: v2Html });
    await swV2.dispatch("install");
    const v2Fetches = swV2.networkFetch.mock.calls.map(([i]) => (typeof i === "string" ? i : i instanceof URL ? i.href : i.url));
    expect(v2Fetches.some((u) => u.includes("index.html"))).toBe(true);
    expect(v2Fetches.some((u) => u.includes(".wasm") || u.includes("markdown-editor-"))).toBe(false);
    expect(await (await sw.dispatchFetch(`${ORIGIN}/upstream/`, "navigate")).response?.text()).toBe(distHtml);

    await swV2.dispatch("activate");
    swV2.setOffline(true);
    expect(await (await swV2.dispatchFetch(`${ORIGIN}/upstream/`, "navigate")).response?.text()).toBe(v2Html);
    expect((await swV2.dispatchFetch(`${ORIGIN}/upstream/assets/${wasmFile}`)).response?.status).toBe(200);
  });
});
