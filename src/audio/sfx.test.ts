import { afterEach, describe, expect, it, vi } from "vitest";
import { activate, deactivate } from "./engine";
import { isSfxEnabled, playSfx, setSfxEnabled, type SfxCue } from "./sfx";

function createMockAudioContext() {
  const noopNode = () => ({
    connect: vi.fn().mockReturnThis(),
    gain: { value: 0, setValueAtTime: vi.fn(), linearRampToValueAtTime: vi.fn(), exponentialRampToValueAtTime: vi.fn() },
    frequency: { value: 0, setValueAtTime: vi.fn(), exponentialRampToValueAtTime: vi.fn() },
    Q: { value: 0 },
    threshold: { value: 0 },
    knee: { value: 0 },
    ratio: { value: 0 },
    attack: { value: 0 },
    release: { value: 0 },
    pan: { value: 0 },
    type: "",
    buffer: null as unknown,
    curve: null as unknown,
    oversample: "",
    start: vi.fn(),
    stop: vi.fn(),
  });

  let state: AudioContextState = "suspended";
  let oscCount = 0;
  let resumeCalls = 0;

  class MockAudioContext {
    sampleRate = 8000;
    currentTime = 0;
    destination = noopNode();
    get state() {
      return state;
    }
    createGain = noopNode;
    createConvolver = noopNode;
    createBiquadFilter = noopNode;
    createDynamicsCompressor = noopNode;
    createStereoPanner = noopNode;
    createWaveShaper = noopNode;
    createBufferSource = noopNode;
    createOscillator = () => {
      oscCount += 1;
      return noopNode();
    };
    createBuffer = (channels: number, len: number) => ({
      getChannelData: () => new Float32Array(len),
      numberOfChannels: channels,
    });
    resume = vi.fn(async () => {
      resumeCalls += 1;
      state = "running";
    });
    suspend = vi.fn(async () => {
      state = "suspended";
    });
  }

  return {
    MockAudioContext,
    get oscCount() {
      return oscCount;
    },
    get resumeCalls() {
      return resumeCalls;
    },
    setState(next: AudioContextState) {
      state = next;
    },
  };
}

describe("Local Web Audio SFX engine", () => {
  afterEach(() => {
    deactivate();
    vi.unstubAllGlobals();
  });

  it("defaults to off, safely no-ops every cue in Node, and toggles enabled state", () => {
    const prev = isSfxEnabled();
    expect(prev).toBe(false);
    try {
      setSfxEnabled(true);
      expect(isSfxEnabled()).toBe(true);

      const cues: SfxCue[] = ["hover", "nav", "click", "toggle_on", "toggle_off", "open", "close", "save", "sync", "error", "wake"];
      for (const cue of cues) {
        expect(() => playSfx(cue)).not.toThrow();
      }
      expect(() => playSfx("click", "press")).not.toThrow();
      expect(() => playSfx("click", "release")).not.toThrow();

      setSfxEnabled(false);
      expect(isSfxEnabled()).toBe(false);
      expect(() => playSfx("save")).not.toThrow();
    } finally {
      setSfxEnabled(prev);
    }
  });

  it("plays wake SFX via Page Visibility API when returning to an active tab after unlock", async () => {
    const audio = createMockAudioContext();
    vi.stubGlobal("window", { AudioContext: audio.MockAudioContext });

    let vis: DocumentVisibilityState = "visible";
    const docTarget = new EventTarget();
    const docElTarget = new EventTarget();
    Object.defineProperties(docTarget, {
      visibilityState: { get: () => vis, configurable: true },
      documentElement: { value: docElTarget },
    });
    const mockDoc = docTarget as unknown as Document;

    const emitVis = (next: DocumentVisibilityState) => {
      vis = next;
      docTarget.dispatchEvent(new Event("visibilitychange"));
    };

    // Locked initially: hidden -> visible must not trigger audio before user activation
    activate(mockDoc, new Set(), false);
    emitVis("hidden");
    emitVis("visible");
    await Promise.resolve();
    expect(audio.oscCount).toBe(0);

    // Re-activate unlocked (as after a user gesture): hidden -> visible resumes suspended AudioContext and plays wake
    deactivate();
    activate(mockDoc, new Set(), true);
    emitVis("visible"); // already visible (no prior hidden) -> no-op
    await Promise.resolve();
    expect(audio.oscCount).toBe(0);

    emitVis("hidden");
    expect(audio.oscCount).toBe(0);
    emitVis("visible");
    await Promise.resolve();
    expect(audio.resumeCalls).toBeGreaterThanOrEqual(1);
    const playedAfterFirstWake = audio.oscCount;
    expect(playedAfterFirstWake).toBeGreaterThan(0);

    // Rapid bounce within cooldown does not double-play
    emitVis("hidden");
    emitVis("visible");
    await Promise.resolve();
    expect(audio.oscCount).toBe(playedAfterFirstWake);

    // Deactivate detaches visibilitychange listener cleanly
    deactivate();
    audio.setState("running");
    emitVis("hidden");
    emitVis("visible");
    await Promise.resolve();
    expect(audio.oscCount).toBe(playedAfterFirstWake);
  });
});
