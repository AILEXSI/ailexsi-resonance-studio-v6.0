import { describe, expect, it } from "vitest";
import {
  applySectionsToScenes,
  barNovelty,
  chooseBoundaries,
  detectSections,
  labelSection,
  MAX_SECTION_BARS,
  UNKNOWN_BELOW,
  type SectionLabel,
  type StemAudio,
  type StemSectionsResult,
} from "../../src/ai-video/stemSections";
import { analyzeStemSamples, type BeatEvent, type SceneSegment, type StemBeatSlicerResult } from "../../src/ai-video/stemBeatSlicer";

// Synthetic, deterministic arrangements. These are unit tests only; the real
// stem run is documented in the PR (bass / synth / vocal stems of the real song are missing).

const SR = 22050;
const PICKUP = 0.25;

function lcg(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function addKick(out: Float32Array, t: number, amp: number): void {
  const s0 = Math.round(t * SR);
  for (let i = 0; i < 0.2 * SR && s0 + i < out.length; i++) {
    const tt = i / SR;
    out[s0 + i] += amp * Math.sin(2 * Math.PI * (50 + 100 * Math.exp(-tt * 30)) * tt) * Math.exp(-tt * 12);
  }
}

function addHat(out: Float32Array, t: number, amp: number, rnd: () => number): void {
  const s0 = Math.round(t * SR);
  let prev = 0;
  for (let i = 0; i < 0.03 * SR && s0 + i < out.length; i++) {
    const n = rnd() * 2 - 1;
    out[s0 + i] += amp * (n - prev) * Math.exp(-(i / SR) * 120); // differentiated noise = bright
    prev = n;
  }
}

function addNote(out: Float32Array, t: number, len: number, amp: number, freqs: number[]): void {
  const s0 = Math.round(t * SR);
  const n = Math.round(len * SR);
  for (let i = 0; i < n && s0 + i < out.length; i++) {
    const tt = i / SR;
    const env = Math.min(1, tt / 0.005) * Math.exp(-tt * 3);
    let v = 0;
    for (const f of freqs) v += Math.sin(2 * Math.PI * f * tt);
    out[s0 + i] += (amp * env * v) / freqs.length;
  }
}

type Part = "intro" | "buildup" | "breakdown" | "drop" | "outro";
const ARRANGEMENT: [Part, number][] = [
  ["intro", 8],
  ["buildup", 8],
  ["breakdown", 8],
  ["drop", 16],
  ["outro", 8],
];

interface Song {
  drums: StemAudio;
  bass: StemAudio;
  other: StemAudio;
  mix: StemAudio;
  result: StemBeatSlicerResult;
  bars: number;
  barSec: number;
}

function makeSong(bpm: number, arrangement: [Part, number][] = ARRANGEMENT, tail = 1): Song {
  const beat = 60 / bpm;
  const bars = arrangement.reduce((a, [, n]) => a + n, 0);
  const duration = PICKUP + bars * 4 * beat + tail;
  const len = Math.round(duration * SR);
  const drums = new Float32Array(len);
  const bass = new Float32Array(len);
  const other = new Float32Array(len);
  const rnd = lcg(bpm);
  const onsets: number[] = [];
  let bar = 0;
  for (const [part, n] of arrangement) {
    for (let k = 0; k < n; k++, bar++) {
      const p = n > 1 ? k / (n - 1) : 0;
      for (let b = 0; b < 4; b++) {
        const t = PICKUP + (bar * 4 + b) * beat;
        if (part === "intro") {
          if (b === 0) { addKick(drums, t, 0.3); onsets.push(t); }
          addNote(other, t, beat, 0.05, [220, 277, 330]);
        } else if (part === "buildup") {
          addKick(drums, t, 0.3 + 0.7 * p); onsets.push(t);
          if (k >= n / 2) { addHat(drums, t + beat / 2, 0.3 * p, rnd); onsets.push(t + beat / 2); }
          addNote(other, t, beat, 0.05 + 0.25 * p, [220, 277, 330]);
        } else if (part === "breakdown") {
          addNote(other, t, beat, 0.3, [220, 277, 330]);
        } else if (part === "drop") {
          addKick(drums, t, 1); onsets.push(t);
          addHat(drums, t + beat / 2, 0.4, rnd); onsets.push(t + beat / 2);
          addNote(bass, t, beat, 0.5, [55]);
          addNote(other, t, beat, 0.3, [220, 277, 330]);
        } else {
          const a = 1 - 0.9 * p;
          addKick(drums, t, a); onsets.push(t);
          addNote(other, t, beat, 0.3 * a, [220, 277, 330]);
        }
      }
    }
  }
  const mix = new Float32Array(len);
  for (let i = 0; i < len; i++) mix[i] = drums[i]! + bass[i]! + other[i]!;
  const beats: BeatEvent[] = [];
  for (let i = 0; PICKUP + i * beat < duration - 1e-9; i++) {
    beats.push({ index: i, time: PICKUP + i * beat, beatPosition: (i % 4) + 1, barIndex: Math.floor(i / 4), accent: 1 });
  }
  onsets.sort((a, b) => a - b);
  const scenes: SceneSegment[] = [];
  // Scenes of 2 bars from the first downbeat (pickup joins scene 0).
  const sceneBars = 2;
  for (let s = 0; s * sceneBars < bars; s++) {
    const st = s === 0 ? 0 : PICKUP + s * sceneBars * 4 * beat;
    const en = (s + 1) * sceneBars >= bars ? duration : PICKUP + (s + 1) * sceneBars * 4 * beat;
    scenes.push({
      index: s, startTime: st, endTime: en, duration: en - st, frameCount: 1, frameDuration: 1, frameResidual: 0, energy: 0.5,
      beatPosition: 1, barPosition: s * sceneBars, beatIndex: s * sceneBars * 4, startKind: s === 0 ? "start" : "downbeat", endKind: "downbeat", sectionType: null,
    });
  }
  const result: StemBeatSlicerResult = {
    version: "test", status: "OK", warnings: [], sampleRate: SR, duration, bpm, bpmConfidence: 1, bpmCandidates: [], beatPeriodSec: beat,
    beats, downbeats: beats.filter((b) => b.beatPosition === 1).map((b) => b.time), downbeatConfidence: 0.5, downbeatPhaseScores: [], barPhase: 0,
    localBpmRange: null, beatsPerBar: 4, onsets: onsets.map((t) => ({ time: t, strength: 1, salience: 1 })), scenes,
    profile: { id: "generic-24", label: "g", fps: 24, frameStep: 1, frameOffset: 0, minFrames: 1, maxFrames: 100000, assumption: "" },
    analysis: { hopSize: 110, frameSize: 512, frameRate: SR / 110, gridOnsetAgreement: 1 },
  };
  const a = (x: Float32Array): StemAudio => ({ samples: x, sampleRate: SR });
  return { drums: a(drums), bass: a(bass), other: a(other), mix: a(mix), result, bars, barSec: 4 * beat };
}

const labels = (r: StemSectionsResult) => r.sections.map((s) => s.label);
const startBars = (r: StemSectionsResult) => r.sections.map((s) => s.startBar);

/** Without contrast, intro/outro must not be assigned unless confidence stays below the gate. */
function expectNoEvidenceFreeIntroOutro(r: StemSectionsResult, name: string) {
  expect(r.sections, name).toHaveLength(1);
  expect(r.warnings, name).toContain("SINGLE_SECTION");
  const s = r.sections[0]!;
  const allowed = s.label === "unknown" || s.confidence < UNKNOWN_BELOW;
  expect(allowed, `${name}: ${s.label} @ ${s.confidence}`).toBe(true);
  // intro 1.0 on a flat input is the regression this guards against.
  expect(s.label === "intro" && s.confidence === 1, name).toBe(false);
}

function checkCoverage(r: StemSectionsResult) {
  expect(r.status).toBe("OK");
  expect(r.sections[0]!.startTime).toBe(0);
  expect(r.sections[r.sections.length - 1]!.endTime).toBe(r.duration);
  for (let i = 0; i < r.sections.length; i++) {
    const s = r.sections[i]!;
    expect(s.index).toBe(i);
    expect(s.endTime).toBeGreaterThan(s.startTime);
    expect(s.startTime).toBeGreaterThanOrEqual(0);
    expect(s.endTime).toBeLessThanOrEqual(r.duration);
    expect(s.endBar - s.startBar).toBeGreaterThanOrEqual(r.params.minSectionBars);
    expect(s.confidence).toBeGreaterThanOrEqual(0);
    expect(s.confidence).toBeLessThanOrEqual(1);
    expect(s.evidence.rules.length).toBeGreaterThan(0);
    if (i > 0) {
      expect(s.startTime).toBe(r.sections[i - 1]!.endTime);
      expect(s.startBar).toBe(r.sections[i - 1]!.endBar);
    }
  }
  expect(r.sections[r.sections.length - 1]!.endBar).toBe(r.barCount);
}

const EXPECTED: SectionLabel[] = ["intro", "buildup", "breakdown", "drop", "outro"];

describe("stemSections: synthetic arrangements", () => {
  for (const bpm of [128, 144]) {
    it(`${bpm} BPM drums + bass + synth: intro / buildup / breakdown / drop / outro on the phrase bars`, () => {
      const song = makeSong(bpm);
      const r = detectSections(song.result, { drums: song.drums, bass: song.bass, other: song.other });
      checkCoverage(r);
      expect(labels(r)).toEqual(EXPECTED);
      expect(startBars(r)).toEqual([0, 8, 16, 24, 40]);
      expect(r.stemsUsed).toEqual(["drums", "bass", "other"]);
      for (const s of r.sections) expect(s.confidence).toBeGreaterThanOrEqual(0.35);
      expect(r.sections[2]!.evidence.drumsActiveShare).toBe(0);
      expect(r.sections[2]!.evidence.othersActiveShare).toBe(1);
      expect(r.sections[3]!.evidence.bassActiveShare).toBe(1);
      expect(r.sections[1]!.startTime).toBeCloseTo(PICKUP + 8 * song.barSec, 9);
      expect(r.warnings).not.toContain("NO_BASS_STEM");
    });

    it(`${bpm} BPM drums + full mix: same structure, others taken from the mix`, () => {
      const song = makeSong(bpm);
      const r = detectSections(song.result, { drums: song.drums, mix: song.mix });
      checkCoverage(r);
      expect(labels(r)).toEqual(EXPECTED);
      expect(r.warnings).toContain("OTHERS_FROM_MIX_ONLY");
      expect(r.warnings).toContain("NO_BASS_STEM");
    });
  }

  it("drums only: breakdown still found from the missing drums, with reduced confidence and a DRUMS_ONLY warning", () => {
    const song = makeSong(128);
    const r = detectSections(song.result, { drums: song.drums });
    checkCoverage(r);
    expect(r.warnings).toContain("DRUMS_ONLY");
    const bd = r.sections.find((s) => s.label === "breakdown");
    expect(bd).toBeDefined();
    expect(bd!.startBar).toBe(16);
    expect(bd!.confidence).toBeLessThanOrEqual(0.6 + 1e-9);
    expect(bd!.evidence.rules.join(" ")).toContain("drums only");
    expect(r.sections[0]!.label).toBe("intro");
    expect(r.sections[r.sections.length - 1]!.label).toBe("outro");
  });

  it("missing bass stem leaves bassActiveShare null and the drop rule does not require bass", () => {
    const song = makeSong(144);
    const r = detectSections(song.result, { drums: song.drums, other: song.other });
    checkCoverage(r);
    expect(r.sections.every((s) => s.evidence.bassActiveShare === null)).toBe(true);
    expect(r.sections.some((s) => s.label === "drop")).toBe(true);
  });

  it("a flat arrangement has no boundaries and is one unknown or low confidence section", () => {
    const song = makeSong(128, [["drop", 32]]);
    const r = detectSections(song.result, { drums: song.drums, bass: song.bass, other: song.other });
    checkCoverage(r);
    expectNoEvidenceFreeIntroOutro(r, "drop-loop with 1 s tail");
  });

  it("silence, constant noise and a steady tone are not intro 1.0 (no contrast, no evidence)", () => {
    const song = makeSong(128, [["drop", 32]]);
    const n = song.drums.samples.length;
    const silent = new Float32Array(n);
    const tone = new Float32Array(n);
    for (let i = 0; i < n; i++) tone[i] = 0.2 * Math.sin((2 * Math.PI * 220 * i) / SR);
    const noise = new Float32Array(n);
    const rnd = lcg(7);
    for (let i = 0; i < n; i++) noise[i] = 0.2 * (rnd() * 2 - 1);
    const grid = { ...song.result, onsets: [] };
    for (const [name, samples] of [
      ["silence", silent],
      ["constant noise", noise],
      ["steady tone", tone],
    ] as const) {
      const r = detectSections(grid, { drums: { samples, sampleRate: SR } });
      checkCoverage(r);
      expectNoEvidenceFreeIntroOutro(r, name);
    }
  });

  it("min section length is respected for every option value", { timeout: 60_000 }, () => {
    const song = makeSong(128);
    for (const m of [2, 4, 8, 12, 16]) {
      const r = detectSections(song.result, { drums: song.drums, bass: song.bass, other: song.other }, { minSectionBars: m });
      checkCoverage(r);
      expect(r.params.minSectionBars).toBe(m);
    }
    // 48 bars plus the 1 s tail as bar 49: 49 < 2 * 25.
    const r25 = detectSections(song.result, { drums: song.drums }, { minSectionBars: 25 });
    expect(r25.barCount).toBe(49);
    expect(r25.status).toBe("TOO_SHORT");
  });

  it("is deterministic and does not mutate its inputs", { timeout: 60_000 }, () => {
    const song = makeSong(144);
    const before = JSON.stringify(song.result);
    const d0 = song.drums.samples.slice();
    const b0 = song.bass.samples.slice();
    const o0 = song.other.samples.slice();
    const m0 = song.mix.samples.slice();
    const a = detectSections(song.result, { drums: song.drums, bass: song.bass, other: song.other, mix: song.mix });
    const b = detectSections(structuredClone(song.result), {
      drums: { ...song.drums, samples: song.drums.samples.slice() },
      bass: { ...song.bass, samples: song.bass.samples.slice() },
      other: { ...song.other, samples: song.other.samples.slice() },
      mix: { ...song.mix, samples: song.mix.samples.slice() },
    });
    expect(a).toEqual(b);
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
    expect(JSON.stringify(song.result)).toBe(before);
    expect(song.drums.samples).toEqual(d0);
    expect(song.bass.samples).toEqual(b0);
    expect(song.other.samples).toEqual(o0);
    expect(song.mix.samples).toEqual(m0);
  });
});

describe("stemSections: scenes", () => {
  it("fills sectionType and sectionIndex on copies, counts boundary crossings, keeps the input untouched", () => {
    const song = makeSong(128);
    const r = detectSections(song.result, { drums: song.drums, bass: song.bass, other: song.other });
    const before = JSON.stringify(song.result);
    const ap = applySectionsToScenes(song.result, r.sections);
    expect(JSON.stringify(song.result)).toBe(before);
    expect(song.result.scenes.every((s) => s.sectionType === null)).toBe(true);
    expect(ap.result).not.toBe(song.result);
    expect(ap.result.scenes).toHaveLength(song.result.scenes.length);
    expect(ap.crossingCount).toBe(0); // 2 bar scenes on 8 bar phrases
    expect(ap.scenes.map((s) => s.sectionType)).toEqual([
      ...Array(4).fill("intro"), ...Array(4).fill("buildup"), ...Array(4).fill("breakdown"), ...Array(8).fill("drop"), ...Array(4).fill("outro"),
    ]);
    expect(ap.result.scenes[5]!.sectionType).toBe("buildup");
    expect("sectionIndex" in ap.result.scenes[5]!).toBe(false);
    expect(ap.scenes[5]!.sectionIndex).toBe(1);
  });

  it("a scene spanning a section boundary is reported as crossing", () => {
    const song = makeSong(128);
    const r = detectSections(song.result, { drums: song.drums, bass: song.bass, other: song.other });
    const res = structuredClone(song.result);
    // Merge scenes 3 and 4 (bars 6..10) across the boundary at bar 8.
    const a = res.scenes[3]!;
    const b = res.scenes[4]!;
    res.scenes.splice(3, 2, { ...a, endTime: b.endTime, duration: b.endTime - a.startTime });
    res.scenes.forEach((s, i) => (s.index = i));
    const ap = applySectionsToScenes(res, r.sections);
    expect(ap.crossingCount).toBe(1);
    expect(ap.links[3]).toEqual({ sceneIndex: 3, sectionIndex: 0, crossesBoundary: true });
  });
});

describe("stemSections: invalid and edge input", () => {
  const song = makeSong(128);
  const st = { drums: song.drums };
  it("invalid inputs fail closed with a status and an error text", () => {
    expect(detectSections(null as unknown as StemBeatSlicerResult, st).status).toBe("INVALID_INPUT");
    expect(detectSections({ ...song.result, status: "NO_RHYTHM" }, st).status).toBe("RESULT_NOT_OK");
    expect(detectSections(song.result, {} as unknown as { drums: StemAudio }).status).toBe("INVALID_INPUT");
    expect(detectSections(song.result, { drums: { samples: new Float32Array(10), sampleRate: 4000 } }).status).toBe("INVALID_INPUT");
    expect(detectSections(song.result, { drums: { samples: new Float32Array(10), sampleRate: 500000 } }).status).toBe("INVALID_INPUT");
    expect(detectSections(song.result, { drums: { samples: new Float32Array(0), sampleRate: SR } }).status).toBe("INVALID_INPUT");
    expect(detectSections(song.result, { drums: { samples: [] as unknown as Float32Array, sampleRate: SR } }).status).toBe("INVALID_INPUT");
    expect(detectSections(song.result, { drums: song.drums, bass: { samples: new Float32Array(SR), sampleRate: SR } }).status).toBe("INVALID_INPUT");
    const nan = song.drums.samples.slice();
    nan[100] = NaN;
    expect(detectSections(song.result, { drums: { samples: nan, sampleRate: SR } }).status).toBe("INVALID_INPUT");
    expect(detectSections({ ...song.result, duration: NaN }, st).status).toBe("INVALID_INPUT");
    expect(detectSections({ ...song.result, duration: 1300 }, st).status).toBe("INVALID_INPUT");
    expect(detectSections({ ...song.result, downbeats: [3, 2, 5] }, st).status).toBe("INVALID_INPUT");
    for (const m of [1, 65, 2.5, NaN]) expect(detectSections(song.result, st, { minSectionBars: m }).status).toBe("INVALID_INPUT");
    expect(detectSections(song.result, st, { relNovelty: 2 }).status).toBe("INVALID_INPUT");
    expect(detectSections(song.result, st, { minNovelty: -1 }).status).toBe("INVALID_INPUT");
    const r = detectSections(song.result, { drums: { samples: new Float32Array(10), sampleRate: 4000 } });
    expect(r.sections).toEqual([]);
    expect(r.error).toMatch(/drums/);
  });

  it("over long audio (above 1200 s) is rejected before any analysis", () => {
    const long = { samples: new Float32Array(8000 * 1201), sampleRate: 8000 };
    expect(detectSections(song.result, { drums: long }).status).toBe("INVALID_INPUT");
  });

  it("very short audio and too few downbeats", () => {
    const short = makeSong(128, [["drop", 6]], 0.5);
    const r = detectSections(short.result, { drums: short.drums });
    expect(r.status).toBe("TOO_SHORT");
    expect(r.sections).toEqual([]);
    expect(r.barCount).toBe(6);
    const nb = detectSections({ ...short.result, downbeats: [0.5] }, { drums: short.drums });
    expect(nb.status).toBe("NO_BARS");
  });

  it("silent drums produce no crash and no section outside the audio", () => {
    const silent = { samples: new Float32Array(song.drums.samples.length), sampleRate: SR };
    const r = detectSections({ ...song.result, onsets: [] }, { drums: silent });
    checkCoverage(r);
    for (const s of r.sections) expect(s.evidence.drumsActiveShare).toBe(0);
    expectNoEvidenceFreeIntroOutro(r, "silent drums on the song grid");
  });
});

describe("stemSections: hardening", () => {
  const gridResult = (duration: number, downbeats: number[]) => {
    const song = makeSong(128);
    return {
      ...song.result,
      duration,
      beats: [],
      downbeats,
      onsets: [],
      scenes: [],
    };
  };

  it("more than MAX_SECTION_BARS is INVALID_INPUT, exactly that many is accepted", { timeout: 60_000 }, () => {
    expect(MAX_SECTION_BARS).toBe(4096);
    const sr = 8000;
    const space = 0.001;
    const downOver = Array.from({ length: MAX_SECTION_BARS + 2 }, (_, i) => i * space);
    const durOver = downOver[downOver.length - 1]! + 0.0001;
    const drumsOver = { samples: new Float32Array(Math.round(durOver * sr)), sampleRate: sr };
    const over = detectSections(gridResult(durOver, downOver), { drums: drumsOver });
    expect(over.status).toBe("INVALID_INPUT");
    expect(over.error).toMatch(/MAX_SECTION_BARS/);
    expect(over.barCount).toBeGreaterThan(MAX_SECTION_BARS);
    expect(over.sections).toEqual([]);

    const downOk = Array.from({ length: MAX_SECTION_BARS + 1 }, (_, i) => i * space);
    const durOk = downOk[downOk.length - 1]! + 0.0001; // leftover 0.0001 < 0.5 * 0.001, no extra bar
    const drumsOk = { samples: new Float32Array(Math.round(durOk * sr)), sampleRate: sr };
    const ok = detectSections(gridResult(durOk, downOk), { drums: drumsOk }, { minSectionBars: 2 });
    expect(ok.status).toBe("OK");
    expect(ok.barCount).toBe(MAX_SECTION_BARS);
  });

  it("filters non finite beat times and sorts before counting", () => {
    const song = makeSong(128);
    // Fallback 99 would change onset density if non finite or unsorted times were counted as 0.
    const base = { ...song.result, beatsPerBar: 99 };
    const stems = { drums: song.drums, bass: song.bass, other: song.other };
    const clean = detectSections(base, stems);
    const ghost = { index: -1, time: 0, beatPosition: 1, barIndex: 0, accent: 1 };
    const dirtyBeats = [
      null,
      undefined,
      { ...ghost, time: Number.NaN },
      { ...ghost, time: Number.POSITIVE_INFINITY },
      { ...ghost, time: Number.NEGATIVE_INFINITY },
      ...song.result.beats.slice().reverse(),
    ];
    const dirty = detectSections({ ...base, beats: dirtyBeats as typeof song.result.beats }, stems);
    expect(dirty.status).toBe("OK");
    expect(labels(dirty)).toEqual(labels(clean));
    expect(startBars(dirty)).toEqual(startBars(clean));
    expect(dirty.bars.map((b) => b.stems.drums!.density)).toEqual(clean.bars.map((b) => b.stems.drums!.density));
    expect(JSON.stringify(dirty.sections.map((s) => [s.label, s.startBar, s.endBar, s.confidence]))).toBe(
      JSON.stringify(clean.sections.map((s) => [s.label, s.startBar, s.endBar, s.confidence])),
    );
  });

  it("exactly at the 0.35 threshold keeps the label, just below becomes unknown", () => {
    expect(UNKNOWN_BELOW).toBe(0.35);
    const base = {
      first: false,
      last: true,
      isLoudest: true,
      prev: 1 as number | null,
      next: null as number | null,
      eSlope: 0,
      dSlope: 0,
      drumsLevel: 1,
      drumsDensity: 1,
      drumsActive: 0,
      bassActive: null as number | null,
      othersActive: null as number | null,
      mixActive: null as number | null,
      erel: 1,
    };
    // The energy term (0.8 - erel) / 0.4 is not bit exact at 0.35. The slope
    // term -slope / 0.3 with literal 0.35 is exactly 0.35.
    const at = labelSection({ ...base, outroSlope: -0.35 * 0.3 });
    expect(at.confidence).toBe(0.35);
    expect(at.label).toBe("outro");
    const below = labelSection({ ...base, outroSlope: -(0.35 - 1e-12) * 0.3 });
    expect(below.confidence).toBeLessThan(0.35);
    expect(below.label).toBe("unknown");
  });

  it("duplicate beat times (exact or within 1e-9 s) do not change density", () => {
    const song = makeSong(128);
    const base = { ...song.result, beatsPerBar: 99 };
    const stems = { drums: song.drums, bass: song.bass, other: song.other };
    const clean = detectSections(base, stems);
    const extras = song.result.beats.flatMap((b) => [b, { ...b }, { ...b, time: b.time + 1e-12 }]);
    const dup = detectSections({ ...base, beats: extras }, stems);
    expect(dup.status).toBe("OK");
    expect(dup.bars.map((b) => b.stems.drums!.density)).toEqual(clean.bars.map((b) => b.stems.drums!.density));
    expect(labels(dup)).toEqual(labels(clean));
    expect(startBars(dup)).toEqual(startBars(clean));
  });
});

describe("stemSections: helpers", () => {
  it("barNovelty is zero on constant features and peaks at a step", () => {
    const flat = Array.from({ length: 20 }, () => [0.5, 0.5]);
    expect(barNovelty(flat).every((v) => v === 0)).toBe(true);
    const step = Array.from({ length: 20 }, (_, i) => (i < 10 ? [0, 0] : [1, 1]));
    const nov = barNovelty(step);
    const max = Math.max(...nov);
    expect(nov.indexOf(max)).toBe(10);
  });

  it("chooseBoundaries keeps the min distance, prefers phrase bars and breaks ties on the lower bar", () => {
    const nov = new Array(40).fill(0);
    nov[8] = 0.5;
    nov[9] = 0.52; // stronger but off phrase: 0.52 * 0.6 < 0.5
    nov[20] = 0.4;
    nov[24] = 0.4;
    // 24 is an 8 bar phrase (0.4) and beats 20 (0.4 * 0.9); 20 is then too close to 24.
    expect(chooseBoundaries(nov, 8, 0.08, 0.3)).toEqual([0, 8, 24]);
    const tie = new Array(40).fill(0);
    tie[16] = 0.5;
    tie[20] = 0.5 / 0.9; // same score as 16 after phrase weight 0.9: lower bar wins, 20 too close
    expect(chooseBoundaries(tie, 8, 0.08, 0.3)).toEqual([0, 16]);
    expect(chooseBoundaries(new Array(40).fill(0), 8, 0.08, 0.3)).toEqual([0]);
  });
});

describe("stemSections: end to end with the real slicer", () => {
  it("slicer result of the synthetic drum stem maps into sections that cover the audio", () => {
    const song = makeSong(128, [["drop", 8], ["buildup", 8], ["drop", 16], ["outro", 8]]);
    const r = analyzeStemSamples(song.drums.samples, SR, { modelProfile: "generic-24" });
    expect(r.status).toBe("OK");
    const s = detectSections(r, { drums: song.drums, bass: song.bass, other: song.other });
    checkCoverage(s);
    const ap = applySectionsToScenes(r, s.sections);
    expect(ap.result.scenes.every((x) => x.sectionType !== null)).toBe(true);
  });
});

describe("stemSections: finished song without stems (mix only, drums ?? mix)", () => {
  const FIVE_PLUS_UNKNOWN: SectionLabel[] = ["intro", "buildup", "breakdown", "drop", "outro", "unknown"];

  it("{ mix } alone is OK: stemsUsed [mix], MIX_ONLY, no DRUMS_ONLY / OTHERS_FROM_MIX_ONLY, five labels only", () => {
    const song = makeSong(128);
    const r = detectSections(song.result, { mix: song.mix });
    checkCoverage(r);
    expect(r.stemsUsed).toEqual(["mix"]);
    expect(r.warnings).toContain("MIX_ONLY");
    expect(r.warnings).toContain("NO_BASS_STEM");
    expect(r.warnings).not.toContain("DRUMS_ONLY");
    expect(r.warnings).not.toContain("OTHERS_FROM_MIX_ONLY");
    expect(r.sections.length).toBeGreaterThanOrEqual(2);
    for (const s of r.sections) expect(FIVE_PLUS_UNKNOWN).toContain(s.label);
    expect(r.sections[0]!.label).toBe("intro");
    expect(r.sections[r.sections.length - 1]!.label).toBe("outro");
  });

  it("{ mix } gives exactly the sections of the same audio passed as drums (documented default path)", () => {
    const song = makeSong(144);
    const a = detectSections(song.result, { mix: song.mix });
    const b = detectSections(song.result, { drums: song.mix });
    expect(JSON.stringify(a.sections)).toBe(JSON.stringify(b.sections));
    expect(JSON.stringify(a.bars)).toBe(JSON.stringify(b.bars));
    expect(a.barCount).toBe(b.barCount);
  });

  it("stems stay additive without drums: { mix, bass, other } is OK and lists all three", () => {
    const song = makeSong(128);
    const r = detectSections(song.result, { mix: song.mix, bass: song.bass, other: song.other });
    checkCoverage(r);
    expect(r.stemsUsed).toEqual(["mix", "bass", "other"]);
    expect(r.warnings).toContain("MIX_ONLY");
    expect(r.warnings).not.toContain("NO_BASS_STEM");
  });

  it("drums preferred: with { drums, mix } the drums drive the slot and the old warnings stay", () => {
    const song = makeSong(128);
    const r = detectSections(song.result, { drums: song.drums, mix: song.mix });
    expect(r.stemsUsed).toEqual(["drums", "mix"]);
    expect(r.warnings).not.toContain("MIX_ONLY");
    expect(r.warnings).toContain("OTHERS_FROM_MIX_ONLY");
  });

  it("drums only keeps its behaviour (DRUMS_ONLY, stemsUsed [drums])", () => {
    const song = makeSong(128);
    const r = detectSections(song.result, { drums: song.drums });
    expect(r.stemsUsed).toEqual(["drums"]);
    expect(r.warnings).toContain("DRUMS_ONLY");
    expect(r.warnings).not.toContain("MIX_ONLY");
  });

  it("fails closed: no drums and no mix, invalid mix, invalid drums with a valid mix (no silent fallback)", () => {
    const song = makeSong(128);
    const none = detectSections(song.result, { bass: song.bass } as unknown as { drums: StemAudio });
    expect(none.status).toBe("INVALID_INPUT");
    expect(none.error).toContain("mix");
    expect(detectSections(song.result, {} as unknown as { drums: StemAudio }).status).toBe("INVALID_INPUT");
    expect(detectSections(song.result, { drums: undefined, mix: undefined }).status).toBe("INVALID_INPUT");
    expect(detectSections(song.result, { mix: { samples: new Float32Array(10), sampleRate: 4000 } }).status).toBe("INVALID_INPUT");
    expect(detectSections(song.result, { mix: { samples: new Float32Array(0), sampleRate: SR } }).status).toBe("INVALID_INPUT");
    const bad = detectSections(song.result, { drums: { samples: new Float32Array(0), sampleRate: SR }, mix: song.mix });
    expect(bad.status).toBe("INVALID_INPUT");
    expect(bad.stemsUsed).toEqual([]);
    const nan = song.mix.samples.slice();
    nan[100] = NaN;
    const nanR = detectSections(song.result, { mix: { samples: nan, sampleRate: SR } });
    expect(nanR.status).toBe("INVALID_INPUT");
    expect(nanR.error).toContain("mix");
    const short = detectSections(song.result, { mix: { samples: new Float32Array(SR), sampleRate: SR } });
    expect(short.status).toBe("INVALID_INPUT");
    expect(short.error).toContain("mix stem length");
  });

  it("does not mutate the mix input", { timeout: 60_000 }, () => {
    const song = makeSong(128);
    const copy = song.mix.samples.slice();
    detectSections(song.result, { mix: song.mix, bass: song.bass });
    let same = song.mix.samples.length === copy.length;
    for (let i = 0; same && i < copy.length; i++) if (song.mix.samples[i] !== copy[i]) same = false;
    expect(same).toBe(true);
  });

  it("mix only works end to end with the real slicer (BPM, downbeats, sections, scenes link)", () => {
    const song = makeSong(128, [["drop", 8], ["buildup", 8], ["drop", 16], ["outro", 8]]);
    const r = analyzeStemSamples(song.mix.samples, SR, { modelProfile: "generic-24" });
    expect(r.status).toBe("OK");
    const s = detectSections(r, { mix: song.mix });
    checkCoverage(s);
    expect(s.stemsUsed).toEqual(["mix"]);
    expect(applySectionsToScenes(r, s.sections).result.scenes.every((x) => x.sectionType !== null)).toBe(true);
  });
});
