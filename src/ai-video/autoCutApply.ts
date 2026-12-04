/**
 * Auto-Cut apply step (PR-B). Pure project transform for an AutoCutPlan from PR-A.
 *
 * `autoCutProject(project, plan, options)` returns a NEW project or a typed error.
 * It never mutates its input and never throws. `applyAutoCut` in app/session.ts calls it and
 * records the result with exactly ONE withHistory call (one undo step).
 *
 * What it writes:
 *   - VIS shots become `visualizer.events` (sorted, non overlapping, sanitized with the same
 *     rules as project load). VIS is switched on and un-muted when events are written.
 *   - Media shots become clips on V1 with their own sourceInMs / sourceOutMs, rate 1, hard cuts,
 *     no transitions. A tracks, transitions, markers, playhead and IN/OUT are not touched.
 *   - Video assets with sound would play their own audio next to the song, because the clips
 *     have no linked A mate. With `silenceMediaAudio` (default true) V1 is muted, which keeps
 *     the picture and silences only the clips' own sound (job.ts keeps the picture of muted
 *     video tracks). The song itself is imported on A1 in PR-C.
 *   - Ids are deterministic: `ac_ve_<tag>_<i>` and `ac_clip_<tag>_<i>`, tag = hash of the shots.
 *
 * Existing content in the target range [first shot start, last shot end):
 *   - default: refuse with AUTOCUT_TARGET_NOT_EMPTY (V1 clips for media shots, VIS events and VIS
 *     cues for VIS shots).
 *   - replaceExisting: clear only that range first. Events and clips that stick out are trimmed
 *     (a clip or event spanning the whole range is split in two, the right part gets id `<id>~r`).
 *     Locked clips or clips with a linked A mate are refused (AUTOCUT_TARGET_LOCKED / _LINKED),
 *     so an A track is never touched.
 *
 * Warnings (never a refusal, `summary.warnings`, typed, with a count):
 *   - AUTOCUT_V1_MUTE_AFFECTS_OUTSIDE_CLIPS: the V1 mute is per track, so audible user clips on V1 outside the range go silent.
 *   - AUTOCUT_VIS_COVERED_BY_V1 / _V2: user clips on V1 or V2 hide a VIS shot (video wins over VIS in the picture).
 *   - AUTOCUT_V1_UNDER_V2: a V2 clip is in front of a new V1 media shot.
 *   - AUTOCUT_SONG_NOT_VERIFIED: the caller did not pass `song`, so the plan was not checked against the song.
 *
 * Song check (`options.song = { assetId, durationMs }`): the asset must exist (audio, not missing), its duration must match
 * `song.durationMs` within one frame and the plan end (without `timelineOffsetMs`) may exceed the song by at most one frame.
 *
 * `updatedAt` is kept unless the caller passes `stamp` (ISO 8601, no wall clock in here).
 */

import type { Clip, MediaAsset, Project, Track, VisualizerEvent } from "../core/models";
import { clipEndMs, clipIsLocked, sourceTimeAt, isVisualizerSceneId, FRAME_MS } from "../core/models";
import { applyNormalizedFades } from "../core/fades";
import { livingLinkedMate } from "../core/link";
import { sanitizeClip, sanitizeVisualizerEvent } from "../core/project";
import { clipsOverlapMs } from "../core/transition";
import { visualizerEventsOf, cuesOf } from "../core/visualizer";
import type { AutoCutPlan, AutoCutShot } from "./autoCutPlanner";

/** Plan versions this module understands. A test pins this to AUTO_CUT_VERSION. */
export const AUTOCUT_SUPPORTED_PLAN_VERSIONS: readonly string[] = ["autocut-1.0.0"];
export const AUTOCUT_ID_PREFIX = "ac_";
export const AUTOCUT_MAX_SHOTS = 20_000;
/** Highest plan fps the planner allows (MAX_AUTO_CUT_FPS). */
const AUTOCUT_MAX_FPS = 240;
/** 24 h plus the 1200 s song cap of the planner: no shot may start or end after this. */
export const AUTOCUT_MAX_TIME_MS = 24 * 60 * 60 * 1000 + 1200 * 1000;
/** Asset ids are cut to this many characters in error messages. */
export const AUTOCUT_MESSAGE_ID_CHARS = 64;
const AUTOCUT_MAX_STAMP_CHARS = 40;
const ISO_STAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

export type AutoCutApplyErrorCode =
  | "AUTOCUT_INVALID_PLAN"
  | "AUTOCUT_INVALID_OPTIONS"
  | "AUTOCUT_ASSET_MISSING"
  | "AUTOCUT_NO_V1"
  | "AUTOCUT_TARGET_NOT_EMPTY"
  | "AUTOCUT_TARGET_LOCKED"
  | "AUTOCUT_TARGET_LINKED"
  | "AUTOCUT_ID_COLLISION"
  | "AUTOCUT_SONG_MISMATCH"
  | "AUTOCUT_CLIP_NOT_SANITARY";

export type AutoCutApplyWarningCode =
  | "AUTOCUT_V1_MUTE_AFFECTS_OUTSIDE_CLIPS"
  | "AUTOCUT_VIS_COVERED_BY_V1"
  | "AUTOCUT_VIS_COVERED_BY_V2"
  | "AUTOCUT_V1_UNDER_V2"
  | "AUTOCUT_SONG_NOT_VERIFIED";

/** Not an error: the apply went through, but the user should know. `count` is the number of clips concerned (1 for a plan level notice, so it always shows). */
export interface AutoCutApplyWarning {
  code: AutoCutApplyWarningCode;
  count: number;
  message: string;
}

export interface AutoCutApplyError {
  code: AutoCutApplyErrorCode;
  message: string;
}

export interface AutoCutApplyOptions {
  /** Clear the autocut range first instead of refusing. Default false. */
  replaceExisting?: boolean;
  /** Mute V1 when placed video assets carry sound. Default true. */
  silenceMediaAudio?: boolean;
  /** ISO 8601 time (`2026-11-28T10:00:00Z`) for `updatedAt`. Default: keep the project's value. */
  stamp?: string;
  /**
   * The song the plan was made for. When given, apply refuses a stale plan (AUTOCUT_SONG_MISMATCH).
   * When missing, apply works as before and returns the warning AUTOCUT_SONG_NOT_VERIFIED.
   */
  song?: { assetId: string; durationMs: number };
}

export interface AutoCutApplySummary {
  rangeStartMs: number;
  rangeEndMs: number;
  visEventsAdded: number;
  clipsAdded: number;
  visEventsRemoved: number;
  visEventsTrimmed: number;
  cuesRemoved: number;
  clipsRemoved: number;
  clipsTrimmed: number;
  /** Transitions dropped: their clip was removed, or a trimmed clip no longer covers the transition window. */
  transitionsRemoved: number;
  v1Muted: boolean;
  warnings: AutoCutApplyWarning[];
}

export type AutoCutProjectOutcome =
  | { ok: true; project: Project; summary: AutoCutApplySummary }
  | { ok: false; error: AutoCutApplyError };

function fail(code: AutoCutApplyErrorCode, message: string): AutoCutProjectOutcome {
  return { ok: false, error: { code, message } };
}

const isInt = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v);

/** Id for an error message: control and bidi characters become `?`, cut to AUTOCUT_MESSAGE_ID_CHARS. */
// eslint-disable-next-line no-control-regex
const UNSAFE_MESSAGE_CHARS = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g;
export function safeIdForMessage(id: unknown): string {
  const text = typeof id === "string" ? id : String(typeof id);
  const cut = Array.from(text).slice(0, AUTOCUT_MESSAGE_ID_CHARS).join("").replace(UNSAFE_MESSAGE_CHARS, "?");
  return text.length > cut.length ? `${cut}...` : cut;
}

/** Field by field equality of two clips, a missing key equals `undefined` (sanitizeClip writes optional keys as undefined). */
function sameClip(a: Clip, b: Clip): boolean {
  const ra = a as unknown as Record<string, unknown>;
  const rb = b as unknown as Record<string, unknown>;
  for (const k of new Set([...Object.keys(ra), ...Object.keys(rb)])) if (!Object.is(ra[k], rb[k])) return false;
  return true;
}

/** Deterministic 32 bit tag over the shots (FNV-1a). */
export function autoCutTag(shots: readonly AutoCutShot[]): string {
  let h = 0x811c9dc5;
  const text = shots
    .map((s) => {
      const src = s.source;
      return src.kind === "vis"
        ? `${s.startMs}-${s.endMs}:v:${src.sceneId}`
        : `${s.startMs}-${s.endMs}:${src.kind}:${src.assetId}:${src.sourceInMs}`;
    })
    .join("|");
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193) >>> 0;
  return h.toString(16).padStart(8, "0");
}

export function isAutoCutId(id: string): boolean {
  return id.startsWith(AUTOCUT_ID_PREFIX);
}

/** Structural re-validation of a plan against the project. Fail closed. */
export function validateAutoCutPlan(project: Project, plan: AutoCutPlan): AutoCutApplyError | null {
  const bad = (message: string, code: AutoCutApplyErrorCode = "AUTOCUT_INVALID_PLAN") => ({ code, message });
  if (!plan || typeof plan !== "object") return bad("plan is missing");
  if (typeof plan.version !== "string" || !AUTOCUT_SUPPORTED_PLAN_VERSIONS.includes(plan.version)) return bad("plan version is not supported");
  if (!Array.isArray(plan.shots) || plan.shots.length === 0) return bad("plan has no shots");
  if (plan.shots.length > AUTOCUT_MAX_SHOTS) return bad("plan has too many shots");
  let prevEnd = -1;
  const assets = new Map<string, MediaAsset>();
  for (const a of project.assets) if (!assets.has(a.id)) assets.set(a.id, a);
  for (let i = 0; i < plan.shots.length; i++) {
    const s = plan.shots[i];
    if (!s || typeof s !== "object") return bad(`shot ${i} is invalid`);
    if (s.index !== i) return bad(`shot ${i} has a bad index`);
    if (!isInt(s.startMs) || !isInt(s.endMs) || s.startMs < 0 || s.endMs <= s.startMs) return bad(`shot ${i} has invalid times`);
    if (s.startMs > AUTOCUT_MAX_TIME_MS || s.endMs > AUTOCUT_MAX_TIME_MS) return bad(`shot ${i} is outside the supported timeline range`);
    if (s.durationMs !== s.endMs - s.startMs) return bad(`shot ${i} has an inconsistent duration`);
    if (i > 0 && s.startMs !== prevEnd) return bad(`shot ${i} is not contiguous`);
    prevEnd = s.endMs;
    const src = s.source;
    if (!src || typeof src !== "object") return bad(`shot ${i} has no source`);
    if (src.kind === "vis") {
      if (s.lane !== "VIS") return bad(`shot ${i} lane does not match its source`);
      if (!isVisualizerSceneId(src.sceneId)) return bad(`shot ${i} has an unknown scene id`);
    } else if (src.kind === "video" || src.kind === "image") {
      if (s.lane !== "V1") return bad(`shot ${i} lane does not match its source`);
      if (typeof src.assetId !== "string" || src.assetId.length === 0) return bad(`shot ${i} has no asset id`);
      if (!isInt(src.sourceInMs) || !isInt(src.sourceOutMs) || src.sourceInMs < 0 || src.sourceOutMs <= src.sourceInMs) {
        return bad(`shot ${i} has an invalid source window`);
      }
      if (src.sourceInMs > AUTOCUT_MAX_TIME_MS || src.sourceOutMs > AUTOCUT_MAX_TIME_MS) {
        return bad(`shot ${i} has a source window outside the supported range`);
      }
      if (src.sourceOutMs - src.sourceInMs !== s.durationMs) return bad(`shot ${i} source window does not match the shot length`);
      const a = assets.get(src.assetId);
      if (!a || a.missing || a.kind !== src.kind) {
        return bad(`shot ${i} asset ${safeIdForMessage(src.assetId)} is missing or has another kind`, "AUTOCUT_ASSET_MISSING");
      }
      if (src.kind === "video" && src.sourceOutMs > a.durationMs) return bad(`shot ${i} runs past the end of asset ${safeIdForMessage(src.assetId)}`);
    } else {
      return bad(`shot ${i} has an unknown source kind`);
    }
  }
  return null;
}

/**
 * Song check (QA N3, N7, N8). Needs a validated plan. Returns null when the plan fits the song.
 * One frame of tolerance is the longer of 1/30 s and one frame of the plan's own fps (a 24 or 25 fps `ceil` plan ends up to a
 * whole plan frame after the song). The plan start is `shots[0].startMs` and must agree with `options.timelineOffsetMs`.
 */
function checkSong(project: Project, plan: AutoCutPlan, song: { assetId: string; durationMs: number }): AutoCutApplyError | null {
  const mismatch = (message: string): AutoCutApplyError => ({ code: "AUTOCUT_SONG_MISMATCH", message });
  const invalid = (message: string): AutoCutApplyError => ({ code: "AUTOCUT_INVALID_PLAN", message });
  const o = (plan as { options?: { timelineOffsetMs?: unknown; fps?: unknown } }).options;
  const fps = o?.fps;
  if (typeof fps !== "number" || !Number.isFinite(fps) || fps <= 0 || fps > AUTOCUT_MAX_FPS) return invalid("plan options carry no valid fps");
  const offset = o?.timelineOffsetMs;
  if (!isInt(offset) || offset < 0 || offset > AUTOCUT_MAX_TIME_MS) return invalid("plan options carry no valid timelineOffsetMs");
  const planStart = plan.shots[0]!.startMs;
  if (planStart !== offset) return invalid(`the first shot starts at ${planStart} ms but the plan options say timelineOffsetMs ${offset}`);
  const tolerance = Math.max(FRAME_MS, 1000 / fps);
  const asset = project.assets.find((a) => a.id === song.assetId);
  if (!asset || asset.missing || asset.kind !== "audio") {
    return mismatch(`song asset ${safeIdForMessage(song.assetId)} is missing from the project or is not an audio asset`);
  }
  if (Math.abs(asset.durationMs - song.durationMs) > tolerance) {
    return mismatch(`song asset ${safeIdForMessage(song.assetId)} is ${asset.durationMs} ms long, the plan was made for ${song.durationMs} ms`);
  }
  const planEnd = plan.shots[plan.shots.length - 1]!.endMs - planStart;
  if (planEnd > song.durationMs + tolerance) {
    return mismatch(`the plan runs ${planEnd} ms but the song is only ${song.durationMs} ms long`);
  }
  return null;
}

/** Number of `clips` that overlap any of the sorted, non overlapping `[start, end)` intervals (binary search). */
function countOverlapping(clips: readonly Clip[], starts: readonly number[], ends: readonly number[]): number {
  let n = 0;
  for (const c of clips) {
    let lo = 0;
    let hi = ends.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (ends[mid]! > c.startMs) hi = mid;
      else lo = mid + 1;
    }
    if (lo < ends.length && starts[lo]! < clipEndMs(c)) n += 1;
  }
  return n;
}

const overlaps = (aStart: number, aEnd: number, bStart: number, bEnd: number) => aStart < bEnd && aEnd > bStart;

export function autoCutProject(project: Project, plan: AutoCutPlan, options: AutoCutApplyOptions = {}): AutoCutProjectOutcome {
  if (!options || typeof options !== "object") return fail("AUTOCUT_INVALID_OPTIONS", "options must be an object");
  const replaceExisting = options.replaceExisting ?? false;
  const silenceMediaAudio = options.silenceMediaAudio ?? true;
  if (typeof replaceExisting !== "boolean" || typeof silenceMediaAudio !== "boolean") {
    return fail("AUTOCUT_INVALID_OPTIONS", "replaceExisting and silenceMediaAudio must be booleans");
  }
  if (
    options.stamp !== undefined &&
    (typeof options.stamp !== "string" ||
      options.stamp.length > AUTOCUT_MAX_STAMP_CHARS ||
      !ISO_STAMP.test(options.stamp) ||
      !Number.isFinite(Date.parse(options.stamp)))
  ) {
    return fail("AUTOCUT_INVALID_OPTIONS", "stamp must be an ISO 8601 date string like 2026-11-28T10:00:00Z");
  }
  const song = options.song;
  if (song !== undefined) {
    if (
      !song ||
      typeof song !== "object" ||
      typeof song.assetId !== "string" ||
      song.assetId.length === 0 ||
      !isInt(song.durationMs) ||
      song.durationMs <= 0 ||
      song.durationMs > AUTOCUT_MAX_TIME_MS
    ) {
      return fail("AUTOCUT_INVALID_OPTIONS", "song must be { assetId, durationMs } with a positive integer duration");
    }
  }
  const invalid = validateAutoCutPlan(project, plan);
  if (invalid) return { ok: false, error: invalid };
  if (song) {
    const stale = checkSong(project, plan, song);
    if (stale) return { ok: false, error: stale };
  }

  const shots = plan.shots;
  const rs = shots[0]!.startMs;
  const re = shots[shots.length - 1]!.endMs;
  const mediaShots = shots.filter((s) => s.lane === "V1");
  const visShots = shots.filter((s) => s.lane === "VIS");
  if (mediaShots.length > 0 && !project.tracks.some((t) => t.id === "V1" && t.kind === "video")) {
    return fail("AUTOCUT_NO_V1", "the project has no V1 track");
  }

  // Existing content in the target range.
  const v1Hits = mediaShots.length > 0 ? project.clips.filter((c) => c.trackId === "V1" && overlaps(c.startMs, clipEndMs(c), rs, re)) : [];
  const events = visualizerEventsOf(project);
  const evHits = visShots.length > 0 ? events.filter((e) => overlaps(e.startMs, e.startMs + e.durationMs, rs, re)) : [];
  const cueHits = visShots.length > 0 ? cuesOf(project).filter((c) => c.startMs >= rs && c.startMs < re) : [];
  if (!replaceExisting && (v1Hits.length > 0 || evHits.length > 0 || cueHits.length > 0)) {
    return fail(
      "AUTOCUT_TARGET_NOT_EMPTY",
      `the range ${rs}-${re} ms already has ${v1Hits.length} V1 clip(s), ${evHits.length} VIS event(s), ${cueHits.length} VIS cue(s)`,
    );
  }
  if (replaceExisting) {
    for (const c of v1Hits) {
      if (clipIsLocked(c)) return fail("AUTOCUT_TARGET_LOCKED", `V1 clip ${safeIdForMessage(c.id)} is locked`);
      if (livingLinkedMate(project, c.id)) return fail("AUTOCUT_TARGET_LINKED", `V1 clip ${safeIdForMessage(c.id)} has a linked A clip, unlink or remove it first`);
    }
  }

  // Clear the range (pure math, no random ids).
  const existingClipIds = new Set(project.clips.map((c) => c.id));
  const existingEventIds = new Set(events.map((e) => e.id));
  let clips: Clip[] = project.clips;
  let clipsRemoved = 0;
  let clipsTrimmed = 0;
  const removedClipIds = new Set<string>();
  const trimmedClipIds = new Set<string>();
  if (replaceExisting && v1Hits.length > 0) {
    const hit = new Set(v1Hits.map((c) => c.id));
    const out: Clip[] = [];
    for (const c of project.clips) {
      if (!hit.has(c.id)) {
        out.push(c);
        continue;
      }
      const end = clipEndMs(c);
      const pieces: Clip[] = [];
      if (c.startMs < rs) {
        pieces.push(applyNormalizedFades({ ...c, durationMs: rs - c.startMs, sourceOutMs: sourceTimeAt(c, rs) }));
      }
      if (end > re) {
        const rightId = `${c.id}~r`;
        if (existingClipIds.has(rightId)) return fail("AUTOCUT_ID_COLLISION", `clip id ${safeIdForMessage(rightId)} already exists`);
        pieces.push(
          applyNormalizedFades({
            ...c,
            id: c.startMs < rs ? rightId : c.id,
            startMs: re,
            durationMs: end - re,
            sourceInMs: sourceTimeAt(c, re),
          }),
        );
      }
      if (pieces.length === 0) {
        clipsRemoved += 1;
        removedClipIds.add(c.id);
      } else {
        clipsTrimmed += 1;
        trimmedClipIds.add(c.id);
        out.push(...pieces);
      }
    }
    clips = out;
  }

  let visEvents: VisualizerEvent[] = events;
  let visEventsRemoved = 0;
  let visEventsTrimmed = 0;
  let cues = project.visualizer.cues ?? [];
  let cuesRemoved = 0;
  if (replaceExisting && (evHits.length > 0 || cueHits.length > 0)) {
    const hit = new Set(evHits.map((e) => e.id));
    const out: VisualizerEvent[] = [];
    for (const e of events) {
      if (!hit.has(e.id)) {
        out.push(e);
        continue;
      }
      const end = e.startMs + e.durationMs;
      const pieces: VisualizerEvent[] = [];
      if (e.startMs < rs && rs - e.startMs >= 1) pieces.push({ ...e, durationMs: rs - e.startMs });
      if (end > re && end - re >= 1) {
        const rightId = e.startMs < rs ? `${e.id}~r` : e.id;
        if (rightId !== e.id && existingEventIds.has(rightId)) return fail("AUTOCUT_ID_COLLISION", `VIS event id ${safeIdForMessage(rightId)} already exists`);
        pieces.push({ ...e, id: rightId, startMs: re, durationMs: end - re });
      }
      if (pieces.length === 0) visEventsRemoved += 1;
      else {
        visEventsTrimmed += 1;
        out.push(...pieces);
      }
    }
    visEvents = out;
    const keptCues = cues.filter((c) => !(c.startMs >= rs && c.startMs < re));
    cuesRemoved = cues.length - keptCues.length;
    cues = keptCues;
  }

  // New content with deterministic ids.
  const tag = autoCutTag(shots);
  const taken = new Set<string>([...clips.map((c) => c.id), ...visEvents.map((e) => e.id)]);
  const newClips: Clip[] = [];
  const newEvents: VisualizerEvent[] = [];
  let muteV1 = false;
  const assetsById = new Map<string, MediaAsset>();
  for (const a of project.assets) if (!assetsById.has(a.id)) assetsById.set(a.id, a);
  for (const s of shots) {
    const src = s.source;
    if (src.kind === "vis") {
      const id = `${AUTOCUT_ID_PREFIX}ve_${tag}_${s.index}`;
      if (taken.has(id)) return fail("AUTOCUT_ID_COLLISION", `VIS event id ${safeIdForMessage(id)} already exists`);
      taken.add(id);
      const ev = sanitizeVisualizerEvent({ id, sceneId: src.sceneId, startMs: s.startMs, durationMs: s.durationMs });
      if (!ev || ev.startMs !== s.startMs || ev.durationMs !== s.durationMs) return fail("AUTOCUT_INVALID_PLAN", `shot ${s.index} is not a valid VIS event`);
      newEvents.push(ev);
    } else {
      const id = `${AUTOCUT_ID_PREFIX}clip_${tag}_${s.index}`;
      if (taken.has(id)) return fail("AUTOCUT_ID_COLLISION", `clip id ${safeIdForMessage(id)} already exists`);
      taken.add(id);
      const built: Clip = {
        id,
        assetId: src.assetId,
        trackId: "V1",
        startMs: s.startMs,
        durationMs: s.durationMs,
        sourceInMs: src.sourceInMs,
        sourceOutMs: src.sourceOutMs,
        gain: 1,
        fadeInMs: 0,
        fadeOutMs: 0,
        rate: 1,
      };
      // Same sanitizer as project load. A clip that would change on load is never written (fail closed).
      const clean = sanitizeClip(built);
      if (!clean || !sameClip(clean, built)) {
        return fail("AUTOCUT_CLIP_NOT_SANITARY", `shot ${s.index} would not survive the project load sanitizer`);
      }
      newClips.push(built);
      if (src.kind === "video" && assetsById.get(src.assetId)?.hasAudio !== false) muteV1 = true;
    }
  }

  const mergedEvents = [...visEvents, ...newEvents].sort((a, b) => a.startMs - b.startMs || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  for (let i = 1; i < mergedEvents.length; i++) {
    const p = mergedEvents[i - 1]!;
    if (p.startMs + p.durationMs > mergedEvents[i]!.startMs && (isAutoCutId(p.id) || isAutoCutId(mergedEvents[i]!.id))) {
      return fail("AUTOCUT_TARGET_NOT_EMPTY", "VIS events would overlap");
    }
  }

  let tracks: Track[] = project.tracks;
  let v1Muted = false;
  if (silenceMediaAudio && muteV1) {
    const v1 = project.tracks.find((t) => t.id === "V1");
    if (v1 && !v1.muted) {
      tracks = project.tracks.map((t) => (t.id === "V1" ? { ...t, muted: true } : t));
      v1Muted = true;
    }
  }

  // Transitions: drop those of removed clips. A trimmed clip keeps its id, so its transition must still lie fully inside
  // the overlap of its pair, otherwise it would blend a clip that is no longer on screen. Such a transition is dropped.
  const clipsNow = new Map(clips.map((c) => [c.id, c] as const));
  const transitions = (project.transitions ?? []).filter((t) => {
    if (removedClipIds.has(t.sourceAClipId) || removedClipIds.has(t.sourceBClipId)) return false;
    if (!trimmedClipIds.has(t.sourceAClipId) && !trimmedClipIds.has(t.sourceBClipId)) return true;
    const a = clipsNow.get(t.sourceAClipId);
    const b = clipsNow.get(t.sourceBClipId);
    if (!a || !b) return false;
    const overlap = clipsOverlapMs(a, b);
    return !!overlap && t.startMs >= overlap.startMs && t.startMs + Math.max(0, t.durationMs) <= overlap.startMs + overlap.durationMs;
  });
  const transitionsRemoved = (project.transitions ?? []).length - transitions.length;

  // Warnings (typed, never a refusal).
  const warnings: AutoCutApplyWarning[] = [];
  const shown = (c: Clip) => c.enabled !== false;
  if (v1Muted) {
    // Distinct user clips (original clips, not their trimmed pieces, no earlier Auto-Cut clips) that keep audible material
    // outside the range. Removed clips are gone, so they do not count.
    const outside = project.clips.filter((c) => {
      if (c.trackId !== "V1" || !shown(c) || c.gain <= 0 || isAutoCutId(c.id) || removedClipIds.has(c.id)) return false;
      if (!(c.startMs < rs || clipEndMs(c) > re)) return false;
      const a = assetsById.get(c.assetId);
      return !!a && a.kind === "video" && a.hasAudio !== false;
    }).length;
    if (outside > 0) {
      warnings.push({
        code: "AUTOCUT_V1_MUTE_AFFECTS_OUTSIDE_CLIPS",
        count: outside,
        message: `muting V1 also silences ${outside} audible V1 clip(s) outside the Auto-Cut range, use silenceMediaAudio: false to keep them audible`,
      });
    }
  }
  if (visShots.length > 0) {
    const starts = visShots.map((s) => s.startMs);
    const ends = visShots.map((s) => s.endMs);
    const own = (c: Clip) => !isAutoCutId(c.id) && shown(c);
    const underV1 = countOverlapping(clips.filter((c) => c.trackId === "V1" && own(c)), starts, ends);
    if (underV1 > 0) {
      warnings.push({ code: "AUTOCUT_VIS_COVERED_BY_V1", count: underV1, message: `${underV1} V1 clip(s) cover VIS shots, the picture there is the clip, not the VIS event` });
    }
    const underV2 = countOverlapping(clips.filter((c) => c.trackId === "V2" && own(c)), starts, ends);
    if (underV2 > 0) {
      warnings.push({ code: "AUTOCUT_VIS_COVERED_BY_V2", count: underV2, message: `${underV2} V2 clip(s) cover VIS shots, the picture there is the clip, not the VIS event` });
    }
  }
  if (mediaShots.length > 0) {
    const over = countOverlapping(
      clips.filter((c) => c.trackId === "V2" && shown(c)),
      mediaShots.map((s) => s.startMs),
      mediaShots.map((s) => s.endMs),
    );
    if (over > 0) {
      warnings.push({ code: "AUTOCUT_V1_UNDER_V2", count: over, message: `${over} V2 clip(s) are in front of new V1 media shots and hide them` });
    }
  }
  if (!song) {
    warnings.push({ code: "AUTOCUT_SONG_NOT_VERIFIED", count: 1, message: "no song was passed, the plan was not checked against the song" });
  }

  const visualizer =
    visShots.length > 0
      ? { ...project.visualizer, enabled: true, muted: false, events: mergedEvents, cues }
      : project.visualizer;
  const next: Project = {
    ...project,
    tracks,
    clips: [...clips, ...newClips],
    transitions,
    visualizer,
    updatedAt: options.stamp ?? project.updatedAt,
  };
  return {
    ok: true,
    project: next,
    summary: {
      rangeStartMs: rs,
      rangeEndMs: re,
      visEventsAdded: newEvents.length,
      clipsAdded: newClips.length,
      visEventsRemoved,
      visEventsTrimmed,
      cuesRemoved,
      clipsRemoved,
      clipsTrimmed,
      transitionsRemoved,
      v1Muted,
      warnings,
    },
  };
}
