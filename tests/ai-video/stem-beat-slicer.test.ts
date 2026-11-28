import { describe, expect, it } from "vitest";
import {
  analyzeStemBuffer,
  analyzeStemSamples,
  computeOnsetEnvelope,
  decodeAndAnalyzeStem,
  detectOnsets,
  detectPeaks,
  frameCountFor,
  validFrameCounts,
  VIDEO_MODEL_PROFILES,
  type AudioBufferLike,
  type StemBeatSlicerResult,
  type VideoModelProfile,
} from "../../src/ai-video/stemBeatSlicer";
import { lowerBound, nearestIndex, upperBound } from "../../src/ai-video/stemBeatDsp";

// Synthetic, deterministic test signals. These are unit tests only; they do not
// replace the real stem analysis documented in the PR.

const SR = 22050;

/** Deterministic LCG in [0, 1). */
function lcg(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

/** Adds a kick-like decaying pitch sweep (150 Hz to 50 Hz) at time t. */
function addKick(out: Float32Array, sr: number, t: number, amp: number): void {
  const s0 = Math.round(t * sr);
  const len = Math.round(0.25 * sr);
  for (let i = 0; i < len && s0 + i < out.length; i++) {
    if (s0 + i < 0) continue;
    const tt = i / sr;
    const f = 50 + 100 * Math.exp(-tt * 30);
    const fade = Math.min(1, (0.25 - tt) / 0.05);
    out[s0 + i] += amp * Math.sin(2 * Math.PI * f * tt) * Math.exp(-tt * 12) * fade;
  }
}

interface KickTrain {
  samples: Float32Array;
  kicks: number[];
  downbeats: number[];
  duration: number;
}

function kickTrain(opts: {
  bpm: number;
  duration: number;
  sr?: number;
  first?: number;
  accentAmp?: number;
  otherAmp?: number;
  /** Index (0-based kick count) of the first accented beat. */
  firstAccentIndex?: number;
  amp?: (k: number) => number;
  skip?: (k: number, t: number) => boolean;
}): KickTrain {
  const sr = opts.sr ?? SR;
  const samples = new Float32Array(Math.round(opts.duration * sr));
  const period = 60 / opts.bpm;
  const first = opts.first ?? 0.1;
  const fa = opts.firstAccentIndex ?? 0;
  const kicks: number[] = [];
  const downbeats: number[] = [];
  for (let k = 0; ; k++) {
    const t = first + k * period;
    if (t >= opts.duration) break;
    const accented = (k - fa) % 4 === 0 && k >= fa;
    if (accented) downbeats.push(t);
    if (t >= opts.duration - 0.3) continue;
    if (opts.skip?.(k, t)) continue;
    const amp = opts.amp ? opts.amp(k) : accented ? (opts.accentAmp ?? 1) : (opts.otherAmp ?? 0.6);
    addKick(samples, sr, t, amp);
    kicks.push(t);
  }
  return { samples, kicks, downbeats, duration: samples.length / sr };
}

function expectScenesInsideAudio(r: StemBeatSlicerResult): void {
  let prevEnd = 0;
  for (const [i, s] of r.scenes.entries()) {
    expect(s.index).toBe(i);
    expect(s.startTime).toBeGreaterThanOrEqual(0);
    expect(s.endTime).toBeLessThanOrEqual(r.duration + 1e-9);
    expect(s.startTime).toBeCloseTo(prevEnd, 9);
    expect(s.duration).toBeCloseTo(s.endTime - s.startTime, 9);
    prevEnd = s.endTime;
  }
  if (r.scenes.length > 0) expect(prevEnd).toBeCloseTo(r.duration, 9);
  for (const b of r.beats) {
    expect(b.time).toBeGreaterThanOrEqual(0);
    expect(b.time).toBeLessThan(r.duration);
  }
  for (const o of r.onsets) {
    expect(o.time).toBeGreaterThanOrEqual(0);
    expect(o.time).toBeLessThanOrEqual(r.duration);
  }
}

function nearestDistance(sorted: number[], t: number): number {
  const i = nearestIndex(sorted, t);
  return i < 0 ? Infinity : Math.abs(sorted[i] - t);
}

describe("StemBeatSlicer: sorted search helpers", () => {
  it("lowerBound / upperBound / nearestIndex behave like binary search", () => {
    const a = [0, 1, 1, 2, 5];
    expect(lowerBound(a, 1)).toBe(1);
    expect(upperBound(a, 1)).toBe(3);
    expect(lowerBound(a, 6)).toBe(5);
    expect(upperBound(a, -1)).toBe(0);
    expect(nearestIndex(a, 3.4)).toBe(3);
    expect(nearestIndex(a, 3.6)).toBe(4);
    expect(nearestIndex([], 1)).toBe(-1);
  });
});

describe("StemBeatSlicer: peak and onset detection", () => {
  it("detectPeaks finds the real peaks above an adaptive threshold and ignores small bumps", () => {
    const fr = 100;
    const v = new Float64Array(400);
    const rnd = lcg(7);
    for (let i = 0; i < v.length; i++) v[i] = 0.04 * rnd();
    const truth = [50, 120, 200, 310];
    for (const p of truth) {
      v[p] = 1;
      v[p - 1] = 0.5;
      v[p + 1] = 0.5;
    }
    v[260] = 0.09; // small bump inside the noise band: must be ignored
    expect(detectPeaks(v, { frameRate: fr })).toEqual(truth);
  });

  it("detectPeaks keeps only the stronger of two peaks closer than the minimum interval", () => {
    const fr = 100;
    const v = new Float64Array(200);
    v[100] = 0.8;
    v[104] = 1.0; // 40 ms later and stronger
    v[150] = 0.9;
    expect(detectPeaks(v, { frameRate: fr, minIntervalSec: 0.07 })).toEqual([104, 150]);
  });

  it("detectPeaks returns nothing for an all zero envelope", () => {
    expect(detectPeaks(new Float64Array(500), { frameRate: 100 })).toEqual([]);
    expect(detectPeaks([], { frameRate: 100 })).toEqual([]);
  });

  it("onsets of a kick train match every kick within 12 ms", () => {
    const sig = kickTrain({ bpm: 120, duration: 8 });
    const env = computeOnsetEnvelope(sig.samples, SR);
    const onsets = detectOnsets(env);
    expect(onsets.length).toBe(sig.kicks.length);
    for (const k of sig.kicks) expect(nearestDistance(onsets.map((o) => o.time), k)).toBeLessThan(0.012);
    for (const o of onsets) {
      expect(o.salience).toBeGreaterThan(0);
      expect(o.salience).toBeLessThanOrEqual(1);
    }
  });

  it("onsets detect quiet kicks next to loud ones (variable kick intensity)", () => {
    const rnd = lcg(42);
    const amps: number[] = [];
    const sig = kickTrain({
      bpm: 128,
      duration: 10,
      amp: (k) => {
        amps[k] = 0.15 + 0.85 * rnd();
        return amps[k];
      },
    });
    const onsets = detectOnsets(computeOnsetEnvelope(sig.samples, SR)).map((o) => o.time);
    expect(onsets.length).toBe(sig.kicks.length);
    for (const k of sig.kicks) expect(nearestDistance(onsets, k)).toBeLessThan(0.012);
  });
});

describe("StemBeatSlicer: BPM estimation and beat grid", () => {
  for (const bpm of [90, 120, 128, 144, 174]) {
    it(`measures ${bpm} BPM from a synthetic kick train`, () => {
      const sig = kickTrain({ bpm, duration: 20 });
      const r = analyzeStemSamples(sig.samples, SR);
      expect(r.status).toBe("OK");
      expect(r.bpm).not.toBeNull();
      expect(Math.abs((r.bpm as number) - bpm)).toBeLessThan(0.5);
      expect(r.bpmConfidence).toBeGreaterThan(0.5);
      const beatTimes = r.beats.map((b) => b.time);
      for (const k of sig.kicks) expect(nearestDistance(beatTimes, k)).toBeLessThan(0.015);
      expectScenesInsideAudio(r);
    });
  }

  it("measures 144 BPM at 44.1 kHz as well", () => {
    const sig = kickTrain({ bpm: 144, duration: 15, sr: 44100 });
    const r = analyzeStemSamples(sig.samples, 44100);
    expect(Math.abs((r.bpm as number) - 144)).toBeLessThan(0.5);
  });

  it("keeps the tempo with variable kick intensity", () => {
    const rnd = lcg(3);
    const sig = kickTrain({ bpm: 144, duration: 20, amp: () => 0.2 + 0.8 * rnd() });
    const r = analyzeStemSamples(sig.samples, SR);
    expect(Math.abs((r.bpm as number) - 144)).toBeLessThan(0.5);
  });

  it("keeps the tempo and the grid through missing transients", () => {
    // every 5th kick missing plus a 2.5 s gap without any kick
    const sig = kickTrain({ bpm: 120, duration: 24, skip: (k, t) => k % 5 === 4 || (t > 10 && t < 12.5) });
    const r = analyzeStemSamples(sig.samples, SR);
    expect(r.status).toBe("OK");
    expect(Math.abs((r.bpm as number) - 120)).toBeLessThan(0.5);
    const beatTimes = r.beats.map((b) => b.time);
    // beats continue inside the gap on the musical grid
    for (const t of [10.6, 11.1, 11.6, 12.1]) expect(nearestDistance(beatTimes, t)).toBeLessThan(0.02);
    expectScenesInsideAudio(r);
  });

  it("does not report a confident tempo for irregular transients", () => {
    const rnd = lcg(99);
    const samples = new Float32Array(20 * SR);
    let t = 0.2;
    while (t < 19.5) {
      addKick(samples, SR, t, 0.4 + 0.6 * rnd());
      t += 0.15 + 0.9 * rnd();
    }
    const r = analyzeStemSamples(samples, SR);
    const confident = r.status === "OK" && r.bpmConfidence >= 0.3;
    expect(confident).toBe(false);
    expect(r.warnings.some((w) => w === "BPM_LOW_CONFIDENCE" || w === "NO_PERIODICITY" || w === "TOO_FEW_ONSETS")).toBe(true);
    expectScenesInsideAudio(r);
  });

  it("uses bpmHint only to resolve the octave", () => {
    const sig = kickTrain({ bpm: 144, duration: 20 });
    const r = analyzeStemSamples(sig.samples, SR, { bpmHint: 72 });
    expect(Math.abs((r.bpm as number) - 72)).toBeLessThan(0.5);
    const plain = analyzeStemSamples(sig.samples, SR);
    expect(Math.abs((plain.bpm as number) - 144)).toBeLessThan(0.5);
  });
});

describe("StemBeatSlicer: downbeats and bar positions", () => {
  it("finds accented downbeats at 144 BPM", () => {
    const sig = kickTrain({ bpm: 144, duration: 20, accentAmp: 1, otherAmp: 0.5 });
    const r = analyzeStemSamples(sig.samples, SR);
    expect(r.downbeatConfidence).toBeGreaterThan(0.2);
    expect(r.downbeats.length).toBeGreaterThan(0);
    for (const d of r.downbeats) expect(nearestDistance(sig.downbeats, d)).toBeLessThan(0.015);
    for (const b of r.beats) {
      expect(b.beatPosition).toBeGreaterThanOrEqual(1);
      expect(b.beatPosition).toBeLessThanOrEqual(4);
    }
  });

  it("a kick is not automatically a downbeat: a pickup kick before the first accent is beat 4", () => {
    const sig = kickTrain({ bpm: 120, duration: 20, firstAccentIndex: 1, accentAmp: 1, otherAmp: 0.5 });
    const r = analyzeStemSamples(sig.samples, SR);
    expect(r.downbeats[0]).toBeCloseTo(sig.kicks[1], 1);
    expect(nearestDistance(r.downbeats, sig.kicks[0])).toBeGreaterThan(0.4);
    const firstBeat = r.beats[0];
    expect(firstBeat.beatPosition).toBe(4);
    expect(firstBeat.barIndex).toBe(-1);
  });

  it("reports low downbeat confidence when every kick is equal", () => {
    const sig = kickTrain({ bpm: 128, duration: 20, accentAmp: 0.8, otherAmp: 0.8 });
    const r = analyzeStemSamples(sig.samples, SR);
    expect(r.downbeatConfidence).toBeLessThan(0.1);
    expect(r.warnings).toContain("DOWNBEAT_LOW_CONFIDENCE");
  });

  it("supports a configurable bar length (3/4)", () => {
    const sr = SR;
    const samples = new Float32Array(20 * sr);
    const truth: number[] = [];
    for (let k = 0; ; k++) {
      const t = 0.1 + k * 0.5;
      if (t >= 20) break;
      if (k % 3 === 0) truth.push(t);
      if (t <= 19.5) addKick(samples, sr, t, k % 3 === 0 ? 1 : 0.5);
    }
    const r = analyzeStemSamples(samples, sr, { beatsPerBar: 3 });
    expect(r.beatsPerBar).toBe(3);
    for (const d of r.downbeats) expect(nearestDistance(truth, d)).toBeLessThan(0.015);
  });
});

describe("StemBeatSlicer: scenes and frame constraints", () => {
  const profiles: VideoModelProfile[] = [
    VIDEO_MODEL_PROFILES["wan-2.1"],
    VIDEO_MODEL_PROFILES["ltx-video"],
    VIDEO_MODEL_PROFILES["ltx-video-25"],
    VIDEO_MODEL_PROFILES["generic-24"],
  ];

  it("frameCountFor picks the smallest valid count that is not shorter than the scene", () => {
    const wan = VIDEO_MODEL_PROFILES["wan-2.1"];
    expect(frameCountFor(4.0, wan).frameCount).toBe(65);
    expect(frameCountFor(3.0, wan).frameCount).toBe(49);
    expect(frameCountFor(5.0625, wan).frameCount).toBe(81);
    expect(frameCountFor(4.0, VIDEO_MODEL_PROFILES["ltx-video"]).frameCount).toBe(97);
    const g = frameCountFor(4.0, VIDEO_MODEL_PROFILES["generic-24"]);
    expect(g.frameCount).toBe(96);
    expect(g.frameResidual).toBeCloseTo(0, 12);
    expect(validFrameCounts(wan).every((c) => (c - 1) % 4 === 0 && c <= 81)).toBe(true);
  });

  for (const bpm of [90, 144, 174]) {
    for (const profile of profiles) {
      it(`scenes at ${bpm} BPM respect 3..6 s and ${profile.id} frame rules`, () => {
        const sig = kickTrain({ bpm, duration: 40 });
        const r = analyzeStemSamples(sig.samples, SR, { modelProfile: profile });
        expect(r.status).toBe("OK");
        expect(r.scenes.length).toBeGreaterThan(0);
        const effMax = Math.min(6, profile.maxFrames / profile.fps);
        for (const s of r.scenes) {
          expect(s.duration).toBeGreaterThanOrEqual(3 - 1e-9);
          expect(s.duration).toBeLessThanOrEqual(effMax + 1e-9);
          expect((s.frameCount - profile.frameOffset) % profile.frameStep).toBe(0);
          expect(s.frameCount).toBeGreaterThanOrEqual(profile.minFrames);
          expect(s.frameCount).toBeLessThanOrEqual(profile.maxFrames);
          expect(s.frameDuration).toBeCloseTo(s.frameCount / profile.fps, 12);
          // never stretched, at most one frame step of trim
          expect(s.frameResidual).toBeGreaterThanOrEqual(-1e-9);
          expect(s.frameResidual).toBeLessThan(profile.frameStep / profile.fps + 1e-9);
          expect(s.energy).toBeGreaterThanOrEqual(0);
          expect(s.energy).toBeLessThanOrEqual(1);
          expect(s.sectionType).toBeNull();
        }
        // boundaries sit on musical positions: inner cuts are beats, mostly bar or half bar starts
        // (at 90 BPM two bars are 5.33 s, longer than Wan allows, so half bars are expected there)
        const inner = r.scenes.slice(1);
        expect(inner.every((s) => s.startKind !== "time")).toBe(true);
        const onBar = inner.filter((s) => s.startKind === "downbeat" || s.startKind === "halfbar").length;
        expect(onBar / inner.length).toBeGreaterThanOrEqual(0.8);
        expect(Math.max(...r.scenes.map((s) => s.energy))).toBeCloseTo(1, 6);
        expectScenesInsideAudio(r);
      });
    }
  }

  it("honours custom scene ranges", () => {
    const sig = kickTrain({ bpm: 120, duration: 30 });
    const r = analyzeStemSamples(sig.samples, SR, { modelProfile: "generic-24", minSceneSec: 4, maxSceneSec: 5, targetSceneSec: 4.5 });
    for (const s of r.scenes) {
      expect(s.duration).toBeGreaterThanOrEqual(4 - 1e-9);
      expect(s.duration).toBeLessThanOrEqual(5 + 1e-9);
    }
    expectScenesInsideAudio(r);
  });

  it("scene energy follows the loudness of the stem", () => {
    const sig = kickTrain({ bpm: 120, duration: 24, amp: (k) => (k < 24 ? 0.15 : 1) });
    const r = analyzeStemSamples(sig.samples, SR, { modelProfile: "generic-24" });
    const early = r.scenes.filter((s) => s.endTime <= 11.5);
    const late = r.scenes.filter((s) => s.startTime >= 12.5);
    expect(early.length).toBeGreaterThan(0);
    expect(late.length).toBeGreaterThan(0);
    for (const e of early) for (const l of late) expect(e.energy).toBeLessThan(l.energy);
  });
});

describe("StemBeatSlicer: invalid, empty and short input", () => {
  it("empty buffer gives EMPTY and no scenes", () => {
    const r = analyzeStemSamples(new Float32Array(0), SR);
    expect(r.status).toBe("EMPTY");
    expect(r.scenes).toEqual([]);
  });

  it("NaN / Infinity samples give INVALID_INPUT", () => {
    const s = kickTrain({ bpm: 120, duration: 5 }).samples;
    s[100] = Number.NaN;
    s[200] = Number.POSITIVE_INFINITY;
    const r = analyzeStemSamples(s, SR);
    expect(r.status).toBe("INVALID_INPUT");
    expect(r.warnings).toContain("NON_FINITE_SAMPLES:2");
    expect(r.scenes).toEqual([]);
  });

  for (const sr of [0, -44100, Number.NaN, Number.POSITIVE_INFINITY]) {
    it(`sampleRate ${sr} gives INVALID_INPUT`, () => {
      const r = analyzeStemSamples(new Float32Array(1000), sr);
      expect(r.status).toBe("INVALID_INPUT");
      expect(r.warnings).toContain("INVALID_SAMPLE_RATE");
      expect(r.scenes).toEqual([]);
    });
  }

  it("unknown profile and invalid scene range give INVALID_INPUT", () => {
    const s = kickTrain({ bpm: 120, duration: 5 }).samples;
    expect(analyzeStemSamples(s, SR, { modelProfile: "does-not-exist" }).warnings).toContain("INVALID_PROFILE");
    expect(analyzeStemSamples(s, SR, { minSceneSec: 6, maxSceneSec: 3 }).warnings).toContain("INVALID_SCENE_RANGE");
  });

  it("invalid AudioBuffer-like objects give INVALID_INPUT", () => {
    const bad = { sampleRate: SR, numberOfChannels: 0, length: 10, getChannelData: () => new Float32Array(10) };
    expect(analyzeStemBuffer(bad).status).toBe("INVALID_INPUT");
    expect(analyzeStemBuffer(null as unknown as AudioBufferLike).status).toBe("INVALID_INPUT");
  });

  for (const dur of [0.001, 0.3, 1.2, 2.9]) {
    it(`very short buffer (${dur} s) gives TOO_SHORT without scenes`, () => {
      const sig = new Float32Array(Math.round(dur * SR));
      for (let t = 0.05; t < dur; t += 0.5) addKick(sig, SR, t, 1);
      const r = analyzeStemSamples(sig, SR);
      expect(r.status).toBe("TOO_SHORT");
      expect(r.scenes).toEqual([]);
      expect(r.warnings).toContain("AUDIO_SHORTER_THAN_MIN_SCENE");
      expectScenesInsideAudio(r);
    });
  }

  it("a 4 s stem becomes exactly one scene covering the audio", () => {
    const sig = kickTrain({ bpm: 120, duration: 4 });
    const r = analyzeStemSamples(sig.samples, SR, { modelProfile: "generic-24" });
    expect(r.scenes.length).toBe(1);
    expect(r.scenes[0].startTime).toBe(0);
    expect(r.scenes[0].endTime).toBeCloseTo(4, 9);
  });

  it("silence gives NO_RHYTHM and no scenes unless time based scenes are allowed", () => {
    const silent = new Float32Array(10 * SR);
    const r = analyzeStemSamples(silent, SR);
    expect(r.status).toBe("NO_RHYTHM");
    expect(r.warnings).toContain("SILENT_BUFFER");
    expect(r.scenes).toEqual([]);
    const t = analyzeStemSamples(silent, SR, { allowTimeBasedScenes: true, modelProfile: "generic-24" });
    expect(t.status).toBe("NO_RHYTHM");
    expect(t.warnings).toContain("TIME_BASED_SCENES");
    expect(t.scenes.length).toBeGreaterThan(0);
    expect(t.scenes.every((s) => s.beatPosition === null)).toBe(true);
    expectScenesInsideAudio(t);
  });
});

describe("StemBeatSlicer: determinism and wrappers", () => {
  it("two runs on identical input and settings are identical", () => {
    const rnd = lcg(5);
    const sig = kickTrain({ bpm: 144, duration: 25, amp: () => 0.3 + 0.7 * rnd() });
    const a = analyzeStemSamples(sig.samples, SR, { modelProfile: "ltx-video" });
    const b = analyzeStemSamples(sig.samples.slice(), SR, { modelProfile: "ltx-video" });
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
  });

  it("analyzeStemBuffer mixes channels to mono", () => {
    const sig = kickTrain({ bpm: 128, duration: 12 });
    const stereo: AudioBufferLike = {
      sampleRate: SR,
      numberOfChannels: 2,
      length: sig.samples.length,
      getChannelData: () => sig.samples,
    };
    const viaBuffer = analyzeStemBuffer(stereo);
    const direct = analyzeStemSamples(sig.samples, SR);
    expect(JSON.stringify(viaBuffer)).toBe(JSON.stringify(direct));
  });

  it("decodeAndAnalyzeStem rejects clearly when no OfflineAudioContext exists", async () => {
    await expect(decodeAndAnalyzeStem(new ArrayBuffer(8))).rejects.toThrow("STEM_DECODE_UNAVAILABLE");
  });

  it("decodeAndAnalyzeStem decodes through an injected OfflineAudioContext", async () => {
    const sig = kickTrain({ bpm: 120, duration: 8 });
    class FakeCtx {
      constructor(_c: number, _l: number, _sr: number) {}
      async decodeAudioData(): Promise<AudioBufferLike> {
        return { sampleRate: SR, numberOfChannels: 1, length: sig.samples.length, getChannelData: () => sig.samples };
      }
    }
    const r = await decodeAndAnalyzeStem(new ArrayBuffer(8), {}, SR, FakeCtx);
    expect(r.status).toBe("OK");
    expect(Math.abs((r.bpm as number) - 120)).toBeLessThan(0.5);
  });
});
