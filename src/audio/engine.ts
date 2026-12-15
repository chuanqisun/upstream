/*
 * Lazy-loaded SFX engine: DOM delegation + Web Audio DSP ("Upstream Signature" — Cmaj9 crystal, oiled brass, velvet sub).
 * Loaded on demand only when SFX is enabled; 0 kB audio files; 0% idle audio-thread CPU.
 */

import type { ResizeEventDetail, SfxClickPhase, SfxCue } from "./sfx";

type ResizePhase = "grab" | "tick" | "home" | "edge" | "release";

interface AudioBus {
  ctx: AudioContext;
  dryIn: AudioNode;
  chamberSend: GainNode;
  hallSend: GainNode;
  satCurveSub: Float32Array<ArrayBuffer>;
  pinkBuf: AudioBuffer;
}

interface ScrollTrack {
  y: number;
  x: number;
  at: number;
  accum: number;
  lastStepAt: number;
  edgeY: "top" | "bottom" | null;
  edgeX: "top" | "bottom" | null;
}

interface SubOpts {
  fStart: number;
  fEnd: number;
  dur: number;
  amp: number;
  delay?: number;
  attack?: number;
  sat?: boolean;
  chamber?: number;
  hall?: number;
}

interface AirOpts {
  type?: BiquadFilterType;
  fStart: number;
  fEnd?: number;
  q?: number;
  amp: number;
  attack?: number;
  dur: number;
  delay?: number;
  chamber?: number;
  hall?: number;
}

interface GlassOpts {
  freq: number;
  endFreq?: number;
  amp?: number;
  attack?: number;
  decay?: number;
  delay?: number;
  detuneCents?: number;
  subOctaveAmp?: number;
  shimmerAmp?: number;
  pan?: number;
  chamber?: number;
  hall?: number;
}

const HOVER_COOLDOWN_MS = 80;
const HOVER_SCROLL_SUPPRESS_MS = 160;
const FOCUS_COOLDOWN_MS = 55;
const FOCUS_TRANSITION_SUPPRESS_MS = 30;
const SCROLL_STEP_PX = 36;
const SCROLL_MIN_MS = 32;
const SCROLL_EDGE_RESET_PX = 16;
const RESIZE_TICK_PX = 16;
const RESIZE_TICK_MIN_MS = 22;
const WAKE_COOLDOWN_MS = 400;

const HOVER_SELECTOR = "button:not(:disabled),a[href],tbody tr[data-local-id],summary,.filter-opt,.qm-opt,select:not(:disabled),.divider";
const CLICK_SELECTOR = "button:not(:disabled),a[href],tbody tr[data-local-id]";
const DECLARATIVE_CUES: ReadonlySet<string> = new Set<SfxCue>(["open", "close", "save", "toggle_on", "toggle_off", "nav", "sync", "error"]);
const TRANSITION_CUES: ReadonlySet<SfxCue> = new Set(["nav", "click", "open", "close", "save", "wake"]);

let bus: AudioBus | null = null;
let unlocked = false;
let docAc: AbortController | null = null;
const shadowAcs = new Map<ShadowRoot, AbortController>();

let lastHoverAt = 0;
let lastFocusAt = -Infinity;
let lastTransitionAt = -Infinity;
let lastScrollAt = 0;
let scrollArmedUntil = 0;
let draggingScrollbarEl: HTMLElement | null = null;
let hoveredEl: Element | null = null;
let lastPointerX = -1;
let lastPointerY = -1;
const scrollTracks = new WeakMap<HTMLElement, ScrollTrack>();

const resizeTrack = {
  lastX: 0,
  lastAt: 0,
  accum: 0,
  lastTickAt: 0,
  edgeLock: null as "start" | "end" | null,
};

// =========================================================================
// Lifecycle & DOM Event Delegation
// =========================================================================

export function activate(doc: Document | null, shadows: ReadonlySet<ShadowRoot>, isUnlocked: boolean): void {
  if (isUnlocked) unlocked = true;
  if (doc && !docAc) attachDoc(doc);
  for (const s of shadows) bindShadow(s);
}

export function deactivate(): void {
  docAc?.abort();
  docAc = null;
  for (const ac of shadowAcs.values()) ac.abort();
  shadowAcs.clear();
  draggingScrollbarEl = null;
  hoveredEl = null;
  lastFocusAt = -Infinity;
  lastTransitionAt = -Infinity;
  if (idleSuspendTimer) {
    clearTimeout(idleSuspendTimer);
    idleSuspendTimer = null;
  }
  if (bus && bus.ctx.state === "running") {
    void bus.ctx.suspend().catch(() => {});
  }
}

export function bindShadow(shadow: ShadowRoot): void {
  if (shadowAcs.has(shadow)) return;
  const ac = new AbortController();
  shadowAcs.set(shadow, ac);
  shadow.addEventListener("pointerover", (e) => handlePointerOver(e as PointerEvent), { capture: true, signal: ac.signal });
  shadow.addEventListener("scroll", (e) => e.target instanceof HTMLElement && handleScrollElement(e.target), {
    capture: true,
    passive: true,
    signal: ac.signal,
  });
}

export function unbindShadow(shadow: ShadowRoot): void {
  shadowAcs.get(shadow)?.abort();
  shadowAcs.delete(shadow);
}

function attachDoc(doc: Document): void {
  const ac = new AbortController();
  docAc = ac;
  const cap = { capture: true, signal: ac.signal };
  const passiveCap = { capture: true, passive: true, signal: ac.signal };
  let pressedEl: Element | null = null;

  const unlock = () => {
    unlocked = true;
    if (bus?.ctx.state === "suspended") void bus.ctx.resume().catch(() => {});
  };

  const armUserScroll = (ms = 900) => {
    const until = performance.now() + ms;
    if (until > scrollArmedUntil) scrollArmedUntil = until;
  };

  doc.addEventListener("pointerover", handlePointerOver, cap);
  doc.documentElement.addEventListener("pointerleave", () => (hoveredEl = null), { signal: ac.signal });
  doc.addEventListener(
    "pointerdown",
    (e: PointerEvent) => {
      unlock();
      if (e.button !== 0) return;

      const rawTarget = e.composedPath()[0];
      if (
        rawTarget instanceof HTMLElement &&
        ((rawTarget.scrollHeight > rawTarget.clientHeight && e.offsetX >= rawTarget.clientWidth) ||
          (rawTarget.scrollWidth > rawTarget.clientWidth && e.offsetY >= rawTarget.clientHeight))
      ) {
        draggingScrollbarEl = rawTarget;
        armUserScroll(900);
      }

      const el = findMatchingElement(e.composedPath(), CLICK_SELECTOR);
      if (!el || el.getAttribute("data-sfx")) {
        pressedEl = null;
        return;
      }
      pressedEl = el;
      playSfx("click", "press");
    },
    cap,
  );
  doc.addEventListener(
    "pointerup",
    (e: PointerEvent) => {
      draggingScrollbarEl = null;
      if (!pressedEl) return;
      const target = pressedEl;
      pressedEl = null;
      if (e.composedPath().includes(target)) playSfx("click", "release");
    },
    cap,
  );
  doc.addEventListener(
    "pointercancel",
    () => {
      draggingScrollbarEl = null;
      pressedEl = null;
    },
    cap,
  );
  doc.addEventListener("wheel", () => armUserScroll(900), passiveCap);
  doc.addEventListener("touchmove", () => armUserScroll(900), passiveCap);
  doc.addEventListener(
    "scroll",
    (e: Event) => {
      const el = e.target === doc ? doc.scrollingElement : e.target;
      if (el instanceof HTMLElement) handleScrollElement(el);
    },
    passiveCap,
  );
  doc.addEventListener(
    "click",
    (e: MouseEvent) => {
      unlock();
      const el = findMatchingElement(e.composedPath(), `${CLICK_SELECTOR},summary`);
      if (!el) return;
      const attr = el.getAttribute("data-sfx");
      if (attr === "none") return;
      if (attr && DECLARATIVE_CUES.has(attr)) {
        playSfx(attr as SfxCue);
        return;
      }
      if (el.tagName === "SUMMARY" && el.parentElement instanceof HTMLDetailsElement) {
        playSfx(el.parentElement.open ? "toggle_off" : "toggle_on");
      }
    },
    cap,
  );
  doc.addEventListener(
    "change",
    (e: Event) => {
      unlock();
      const t = e.target;
      if (!(t instanceof HTMLElement) || t.getAttribute("data-sfx") === "none") return;
      if (t instanceof HTMLInputElement && t.type === "checkbox") playSfx(t.checked ? "toggle_on" : "toggle_off");
      else if (t instanceof HTMLSelectElement) playSfx("click", "tap");
    },
    cap,
  );
  doc.addEventListener(
    "keydown",
    (e: KeyboardEvent) => {
      unlock();
      if (e.key === "PageUp" || e.key === "PageDown" || e.key === "Home" || e.key === "End") {
        const t = e.target as HTMLElement | null;
        if (!t || (!["INPUT", "TEXTAREA", "SELECT"].includes(t.tagName) && !t.isContentEditable)) armUserScroll(450);
        return;
      }
      if (e.repeat || (e.key !== "Enter" && e.key !== " ")) return;
      const el = findMatchingElement(e.composedPath(), "button:not(:disabled),a[href]");
      if (!el || el.getAttribute("data-sfx")) return;
      if (e.key === " " && el.tagName !== "BUTTON") return;
      playSfx("click", "tap");
    },
    cap,
  );
  doc.addEventListener(
    "toggle",
    (e: Event) => {
      const el = e.target;
      if (!(el instanceof HTMLElement) || !el.hasAttribute("popover") || el.getAttribute("data-sfx") === "none") return;
      const next = (e as ToggleEvent).newState;
      if (next === "open") playSfx("open");
      else if (next === "closed") playSfx("close");
    },
    cap,
  );
  doc.addEventListener(
    "focusin",
    (e: FocusEvent) => {
      const el = e.composedPath()[0];
      if (!(el instanceof Element) || !el.matches(":focus-visible")) return;
      const editorHost = el.closest("up-markdown-editor");
      if (editorHost && e.relatedTarget instanceof Element && e.relatedTarget.closest("up-markdown-editor") === editorHost) return;
      queueMicrotask(() => {
        if (!ac.signal.aborted && performance.now() - lastTransitionAt >= FOCUS_TRANSITION_SUPPRESS_MS) playSfx("focus");
      });
    },
    cap,
  );
  doc.addEventListener("up-resize", (e: Event) => handleResizeEvent((e as CustomEvent<ResizeEventDetail>).detail), cap);

  let wasHidden = doc.visibilityState === "hidden";
  let lastWakeAt = -Infinity;
  doc.addEventListener(
    "visibilitychange",
    () => {
      if (doc.visibilityState === "hidden") {
        wasHidden = true;
        hoveredEl = null;
        draggingScrollbarEl = null;
        return;
      }
      if (doc.visibilityState !== "visible" || !wasHidden) return;
      wasHidden = false;
      if (!unlocked) return;
      const now = performance.now();
      if (now - lastWakeAt < WAKE_COOLDOWN_MS) return;
      lastWakeAt = now;
      lastTransitionAt = now;

      const a = ensureAudio();
      if (!a) return;
      if (a.ctx.state === "running") {
        playSfx("wake");
      } else {
        void a.ctx
          .resume()
          .then(() => {
            if (!ac.signal.aborted && doc.visibilityState === "visible") playSfx("wake");
          })
          .catch(() => {});
      }
    },
    { signal: ac.signal },
  );
}

function handlePointerOver(e: PointerEvent): void {
  if (e.pointerType === "touch") return;
  const moved = Math.abs(e.clientX - lastPointerX) >= 1 || Math.abs(e.clientY - lastPointerY) >= 1;
  lastPointerX = e.clientX;
  lastPointerY = e.clientY;
  const el = findMatchingElement(e.composedPath(), HOVER_SELECTOR);
  if (el === hoveredEl) return;
  hoveredEl = el;
  if (!moved || performance.now() - lastScrollAt < HOVER_SCROLL_SUPPRESS_MS) return;
  if (el && el.getAttribute("data-sfx-hover") !== "none") playSfx("hover");
}

function handleScrollElement(el: HTMLElement): void {
  if (!unlocked) return;
  if (el instanceof HTMLInputElement || el instanceof HTMLSelectElement || el.getAttribute("data-sfx-scroll") === "none") return;

  const now = performance.now();
  const y = el.scrollTop;
  const x = el.scrollLeft;

  let tr = scrollTracks.get(el);
  if (!tr) {
    tr = { y: 0, x: 0, at: now - 16, accum: 0, lastStepAt: 0, edgeY: "top", edgeX: "top" };
    scrollTracks.set(el, tr);
  }

  const dy = y - tr.y;
  const dx = x - tr.x;
  const dt = Math.max(8, now - tr.at);
  tr.y = y;
  tr.x = x;
  tr.at = now;
  if (Math.abs(dy) >= 0.5 || Math.abs(dx) >= 0.5) lastScrollAt = now;

  // Ignore programmatic scroll jumps (sort reset, scrollIntoView on j/k nav)
  if (now > scrollArmedUntil && el !== draggingScrollbarEl) {
    tr.accum = 0;
    return;
  }
  if (dt < 140) scrollArmedUntil = Math.max(scrollArmedUntil, now + 220);

  const useY = Math.abs(dy) >= Math.abs(dx);
  const delta = useY ? dy : dx;
  if (Math.abs(delta) < 0.5) return;

  const pos = useY ? y : x;
  const max = useY ? el.scrollHeight - el.clientHeight : el.scrollWidth - el.clientWidth;
  if (max <= 4) return;

  const dir: 1 | -1 = delta > 0 ? 1 : -1;
  const speedNorm = Math.min(1, Math.abs(delta) / dt / 2.2);
  const edgeKey = useY ? "edgeY" : "edgeX";

  if (pos > SCROLL_EDGE_RESET_PX && pos < max - SCROLL_EDGE_RESET_PX) tr[edgeKey] = null;

  if (pos <= 1 && dir < 0 && tr[edgeKey] !== "top") {
    tr[edgeKey] = "top";
    tr.accum = 0;
    playEdgeStop("top", 0.8 + speedNorm * 0.35);
    return;
  }
  if (pos >= max - 1 && dir > 0 && tr[edgeKey] !== "bottom") {
    tr[edgeKey] = "bottom";
    tr.accum = 0;
    playEdgeStop("bottom", 0.8 + speedNorm * 0.35);
    return;
  }

  if (Math.sign(tr.accum) !== 0 && Math.sign(tr.accum) !== dir) tr.accum = 0;
  tr.accum += delta;
  if (Math.abs(tr.accum) >= SCROLL_STEP_PX && now - tr.lastStepAt >= SCROLL_MIN_MS) {
    tr.accum %= SCROLL_STEP_PX;
    tr.lastStepAt = now;
    playScrollStep(speedNorm, dir);
  }
}

function handleResizeEvent(ev: ResizeEventDetail | undefined): void {
  if (!ev || !unlocked) return;
  if (ev.kind === "nav") return playSfx("nav");
  if (ev.kind === "home" || ev.kind === "release") return playResize(ev.kind);

  const now = performance.now();
  if (ev.kind === "grab") {
    resizeTrack.lastX = ev.x;
    resizeTrack.lastAt = now;
    resizeTrack.accum = 0;
    resizeTrack.edgeLock = ev.pct <= 0.1 ? "start" : ev.pct >= 99.9 ? "end" : null;
    playResize("grab");
    return;
  }

  const dx = ev.x - resizeTrack.lastX;
  const dt = Math.max(8, now - resizeTrack.lastAt);
  resizeTrack.lastX = ev.x;
  resizeTrack.lastAt = now;

  const dir: 1 | -1 = dx >= 0 ? 1 : -1;
  const speedNorm = Math.min(1, Math.abs(dx) / dt / 1.8);

  if (((ev.prevPct < ev.home && ev.pct >= ev.home) || (ev.prevPct > ev.home && ev.pct <= ev.home)) && Math.abs(ev.prevPct - ev.pct) > 0.15) {
    playResize("home");
  }

  if (ev.pct > 2 && ev.pct < 98) resizeTrack.edgeLock = null;
  if (ev.pct <= 0.1 && dir < 0 && resizeTrack.edgeLock !== "start") {
    resizeTrack.edgeLock = "start";
    resizeTrack.accum = 0;
    playResize("edge", speedNorm, -1);
  } else if (ev.pct >= 99.9 && dir > 0 && resizeTrack.edgeLock !== "end") {
    resizeTrack.edgeLock = "end";
    resizeTrack.accum = 0;
    playResize("edge", speedNorm, 1);
  } else if (ev.changed && Math.abs(dx) >= 0.4) {
    if (Math.sign(resizeTrack.accum) !== 0 && Math.sign(resizeTrack.accum) !== dir) resizeTrack.accum = 0;
    resizeTrack.accum += dx;
    if (Math.abs(resizeTrack.accum) >= RESIZE_TICK_PX && now - resizeTrack.lastTickAt >= RESIZE_TICK_MIN_MS) {
      resizeTrack.accum %= RESIZE_TICK_PX;
      resizeTrack.lastTickAt = now;
      playResize("tick", speedNorm, dir, ev.pct / 100);
    }
  }
}

function findMatchingElement(path: EventTarget[], selector: string): Element | null {
  for (const node of path) {
    if (node instanceof Element && node.matches(selector)) return node;
  }
  return null;
}

// =========================================================================
// Acoustic Recipes (Option 07 · Upstream Signature)
// =========================================================================

export function playSfx(cue: SfxCue, phase?: SfxClickPhase): void {
  if (TRANSITION_CUES.has(cue)) lastTransitionAt = performance.now();
  if (!unlocked && (cue === "hover" || cue === "focus" || cue === "sync" || cue === "error" || cue === "wake")) return;
  if (cue === "hover") {
    const now = performance.now();
    if (now - lastHoverAt < HOVER_COOLDOWN_MS) return;
    lastHoverAt = now;
  } else if (cue === "focus") {
    const now = performance.now();
    if (now - lastFocusAt < FOCUS_COOLDOWN_MS) return;
    lastFocusAt = now;
  }
  const a = ensureAudio();
  if (!a) return;

  switch (cue) {
    case "hover":
      // Machined Titanium Pin — razor-dry Cmaj9 upper harmonics, zero bass, zero reverb
      playModal(
        a,
        [
          [2637.02, 0.017, 0.0048],
          [3951.07, 0.01, 0.0035],
        ],
        { pitchVar: 0.01, chamber: 0 },
      );
      playAir(a, { fStart: 3200, q: 3.0, amp: 0.022, attack: 0.0007, dur: 0.003, chamber: 0 });
      return;

    case "focus":
      // Unified Micro-Tap — crisp dry Cmaj9 detent for every :focus-visible
      playSub(a, { fStart: 146.83, fEnd: 110.0, dur: 0.014, amp: 0.05, attack: 0.0015, sat: false, chamber: 0.02 });
      playAir(a, { fStart: 2400, q: 2.8, amp: 0.024, attack: 0.0008, dur: 0.0035, chamber: 0.02 });
      playModal(a, [[783.99, 0.022, 0.011]], { pitchVar: 0.01, chamber: 0.03 });
      return;

    case "nav":
      playSub(a, { fStart: 146.83, fEnd: 98.0, dur: 0.03, amp: 0.16, sat: false, chamber: 0.1 });
      playAir(a, { fStart: 2050, q: 2.4, amp: 0.026, dur: 0.005, chamber: 0.1 });
      playGlass(a, { freq: 587.33, amp: 0.11, attack: 0.003, decay: 0.062, detuneCents: 3.5, subOctaveAmp: 0.36, shimmerAmp: 0.07, chamber: 0.14, hall: 0.1 });
      return;

    case "click": {
      const press = () => {
        playSub(a, { fStart: 130.81, fEnd: 65.41, dur: 0.072, amp: 0.29, chamber: 0.16, hall: 0.08 });
        playGlass(a, {
          freq: 523.25,
          amp: 0.165,
          attack: 0.003,
          decay: 0.115,
          detuneCents: 3.8,
          subOctaveAmp: 0.4,
          shimmerAmp: 0.11,
          chamber: 0.18,
          hall: 0.16,
        });
        playAir(a, { fStart: 2050, q: 2.1, amp: 0.068, dur: 0.008, chamber: 0.15 });
      };
      const release = (delay = 0) =>
        playGlass(a, {
          freq: 783.99,
          amp: 0.085,
          attack: 0.003,
          decay: 0.065,
          delay,
          detuneCents: 3.0,
          subOctaveAmp: 0.15,
          shimmerAmp: 0.09,
          chamber: 0.14,
          hall: 0.12,
        });
      if (phase === "press") return press();
      if (phase === "release") return release(0);
      press();
      release(0.054);
      return;
    }

    case "toggle_on":
      playSub(a, { fStart: 130.81, fEnd: 65.41, dur: 0.06, amp: 0.28, chamber: 0.18, hall: 0.06 });
      playAir(a, { fStart: 2250, q: 2.2, amp: 0.095, dur: 0.008, chamber: 0.18 });
      playGlass(a, {
        freq: 440.0,
        amp: 0.135,
        attack: 0.004,
        decay: 0.34,
        delay: 0.011,
        detuneCents: 3.8,
        subOctaveAmp: 0.4,
        shimmerAmp: 0.14,
        chamber: 0.2,
        hall: 0.26,
      });
      return;

    case "toggle_off":
      playSub(a, { fStart: 98.0, fEnd: 52.0, dur: 0.072, amp: 0.29, chamber: 0.18, hall: 0.05 });
      playAir(a, { fStart: 1700, q: 2.0, amp: 0.08, dur: 0.009, chamber: 0.16 });
      playGlass(a, {
        freq: 329.63,
        amp: 0.12,
        attack: 0.004,
        decay: 0.25,
        delay: 0.011,
        detuneCents: 3.5,
        subOctaveAmp: 0.42,
        shimmerAmp: 0.07,
        chamber: 0.18,
        hall: 0.18,
      });
      return;

    case "open":
      playAir(a, { fStart: 480, fEnd: 1750, q: 1.5, amp: 0.075, attack: 0.028, dur: 0.082, chamber: 0.14, hall: 0.28 });
      playSub(a, { fStart: 98.0, fEnd: 65.41, dur: 0.15, amp: 0.24, delay: 0.014, chamber: 0.14, hall: 0.16 });
      playChord(a, [
        { freq: 261.63, amp: 0.13, attack: 0.02, decay: 0.52, delay: 0.014, subOctaveAmp: 0.4, pan: -0.18, chamber: 0.16, hall: 0.42 },
        { freq: 392.0, amp: 0.12, attack: 0.026, decay: 0.58, delay: 0.042, subOctaveAmp: 0.2, pan: 0.1, chamber: 0.16, hall: 0.46 },
        { freq: 587.33, amp: 0.1, attack: 0.032, decay: 0.68, delay: 0.074, subOctaveAmp: 0, shimmerAmp: 0.14, pan: 0.22, chamber: 0.16, hall: 0.52 },
      ]);
      return;

    case "close":
      playAir(a, { type: "lowpass", fStart: 980, fEnd: 180, amp: 0.09, attack: 0.007, dur: 0.088, chamber: 0.16, hall: 0.2 });
      playSub(a, { fStart: 84, fEnd: 44, dur: 0.13, amp: 0.3, delay: 0.014, chamber: 0.16, hall: 0.14 });
      playGlass(a, {
        freq: 293.66,
        endFreq: 261.63,
        amp: 0.072,
        attack: 0.008,
        decay: 0.19,
        delay: 0.012,
        subOctaveAmp: 0.3,
        shimmerAmp: 0.03,
        chamber: 0.14,
        hall: 0.22,
      });
      return;

    case "save":
      playSub(a, { fStart: 108, fEnd: 55, dur: 0.125, amp: 0.32, chamber: 0.18, hall: 0.14 });
      playAir(a, { fStart: 2100, q: 2.1, amp: 0.06, dur: 0.007, chamber: 0.16 });
      playChord(a, [
        { freq: 523.25, amp: 0.15, attack: 0.005, decay: 0.46, subOctaveAmp: 0.4, pan: -0.14, chamber: 0.18, hall: 0.44 },
        { freq: 783.99, amp: 0.135, attack: 0.012, decay: 0.58, delay: 0.048, subOctaveAmp: 0.2, shimmerAmp: 0.14, pan: 0.16, chamber: 0.18, hall: 0.5 },
        { freq: 987.77, amp: 0.095, attack: 0.018, decay: 0.68, delay: 0.092, subOctaveAmp: 0, shimmerAmp: 0.12, pan: 0, chamber: 0.18, hall: 0.56 },
      ]);
      return;

    case "sync":
      playSub(a, { fStart: 65.41, fEnd: 65.41, dur: 0.62, amp: 0.26, attack: 0.045, chamber: 0.14, hall: 0.26 });
      playChord(a, [
        { freq: 392.0, amp: 0.115, attack: 0.028, decay: 0.72, delay: 0, subOctaveAmp: 0.34, pan: -0.24, chamber: 0.18, hall: 0.52 },
        { freq: 493.88, amp: 0.11, attack: 0.032, decay: 0.8, delay: 0.078, subOctaveAmp: 0.2, pan: -0.05, chamber: 0.18, hall: 0.56 },
        { freq: 587.33, amp: 0.11, attack: 0.036, decay: 0.88, delay: 0.156, subOctaveAmp: 0.14, pan: 0.12, chamber: 0.18, hall: 0.6 },
        { freq: 783.99, amp: 0.1, attack: 0.044, decay: 1.05, delay: 0.24, subOctaveAmp: 0, shimmerAmp: 0.15, pan: 0.26, chamber: 0.18, hall: 0.66 },
      ]);
      return;

    case "error":
      for (const [delay, f, gf] of [
        [0, 155.56, 311.13],
        [0.098, 146.83, 293.66],
      ] as const) {
        playSub(a, { fStart: f, fEnd: f * 0.52, dur: 0.075, amp: 0.32, delay, chamber: 0.2, hall: 0.1 });
        playModal(
          a,
          [
            [f * 4.2, 0.068, 0.022],
            [f * 2.0, 0.09, 0.038],
          ],
          { delay, chamber: 0.2, hall: 0.08 },
        );
        playGlass(a, { freq: gf, amp: 0.062, attack: 0.004, decay: 0.075, delay, subOctaveAmp: 0, shimmerAmp: 0, chamber: 0.16, hall: 0.12 });
        playAir(a, { fStart: 1250, q: 1.8, amp: 0.075, dur: 0.01, delay, chamber: 0.18 });
      }
      return;

    case "wake":
      // Velvet Presence — gentle rising silk breath + clean E2->C2 pillow + soft Cmaj9 E4->B4 bloom
      playAir(a, { fStart: 620, fEnd: 1550, q: 1.4, amp: 0.036, attack: 0.022, dur: 0.072, chamber: 0.12, hall: 0.24 });
      playSub(a, { fStart: 82.41, fEnd: 65.41, dur: 0.11, amp: 0.14, attack: 0.014, sat: false, chamber: 0.12, hall: 0.14 });
      playChord(a, [
        { freq: 329.63, amp: 0.072, attack: 0.018, decay: 0.32, delay: 0.01, subOctaveAmp: 0.22, pan: -0.14, chamber: 0.14, hall: 0.36 },
        { freq: 493.88, amp: 0.068, attack: 0.024, decay: 0.42, delay: 0.052, subOctaveAmp: 0.1, shimmerAmp: 0.1, pan: 0.16, chamber: 0.14, hall: 0.44 },
      ]);
      return;
  }
}

// Anodized Knurled Wheel — zero-pitch dry ribbed micro-grain
function playScrollStep(speedNorm: number, dir: 1 | -1): void {
  const a = ensureAudio();
  if (!a) return;
  const p = (1 + speedNorm * 0.12) * (dir < 0 ? 1.05 : 1);
  const g = 0.72 + speedNorm * 0.42;
  playAir(a, { fStart: 1250 * p, fEnd: 1600 * p, q: 2.0, amp: 0.03 * g, attack: 0.001, dur: 0.006, chamber: 0.02 });
  playSub(a, { fStart: 118 * p, fEnd: 78, dur: 0.011, amp: 0.036 * g, attack: 0.001, sat: false, chamber: 0.01 });
}

// Velvet Magnetic End-Stop Cushion (G4 top / C4 bottom)
function playEdgeStop(edge: "top" | "bottom", intensity: number): void {
  const a = ensureAudio();
  if (!a) return;
  const g = Math.max(0.55, Math.min(1.15, intensity));
  const top = edge === "top";
  playSub(a, { fStart: top ? 86 : 78, fEnd: top ? 46 : 42, dur: 0.085, amp: 0.16 * g, attack: 0.005, chamber: 0.12, hall: 0.1 });
  playAir(a, { type: "lowpass", fStart: top ? 760 : 580, fEnd: 190, q: 1.1, amp: 0.042 * g, attack: 0.006, dur: 0.055, chamber: 0.1, hall: 0.08 });
  playGlass(a, {
    freq: top ? 392.0 : 261.63,
    amp: 0.034 * g,
    attack: 0.008,
    decay: 0.13,
    detuneCents: 2.5,
    subOctaveAmp: 0.2,
    shimmerAmp: 0,
    chamber: 0.12,
    hall: 0.14,
  });
}

// Magnetic Vernier Track — zero-hiss panel resize acoustics
function playResize(phase: ResizePhase, speedNorm = 0, dir: 1 | -1 = 1, pctNorm = 0.56): void {
  const a = ensureAudio();
  if (!a) return;
  if (phase === "grab") {
    playAir(a, { fStart: 2200, q: 2.4, amp: 0.045, attack: 0.001, dur: 0.0045, chamber: 0.06 });
    playSub(a, { fStart: 130.81, fEnd: 92.0, dur: 0.028, amp: 0.14, attack: 0.0015, sat: false, chamber: 0.06 });
  } else if (phase === "tick") {
    const p = (0.94 + pctNorm * 0.16 + speedNorm * 0.1) * (dir > 0 ? 1.03 : 0.98);
    const g = 0.65 + speedNorm * 0.45;
    playAir(a, { fStart: 2650 * p, fEnd: 3100 * p, q: 3.1, amp: 0.02 * g, attack: 0.0007, dur: 0.0032, chamber: 0 });
    playModal(a, [[1567.98 * p, 0.009 * g, 0.0045]], { pitchVar: 0.008, chamber: 0 });
  } else if (phase === "home") {
    playAir(a, { fStart: 2150, q: 2.5, amp: 0.042, attack: 0.001, dur: 0.004, chamber: 0.05 });
    playModal(
      a,
      [
        [392.0, 0.048, 0.024],
        [783.99, 0.024, 0.016],
      ],
      { pitchVar: 0.008, chamber: 0.08, hall: 0.03 },
    );
    playSub(a, { fStart: 130.81, fEnd: 82.41, dur: 0.022, amp: 0.11, attack: 0.001, sat: false, chamber: 0.05 });
  } else if (phase === "edge") {
    playEdgeStop(dir < 0 ? "top" : "bottom", 0.8 + speedNorm * 0.3);
  } else {
    playSub(a, { fStart: 108, fEnd: 65.41, dur: 0.032, amp: 0.13, attack: 0.0015, sat: false, chamber: 0.08, hall: 0.03 });
    playGlass(a, { freq: 783.99, amp: 0.045, attack: 0.002, decay: 0.042, detuneCents: 2.5, subOctaveAmp: 0.12, shimmerAmp: 0.05, chamber: 0.08, hall: 0.04 });
  }
}

// =========================================================================
// Mastering Bus & Synthesis Primitives
// =========================================================================

let idleSuspendTimer: ReturnType<typeof setTimeout> | null = null;
const AUDIO_IDLE_SUSPEND_MS = 4000;

function scheduleIdleSuspend(): void {
  if (idleSuspendTimer) clearTimeout(idleSuspendTimer);
  idleSuspendTimer = setTimeout(() => {
    idleSuspendTimer = null;
    if (bus && bus.ctx.state === "running") {
      void bus.ctx.suspend().catch(() => {});
    }
  }, AUDIO_IDLE_SUSPEND_MS);
}

const jitter = (amt: number): number => 1 + (Math.random() * 2 - 1) * amt;

function ensureAudio(): AudioBus | null {
  if (!bus) {
    const AudioCtx = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return null;
    const ctx = new AudioCtx();

    const chamberSend = ctx.createGain();
    chamberSend.gain.value = 0.34;
    const chamberConv = ctx.createConvolver();
    chamberConv.buffer = buildChamberIR(ctx);

    const hallSend = ctx.createGain();
    hallSend.gain.value = 0.48;
    const hallConv = ctx.createConvolver();
    hallConv.buffer = buildHallIR(ctx);

    const revHp = biquad(ctx, "highpass", 115);
    chamberSend.connect(chamberConv).connect(revHp);
    hallSend.connect(hallConv).connect(revHp);

    // Mastering chain: 28Hz subsonic HP -> 108Hz +4.5dB bass shelf -> 5.8kHz -3.8dB silk -> glue comp
    const subHp = biquad(ctx, "highpass", 28, 0.7);
    const bassShelf = biquad(ctx, "lowshelf", 108, undefined, 4.5);
    const silkShelf = biquad(ctx, "highshelf", 5800, undefined, -3.8);
    const glue = ctx.createDynamicsCompressor();
    glue.threshold.value = -9;
    glue.knee.value = 14;
    glue.ratio.value = 3.5;
    glue.attack.value = 0.004;
    glue.release.value = 0.16;

    revHp.connect(subHp);
    subHp.connect(bassShelf).connect(silkShelf).connect(glue).connect(ctx.destination);

    bus = { ctx, dryIn: subHp, chamberSend, hallSend, satCurveSub: makeSaturationCurve(2.1, 0.12), pinkBuf: buildPinkNoiseBuffer(ctx, 1.2) };
  }
  if (bus.ctx.state === "suspended") void bus.ctx.resume().catch(() => {});
  scheduleIdleSuspend();
  return bus;
}

function biquad(ctx: AudioContext, type: BiquadFilterType, freq: number, q?: number, gain?: number): BiquadFilterNode {
  const f = ctx.createBiquadFilter();
  f.type = type;
  f.frequency.value = freq;
  if (q !== undefined) f.Q.value = q;
  if (gain !== undefined) f.gain.value = gain;
  return f;
}

function envGain(ctx: AudioContext, t0: number, amp: number, attack: number, dur: number): GainNode {
  const g = ctx.createGain();
  g.gain.setValueAtTime(0.0001, t0);
  g.gain.linearRampToValueAtTime(amp, t0 + attack);
  g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
  return g;
}

function startSine(ctx: AudioContext, f0: number, t0: number, dur: number, f1?: number, rampFrac = 0.85, pad = 0.03): OscillatorNode {
  const osc = ctx.createOscillator();
  osc.type = "sine";
  osc.frequency.setValueAtTime(f0, t0);
  if (f1 !== undefined) osc.frequency.exponentialRampToValueAtTime(f1, t0 + dur * rampFrac);
  osc.start(t0);
  osc.stop(t0 + dur + pad);
  return osc;
}

function route(a: AudioBus, node: AudioNode, pan = 0, chamber = 0, hall = 0): void {
  let out = node;
  if (typeof a.ctx.createStereoPanner === "function" && Math.abs(pan) > 0.001) {
    const p = a.ctx.createStereoPanner();
    p.pan.value = Math.max(-1, Math.min(1, pan));
    node.connect(p);
    out = p;
  }
  out.connect(a.dryIn);
  if (chamber > 0) {
    const cg = a.ctx.createGain();
    cg.gain.value = chamber;
    out.connect(cg).connect(a.chamberSend);
  }
  if (hall > 0) {
    const hg = a.ctx.createGain();
    hg.gain.value = hall;
    out.connect(hg).connect(a.hallSend);
  }
}

function playSub(a: AudioBus, o: SubOpts): void {
  const t0 = a.ctx.currentTime + (o.delay ?? 0);
  const pm = jitter(0.02);
  let tail: AudioNode = startSine(a.ctx, o.fStart * pm, t0, o.dur, Math.max(28, o.fEnd * pm), 0.72, 0.02);
  if (o.sat ?? true) {
    const ws = a.ctx.createWaveShaper();
    ws.curve = a.satCurveSub;
    ws.oversample = "2x";
    tail = tail.connect(ws).connect(biquad(a.ctx, "lowpass", 340));
  }
  const g = envGain(a.ctx, t0, o.amp, o.attack ?? 0.003, o.dur);
  tail.connect(g);
  route(a, g, 0, o.chamber ?? 0.12, o.hall ?? 0);
}

function playAir(a: AudioBus, o: AirOpts): void {
  const t0 = a.ctx.currentTime + (o.delay ?? 0);
  const src = a.ctx.createBufferSource();
  src.buffer = a.pinkBuf;
  const f = biquad(a.ctx, o.type ?? "bandpass", o.fStart * jitter(0.05), o.q ?? 1.6);
  f.frequency.setValueAtTime(f.frequency.value, t0);
  if (o.fEnd) f.frequency.exponentialRampToValueAtTime(o.fEnd * jitter(0.05), t0 + o.dur);
  const g = envGain(a.ctx, t0, o.amp, o.attack ?? 0.003, o.dur);
  src.connect(f).connect(g);
  route(a, g, (Math.random() - 0.5) * 0.1, o.chamber ?? 0.18, o.hall ?? 0);
  src.start(t0, Math.random() * 0.7, o.dur + 0.02);
}

function playModal(
  a: AudioBus,
  modes: ReadonlyArray<readonly [number, number, number]>,
  o: { delay?: number; pitchVar?: number; chamber?: number; hall?: number } = {},
): void {
  const t0 = a.ctx.currentTime + (o.delay ?? 0);
  const pm = jitter(o.pitchVar ?? 0.022);
  const pan = (Math.random() - 0.5) * 0.1;
  const chamber = o.chamber ?? 0.2;
  const hall = o.hall ?? 0;

  if (modes.length === 1) {
    const [freq, amp, decay] = modes[0];
    const g = envGain(a.ctx, t0, amp, 0.002, decay);
    startSine(a.ctx, freq * pm, t0, decay, undefined, 0.85, 0.02).connect(g);
    route(a, g, pan, chamber, hall);
    return;
  }

  const mix = a.ctx.createGain();
  route(a, mix, pan, chamber, hall);
  for (const [freq, amp, decay] of modes) {
    startSine(a.ctx, freq * pm, t0, decay, undefined, 0.85, 0.02)
      .connect(envGain(a.ctx, t0, amp, 0.002, decay))
      .connect(mix);
  }
}

function playChord(a: AudioBus, notes: readonly GlassOpts[]): void {
  for (const n of notes) playGlass(a, n);
}

function playGlass(a: AudioBus, o: GlassOpts): void {
  const amp = o.amp ?? 0.14;
  const attack = o.attack ?? 0.012;
  const decay = o.decay ?? 0.45;
  const detune = o.detuneCents ?? 4.5;
  const subAmp = o.subOctaveAmp ?? 0.32;
  const shimAmp = o.shimmerAmp ?? 0.14;
  const pan = o.pan ?? 0;
  const chamber = o.chamber ?? 0.18;
  const hall = o.hall ?? 0.55;
  const t0 = a.ctx.currentTime + (o.delay ?? 0);
  const pm = jitter(0.005);

  for (const side of [-1, 1] as const) {
    const r = Math.pow(2, (side * detune) / 1200);
    const g = envGain(a.ctx, t0, amp * 0.65, attack, decay);
    startSine(a.ctx, o.freq * pm * r, t0, decay, o.endFreq ? o.endFreq * pm * r : undefined).connect(g);
    route(a, g, Math.max(-0.85, Math.min(0.85, pan + side * 0.28)), chamber, hall);
  }

  if (subAmp > 0 && o.freq * 0.5 >= 48) {
    const g = envGain(a.ctx, t0, amp * subAmp, attack * 1.3, decay * 0.85);
    startSine(a.ctx, o.freq * 0.5 * pm, t0, decay, o.endFreq ? o.endFreq * 0.5 * pm : undefined).connect(g);
    route(a, g, pan * 0.4, chamber * 0.8, hall * 0.5);
  }

  if (shimAmp > 0) {
    const g = envGain(a.ctx, t0, amp * shimAmp, attack * 1.4, decay * 0.55);
    startSine(a.ctx, o.freq * 2.0 * pm, t0, decay * 0.6).connect(g);
    route(a, g, -pan * 0.5, chamber, hall * 1.1);
  }
}

function makeSaturationCurve(drive: number, asym: number): Float32Array<ArrayBuffer> {
  const n = 2048;
  const curve = new Float32Array(new ArrayBuffer(n * 4));
  const norm = Math.tanh(drive);
  for (let i = 0; i < n; i++) {
    const x = (i * 2) / n - 1;
    curve[i] = Math.tanh(x * drive + asym * x * x) / norm;
  }
  return curve;
}

function buildChamberIR(ctx: AudioContext): AudioBuffer {
  const sr = ctx.sampleRate;
  const len = Math.floor(sr * 0.62);
  const buf = ctx.createBuffer(2, len, sr);
  const taps: ReadonlyArray<readonly [number, number, number]> = [
    [0.008, 0.52, 0.25],
    [0.016, 0.22, 0.48],
    [0.027, 0.36, 0.18],
    [0.041, 0.16, 0.32],
  ];
  for (let ch = 0; ch < 2; ch++) {
    const d = buf.getChannelData(ch);
    for (const [sec, l, r] of taps) {
      const idx = Math.floor(sec * sr);
      if (idx < len) d[idx] += (ch === 0 ? l : r) * (Math.random() > 0.5 ? 1 : -1);
    }
    let lp = 0;
    for (let i = 0; i < len; i++) {
      const env = Math.pow(1 - i / len, 3.0) * (i < sr * 0.012 ? i / (sr * 0.012) : 1);
      lp += 0.18 * (Math.random() * 2 - 1 - lp);
      d[i] += lp * env * 1.15;
    }
  }
  return buf;
}

function buildHallIR(ctx: AudioContext): AudioBuffer {
  const sr = ctx.sampleRate;
  const pre = Math.floor(sr * 0.022);
  const len = Math.floor(sr * 2.1);
  const buf = ctx.createBuffer(2, len, sr);
  for (let ch = 0; ch < 2; ch++) {
    const d = buf.getChannelData(ch);
    let lp1 = 0;
    let lp2 = 0;
    for (let i = pre; i < len; i++) {
      const u = (i - pre) / (len - pre);
      const attack = Math.min(1, (i - pre) / (sr * 0.045));
      const coeff = 0.22 * (1 - 0.72 * u);
      lp1 += coeff * (Math.random() * 2 - 1 - lp1);
      lp2 += coeff * 0.85 * (lp1 - lp2);
      d[i] = lp2 * attack * Math.exp(-u * 4.4) * (1 - u) * 3.1;
    }
  }
  return buf;
}

function buildPinkNoiseBuffer(ctx: AudioContext, durationSec: number): AudioBuffer {
  const len = Math.floor(ctx.sampleRate * durationSec);
  const buf = ctx.createBuffer(1, len, ctx.sampleRate);
  const out = buf.getChannelData(0);
  let b0 = 0,
    b1 = 0,
    b2 = 0,
    b3 = 0,
    b4 = 0,
    b5 = 0,
    b6 = 0;
  for (let i = 0; i < len; i++) {
    const w = Math.random() * 2 - 1;
    b0 = 0.99886 * b0 + w * 0.0555179;
    b1 = 0.99332 * b1 + w * 0.0750759;
    b2 = 0.969 * b2 + w * 0.153852;
    b3 = 0.8665 * b3 + w * 0.3104856;
    b4 = 0.55 * b4 + w * 0.5329522;
    b5 = -0.7616 * b5 - w * 0.016898;
    out[i] = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + w * 0.5362) * 0.11;
    b6 = w * 0.115926;
  }
  return buf;
}
