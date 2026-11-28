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
 * `updatedAt` is kept unless the caller passes `stamp` (no wall clock in here).
 */

import type { Clip, Project, Track, VisualizerEvent } from "../core/models";
import { clipEndMs, clipIsLocked, sourceTimeAt, assetById, isVisualizerSceneId } from "../core/models";
import { applyNormalizedFades } from "../core/fades";
import { livingLinkedMate } from "../core/link";
import { sanitizeVisualizerEvent } from "../core/project";
import { visualizerEventsOf, cuesOf } from "../core/visualizer";
import type { AutoCutPlan, AutoCutShot } from "./autoCutPlanner";

/** Plan versions this module understands. A test pins this to AUTO_CUT_VERSION. */
export const AUTOCUT_SUPPORTED_PLAN_VERSIONS: readonly string[] = ["autocut-1.0.0"];
export const AUTOCUT_ID_PREFIX = "ac_";
export const AUTOCUT_MAX_SHOTS = 20_000;

export type AutoCutApplyErrorCode =
  | "AUTOCUT_INVALID_PLAN"
  | "AUTOCUT_INVALID_OPTIONS"
  | "AUTOCUT_ASSET_MISSING"
  | "AUTOCUT_NO_V1"
  | "AUTOCUT_TARGET_NOT_EMPTY"
  | "AUTOCUT_TARGET_LOCKED"
  | "AUTOCUT_TARGET_LINKED"
  | "AUTOCUT_ID_COLLISION";

export interface AutoCutApplyError {
  code: AutoCutApplyErrorCode;
  message: string;
}

export interface AutoCutApplyOptions {
  /** Clear the autocut range first instead of refusing. Default false. */
  replaceExisting?: boolean;
  /** Mute V1 when placed video assets carry sound. Default true. */
  silenceMediaAudio?: boolean;
  /** ISO time for `updatedAt`. Default: keep the project's value. */
  stamp?: string;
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
  v1Muted: boolean;
}

export type AutoCutProjectOutcome =
  | { ok: true; project: Project; summary: AutoCutApplySummary }
  | { ok: false; error: AutoCutApplyError };

function fail(code: AutoCutApplyErrorCode, message: string): AutoCutProjectOutcome {
  return { ok: false, error: { code, message } };
}

const isInt = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v);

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
  for (let i = 0; i < plan.shots.length; i++) {
    const s = plan.shots[i];
    if (!s || typeof s !== "object") return bad(`shot ${i} is invalid`);
    if (s.index !== i) return bad(`shot ${i} has a bad index`);
    if (!isInt(s.startMs) || !isInt(s.endMs) || s.startMs < 0 || s.endMs <= s.startMs) return bad(`shot ${i} has invalid times`);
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
      if (src.sourceOutMs - src.sourceInMs !== s.durationMs) return bad(`shot ${i} source window does not match the shot length`);
      const a = assetById(project, src.assetId);
      if (!a || a.missing || a.kind !== src.kind) return bad(`shot ${i} asset ${src.assetId} is missing or has another kind`, "AUTOCUT_ASSET_MISSING");
      if (src.kind === "video" && src.sourceOutMs > a.durationMs) return bad(`shot ${i} runs past the end of asset ${src.assetId}`);
    } else {
      return bad(`shot ${i} has an unknown source kind`);
    }
  }
  return null;
}

const overlaps = (aStart: number, aEnd: number, bStart: number, bEnd: number) => aStart < bEnd && aEnd > bStart;

export function autoCutProject(project: Project, plan: AutoCutPlan, options: AutoCutApplyOptions = {}): AutoCutProjectOutcome {
  if (!options || typeof options !== "object") return fail("AUTOCUT_INVALID_OPTIONS", "options must be an object");
  const replaceExisting = options.replaceExisting ?? false;
  const silenceMediaAudio = options.silenceMediaAudio ?? true;
  if (typeof replaceExisting !== "boolean" || typeof silenceMediaAudio !== "boolean") {
    return fail("AUTOCUT_INVALID_OPTIONS", "replaceExisting and silenceMediaAudio must be booleans");
  }
  if (options.stamp !== undefined && (typeof options.stamp !== "string" || !Number.isFinite(Date.parse(options.stamp)))) {
    return fail("AUTOCUT_INVALID_OPTIONS", "stamp must be an ISO date string");
  }
  const invalid = validateAutoCutPlan(project, plan);
  if (invalid) return { ok: false, error: invalid };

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
      if (clipIsLocked(c)) return fail("AUTOCUT_TARGET_LOCKED", `V1 clip ${c.id} is locked`);
      if (livingLinkedMate(project, c.id)) return fail("AUTOCUT_TARGET_LINKED", `V1 clip ${c.id} has a linked A clip, unlink or remove it first`);
    }
  }

  // Clear the range (pure math, no random ids).
  const existingClipIds = new Set(project.clips.map((c) => c.id));
  const existingEventIds = new Set(events.map((e) => e.id));
  let clips: Clip[] = project.clips;
  let clipsRemoved = 0;
  let clipsTrimmed = 0;
  const removedClipIds = new Set<string>();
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
        if (existingClipIds.has(rightId)) return fail("AUTOCUT_ID_COLLISION", `clip id ${rightId} already exists`);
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
        if (rightId !== e.id && existingEventIds.has(rightId)) return fail("AUTOCUT_ID_COLLISION", `VIS event id ${rightId} already exists`);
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
  for (const s of shots) {
    const src = s.source;
    if (src.kind === "vis") {
      const id = `${AUTOCUT_ID_PREFIX}ve_${tag}_${s.index}`;
      if (taken.has(id)) return fail("AUTOCUT_ID_COLLISION", `VIS event id ${id} already exists`);
      taken.add(id);
      const ev = sanitizeVisualizerEvent({ id, sceneId: src.sceneId, startMs: s.startMs, durationMs: s.durationMs });
      if (!ev || ev.startMs !== s.startMs || ev.durationMs !== s.durationMs) return fail("AUTOCUT_INVALID_PLAN", `shot ${s.index} is not a valid VIS event`);
      newEvents.push(ev);
    } else {
      const id = `${AUTOCUT_ID_PREFIX}clip_${tag}_${s.index}`;
      if (taken.has(id)) return fail("AUTOCUT_ID_COLLISION", `clip id ${id} already exists`);
      taken.add(id);
      newClips.push({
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
      });
      if (src.kind === "video" && assetById(project, src.assetId)?.hasAudio !== false) muteV1 = true;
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

  const transitions = (project.transitions ?? []).filter((t) => !removedClipIds.has(t.sourceAClipId) && !removedClipIds.has(t.sourceBClipId));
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
      v1Muted,
    },
  };
}
