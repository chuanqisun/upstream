import { firstValueFrom, Observable } from "rxjs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createUrlParam, type UrlCodec } from "./url-param";

const flushMicrotasks = () => Promise.resolve();

const intCodec: UrlCodec<number | null> = {
  decode: (raw) => (raw && /^[1-9]\d{0,9}$/.test(raw) ? Number(raw) : null),
  encode: (v) => (v != null && Number.isSafeInteger(v) && v > 0 ? String(v) : null),
};

const tagCodec: UrlCodec<string | null> = {
  decode: (raw) => (raw && /^[a-z0-9:-]{1,32}$/.test(raw) ? raw : null),
  encode: (v) => (v && /^[a-z0-9:-]{1,32}$/.test(v) ? v : null),
};

function installMockBrowserUrl(initialSearch = "", pathname = "/upstream/") {
  const stack = [`${pathname}${initialSearch}`];
  let idx = 0;
  let writes = 0;
  let listeners = 0;
  const target = new EventTarget();
  const cur = () => new URL(stack[idx], "http://local");

  vi.stubGlobal("location", {
    get pathname() {
      return cur().pathname;
    },
    get search() {
      return cur().search;
    },
    get hash() {
      return cur().hash;
    },
  });
  vi.stubGlobal("history", {
    pushState(_s: unknown, _t: string, url: string) {
      writes += 1;
      stack.splice(idx + 1, stack.length - idx - 1, url);
      idx = stack.length - 1;
    },
    replaceState(_s: unknown, _t: string, url: string) {
      writes += 1;
      stack[idx] = url;
    },
  });
  vi.stubGlobal("window", {
    addEventListener(type: string, fn: EventListenerOrEventListenerObject) {
      if (type === "popstate") listeners += 1;
      target.addEventListener(type, fn);
    },
    removeEventListener(type: string, fn: EventListenerOrEventListenerObject) {
      if (type === "popstate") listeners -= 1;
      target.removeEventListener(type, fn);
    },
  });

  return {
    history: stack,
    get writes() {
      return writes;
    },
    get listeners() {
      return listeners;
    },
    get search() {
      return cur().search;
    },
    back() {
      if (idx > 0) {
        idx -= 1;
        target.dispatchEvent(new Event("popstate"));
      }
    },
    forward() {
      if (idx < stack.length - 1) {
        idx += 1;
        target.dispatchEvent(new Event("popstate"));
      }
    },
  };
}

describe("createUrlParam distributed RxJS primitive", () => {
  afterEach(async () => {
    await flushMicrotasks();
    vi.unstubAllGlobals();
  });

  it("cleans malformed and duplicate own keys idempotently on subscribe while preserving foreign params", async () => {
    const env = installMockBrowserUrl("?demo=true&view=2&view=5&item=BAD!");
    const view$ = createUrlParam("view", intCodec);
    const item$ = createUrlParam("item", tagCodec);

    expect(env.listeners).toBe(0);
    const subV = view$.subscribe();
    const subI = item$.subscribe();
    // Both params share a single window popstate listener
    expect(env.listeners).toBe(1);
    await flushMicrotasks();

    expect(view$.value).toBe(2);
    expect(item$.value).toBeNull();
    expect(env.search).toBe("?demo=true&view=2");
    expect(env.history).toHaveLength(1);
    subV.unsubscribe();
    expect(env.listeners).toBe(1);
    subI.unsubscribe();
    expect(env.listeners).toBe(0);

    // Re-mounting on the cleaned URL performs 0 writes (strictly idempotent)
    const writesBefore = env.writes;
    const s1 = createUrlParam("view", intCodec).subscribe();
    const s2 = createUrlParam("item", tagCodec).subscribe();
    await flushMicrotasks();
    expect(env.writes).toBe(writesBefore);
    s1.unsubscribe();
    s2.unsubscribe();
    expect(env.listeners).toBe(0);
  });

  it("coalesces independent same-tick writes, guards pre-subscribe writes, and syncs popstate", async () => {
    const env = installMockBrowserUrl("?view=2&item=10");
    const view$ = createUrlParam("view", intCodec);
    const item$ = createUrlParam("item", tagCodec);

    // Write before first subscribe must not be clobbered by mount sync before microtask flushes
    item$.replace("15");
    const s1 = view$.subscribe();
    const s2 = item$.subscribe();

    try {
      expect(view$).toBeInstanceOf(Observable);
      expect(view$.value).toBe(2);
      expect(item$.value).toBe("15");
      expect(await firstValueFrom(view$)).toBe(2);
      await flushMicrotasks();
      expect(env.search).toBe("?view=2&item=15");
      expect(env.history).toHaveLength(1);

      // Push adds 1 history entry; same-value write is a no-op
      item$.next("11");
      await flushMicrotasks();
      expect(env.search).toBe("?view=2&item=11");
      expect(env.history).toHaveLength(2);
      item$.next("11");
      await flushMicrotasks();
      expect(env.history).toHaveLength(2);

      // Replace mutates current entry without pushing
      item$.replace("12");
      await flushMicrotasks();
      expect(env.search).toBe("?view=2&item=12");
      expect(env.history).toHaveLength(2);

      // Two independent params written in the same tick coalesce automatically into ONE pushState
      view$.next(null);
      item$.next("66");
      expect(view$.value).toBeNull();
      expect(item$.value).toBe("66");
      await flushMicrotasks();
      expect(env.search).toBe("?item=66");
      expect(env.history).toEqual(["/upstream/?view=2&item=15", "/upstream/?view=2&item=12", "/upstream/?item=66"]);

      // Browser back/forward updates both independent params cleanly via the shared listener
      env.back();
      expect(view$.value).toBe(2);
      expect(item$.value).toBe("12");

      env.forward();
      expect(view$.value).toBeNull();
      expect(item$.value).toBe("66");
    } finally {
      s1.unsubscribe();
      s2.unsubscribe();
    }
    expect(env.listeners).toBe(0);
  });
});
