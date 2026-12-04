/**
 * Auto-Cut Planner (PR-A of the autonomous song to video cut).
 *
 * Pure, deterministic planning step. It turns the beat grid (StemBeatSlicer) and the
 * sections (stemSections) of a finished song into a gapless list of shots. It does NOT
 * touch a Session, a Project, a file, the network or the exporter: it returns plain data.
 * Applying the plan to the timeline (one undo step) is a later PR.
 *
 * Rules:
 *   - Every interior cut sits on a beat of the grid (checked before frame rounding).
 *     Interior section boundaries are snapped to the nearest beat first. The only
 *     non-beat boundaries are the very start (0) and the very end (duration).
 *   - No cut crosses a section boundary. Sections shorter than the minimum shot are
 *     absorbed by their neighbour (warning SECTION_ABSORBED).
 *   - Shots are gapless and never overlap: neighbouring shots share ONE boundary value.
 *     Each boundary is rounded once, from its absolute time, so nothing drifts.
 *   - Minimum shot length (default 0.4 s) is checked on the ROUNDED frame values.
 *   - Cut density per section label (all values are options, see AutoCutOptions):
 *       intro: one shot per 4 bars. buildup: 2 bars, then 1 bar, then every beat for the
 *       last 15 percent. breakdown: 2 bars. drop: every bar, and every beat while the
 *       energy is at or above dropBeatEnergyThreshold. outro: up to 8 bars. unknown: 2 bars.
 *   - Source: VIS scenes from the built-in catalog by default; with usable video or image
 *     assets in the pool the shots go to V1 and VIS fills only the shots no asset can fill.
 *   - Deterministic: no Math.random, no wall clock. Choices use a stateless seeded hash
 *     (seedFrom + rand01), so the same input and options always give identical JSON.
 *
 * The planner reads only beats, sections and per-scene energy. It does not mix stems,
 * so kick and bass are never merged here.
 */

import { VISUALIZER_SCENE_IDS, type VisualizerSceneId } from "../core/visualz/scene-catalog";
import { MAX_DURATION_SEC, type StemBeatSlicerResult } from "./stemBeatSlicer";
import type { Section, SectionLabel, StemSectionsResult } from "./stemSections";

export const AUTO_CUT_VERSION = "autocut-1.0.0";

export const MAX_AUTO_CUT_BEATS = 200_000;
export const MAX_AUTO_CUT_SECTIONS = 4096;
export const MAX_AUTO_CUT_SCENES = 4096;
export const MAX_AUTO_CUT_POOL = 10_000;
export const MAX_AUTO_CUT_SHOTS = 20_000;
export const MAX_AUTO_CUT_FPS = 240;
export const MAX_AUTO_CUT_OFFSET_MS = 24 * 60 * 60 * 1000;
/** Maximum length of a pool asset id (characters). */
export const MAX_AUTO_CUT_ASSET_ID = 256;
/** Maximum duration of a pool asset (24 h, same cap as timelineOffsetMs). */
export const MAX_AUTO_CUT_ASSET_DURATION_MS = MAX_AUTO_CUT_OFFSET_MS;
/** Maximum length of a sceneIdsByLabel override list. */
export const MAX_AUTO_CUT_SCENE_IDS = 64;
const EPS = 1e-6;

export type AutoCutRounding = "nearest" | "ceil";
export type AutoCutSourceMode = "vis" | "pool" | "auto";
export type AutoCutLabel = SectionLabel;
export const AUTO_CUT_LABELS: readonly AutoCutLabel[] = ["intro", "buildup", "breakdown", "drop", "outro", "unknown"];

export type AutoCutErrorCode =
  | "INVALID_INPUT"
  | "INVALID_OPTIONS"
  | "INVALID_POOL"
  | "POOL_EMPTY"
  | "NO_BEATS"
  | "NO_SECTIONS"
  | "TOO_SHORT"
  | "TOO_MANY_SHOTS";

export interface AutoCutError {
  code: AutoCutErrorCode;
  message: string;
}

export interface AutoCutBeat {
  /** Seconds. */
  time: number;
  /** 1..beatsPerBar, 1 is the downbeat. */
  beatPosition: number;
}

export interface AutoCutScene {
  startTime: number;
  endTime: number;
  /** 0..1. */
  energy: number;
}

export interface AutoCutSection {
  index: number;
  label: AutoCutLabel;
  startTime: number;
  endTime: number;
  /** Optional fallback energy (0..1) where no scene covers a time. */
  evidence?: { energyRel: number };
}

/** A project asset as plain data. Audio assets are ignored, missing ones are skipped. */
export interface AutoCutPoolAsset {
  id: string;
  kind: "video" | "image" | "audio";
  durationMs: number;
  missing?: boolean;
}

export interface AutoCutInput {
  /** Seconds. */
  duration: number;
  beatsPerBar: number;
  beats: readonly AutoCutBeat[];
  sections: readonly AutoCutSection[];
  scenes?: readonly AutoCutScene[];
  pool?: readonly AutoCutPoolAsset[];
}

export interface AutoCutOptions {
  /** 'auto' (default): pool when usable video or image assets exist, else VIS only. */
  sourceMode?: AutoCutSourceMode;
  /** Frame rounding of every boundary. 'nearest' (default) or 'ceil'. */
  rounding?: AutoCutRounding;
  /** Frame grid of the cuts. Default 30 (project FRAME_MS). */
  fps?: number;
  /** Minimum shot length in seconds. Default 0.4. */
  minShotSec?: number;
  /** Drops cut every beat while energy >= this (0..1). Default 0.75. */
  dropBeatEnergyThreshold?: number;
  /** Bars per shot. Defaults: intro 4, buildupStart 2, buildupMid 1, breakdown 2, outro 8, unknown 2. */
  introBars?: number;
  buildupStartBars?: number;
  buildupMidBars?: number;
  breakdownBars?: number;
  outroBars?: number;
  unknownBars?: number;
  /** Buildup progress (0..1) from which it cuts every beat. Default 0.85. */
  buildupBeatFrom?: number;
  /** Seed of the scene and asset choice. Default 42. */
  seed?: number;
  /** Timeline offset in ms (where the song starts on the timeline, A1 clip start). Default 0. */
  timelineOffsetMs?: number;
  /** Override of the VIS scene lists per label. Ids must exist in the scene catalog. */
  sceneIdsByLabel?: Partial<Record<AutoCutLabel, readonly string[]>>;
}

export interface ResolvedAutoCutOptions {
  sourceMode: AutoCutSourceMode;
  rounding: AutoCutRounding;
  fps: number;
  minShotSec: number;
  dropBeatEnergyThreshold: number;
  introBars: number;
  buildupStartBars: number;
  buildupMidBars: number;
  breakdownBars: number;
  outroBars: number;
  unknownBars: number;
  buildupBeatFrom: number;
  seed: number;
  timelineOffsetMs: number;
  sceneIdsByLabel: Record<AutoCutLabel, VisualizerSceneId[]>;
}

export const DEFAULT_SCENE_IDS_BY_LABEL: Readonly<Record<AutoCutLabel, readonly VisualizerSceneId[]>> = Object.freeze({
  intro: ["aurora-veil", "nebula-helix", "lexi-minimal", "void-lattice"],
  buildup: ["tunnel-spiral", "particle-field", "star-bloom", "kaleido-hex"],
  breakdown: ["liquid-gold", "lita-bloom", "aurora-veil", "lexi-minimal"],
  drop: ["lexi", "crystal-storm", "accretion-disk", "sun-core", "spectrum-bars", "kaleido-hex", "pulse-orb"],
  outro: ["nebula-helix", "aurora-veil", "resonance-wave"],
  unknown: ["resonance-wave", "pulse-orb"],
});

export const DEFAULT_AUTO_CUT_OPTIONS = Object.freeze({
  sourceMode: "auto" as AutoCutSourceMode,
  rounding: "nearest" as AutoCutRounding,
  fps: 30,
  minShotSec: 0.4,
  dropBeatEnergyThreshold: 0.75,
  introBars: 4,
  buildupStartBars: 2,
  buildupMidBars: 1,
  breakdownBars: 2,
  outroBars: 8,
  unknownBars: 2,
  buildupBeatFrom: 0.85,
  seed: 42,
  timelineOffsetMs: 0,
});

export type AutoCutSource =
  | { kind: "vis"; sceneId: VisualizerSceneId }
  | { kind: "video" | "image"; assetId: string; sourceInMs: number; sourceOutMs: number };

export interface AutoCutShot {
  index: number;
  sectionIndex: number;
  label: AutoCutLabel;
  /** V1 for pool media, VIS for built-in scenes (VIS events never overlap, V1 clips win on overlap). */
  lane: "V1" | "VIS";
  /** Exact grid times in seconds, before frame rounding. */
  startSec: number;
  endSec: number;
  /** Rounded frames and project ms (timelineOffsetMs included). Shared with the neighbour. */
  startFrame: number;
  endFrame: number;
  startMs: number;
  endMs: number;
  durationMs: number;
  /** Index into the input beats when startSec is a beat, else null (start 0 only). */
  startBeatIndex: number | null;
  /** Time weighted mean scene energy over the shot, 0..1 (0.5 when unknown). */
  energy: number;
  source: AutoCutSource;
}

export interface AutoCutSectionSummary {
  sectionIndex: number;
  label: AutoCutLabel;
  startMs: number;
  endMs: number;
  shotCount: number;
}

export interface AutoCutPlan {
  version: string;
  options: ResolvedAutoCutOptions;
  /** The mode actually used ('auto' resolved to 'vis' or 'pool'). */
  sourceModeUsed: "vis" | "pool";
  durationMs: number;
  shots: AutoCutShot[];
  sections: AutoCutSectionSummary[];
  stats: {
    shotCount: number;
    visShots: number;
    mediaShots: number;
    minShotMs: number;
    maxShotMs: number;
    shotsByLabel: Record<AutoCutLabel, number>;
  };
  warnings: string[];
}

export type AutoCutOutcome = { ok: true; plan: AutoCutPlan } | { ok: false; error: AutoCutError };

function fail(code: AutoCutErrorCode, message: string): AutoCutOutcome {
  return { ok: false, error: { code, message } };
}

// ---------------------------------------------------------------------------
// Seeded randomness (stateless, no Math.random, no clock)
// ---------------------------------------------------------------------------

/** Mixes integers into one uint32 (murmur3 style finalizer). */
export function seedFrom(...parts: readonly number[]): number {
  let h = 0x9e3779b1 | 0;
  for (const p of parts) {
    let k = Math.imul(p | 0, 0xcc9e2d51);
    k = (k << 15) | (k >>> 17);
    k = Math.imul(k, 0x1b873593);
    h ^= k;
    h = (h << 13) | (h >>> 19);
    h = (Math.imul(h, 5) + 0xe6546b64) | 0;
  }
  h ^= parts.length;
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

/** Deterministic value in [0, 1) from a uint32 seed. */
export function rand01(seed: number): number {
  return (seed >>> 0) / 4294967296;
}

/**
 * 16 hex chars over the JSON of a plan, for determinism checks (not cryptographic, not for integrity).
 * Lane a is FNV-1a. Lane b is a custom positional mix (`b ^ (c + i)`, multiplier 0x85ebca6b), not FNV-1a.
 */
export function autoCutPlanHash(plan: AutoCutPlan): string {
  const text = JSON.stringify(plan);
  let a = 0x811c9dc5;
  let b = 0x01000193 ^ 0x9747b28c;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193) >>> 0;
    b = Math.imul(b ^ (c + i), 0x85ebca6b) >>> 0;
  }
  return a.toString(16).padStart(8, "0") + b.toString(16).padStart(8, "0");
}

// ---------------------------------------------------------------------------
// Frame rounding
// ---------------------------------------------------------------------------

/** Seconds to frame index. 'nearest' rounds half up, 'ceil' never lands before the grid time. */
export function timeToFrame(sec: number, fps: number, rounding: AutoCutRounding): number {
  const f = sec * fps;
  // + 0 turns -0 into 0
  return (rounding === "ceil" ? Math.ceil(f - 1e-9) : Math.round(f)) + 0;
}

/**
 * Project ms of the start of `frame`, exact for the exporter. The exporter renders frame i at `(i / fps) * 1000` ms (same float
 * expression, webcodecs.ts) and a clip owns every frame with `time >= startMs`. With `floor` of that very value frame k is
 * the first frame at or after its own cut: `time_k >= floor(time_k)` and `time_(k-1) = time_k - 1000/fps < floor(time_k)`
 * for every fps up to 240 (the step is at least 4 ms, the fraction below 1 ms). `Math.round` put 167 of 480 real cuts one frame late.
 */
export function frameToMs(frame: number, fps: number): number {
  return Math.floor((frame / fps) * 1000) + 0;
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isInt = (v: unknown): v is number => isNum(v) && Number.isInteger(v);

/** C0, C1, bidi and zero-width characters (same set as the scene planner). No /g (test is stateless). */
/**
 * Control (Cc), format (Cf, incl. bidi marks, joiners, soft hyphen, tag chars), line and paragraph separators (Zl, Zp),
 * plus U+034F (combining grapheme joiner, category Mn, invisible). No `g` flag: `.test` keeps no lastIndex state.
 */
const UNSAFE_POOL_ID_CHARS = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\u034f]/u;

function isInvalidPoolId(id: string): boolean {
  return id.length === 0 || id.length > MAX_AUTO_CUT_ASSET_ID || UNSAFE_POOL_ID_CHARS.test(id);
}

function resolveOptions(raw: AutoCutOptions | undefined): { ok: true; value: ResolvedAutoCutOptions } | { ok: false; error: AutoCutError } {
  const bad = (message: string) => ({ ok: false as const, error: { code: "INVALID_OPTIONS" as const, message } });
  const o = raw ?? {};
  if (typeof o !== "object") return bad("options must be an object");
  const d = DEFAULT_AUTO_CUT_OPTIONS;
  const v = {
    sourceMode: o.sourceMode ?? d.sourceMode,
    rounding: o.rounding ?? d.rounding,
    fps: o.fps ?? d.fps,
    minShotSec: o.minShotSec ?? d.minShotSec,
    dropBeatEnergyThreshold: o.dropBeatEnergyThreshold ?? d.dropBeatEnergyThreshold,
    introBars: o.introBars ?? d.introBars,
    buildupStartBars: o.buildupStartBars ?? d.buildupStartBars,
    buildupMidBars: o.buildupMidBars ?? d.buildupMidBars,
    breakdownBars: o.breakdownBars ?? d.breakdownBars,
    outroBars: o.outroBars ?? d.outroBars,
    unknownBars: o.unknownBars ?? d.unknownBars,
    buildupBeatFrom: o.buildupBeatFrom ?? d.buildupBeatFrom,
    seed: o.seed ?? d.seed,
    timelineOffsetMs: o.timelineOffsetMs ?? d.timelineOffsetMs,
  };
  if (v.sourceMode !== "vis" && v.sourceMode !== "pool" && v.sourceMode !== "auto") return bad("sourceMode must be vis, pool or auto");
  if (v.rounding !== "nearest" && v.rounding !== "ceil") return bad("rounding must be nearest or ceil");
  if (!isNum(v.fps) || v.fps <= 0 || v.fps > MAX_AUTO_CUT_FPS) return bad(`fps must be in (0, ${MAX_AUTO_CUT_FPS}]`);
  if (!isNum(v.minShotSec) || v.minShotSec <= 0 || v.minShotSec > 60) return bad("minShotSec must be in (0, 60]");
  if (v.minShotSec * v.fps < 2) return bad("minShotSec must cover at least 2 frames");
  if (!isNum(v.dropBeatEnergyThreshold) || v.dropBeatEnergyThreshold < 0 || v.dropBeatEnergyThreshold > 1) {
    return bad("dropBeatEnergyThreshold must be in [0, 1]");
  }
  if (!isNum(v.buildupBeatFrom) || v.buildupBeatFrom < 0 || v.buildupBeatFrom > 1) return bad("buildupBeatFrom must be in [0, 1]");
  for (const k of ["introBars", "buildupStartBars", "buildupMidBars", "breakdownBars", "outroBars", "unknownBars"] as const) {
    const n = v[k];
    if (!isInt(n) || n < 1 || n > 64) return bad(`${k} must be an integer in [1, 64]`);
  }
  if (!isInt(v.seed)) return bad("seed must be an integer");
  if (!isInt(v.timelineOffsetMs) || v.timelineOffsetMs < 0 || v.timelineOffsetMs > MAX_AUTO_CUT_OFFSET_MS) {
    return bad("timelineOffsetMs must be an integer in [0, 24 h]");
  }
  const catalog = new Set<string>(VISUALIZER_SCENE_IDS);
  const sceneIdsByLabel = {} as Record<AutoCutLabel, VisualizerSceneId[]>;
  for (const label of AUTO_CUT_LABELS) {
    const override = o.sceneIdsByLabel?.[label];
    if (override !== undefined) {
      if (!Array.isArray(override) || override.length === 0) return bad(`sceneIdsByLabel.${label} must be a non-empty list`);
      if (override.length > MAX_AUTO_CUT_SCENE_IDS) return bad(`sceneIdsByLabel.${label} has more than ${MAX_AUTO_CUT_SCENE_IDS} entries`);
    }
    const list: readonly string[] = override ?? DEFAULT_SCENE_IDS_BY_LABEL[label];
    if (!Array.isArray(list) || list.length === 0) return bad(`sceneIdsByLabel.${label} must be a non-empty list`);
    for (const id of list) {
      if (typeof id !== "string" || !catalog.has(id)) return bad(`sceneIdsByLabel.${label} has unknown scene id ${String(id)}`);
    }
    sceneIdsByLabel[label] = [...list] as VisualizerSceneId[];
  }
  return {
    ok: true,
    value: {
      sourceMode: v.sourceMode,
      rounding: v.rounding,
      fps: v.fps,
      minShotSec: v.minShotSec,
      dropBeatEnergyThreshold: v.dropBeatEnergyThreshold,
      introBars: v.introBars,
      buildupStartBars: v.buildupStartBars,
      buildupMidBars: v.buildupMidBars,
      breakdownBars: v.breakdownBars,
      outroBars: v.outroBars,
      unknownBars: v.unknownBars,
      buildupBeatFrom: v.buildupBeatFrom,
      seed: v.seed,
      timelineOffsetMs: v.timelineOffsetMs,
      sceneIdsByLabel,
    },
  };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** First index i with a[i] > x (a sorted ascending). */
function upperBound(a: ArrayLike<number>, x: number): number {
  let lo = 0;
  let hi = a.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (a[mid]! <= x) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Index of the beat nearest to t. Ties go to the earlier beat. */
function nearestIndex(a: ArrayLike<number>, t: number): number {
  const hi = upperBound(a, t);
  if (hi === 0) return 0;
  if (hi >= a.length) return a.length - 1;
  const before = a[hi - 1]!;
  const after = a[hi]!;
  return t - before <= after - t ? hi - 1 : hi;
}

interface Seg {
  sectionIndex: number;
  label: AutoCutLabel;
  startT: number;
  endT: number;
  fallbackEnergy: number | null;
}

// ---------------------------------------------------------------------------
// Planner
// ---------------------------------------------------------------------------

export function planAutoCut(input: AutoCutInput, options?: AutoCutOptions): AutoCutOutcome {
  const resolved = resolveOptions(options);
  if (!resolved.ok) return { ok: false, error: resolved.error };
  const opt = resolved.value;

  if (!input || typeof input !== "object") return fail("INVALID_INPUT", "input is missing");
  const { duration, beatsPerBar, beats, sections } = input;
  if (!isNum(duration) || duration <= 0 || duration > MAX_DURATION_SEC) return fail("INVALID_INPUT", "duration must be in (0, 1200] seconds");
  if (!isInt(beatsPerBar) || beatsPerBar < 2 || beatsPerBar > 12) return fail("INVALID_INPUT", "beatsPerBar must be an integer in [2, 12]");
  if (!Array.isArray(beats) || beats.length === 0) return fail("NO_BEATS", "the beat grid is empty");
  if (beats.length > MAX_AUTO_CUT_BEATS) return fail("INVALID_INPUT", "too many beats");
  if (!Array.isArray(sections) || sections.length === 0) return fail("NO_SECTIONS", "no sections");
  if (sections.length > MAX_AUTO_CUT_SECTIONS) return fail("INVALID_INPUT", "too many sections");

  const beatT: number[] = [];
  const beatPos: number[] = [];
  let prevT = -Infinity;
  for (let i = 0; i < beats.length; i++) {
    const b = beats[i];
    if (!b || !isNum(b.time) || !isInt(b.beatPosition) || b.beatPosition < 1 || b.beatPosition > beatsPerBar) {
      return fail("INVALID_INPUT", `beat ${i} is invalid`);
    }
    if (b.time < 0 || b.time > duration + EPS) return fail("INVALID_INPUT", `beat ${i} is outside the song`);
    if (!(b.time > prevT)) return fail("INVALID_INPUT", `beat ${i} is not strictly increasing`);
    prevT = b.time;
    beatT.push(b.time);
    beatPos.push(b.beatPosition);
  }

  // Sections: known labels, finite, contiguous, covering [0, duration]. Indexes are unique and >= 0.
  const seenSectionIndex = new Set<number>();
  for (let i = 0; i < sections.length; i++) {
    const s = sections[i];
    if (!s || !isNum(s.startTime) || !isNum(s.endTime) || !(s.endTime > s.startTime) || s.startTime < 0) {
      return fail("INVALID_INPUT", `section ${i} has invalid times`);
    }
    if (!(AUTO_CUT_LABELS as readonly string[]).includes(s.label)) return fail("INVALID_INPUT", `section ${i} has an unknown label`);
    if (!isInt(s.index) || s.index < 0) return fail("INVALID_INPUT", `section ${i} has an invalid index`);
    if (seenSectionIndex.has(s.index)) return fail("INVALID_INPUT", `section ${i} has a duplicate index`);
    seenSectionIndex.add(s.index);
    if (i > 0 && Math.abs(s.startTime - sections[i - 1]!.endTime) > EPS) return fail("INVALID_INPUT", `section ${i} is not contiguous`);
  }
  if (Math.abs(sections[0]!.startTime) > EPS) return fail("INVALID_INPUT", "sections must start at 0");
  if (Math.abs(sections[sections.length - 1]!.endTime - duration) > 1e-3) return fail("INVALID_INPUT", "sections must end at the song duration");

  const scenesIn = input.scenes;
  if (scenesIn !== undefined && !Array.isArray(scenesIn)) return fail("INVALID_INPUT", "scenes must be an array");
  if (scenesIn !== undefined && scenesIn.length > MAX_AUTO_CUT_SCENES) return fail("INVALID_INPUT", "too many scenes");
  const scenes = scenesIn ?? [];
  const sceneStarts: number[] = [];
  let prevScene = -Infinity;
  for (let i = 0; i < scenes.length; i++) {
    const sc = scenes[i];
    if (!sc || !isNum(sc.startTime) || !isNum(sc.endTime) || !(sc.endTime > sc.startTime) || !isNum(sc.energy) || sc.energy < 0 || sc.energy > 1) {
      return fail("INVALID_INPUT", `scene ${i} is invalid`);
    }
    if (sc.startTime < prevScene) return fail("INVALID_INPUT", `scene ${i} is not sorted`);
    prevScene = sc.startTime;
    sceneStarts.push(sc.startTime);
  }

  // Pool.
  const warnings: string[] = [];
  const pool: { id: string; kind: "video" | "image"; durationMs: number }[] = [];
  const poolIn = input.pool ?? [];
  if (!Array.isArray(poolIn) || poolIn.length > MAX_AUTO_CUT_POOL) return fail("INVALID_POOL", "pool is invalid or too large");
  const seenIds = new Set<string>();
  let missingCount = 0;
  for (let i = 0; i < poolIn.length; i++) {
    const a = poolIn[i];
    if (!a || typeof a.id !== "string" || !isNum(a.durationMs) || a.durationMs < 0) {
      return fail("INVALID_POOL", `pool asset ${i} is invalid`);
    }
    if (isInvalidPoolId(a.id)) return fail("INVALID_POOL", `pool asset ${i} has an invalid id`);
    if (a.kind !== "video" && a.kind !== "image" && a.kind !== "audio") return fail("INVALID_POOL", `pool asset ${i} has an unknown kind`);
    if (seenIds.has(a.id)) return fail("INVALID_POOL", `pool asset ${i} has a duplicated id`);
    seenIds.add(a.id);
    // Every entry is bounded, also audio and missing ones that are never used (fail closed, no silent skip).
    if (a.durationMs > MAX_AUTO_CUT_ASSET_DURATION_MS) return fail("INVALID_POOL", `pool asset ${i} is longer than 24 h`);
    if (a.kind === "audio") continue;
    if (a.missing === true) {
      missingCount += 1;
      continue;
    }
    if (a.durationMs <= 0) return fail("INVALID_POOL", `pool asset ${i} has no duration`);
    pool.push({ id: a.id, kind: a.kind, durationMs: Math.round(a.durationMs) });
  }
  pool.sort((x, y) => (x.id < y.id ? -1 : x.id > y.id ? 1 : 0));
  const images: typeof pool = [];
  const videosById: typeof pool = [];
  for (const a of pool) {
    if (a.kind === "image") images.push(a);
    else videosById.push(a);
  }
  const videosByDur = videosById.slice().sort((x, y) => x.durationMs - y.durationMs || (x.id < y.id ? -1 : x.id > y.id ? 1 : 0));
  const lowerBoundDur = (durMs: number): number => {
    let lo = 0;
    let hi = videosByDur.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (videosByDur[mid]!.durationMs < durMs) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  // Candidate picking without per-shot lists (R1b). The candidates of a shot are all images plus the videos that are at
  // least as long as the shot, in id order (= pool order). A persistent segment tree over the pool index holds one version per
  // "videos from position f of the duration order": version[f] = images + videosByDur[f..]. The k-th candidate in id order
  // and the rank of the previous asset are O(log pool) lookups, so a pick costs O(log pool) instead of O(pool).
  const poolIndexOf = new Map<string, number>();
  pool.forEach((a, idx) => poolIndexOf.set(a.id, idx));
  const treeSize = Math.max(1, pool.length);
  const treeCap = (pool.length + 1) * (Math.ceil(Math.log2(treeSize)) + 2) + 2;
  const tLeft = new Int32Array(treeCap);
  const tRight = new Int32Array(treeCap);
  const tCount = new Int32Array(treeCap);
  let tNodes = 1; // node 0 is the empty tree
  const treeInsert = (root: number, pos: number): number => {
    const top = tNodes++;
    let cur = top;
    let node = root;
    let lo = 0;
    let hi = treeSize - 1;
    for (;;) {
      tCount[cur] = tCount[node]! + 1;
      if (lo === hi) break;
      const mid = (lo + hi) >>> 1;
      const next = tNodes++;
      if (pos <= mid) {
        tLeft[cur] = next;
        tRight[cur] = tRight[node]!;
        node = tLeft[node]!;
        hi = mid;
      } else {
        tLeft[cur] = tLeft[node]!;
        tRight[cur] = next;
        node = tRight[node]!;
        lo = mid + 1;
      }
      cur = next;
    }
    return top;
  };
  const treeKth = (root: number, k: number): number => {
    let node = root;
    let lo = 0;
    let hi = treeSize - 1;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const l = tLeft[node]!;
      if (k < tCount[l]!) {
        node = l;
        hi = mid;
      } else {
        k -= tCount[l]!;
        node = tRight[node]!;
        lo = mid + 1;
      }
    }
    return lo;
  };
  /** Number of entries with pool index < pos. */
  const treeCountLess = (root: number, pos: number): number => {
    let node = root;
    let lo = 0;
    let hi = treeSize - 1;
    let n = 0;
    while (node !== 0 && lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (pos <= mid) {
        node = tLeft[node]!;
        hi = mid;
      } else {
        n += tCount[tLeft[node]!]!;
        node = tRight[node]!;
        lo = mid + 1;
      }
    }
    return n;
  };
  const versions: number[] = new Array<number>(videosByDur.length + 1).fill(0);
  if (pool.length > 0) {
    let base = 0;
    for (const a of images) base = treeInsert(base, poolIndexOf.get(a.id)!);
    versions[videosByDur.length] = base;
    for (let f = videosByDur.length - 1; f >= 0; f--) versions[f] = treeInsert(versions[f + 1]!, poolIndexOf.get(videosByDur[f]!.id)!);
  }
  if (missingCount > 0) warnings.push(`POOL_ASSET_MISSING:${missingCount}`);
  if (opt.sourceMode === "pool" && pool.length === 0) return fail("POOL_EMPTY", "sourceMode pool needs at least one usable video or image asset");
  const sourceModeUsed: "vis" | "pool" = opt.sourceMode === "vis" ? "vis" : pool.length > 0 ? "pool" : "vis";

  const { fps, rounding } = opt;
  const frameOf = (t: number) => timeToFrame(t, fps, rounding);
  const msOfFrame = (f: number) => frameToMs(f, fps);
  const minShotMs = Math.round(opt.minShotSec * 1000);
  // The minimum shot rule decides with the rounded frame length (as before the exact conversion), so the cut structure and
  // the shot count do not depend on the 1 ms floor of `frameToMs`. A shot can end up 1 ms below `minShotSec`.
  const roundedMsOfFrame = (f: number) => Math.round((f * 1000) / fps);
  const shotMsBetween = (t0: number, t1: number) => roundedMsOfFrame(frameOf(t1)) - roundedMsOfFrame(frameOf(t0));

  // Segment boundaries: interior section starts snap to the nearest beat.
  const segsRaw: Seg[] = sections.map((s, i) => ({
    sectionIndex: s.index,
    label: s.label,
    startT: i === 0 ? 0 : beatT[nearestIndex(beatT, s.startTime)]!,
    endT: 0,
    fallbackEnergy: s.evidence && isNum(s.evidence.energyRel) ? Math.min(1, Math.max(0, s.evidence.energyRel)) : null,
  }));
  for (let i = 0; i < segsRaw.length; i++) segsRaw[i]!.endT = i === segsRaw.length - 1 ? duration : segsRaw[i + 1]!.startT;

  // Absorb sections shorter than the minimum shot (including collapsed ones).
  const segs: Seg[] = [];
  let pendingStart: number | null = null;
  let absorbed = 0;
  for (const seg of segsRaw) {
    if (pendingStart !== null) {
      seg.startT = pendingStart;
      pendingStart = null;
    }
    if (shotMsBetween(seg.startT, seg.endT) < minShotMs) {
      absorbed += 1;
      const last = segs[segs.length - 1];
      if (last) last.endT = seg.endT;
      else pendingStart = seg.startT;
    } else {
      segs.push(seg);
    }
  }
  if (segs.length === 0) return fail("TOO_SHORT", "the song is shorter than the minimum shot");
  if (absorbed > 0) warnings.push(`SECTION_ABSORBED:${absorbed}`);

  // Energy lookup (scene energy, else section evidence, else neutral 0.5).
  const energyAt = (t: number, fallback: number | null): number => {
    const idx = upperBound(sceneStarts, t) - 1;
    if (idx >= 0) {
      const sc = scenes[idx]!;
      if (t < sc.endTime) return sc.energy;
    }
    return fallback ?? 0.5;
  };
  const meanEnergy = (t0: number, t1: number, fallback: number | null): number => {
    if (scenes.length === 0) return fallback ?? 0.5;
    let acc = 0;
    let covered = 0;
    let i = Math.max(0, upperBound(sceneStarts, t0) - 1);
    for (; i < scenes.length; i++) {
      const sc = scenes[i]!;
      if (sc.startTime >= t1) break;
      const lo = Math.max(t0, sc.startTime);
      const hi = Math.min(t1, sc.endTime);
      if (hi > lo) {
        acc += sc.energy * (hi - lo);
        covered += hi - lo;
      }
    }
    const rest = Math.max(0, t1 - t0 - covered);
    const fb = fallback ?? 0.5;
    const total = covered + rest;
    return total > 0 ? Math.min(1, Math.max(0, (acc + fb * rest) / total)) : fb;
  };

  // Walk each segment and place cuts on beats.
  type Step = { unit: "beat" | "bar"; n: number };
  const stepFor = (seg: Seg, t: number): Step => {
    const p = (t - seg.startT) / Math.max(EPS, seg.endT - seg.startT);
    switch (seg.label) {
      case "intro":
        return { unit: "bar", n: opt.introBars };
      case "buildup":
        if (p < 0.5) return { unit: "bar", n: opt.buildupStartBars };
        if (p < opt.buildupBeatFrom) return { unit: "bar", n: opt.buildupMidBars };
        return { unit: "beat", n: 1 };
      case "breakdown":
        return { unit: "bar", n: opt.breakdownBars };
      case "drop":
        return energyAt(t, seg.fallbackEnergy) >= opt.dropBeatEnergyThreshold ? { unit: "beat", n: 1 } : { unit: "bar", n: 1 };
      case "outro":
        return { unit: "bar", n: opt.outroBars };
      default:
        return { unit: "bar", n: opt.unknownBars };
    }
  };

  interface Bound {
    t: number;
    seg: number;
    beatIndex: number | null;
  }
  const bounds: Bound[] = [];
  for (let si = 0; si < segs.length; si++) {
    const seg = segs[si]!;
    const startBeat = nearestIndex(beatT, seg.startT);
    bounds.push({ t: seg.startT, seg: si, beatIndex: Math.abs(beatT[startBeat]! - seg.startT) < EPS ? startBeat : null });
    if (bounds.length > MAX_AUTO_CUT_SHOTS) return fail("TOO_MANY_SHOTS", `more than ${MAX_AUTO_CUT_SHOTS} shots`);
    // Interior beats: strictly inside (startT, endT).
    const first = upperBound(beatT, seg.startT + EPS);
    let hi = upperBound(beatT, seg.endT - EPS) - 1;
    if (hi < first) hi = first - 1;
    let cur = seg.startT;
    for (;;) {
      const step = stepFor(seg, cur);
      let j = upperBound(beatT, cur + EPS); // first beat strictly after cur
      if (step.unit === "beat") {
        j += step.n - 1;
      } else {
        let seen = 0;
        let k = j;
        for (; k <= hi; k++) {
          if (beatPos[k] === 1) {
            seen += 1;
            if (seen === step.n) break;
          }
        }
        j = k;
      }
      while (j <= hi && shotMsBetween(cur, beatT[j]!) < minShotMs) j += 1;
      if (j > hi) break;
      // The remainder must also be a valid shot, otherwise the shot runs to the end.
      if (shotMsBetween(beatT[j]!, seg.endT) < minShotMs) break;
      cur = beatT[j]!;
      bounds.push({ t: cur, seg: si, beatIndex: j });
      if (bounds.length > MAX_AUTO_CUT_SHOTS) return fail("TOO_MANY_SHOTS", `more than ${MAX_AUTO_CUT_SHOTS} shots`);
    }
  }

  // Build shots from shared boundaries.
  const boundFrames = bounds.map((b) => frameOf(b.t));
  const endFrame = frameOf(duration);
  let fillerCount = 0;
  const shots: AutoCutShot[] = [];
  const firstStartMs: number[] = Array.from({ length: segs.length }, () => 0);
  const lastEndMs: number[] = Array.from({ length: segs.length }, () => 0);
  const shotCountBySeg: number[] = Array.from({ length: segs.length }, () => 0);
  let prevSceneId: VisualizerSceneId | null = null;
  let prevAsset: string | null = null;
  for (let i = 0; i < bounds.length; i++) {
    const b = bounds[i]!;
    const seg = segs[b.seg]!;
    const isLast = i === bounds.length - 1;
    const endT = isLast ? duration : bounds[i + 1]!.t;
    const sf = boundFrames[i]!;
    const ef = isLast ? endFrame : boundFrames[i + 1]!;
    const startMs = msOfFrame(sf);
    const endMs = msOfFrame(ef);
    const durMs = endMs - startMs;
    const energy = meanEnergy(b.t, endT, seg.fallbackEnergy);

    let source: AutoCutSource | null = null;
    if (sourceModeUsed === "pool") {
      const from = lowerBoundDur(durMs);
      const root = versions[from]!;
      const n = tCount[root]!;
      if (n > 0) {
        // Same choice as filtering the id ordered candidate list: drop the previous asset when there is a choice.
        const prevIdx = prevAsset === null ? undefined : poolIndexOf.get(prevAsset);
        const prevRank = n > 1 && prevIdx !== undefined ? treeCountLess(root, prevIdx) : -1;
        const prevIn = prevRank >= 0 && prevRank < n && treeKth(root, prevRank) === prevIdx;
        const m = prevIn ? n - 1 : n;
        let k = Math.floor(rand01(seedFrom(opt.seed, i, 1, sf)) * m);
        if (prevIn && k >= prevRank) k += 1;
        const pick = pool[treeKth(root, k)]!;
        if (pick.kind === "image") {
          source = { kind: "image", assetId: pick.id, sourceInMs: 0, sourceOutMs: durMs };
        } else {
          const room = pick.durationMs - durMs;
          const inMs = room > 0 ? Math.floor(rand01(seedFrom(opt.seed, i, 2, sf)) * (room + 1)) : 0;
          source = { kind: "video", assetId: pick.id, sourceInMs: inMs, sourceOutMs: inMs + durMs };
        }
        prevAsset = pick.id;
      } else {
        fillerCount += 1;
      }
    }
    if (!source) {
      const list = opt.sceneIdsByLabel[seg.label];
      const nonRepeat = list.length > 1 ? list.filter((id) => id !== prevSceneId) : list;
      const cand = nonRepeat.length > 0 ? nonRepeat : list;
      const sceneId = cand[Math.floor(rand01(seedFrom(opt.seed, i, 3, sf)) * cand.length)]!;
      prevSceneId = sceneId;
      source = { kind: "vis", sceneId };
    }
    const startMsAbs = opt.timelineOffsetMs + startMs;
    const endMsAbs = opt.timelineOffsetMs + endMs;
    shots.push({
      index: i,
      sectionIndex: seg.sectionIndex,
      label: seg.label,
      lane: source.kind === "vis" ? "VIS" : "V1",
      startSec: b.t,
      endSec: endT,
      startFrame: sf,
      endFrame: ef,
      startMs: startMsAbs,
      endMs: endMsAbs,
      durationMs: durMs,
      startBeatIndex: b.beatIndex,
      energy,
      source,
    });
    if (shotCountBySeg[b.seg] === 0) firstStartMs[b.seg] = startMsAbs;
    lastEndMs[b.seg] = endMsAbs;
    shotCountBySeg[b.seg]! += 1;
  }
  if (fillerCount > 0) warnings.push(`VIS_FILLER:${fillerCount}`);

  const shotsByLabel = { intro: 0, buildup: 0, breakdown: 0, drop: 0, outro: 0, unknown: 0 } as Record<AutoCutLabel, number>;
  let minMs = Infinity;
  let maxMs = 0;
  let visShots = 0;
  for (const s of shots) {
    shotsByLabel[s.label] += 1;
    if (s.durationMs < minMs) minMs = s.durationMs;
    if (s.durationMs > maxMs) maxMs = s.durationMs;
    if (s.lane === "VIS") visShots += 1;
  }
  const summaries: AutoCutSectionSummary[] = segs.map((seg, si) => ({
    sectionIndex: seg.sectionIndex,
    label: seg.label,
    startMs: firstStartMs[si]!,
    endMs: lastEndMs[si]!,
    shotCount: shotCountBySeg[si]!,
  }));

  return {
    ok: true,
    plan: {
      version: AUTO_CUT_VERSION,
      options: opt,
      sourceModeUsed,
      durationMs: msOfFrame(endFrame),
      shots,
      sections: summaries,
      stats: {
        shotCount: shots.length,
        visShots,
        mediaShots: shots.length - visShots,
        minShotMs: minMs === Infinity ? 0 : minMs,
        maxShotMs: maxMs,
        shotsByLabel,
      },
      warnings,
    },
  };
}

/** Adapter from the slicer result and the detected sections (plain data, no side effects). */
export function autoCutInputFrom(
  result: StemBeatSlicerResult,
  sections: readonly Section[] | StemSectionsResult,
  pool?: readonly AutoCutPoolAsset[],
): AutoCutInput {
  const list: readonly Section[] = Array.isArray(sections) ? (sections as readonly Section[]) : (sections as StemSectionsResult).sections;
  return {
    duration: result.duration,
    beatsPerBar: result.beatsPerBar,
    beats: result.beats.map((b) => ({ time: b.time, beatPosition: b.beatPosition })),
    sections: list.map((s) => ({
      index: s.index,
      label: s.label,
      startTime: s.startTime,
      endTime: s.endTime,
      evidence: { energyRel: s.evidence.energyRel },
    })),
    scenes: result.scenes.map((s) => ({ startTime: s.startTime, endTime: s.endTime, energy: s.energy })),
    pool,
  };
}
