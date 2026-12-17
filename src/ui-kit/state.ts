import { BehaviorSubject, combineLatest, distinctUntilChanged, map, shareReplay, type Observable, type ObservedValueOf } from "rxjs";

/** Combines multiple observables via a projection, deduplicating and sharing the latest value. */
export function derive<const T extends readonly Observable<unknown>[], R>(
  sources: T,
  project: (...values: { [K in keyof T]: ObservedValueOf<T[K]> }) => R,
  equals?: (a: R, b: R) => boolean,
): Observable<R> {
  return combineLatest(sources).pipe(
    map((vals) => project(...(vals as { [K in keyof T]: ObservedValueOf<T[K]> }))),
    distinctUntilChanged(equals),
    shareReplay({ bufferSize: 1, refCount: true }),
  );
}

/** Projects a single observable, deduplicating and sharing the latest derived value. */
export function slice<T, R>(source$: Observable<T>, project: (value: T) => R, equals?: (a: R, b: R) => boolean): Observable<R> {
  return source$.pipe(map(project), distinctUntilChanged(equals), shareReplay({ bufferSize: 1, refCount: true }));
}

export interface AsyncTaskState<TResult> {
  pending: boolean;
  error: string;
  value: TResult | null;
}

export interface AsyncTask<TArgs extends unknown[], TResult> {
  readonly state$: Observable<AsyncTaskState<TResult>>;
  getState(): AsyncTaskState<TResult>;
  run(...args: TArgs): Promise<TResult | undefined>;
  clearError(): void;
  reset(value?: TResult | null): void;
}

/** Wraps an async function with reactive pending/error/value state and single or latest-wins concurrency. */
export function createAsyncTask<TArgs extends unknown[], TResult>(
  work: (...args: TArgs) => Promise<TResult>,
  opts?: { mode?: "single" | "latest"; initialValue?: TResult | null },
): AsyncTask<TArgs, TResult> {
  const mode = opts?.mode ?? "single";
  const state$ = new BehaviorSubject<AsyncTaskState<TResult>>({
    pending: false,
    error: "",
    value: opts?.initialValue ?? null,
  });
  let seq = 0;

  return {
    state$: state$.asObservable(),
    getState: () => state$.value,

    async run(...args: TArgs): Promise<TResult | undefined> {
      if (mode === "single" && state$.value.pending) return undefined;
      const mySeq = ++seq;
      state$.next({ ...state$.value, pending: true, error: "" });
      try {
        const result = await work(...args);
        if (mySeq === seq) state$.next({ pending: false, error: "", value: result });
        return result;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (mySeq === seq) state$.next({ ...state$.value, pending: false, error: message });
        return undefined;
      }
    },

    clearError(): void {
      if (state$.value.error) state$.next({ ...state$.value, error: "" });
    },

    reset(value: TResult | null = null): void {
      seq += 1;
      state$.next({ pending: false, error: "", value });
    },
  };
}
