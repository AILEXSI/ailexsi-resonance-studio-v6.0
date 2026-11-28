/**
 * Beat-Slicer Lab: pure model (no DOM, no Web Audio).
 *
 * Everything here is deterministic and unit tested. The lab only reads the
 * StemBeatSlicer result; display shifts (transient vs bass body) never mutate
 * the analysis result. Nothing is persisted into the project (schema untouched).
 */

import {
  analyzeStemBuffer,
  mixToMono,
  MAX_DURATION_SEC,
  type AudioBufferLike,
  type StemBeatSlicerResult,
} from "../../ai-video/stemBeatSlicer.ts";
import { lowerBound } from "../../ai-video/stemBeatDsp.ts";

// ---------------------------------------------------------------------------
// Stems and roles
// ---------------------------------------------------------------------------

export type StemRole = "drums" | "bass" | "vocals" | "music" | "other";

export const STEM_ROLE_LABELS: Readonly<Record<StemRole, string>> = Object.freeze({
  drums: "Drums",
  bass: "Bass",
  vocals: "Gesang",
  music: "Musik",
  other: "Sonstiges",
});

export const STEM_ROLES: readonly StemRole[] = ["drums", "bass", "vocals", "music", "other"];

/** Compressed file size cap (checked before arrayBuffer / decode). 256 MB. */
export const MAX_STEM_FILE_BYTES = 256 * 1024 * 1024;
/** Maximum stems held in the lab at once. */
export const MAX_STEMS = 8;
/** Re-export of the slicer duration cap (20 min), applied to every decoded stem. */
export { MAX_DURATION_SEC };

export const STEM_FILE_TOO_LARGE_MESSAGE = "Datei ist zu gross (maximal 256 MB).";
export const STEM_TOO_LONG_MESSAGE = `Audio ist zu lang (maximal ${MAX_DURATION_SEC} s).`;
export const STEM_TOO_MANY_MESSAGE = "Maximal 8 Stems. Diese Datei wurde nicht geladen.";

export function assertStemFileSize(size: number): void {
  if (size > MAX_STEM_FILE_BYTES) throw new Error(STEM_FILE_TOO_LARGE_MESSAGE);
}

export function durationOfBuffer(buffer: { duration?: number; length: number; sampleRate: number }): number {
  if (typeof buffer.duration === "number" && Number.isFinite(buffer.duration)) return buffer.duration;
  return buffer.sampleRate > 0 ? buffer.length / buffer.sampleRate : 0;
}

export function assertStemDuration(buffer: { duration?: number; length: number; sampleRate: number }): void {
  if (durationOfBuffer(buffer) > MAX_DURATION_SEC) throw new Error(STEM_TOO_LONG_MESSAGE);
}

export interface StemImportPlan {
  accepted: File[];
  overflow: File[];
  /** Overflow rows (error, not decoded) are appended only when the list was still under the cap. */
  appendOverflowRows: boolean;
}

/** Splits a file batch into slots that may be loaded and files that exceed MAX_STEMS. */
export function planStemImport(currentCount: number, files: readonly File[]): StemImportPlan {
  const room = Math.max(0, MAX_STEMS - currentCount);
  return {
    accepted: files.slice(0, room) as File[],
    overflow: files.slice(room) as File[],
    appendOverflowRows: currentCount < MAX_STEMS && files.length > room,
  };
}

export type StemStatus = "decoding" | "ready" | "error";

export interface LabStem {
  id: string;
  name: string;
  role: StemRole;
  status: StemStatus;
  buffer: AudioBufferLike | null;
  error: string | null;
  /** Included in the playback mix. */
  inMix: boolean;
}

/** Role guess from the file name (Suno stems usually carry "(Drums)", "(Bass)" ...). */
export function guessStemRole(fileName: string): StemRole {
  const n = fileName.toLowerCase();
  if (/(drum|kick|perc|schlagzeug|beat)/.test(n)) return "drums";
  if (/bass/.test(n)) return "bass";
  if (/(vocal|vox|voice|gesang|stimme)/.test(n)) return "vocals";
  if (/(instrument|music|musik|melod|synth|keys|guitar|gitarre|piano)/.test(n)) return "music";
  return "other";
}

export type StemValidationCode = "OK" | "NO_STEMS" | "NO_DRUMS" | "MULTIPLE_DRUMS" | "DRUMS_NOT_READY";

export interface StemValidation {
  ok: boolean;
  code: StemValidationCode;
  message: string;
  drums: LabStem | null;
}

/** Exactly one decoded stem with role "drums" is required for the analysis. */
export function validateStems(stems: readonly LabStem[]): StemValidation {
  if (stems.length === 0) {
    return { ok: false, code: "NO_STEMS", message: "Noch kein Stem importiert.", drums: null };
  }
  const drums = stems.filter((s) => s.role === "drums");
  if (drums.length === 0) {
    return {
      ok: false,
      code: "NO_DRUMS",
      message: "Drums Stem fehlt. Bitte einen Stem als Drums markieren.",
      drums: null,
    };
  }
  if (drums.length > 1) {
    return {
      ok: false,
      code: "MULTIPLE_DRUMS",
      message: "Mehrere Stems sind als Drums markiert. Bitte genau einen waehlen.",
      drums: null,
    };
  }
  const d = drums[0];
  if (d.status !== "ready" || !d.buffer) {
    return {
      ok: false,
      code: "DRUMS_NOT_READY",
      message: d.status === "error" ? `Drums Stem konnte nicht dekodiert werden: ${d.error ?? "unbekannt"}` : "Drums Stem wird noch dekodiert.",
      drums: null,
    };
  }
  return { ok: true, code: "OK", message: "Bereit zur Analyse.", drums: d };
}

// ---------------------------------------------------------------------------
// Model profiles (labels mark Wan / LTX as assumptions)
// ---------------------------------------------------------------------------

export interface LabProfileOption {
  id: string;
  label: string;
  assumption: boolean;
}

export const LAB_PROFILES: readonly LabProfileOption[] = Object.freeze([
  { id: "wan-2.1", label: "Wan 2.1, 16 fps, 4n+1 (Annahme)", assumption: true },
  { id: "ltx-video", label: "LTX-Video, 24 fps, 8n+1 (Annahme)", assumption: true },
  { id: "ltx-video-25", label: "LTX-Video, 25 fps, 8n+1 (Annahme)", assumption: true },
  { id: "generic-24", label: "Generisch 24 fps (Referenz)", assumption: false },
]);

export const DEFAULT_LAB_PROFILE = "wan-2.1";

export function isLabProfile(id: string): boolean {
  return LAB_PROFILES.some((p) => p.id === id);
}

// ---------------------------------------------------------------------------
// Analysis pipeline (pure) and cache per drums stem + profile
// ---------------------------------------------------------------------------

/** The lab's analysis pipeline: the drums stem through the unchanged StemBeatSlicer API. */
export function runLabPipeline(drums: AudioBufferLike, profileId: string): StemBeatSlicerResult {
  return analyzeStemBuffer(drums, { modelProfile: profileId });
}

export interface AnalysisCache {
  get(stemId: string, profileId: string): StemBeatSlicerResult | undefined;
  set(stemId: string, profileId: string, result: StemBeatSlicerResult): void;
  clear(): void;
  size(): number;
}

export function createAnalysisCache(): AnalysisCache {
  const map = new Map<string, StemBeatSlicerResult>();
  const key = (s: string, p: string) => `${s}\u0000${p}`;
  return {
    get: (s, p) => map.get(key(s, p)),
    set: (s, p, r) => {
      map.set(key(s, p), r);
    },
    clear: () => map.clear(),
    size: () => map.size,
  };
}

/**
 * Runs the pipeline after yielding once to the event loop so the UI can paint
 * its "Analyse laeuft" state first. The analysis itself is synchronous (no
 * worker pattern exists in this repo); see docs/ai/BEAT_SLICER_LAB.md.
 */
export function runLabPipelineAsync(
  drums: AudioBufferLike,
  profileId: string,
  schedule: (fn: () => void) => void = (fn) => setTimeout(fn, 0),
): Promise<StemBeatSlicerResult> {
  return new Promise((resolve, reject) => {
    schedule(() => {
      try {
        resolve(runLabPipeline(drums, profileId));
      } catch (e) {
        reject(e);
      }
    });
  });
}

// ---------------------------------------------------------------------------
// Display markers: transient vs bass body
// ---------------------------------------------------------------------------

export type MarkerMode = "transient" | "bass";

/** Measured offset between broadband transient and low pass bass body on the real drum stem (PR #26). */
export const DEFAULT_BASS_OFFSET_MS = 54;
export const MAX_BASS_OFFSET_MS = 250;

export function markerShiftSec(mode: MarkerMode, bassOffsetMs: number): number {
  if (mode !== "bass" || !Number.isFinite(bassOffsetMs)) return 0;
  const ms = Math.max(-MAX_BASS_OFFSET_MS, Math.min(MAX_BASS_OFFSET_MS, bassOffsetMs));
  return ms / 1000;
}

export function shiftTime(t: number, shiftSec: number, duration: number): number {
  const x = t + shiftSec;
  if (x < 0) return 0;
  if (x > duration) return duration;
  return x;
}

export interface DisplayBeat {
  time: number;
  analysisTime: number;
  beatPosition: number;
  barIndex: number;
  isDownbeat: boolean;
}

export interface DisplayCut {
  time: number;
  analysisTime: number;
  sceneIndex: number;
}

export interface DisplayMarkers {
  shiftSec: number;
  beats: DisplayBeat[];
  /** Sorted display times of beats, for binary search. */
  beatTimes: number[];
  cuts: DisplayCut[];
  bar1: { time: number; analysisTime: number } | null;
}

/** Read only view of the analysis: shifted marker times, the result is never mutated. */
export function buildDisplayMarkers(
  result: StemBeatSlicerResult,
  mode: MarkerMode,
  bassOffsetMs: number,
): DisplayMarkers {
  const shift = markerShiftSec(mode, bassOffsetMs);
  const d = result.duration;
  const beats: DisplayBeat[] = result.beats.map((b) => ({
    time: shiftTime(b.time, shift, d),
    analysisTime: b.time,
    beatPosition: b.beatPosition,
    barIndex: b.barIndex,
    isDownbeat: b.beatPosition === 1,
  }));
  const cuts: DisplayCut[] = [];
  for (const s of result.scenes) {
    if (s.index === 0) continue;
    cuts.push({ time: shiftTime(s.startTime, shift, d), analysisTime: s.startTime, sceneIndex: s.index });
  }
  const first = result.beats.find((b) => b.beatPosition === 1 && b.barIndex === 0);
  const bar1 = first ? { time: shiftTime(first.time, shift, d), analysisTime: first.time } : null;
  return { shiftSec: shift, beats, beatTimes: beats.map((b) => b.time), cuts, bar1 };
}

/** Index range [from, to) of sorted times inside [start, end]. */
export function rangeInView(sortedTimes: readonly number[], start: number, end: number): [number, number] {
  return [lowerBound(sortedTimes, start), lowerBound(sortedTimes, end + 1e-12)];
}

// ---------------------------------------------------------------------------
// Scene list
// ---------------------------------------------------------------------------

export interface SceneRow {
  index: number;
  startTime: number;
  endTime: number;
  duration: number;
  frameCount: number;
  frameResidual: number;
  energy: number;
  /** "Takt 3, Schlag 1", "Auftakt, Schlag 4" or "kein Beat". */
  barLabel: string;
  /** Start shifted like the markers; the playhead jumps here. */
  displayStart: number;
}

export function barLabel(barPosition: number | null, beatPosition: number | null): string {
  if (barPosition === null || beatPosition === null) return "kein Beat";
  if (barPosition < 0) return `Auftakt, Schlag ${beatPosition}`;
  return `Takt ${barPosition + 1}, Schlag ${beatPosition}`;
}

export function buildSceneRows(result: StemBeatSlicerResult, mode: MarkerMode, bassOffsetMs: number): SceneRow[] {
  const shift = markerShiftSec(mode, bassOffsetMs);
  return result.scenes.map((s) => ({
    index: s.index,
    startTime: s.startTime,
    endTime: s.endTime,
    duration: s.duration,
    frameCount: s.frameCount,
    frameResidual: s.frameResidual,
    energy: s.energy,
    barLabel: barLabel(s.barPosition, s.beatPosition),
    displayStart: s.index === 0 ? 0 : shiftTime(s.startTime, shift, result.duration),
  }));
}

// ---------------------------------------------------------------------------
// Clicks
// ---------------------------------------------------------------------------

export type ClickKind = "cut" | "downbeat";

export interface ClickEvent {
  time: number;
  kind: ClickKind;
}

export interface ClickToggles {
  cuts: boolean;
  downbeats: boolean;
}

/**
 * Sorted click events on display times. When a cut and a downbeat fall within
 * 1 ms, one "cut" click is kept (a cut usually sits on a downbeat).
 */
export function buildClickEvents(markers: DisplayMarkers, toggles: ClickToggles): ClickEvent[] {
  const ev: ClickEvent[] = [];
  if (toggles.cuts) for (const c of markers.cuts) ev.push({ time: c.time, kind: "cut" });
  if (toggles.downbeats) for (const b of markers.beats) if (b.isDownbeat) ev.push({ time: b.time, kind: "downbeat" });
  ev.sort((a, b) => a.time - b.time || (a.kind === b.kind ? 0 : a.kind === "cut" ? -1 : 1));
  const out: ClickEvent[] = [];
  for (const e of ev) {
    const last = out[out.length - 1];
    if (last && Math.abs(e.time - last.time) <= 0.001) continue;
    out.push(e);
  }
  return out;
}

export interface ScheduledClick {
  /** AudioContext time. */
  when: number;
  kind: ClickKind;
  trackTime: number;
}

/** Maps track times to AudioContext times for a playback started at `playFrom` (track) / `ctxStart` (context). */
export function scheduleClicks(events: readonly ClickEvent[], playFrom: number, ctxStart: number): ScheduledClick[] {
  const times = events.map((e) => e.time);
  const i0 = lowerBound(times, playFrom - 1e-9);
  const out: ScheduledClick[] = [];
  for (let i = i0; i < events.length; i++) {
    out.push({ when: ctxStart + (events[i].time - playFrom), kind: events[i].kind, trackTime: events[i].time });
  }
  return out;
}

export const CLICK_FREQ_HZ: Readonly<Record<ClickKind, number>> = Object.freeze({ cut: 1760, downbeat: 1000 });
export const CLICK_LENGTH_SEC = 0.025;

/** Deterministic synthesized click (decaying sine), no audio assets. */
export function synthClick(sampleRate: number, kind: ClickKind): Float32Array {
  const n = Math.max(1, Math.round(sampleRate * CLICK_LENGTH_SEC));
  const out = new Float32Array(n);
  const f = CLICK_FREQ_HZ[kind];
  const amp = kind === "cut" ? 0.6 : 0.45;
  for (let i = 0; i < n; i++) {
    const t = i / sampleRate;
    out[i] = amp * Math.sin(2 * Math.PI * f * t) * Math.exp(-t * 180);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Waveform and view
// ---------------------------------------------------------------------------

export interface WaveformPeaks {
  min: Float32Array;
  max: Float32Array;
  duration: number;
}

/** Min / max peaks of the mono mix over `bins` equal time slices. */
export function computeWaveformPeaks(buffer: AudioBufferLike, bins: number): WaveformPeaks {
  const mono = mixToMono(buffer);
  const n = Math.max(1, Math.floor(bins));
  const min = new Float32Array(n);
  const max = new Float32Array(n);
  const len = mono.length;
  for (let b = 0; b < n; b++) {
    const a = Math.floor((b * len) / n);
    const e = Math.max(a + 1, Math.floor(((b + 1) * len) / n));
    let lo = 0;
    let hi = 0;
    for (let i = a; i < e && i < len; i++) {
      const v = mono[i];
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
    min[b] = lo;
    max[b] = hi;
  }
  return { min, max, duration: buffer.sampleRate > 0 ? len / buffer.sampleRate : 0 };
}

/** Visible window: whole track, or `spanSec` around the playhead (clamped). */
export function viewWindow(duration: number, spanSec: number | null, playhead: number): { start: number; end: number } {
  if (!(duration > 0)) return { start: 0, end: 1 };
  if (spanSec === null || !(spanSec > 0) || spanSec >= duration) return { start: 0, end: duration };
  let start = playhead - spanSec * 0.25;
  if (start < 0) start = 0;
  if (start + spanSec > duration) start = duration - spanSec;
  return { start, end: start + spanSec };
}

export function formatTime(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) sec = 0;
  const m = Math.floor(sec / 60);
  const s = sec - m * 60;
  return `${m}:${s.toFixed(3).padStart(6, "0")}`;
}
