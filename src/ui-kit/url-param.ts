import { BehaviorSubject, Observable } from "rxjs";

export type UrlWriteMode = "push" | "replace";

export interface UrlCodec<T> {
  decode(raw: string | null): T;
  encode(value: T): string | null;
  equals?(a: T, b: T): boolean;
}

export interface UrlParamSubject<T> extends Observable<T> {
  readonly value: T;
  next(value: T, mode?: UrlWriteMode): void;
  replace(value: T): void;
}

export function createUrlParam<T>(key: string, codec: UrlCodec<T>): UrlParamSubject<T> {
  const eq = codec.equals ?? Object.is;
  const initialRaw = typeof location !== "undefined" ? new URLSearchParams(location.search).get(key) : null;
  const subject$ = new BehaviorSubject<T>(codec.decode(initialRaw));

  const sync = (params: URLSearchParams) => {
    if (pendingWrites?.has(key)) return;
    const all = params.getAll(key);
    const raw = all[0] ?? null;
    const next = codec.decode(raw);
    if (!eq(subject$.value, next)) subject$.next(next);
    const encoded = codec.encode(next);
    if (raw !== encoded || all.length > 1) scheduleUrlWrite(key, encoded, "replace");
  };

  const write = (value: T, mode: UrlWriteMode) => {
    if (eq(subject$.value, value)) return;
    subject$.next(value);
    scheduleUrlWrite(key, codec.encode(value), mode);
  };

  return new UrlParamObservable(subject$, write, sync);
}

// Microtask-coalesced URL write queue: independent params written in the same tick
// merge into a single history write without central registries or batch() locks.
let pendingWrites: Map<string, string | null> | null = null;
let pendingMode: UrlWriteMode = "replace";

// Single shared popstate dispatcher refcounted across all subscribed URL params.
const popListeners = new Set<(params: URLSearchParams) => void>();

function onGlobalPopState(): void {
  if (typeof location === "undefined") return;
  const params = new URLSearchParams(location.search);
  for (const fn of [...popListeners]) fn(params);
}

function attachPopListener(fn: (params: URLSearchParams) => void): void {
  if (typeof location !== "undefined") fn(new URLSearchParams(location.search));
  if (typeof window === "undefined") return;
  if (popListeners.size === 0) window.addEventListener("popstate", onGlobalPopState);
  popListeners.add(fn);
}

function detachPopListener(fn: (params: URLSearchParams) => void): void {
  if (!popListeners.delete(fn)) return;
  if (popListeners.size === 0 && typeof window !== "undefined") window.removeEventListener("popstate", onGlobalPopState);
}

function flushUrlWrites(): void {
  const writes = pendingWrites;
  const mode = pendingMode;
  pendingWrites = null;
  pendingMode = "replace";
  if (!writes || typeof window === "undefined") return;

  const params = new URLSearchParams(location.search);
  for (const [k, v] of writes) {
    if (v == null || v === "") params.delete(k);
    else params.set(k, v);
  }
  const qs = params.toString();
  const next = qs ? `${location.pathname}?${qs}${location.hash}` : `${location.pathname}${location.hash}`;
  if (next === `${location.pathname}${location.search}${location.hash}`) return;

  try {
    history[mode === "push" ? "pushState" : "replaceState"](null, "", next);
  } catch {
    // Ignore SecurityError if a browser aggressively throttles history writes
  }
}

function scheduleUrlWrite(key: string, value: string | null, mode: UrlWriteMode): void {
  if (typeof window === "undefined") return;
  if (!pendingWrites) {
    pendingWrites = new Map();
    pendingMode = mode;
    queueMicrotask(flushUrlWrites);
  } else if (mode === "push") {
    pendingMode = "push";
  }
  pendingWrites.set(key, value);
}

class UrlParamObservable<T> extends Observable<T> implements UrlParamSubject<T> {
  private readonly subject$: BehaviorSubject<T>;
  private readonly write: (value: T, mode: UrlWriteMode) => void;

  constructor(subject$: BehaviorSubject<T>, write: (value: T, mode: UrlWriteMode) => void, sync: (params: URLSearchParams) => void) {
    let refs = 0;
    super((subscriber) => {
      if (refs++ === 0) attachPopListener(sync);
      const sub = subject$.subscribe(subscriber);
      return () => {
        sub.unsubscribe();
        if (--refs === 0) detachPopListener(sync);
      };
    });
    this.subject$ = subject$;
    this.write = write;
  }

  get value(): T {
    return this.subject$.value;
  }

  next(value: T, mode: UrlWriteMode = "push"): void {
    this.write(value, mode);
  }

  replace(value: T): void {
    this.write(value, "replace");
  }
}
