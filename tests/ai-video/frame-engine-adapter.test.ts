import { describe, expect, it } from "vitest";
import { planSampleIndexes, sampleIndexAtTime, ticksToUs } from "../../src/core/frame-engine";
import { sourceTimeSec } from "../../src/core/exporter/frame-source";
import type { ExportClip } from "../../src/core/exporter/types";
import type { AfeMovie, AfeSample } from "../../src/core/frame-engine";
import {
  adaptScenesToFrameEngine,
  firstFrameAtOrAfter,
  frameRequestsForScene,
  isValidProfileFrameCount,
  MAX_ADAPTER_FPS,
  MAX_ADAPTER_SCENES,
  modelFrameIndexAt,
  validateSceneTimeline,
  type FrameEngineAdapterOutcome,
  type FrameEnginePlan,
  type FrameRequestsOutcome,
} from "../../src/ai-video/frameEngineAdapter";
import { videoClipAt } from "../../src/core/exporter/job";
import type { ExportJob } from "../../src/core/exporter/types";
import {
  analyzeStemSamples,
  frameCountFor,
  mixToMono,
  parseWav,
  validFrameCounts,
  VIDEO_MODEL_PROFILES,
  type SceneSegment,
  type StemBeatSlicerResult,
  type VideoModelProfile,
} from "../../src/ai-video/stemBeatSlicer";

// Synthetic, deterministic inputs. The real drum stem test at the end only runs
// when the converted WAV exists in /tmp (audio is never committed).

const SR = 48000;
const WAN = VIDEO_MODEL_PROFILES["wan-2.1"]!;
const LTX = VIDEO_MODEL_PROFILES["ltx-video"]!;
const GEN = VIDEO_MODEL_PROFILES["generic-24"]!;

function lcg(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function sceneFrom(index: number, startTime: number, endTime: number, profile: VideoModelProfile): SceneSegment {
  const duration = endTime - startTime;
  const fit = frameCountFor(duration, profile);
  return {
    index,
    startTime,
    endTime,
    duration,
    frameCount: fit.frameCount,
    frameDuration: fit.frameDuration,
    frameResidual: fit.frameResidual,
    energy: 0.5,
    beatPosition: 1,
    barPosition: index,
    beatIndex: index * 4,
    startKind: index === 0 ? "start" : "downbeat",
    endKind: "downbeat",
    sectionType: null,
  };
}

/** Result with n scenes. Boundaries are arbitrary floats (beat times at a non integer tempo). */
function makeResult(n: number, profile: VideoModelProfile, seed = 7, start = 0.2731): StemBeatSlicerResult {
  const rnd = lcg(seed);
  const maxDur = Math.min(6, profile.maxFrames / profile.fps);
  const times = [start];
  for (let i = 0; i < n; i++) times.push(times[i]! + 3 + rnd() * (maxDur - 3 - 1e-6));
  const scenes = [];
  for (let i = 0; i < n; i++) scenes.push(sceneFrom(i, times[i]!, times[i + 1]!, profile));
  const duration = times[n]! + 1.234;
  return {
    version: "test",
    status: "OK",
    warnings: [],
    sampleRate: SR,
    duration,
    bpm: 145.08,
    bpmConfidence: 0.9,
    bpmCandidates: [],
    beatPeriodSec: 60 / 145.08,
    beats: [],
    downbeats: [],
    downbeatConfidence: 0.5,
    downbeatPhaseScores: [],
    barPhase: 0,
    localBpmRange: null,
    beatsPerBar: 4,
    onsets: [],
    scenes,
    profile,
    analysis: { hopSize: 512, frameSize: 2048, frameRate: SR / 512, gridOnsetAgreement: 1 },
  };
}

function okPlan(out: FrameEngineAdapterOutcome): FrameEnginePlan {
  if (!out.ok) throw new Error(`${out.error.code}: ${out.error.message}`);
  return out.plan;
}

function okRequests(out: FrameRequestsOutcome) {
  if (!out.ok) throw new Error(`${out.error.code}: ${out.error.message}`);
  return out.requests;
}

/** Minimal one-track job so the test can call the real videoClipAt without editing the exporter. */
function jobFromPlan(plan: FrameEnginePlan, fps: number): ExportJob {
  const clips = plan.scenes.map((s) => ({
    id: `s${s.sceneIndex}`,
    trackId: "V1" as const,
    kind: "video" as const,
    startMs: s.clipWindowMs.startMs,
    endMs: s.clipWindowMs.startMs + s.clipWindowMs.durationMs,
    sourceUrl: "blob:adapter-test",
    sourceInMs: s.clipWindowMs.sourceInMs,
    sourceOutMs: s.clipWindowMs.sourceOutMs,
    gain: 1,
    fadeInMs: 0,
    fadeOutMs: 0,
    rate: 1,
    missing: false,
    label: `s${s.sceneIndex}`,
  }));
  const endMs = clips.length ? clips[clips.length - 1]!.endMs : 0;
  return {
    id: "adapter-test",
    projectId: "adapter-test",
    projectName: "adapter-test",
    startMs: 0,
    endMs,
    durationMs: endMs,
    width: 16,
    height: 16,
    fps,
    fileName: "adapter-test.mp4",
    tracks: [{ id: "V1", kind: "video", pan: 0, clips }],
    visualizer: { enabled: false, muted: true, sceneId: "spectrum-bars" },
    frontVideoTrackId: "V1",
  };
}

/** Brute force oracle: the scene owning frame f is the one with start <= f / fps < end (exact rational test). */
function ownerOf(f: number, fps: number, plan: FrameEnginePlan): number {
  for (const s of plan.scenes) {
    if (f * SR >= s.start.sample * fps && f * SR < s.end.sample * fps) return s.sceneIndex;
  }
  return -1;
}

/** Constant rate synthetic model clip in the Frame Engine's own AfeMovie shape. */
function modelMovie(frameCount: number, fps: number): AfeMovie {
  const ticks = 1000;
  const samples: AfeSample[] = [];
  for (let k = 0; k < frameCount; k++) {
    samples.push({ index: k, byteOffset: 0, byteSize: 1, dtsTimescale: k * ticks, ptsTimescale: k * ticks, durationTimescale: ticks, isKeyframe: k === 0 });
  }
  return {
    timescale: fps * ticks,
    editListOffset: 0,
    width: 16,
    height: 16,
    sampleCount: frameCount,
    durationSec: frameCount / fps,
    fpsHint: fps,
    samples,
    presentation: samples,
    keyframeIndices: [0],
    cttsVersion: null,
    cttsKind: "absent",
    maxReorderSamples: 0,
    avc: { codec: "avc1.42E01E", description: new Uint8Array(0), width: 16, height: 16, nalLengthSize: 4, profileIndication: 66, profileCompatibility: 0, levelIndication: 30 },
    bytes: new Uint8Array(0),
  };
}

describe("frameEngineAdapter: mapping", () => {
  it("maps every scene to sample, us and frame boundaries computed from absolute time", () => {
    const r = makeResult(12, WAN);
    const plan = okPlan(adaptScenesToFrameEngine(r, { outputFps: 24 }));
    expect(plan.scenes).toHaveLength(12);
    for (const [i, s] of plan.scenes.entries()) {
      const src = r.scenes[i]!;
      expect(s.start.sample).toBe(Math.round(src.startTime * SR));
      expect(s.end.sample).toBe(Math.round(src.endTime * SR));
      expect(Math.abs(s.start.timeSec - src.startTime)).toBeLessThanOrEqual(0.5 / SR + 1e-12);
      expect(s.start.us).toBe(ticksToUs(s.start.sample, SR));
      expect(s.start.frame).toBe(Math.ceil((s.start.sample * 24) / SR));
      expect(s.start.frameErrorSec).toBeGreaterThanOrEqual(0);
      expect(s.start.frameErrorSec).toBeLessThan(1 / 24);
      expect(s.timelineFrameCount).toBe(s.end.frame - s.start.frame);
      expect(s.model.frameCount).toBe(src.frameCount);
      expect(s.model.trimSec).toBeGreaterThanOrEqual(0);
      expect(s.model.framesUsed + s.model.framesTrimmed).toBe(s.model.frameCount);
      expect(s.model.lastFrameIndex).toBeLessThan(s.model.frameCount);
      expect(s.clipWindowMs.durationMs).toBeCloseTo(s.durationSec * 1000, 9);
      expect(s.clipWindowMs.sourceOutMs - s.clipWindowMs.sourceInMs).toBeCloseTo(s.clipWindowMs.durationMs, 9);
      expect(s.energy).toBe(src.energy);
      expect(s.beatPosition).toBe(src.beatPosition);
      expect(s.sectionType).toBeNull();
    }
    expect(plan.leadInSec).toBeCloseTo(0.2731, 4);
    expect(plan.tailSec).toBeCloseTo(1.234, 4);
  });

  it("neighbouring scenes share one boundary object value: no gap, no overlap on the frame grid", () => {
    const plan = okPlan(adaptScenesToFrameEngine(makeResult(50, LTX), { outputFps: 25 }));
    for (let i = 1; i < plan.scenes.length; i++) {
      expect(plan.scenes[i]!.start).toEqual(plan.scenes[i - 1]!.end);
    }
  });

  it("timeline offset shifts every boundary by exactly the offset samples, default is 0", () => {
    const r = makeResult(20, WAN);
    const a = okPlan(adaptScenesToFrameEngine(r, { outputFps: 30 }));
    const b = okPlan(adaptScenesToFrameEngine(r, { outputFps: 30, timelineOffsetSec: 12.5 }));
    expect(a.timelineOffsetSamples).toBe(0);
    expect(b.timelineOffsetSamples).toBe(12.5 * SR);
    for (let i = 0; i < a.scenes.length; i++) {
      expect(b.scenes[i]!.start.sample - a.scenes[i]!.start.sample).toBe(12.5 * SR);
      expect(b.scenes[i]!.start.frame - a.scenes[i]!.start.frame).toBe(375);
      expect(b.scenes[i]!.clipWindowMs.startMs).toBeCloseTo(a.scenes[i]!.clipWindowMs.startMs + 12500, 6);
    }
    expect(b.leadInSec).toBeCloseTo(a.leadInSec, 9);
  });

  it("non integer output fps uses the float path and still keeps every boundary error in [0, 1/fps)", () => {
    const fps = 30000 / 1001;
    const plan = okPlan(adaptScenesToFrameEngine(makeResult(120, GEN), { outputFps: fps }));
    for (const s of plan.scenes) {
      expect(s.start.frameErrorSec).toBeGreaterThanOrEqual(-1e-9);
      expect(s.start.frameErrorSec).toBeLessThan(1 / fps);
    }
  });

  it("firstFrameAtOrAfter is exact on frame aligned samples", () => {
    expect(firstFrameAtOrAfter(48000, SR, 24)).toBe(24);
    expect(firstFrameAtOrAfter(2000, SR, 24)).toBe(1);
    expect(firstFrameAtOrAfter(2001, SR, 24)).toBe(2);
    expect(firstFrameAtOrAfter(0, SR, 25)).toBe(0);
    expect(firstFrameAtOrAfter(1, SR, 25)).toBe(1);
  });

  it("isValidProfileFrameCount matches validFrameCounts for Wan and LTX", () => {
    for (const p of [WAN, LTX]) {
      const set = new Set(validFrameCounts(p));
      for (let c = 0; c <= p.maxFrames + 10; c++) expect(isValidProfileFrameCount(c, p)).toBe(set.has(c));
    }
  });
});

describe("frameEngineAdapter: drift over 100+ scenes", () => {
  for (const fps of [24, 25, 16, 30]) {
    for (const profile of [WAN, LTX]) {
      it(`${fps} fps, ${profile.id}, 160 scenes at 48 kHz: frame ownership equals the exact oracle, no drift`, () => {
        const r = makeResult(160, profile, fps * 31 + profile.fps);
        const plan = okPlan(adaptScenesToFrameEngine(r, { outputFps: fps, timelineOffsetSec: 3.3 }));
        expect(plan.stats.boundaries).toBe(161);
        expect(plan.stats.maxFrameErrorSec).toBeLessThan(1 / fps);
        expect(plan.stats.maxUsErrorSec).toBeLessThanOrEqual(0.5e-6 + 1e-12);
        expect(plan.stats.totalSceneFrames).toBe(plan.lastFrame - plan.firstFrame);
        // Absolute rule holds for the very last boundary (no accumulated error after 160 scenes).
        const last = plan.scenes[plan.scenes.length - 1]!;
        expect(last.end.frame).toBe(Math.ceil(((r.scenes[159]!.endTime + 3.3) * fps) - 1e-9));
        // Every frame in range has exactly one owner and it is the adapter's scene.
        let k = 0;
        for (const s of plan.scenes) {
          for (let f = s.start.frame; f < s.end.frame; f++) {
            expect(ownerOf(f, fps, plan)).toBe(s.sceneIndex);
            k++;
          }
        }
        expect(k).toBe(plan.stats.totalSceneFrames);
      });
    }
  }

  it("cumulative rounding really drifts on the same data while the adapter stays within one frame", () => {
    const r = makeResult(200, LTX, 99);
    const fps = 25;
    const plan = okPlan(adaptScenesToFrameEngine(r, { outputFps: fps }));
    let cum = Math.round(r.scenes[0]!.startTime * fps);
    let worst = 0;
    for (let i = 0; i < r.scenes.length; i++) {
      cum += Math.round(r.scenes[i]!.duration * fps);
      worst = Math.max(worst, Math.abs(cum / fps - r.scenes[i]!.endTime));
    }
    expect(worst).toBeGreaterThan(1 / fps); // naive approach exceeds one frame
    expect(plan.stats.maxFrameErrorSec).toBeLessThan(1 / fps);
  });
});

describe("frameEngineAdapter: Frame Engine API compatibility", () => {
  for (const [fps, profile] of [
    [24, WAN],
    [30, WAN],
    [25, LTX],
    [24, LTX],
    [16, WAN],
  ] as const) {
    it(`model frame indexes at ${fps} fps for ${profile.id} equal the engine's sampleIndexAtTime / planSampleIndexes`, () => {
      const plan = okPlan(adaptScenesToFrameEngine(makeResult(30, profile, 5), { outputFps: fps }));
      for (const s of plan.scenes) {
        const req = okRequests(frameRequestsForScene(s, fps));
        expect(req.timelineFrames).toHaveLength(s.timelineFrameCount);
        const movie = modelMovie(s.model.frameCount, profile.fps);
        const engine = planSampleIndexes(movie, req.sourceTimesSec);
        expect(engine).toEqual(req.modelFrameIndexes);
        for (let i = 0; i < req.sourceTimesSec.length; i++) {
          expect(sampleIndexAtTime(movie, req.sourceTimesSec[i]!)).toBe(req.modelFrameIndexes[i]);
          expect(req.sourceTimesSec[i]!).toBeLessThan(s.durationSec);
          if (i > 0) expect(req.modelFrameIndexes[i]!).toBeGreaterThanOrEqual(req.modelFrameIndexes[i - 1]!);
        }
        expect(req.modelFrameIndexes[0]).toBe(s.model.firstFrameIndex);
        expect(req.modelFrameIndexes[req.modelFrameIndexes.length - 1]).toBe(s.model.lastFrameIndex);
        // Trim only: never read beyond the generated clip.
        expect(s.model.lastFrameIndex).toBeLessThanOrEqual(s.model.frameCount - 1);
      }
    });
  }

  for (const fps of [24, 25, 30]) {
    it(`clipWindowMs reproduces the exporter's own ownership rule and sourceTimeSec at ${fps} fps`, () => {
      // Random boundaries plus frame aligned ones (exact float equality cases).
      const r = makeResult(60, LTX, fps);
      const aligned = makeResult(4, GEN, 1, 1);
      const t = [1, 1 + 4, 1 + 8.5, 1 + 13, 1 + 17.5];
      aligned.scenes = t.slice(0, 4).map((x, i) => sceneFrom(i, x, t[i + 1]!, GEN));
      aligned.duration = 20;
      for (const res of [r, aligned]) {
        const plan = okPlan(adaptScenesToFrameEngine(res, { outputFps: fps, timelineOffsetSec: 0.5 }));
        const job = jobFromPlan(plan, fps);
        for (const s of plan.scenes) {
          const w = s.clipWindowMs;
          const clip = { startMs: w.startMs, endMs: w.startMs + w.durationMs, sourceInMs: w.sourceInMs, sourceOutMs: w.sourceOutMs, rate: 1 } as ExportClip;
          const req = okRequests(frameRequestsForScene(s, fps));
          for (let f = s.start.frame - 1; f <= s.end.frame; f++) {
            // No exported timeMs helper exists in the exporter (webcodecs.ts inlines
            // `(i / fps) * 1000` at every call site). The formula is kept here so
            // the real videoClipAt can be called at the same instants. Exporter
            // and frame-engine files are not edited.
            const timeMs = (f / fps) * 1000;
            const hit = videoClipAt(job, timeMs);
            const owned = hit?.id === `s${s.sceneIndex}`;
            expect(owned).toBe(f >= s.start.frame && f < s.end.frame);
          }
          for (let k = 0; k < req.timelineFrames.length; k++) {
            const exp = sourceTimeSec(clip, (req.timelineFrames[k]! / fps) * 1000, fps);
            expect(req.sourceTimesSec[k]!).toBeCloseTo(exp, 9);
          }
        }
      }
    });
  }

  it("modelFrameIndexAt clamps into [0, frameCount - 1]", () => {
    expect(modelFrameIndexAt(-1, 16, 81)).toBe(0);
    expect(modelFrameIndexAt(100, 16, 81)).toBe(80);
    expect(modelFrameIndexAt(0.0625, 16, 81)).toBe(1);
    expect(modelFrameIndexAt(0.0624, 16, 81)).toBe(0);
  });
});

describe("frameEngineAdapter: validation (fail closed, typed)", () => {
  const base = () => makeResult(10, WAN);
  const code = (out: FrameEngineAdapterOutcome) => (out.ok ? "OK" : out.error.code);

  it("gap and overlap between scenes are detected at sample resolution", () => {
    const g = base();
    g.scenes[4] = sceneFrom(4, g.scenes[4]!.startTime + 2 / SR, g.scenes[4]!.endTime, WAN);
    const out = adaptScenesToFrameEngine(g, { outputFps: 24 });
    expect(code(out)).toBe("GAP");
    expect(out.ok ? null : out.error.sceneIndex).toBe(4);
    const o = base();
    o.scenes[6] = sceneFrom(6, o.scenes[6]!.startTime - 0.01, o.scenes[6]!.endTime, WAN);
    expect(code(adaptScenesToFrameEngine(o, { outputFps: 24 }))).toBe("OVERLAP");
    // Sub half sample float noise is not a gap.
    const n = base();
    n.scenes[3] = sceneFrom(3, n.scenes[3]!.startTime + 0.2 / SR, n.scenes[3]!.endTime, WAN);
    expect(code(adaptScenesToFrameEngine(n, { outputFps: 24 }))).toBe("OK");
  });

  it("non monotonic, out of bounds, index and duration errors", () => {
    const a = base();
    a.scenes[2] = { ...a.scenes[2]!, endTime: a.scenes[2]!.startTime };
    expect(code(adaptScenesToFrameEngine(a, { outputFps: 24 }))).toBe("NON_MONOTONIC");
    const b = base();
    b.duration = b.scenes[9]!.endTime - 0.1;
    expect(code(adaptScenesToFrameEngine(b, { outputFps: 24 }))).toBe("OUT_OF_BOUNDS");
    const c = base();
    c.scenes[0] = { ...c.scenes[0]!, startTime: -0.01 };
    expect(code(adaptScenesToFrameEngine(c, { outputFps: 24 }))).toBe("OUT_OF_BOUNDS");
    const d = base();
    d.scenes[5] = { ...d.scenes[5]!, index: 7 };
    expect(code(adaptScenesToFrameEngine(d, { outputFps: 24 }))).toBe("INDEX_MISMATCH");
    const e = base();
    e.scenes[1] = { ...e.scenes[1]!, duration: e.scenes[1]!.duration + 0.01 };
    expect(code(adaptScenesToFrameEngine(e, { outputFps: 24 }))).toBe("DURATION_MISMATCH");
    const f = base();
    f.scenes[1] = { ...f.scenes[1]!, startTime: NaN };
    expect(code(adaptScenesToFrameEngine(f, { outputFps: 24 }))).toBe("NON_FINITE_TIME");
    const g = base();
    g.scenes = [g.scenes[1]!, g.scenes[0]!].map((s, i) => ({ ...s, index: i }));
    expect(code(adaptScenesToFrameEngine(g, { outputFps: 24 }))).toBe("NON_MONOTONIC");
  });

  it("frame count, profile and coverage errors (never stretch)", () => {
    const a = base();
    a.scenes[0] = { ...a.scenes[0]!, frameCount: 80, frameDuration: 80 / 16, frameResidual: 80 / 16 - a.scenes[0]!.duration };
    expect(code(adaptScenesToFrameEngine(a, { outputFps: 24 }))).toBe("FRAME_COUNT_INVALID");
    const b = base();
    b.scenes[0] = { ...b.scenes[0]!, frameDuration: b.scenes[0]!.frameDuration + 0.1 };
    expect(code(adaptScenesToFrameEngine(b, { outputFps: 24 }))).toBe("PROFILE_MISMATCH");
    const c = base();
    const s = c.scenes[0]!;
    c.scenes[0] = { ...s, frameCount: 5, frameDuration: 5 / 16, frameResidual: 5 / 16 - s.duration };
    expect(code(adaptScenesToFrameEngine(c, { outputFps: 24 }))).toBe("FRAME_COVERAGE_SHORT");
    const d = base();
    d.profile = { ...WAN, fps: 0 };
    expect(code(adaptScenesToFrameEngine(d, { outputFps: 24 }))).toBe("INVALID_PROFILE");
  });

  it("invalid result, status, fps, offset and empty input", () => {
    expect(code(adaptScenesToFrameEngine(null as unknown as StemBeatSlicerResult, { outputFps: 24 }))).toBe("INVALID_INPUT");
    expect(code(adaptScenesToFrameEngine(base(), null as unknown as { outputFps: number }))).toBe("INVALID_INPUT");
    expect(code(adaptScenesToFrameEngine({ ...base(), status: "SCENE_PLAN_INFEASIBLE" }, { outputFps: 24 }))).toBe("RESULT_NOT_OK");
    expect(code(adaptScenesToFrameEngine({ ...base(), scenes: [] }, { outputFps: 24 }))).toBe("NO_SCENES");
    for (const fps of [0, -24, NaN, Infinity, 1001, MAX_ADAPTER_FPS + 1]) {
      expect(code(adaptScenesToFrameEngine(base(), { outputFps: fps }))).toBe("INVALID_FPS");
    }
    expect(code(adaptScenesToFrameEngine(base(), { outputFps: MAX_ADAPTER_FPS }))).toBe("OK");
    expect(MAX_ADAPTER_FPS).toBe(240);
    for (const off of [-1, NaN, Infinity, 1e9]) {
      expect(code(adaptScenesToFrameEngine(base(), { outputFps: 24, timelineOffsetSec: off }))).toBe("INVALID_OFFSET");
    }
    expect(code(adaptScenesToFrameEngine({ ...base(), sampleRate: 1000 }, { outputFps: 24 }))).toBe("INVALID_INPUT");
    expect(code(adaptScenesToFrameEngine({ ...base(), sampleRate: 44100.5 }, { outputFps: 24 }))).toBe("INVALID_INPUT");
    expect(code(adaptScenesToFrameEngine({ ...base(), duration: NaN }, { outputFps: 24 }))).toBe("INVALID_INPUT");
    expect(code(adaptScenesToFrameEngine({ ...base(), scenes: [null as unknown as SceneSegment] }, { outputFps: 24 }))).toBe("INVALID_INPUT");
  });

  it("a scene shorter than one output frame fails closed", () => {
    const r = makeResult(3, GEN);
    expect(code(adaptScenesToFrameEngine(r, { outputFps: 0.1 }))).toBe("SCENE_BELOW_ONE_FRAME");
  });

  it("more than MAX_ADAPTER_SCENES is INVALID_INPUT, the cap itself is accepted by validateSceneTimeline", () => {
    // Tiny maxFrames so validFrameCounts stays small (generic-24 has maxFrames 100000).
    const compact: VideoModelProfile = { id: "compact", label: "c", fps: 24, frameStep: 1, frameOffset: 0, minFrames: 1, maxFrames: 24, assumption: "" };
    const many = (n: number) => {
      const r = makeResult(2, compact);
      const scenes = [];
      for (let i = 0; i < n; i++) scenes.push(sceneFrom(i, i * 0.05, (i + 1) * 0.05, compact));
      r.scenes = scenes;
      r.duration = n * 0.05 + 1;
      r.profile = compact;
      return r;
    };
    const over = many(MAX_ADAPTER_SCENES + 1);
    expect(code(adaptScenesToFrameEngine(over, { outputFps: 24 }))).toBe("INVALID_INPUT");
    const cap = many(MAX_ADAPTER_SCENES);
    expect(validateSceneTimeline({ scenes: cap.scenes, sampleRate: SR, duration: cap.duration, profile: compact })).toBeNull();
    expect(MAX_ADAPTER_SCENES).toBe(10_000);
  });

  it("frameRequestsForScene rejects invalid fps with a typed error and does not invent frames", () => {
    const plan = okPlan(adaptScenesToFrameEngine(makeResult(4, WAN), { outputFps: 24 }));
    const scene = plan.scenes[0]!;
    for (const fps of [0, -24, NaN, Infinity, MAX_ADAPTER_FPS + 1]) {
      const out = frameRequestsForScene(scene, fps);
      expect(out.ok).toBe(false);
      if (!out.ok) {
        expect(out.error.code).toBe("INVALID_FPS");
        expect(out.error.sceneIndex).toBe(scene.sceneIndex);
      }
    }
    const ok = frameRequestsForScene(scene, 24);
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.requests.timelineFrames).toHaveLength(scene.timelineFrameCount);
  });

  it("validateSceneTimeline returns null for a valid slicer timeline and does not mutate input", () => {
    const r = makeResult(40, LTX);
    const before = JSON.stringify(r);
    expect(validateSceneTimeline({ scenes: r.scenes, sampleRate: SR, duration: r.duration, profile: LTX })).toBeNull();
    adaptScenesToFrameEngine(r, { outputFps: 24 });
    expect(JSON.stringify(r)).toBe(before);
  });
});

describe("frameEngineAdapter: determinism and end to end", () => {
  it("same input gives deep equal output and identical SHA-256", async () => {
    const r = makeResult(150, WAN);
    const a = adaptScenesToFrameEngine(r, { outputFps: 25, timelineOffsetSec: 1 });
    const b = adaptScenesToFrameEngine(structuredClone(r), { outputFps: 25, timelineOffsetSec: 1 });
    expect(a).toEqual(b);
    const h = async (x: unknown) =>
      Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(x)))))
        .map((v) => v.toString(16).padStart(2, "0"))
        .join("");
    expect(await h(a)).toBe(await h(b));
  });

  it("maps a real slicer result of a synthetic 144 BPM kick train", () => {
    const sr = 22050;
    const dur = 40;
    const x = new Float32Array(sr * dur);
    const period = 60 / 144;
    for (let k = 0; k * period < dur - 0.3; k++) {
      const s0 = Math.round((0.5 + k * period) * sr);
      const amp = k % 4 === 0 ? 1 : 0.55;
      for (let i = 0; i < 0.2 * sr && s0 + i < x.length; i++) {
        const t = i / sr;
        x[s0 + i] += amp * Math.sin(2 * Math.PI * (50 + 100 * Math.exp(-t * 30)) * t) * Math.exp(-t * 12);
      }
    }
    for (const p of ["wan-2.1", "ltx-video"]) {
      const r = analyzeStemSamples(x, sr, { modelProfile: p });
      expect(r.status).toBe("OK");
      for (const fps of [24, 25, 30]) {
        const plan = okPlan(adaptScenesToFrameEngine(r, { outputFps: fps }));
        expect(plan.scenes).toHaveLength(r.scenes.length);
        expect(plan.stats.totalSceneFrames).toBe(plan.lastFrame - plan.firstFrame);
      }
    }
  });
});

// Node builtin fs without @types/node (tsconfig has only vite/client types). Absent outside Node.
type MiniProc = {
  env?: Record<string, string | undefined>;
  getBuiltinModule?: (id: string) => unknown;
};
type MiniFs = { existsSync(p: string): boolean; readFileSync(p: string): Uint8Array };
const nodeProc = (globalThis as { process?: MiniProc }).process;
const nodeFs = nodeProc?.getBuiltinModule?.("node:fs") as MiniFs | undefined;
// Override the local stem path with SBS_DRUMS_WAV. Default stays /tmp/sbs/martin-drums.wav.
// Missing file: describe.skipIf, the suite is skipped cleanly (not a red, not a silent green).
const envWav = nodeProc?.env?.SBS_DRUMS_WAV;
const REAL_WAV = envWav && envWav.length > 0 ? envWav : "/tmp/sbs/martin-drums.wav";
const realAvailable = !!nodeFs && nodeFs.existsSync(REAL_WAV);
const readFileSync = (p: string): Uint8Array => nodeFs!.readFileSync(p);
describe.skipIf(!realAvailable)("frameEngineAdapter: real drum stem (local only, not committed)", () => {
  it("maps the real Wan and LTX results at 16/24/25/30 fps without errors", () => {
    const buf = parseWav(new Uint8Array(readFileSync(REAL_WAV)));
    const mono = mixToMono(buf);
    for (const p of ["wan-2.1", "ltx-video"]) {
      const r = analyzeStemSamples(mono, buf.sampleRate, { modelProfile: p });
      expect(r.status).toBe("OK");
      for (const fps of [24, 25, 30, 16]) {
        const plan = okPlan(adaptScenesToFrameEngine(r, { outputFps: fps }));
        expect(plan.stats.maxFrameErrorSec).toBeLessThan(1 / fps);
        expect(plan.stats.totalSceneFrames).toBe(plan.lastFrame - plan.firstFrame);
        for (const s of plan.scenes) expect(s.model.lastFrameIndex).toBeLessThan(s.model.frameCount);
      }
    }
  }, 120_000);
});
