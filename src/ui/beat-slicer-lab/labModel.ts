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
  readWavHeader,
  type AudioBufferLike,
  type StemBeatSlicerResult,
} from "../../ai-video/stemBeatSlicer.ts";
import { lowerBound } from "../../ai-video/stemBeatDsp.ts";
import { adaptScenesToFrameEngine } from "../../ai-video/frameEngineAdapter.ts";
import { detectSections, type Section, type StemSectionsResult } from "../../ai-video/stemSections.ts";

// ---------------------------------------------------------------------------
// Stems and roles
// ---------------------------------------------------------------------------

/**
 * "mix" is the finished song (default source, no stems needed). The other roles are
 * optional stems: a drums stem is preferred for the slicer when present.
 */
export type StemRole = "mix" | "drums" | "bass" | "vocals" | "music" | "other";

export const STEM_ROLE_LABELS: Readonly<Record<StemRole, string>> = Object.freeze({
  mix: "Song (Mix)",
  drums: "Drums",
  bass: "Bass",
  vocals: "Gesang",
  music: "Musik",
  other: "Sonstiges",
});

export const STEM_ROLES: readonly StemRole[] = ["mix", "drums", "bass", "vocals", "music", "other"];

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

/** Compressed formats (mp3, ogg, m4a, flac, other): file size is no duration proxy, so a tighter cap. 48 MB. */
export const MAX_COMPRESSED_FILE_BYTES = 48 * 1024 * 1024;
/** Budget for all decoded stems together: sum(length * channels * 4 bytes) <= 1.5 GiB. */
export const MAX_DECODED_BYTES_TOTAL = Math.round(1.5 * 1024 * 1024 * 1024);
/** Leading bytes read from a file to sniff the container and read a WAV header. */
export const HEADER_PROBE_BYTES = 1024 * 1024;
/** Sample rate every stem is decoded at (see labAudio.LAB_DECODE_SAMPLE_RATE). */
export const DECODE_RATE_FOR_ESTIMATE = 48000;

export const COMPRESSED_TOO_LARGE_MESSAGE = "Komprimierte Datei ist zu gross (maximal 48 MB). WAV ist bis 256 MB erlaubt.";
export const DECODED_BUDGET_MESSAGE = "Speicherbudget fuer dekodierte Stems (1,5 GB) waere ueberschritten. Dieser Stem wurde nicht geladen.";
export const ANALYSIS_COPY_BUDGET_MESSAGE =
  "Speicherbudget fuer dekodierte Stems (1,5 GB) waere durch die Kopie an den Worker ueberschritten. Die Analyse wurde nicht gestartet.";

export type StemPreflight =
  | { kind: "wav"; durationSec: number; decodedBytes: number }
  | { kind: "compressed" };

export function isWavHead(head: Uint8Array): boolean {
  return (
    head.length >= 12 &&
    head[0] === 0x52 && head[1] === 0x49 && head[2] === 0x46 && head[3] === 0x46 &&
    head[8] === 0x57 && head[9] === 0x41 && head[10] === 0x56 && head[11] === 0x45
  );
}

/**
 * Check a file from its first bytes BEFORE any decode. WAV: header duration against
 * MAX_DURATION_SEC (slicer constant) and estimated decoded size. Everything else is
 * treated as compressed and capped by file size. Throws a German Error.
 */
export function preflightStemHead(head: Uint8Array, fileSize: number): StemPreflight {
  if (isWavHead(head)) {
    let info;
    try {
      info = readWavHeader(head, fileSize);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (/duration exceeds/.test(msg)) throw new Error(STEM_TOO_LONG_MESSAGE);
      throw new Error(`WAV Header ungueltig: ${msg}`);
    }
    const outFrames = Math.ceil(info.durationSec * DECODE_RATE_FOR_ESTIMATE);
    return { kind: "wav", durationSec: info.durationSec, decodedBytes: outFrames * info.channels * 4 };
  }
  if (fileSize > MAX_COMPRESSED_FILE_BYTES) throw new Error(COMPRESSED_TOO_LARGE_MESSAGE);
  return { kind: "compressed" };
}

export function decodedBytesOf(buffer: { length: number; numberOfChannels: number }): number {
  return Math.max(0, buffer.length) * Math.max(1, buffer.numberOfChannels) * 4;
}

export function decodedBytesOfStems(stems: readonly LabStem[]): number {
  let sum = 0;
  for (const s of stems) if (s.status === "ready" && s.buffer) sum += decodedBytesOf(s.buffer);
  return sum;
}

export function assertDecodedBudget(usedBytes: number, addBytes: number): void {
  if (usedBytes + addBytes > MAX_DECODED_BYTES_TOTAL) throw new Error(DECODED_BUDGET_MESSAGE);
}

/** Same check from the caller's side: `addBytes` must fit into what is still left. */
export function assertFitsRemaining(remainingBytes: number, addBytes: number): void {
  if (addBytes > remainingBytes) throw new Error(DECODED_BUDGET_MESSAGE);
}

/**
 * N2: the drums channel copy sent to the worker counts against the same 1.5 GiB
 * budget as the loaded stems. Reserve before copyChannels, release after the
 * transfer has finished, the run has ended, or the run was cancelled. One
 * reservation at a time (the client terminates a previous run first).
 */
let analysisCopyReserved = 0;

export function analysisCopyReservedBytes(): number {
  return analysisCopyReserved;
}

/** Bytes still free under the 1.5 GiB cap, after loaded stems and the analysis copy. */
export function remainingDecodedBytes(stems: readonly LabStem[]): number {
  return MAX_DECODED_BYTES_TOTAL - decodedBytesOfStems(stems) - analysisCopyReserved;
}

/** Reserve `bytes` on top of `usedByStems` and any current reservation. Call before the copy. */
export function reserveAnalysisCopy(bytes: number, usedByStems: number): void {
  const add = Math.max(0, bytes);
  if (usedByStems + analysisCopyReserved + add > MAX_DECODED_BYTES_TOTAL) {
    throw new Error(ANALYSIS_COPY_BUDGET_MESSAGE);
  }
  analysisCopyReserved += add;
}

/** Release a previous reserveAnalysisCopy. The caller must not release the same reservation twice. */
export function releaseAnalysisCopy(bytes: number): void {
  analysisCopyReserved = Math.max(0, analysisCopyReserved - Math.max(0, bytes));
}

/** Tests and defensive cleanup: drop any leftover reservation. */
export function clearAnalysisCopyReservation(): void {
  analysisCopyReserved = 0;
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
  /** The imported file itself (kept for the Auto-Cut song import into the project). Optional, absent in old tests. */
  file?: File | null;
}

/**
 * Role words are matched as whole words only. Any Unicode letter (`\p{L}`) forms
 * a word, so `Äbeat` or `beatÜ` is one word and not "beat". `_`, `-`, `.`,
 * digits and any other non-letter (spaces, parentheses) are separators. So
 * `perc_loop`, `Beat-01`, `kick_02`, `vocals.wav` and `Percussion` still match,
 * but `PERCEPTION`, `Kickstarter`, `Mother`, `Melody` and `heartbeat` do not.
 * `SongDrums.wav` stays a song: there is no separator between the two words
 * (by design; use `Song_Drums` or `Song (Drums)` for a drums stem).
 *
 * A title that contains a role word as its own word is classified as that stem
 * (`Beat It` -> drums, `Voice of Reason` -> vocals). The role can be changed
 * in the lab dropdown. A name that matches no stem keyword is a finished song
 * (role "mix", the default source).
 */
const ROLE_SEP = String.raw`[^\p{L}]`;

export function hasRoleWord(fileName: string, words: readonly string[]): boolean {
  const parts = words.map((w) => w.toLowerCase()).filter((w) => w.length > 0 && /^[a-z]+$/.test(w));
  if (parts.length === 0) return false;
  // `u`: Unicode property escapes. `i`: case-insensitive (word lists stay ASCII).
  return new RegExp(`(^|${ROLE_SEP})(${parts.join("|")})(${ROLE_SEP}|$)`, "ui").test(fileName);
}

const DRUMS_ROLE_WORDS = ["drums", "drum", "kick", "schlagzeug", "percussion", "perc", "beats", "beat"] as const;
const BASS_ROLE_WORDS = ["bass"] as const;
const VOCALS_ROLE_WORDS = ["vocals", "vocal", "voices", "voice", "vox", "gesang", "stimmen", "stimme"] as const;
const MUSIC_ROLE_WORDS = ["instrumental", "instrument", "music", "musik", "synth", "keys", "guitar", "gitarre", "piano"] as const;
const OTHER_ROLE_WORDS = ["others", "other", "sonstiges", "sonstige", "sonstig"] as const;

export function guessStemRole(fileName: string): StemRole {
  if (hasRoleWord(fileName, DRUMS_ROLE_WORDS)) return "drums";
  if (hasRoleWord(fileName, BASS_ROLE_WORDS)) return "bass";
  if (hasRoleWord(fileName, VOCALS_ROLE_WORDS)) return "vocals";
  if (hasRoleWord(fileName, MUSIC_ROLE_WORDS)) return "music";
  if (hasRoleWord(fileName, OTHER_ROLE_WORDS)) return "other";
  return "mix";
}

/**
 * Role for a newly imported file. Only one file can be the song: when a song is already
 * in the list (or earlier in the same batch), a further unmatched name becomes "other".
 */
export function roleForImport(fileName: string, taken: readonly StemRole[]): StemRole {
  const guess = guessStemRole(fileName);
  return guess === "mix" && taken.includes("mix") ? "other" : guess;
}

export type StemValidationCode =
  | "OK"
  | "NO_STEMS"
  | "NO_SOURCE"
  | "MULTIPLE_DRUMS"
  | "MULTIPLE_MIX"
  | "DRUMS_NOT_READY"
  | "MIX_NOT_READY";

export type AnalysisSourceKind = "drums" | "mix";

export interface StemValidation {
  ok: boolean;
  code: StemValidationCode;
  message: string;
  /** The drums stem when it is the analysis source, else null (kept for existing callers). */
  drums: LabStem | null;
  /** The ready stem the slicer runs on: drums when present, else the song (mix). */
  source: LabStem | null;
  sourceKind: AnalysisSourceKind | null;
}

const NOT_OK: Pick<StemValidation, "drums" | "source" | "sourceKind"> = { drums: null, source: null, sourceKind: null };

/**
 * Source rule (full mix is the default, stems are additive): the slicer runs on the
 * drums stem when exactly one is loaded (more accurate grid), otherwise on the single
 * song (mix). A drums stem that is still decoding or failed blocks the run (fail
 * closed), the song is never silently used instead.
 */
export function validateStems(stems: readonly LabStem[]): StemValidation {
  if (stems.length === 0) {
    return { ok: false, code: "NO_STEMS", message: "Noch keine Datei importiert.", ...NOT_OK };
  }
  const drums = stems.filter((s) => s.role === "drums");
  const mixes = stems.filter((s) => s.role === "mix");
  if (drums.length > 1) {
    return { ok: false, code: "MULTIPLE_DRUMS", message: "Mehrere Stems sind als Drums markiert. Bitte genau einen waehlen.", ...NOT_OK };
  }
  if (mixes.length > 1) {
    return { ok: false, code: "MULTIPLE_MIX", message: "Mehrere Dateien sind als Song markiert. Bitte genau eine waehlen.", ...NOT_OK };
  }
  if (drums.length === 0 && mixes.length === 0) {
    return {
      ok: false,
      code: "NO_SOURCE",
      message: "Kein Song und kein Drums Stem. Bitte eine Datei als Song (Mix) oder Drums markieren.",
      ...NOT_OK,
    };
  }
  if (drums.length === 1) {
    const d = drums[0];
    if (d.status !== "ready" || !d.buffer) {
      return {
        ok: false,
        code: "DRUMS_NOT_READY",
        message: d.status === "error" ? `Drums Stem konnte nicht dekodiert werden: ${d.error ?? "unbekannt"}` : "Drums Stem wird noch dekodiert.",
        ...NOT_OK,
      };
    }
    return { ok: true, code: "OK", message: "Bereit zur Analyse (Drums Stem).", drums: d, source: d, sourceKind: "drums" };
  }
  const m = mixes[0];
  if (m.status !== "ready" || !m.buffer) {
    return {
      ok: false,
      code: "MIX_NOT_READY",
      message: m.status === "error" ? `Song konnte nicht dekodiert werden: ${m.error ?? "unbekannt"}` : "Song wird noch dekodiert.",
      ...NOT_OK,
    };
  }
  return { ok: true, code: "OK", message: "Bereit zur Analyse (Song ohne Stems).", drums: null, source: m, sourceKind: "mix" };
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

/**
 * The lab's analysis pipeline: the drums stem through the unchanged StemBeatSlicer API.
 * The app runs it only inside the analysis Web Worker (analysisProtocol.ts);
 * tests and the CLI style real data check call it directly.
 */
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

// ---------------------------------------------------------------------------
// Sections and Frame Engine plan (main thread, after the slicer result)
// ---------------------------------------------------------------------------

/** Timeline fps used for the Frame Engine plan shown in the lab (exporter default family). */
export const LAB_PLAN_FPS = 24;

export interface LabDerived {
  /** Which audio drove the sections: the drums stem or the song (mix). */
  sourceKind: AnalysisSourceKind;
  sections: StemSectionsResult | null;
  /** German, user facing; set when sections could not be computed or are not OK. */
  sectionsNote: string | null;
  sectionRows: Section[];
  /** Scene count of the adapted Frame Engine plan, null when the adapter failed. */
  frameSceneCount: number | null;
  frameNote: string | null;
}

const SECTIONS_NOTES: Readonly<Record<string, string>> = Object.freeze({
  NO_BARS: "Keine Abschnitte: zu wenige Downbeats.",
  TOO_SHORT: "Keine Abschnitte: Stueck zu kurz fuer die Abschnittserkennung (mindestens 16 Takte).",
  INVALID_INPUT: "Keine Abschnitte: Audio ungueltig.",
  RESULT_NOT_OK: "Keine Abschnitte: Analyse nicht OK.",
});

/**
 * Runs section detection and the Frame Engine adapter on an OK slicer result. The
 * analysis source is the drums stem when present, otherwise the song (mix): only that
 * one buffer is passed on the main thread (extra stems would cost seconds of onset
 * analysis each). Never throws. The mono copy is reserved against the decoded budget.
 */
/** True only when the shown slicer result was computed for this stem id (H1: no stale derive). */
export function resultMatchesSource(resultSourceId: string | null | undefined, sourceId: string | null | undefined): boolean {
  return typeof resultSourceId === "string" && resultSourceId.length > 0 && resultSourceId === sourceId;
}

export function deriveSectionsAndPlan(
  result: StemBeatSlicerResult,
  source: { kind: AnalysisSourceKind; buffer: AudioBufferLike },
  usedByStems = 0,
): LabDerived {
  const out: LabDerived = { sourceKind: source.kind, sections: null, sectionsNote: null, sectionRows: [], frameSceneCount: null, frameNote: null };
  if (result.status === "OK") {
    const bytes = Math.max(0, source.buffer.length) * 4;
    let reserved = false;
    try {
      reserveAnalysisCopy(bytes, usedByStems);
      reserved = true;
      const audio = { samples: mixToMono(source.buffer), sampleRate: source.buffer.sampleRate };
      const sections = detectSections(result, source.kind === "drums" ? { drums: audio } : { mix: audio });
      out.sections = sections;
      if (sections.status === "OK") out.sectionRows = sections.sections;
      else out.sectionsNote = SECTIONS_NOTES[sections.status] ?? `Keine Abschnitte: ${sections.status}`;
    } catch (err) {
      out.sectionsNote = `Abschnitte nicht berechnet: ${err instanceof Error ? err.message : String(err)}`;
    } finally {
      if (reserved) releaseAnalysisCopy(bytes);
    }
    const plan = adaptScenesToFrameEngine(result, { outputFps: LAB_PLAN_FPS });
    if (plan.ok) out.frameSceneCount = plan.plan.scenes.length;
    else out.frameNote = `Frame Engine Plan nicht moeglich: ${plan.error.code}`;
  } else {
    out.sectionsNote = SECTIONS_NOTES.RESULT_NOT_OK;
    out.frameNote = "Frame Engine Plan nicht moeglich: Analyse nicht OK.";
  }
  return out;
}
