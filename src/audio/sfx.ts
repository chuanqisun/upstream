/*
 * Thin boot facade for the lazy-loaded SFX engine (./engine).
 * Default OFF: 0 listeners, 0 DSP chunk, 0 AudioContext, 0 hover/scroll work.
 */

import { onShadowRootConnect } from "../ui-kit";
export type { ResizeEventDetail } from "../ui-kit";

export type SfxCue = "hover" | "focus" | "nav" | "click" | "toggle_on" | "toggle_off" | "open" | "close" | "save" | "sync" | "error" | "wake";
export type SfxClickPhase = "press" | "release" | "tap";

type EngineModule = typeof import("./engine");

const SFX_STORAGE_KEY = "ui.sfxEnabled.v1";

let enabled = loadSfxEnabled();
let unlocked = false;
let activeDoc: Document | null = null;
const shadows = new Set<ShadowRoot>();
let engine: EngineModule | null = null;
let loading: Promise<EngineModule> | null = null;

function loadSfxEnabled(): boolean {
  try {
    const saved = localStorage.getItem(SFX_STORAGE_KEY);
    if (saved === "1" || saved === "true") return true;
  } catch {
    // Ignore storage read failure
  }
  return false;
}

function loadEngine(): Promise<EngineModule> {
  return (loading ??= import("./engine")
    .then((m) => {
      engine = m;
      if (enabled) m.activate(activeDoc, shadows, unlocked);
      return m;
    })
    .catch((err) => {
      loading = null;
      throw err;
    }));
}

function syncEngine(): void {
  if (enabled) {
    if (engine) engine.activate(activeDoc, shadows, unlocked);
    else if (typeof window !== "undefined") void loadEngine();
  } else {
    engine?.deactivate();
  }
}

export function isSfxEnabled(): boolean {
  return enabled;
}

export function setSfxEnabled(next: boolean): void {
  enabled = next;
  if (next && typeof navigator !== "undefined" && navigator.userActivation?.hasBeenActive) unlocked = true;
  syncEngine();
  try {
    localStorage.setItem(SFX_STORAGE_KEY, next ? "1" : "0");
  } catch {
    // Ignore storage write failure
  }
}

export function playSfx(cue: SfxCue, phase?: SfxClickPhase): void {
  if (!enabled || typeof window === "undefined") return;
  if (engine) return engine.playSfx(cue, phase);
  void loadEngine().then((m) => {
    if (enabled) m.playSfx(cue, phase);
  });
}

// Shadow DOM suppresses pointerover within the same host and scroll events are non-composed.
export function bindShadowSfx(shadow: ShadowRoot): () => void {
  shadows.add(shadow);
  if (enabled && engine) engine.bindShadow(shadow);
  return () => {
    shadows.delete(shadow);
    engine?.unbindShadow(shadow);
  };
}

export function installSfxDelegation(doc: Document = document): () => void {
  activeDoc = doc;
  const unhookShadows = onShadowRootConnect(bindShadowSfx);
  syncEngine();
  return () => {
    unhookShadows();
    if (activeDoc === doc) activeDoc = null;
    engine?.deactivate();
  };
}
