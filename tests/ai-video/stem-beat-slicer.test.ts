import { describe, expect, it } from "vitest";
import {
  analyzeStemBuffer,
  analyzeStemSamples,
  computeOnsetEnvelope,
  decodeAndAnalyzeStem,
  detectOnsets,
  detectPeaks,
  estimateLocalTempo,
  frameCountFor,
  MAX_DURATION_SEC,
  MAX_SAMPLE_RATE,
  MIN_SAMPLE_RATE,
  mixToMono,
  parseWav,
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

  it("is unbiased on an exact 144.000 BPM signal at 48 kHz (hop 5 ms), with and without 16th hats", () => {
    // Guards the BPM bookkeeping (hop to seconds, lag quantisation, mean beat interval).
    // Real stem measured 145.08 against project 144: the cause is the audio, not this estimator.
    const sr = 48000;
    for (const hats of [false, true]) {
      const sig = kickTrain({ bpm: 144, duration: 90, sr, first: 0.13, accentAmp: 1, otherAmp: 0.7 });
      if (hats) {
        const period = 60 / 144;
        let seed = 1;
        for (const k of sig.kicks) {
          for (let h = 1; h < 4; h++) {
            const s0 = Math.round((k + (h * period) / 4) * sr);
            for (let i = 0; i < Math.round(0.03 * sr) && s0 + i < sig.samples.length; i++) {
              seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
              sig.samples[s0 + i] += 0.12 * (seed / 2147483648 - 1) * Math.exp(-i / (0.006 * sr));
            }
          }
        }
      }
      const r = analyzeStemSamples(sig.samples, sr);
      expect(r.status).toBe("OK");
      expect(Math.abs((r.bpm as number) - 144)).toBeLessThan(0.05);
      expect(r.localBpmRange).not.toBeNull();
      expect(Math.abs((r.localBpmRange as { min: number }).min - 144)).toBeLessThan(0.3);
      expect(Math.abs((r.localBpmRange as { max: number }).max - 144)).toBeLessThan(0.3);
    }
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
    for (const sc of t.scenes) {
      expect(sc.duration).toBeGreaterThanOrEqual(3 - 1e-9);
      expect(sc.duration).toBeLessThanOrEqual(6 + 1e-9);
    }
    expectScenesInsideAudio(t);
  });

  it("Wan duration in the (5.0625, 6) s band is SCENE_PLAN_INFEASIBLE, not OK", () => {
    for (const dur of [5.1, 5.2, 5.5, 5.9]) {
      const sig = kickTrain({ bpm: 120, duration: dur });
      expect(sig.duration).toBeGreaterThan(5.0625);
      expect(sig.duration).toBeLessThan(6);
      const r = analyzeStemSamples(sig.samples, SR, { modelProfile: "wan-2.1" });
      expect(r.status).toBe("SCENE_PLAN_INFEASIBLE");
      expect(r.status).not.toBe("OK");
      expect(r.scenes).toEqual([]);
      expect(r.warnings).toContain("SCENE_PLAN_INFEASIBLE");
    }
    const silent = new Float32Array(Math.round(5.5 * SR));
    const t = analyzeStemSamples(silent, SR, { allowTimeBasedScenes: true, modelProfile: "wan-2.1" });
    expect(t.status).toBe("SCENE_PLAN_INFEASIBLE");
    expect(t.scenes).toEqual([]);
    expect(t.warnings).toContain("SCENE_PLAN_INFEASIBLE");
  });

  it("Wan band edges: exactly 5.0625 s is one scene, just above is infeasible, exactly 6.0 s is two scenes", () => {
    // 16 kHz makes 5.0625 s (81000 samples) and 6.0 s (96000 samples) exact sample counts.
    const sr = 16000;
    const at = (dur: number) =>
      analyzeStemSamples(kickTrain({ bpm: 120, duration: dur, sr }).samples, sr, { modelProfile: "wan-2.1" });

    const edgeLow = at(5.0625);
    expect(edgeLow.duration).toBe(5.0625);
    expect(edgeLow.status).toBe("OK");
    expect(edgeLow.scenes.length).toBe(1);
    expect(edgeLow.scenes[0].frameCount).toBe(81);
    expect(edgeLow.scenes[0].frameResidual).toBeCloseTo(0, 9);

    const justAbove = at(5.0625 + 1 / sr);
    expect(justAbove.duration).toBeGreaterThan(5.0625);
    expect(justAbove.status).toBe("SCENE_PLAN_INFEASIBLE");
    expect(justAbove.scenes).toEqual([]);

    const edgeHigh = at(6.0);
    expect(edgeHigh.duration).toBe(6);
    expect(edgeHigh.status).toBe("OK");
    expect(edgeHigh.scenes.length).toBe(2);
    for (const sc of edgeHigh.scenes) {
      expect(sc.duration).toBeGreaterThanOrEqual(3 - 1e-9);
      expect(sc.duration).toBeLessThanOrEqual(5.0625 + 1e-9);
    }
    expectScenesInsideAudio(edgeHigh);
  });

  it("sampleRate outside 8000..384000 is INVALID_INPUT before analysis", () => {
    const samples = kickTrain({ bpm: 120, duration: 4 }).samples;
    for (const sr of [1, 7999, 384001, 4e9]) {
      const r = analyzeStemSamples(samples, sr);
      expect(r.status).toBe("INVALID_INPUT");
      expect(r.warnings).toContain("SAMPLE_RATE_OUT_OF_RANGE");
      expect(r.scenes).toEqual([]);
      expect(r.onsets).toEqual([]);
    }
    const lo = analyzeStemSamples(kickTrain({ bpm: 120, duration: 8, sr: MIN_SAMPLE_RATE }).samples, MIN_SAMPLE_RATE, {
      modelProfile: "generic-24",
    });
    expect(lo.status).not.toBe("INVALID_INPUT");
    expect(lo.warnings).not.toContain("SAMPLE_RATE_OUT_OF_RANGE");
    const hi = analyzeStemSamples(new Float32Array(MAX_SAMPLE_RATE), MAX_SAMPLE_RATE);
    expect(hi.status).toBe("TOO_SHORT");
    expect(hi.warnings).not.toContain("SAMPLE_RATE_OUT_OF_RANGE");
  });

  it("duration above 20 minutes is INVALID_INPUT before FFT allocation", () => {
    const sr = MIN_SAMPLE_RATE;
    const tooLong = new Float32Array(Math.floor(MAX_DURATION_SEC * sr) + 1);
    const t0 = Date.now();
    const r = analyzeStemSamples(tooLong, sr);
    const ms = Date.now() - t0;
    expect(r.status).toBe("INVALID_INPUT");
    expect(r.warnings.some((w) => w.startsWith("DURATION_OUT_OF_RANGE"))).toBe(true);
    expect(r.scenes).toEqual([]);
    expect(r.onsets).toEqual([]);
    expect(r.analysis.frameSize).toBe(0);
    // Must reject before the envelope walk (a 20 min FFT would take seconds).
    expect(ms).toBeLessThan(500);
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

  it("analyzeStemBuffer averages genuinely different channels to mono", () => {
    const sig = kickTrain({ bpm: 128, duration: 12 });
    const silent = new Float32Array(sig.samples.length);
    const half = new Float32Array(sig.samples.length);
    const inverted = new Float32Array(sig.samples.length);
    for (let i = 0; i < sig.samples.length; i++) {
      half[i] = sig.samples[i] * 0.5;
      inverted[i] = -sig.samples[i];
    }
    const leftOnly: AudioBufferLike = {
      sampleRate: SR,
      numberOfChannels: 2,
      length: sig.samples.length,
      getChannelData: (c) => (c === 0 ? sig.samples : silent),
    };
    const mixed = mixToMono(leftOnly);
    expect(mixed.length).toBe(sig.samples.length);
    for (let i = 0; i < mixed.length; i++) expect(mixed[i]).toBeCloseTo(sig.samples[i] / 2, 7);

    const viaLeft = analyzeStemBuffer(leftOnly, { modelProfile: "generic-24" });
    const viaHalf = analyzeStemSamples(half, SR, { modelProfile: "generic-24" });
    expect(JSON.stringify(viaLeft)).toBe(JSON.stringify(viaHalf));

    const cancel: AudioBufferLike = {
      sampleRate: SR,
      numberOfChannels: 2,
      length: sig.samples.length,
      getChannelData: (c) => (c === 0 ? sig.samples : inverted),
    };
    const cancelled = mixToMono(cancel);
    for (let i = 0; i < cancelled.length; i++) expect(cancelled[i]).toBeCloseTo(0, 7);
    const viaCancel = analyzeStemBuffer(cancel);
    expect(viaCancel.warnings).toContain("SILENT_BUFFER");
    expect(viaCancel.status).toBe("NO_RHYTHM");
    expect(viaCancel.scenes).toEqual([]);
  });

  it("decodeAndAnalyzeStem rejects clearly when no OfflineAudioContext exists", async () => {
    await expect(decodeAndAnalyzeStem(new ArrayBuffer(8))).rejects.toThrow("STEM_DECODE_UNAVAILABLE");
  });

  it("decodeAndAnalyzeStem analyses the AudioBuffer that decodeAudioData returns from the given bytes", async () => {
    const sig = kickTrain({ bpm: 120, duration: 8 });
    const wav = buildFloatWav([sig.samples], SR);
    class FakeCtx {
      constructor(_c: number, _l: number, _sr: number) {}
      async decodeAudioData(data: ArrayBuffer): Promise<AudioBufferLike> {
        return parseWav(new Uint8Array(data));
      }
    }
    const encoded = new ArrayBuffer(wav.byteLength);
    new Uint8Array(encoded).set(wav);
    const r = await decodeAndAnalyzeStem(encoded, {}, SR, FakeCtx);
    const direct = analyzeStemSamples(sig.samples, SR);
    expect(r.status).toBe("OK");
    expect(direct.status).toBe("OK");
    expect(r.bpm).toBe(direct.bpm);
    expect(JSON.stringify(r.scenes)).toBe(JSON.stringify(direct.scenes));
  });
});

// ---------------------------------------------------------------------------
// WAV parser used by the CLI (no extra deps: parseWav is exported from the module
// src/ai-video/stemBeatSlicer.ts and imported by scripts/analyze-stem-wav.mjs)
// ---------------------------------------------------------------------------

function writeAscii(view: DataView, offset: number, text: string): void {
  for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i));
}

function buildWav(opts: {
  channels: Float32Array[];
  sampleRate: number;
  format?: 1 | 3;
  bits?: 16 | 24 | 32;
  fmtSize?: number;
  channelsHeader?: number;
  bitsHeader?: number;
  formatHeader?: number;
  sampleRateHeader?: number;
  dataSize?: number;
  truncateFmt?: boolean;
}): Uint8Array {
  const channels = opts.channels;
  const ch = channels.length;
  const frames = channels[0]?.length ?? 0;
  const format = opts.format ?? 3;
  const bits = opts.bits ?? 32;
  const bytes = bits / 8;
  const dataSize = opts.dataSize ?? frames * ch * bytes;
  const fmtSize = opts.fmtSize ?? 16;
  const body = 12 + 8 + fmtSize + (fmtSize % 2) + 8 + dataSize;
  const buf = new Uint8Array(8 + Math.max(body, 44));
  const dv = new DataView(buf.buffer);
  writeAscii(dv, 0, "RIFF");
  dv.setUint32(4, buf.length - 8, true);
  writeAscii(dv, 8, "WAVE");
  writeAscii(dv, 12, "fmt ");
  dv.setUint32(16, fmtSize, true);
  if (!opts.truncateFmt && fmtSize >= 16 && 20 + 16 <= buf.length) {
    dv.setUint16(20, opts.formatHeader ?? format, true);
    dv.setUint16(22, opts.channelsHeader ?? ch, true);
    dv.setUint32(24, opts.sampleRateHeader ?? opts.sampleRate, true);
    const block = ((opts.channelsHeader ?? ch) * (opts.bitsHeader ?? bits)) / 8;
    dv.setUint32(28, opts.sampleRate * (Number.isFinite(block) ? block : 0), true);
    dv.setUint16(32, Number.isFinite(block) ? block : 0, true);
    dv.setUint16(34, opts.bitsHeader ?? bits, true);
  }
  const dataOff = 20 + fmtSize + (fmtSize % 2);
  writeAscii(dv, dataOff, "data");
  dv.setUint32(dataOff + 4, dataSize, true);
  const payload = dataOff + 8;
  if (opts.dataSize === undefined && format === 3 && bits === 32) {
    for (let f = 0; f < frames; f++) {
      for (let c = 0; c < ch; c++) dv.setFloat32(payload + (f * ch + c) * 4, channels[c][f], true);
    }
  } else if (opts.dataSize === undefined && format === 1 && bits === 16) {
    for (let f = 0; f < frames; f++) {
      for (let c = 0; c < ch; c++) {
        const v = Math.max(-1, Math.min(1, channels[c][f]));
        dv.setInt16(payload + (f * ch + c) * 2, Math.round(v * 32767), true);
      }
    }
  }
  return buf;
}

function buildFloatWav(channels: Float32Array[], sampleRate: number): Uint8Array {
  return buildWav({ channels, sampleRate, format: 3, bits: 32 });
}

describe("parseWav (CLI, no extra decoder)", () => {
  it("parses a valid 32 bit float WAV and round trips samples", () => {
    const left = new Float32Array([0, 0.25, -0.5, 1]);
    const right = new Float32Array([0.5, 0, -1, 0.125]);
    const buf = parseWav(buildFloatWav([left, right], 48000));
    expect(buf.sampleRate).toBe(48000);
    expect(buf.numberOfChannels).toBe(2);
    expect(buf.length).toBe(4);
    expect(Array.from(buf.getChannelData(0))).toEqual(Array.from(left));
    expect(Array.from(buf.getChannelData(1))).toEqual(Array.from(right));
  });

  it("parses 16 bit PCM WAV", () => {
    const mono = new Float32Array([0, 0.5, -0.5]);
    const parsed = parseWav(buildWav({ channels: [mono], sampleRate: 44100, format: 1, bits: 16 }));
    expect(parsed.sampleRate).toBe(44100);
    expect(parsed.numberOfChannels).toBe(1);
    expect(parsed.getChannelData(0)[1]).toBeCloseTo(0.5, 3);
  });

  it("rejects non WAV bytes cleanly", () => {
    expect(() => parseWav(new Uint8Array([1, 2, 3]))).toThrow(/not a RIFF\/WAVE/);
    const mp3ish = new Uint8Array(32);
    mp3ish[0] = 0xff;
    mp3ish[1] = 0xfb;
    expect(() => parseWav(mp3ish)).toThrow(/not a RIFF\/WAVE/);
  });

  it("rejects a short or truncated fmt chunk before allocation", () => {
    expect(() => parseWav(buildWav({ channels: [new Float32Array(4)], sampleRate: 44100, fmtSize: 8 }))).toThrow(
      /fmt chunk too short/,
    );
    // RIFF/WAVE plus a fmt chunk that claims 16 bytes but only 4 payload bytes follow.
    const truncated = new Uint8Array(24);
    const dv = new DataView(truncated.buffer);
    for (const [i, ch] of [..."RIFF"].entries()) truncated[i] = ch.charCodeAt(0);
    dv.setUint32(4, 16, true);
    for (const [i, ch] of [..."WAVE"].entries()) truncated[8 + i] = ch.charCodeAt(0);
    for (const [i, ch] of [..."fmt "].entries()) truncated[12 + i] = ch.charCodeAt(0);
    dv.setUint32(16, 16, true);
    expect(() => parseWav(truncated)).toThrow(/truncated fmt chunk/);
  });

  it("rejects unsupported format and inconsistent float bit depth", () => {
    expect(() =>
      parseWav(buildWav({ channels: [new Float32Array(4)], sampleRate: 44100, formatHeader: 2 })),
    ).toThrow(/unsupported WAV format 2/);
    expect(() =>
      parseWav(buildWav({ channels: [new Float32Array(4)], sampleRate: 44100, formatHeader: 3, bitsHeader: 16 })),
    ).toThrow(/IEEE float WAV must be 32 bit/);
  });

  it("rejects channel count and bit depth outside the allowed set", () => {
    expect(() =>
      parseWav(buildWav({ channels: [new Float32Array(4)], sampleRate: 44100, channelsHeader: 0 })),
    ).toThrow(/invalid channel count 0/);
    expect(() =>
      parseWav(buildWav({ channels: [new Float32Array(4)], sampleRate: 44100, channelsHeader: 33 })),
    ).toThrow(/invalid channel count 33/);
    expect(() =>
      parseWav(buildWav({ channels: [new Float32Array(4)], sampleRate: 44100, format: 1, bits: 16, bitsHeader: 8 })),
    ).toThrow(/unsupported PCM bit depth 8/);
  });

  it("rejects sampleRate outside 8000..384000", () => {
    expect(() =>
      parseWav(buildWav({ channels: [new Float32Array(4)], sampleRate: 44100, sampleRateHeader: 7999 })),
    ).toThrow(/sample rate out of range: 7999/);
    expect(() =>
      parseWav(buildWav({ channels: [new Float32Array(4)], sampleRate: 44100, sampleRateHeader: 384001 })),
    ).toThrow(/sample rate out of range: 384001/);
  });

  it("rejects a data chunk whose size is not a multiple of the frame size", () => {
    expect(() =>
      parseWav(buildWav({ channels: [new Float32Array(4)], sampleRate: 44100, format: 3, bits: 32, dataSize: 5 })),
    ).toThrow(/not a multiple of the frame size/);
  });
});

describe("StemBeatSlicer: full-mix tempo drift, subdivisions and multi-cue downbeats", () => {
  function synthesizeFullMix(opts: {
    durationSec: number;
    bpmAtTime: (t: number) => number;
    sixteenthHats?: boolean;
    barChords?: boolean;
    sampleRate?: number;
  }): { samples: Float32Array; beatTimes: number[] } {
    const sr = opts.sampleRate ?? SR;
    const n = Math.round(opts.durationSec * sr);
    const out = new Float32Array(n);
    const beatTimes: number[] = [];
    let t = 0.25;
    while (t < opts.durationSec - 0.1) {
      beatTimes.push(t);
      t += 60 / opts.bpmAtTime(t);
    }

    // Equal-amplitude four-on-the-floor kicks on every beat + optional 16th hi-hats
    const rand = lcg(20261223);
    for (let bi = 0; bi < beatTimes.length; bi++) {
      const bt = beatTimes[bi];
      const nextBt = bi + 1 < beatTimes.length ? beatTimes[bi + 1] : bt + 60 / opts.bpmAtTime(bt);
      const period = nextBt - bt;
      const start = Math.round(bt * sr);
      const kickLen = Math.round(0.085 * sr);
      for (let i = 0; i < kickLen && start + i < n; i++) {
        const u = i / sr;
        const freq = 52 + 95 * Math.exp(-u * 38);
        out[start + i] += 0.55 * Math.sin(2 * Math.PI * freq * u) * Math.exp(-u * 26);
      }
      if (opts.sixteenthHats) {
        for (let sub = 0; sub < 4; sub++) {
          const hs = Math.round((bt + (sub * period) / 4) * sr);
          const hLen = Math.round(0.025 * sr);
          for (let i = 0; i < hLen && hs + i < n; i++) {
            const u = i / sr;
            out[hs + i] += (sub === 0 ? 0.12 : 0.07) * (rand() * 2 - 1) * Math.exp(-u * 95);
          }
        }
      }
      // Harmonic chord pad changing on bar 1 (every 4 beats)
      if (opts.barChords) {
        const chords = [
          [220.0, 261.63, 329.63, 440.0], // Am
          [174.61, 220.0, 261.63, 349.23], // F
          [130.81, 164.81, 196.0, 261.63], // C
          [196.0, 246.94, 293.66, 392.0], // G
        ];
        const barIdx = Math.floor(bi / 4);
        const freqs = chords[barIdx % chords.length];
        const bStart = Math.round(bt * sr);
        const bEnd = Math.min(n, Math.round(nextBt * sr));
        for (let i = bStart; i < bEnd; i++) {
          const u = i / sr;
          let pad = 0;
          for (const f of freqs) pad += Math.sin(2 * Math.PI * f * u);
          out[i] += 0.22 * pad;
        }
      }
    }
    return { samples: out, beatTimes };
  }

  it("tracks smooth tempo drift (143 -> 150 BPM) over 72 s with high confidence and no beat slips", () => {
    const sig = synthesizeFullMix({
      durationSec: 72,
      bpmAtTime: (t) => (t < 24 ? 143 : t < 48 ? 143 + (7 * (t - 24)) / 24 : 150),
      sixteenthHats: false,
      barChords: true,
    });
    const env = computeOnsetEnvelope(sig.samples, SR);
    const lt = estimateLocalTempo(env, 60 / 146);
    expect(lt.localPeriods).not.toBeNull();
    expect(lt.medianLocalAcf).toBeGreaterThan(0.35);

    const r = analyzeStemSamples(sig.samples, SR);
    expect(r.status).toBe("OK");
    expect(r.bpm).not.toBeNull();
    expect(r.bpm!).toBeGreaterThan(143);
    expect(r.bpm!).toBeLessThan(150);
    expect(r.bpmConfidence).toBeGreaterThan(0.35);
    expect(r.warnings).not.toContain("BPM_LOW_CONFIDENCE");

    // Check beat interval stability: no >8% single-beat slips
    const dts: number[] = [];
    for (let i = 1; i < r.beats.length; i++) dts.push(r.beats[i].time - r.beats[i - 1].time);
    const med = [...dts].sort((a, b) => a - b)[Math.floor(dts.length / 2)];
    const slips = dts.filter((dt) => Math.abs(dt - med) > 0.08 * med).length;
    expect(slips).toBe(0);
  });

  it("detects downbeats on a four-on-the-floor full mix with equal kicks, 16th hats, and bar-1 chord changes", () => {
    const sig = synthesizeFullMix({
      durationSec: 32,
      bpmAtTime: () => 144,
      sixteenthHats: true,
      barChords: true,
    });
    const r = analyzeStemSamples(sig.samples, SR);
    expect(r.status).toBe("OK");
    expect(r.analysis.gridOnsetAgreement).toBeGreaterThan(0.5);
    expect(r.bpmConfidence).toBeGreaterThan(0.4);
    expect(r.downbeatConfidence).toBeGreaterThan(0.1);
    expect(r.warnings).not.toContain("DOWNBEAT_LOW_CONFIDENCE");

    // Downbeats should align with chord-change bar starts (every 4th ground-truth beat)
    const barStarts = sig.beatTimes.filter((_, idx) => idx % 4 === 0);
    let matched = 0;
    for (const db of r.downbeats) {
      const j = nearestIndex(barStarts, db);
      if (j >= 0 && Math.abs(barStarts[j] - db) <= 0.05) matched++;
    }
    expect(matched / Math.max(1, r.downbeats.length)).toBeGreaterThan(0.8);
  });

  it("keeps bpmConfidence low on long (45 s) non-rhythmic irregular transients (no confidence inflation)", () => {
    const sr = SR;
    const duration = 45;
    const n = sr * duration;
    const samples = new Float32Array(n);
    const rand = lcg(999123);
    let t = 0.2;
    while (t < duration - 0.2) {
      const start = Math.round(t * sr);
      const len = Math.round(0.05 * sr);
      const amp = 0.3 + 0.5 * rand();
      for (let i = 0; i < len && start + i < n; i++) {
        const u = i / sr;
        samples[start + i] += amp * Math.sin(2 * Math.PI * (65 + 70 * Math.exp(-u * 35)) * u) * Math.exp(-u * 35);
      }
      t += 0.17 + 0.71 * rand();
    }
    const r = analyzeStemSamples(samples, sr);
    const confident = r.status === "OK" && r.bpmConfidence >= 0.3;
    expect(confident).toBe(false);
  });

  it("estimateLocalTempo leaves short (< 36 s) buffers untouched", () => {
    const sig = synthesizeFullMix({ durationSec: 16, bpmAtTime: () => 128 });
    const env = computeOnsetEnvelope(sig.samples, SR);
    const lt = estimateLocalTempo(env, 60 / 128);
    expect(lt.localPeriods).toBeNull();
  });
});
