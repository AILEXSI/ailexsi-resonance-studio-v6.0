/**
 * StemBeatSlicer, Phase 1.
 *
 * Local, deterministic audio analysis of a drum or kick stem:
 * onsets (adaptive threshold), BPM (autocorrelation plus grid fit), beat grid,
 * downbeats / bar positions, and musically placed scene boundaries of 3 to 6 s
 * with a per scene energy value and a frame count for a video model profile.
 *
 * Architecture: standalone module. It does not import or modify the Frame
 * Engine, the decoder, the exporter or any existing interface. A later adapter
 * consumes {@link StemBeatSlicerResult}. No cloud, no ML, no dependencies.
 *
 * Core analysis is pure (Float32Array + sampleRate). {@link analyzeStemBuffer}
 * accepts any AudioBuffer-like object, {@link decodeAndAnalyzeStem} is the
 * optional browser path that decodes through OfflineAudioContext.
 *
 * Determinism: no Math.random, no clocks; identical input and options give an
 * identical result object.
 */

import {
  clamp01,
  createFft,
  hannWindow,
  lowerBound,
  movingAverage,
  movingMedianMad,
  nearestIndex,
  nextPow2,
  parabolicOffset,
  upperBound,
} from "./stemBeatDsp.ts";

export const STEM_BEAT_SLICER_VERSION = "phase1-1.0.0";

/** Inclusive lower bound for sampleRate. Values outside this range are INVALID_INPUT before any FFT. */
export const MIN_SAMPLE_RATE = 8000;
/** Inclusive upper bound for sampleRate. Values outside this range are INVALID_INPUT before any FFT. */
export const MAX_SAMPLE_RATE = 384000;
/** Inclusive maximum audio duration in seconds (20 minutes). Longer buffers are INVALID_INPUT before any FFT. */
export const MAX_DURATION_SEC = 20 * 60;

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

/** Minimal AudioBuffer shape (a real Web Audio AudioBuffer satisfies it). */
export interface AudioBufferLike {
  readonly sampleRate: number;
  readonly numberOfChannels: number;
  readonly length: number;
  getChannelData(channel: number): Float32Array;
}

/**
 * Video model frame profile. Valid frame counts are
 * frameOffset + frameStep * n, clamped to [minFrames, maxFrames].
 * A clip of frameCount frames lasts frameCount / fps seconds.
 */
export interface VideoModelProfile {
  readonly id: string;
  readonly label: string;
  readonly fps: number;
  readonly frameStep: number;
  readonly frameOffset: number;
  readonly minFrames: number;
  readonly maxFrames: number;
  /** Human readable note: these numbers are ASSUMPTIONS until checked against the model build in use. */
  readonly assumption: string;
}

/**
 * Built in profiles. All values are documented ASSUMPTIONS (public model
 * defaults), not measured against a local install. Override via options.
 */
export const VIDEO_MODEL_PROFILES: Readonly<Record<string, VideoModelProfile>> = Object.freeze({
  "wan-2.1": {
    id: "wan-2.1",
    label: "Wan 2.1 (16 fps, 4n+1 frames, max 81)",
    fps: 16,
    frameStep: 4,
    frameOffset: 1,
    minFrames: 5,
    maxFrames: 81,
    assumption: "Wan 2.1 default: 16 fps, frame count 4n+1, 81 frames max (about 5.06 s). Not verified on the local Wan build.",
  },
  "ltx-video": {
    id: "ltx-video",
    label: "LTX-Video (24 fps, 8n+1 frames, max 257)",
    fps: 24,
    frameStep: 8,
    frameOffset: 1,
    minFrames: 9,
    maxFrames: 257,
    assumption: "LTX-Video default: 24 fps, frame count 8n+1, 257 frames max. Not verified on the local LTX build.",
  },
  "ltx-video-25": {
    id: "ltx-video-25",
    label: "LTX-Video (25 fps, 8n+1 frames, max 257)",
    fps: 25,
    frameStep: 8,
    frameOffset: 1,
    minFrames: 9,
    maxFrames: 257,
    assumption: "LTX-Video at 25 fps, frame count 8n+1, 257 frames max. Not verified on the local LTX build.",
  },
  "generic-24": {
    id: "generic-24",
    label: "Generic 24 fps, any frame count",
    fps: 24,
    frameStep: 1,
    frameOffset: 0,
    minFrames: 1,
    maxFrames: 100000,
    assumption: "Unconstrained 24 fps reference profile.",
  },
});

export interface StemBeatSlicerOptions {
  /** Tempo search range in BPM. Default 60 to 200. */
  minBpm?: number;
  maxBpm?: number;
  /** Optional known project BPM. Only resolves octave ambiguity (x0.5 / x2), never overrides the measurement. */
  bpmHint?: number | null;
  /** Beats per bar. Default 4 (4/4 assumed). */
  beatsPerBar?: number;
  /** Scene length constraints in seconds. Default 3 / 6, target 4. */
  minSceneSec?: number;
  maxSceneSec?: number;
  targetSceneSec?: number;
  /** Profile id from VIDEO_MODEL_PROFILES or a custom profile. Default "wan-2.1". */
  modelProfile?: string | VideoModelProfile;
  /** Onset threshold: local median + k * local MAD. Default 1.5. */
  onsetThresholdK?: number;
  /** Minimum distance between onsets in seconds. Default 0.07. */
  onsetMinIntervalSec?: number;
  /** Octave rule: prefer the half lag (double tempo) when its correlation is >= ratio * best. Default 0.5. */
  octaveRatio?: number;
  /** Allow time grid scenes when no beat grid exists. Default false (no scenes, status NO_RHYTHM). */
  allowTimeBasedScenes?: boolean;
}

export type StemBeatStatus =
  | "OK"
  | "EMPTY"
  | "INVALID_INPUT"
  | "TOO_SHORT"
  | "NO_RHYTHM"
  | "SCENE_PLAN_INFEASIBLE";

export interface OnsetEvent {
  /** Seconds from buffer start. */
  time: number;
  /** Raw onset envelope value at the peak. */
  strength: number;
  /** strength / strongest onset, 0..1. */
  salience: number;
}

export interface BeatEvent {
  index: number;
  time: number;
  /** 1..beatsPerBar, 1 is the downbeat. */
  beatPosition: number;
  /** Bar index, 0 is the first full bar; pickup beats before it get -1. */
  barIndex: number;
  /** Accent strength used for downbeat detection (0..1.5). */
  accent: number;
}

export type BoundaryKind = "start" | "end" | "downbeat" | "halfbar" | "beat" | "time";

/** Scene Data Contract (Phase 1). */
export interface SceneSegment {
  index: number;
  startTime: number;
  endTime: number;
  duration: number;
  /** Valid model frame count; frameCount / fps >= duration (generate, then trim). */
  frameCount: number;
  /** frameCount / fps. */
  frameDuration: number;
  /** frameDuration minus duration in seconds (>= 0 means trim at the end, never stretched). */
  frameResidual: number;
  /** 0..1, normalized over the scenes of this file. */
  energy: number;
  /** 1..beatsPerBar at startTime, null when the scene does not start on a beat. */
  beatPosition: number | null;
  /** Bar index at startTime, null when the scene does not start on a beat. */
  barPosition: number | null;
  /** Index into result.beats at startTime, or null. */
  beatIndex: number | null;
  startKind: BoundaryKind;
  endKind: BoundaryKind;
  /** Section detection is a later phase. Always null in Phase 1. */
  sectionType: string | null;
}

export interface StemBeatSlicerResult {
  version: string;
  status: StemBeatStatus;
  warnings: string[];
  sampleRate: number;
  duration: number;
  bpm: number | null;
  /** 0..1: autocorrelation peak * share of salient onsets on the grid. */
  bpmConfidence: number;
  bpmCandidates: { bpm: number; score: number }[];
  beatPeriodSec: number | null;
  beats: BeatEvent[];
  downbeats: number[];
  /** 0..1: relative accent margin of the chosen bar phase. */
  downbeatConfidence: number;
  /** Mean accent per bar phase (index = beat offset of beat 1), for diagnostics. */
  downbeatPhaseScores: number[];
  /** Beat index offset (0..beatsPerBar-1) of the first beat that is a downbeat. */
  barPhase: number | null;
  /** Min / max local tempo over sliding 16 beat windows of the tracked beats. */
  localBpmRange: { min: number; max: number } | null;
  beatsPerBar: number;
  onsets: OnsetEvent[];
  scenes: SceneSegment[];
  profile: VideoModelProfile;
  analysis: { hopSize: number; frameSize: number; frameRate: number; gridOnsetAgreement: number };
}

// ---------------------------------------------------------------------------
// Onset envelope
// ---------------------------------------------------------------------------

export interface OnsetEnvelope {
  /** Full band log spectral flux per frame. */
  flux: Float32Array;
  /** Low band (kick range) linear magnitude flux per frame (keeps level differences for accents). */
  lowFlux: Float32Array;
  /** RMS per frame. */
  rms: Float32Array;
  hopSize: number;
  frameSize: number;
  sampleRate: number;
  /** Frames per second; frame i is centered at i / frameRate seconds. */
  frameRate: number;
}

const LOG_GAMMA = 1000;
const LOW_BAND_HZ = 180;

/**
 * Log compressed, half wave rectified spectral flux (onset strength) with
 * centered frames: frame i is centered at sample i * hop.
 */
export function computeOnsetEnvelope(
  samples: Float32Array,
  sampleRate: number,
  hopSec = 0.005,
  frameSec = 0.0232,
): OnsetEnvelope {
  const hopSize = Math.max(1, Math.round(sampleRate * hopSec));
  const frameSize = nextPow2(Math.max(32, Math.round(sampleRate * frameSec)));
  const n = samples.length;
  const numFrames = n === 0 ? 0 : Math.ceil(n / hopSize);
  const flux = new Float32Array(numFrames);
  const lowFlux = new Float32Array(numFrames);
  const rms = new Float32Array(numFrames);
  const frameRate = sampleRate / hopSize;
  if (numFrames === 0) return { flux, lowFlux, rms, hopSize, frameSize, sampleRate, frameRate };

  const win = hannWindow(frameSize);
  const fft = createFft(frameSize);
  const half = frameSize >> 1;
  const lowBins = Math.max(1, Math.min(half, Math.round((LOW_BAND_HZ * frameSize) / sampleRate)));
  const norm = 1 / (frameSize / 4);
  const re = new Float64Array(frameSize);
  const im = new Float64Array(frameSize);
  const prevLog = new Float64Array(half + 1);
  const prevMag = new Float64Array(half + 1);

  for (let f = 0; f < numFrames; f++) {
    const start = f * hopSize - half;
    let sumSq = 0;
    for (let i = 0; i < frameSize; i++) {
      const idx = start + i;
      const s = idx >= 0 && idx < n ? samples[idx] : 0;
      sumSq += s * s;
      re[i] = s * win[i];
      im[i] = 0;
    }
    rms[f] = Math.sqrt(sumSq / frameSize);
    fft(re, im);
    let fl = 0;
    let lf = 0;
    for (let k = 1; k <= half; k++) {
      const mag = Math.sqrt(re[k] * re[k] + im[k] * im[k]) * norm;
      const l = Math.log1p(LOG_GAMMA * mag);
      const d = l - prevLog[k];
      if (d > 0) fl += d;
      if (k <= lowBins) {
        const dm = mag - prevMag[k];
        if (dm > 0) lf += dm;
        prevMag[k] = mag;
      }
      prevLog[k] = l;
    }
    // Frames whose window runs past the end see the artificial buffer cut as a
    // broadband edge; that is not a musical onset, so their flux is not used.
    const pastEnd = start + frameSize > n && n > frameSize;
    flux[f] = pastEnd ? 0 : fl;
    lowFlux[f] = pastEnd ? 0 : lf;
  }
  return { flux, lowFlux, rms, hopSize, frameSize, sampleRate, frameRate };
}

// ---------------------------------------------------------------------------
// Peak picking / onsets
// ---------------------------------------------------------------------------

export interface PeakPickOptions {
  /** Frames per second of the values. */
  frameRate: number;
  /** Threshold multiplier on the local MAD. */
  k?: number;
  /** Total length of the adaptive median window in seconds. */
  adaptiveWindowSec?: number;
  /** Local maximum neighbourhood (each side) in seconds. */
  localMaxSec?: number;
  /** Minimum distance between peaks in seconds (stronger peak wins). */
  minIntervalSec?: number;
  /** Absolute floor relative to the maximum of the values. */
  relativeFloor?: number;
  /** Peaks below this fraction of the strongest value within +-contextSec are ignored. */
  contextRatio?: number;
  contextSec?: number;
}

/**
 * Adaptive threshold peak picking: a frame is a peak when it is a local
 * maximum, above local median + k * local MAD, above a small global floor,
 * not negligible against the strongest value nearby (contextRatio), and at least minIntervalSec away from a stronger accepted peak.
 * Returns sorted frame indices.
 */
export function detectPeaks(values: ArrayLike<number>, options: PeakPickOptions): number[] {
  const n = values.length;
  if (n === 0) return [];
  const fr = options.frameRate;
  const k = options.k ?? 1.5;
  const halfWin = Math.max(1, Math.round(((options.adaptiveWindowSec ?? 0.5) * fr) / 2));
  const localW = Math.max(1, Math.round((options.localMaxSec ?? 0.03) * fr));
  const minDist = Math.max(1, Math.round((options.minIntervalSec ?? 0.07) * fr));
  let maxValue = 0;
  for (let i = 0; i < n; i++) if (values[i] > maxValue) maxValue = values[i];
  const floor = Math.max(1e-9, (options.relativeFloor ?? 0.05) * maxValue);
  const { median, mad } = movingMedianMad(values, halfWin);
  const ctxRatio = options.contextRatio ?? 0.1;
  const ctxW = Math.max(1, Math.round((options.contextSec ?? 0.5) * fr));

  const accepted: number[] = [];
  for (let i = 0; i < n; i++) {
    const v = values[i];
    if (!(v > floor) || !(v > median[i] + k * mad[i])) continue;
    let isMax = true;
    for (let j = Math.max(0, i - localW); j <= Math.min(n - 1, i + localW); j++) {
      if ((j < i && values[j] >= v) || (j > i && values[j] > v)) {
        isMax = false;
        break;
      }
    }
    if (!isMax) continue;
    let ctxMax = 0;
    for (let j = Math.max(0, i - ctxW); j <= Math.min(n - 1, i + ctxW); j++) if (values[j] > ctxMax) ctxMax = values[j];
    if (v < ctxRatio * ctxMax) continue;
    const last = accepted.length - 1;
    if (last >= 0 && i - accepted[last] < minDist) {
      if (v > values[accepted[last]]) accepted[last] = i;
      continue;
    }
    accepted.push(i);
  }
  return accepted;
}

/** Onsets from the full band envelope with sub frame (parabolic) timing. */
export function detectOnsets(env: OnsetEnvelope, k = 1.5, minIntervalSec = 0.07): OnsetEvent[] {
  const v = env.flux;
  const peaks = detectPeaks(v, { frameRate: env.frameRate, k, minIntervalSec });
  let maxStrength = 0;
  for (const p of peaks) if (v[p] > maxStrength) maxStrength = v[p];
  return peaks.map((p) => {
    const off = p > 0 && p < v.length - 1 ? parabolicOffset(v[p - 1], v[p], v[p + 1]) : 0;
    return {
      time: Math.max(0, (p + off) / env.frameRate),
      strength: v[p],
      salience: maxStrength > 0 ? v[p] / maxStrength : 0,
    };
  });
}

// ---------------------------------------------------------------------------
// Tempo and beat grid
// ---------------------------------------------------------------------------

export interface TempoOptions {
  minBpm?: number;
  maxBpm?: number;
  bpmHint?: number | null;
  octaveRatio?: number;
}

export interface TempoEstimate {
  bpm: number;
  periodSec: number;
  /** Phase of the beat grid in seconds (first grid point modulo period). */
  phaseSec: number;
  /** Normalized autocorrelation at the chosen lag, 0..1. */
  acfPeak: number;
  candidates: { bpm: number; score: number }[];
}

function noveltyCurve(env: OnsetEnvelope): Float64Array {
  const fr = env.frameRate;
  const avg = movingAverage(env.flux, Math.max(1, Math.round(fr * 0.25)));
  const n = env.flux.length;
  const out = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const d = env.flux[i] - avg[i];
    out[i] = d > 0 ? d : 0;
  }
  return out;
}

/**
 * BPM by autocorrelation of the onset novelty curve over the BPM range,
 * octave correction (prefer double tempo when its correlation is strong,
 * or the octave nearest to bpmHint), parabolic lag refinement and a final
 * period + phase grid fit. Returns null when there is not enough signal.
 */
export function estimateTempo(env: OnsetEnvelope, options: TempoOptions = {}): TempoEstimate | null {
  const minBpm = options.minBpm ?? 60;
  const maxBpm = options.maxBpm ?? 200;
  const octaveRatio = options.octaveRatio ?? 0.5;
  const fr = env.frameRate;
  const nov = noveltyCurve(env);
  const n = nov.length;
  const lMin = Math.max(2, Math.floor((60 * fr) / maxBpm));
  const lMax = Math.ceil((60 * fr) / minBpm);
  if (n < 3 * lMin || n < lMax + 2) return null;

  let mean = 0;
  for (let i = 0; i < n; i++) mean += nov[i];
  mean /= n;
  const c = new Float64Array(n);
  let e0 = 0;
  for (let i = 0; i < n; i++) {
    c[i] = nov[i] - mean;
    e0 += c[i] * c[i];
  }
  if (!(e0 > 0)) return null;
  const var0 = e0 / n;

  const top = Math.min(lMax + 1, n - 2);
  const r = new Float64Array(top + 2);
  for (let lag = lMin - 1; lag <= top + 1 && lag < n; lag++) {
    let s = 0;
    for (let i = 0; i + lag < n; i++) s += c[i] * c[i + lag];
    r[lag] = s / (n - lag) / var0;
  }

  const maxima: number[] = [];
  for (let lag = lMin; lag <= Math.min(lMax, top); lag++) {
    if (r[lag] > r[lag - 1] && r[lag] >= r[lag + 1]) maxima.push(lag);
  }
  if (maxima.length === 0) return null;
  let best = maxima[0];
  for (const m of maxima) if (r[m] > r[best]) best = m;
  if (!(r[best] > 0)) return null;

  const localMaxNear = (target: number): number | null => {
    const rad = Math.max(1, Math.round(target * 0.03));
    let found: number | null = null;
    for (const m of maxima) {
      if (Math.abs(m - target) <= rad && (found === null || r[m] > r[found])) found = m;
    }
    return found;
  };

  // Octave correction: prefer the faster (half lag) tempo while it is strongly periodic too.
  let chosen = best;
  for (;;) {
    const halfLag = localMaxNear(chosen / 2);
    if (halfLag === null || r[halfLag] < octaveRatio * r[best]) break;
    chosen = halfLag;
  }
  const hint = options.bpmHint;
  if (hint !== undefined && hint !== null && Number.isFinite(hint) && hint > 0) {
    const options2 = [chosen, localMaxNear(chosen * 2), localMaxNear(chosen / 2)].filter(
      (x): x is number => x !== null && r[x] >= 0.2 * r[best],
    );
    let pick = chosen;
    let dist = Infinity;
    for (const lag of options2) {
      const d = Math.abs(Math.log2((60 * fr) / lag / hint));
      if (d < dist - 1e-12) {
        dist = d;
        pick = lag;
      }
    }
    chosen = pick;
  }

  const lagF = chosen + parabolicOffset(r[chosen - 1], r[chosen], r[chosen + 1]);
  const grid = fitGrid(nov, lagF);

  const candidates = maxima
    .slice()
    .sort((a, b) => r[b] - r[a] || a - b)
    .slice(0, 5)
    .map((m) => ({ bpm: (60 * fr) / m, score: r[m] }));

  return {
    bpm: (60 * fr) / grid.period,
    periodSec: grid.period / fr,
    phaseSec: grid.phase / fr,
    acfPeak: clamp01(r[chosen]),
    candidates,
  };
}

/** Joint period (+-1 %) and phase search maximizing the mean novelty on the grid. */
function fitGrid(nov: Float64Array, periodFrames: number): { period: number; phase: number } {
  const n = nov.length;
  const s = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const a = i > 0 ? nov[i - 1] : nov[i];
    const b = i < n - 1 ? nov[i + 1] : nov[i];
    s[i] = 0.25 * a + 0.5 * nov[i] + 0.25 * b;
  }
  let bestScore = -Infinity;
  let bestP = periodFrames;
  let bestPhi = 0;
  for (let step = -50; step <= 50; step++) {
    const p = periodFrames * (1 + step * 0.0002);
    for (let phi = 0; phi < p; phi += 0.5) {
      let sum = 0;
      let cnt = 0;
      for (let k = 0; ; k++) {
        const t = phi + k * p;
        if (t >= n - 1) break;
        const i = Math.floor(t);
        const fr = t - i;
        sum += s[i] * (1 - fr) + s[i + 1] * fr;
        cnt++;
      }
      if (cnt === 0) continue;
      const score = sum / cnt;
      if (score > bestScore + 1e-12) {
        bestScore = score;
        bestP = p;
        bestPhi = phi;
      }
    }
  }
  return { period: bestP, phase: bestPhi };
}

/**
 * Dynamic programming beat tracker (Ellis 2007 style). Follows slow tempo
 * drift around the global period instead of forcing a constant grid:
 * score(t) = novelty(t) + max over previous beat tau of
 *            score(tau) - tightness * log((t - tau) / period)^2.
 * The best path is backtracked from the strongest score within the last
 * period. Returns sorted beat times (seconds, frame resolution) in [0, duration).
 */
export function trackBeats(env: OnsetEnvelope, periodSec: number, tightness = 100): number[] {
  const fr = env.frameRate;
  const nov = noveltyCurve(env);
  const n = nov.length;
  const period = periodSec * fr;
  if (!(period >= 2) || n < 2) return [];
  let mean = 0;
  for (let i = 0; i < n; i++) mean += nov[i];
  mean /= n;
  let varSum = 0;
  for (let i = 0; i < n; i++) varSum += (nov[i] - mean) * (nov[i] - mean);
  const std = Math.sqrt(varSum / n);
  const local = new Float64Array(n);
  for (let i = 0; i < n; i++) local[i] = std > 0 ? nov[i] / std : 0;

  const minLag = Math.max(1, Math.round(period / 2));
  const maxLag = Math.max(minLag, Math.round(period * 2));
  const penalty = new Float64Array(maxLag + 1);
  for (let lag = minLag; lag <= maxLag; lag++) {
    const l = Math.log(lag / period);
    penalty[lag] = tightness * l * l;
  }
  const score = new Float64Array(n);
  const back = new Int32Array(n).fill(-1);
  for (let t = 0; t < n; t++) {
    let best = -Infinity;
    let arg = -1;
    for (let lag = minLag; lag <= maxLag && t - lag >= 0; lag++) {
      const c = score[t - lag] - penalty[lag];
      if (c > best) {
        best = c;
        arg = t - lag;
      }
    }
    if (arg >= 0 && best > 0) {
      score[t] = local[t] + best;
      back[t] = arg;
    } else {
      score[t] = local[t];
    }
  }
  let last = Math.max(0, n - Math.round(period));
  for (let t = last; t < n; t++) if (score[t] > score[last]) last = t;
  const frames: number[] = [];
  for (let t = last; t >= 0; t = back[t]) {
    frames.push(t);
    if (back[t] < 0) break;
  }
  frames.reverse();
  const duration = env.flux.length > 0 ? (env.flux.length * env.hopSize) / env.sampleRate : 0;
  // Extend with the global period where the path does not reach the edges (e.g. silent intro).
  const out: number[] = [];
  if (frames.length > 0) {
    const first = frames[0] / fr;
    const lead: number[] = [];
    for (let t = first - periodSec; t >= 0; t -= periodSec) lead.push(t);
    lead.reverse();
    out.push(...lead);
    for (const f of frames) out.push(f / fr);
    for (let t = frames[frames.length - 1] / fr + periodSec; t < duration; t += periodSec) out.push(t);
  }
  return out.filter((t) => t >= 0 && t < duration);
}

function windowMax(values: ArrayLike<number>, center: number, halfWin: number): number {
  let m = 0;
  const a = Math.max(0, Math.round(center) - halfWin);
  const b = Math.min(values.length - 1, Math.round(center) + halfWin);
  for (let i = a; i <= b; i++) if (values[i] > m) m = values[i];
  return m;
}

/**
 * Bar phase by accent strength: every beat gets an accent from the low band
 * (kick) flux plus half of the full band flux. The phase whose beats carry the
 * highest mean accent becomes beat 1. A kick alone does not make a downbeat:
 * with equal kicks on every beat the confidence is near 0.
 */
export function detectDownbeats(
  env: OnsetEnvelope,
  beatTimes: number[],
  beatsPerBar: number,
): { beats: BeatEvent[]; confidence: number; phase: number; scores: number[] } {
  const nb = beatTimes.length;
  if (nb === 0) return { beats: [], confidence: 0, phase: 0, scores: [] };
  const fr = env.frameRate;
  const w = Math.max(1, Math.round(0.035 * fr));
  const low = beatTimes.map((t) => windowMax(env.lowFlux, t * fr, w));
  const full = beatTimes.map((t) => windowMax(env.flux, t * fr, w));
  const maxLow = Math.max(...low, 0);
  const maxFull = Math.max(...full, 0);
  const accent = low.map((l, i) => (maxLow > 0 ? l / maxLow : 0) + 0.5 * (maxFull > 0 ? full[i] / maxFull : 0));

  const scores: number[] = [];
  for (let o = 0; o < beatsPerBar; o++) {
    let sum = 0;
    let cnt = 0;
    for (let b = o; b < nb; b += beatsPerBar) {
      sum += accent[b];
      cnt++;
    }
    scores.push(cnt > 0 ? sum / cnt : 0);
  }
  let bestO = 0;
  for (let o = 1; o < beatsPerBar; o++) if (scores[o] > scores[bestO] + 1e-12) bestO = o;
  let second = -Infinity;
  for (let o = 0; o < beatsPerBar; o++) if (o !== bestO && scores[o] > second) second = scores[o];
  let confidence = beatsPerBar > 1 && scores[bestO] > 0 ? (scores[bestO] - second) / scores[bestO] : 0;
  const bars = nb / beatsPerBar;
  confidence = clamp01(confidence * Math.min(1, bars / 4));

  const beats: BeatEvent[] = beatTimes.map((time, index) => {
    const rel = index - bestO;
    const pos = ((rel % beatsPerBar) + beatsPerBar) % beatsPerBar;
    return { index, time, beatPosition: pos + 1, barIndex: Math.floor(rel / beatsPerBar), accent: accent[index] };
  });
  return { beats, confidence, phase: bestO, scores };
}

// ---------------------------------------------------------------------------
// Frames
// ---------------------------------------------------------------------------

export function resolveProfile(p: string | VideoModelProfile | undefined): VideoModelProfile | null {
  if (p === undefined) return VIDEO_MODEL_PROFILES["wan-2.1"];
  if (typeof p === "string") return VIDEO_MODEL_PROFILES[p] ?? null;
  const ok =
    p.fps > 0 && p.frameStep >= 1 && Number.isInteger(p.frameStep) && Number.isInteger(p.frameOffset) &&
    p.frameOffset >= 0 && p.minFrames >= 1 && p.maxFrames >= p.minFrames;
  return ok ? p : null;
}

/** Valid frame counts of a profile as a sorted list (bounded by maxFrames). */
export function validFrameCounts(profile: VideoModelProfile): number[] {
  const out: number[] = [];
  for (let n = 0; ; n++) {
    const c = profile.frameOffset + profile.frameStep * n;
    if (c > profile.maxFrames) break;
    if (c >= profile.minFrames) out.push(c);
  }
  return out;
}

/**
 * Smallest valid frame count whose clip is not shorter than duration
 * (generate then trim, never stretch). If even the largest valid count is too
 * short, the largest is returned and the residual is negative.
 */
export function frameCountFor(
  duration: number,
  profile: VideoModelProfile,
  counts: number[] = validFrameCounts(profile),
): { frameCount: number; frameDuration: number; frameResidual: number } {
  if (counts.length === 0) return { frameCount: 0, frameDuration: 0, frameResidual: -duration };
  const need = duration * profile.fps - 1e-9;
  let i = lowerBound(counts, need);
  if (i >= counts.length) i = counts.length - 1;
  const frameCount = counts[i];
  const frameDuration = frameCount / profile.fps;
  return { frameCount, frameDuration, frameResidual: frameDuration - duration };
}

// ---------------------------------------------------------------------------
// Scene planning
// ---------------------------------------------------------------------------

interface Candidate {
  time: number;
  kind: BoundaryKind;
  beatIndex: number | null;
}

const KIND_PENALTY: Record<BoundaryKind, number> = {
  start: 0,
  end: 0,
  downbeat: 0,
  halfbar: 0.6,
  beat: 1.2,
  time: 6,
};
const LENGTH_WEIGHT = 0.3;
const RESIDUAL_WEIGHT = 2;
const EDGE_SNAP_SEC = 0.03;

export interface ScenePlanInput {
  duration: number;
  beats: BeatEvent[];
  beatsPerBar: number;
  minSceneSec: number;
  maxSceneSec: number;
  targetSceneSec: number;
  profile: VideoModelProfile;
  /** Add a 0.25 s time grid as high penalty candidates (always added when there are no beats). */
  timeGrid: boolean;
}

/**
 * Dynamic programming over sorted boundary candidates (0, beats, end, optional
 * time grid). Every segment must be within [min, max]; cost prefers downbeat
 * boundaries, lengths near the target and small frame residuals, so musical
 * timecodes and model frame counts are optimized together.
 * Returns boundaries (candidate list) or null when infeasible.
 */
export function planSceneBoundaries(input: ScenePlanInput): Candidate[] | null {
  const { duration, beats, beatsPerBar, profile } = input;
  const half = beatsPerBar % 2 === 0 ? beatsPerBar / 2 + 1 : -1;
  const cands: Candidate[] = [{ time: 0, kind: "start", beatIndex: null }];
  for (const b of beats) {
    if (b.time <= EDGE_SNAP_SEC) {
      cands[0] = { time: 0, kind: "start", beatIndex: b.index };
      continue;
    }
    if (b.time >= duration - EDGE_SNAP_SEC) continue;
    const kind: BoundaryKind = b.beatPosition === 1 ? "downbeat" : b.beatPosition === half ? "halfbar" : "beat";
    cands.push({ time: b.time, kind, beatIndex: b.index });
  }
  if (input.timeGrid || beats.length === 0) {
    for (let t = 0.25; t < duration - EDGE_SNAP_SEC; t += 0.25) cands.push({ time: t, kind: "time", beatIndex: null });
  }
  cands.push({ time: duration, kind: "end", beatIndex: null });
  cands.sort((a, b) => a.time - b.time || KIND_PENALTY[a.kind] - KIND_PENALTY[b.kind]);
  const times = cands.map((c) => c.time);
  const counts = validFrameCounts(profile);

  const m = cands.length;
  const cost = new Float64Array(m).fill(Infinity);
  const prev = new Int32Array(m).fill(-1);
  cost[0] = 0;
  const eps = 1e-9;
  for (let j = 1; j < m; j++) {
    const tj = times[j];
    const iStart = lowerBound(times, tj - input.maxSceneSec - eps);
    const iEnd = upperBound(times, tj - input.minSceneSec + eps);
    for (let i = iStart; i < iEnd && i < j; i++) {
      if (!Number.isFinite(cost[i])) continue;
      const d = tj - times[i];
      const fit = frameCountFor(d, profile, counts);
      const c =
        cost[i] +
        KIND_PENALTY[cands[j].kind] +
        LENGTH_WEIGHT * (d - input.targetSceneSec) * (d - input.targetSceneSec) +
        RESIDUAL_WEIGHT * Math.abs(fit.frameResidual);
      if (c < cost[j] - 1e-12) {
        cost[j] = c;
        prev[j] = i;
      }
    }
  }
  if (!Number.isFinite(cost[m - 1])) return null;
  const path: Candidate[] = [];
  for (let j = m - 1; j >= 0; j = prev[j]) {
    path.push(cands[j]);
    if (j === 0) break;
  }
  path.reverse();
  return path[0].time === 0 ? path : null;
}

// ---------------------------------------------------------------------------
// Orchestration
// ---------------------------------------------------------------------------

function emptyResult(
  status: StemBeatStatus,
  warnings: string[],
  sampleRate: number,
  duration: number,
  profile: VideoModelProfile,
  beatsPerBar: number,
): StemBeatSlicerResult {
  return {
    version: STEM_BEAT_SLICER_VERSION,
    status,
    warnings,
    sampleRate,
    duration,
    bpm: null,
    bpmConfidence: 0,
    bpmCandidates: [],
    beatPeriodSec: null,
    beats: [],
    downbeats: [],
    downbeatConfidence: 0,
    downbeatPhaseScores: [],
    barPhase: null,
    localBpmRange: null,
    beatsPerBar,
    onsets: [],
    scenes: [],
    profile,
    analysis: { hopSize: 0, frameSize: 0, frameRate: 0, gridOnsetAgreement: 0 },
  };
}

/** Pure core: analyse mono samples. */
export function analyzeStemSamples(
  samples: Float32Array,
  sampleRate: number,
  options: StemBeatSlicerOptions = {},
): StemBeatSlicerResult {
  const warnings: string[] = [];
  const beatsPerBar = options.beatsPerBar ?? 4;
  const minSceneSec = options.minSceneSec ?? 3;
  const maxSceneSec = options.maxSceneSec ?? 6;
  const targetSceneSec = options.targetSceneSec ?? 4;
  const resolved = resolveProfile(options.modelProfile);
  const profile = resolved ?? VIDEO_MODEL_PROFILES["wan-2.1"];
  const sr = Number.isFinite(sampleRate) ? sampleRate : 0;
  const duration = sr > 0 && samples instanceof Float32Array ? samples.length / sr : 0;

  if (!resolved) warnings.push("INVALID_PROFILE");
  if (!(sr > 0)) warnings.push("INVALID_SAMPLE_RATE");
  else if (sr < MIN_SAMPLE_RATE || sr > MAX_SAMPLE_RATE) warnings.push("SAMPLE_RATE_OUT_OF_RANGE");
  if (!(samples instanceof Float32Array)) warnings.push("INVALID_SAMPLES");
  if (!Number.isInteger(beatsPerBar) || beatsPerBar < 1) warnings.push("INVALID_BEATS_PER_BAR");
  if (!(minSceneSec > 0) || !(maxSceneSec >= minSceneSec)) warnings.push("INVALID_SCENE_RANGE");
  // Duration cap before the NaN scan and before any FFT or envelope allocation.
  if (
    samples instanceof Float32Array &&
    sr >= MIN_SAMPLE_RATE &&
    sr <= MAX_SAMPLE_RATE &&
    duration > MAX_DURATION_SEC
  ) {
    warnings.push(`DURATION_OUT_OF_RANGE:${duration.toFixed(3)}s`);
  }
  if (warnings.length > 0) return emptyResult("INVALID_INPUT", warnings, sr, duration, profile, beatsPerBar);

  let nonFinite = 0;
  let peak = 0;
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i];
    if (!Number.isFinite(s)) nonFinite++;
    else if (Math.abs(s) > peak) peak = Math.abs(s);
  }
  if (nonFinite > 0) {
    return emptyResult("INVALID_INPUT", [`NON_FINITE_SAMPLES:${nonFinite}`], sr, duration, profile, beatsPerBar);
  }
  if (samples.length === 0) return emptyResult("EMPTY", ["EMPTY_BUFFER"], sr, 0, profile, beatsPerBar);

  const effMin = Math.max(minSceneSec, profile.minFrames / profile.fps);
  const effMax = Math.min(maxSceneSec, profile.maxFrames / profile.fps);
  if (effMax < maxSceneSec) warnings.push(`SCENE_MAX_CLAMPED_BY_PROFILE:${effMax.toFixed(4)}s`);
  if (effMin > effMax) {
    return emptyResult("INVALID_INPUT", [...warnings, "PROFILE_INCOMPATIBLE_WITH_SCENE_RANGE"], sr, duration, profile, beatsPerBar);
  }

  const env = computeOnsetEnvelope(samples, sr);
  const onsets = peak > 0 ? detectOnsets(env, options.onsetThresholdK ?? 1.5, options.onsetMinIntervalSec ?? 0.07) : [];
  const base = emptyResult("OK", warnings, sr, duration, profile, beatsPerBar);
  base.onsets = onsets;
  base.analysis = { hopSize: env.hopSize, frameSize: env.frameSize, frameRate: env.frameRate, gridOnsetAgreement: 0 };
  if (peak === 0) warnings.push("SILENT_BUFFER");

  const tempo =
    onsets.length >= 4
      ? estimateTempo(env, {
          minBpm: options.minBpm,
          maxBpm: options.maxBpm,
          bpmHint: options.bpmHint,
          octaveRatio: options.octaveRatio,
        })
      : null;

  let beats: BeatEvent[] = [];
  if (tempo && tempo.acfPeak >= 0.1) {
    const tracked = trackBeats(env, tempo.periodSec);
    const grid = tracked.filter((t) => t < duration);
    if (grid.length >= 2) {
      const span = grid[grid.length - 1] - grid[0];
      const meanPeriod = span / (grid.length - 1);
      tempo.periodSec = meanPeriod;
      tempo.bpm = 60 / meanPeriod;
    }
    const onsetTimes = onsets.map((o) => o.time);
    const tol = Math.min(0.07, 0.12 * tempo.periodSec);
    let salient = 0;
    let onGrid = 0;
    for (let i = 0; i < onsets.length; i++) {
      if (onsets[i].salience < 0.2) continue;
      salient++;
      const j = nearestIndex(grid, onsetTimes[i]);
      if (j >= 0 && Math.abs(grid[j] - onsetTimes[i]) <= tol) onGrid++;
    }
    const agreement = salient > 0 ? onGrid / salient : 0;
    base.analysis.gridOnsetAgreement = agreement;
    base.bpm = tempo.bpm;
    base.beatPeriodSec = tempo.periodSec;
    base.bpmCandidates = tempo.candidates;
    base.bpmConfidence = clamp01(tempo.acfPeak * agreement);
    if (base.bpmConfidence < 0.3) warnings.push("BPM_LOW_CONFIDENCE");
    const db = detectDownbeats(env, grid, beatsPerBar);
    beats = db.beats;
    base.beats = beats;
    base.downbeats = beats.filter((b) => b.beatPosition === 1).map((b) => b.time);
    base.downbeatConfidence = db.confidence;
    base.downbeatPhaseScores = db.scores;
    base.barPhase = db.phase;
    if (grid.length > 16) {
      let lo = Infinity;
      let hi = -Infinity;
      for (let i = 0; i + 16 < grid.length; i++) {
        const bpm = (60 * 16) / (grid[i + 16] - grid[i]);
        if (bpm < lo) lo = bpm;
        if (bpm > hi) hi = bpm;
      }
      base.localBpmRange = { min: lo, max: hi };
    }
    if (db.confidence < 0.1) warnings.push("DOWNBEAT_LOW_CONFIDENCE");
  } else {
    warnings.push(onsets.length < 4 ? "TOO_FEW_ONSETS" : "NO_PERIODICITY");
  }

  if (duration < effMin - 1e-9) {
    warnings.push("AUDIO_SHORTER_THAN_MIN_SCENE");
    base.status = "TOO_SHORT";
    return base;
  }
  if (beats.length === 0) {
    base.status = "NO_RHYTHM";
    if (!options.allowTimeBasedScenes) return base;
    warnings.push("TIME_BASED_SCENES");
  }

  const path = planSceneBoundaries({
    duration,
    beats,
    beatsPerBar,
    minSceneSec: effMin,
    maxSceneSec: effMax,
    targetSceneSec: Math.min(effMax, Math.max(effMin, targetSceneSec)),
    profile,
    timeGrid: true,
  });
  if (!path) {
    warnings.push("SCENE_PLAN_INFEASIBLE");
    base.status = "SCENE_PLAN_INFEASIBLE";
    return base;
  }

  // Energy: prefix sums over frames, normalized over the scenes of this file.
  const nf = env.rms.length;
  const pRms = new Float64Array(nf + 1);
  const pFlux = new Float64Array(nf + 1);
  for (let i = 0; i < nf; i++) {
    pRms[i + 1] = pRms[i] + env.rms[i];
    pFlux[i + 1] = pFlux[i] + env.flux[i];
  }
  const rawRms: number[] = [];
  const rawFlux: number[] = [];
  for (let s = 0; s + 1 < path.length; s++) {
    const a = Math.min(nf - 1, Math.max(0, Math.round(path[s].time * env.frameRate)));
    const b = Math.min(nf, Math.max(a + 1, Math.round(path[s + 1].time * env.frameRate)));
    rawRms.push((pRms[b] - pRms[a]) / (b - a));
    rawFlux.push((pFlux[b] - pFlux[a]) / (b - a));
  }
  const maxRms = Math.max(0, ...rawRms);
  const maxFlux = Math.max(0, ...rawFlux);

  let timeBoundaries = 0;
  const scenes: SceneSegment[] = [];
  for (let s = 0; s + 1 < path.length; s++) {
    const a = path[s];
    const b = path[s + 1];
    const startTime = a.time;
    const endTime = b.time;
    const dur = endTime - startTime;
    const fit = frameCountFor(dur, profile);
    const beat = a.beatIndex !== null ? beats[a.beatIndex] : null;
    if (b.kind === "time") timeBoundaries++;
    const e = 0.7 * (maxRms > 0 ? rawRms[s] / maxRms : 0) + 0.3 * (maxFlux > 0 ? rawFlux[s] / maxFlux : 0);
    scenes.push({
      index: s,
      startTime,
      endTime,
      duration: dur,
      frameCount: fit.frameCount,
      frameDuration: fit.frameDuration,
      frameResidual: fit.frameResidual,
      energy: clamp01(e),
      beatPosition: beat ? beat.beatPosition : null,
      barPosition: beat ? beat.barIndex : null,
      beatIndex: beat ? beat.index : null,
      startKind: a.kind,
      endKind: b.kind,
      sectionType: null,
    });
  }
  // Final scaling: the most energetic scene of the file is 1.0 (deterministic, per file).
  let maxEnergy = 0;
  for (const sc of scenes) if (sc.energy > maxEnergy) maxEnergy = sc.energy;
  for (const sc of scenes) sc.energy = maxEnergy > 0 ? clamp01(sc.energy / maxEnergy) : 0;
  if (timeBoundaries > 0 && beats.length > 0) warnings.push(`NON_MUSICAL_BOUNDARIES:${timeBoundaries}`);
  base.scenes = scenes;
  return base;
}

/** Mixes all channels of an AudioBuffer-like object to mono. */
export function mixToMono(buffer: AudioBufferLike): Float32Array {
  const chs = buffer.numberOfChannels;
  const len = buffer.length;
  const out = new Float32Array(len);
  if (chs < 1 || len === 0) return out;
  for (let c = 0; c < chs; c++) {
    const d = buffer.getChannelData(c);
    for (let i = 0; i < len; i++) out[i] += d[i];
  }
  if (chs > 1) for (let i = 0; i < len; i++) out[i] /= chs;
  return out;
}

/** Wrapper for an AudioBuffer (or any AudioBuffer-like object). */
export function analyzeStemBuffer(buffer: AudioBufferLike, options: StemBeatSlicerOptions = {}): StemBeatSlicerResult {
  const valid =
    buffer !== null &&
    typeof buffer === "object" &&
    Number.isInteger(buffer.numberOfChannels) &&
    buffer.numberOfChannels >= 1 &&
    Number.isInteger(buffer.length) &&
    buffer.length >= 0 &&
    typeof buffer.getChannelData === "function";
  if (!valid) {
    const profile = resolveProfile(options.modelProfile) ?? VIDEO_MODEL_PROFILES["wan-2.1"];
    return emptyResult("INVALID_INPUT", ["INVALID_AUDIO_BUFFER"], 0, 0, profile, options.beatsPerBar ?? 4);
  }
  return analyzeStemSamples(mixToMono(buffer), buffer.sampleRate, options);
}

type OfflineCtor = new (channels: number, length: number, sampleRate: number) => {
  decodeAudioData(data: ArrayBuffer): Promise<AudioBufferLike>;
};

/**
 * Optional browser path: decode an encoded stem (WAV, FLAC, MP3 ...) with
 * OfflineAudioContext, then analyse. Rejects with STEM_DECODE_UNAVAILABLE when
 * no OfflineAudioContext exists (Node, jsdom).
 */
export async function decodeAndAnalyzeStem(
  data: ArrayBuffer,
  options: StemBeatSlicerOptions = {},
  decodeSampleRate = 48000,
  ctor?: OfflineCtor,
): Promise<StemBeatSlicerResult> {
  const Ctx = ctor ?? (globalThis as { OfflineAudioContext?: OfflineCtor }).OfflineAudioContext;
  if (!Ctx) throw new Error("STEM_DECODE_UNAVAILABLE: OfflineAudioContext is not available in this environment");
  const ctx = new Ctx(1, 1, decodeSampleRate);
  const buffer = await ctx.decodeAudioData(data.slice(0));
  return analyzeStemBuffer(buffer, options);
}

// ---------------------------------------------------------------------------
// WAV parser (used by the CLI; no decoder dependency)
// ---------------------------------------------------------------------------

/** Header facts of a RIFF/WAVE file, read without touching the sample data. */
export interface WavHeaderInfo {
  format: number;
  channels: number;
  sampleRate: number;
  bits: number;
  frames: number;
  durationSec: number;
  dataOffset: number;
  dataBytes: number;
}

/**
 * Additive helper (parseWav is unchanged): validates the WAV header exactly like
 * parseWav does (fmt chunk, format, channels, bits, sample rate, frame size,
 * MAX_DURATION_SEC) but only needs the leading bytes of the file, so a caller can
 * reject a too long WAV before allocating or decoding anything.
 * `head` is a prefix of the file, `totalBytes` the full file size. Throws a clear
 * Error when the header is invalid or does not end inside the prefix.
 * Chunks are scanned in any order (fmt may follow data), in a bounded loop, fail closed.
 */
export function readWavHeader(head: Uint8Array, totalBytes: number = head.length): WavHeaderInfo {
  if (head == null || head.length < 12) throw new Error("not a RIFF/WAVE file");
  const dv = new DataView(head.buffer, head.byteOffset, head.byteLength);
  const tag = (o: number): string =>
    o + 3 < head.length ? String.fromCharCode(head[o], head[o + 1], head[o + 2], head[o + 3]) : "";
  if (tag(0) !== "RIFF" || tag(8) !== "WAVE") throw new Error("not a RIFF/WAVE file");
  let off = 12;
  let fmt: { format: number; channels: number; sampleRate: number; bits: number } | null = null;
  let data: { offset: number; size: number } | null = null;
  while (off + 8 <= head.length) {
    const id = tag(off);
    let size = dv.getUint32(off + 4, true);
    const body = off + 8;
    if (id === "fmt ") {
      if (size < 16) throw new Error("fmt chunk too short");
      if (body + 16 > head.length) throw new Error("truncated fmt chunk");
      let format = dv.getUint16(body, true);
      const channels = dv.getUint16(body + 2, true);
      const sampleRate = dv.getUint32(body + 4, true);
      const bits = dv.getUint16(body + 14, true);
      if (format === 0xfffe) {
        if (size < 26 || body + 26 > head.length) throw new Error("truncated extensible fmt chunk");
        format = dv.getUint16(body + 24, true);
      }
      fmt = { format, channels, sampleRate, bits };
    } else if (id === "data") {
      if (size === 0xffffffff || body + size > totalBytes) size = totalBytes - body;
      if (size < 0) throw new Error("invalid data chunk size");
      data = { offset: body, size };
    }
    const next = body + size + (size % 2);
    if (next <= off) throw new Error("invalid chunk size");
    off = next;
  }
  if (!fmt) throw new Error("missing fmt chunk in WAV header");
  if (!data) throw new Error("WAV data chunk not found in header");
  const { format, channels, sampleRate, bits } = fmt;
  if (format !== 1 && format !== 3) throw new Error(`unsupported WAV format ${format}`);
  if (!Number.isInteger(channels) || channels < 1 || channels > 32) {
    throw new Error(`invalid channel count ${channels}`);
  }
  if (format === 3) {
    if (bits !== 32) throw new Error(`IEEE float WAV must be 32 bit, got ${bits}`);
  } else if (bits !== 16 && bits !== 24 && bits !== 32) {
    throw new Error(`unsupported PCM bit depth ${bits}`);
  }
  if (!Number.isFinite(sampleRate) || sampleRate < MIN_SAMPLE_RATE || sampleRate > MAX_SAMPLE_RATE) {
    throw new Error(`sample rate out of range: ${sampleRate}`);
  }
  const frameBytes = (bits / 8) * channels;
  if (frameBytes <= 0 || data.size % frameBytes !== 0) {
    throw new Error("data chunk size is not a multiple of the frame size");
  }
  const frames = data.size / frameBytes;
  if (!Number.isInteger(frames) || frames < 0 || !Number.isSafeInteger(frames)) {
    throw new Error("invalid frame count");
  }
  const durationSec = frames / sampleRate;
  if (durationSec > MAX_DURATION_SEC) throw new Error(`duration exceeds ${MAX_DURATION_SEC} s`);
  return { format, channels, sampleRate, bits, frames, durationSec, dataOffset: data.offset, dataBytes: data.size };
}

/**
 * Parse a RIFF/WAVE file into an AudioBuffer-like object.
 * Validates the fmt chunk (size, format, channels, bits, sampleRate) and the
 * data size before allocating channel buffers. Throws a clear Error otherwise.
 * Accepts PCM (format 1, 16/24/32 bit) and IEEE float (format 3, 32 bit).
 */
export function parseWav(buf: Uint8Array): AudioBufferLike {
  if (buf == null || buf.length < 12) throw new Error("not a RIFF/WAVE file");
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const tag = (o: number): string =>
    o + 3 < buf.length ? String.fromCharCode(buf[o], buf[o + 1], buf[o + 2], buf[o + 3]) : "";
  if (tag(0) !== "RIFF" || tag(8) !== "WAVE") throw new Error("not a RIFF/WAVE file");
  let off = 12;
  let fmt: { format: number; channels: number; sampleRate: number; bits: number; size: number } | null = null;
  let data: { offset: number; size: number } | null = null;
  while (off + 8 <= buf.length) {
    const id = tag(off);
    let size = dv.getUint32(off + 4, true);
    const body = off + 8;
    if (body > buf.length) throw new Error(`truncated ${id || "chunk"} header`);
    if (id === "fmt ") {
      if (size < 16) throw new Error("fmt chunk too short");
      if (body + 16 > buf.length) throw new Error("truncated fmt chunk");
      let format = dv.getUint16(body, true);
      const channels = dv.getUint16(body + 2, true);
      const sampleRate = dv.getUint32(body + 4, true);
      const bits = dv.getUint16(body + 14, true);
      if (format === 0xfffe) {
        if (size < 26 || body + 26 > buf.length) throw new Error("truncated extensible fmt chunk");
        format = dv.getUint16(body + 24, true);
      }
      fmt = { format, channels, sampleRate, bits, size };
    } else if (id === "data") {
      if (size === 0xffffffff || body + size > buf.length) size = buf.length - body;
      if (size < 0) throw new Error("invalid data chunk size");
      data = { offset: body, size };
    }
    const next = body + size + (size % 2);
    if (next <= off) throw new Error("invalid chunk size");
    off = next;
  }
  if (!fmt || !data) throw new Error("missing fmt or data chunk");
  const { format, channels, sampleRate, bits } = fmt;
  if (format !== 1 && format !== 3) throw new Error(`unsupported WAV format ${format}`);
  if (!Number.isInteger(channels) || channels < 1 || channels > 32) {
    throw new Error(`invalid channel count ${channels}`);
  }
  if (format === 3) {
    if (bits !== 32) throw new Error(`IEEE float WAV must be 32 bit, got ${bits}`);
  } else if (bits !== 16 && bits !== 24 && bits !== 32) {
    throw new Error(`unsupported PCM bit depth ${bits}`);
  }
  if (!Number.isFinite(sampleRate) || sampleRate < MIN_SAMPLE_RATE || sampleRate > MAX_SAMPLE_RATE) {
    throw new Error(`sample rate out of range: ${sampleRate}`);
  }
  const bytes = bits / 8;
  const frameBytes = bytes * channels;
  if (data.offset + data.size > buf.length) throw new Error("data chunk truncated");
  if (frameBytes <= 0 || data.size % frameBytes !== 0) {
    throw new Error("data chunk size is not a multiple of the frame size");
  }
  const frames = data.size / frameBytes;
  if (!Number.isInteger(frames) || frames < 0 || !Number.isSafeInteger(frames)) {
    throw new Error("invalid frame count");
  }
  if (sampleRate > 0 && frames / sampleRate > MAX_DURATION_SEC) {
    throw new Error(`duration exceeds ${MAX_DURATION_SEC} s`);
  }

  const chans = Array.from({ length: channels }, () => new Float32Array(frames));
  for (let f = 0; f < frames; f++) {
    for (let c = 0; c < channels; c++) {
      const pos = data.offset + (f * channels + c) * bytes;
      let v: number;
      if (format === 3 && bits === 32) v = dv.getFloat32(pos, true);
      else if (format === 1 && bits === 16) v = dv.getInt16(pos, true) / 32768;
      else if (format === 1 && bits === 24) {
        let x = buf[pos] | (buf[pos + 1] << 8) | (buf[pos + 2] << 16);
        if (x & 0x800000) x -= 0x1000000;
        v = x / 8388608;
      } else if (format === 1 && bits === 32) v = dv.getInt32(pos, true) / 2147483648;
      else throw new Error(`unsupported WAV format ${format} / ${bits} bit`);
      chans[c][f] = v;
    }
  }
  return {
    sampleRate,
    numberOfChannels: channels,
    length: frames,
    getChannelData: (c) => chans[c],
  };
}

