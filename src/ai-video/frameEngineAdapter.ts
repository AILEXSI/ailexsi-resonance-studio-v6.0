/**
 * Frame Engine Adapter (Stem Beat Analysis, phase "adapter").
 *
 * Pure, deterministic mapping of StemBeatSlicer scenes onto the timebases the
 * AILEXSI Frame Engine and the exporter already use. It works strictly from
 * the OUTSIDE: it only imports public, unchanged Frame Engine helpers
 * (`ticksToUs`, `mapTimestampIntoTimescale`) and returns plain data. Nothing
 * is persisted, nothing touches a project file, no clip is created.
 *
 * Timebases:
 *   - Audio: integer samples at result.sampleRate (the canonical boundary key).
 *   - Microseconds: integer us via the engine's own `ticksToUs(samples, sampleRate)`.
 *   - Output timeline: frame i sits at i / outputFps (exporter convention,
 *     webcodecs.ts `timeMs = (i / fps) * 1000`). A scene owns every output
 *     frame whose time lies in [start, end), so its first frame is
 *     ceil(start * fps). Every boundary is computed from its ABSOLUTE time,
 *     never by adding rounded durations, so there is no drift accumulation.
 *     Neighbouring scenes share one boundary value, so gaps and overlaps on
 *     the frame grid are impossible by construction.
 *   - Model clip: the generated clip (frameCount frames at profile.fps) is
 *     sampled at the exporter's frame centre convention (frame-source.ts
 *     `sourceTimeSec`: offset + half an output frame, clamped to sourceOut - 1 ms)
 *     and the model frame index is the last frame with pts <= t, exactly like
 *     the engine's `sampleIndexAtTime`. The clip is trimmed at the end, never
 *     stretched.
 *
 * Wan and LTX profiles are ASSUMPTIONS (see VIDEO_MODEL_PROFILES).
 */

import { mapTimestampIntoTimescale, ticksToUs } from "../core/frame-engine";
import {
  MAX_DURATION_SEC,
  MAX_SAMPLE_RATE,
  MIN_SAMPLE_RATE,
  resolveProfile,
  type SceneSegment,
  type StemBeatSlicerResult,
  type VideoModelProfile,
} from "./stemBeatSlicer";

export const FRAME_ENGINE_ADAPTER_VERSION = "adapter-1.0.0";

/** Upper bound for output and model fps.
 *  240 covers every documented profile (Wan 16, LTX 24/25, generic 24, exporter 24/25/30)
 *  and NTSC 30000/1001, with headroom, without allowing a 1000 fps input to inflate
 *  frameRequestsForScene arrays. */
export const MAX_ADAPTER_FPS = 240;
/** Upper bound for the number of scenes in one plan. Beyond this: INVALID_INPUT. */
export const MAX_ADAPTER_SCENES = 10_000;
/** Upper bound for the explicit timeline offset (24 h). */
export const MAX_TIMELINE_OFFSET_SEC = 24 * 60 * 60;
/** Tolerance for float invariants that the slicer derives arithmetically. */
const FLOAT_EPS = 1e-6;
/** Timescale multiplier for the synthetic constant-rate model clip (pts = k * 1000). */
const MODEL_TICKS_PER_FRAME = 1000;
/** Exporter clamp: sourceOutMs - 1 (frame-source.ts). */
const SOURCE_OUT_GUARD_SEC = 0.001;

export type FrameEngineAdapterErrorCode =
  | "INVALID_INPUT"
  | "RESULT_NOT_OK"
  | "NO_SCENES"
  | "INVALID_FPS"
  | "INVALID_OFFSET"
  | "INVALID_PROFILE"
  | "NON_FINITE_TIME"
  | "INDEX_MISMATCH"
  | "NON_MONOTONIC"
  | "GAP"
  | "OVERLAP"
  | "OUT_OF_BOUNDS"
  | "DURATION_MISMATCH"
  | "FRAME_COUNT_INVALID"
  | "PROFILE_MISMATCH"
  | "FRAME_COVERAGE_SHORT"
  | "SCENE_BELOW_ONE_FRAME"
  | "RANGE_OVERFLOW";

export interface FrameEngineAdapterError {
  code: FrameEngineAdapterErrorCode;
  message: string;
  /** Scene index the error refers to, null for plan level errors. */
  sceneIndex: number | null;
}

export interface FrameEngineAdapterOptions {
  /** Output timeline fps (exporter uses 24, 25 or 30). Model profile fps is used for the model clip. */
  outputFps: number;
  /** Explicit timeline position of audio time 0 (clip start), seconds. Default 0. Quantized to one audio sample. */
  timelineOffsetSec?: number;
}

/** Boundary quantization of one scene edge on the output frame grid. */
export interface AdaptedBoundary {
  /** Exact musical time on the timeline (offset included), seconds. */
  timeSec: number;
  /** Absolute audio sample index (offset included). */
  sample: number;
  /** Integer microseconds via Frame Engine `ticksToUs(sample, sampleRate)`. */
  us: number;
  /** First output frame at or after timeSec. */
  frame: number;
  /** frame / outputFps - timeSec, in [0, 1 / outputFps). */
  frameErrorSec: number;
}

export interface AdaptedScene {
  sceneIndex: number;
  start: AdaptedBoundary;
  end: AdaptedBoundary;
  /** Exact musical duration (end.timeSec - start.timeSec). */
  durationSec: number;
  /** Output frames owned by this scene: [start.frame, end.frame). */
  timelineFrameCount: number;
  /** Clip window as plain data in the project's ms units (NOT inserted, NOT persisted). */
  clipWindowMs: { startMs: number; durationMs: number; sourceInMs: number; sourceOutMs: number };
  model: {
    profileId: string;
    fps: number;
    /** Frames to generate (valid for the profile). */
    frameCount: number;
    /** frameCount / fps. */
    frameDurationSec: number;
    /** Seconds trimmed at the end (frameDuration - duration, >= 0). */
    trimSec: number;
    /** Model frames actually sampled by the output frames (1 + last index). */
    framesUsed: number;
    /** frameCount - framesUsed: whole model frames never shown. */
    framesTrimmed: number;
    /** Index of the first and last model frame sampled. */
    firstFrameIndex: number;
    lastFrameIndex: number;
  };
  energy: number;
  beatPosition: number | null;
  barPosition: number | null;
  sectionType: string | null;
}

export interface FrameEnginePlanStats {
  boundaries: number;
  maxFrameErrorSec: number;
  meanFrameErrorSec: number;
  /** Max |us - timeSec * 1e6| over all boundaries (integer us rounding). */
  maxUsErrorSec: number;
  minTimelineFrames: number;
  maxTimelineFrames: number;
  /** Sum of timelineFrameCount; equals lastFrame - firstFrame (no drift). */
  totalSceneFrames: number;
}

export interface FrameEnginePlan {
  version: string;
  outputFps: number;
  sampleRate: number;
  timelineOffsetSec: number;
  timelineOffsetSamples: number;
  audioDurationSec: number;
  profile: VideoModelProfile;
  /** Uncovered audio before the first scene and after the last one, seconds. */
  leadInSec: number;
  tailSec: number;
  firstFrame: number;
  /** Exclusive. */
  lastFrame: number;
  scenes: AdaptedScene[];
  stats: FrameEnginePlanStats;
}

export type FrameEngineAdapterOutcome =
  | { ok: true; plan: FrameEnginePlan }
  | { ok: false; error: FrameEngineAdapterError };

function fail(code: FrameEngineAdapterErrorCode, message: string, sceneIndex: number | null = null): FrameEngineAdapterOutcome {
  return { ok: false, error: { code, message, sceneIndex } };
}

function isFiniteNumber(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

function validFps(fps: unknown): fps is number {
  return isFiniteNumber(fps) && fps > 0 && fps <= MAX_ADAPTER_FPS;
}

/** First output frame i with i / fps >= sample / sampleRate. Exact integer math for integer fps. */
export function firstFrameAtOrAfter(sample: number, sampleRate: number, fps: number): number {
  if (Number.isInteger(fps)) {
    // sample * fps < 2^53 is checked by the caller (RANGE_OVERFLOW).
    return Math.ceil((sample * fps) / sampleRate);
  }
  return Math.ceil((sample / sampleRate) * fps - 1e-9);
}

/** Frame membership arithmetic, same rule as validFrameCounts without building the list. */
export function isValidProfileFrameCount(count: number, profile: VideoModelProfile): boolean {
  return (
    Number.isInteger(count) &&
    count >= profile.minFrames &&
    count <= profile.maxFrames &&
    count >= profile.frameOffset &&
    (count - profile.frameOffset) % profile.frameStep === 0
  );
}

/**
 * Validates the slicer scene timeline against itself, the audio bounds and the
 * model profile. Returns null when it is valid. Fail closed: the first problem wins.
 */
export function validateSceneTimeline(input: {
  scenes: readonly SceneSegment[];
  sampleRate: number;
  duration: number;
  profile: VideoModelProfile;
}): FrameEngineAdapterError | null {
  const { scenes, sampleRate: sr, duration, profile } = input;
  const err = (code: FrameEngineAdapterErrorCode, message: string, sceneIndex: number | null = null) => ({
    code,
    message,
    sceneIndex,
  });
  if (!Array.isArray(scenes)) return err("INVALID_INPUT", "scenes is not an array");
  if (scenes.length === 0) return err("NO_SCENES", "no scenes to map");
  if (scenes.length > MAX_ADAPTER_SCENES) {
    return err("INVALID_INPUT", `scene count ${scenes.length} exceeds MAX_ADAPTER_SCENES (${MAX_ADAPTER_SCENES})`);
  }
  if (!Number.isInteger(sr) || sr < MIN_SAMPLE_RATE || sr > MAX_SAMPLE_RATE) {
    return err("INVALID_INPUT", `sampleRate ${String(sr)} outside ${MIN_SAMPLE_RATE}..${MAX_SAMPLE_RATE}`);
  }
  if (!isFiniteNumber(duration) || duration <= 0 || duration > MAX_DURATION_SEC) {
    return err("INVALID_INPUT", `audio duration ${String(duration)} invalid`);
  }
  const halfSample = 0.5 / sr;
  let prevEndSample = -1;
  let prevStartSample = -1;
  for (let i = 0; i < scenes.length; i++) {
    const s = scenes[i] as SceneSegment | undefined;
    if (!s || typeof s !== "object") return err("INVALID_INPUT", `scene ${i} is not an object`, i);
    const nums = [s.startTime, s.endTime, s.duration, s.frameCount, s.frameDuration, s.frameResidual, s.energy];
    if (!nums.every(isFiniteNumber)) return err("NON_FINITE_TIME", `scene ${i} has a non finite field`, i);
    if (s.index !== i) return err("INDEX_MISMATCH", `scene at position ${i} has index ${String(s.index)}`, i);
    if (s.startTime < -halfSample || s.endTime > duration + halfSample) {
      return err("OUT_OF_BOUNDS", `scene ${i} [${s.startTime}, ${s.endTime}] outside audio 0..${duration}`, i);
    }
    const startSample = Math.round(s.startTime * sr);
    const endSample = Math.round(s.endTime * sr);
    if (endSample <= startSample) return err("NON_MONOTONIC", `scene ${i} ends at or before its start`, i);
    if (i > 0) {
      if (startSample <= prevStartSample) return err("NON_MONOTONIC", `scene ${i} starts before scene ${i - 1}`, i);
      if (startSample > prevEndSample) {
        return err("GAP", `gap of ${startSample - prevEndSample} samples before scene ${i}`, i);
      }
      if (startSample < prevEndSample) {
        return err("OVERLAP", `overlap of ${prevEndSample - startSample} samples before scene ${i}`, i);
      }
    }
    if (Math.abs(s.endTime - s.startTime - s.duration) > FLOAT_EPS) {
      return err("DURATION_MISMATCH", `scene ${i} duration ${s.duration} != end - start`, i);
    }
    if (!isValidProfileFrameCount(s.frameCount, profile)) {
      return err("FRAME_COUNT_INVALID", `scene ${i} frameCount ${s.frameCount} not valid for ${profile.id}`, i);
    }
    if (Math.abs(s.frameDuration - s.frameCount / profile.fps) > FLOAT_EPS) {
      return err("PROFILE_MISMATCH", `scene ${i} frameDuration does not match frameCount / ${profile.fps} fps`, i);
    }
    if (Math.abs(s.frameResidual - (s.frameDuration - s.duration)) > FLOAT_EPS) {
      return err("PROFILE_MISMATCH", `scene ${i} frameResidual != frameDuration - duration`, i);
    }
    if (s.frameCount / profile.fps < s.duration - FLOAT_EPS) {
      return err("FRAME_COVERAGE_SHORT", `scene ${i} needs stretching: ${s.frameCount} frames < ${s.duration} s`, i);
    }
    prevStartSample = startSample;
    prevEndSample = endSample;
  }
  return null;
}

/** Model frame index the engine would select at clip time t (last pts <= t, constant rate clip). */
export function modelFrameIndexAt(sourceSec: number, modelFps: number, frameCount: number): number {
  const timescale = modelFps * MODEL_TICKS_PER_FRAME;
  const t = mapTimestampIntoTimescale(sourceSec, timescale, 0);
  const idx = Math.floor(t / MODEL_TICKS_PER_FRAME + 1e-9);
  return Math.min(frameCount - 1, Math.max(0, idx));
}

/** Clip time sampled for output frame i of a scene (exporter frame centre convention). */
export function sourceTimeForFrame(frame: number, outputFps: number, sceneStartSec: number, sceneDurationSec: number): number {
  const offset = Math.max(0, frame / outputFps - sceneStartSec);
  const t = Math.min(offset + 0.5 / outputFps, sceneDurationSec - SOURCE_OUT_GUARD_SEC);
  return Math.max(0, t);
}

export interface SceneFrameRequests {
  /** Absolute output frame indices. */
  timelineFrames: number[];
  /** Times in the generated clip, seconds: pass to OpenedFrameSource.getFramesAt. */
  sourceTimesSec: number[];
  /** Model frame index each output frame shows. */
  modelFrameIndexes: number[];
}

export type FrameRequestsOutcome =
  | { ok: true; requests: SceneFrameRequests }
  | { ok: false; error: FrameEngineAdapterError };

/** Per output frame requests for one adapted scene (pure, for preview or export planning).
 *  Fail closed: invalid outputFps yields a typed INVALID_FPS error, never a nonsense array. */
export function frameRequestsForScene(scene: AdaptedScene, outputFps: number): FrameRequestsOutcome {
  if (!validFps(outputFps)) {
    return {
      ok: false,
      error: {
        code: "INVALID_FPS",
        message: `outputFps ${String(outputFps)} must be in (0, ${MAX_ADAPTER_FPS}]`,
        sceneIndex: scene && typeof scene.sceneIndex === "number" ? scene.sceneIndex : null,
      },
    };
  }
  const timelineFrames: number[] = [];
  const sourceTimesSec: number[] = [];
  const modelFrameIndexes: number[] = [];
  for (let f = scene.start.frame; f < scene.end.frame; f++) {
    const t = sourceTimeForFrame(f, outputFps, scene.start.timeSec, scene.durationSec);
    timelineFrames.push(f);
    sourceTimesSec.push(t);
    modelFrameIndexes.push(modelFrameIndexAt(t, scene.model.fps, scene.model.frameCount));
  }
  return { ok: true, requests: { timelineFrames, sourceTimesSec, modelFrameIndexes } };
}

function boundary(sample: number, sr: number, fps: number): AdaptedBoundary {
  const timeSec = sample / sr;
  const frame = firstFrameAtOrAfter(sample, sr, fps);
  return { timeSec, sample, us: ticksToUs(sample, sr), frame, frameErrorSec: frame / fps - timeSec };
}

/**
 * Maps an OK StemBeatSlicer result to Frame Engine compatible timing descriptors.
 * Never throws; every problem is a typed error (fail closed).
 */
export function adaptScenesToFrameEngine(
  result: StemBeatSlicerResult,
  options: FrameEngineAdapterOptions,
): FrameEngineAdapterOutcome {
  if (!result || typeof result !== "object") return fail("INVALID_INPUT", "result is not an object");
  if (!options || typeof options !== "object") return fail("INVALID_INPUT", "options missing");
  if (result.status !== "OK") return fail("RESULT_NOT_OK", `slicer status ${String(result.status)}`);
  const fps = options.outputFps;
  if (!validFps(fps)) return fail("INVALID_FPS", `outputFps ${String(fps)} must be in (0, ${MAX_ADAPTER_FPS}]`);
  const offsetSec = options.timelineOffsetSec ?? 0;
  if (!isFiniteNumber(offsetSec) || offsetSec < 0 || offsetSec > MAX_TIMELINE_OFFSET_SEC) {
    return fail("INVALID_OFFSET", `timelineOffsetSec ${String(offsetSec)} must be in [0, ${MAX_TIMELINE_OFFSET_SEC}]`);
  }
  const profile = resolveProfile(result.profile);
  if (!profile || !validFps(profile.fps)) return fail("INVALID_PROFILE", "model profile invalid");
  const sr = result.sampleRate;
  const invalid = validateSceneTimeline({ scenes: result.scenes, sampleRate: sr, duration: result.duration, profile });
  if (invalid) return { ok: false, error: invalid };

  const offsetSamples = Math.round(offsetSec * sr);
  const lastEnd = Math.round(result.scenes[result.scenes.length - 1]!.endTime * sr) + offsetSamples;
  const maxFps = Math.max(fps, profile.fps);
  if (!Number.isSafeInteger(lastEnd * Math.ceil(maxFps))) return fail("RANGE_OVERFLOW", "timeline exceeds safe integer range");

  const scenes: AdaptedScene[] = [];
  let errSum = 0;
  let errMax = 0;
  let usErrMax = 0;
  let minFrames = Infinity;
  let maxFrames = 0;
  let total = 0;
  const track = (b: AdaptedBoundary) => {
    errSum += b.frameErrorSec;
    if (b.frameErrorSec > errMax) errMax = b.frameErrorSec;
    const ue = Math.abs(b.us / 1e6 - b.timeSec);
    if (ue > usErrMax) usErrMax = ue;
  };
  let prevEnd: AdaptedBoundary | null = null;
  for (const s of result.scenes) {
    // Shared boundary: scene i+1 reuses scene i's end (identical sample after validation).
    const start = prevEnd ?? boundary(Math.round(s.startTime * sr) + offsetSamples, sr, fps);
    const end = boundary(Math.round(s.endTime * sr) + offsetSamples, sr, fps);
    if (!prevEnd) track(start);
    track(end);
    const timelineFrameCount = end.frame - start.frame;
    if (timelineFrameCount < 1) {
      return fail("SCENE_BELOW_ONE_FRAME", `scene ${s.index} owns no output frame at ${fps} fps`, s.index);
    }
    const durationSec = end.timeSec - start.timeSec;
    const frameDurationSec = s.frameCount / profile.fps;
    const partial: AdaptedScene = {
      sceneIndex: s.index,
      start,
      end,
      durationSec,
      timelineFrameCount,
      clipWindowMs: {
        startMs: start.timeSec * 1000,
        durationMs: durationSec * 1000,
        sourceInMs: 0,
        sourceOutMs: durationSec * 1000,
      },
      model: {
        profileId: profile.id,
        fps: profile.fps,
        frameCount: s.frameCount,
        frameDurationSec,
        trimSec: Math.max(0, frameDurationSec - durationSec),
        framesUsed: 0,
        framesTrimmed: 0,
        firstFrameIndex: 0,
        lastFrameIndex: 0,
      },
      energy: s.energy,
      beatPosition: s.beatPosition,
      barPosition: s.barPosition,
      sectionType: s.sectionType,
    };
    const firstT = sourceTimeForFrame(start.frame, fps, start.timeSec, durationSec);
    const lastT = sourceTimeForFrame(end.frame - 1, fps, start.timeSec, durationSec);
    const firstIdx = modelFrameIndexAt(firstT, profile.fps, s.frameCount);
    const lastIdx = modelFrameIndexAt(lastT, profile.fps, s.frameCount);
    partial.model.firstFrameIndex = firstIdx;
    partial.model.lastFrameIndex = lastIdx;
    partial.model.framesUsed = lastIdx + 1;
    partial.model.framesTrimmed = s.frameCount - (lastIdx + 1);
    scenes.push(partial);
    if (timelineFrameCount < minFrames) minFrames = timelineFrameCount;
    if (timelineFrameCount > maxFrames) maxFrames = timelineFrameCount;
    total += timelineFrameCount;
    prevEnd = end;
  }
  const first = scenes[0]!;
  const last = scenes[scenes.length - 1]!;
  const boundaries = scenes.length + 1;
  const plan: FrameEnginePlan = {
    version: FRAME_ENGINE_ADAPTER_VERSION,
    outputFps: fps,
    sampleRate: sr,
    timelineOffsetSec: offsetSamples / sr,
    timelineOffsetSamples: offsetSamples,
    audioDurationSec: result.duration,
    profile,
    leadInSec: first.start.timeSec - offsetSamples / sr,
    tailSec: Math.max(0, result.duration - (last.end.timeSec - offsetSamples / sr)),
    firstFrame: first.start.frame,
    lastFrame: last.end.frame,
    scenes,
    stats: {
      boundaries,
      maxFrameErrorSec: errMax,
      meanFrameErrorSec: errSum / boundaries,
      maxUsErrorSec: usErrMax,
      minTimelineFrames: minFrames,
      maxTimelineFrames: maxFrames,
      totalSceneFrames: total,
    },
  };
  return { ok: true, plan };
}
