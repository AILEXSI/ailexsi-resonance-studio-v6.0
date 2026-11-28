/**
 * Stem Sections (Stem Beat Analysis, phase "sections").
 *
 * Deterministic, local section detection (intro, buildup, breakdown, drop,
 * outro, unknown) on the bar grid of a StemBeatSlicer result. No ML, no cloud,
 * no persistence. Pure functions: inputs are never mutated, results are new
 * objects.
 *
 * Pipeline:
 *   1. Bars from result.downbeats (bar k = [downbeat k, downbeat k+1)). Audio
 *      before the first downbeat (pickup) joins the first section, audio after
 *      the last bar joins the last section.
 *   2. Per bar and stem: RMS, low band RMS (one pole low pass 200 Hz), high band
 *      RMS (signal minus one pole low pass 3 kHz), onset density (onsets per
 *      beat; drums from result.onsets, other stems via computeOnsetEnvelope +
 *      detectOnsets), active flag.
 *      ACTIVE threshold: bar RMS >= max(ACTIVE_ABS_FLOOR (0.001, -60 dBFS),
 *      ACTIVE_REL (0.1, -20 dB) * p95 of that stem's bar RMS).
 *      Levels are normalized per stem by that p95 and clamped to 0..1.
 *   3. Novelty per bar boundary: distance between the mean feature vectors of
 *      the bars left and right of the boundary, averaged over 4 and 8 bar
 *      windows. Boundaries are chosen greedily by score (novelty times phrase
 *      weight: 1.0 on 8 bar, 0.9 on 4 bar, 0.6 on other bars, counted from the
 *      first downbeat), with a minimum section length in bars and a novelty
 *      threshold. Ties break on the lower bar index.
 *   4. Labels from transparent rule scores (see LABEL RULES below). The best
 *      score wins; below UNKNOWN_BELOW the label is "unknown".
 */

import { clamp01, lowerBound, quantile, upperBound } from "./stemBeatDsp.ts";
import {
  MAX_DURATION_SEC,
  MAX_SAMPLE_RATE,
  MIN_SAMPLE_RATE,
  computeOnsetEnvelope,
  detectOnsets,
  type SceneSegment,
  type StemBeatSlicerResult,
} from "./stemBeatSlicer.ts";

export const STEM_SECTIONS_VERSION = "sections-1.0.0";

export type SectionLabel = "intro" | "buildup" | "breakdown" | "drop" | "outro" | "unknown";
export type StemRole = "drums" | "bass" | "other" | "vocals" | "mix";
export const STEM_ROLES: readonly StemRole[] = ["drums", "bass", "other", "vocals", "mix"];

export interface StemAudio {
  samples: Float32Array;
  sampleRate: number;
}

export interface StemSectionsInput {
  /**
   * Drums stem audio (optional, preferred when present; same audio the slicer
   * result came from). Without drums, `mix` is required and drives the drum
   * slot (onsets come from the slicer result either way).
   */
  drums?: StemAudio;
  bass?: StemAudio;
  /** Synth / other / music stem. */
  other?: StemAudio;
  vocals?: StemAudio;
  /**
   * Full mix. With drums present: optional, used for energy and as "other stems
   * present" evidence. Without drums: the primary input (finished song, no
   * stems), result warns MIX_ONLY and stemsUsed lists "mix".
   */
  mix?: StemAudio;
}

export interface StemSectionsOptions {
  /** Minimum section length in bars. Default 8, allowed 2..64. */
  minSectionBars?: number;
  /** Absolute novelty floor. Default 0.08. */
  minNovelty?: number;
  /** Relative novelty floor (share of the strongest boundary). Default 0.3. */
  relNovelty?: number;
  /** Maximum allowed length difference between a stem and the drums stem, seconds. Default 1. */
  maxLengthDiffSec?: number;
}

export const ACTIVE_ABS_FLOOR = 0.001;
export const ACTIVE_REL = 0.1;
export const UNKNOWN_BELOW = 0.35;
export const MAX_SECTION_BARS = 4096;
const LOW_HZ = 200;
const HIGH_HZ = 3000;
const PHRASE_WEIGHT_8 = 1;
const PHRASE_WEIGHT_4 = 0.9;
const PHRASE_WEIGHT_OTHER = 0.6;

export interface StemBarFeatures {
  /** Normalized level 0..1 (rms / p95). */
  level: number;
  low: number;
  high: number;
  /** Onsets per beat, normalized by p95 (0..1). */
  density: number;
  active: boolean;
  rms: number;
}

export interface BarFeatures {
  bar: number;
  startTime: number;
  endTime: number;
  /** Combined energy 0..1 (mix level if present, else weighted stem levels). */
  energy: number;
  stems: Partial<Record<StemRole, StemBarFeatures>>;
}

export interface SectionEvidence {
  energyRel: number;
  energySlope: number;
  densitySlope: number;
  drumsLevel: number;
  drumsActiveShare: number;
  bassActiveShare: number | null;
  othersActiveShare: number | null;
  prevEnergyRel: number | null;
  nextEnergyRel: number | null;
  scores: Record<Exclude<SectionLabel, "unknown">, number>;
  /** Human readable rule notes that fired or limited the score. */
  rules: string[];
}

export interface Section {
  index: number;
  label: SectionLabel;
  startTime: number;
  endTime: number;
  /** First bar (inclusive) and end bar (exclusive) on the bar grid. */
  startBar: number;
  endBar: number;
  confidence: number;
  /** Novelty score of the boundary at startBar (0 for the first section). */
  boundaryNovelty: number;
  evidence: SectionEvidence;
}

export type StemSectionsStatus = "OK" | "INVALID_INPUT" | "RESULT_NOT_OK" | "NO_BARS" | "TOO_SHORT";

export interface StemSectionsResult {
  version: string;
  status: StemSectionsStatus;
  warnings: string[];
  error: string | null;
  duration: number;
  stemsUsed: StemRole[];
  barCount: number;
  bars: BarFeatures[];
  /** novelty[b] belongs to the boundary at the start of bar b (0 at b = 0). */
  novelty: number[];
  sections: Section[];
  params: { minSectionBars: number; minNovelty: number; relNovelty: number; activeAbsFloor: number; activeRel: number };
}

function emptyResult(status: StemSectionsStatus, error: string | null, params: StemSectionsResult["params"], duration = 0): StemSectionsResult {
  return { version: STEM_SECTIONS_VERSION, status, warnings: [], error, duration, stemsUsed: [], barCount: 0, bars: [], novelty: [], sections: [], params };
}

function validAudio(a: unknown): a is StemAudio {
  if (!a || typeof a !== "object") return false;
  const s = a as StemAudio;
  return (
    s.samples instanceof Float32Array &&
    Number.isInteger(s.sampleRate) &&
    s.sampleRate >= MIN_SAMPLE_RATE &&
    s.sampleRate <= MAX_SAMPLE_RATE &&
    s.samples.length > 0 &&
    s.samples.length / s.sampleRate <= MAX_DURATION_SEC
  );
}

/** One pole low pass coefficient. */
function lpCoef(hz: number, sr: number): number {
  return 1 - Math.exp((-2 * Math.PI * hz) / sr);
}

interface RawBar {
  rms: number;
  low: number;
  high: number;
  onsetsPerBeat: number;
}

function rawBarFeatures(audio: StemAudio, barTimes: number[], beatsPerBarArr: number[], onsetTimes: number[] | null): RawBar[] {
  const { samples: x, sampleRate: sr } = audio;
  const n = x.length;
  const aL = lpCoef(LOW_HZ, sr);
  const aH = lpCoef(HIGH_HZ, sr);
  const nb = barTimes.length - 1;
  const out: RawBar[] = [];
  let lp = 0;
  let lp3 = 0;
  let b = 0;
  let sum = 0;
  let sumL = 0;
  let sumH = 0;
  let cnt = 0;
  let barEnd = Math.min(n, Math.round(barTimes[1]! * sr));
  const barStart0 = Math.max(0, Math.round(barTimes[0]! * sr));
  // Warm the filters on the pickup so bar 0 starts with a settled state.
  for (let i = 0; i < Math.min(barStart0, n); i++) {
    lp += aL * (x[i]! - lp);
    lp3 += aH * (x[i]! - lp3);
  }
  const push = () => {
    out.push({
      rms: cnt > 0 ? Math.sqrt(sum / cnt) : 0,
      low: cnt > 0 ? Math.sqrt(sumL / cnt) : 0,
      high: cnt > 0 ? Math.sqrt(sumH / cnt) : 0,
      onsetsPerBeat: 0,
    });
    sum = sumL = sumH = 0;
    cnt = 0;
  };
  for (let i = barStart0; i < n && b < nb; i++) {
    while (b < nb && i >= barEnd) {
      push();
      b++;
      barEnd = b < nb ? Math.min(n, Math.round(barTimes[b + 1]! * sr)) : n;
    }
    if (b >= nb) break;
    const s = x[i]!;
    lp += aL * (s - lp);
    lp3 += aH * (s - lp3);
    const h = s - lp3;
    sum += s * s;
    sumL += lp * lp;
    sumH += h * h;
    cnt++;
  }
  while (out.length < nb) push();
  let times = onsetTimes;
  if (!times) {
    const env = computeOnsetEnvelope(x, sr);
    times = detectOnsets(env).map((o) => o.time);
  }
  for (let k = 0; k < nb; k++) {
    const c = lowerBound(times, barTimes[k + 1]!) - lowerBound(times, barTimes[k]!);
    out[k]!.onsetsPerBeat = c / Math.max(1, beatsPerBarArr[k]!);
  }
  return out;
}

function normalizeStem(raw: RawBar[]): StemBarFeatures[] {
  const p95 = (key: keyof RawBar) => quantile(raw.map((r) => r[key]), 0.95);
  const pr = p95("rms");
  const pl = p95("low");
  const ph = p95("high");
  const pd = p95("onsetsPerBeat");
  const thr = Math.max(ACTIVE_ABS_FLOOR, ACTIVE_REL * pr);
  return raw.map((r) => ({
    level: pr > 0 ? clamp01(r.rms / pr) : 0,
    low: pl > 0 ? clamp01(r.low / pl) : 0,
    high: ph > 0 ? clamp01(r.high / ph) : 0,
    density: pd > 0 ? clamp01(r.onsetsPerBeat / pd) : 0,
    active: r.rms >= thr,
    rms: r.rms,
  }));
}

function mean(v: number[], a: number, b: number): number {
  let s = 0;
  for (let i = a; i < b; i++) s += v[i]!;
  return b > a ? s / (b - a) : 0;
}

/** Least squares slope of v[a..b) per bar, times the bar count (total change over the section). */
function totalSlope(v: number[], a: number, b: number): number {
  const n = b - a;
  if (n < 2) return 0;
  const mx = (n - 1) / 2;
  const my = mean(v, a, b);
  let num = 0;
  let den = 0;
  for (let i = 0; i < n; i++) {
    num += (i - mx) * (v[a + i]! - my);
    den += (i - mx) * (i - mx);
  }
  return den > 0 ? (num / den) * (n - 1) : 0;
}

/** Bar boundary novelty from per bar feature vectors (multi scale window distance). */
export function barNovelty(features: number[][], windows: readonly number[] = [4, 8]): number[] {
  const nb = features.length;
  const dims = nb > 0 ? features[0]!.length : 0;
  const nov = new Array<number>(nb).fill(0);
  if (dims === 0) return nov;
  for (let b = 1; b < nb; b++) {
    let acc = 0;
    let used = 0;
    for (const w of windows) {
      const l0 = Math.max(0, b - w);
      const r1 = Math.min(nb, b + w);
      if (b - l0 < 2 || r1 - b < 2) continue;
      let d2 = 0;
      for (let k = 0; k < dims; k++) {
        let sl = 0;
        let sr = 0;
        for (let i = l0; i < b; i++) sl += features[i]![k]!;
        for (let i = b; i < r1; i++) sr += features[i]![k]!;
        const diff = sl / (b - l0) - sr / (r1 - b);
        d2 += diff * diff;
      }
      acc += Math.sqrt(d2 / dims);
      used++;
    }
    nov[b] = used > 0 ? acc / used : 0;
  }
  return nov;
}

function phraseWeight(bar: number): number {
  if (bar % 8 === 0) return PHRASE_WEIGHT_8;
  if (bar % 4 === 0) return PHRASE_WEIGHT_4;
  return PHRASE_WEIGHT_OTHER;
}

/** Greedy boundary choice. Returns sorted start bars including 0. */
export function chooseBoundaries(novelty: number[], minBars: number, minNovelty: number, relNovelty: number): number[] {
  const nb = novelty.length;
  let maxNov = 0;
  for (let b = 1; b < nb; b++) if (novelty[b]! > maxNov) maxNov = novelty[b]!;
  const floor = Math.max(minNovelty, relNovelty * maxNov);
  const cands: { bar: number; score: number }[] = [];
  for (let b = minBars; b <= nb - minBars; b++) {
    if (novelty[b]! >= floor) cands.push({ bar: b, score: novelty[b]! * phraseWeight(b) });
  }
  cands.sort((p, q) => q.score - p.score || p.bar - q.bar);
  const chosen: number[] = [];
  for (const c of cands) {
    let ok = true;
    for (const x of chosen) if (Math.abs(x - c.bar) < minBars) { ok = false; break; }
    if (ok) chosen.push(c.bar);
  }
  chosen.sort((a, b) => a - b);
  return [0, ...chosen];
}

/**
 * LABEL RULES (scores 0..1; erel = section energy / loudest section energy):
 *   intro:     first section only. max(clamp((0.75 - erel) / 0.35), sparse drums clamp((0.5 - density) / 0.4)) times "not loudest".
 *   outro:     last section only. max(clamp((0.8 - erel) / 0.4), decaying clamp(-slope / 0.3)).
 *   breakdown: middle sections. drums low clamp((0.45 - drumsLevel) / 0.3) times others present
 *              (other / vocal stem active share, else full mix active share). Drums only input: times 0.6 (others unknown).
 *   drop:      not first. clamp((erel - 0.6) / 0.3) * drums active clamp((share - 0.5) / 0.4) * bass active
 *              (if a bass stem exists) * (0.5 + 0.5 * rise over the previous section clamp((erel - prev) / 0.25)).
 *   buildup:   not last. rising clamp(max(energySlope, densitySlope) / 0.3) * (0.5 + 0.5 * next louder clamp((next - erel) / 0.2)).
 */
export function labelSection(ctx: {
  first: boolean;
  last: boolean;
  erel: number;
  isLoudest: boolean;
  prev: number | null;
  next: number | null;
  eSlope: number;
  /** Optional slope used only by the outro rule (short trailing tail bars may be ignored). */
  outroSlope?: number;
  dSlope: number;
  drumsLevel: number;
  drumsDensity: number;
  drumsActive: number;
  bassActive: number | null;
  othersActive: number | null;
  mixActive: number | null;
}): { label: SectionLabel; confidence: number; scores: SectionEvidence["scores"]; rules: string[] } {
  const rules: string[] = [];
  const f2 = (x: number) => x.toFixed(2);
  let intro = 0;
  if (ctx.first) {
    const low = clamp01((0.75 - ctx.erel) / 0.35);
    const sparse = clamp01((0.5 - ctx.drumsDensity) / 0.4);
    intro = ctx.isLoudest ? 0 : Math.max(low, sparse);
    rules.push(`intro: first section, erel ${f2(ctx.erel)}, drum density ${f2(ctx.drumsDensity)}${ctx.isLoudest ? ", loudest so 0" : ""}`);
  }
  let outro = 0;
  if (ctx.last) {
    const slope = ctx.outroSlope ?? ctx.eSlope;
    outro = Math.max(clamp01((0.8 - ctx.erel) / 0.4), clamp01(-slope / 0.3));
    rules.push(`outro: last section, erel ${f2(ctx.erel)}, energy slope ${f2(slope)}`);
  }
  let breakdown = 0;
  if (!ctx.first && !ctx.last) {
    const drumsLow = clamp01((0.45 - ctx.drumsLevel) / 0.3);
    let others: number;
    if (ctx.othersActive !== null) {
      others = ctx.othersActive;
      rules.push(`breakdown: drums level ${f2(ctx.drumsLevel)}, other stems active ${f2(ctx.othersActive)}`);
    } else if (ctx.mixActive !== null) {
      others = ctx.mixActive;
      rules.push(`breakdown: drums level ${f2(ctx.drumsLevel)}, mix active ${f2(ctx.mixActive)} (others from mix)`);
    } else {
      others = 0.6;
      rules.push(`breakdown: drums level ${f2(ctx.drumsLevel)}, drums only input so others unknown (x0.6)`);
    }
    breakdown = drumsLow * others;
  }
  let drop = 0;
  if (!ctx.first) {
    const high = clamp01((ctx.erel - 0.6) / 0.3);
    const drumsOn = clamp01((ctx.drumsActive - 0.5) / 0.4);
    const bassOn = ctx.bassActive === null ? 1 : clamp01((ctx.bassActive - 0.5) / 0.4);
    const rise = ctx.prev === null ? 0 : clamp01((ctx.erel - ctx.prev) / 0.25);
    drop = high * drumsOn * bassOn * (0.5 + 0.5 * rise);
    rules.push(
      `drop: erel ${f2(ctx.erel)}, drums active ${f2(ctx.drumsActive)}, bass ${ctx.bassActive === null ? "unknown" : f2(ctx.bassActive)}, rise ${f2(rise)}`,
    );
  }
  let buildup = 0;
  if (!ctx.last) {
    const rising = clamp01(Math.max(ctx.eSlope, ctx.dSlope) / 0.3);
    const louder = ctx.next === null ? 0 : clamp01((ctx.next - ctx.erel) / 0.2);
    buildup = rising * (0.5 + 0.5 * louder);
    rules.push(`buildup: energy slope ${f2(ctx.eSlope)}, density slope ${f2(ctx.dSlope)}, next louder ${f2(louder)}`);
  }
  const scores = { intro, buildup, breakdown, drop, outro };
  // Fixed precedence for exact ties.
  const order: Exclude<SectionLabel, "unknown">[] = ["intro", "outro", "breakdown", "drop", "buildup"];
  let best: Exclude<SectionLabel, "unknown"> = order[0]!;
  for (const k of order) if (scores[k] > scores[best]) best = k;
  const conf = scores[best];
  if (conf < UNKNOWN_BELOW) {
    rules.push(`unknown: best rule ${best} ${f2(conf)} < ${UNKNOWN_BELOW}`);
    return { label: "unknown", confidence: conf, scores, rules };
  }
  return { label: best, confidence: conf, scores, rules };
}

/**
 * Detects sections from an OK slicer result plus audio: a drums stem, or, when
 * no drums stem is given, the full mix (drums ?? mix). Bass / other / vocals are
 * optional additive evidence in both cases. Never throws; invalid input gives status INVALID_INPUT with an error text.
 */
export function detectSections(
  result: StemBeatSlicerResult,
  stems: StemSectionsInput,
  options: StemSectionsOptions = {},
): StemSectionsResult {
  const minSectionBars = options.minSectionBars ?? 8;
  const minNovelty = options.minNovelty ?? 0.08;
  const relNovelty = options.relNovelty ?? 0.3;
  const maxLengthDiffSec = options.maxLengthDiffSec ?? 1;
  const params = { minSectionBars, minNovelty, relNovelty, activeAbsFloor: ACTIVE_ABS_FLOOR, activeRel: ACTIVE_REL };
  if (!Number.isInteger(minSectionBars) || minSectionBars < 2 || minSectionBars > 64) {
    return emptyResult("INVALID_INPUT", "minSectionBars must be an integer in 2..64", params);
  }
  if (![minNovelty, relNovelty, maxLengthDiffSec].every((v) => Number.isFinite(v) && v >= 0) || relNovelty > 1) {
    return emptyResult("INVALID_INPUT", "novelty / length options invalid", params);
  }
  if (!result || typeof result !== "object") return emptyResult("INVALID_INPUT", "result missing", params);
  if (result.status !== "OK") return emptyResult("RESULT_NOT_OK", `slicer status ${String(result.status)}`, params);
  const duration = result.duration;
  if (!Number.isFinite(duration) || duration <= 0 || duration > MAX_DURATION_SEC) {
    return emptyResult("INVALID_INPUT", "result duration invalid", params);
  }
  const mixOnly = !!stems && typeof stems === "object" && stems.drums === undefined && stems.mix !== undefined;
  if (!stems || typeof stems !== "object" || !validAudio(mixOnly ? stems.mix : stems.drums)) {
    return emptyResult(
      "INVALID_INPUT",
      "drums stem audio (or, without drums, mix audio) missing or invalid (sampleRate 8000..384000, length 1 sample..1200 s)",
      params,
      duration,
    );
  }
  // Without a drums stem the mix drives the drum slot; the separate mix role is then not used twice.
  const audioOf = (role: StemRole): unknown =>
    mixOnly ? (role === "drums" ? stems.mix : role === "mix" ? undefined : (stems as unknown as Record<string, unknown>)[role]) : (stems as unknown as Record<string, unknown>)[role];
  const roleName = (role: StemRole): StemRole => (mixOnly && role === "drums" ? "mix" : role);
  const used: StemRole[] = [];
  for (const role of STEM_ROLES) {
    const a = audioOf(role);
    if (a === undefined) continue;
    if (!validAudio(a)) return emptyResult("INVALID_INPUT", `${roleName(role)} stem audio invalid`, params, duration);
    const d = a.samples.length / a.sampleRate;
    if (Math.abs(d - duration) > maxLengthDiffSec) {
      return emptyResult("INVALID_INPUT", `${roleName(role)} stem length ${d.toFixed(3)} s differs from ${duration.toFixed(3)} s`, params, duration);
    }
    let finite = true;
    for (let i = 0; i < a.samples.length; i++) if (!Number.isFinite(a.samples[i]!)) { finite = false; break; }
    if (!finite) return emptyResult("INVALID_INPUT", `${roleName(role)} stem has non finite samples`, params, duration);
    used.push(role);
  }
  const reportedUsed: StemRole[] = used.map(roleName);
  const downbeats = Array.isArray(result.downbeats) ? result.downbeats.filter((t) => Number.isFinite(t) && t >= 0 && t < duration) : [];
  for (let i = 1; i < downbeats.length; i++) {
    if (!(downbeats[i]! > downbeats[i - 1]!)) return emptyResult("INVALID_INPUT", "downbeats not strictly increasing", params, duration);
  }
  if (downbeats.length < 2) return { ...emptyResult("NO_BARS", "fewer than 2 downbeats", params, duration), stemsUsed: reportedUsed };
  const barPeriod = quantile(downbeats.slice(1).map((t, i) => t - downbeats[i]!), 0.5);
  const barTimes = [...downbeats];
  const lastEnd = Math.min(duration, downbeats[downbeats.length - 1]! + barPeriod);
  if (lastEnd - downbeats[downbeats.length - 1]! > 0.5 * barPeriod) barTimes.push(lastEnd);
  const nb = barTimes.length - 1;
  const warnings: string[] = [];
  if (nb > MAX_SECTION_BARS) {
    return {
      ...emptyResult("INVALID_INPUT", `${nb} bars exceeds MAX_SECTION_BARS (${MAX_SECTION_BARS})`, params, duration),
      stemsUsed: reportedUsed,
      barCount: nb,
    };
  }
  if (nb < 2 * minSectionBars) {
    return {
      ...emptyResult("TOO_SHORT", `${nb} bars < 2 * minSectionBars (${minSectionBars})`, params, duration),
      stemsUsed: reportedUsed,
      barCount: nb,
    };
  }
  // Beats per bar from the beat grid (sorted once, binary search).
  const beatTimesRaw = (result.beats ?? []).map((b) => b?.time).filter((t): t is number => Number.isFinite(t)).sort((a, b) => a - b);
  const beatTimes: number[] = [];
  for (const t of beatTimesRaw) {
    const prev = beatTimes[beatTimes.length - 1];
    if (prev === undefined || t - prev > 1e-9) beatTimes.push(t);
  }
  const bpbArr: number[] = [];
  for (let k = 0; k < nb; k++) {
    const c = lowerBound(beatTimes, barTimes[k + 1]! - 1e-6) - lowerBound(beatTimes, barTimes[k]! - 1e-6);
    bpbArr.push(c > 0 ? c : result.beatsPerBar || 4);
  }
  const drumOnsets = (result.onsets ?? []).map((o) => o.time).filter(Number.isFinite).sort((a, b) => a - b);
  const perStem: Partial<Record<StemRole, StemBarFeatures[]>> = {};
  for (const role of used) {
    const audio = audioOf(role) as StemAudio;
    perStem[role] = normalizeStem(rawBarFeatures(audio, barTimes, bpbArr, role === "drums" ? drumOnsets : null));
  }
  const weight: Record<StemRole, number> = { drums: 1, bass: 1, other: 1, vocals: 0.5, mix: 0 };
  const bars: BarFeatures[] = [];
  const featureVecs: number[][] = [];
  for (let k = 0; k < nb; k++) {
    const st: Partial<Record<StemRole, StemBarFeatures>> = {};
    let e = 0;
    let w = 0;
    const vec: number[] = [];
    for (const role of used) {
      const f = perStem[role]![k]!;
      st[role] = f;
      e += weight[role] * f.level;
      w += weight[role];
      vec.push(f.level, f.low, f.high, f.density);
    }
    const energy = perStem.mix ? perStem.mix[k]!.level : w > 0 ? e / w : 0;
    bars.push({ bar: k, startTime: barTimes[k]!, endTime: barTimes[k + 1]!, energy, stems: st });
    featureVecs.push(vec);
  }
  const novelty = barNovelty(featureVecs);
  const starts = chooseBoundaries(novelty, minSectionBars, minNovelty, relNovelty);
  const ranges = starts.map((s, i) => [s, i + 1 < starts.length ? starts[i + 1]! : nb] as const);
  const energyArr = bars.map((b) => b.energy);
  const share = (role: StemRole, a: number, b: number) => {
    const f = perStem[role];
    if (!f) return null;
    let c = 0;
    for (let i = a; i < b; i++) if (f[i]!.active) c++;
    return c / (b - a);
  };
  const stemMean = (role: StemRole, key: "level" | "density", a: number, b: number) =>
    perStem[role] ? mean(perStem[role]!.map((f) => f[key]), a, b) : null;
  const secE = ranges.map(([a, b]) => mean(energyArr, a, b));
  let rawMax = -Infinity;
  for (let i = 0; i < secE.length; i++) if (secE[i]! > rawMax) rawMax = secE[i]!;
  const drumDensity = perStem.drums!.map((f) => f.density);
  const sections: Section[] = ranges.map(([a, b], i) => {
    // When every section is silent, rawMax is 0; treat relative energy as 1
    // (no quieter/louder contrast), otherwise the 1e-12 floor would make erel 0
    // and invent intro/outro from "low energy".
    const erel = rawMax > 1e-12 ? secE[i]! / rawMax : 1;
    const othersRoles = (["other", "vocals"] as StemRole[]).filter((r) => perStem[r]);
    let othersActive: number | null = null;
    for (const r of othersRoles) {
      const s = share(r, a, b)!;
      if (othersActive === null || s > othersActive) othersActive = s;
    }
    const eSlope = totalSlope(energyArr, a, b);
    let outroSlope = eSlope;
    // A short trailing bar (audio after the last downbeat, shorter than 0.75 of the
    // median bar) is not evidence of an outro. Ignore it for the outro slope only.
    if (i === ranges.length - 1 && b - a >= 2) {
      const lastBarDur = barTimes[b]! - barTimes[b - 1]!;
      if (lastBarDur < 0.75 * barPeriod) outroSlope = totalSlope(energyArr, a, b - 1);
    }
    const ctx = {
      first: i === 0,
      last: i === ranges.length - 1,
      erel,
      isLoudest: ranges.length === 1 || secE[i] === rawMax,
      prev: i > 0 ? (rawMax > 1e-12 ? secE[i - 1]! / rawMax : 1) : null,
      next: i + 1 < ranges.length ? (rawMax > 1e-12 ? secE[i + 1]! / rawMax : 1) : null,
      eSlope,
      outroSlope,
      dSlope: totalSlope(drumDensity, a, b),
      drumsLevel: stemMean("drums", "level", a, b)!,
      drumsDensity: stemMean("drums", "density", a, b)!,
      drumsActive: share("drums", a, b)!,
      bassActive: share("bass", a, b),
      othersActive,
      mixActive: share("mix", a, b),
    };
    const lab = labelSection(ctx);
    return {
      index: i,
      label: lab.label,
      startTime: i === 0 ? 0 : barTimes[a]!,
      endTime: i === ranges.length - 1 ? duration : barTimes[b]!,
      startBar: a,
      endBar: b,
      confidence: lab.confidence,
      boundaryNovelty: a === 0 ? 0 : novelty[a]!,
      evidence: {
        energyRel: erel,
        energySlope: ctx.eSlope,
        densitySlope: ctx.dSlope,
        drumsLevel: ctx.drumsLevel,
        drumsActiveShare: ctx.drumsActive,
        bassActiveShare: ctx.bassActive,
        othersActiveShare: othersActive,
        prevEnergyRel: ctx.prev,
        nextEnergyRel: ctx.next,
        scores: lab.scores,
        rules: lab.rules,
      },
    };
  });
  if (!perStem.bass) warnings.push("NO_BASS_STEM");
  if (mixOnly) warnings.push("MIX_ONLY");
  else if (!perStem.other && !perStem.vocals) warnings.push(perStem.mix ? "OTHERS_FROM_MIX_ONLY" : "DRUMS_ONLY");
  if (result.downbeatConfidence < 0.1) warnings.push("DOWNBEAT_LOW_CONFIDENCE_PHRASE_GRID_UNCERTAIN");
  if (sections.length === 1) warnings.push("SINGLE_SECTION");
  return {
    version: STEM_SECTIONS_VERSION,
    status: "OK",
    warnings,
    error: null,
    duration,
    stemsUsed: reportedUsed,
    barCount: nb,
    bars,
    novelty,
    sections,
    params,
  };
}

export interface SceneSectionLink {
  sceneIndex: number;
  sectionIndex: number;
  /** True when the scene ends after its section's end (spans a section boundary). */
  crossesBoundary: boolean;
}

export interface ScenesWithSections {
  result: StemBeatSlicerResult;
  scenes: (SceneSegment & { sectionIndex: number })[];
  links: SceneSectionLink[];
  crossingCount: number;
}

/**
 * Fills sectionType (and adds sectionIndex) on copies of the scenes. The
 * section of a scene is the one containing its start time. Inputs are not mutated.
 */
export function applySectionsToScenes(result: StemBeatSlicerResult, sections: readonly Section[]): ScenesWithSections {
  const starts = sections.map((s) => s.startTime);
  const links: SceneSectionLink[] = [];
  const scenes = result.scenes.map((sc) => {
    const idx = Math.max(0, upperBound(starts, sc.startTime + 1e-9) - 1);
    const sec = sections[idx];
    const crosses = !!sec && sc.endTime > sec.endTime + 1e-6;
    links.push({ sceneIndex: sc.index, sectionIndex: sec ? idx : -1, crossesBoundary: crosses });
    return { ...sc, sectionType: sec ? sec.label : null, sectionIndex: sec ? idx : -1 };
  });
  return {
    result: { ...result, scenes: scenes.map(({ sectionIndex: _s, ...rest }) => rest) },
    scenes,
    links,
    crossingCount: links.filter((l) => l.crossesBoundary).length,
  };
}
