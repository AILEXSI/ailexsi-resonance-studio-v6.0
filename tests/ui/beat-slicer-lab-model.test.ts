import { describe, expect, it } from "vitest";
import {
  CLICK_FREQ_HZ,
  CLICK_LENGTH_SEC,
  DEFAULT_BASS_OFFSET_MS,
  DEFAULT_LAB_PROFILE,
  LAB_PLAN_FPS,
  LAB_PROFILES,
  MAX_BASS_OFFSET_MS,
  barLabel,
  buildClickEvents,
  buildDisplayMarkers,
  buildSceneRows,
  computeWaveformPeaks,
  createAnalysisCache,
  formatTime,
  MAX_DURATION_SEC,
  MAX_STEM_FILE_BYTES,
  MAX_STEMS,
  STEM_FILE_TOO_LARGE_MESSAGE,
  STEM_TOO_LONG_MESSAGE,
  STEM_TOO_MANY_MESSAGE,
  assertStemDuration,
  analysisCopyReservedBytes,
  assertStemFileSize,
  deriveSectionsAndPlan,
  roleForImport,
  MAX_DECODED_BYTES_TOTAL,
  durationOfBuffer,
  guessStemRole,
  resultMatchesSource,
  isLabProfile,
  markerShiftSec,
  planStemImport,
  rangeInView,
  runLabPipeline,
  scheduleClicks,
  shiftTime,
  synthClick,
  validateStems,
  viewWindow,
  type DisplayMarkers,
  type LabStem,
} from "../../src/ui/beat-slicer-lab/labModel";
import { analyzeStemBuffer } from "../../src/ai-video/stemBeatSlicer";
import { labKickBuffer } from "./beat-slicer-lab-signal";

const kick = labKickBuffer(120, 24, 0.5);
const wan = runLabPipeline(kick, "wan-2.1");
const ltx = runLabPipeline(kick, "ltx-video");

function stem(p: Partial<LabStem>): LabStem {
  return { id: "s", name: "x.wav", role: "other", status: "ready", buffer: kick, error: null, inMix: false, ...p };
}

describe("labModel: stem roles", () => {
  it("guesses roles from file names", () => {
    expect(guessStemRole("Song (Drums).mp3")).toBe("drums");
    expect(guessStemRole("kick_loop.wav")).toBe("drums");
    expect(guessStemRole("Song (Bass).wav")).toBe("bass");
    expect(guessStemRole("Song (Vocals).wav")).toBe("vocals");
    expect(guessStemRole("Song (Instrumental).wav")).toBe("music");
    expect(guessStemRole("track.wav")).toBe("mix");
    expect(guessStemRole("PERCEPTION II (Other).wav")).toBe("other");
  });

  it("needs one decoded source: exactly one drums stem, or else one song (mix)", () => {
    expect(validateStems([]).code).toBe("NO_STEMS");
    const noDrums = validateStems([stem({ id: "a", role: "bass" }), stem({ id: "b", role: "vocals" })]);
    expect(noDrums.ok).toBe(false);
    expect(noDrums.code).toBe("NO_SOURCE");
    expect(noDrums.message).toContain("Kein Song und kein Drums Stem");
    expect(validateStems([stem({ id: "a", role: "drums" }), stem({ id: "b", role: "drums" })]).code).toBe("MULTIPLE_DRUMS");
    expect(validateStems([stem({ id: "a", role: "drums", status: "decoding", buffer: null })]).code).toBe("DRUMS_NOT_READY");
    const err = validateStems([stem({ id: "a", role: "drums", status: "error", buffer: null, error: "kaputt" })]);
    expect(err.code).toBe("DRUMS_NOT_READY");
    expect(err.message).toContain("kaputt");
    const ok = validateStems([stem({ id: "a", role: "bass" }), stem({ id: "d", role: "drums" })]);
    expect(ok.ok).toBe(true);
    expect(ok.drums?.id).toBe("d");
  });
});

describe("labModel: role keywords are whole words (separators: _ - . digits and other non-letters)", () => {
  const cases: [string, ReturnType<typeof guessStemRole>][] = [
    // QA examples (H2): substring hits must not fire; whole words must.
    ["Mother.mp3", "mix"],
    ["Another Day.mp3", "mix"],
    ["Brother.wav", "mix"],
    ["Melody.mp3", "mix"],
    ["Kickstarter.mp3", "mix"],
    ["Beat It.mp3", "drums"], // "beat" is a whole word, same rule as Beat-01
    ["Voice of Reason.mp3", "vocals"], // "voice" is a whole word, same rule as Beat It
    // Intended stem names, including separators.
    ["perc_loop.wav", "drums"],
    ["Beat-01.wav", "drums"],
    ["beat01.wav", "drums"],
    ["Beats.wav", "drums"],
    ["Percussion.wav", "drums"],
    ["kick_02.wav", "drums"],
    ["vocals.wav", "vocals"],
    ["Song (Vocals).wav", "vocals"],
    ["Song (Drums).mp3", "drums"],
    ["Song (Bass).wav", "bass"],
    ["Song (Instrumental).wav", "music"],
    ["Song (Perc).wav", "drums"],
    ["Song_beat.wav", "drums"],
    ["PERCEPTION II (Other).wav", "other"],
    ["PERCEPTION II (Drums).wav", "drums"],
    ["PERCEPTION II.mp3", "mix"],
    ["stem-test-from-martin-2026-11-28.mp3", "mix"],
    ["heartbeat.wav", "mix"],
    ["upbeat.mp3", "mix"],
    ["beatbox.wav", "mix"],
    ["The Voice.mp3", "vocals"],
    // H3: Unicode letters are part of the word, not separators.
    ["Äbeat.mp3", "mix"],
    ["beatÜ.mp3", "mix"],
    ["Überbeat.mp3", "mix"],
    ["Gesang.wav", "vocals"],
    ["Gesang", "vocals"],
    ["Kick_01.wav", "drums"],
    // N1 (by design): no separator between Song and Drums.
    ["SongDrums.wav", "mix"],
    ["Song_Drums.wav", "drums"],
  ];
  it.each(cases)("%s -> %s", (name, role) => {
    expect(guessStemRole(name)).toBe(role);
  });

  it("resultMatchesSource is true only for the same non-empty stem id", () => {
    expect(resultMatchesSource("stem-1", "stem-1")).toBe(true);
    expect(resultMatchesSource("stem-1", "stem-2")).toBe(false);
    expect(resultMatchesSource(null, "stem-1")).toBe(false);
    expect(resultMatchesSource("stem-1", null)).toBe(false);
    expect(resultMatchesSource("", "")).toBe(false);
    expect(resultMatchesSource(undefined, undefined)).toBe(false);
  });
});

describe("labModel: song without stems (mix) is the default source", () => {
  it("a name without stem keywords is a song; a second song becomes other; stem keywords keep their role", () => {
    expect(guessStemRole("stem-test-from-martin-2026-11-28.mp3")).toBe("mix");
    expect(roleForImport("PERCEPTION II.mp3", [])).toBe("mix");
    expect(guessStemRole("PERCEPTION II (Drums).wav")).toBe("drums");
    expect(guessStemRole("Song (Perc).wav")).toBe("drums");
    expect(guessStemRole("Song_beat.wav")).toBe("drums");
    expect(guessStemRole("beats.wav")).toBe("drums");
    expect(guessStemRole("percussion.wav")).toBe("drums");
    expect(guessStemRole("heartbeat.wav")).toBe("mix");
    expect(roleForImport("Other.mp3", ["mix"])).toBe("other");
    expect(roleForImport("Second Song.mp3", ["mix"])).toBe("other");
    expect(roleForImport("Second Song.mp3", ["drums"])).toBe("mix");
    expect(roleForImport("Song (Drums).mp3", ["mix"])).toBe("drums");
    expect(roleForImport("Song (Bass).mp3", ["mix"])).toBe("bass");
  });

  it("a single ready song is enough: source is the mix, Analyze is allowed", () => {
    const v = validateStems([stem({ id: "m", role: "mix" })]);
    expect(v.ok).toBe(true);
    expect(v.code).toBe("OK");
    expect(v.sourceKind).toBe("mix");
    expect(v.source?.id).toBe("m");
    expect(v.drums).toBeNull();
    expect(v.message).toContain("ohne Stems");
  });

  it("drums preferred: with drums and a song, the slicer source is the drums stem", () => {
    const v = validateStems([stem({ id: "m", role: "mix" }), stem({ id: "b", role: "bass" }), stem({ id: "d", role: "drums" })]);
    expect(v.ok).toBe(true);
    expect(v.sourceKind).toBe("drums");
    expect(v.source?.id).toBe("d");
    expect(v.drums?.id).toBe("d");
  });

  it("fail closed: drums still decoding or failed never falls back to the song; song states; more than one song", () => {
    const decodingDrums = validateStems([stem({ id: "m", role: "mix" }), stem({ id: "d", role: "drums", status: "decoding", buffer: null })]);
    expect(decodingDrums.ok).toBe(false);
    expect(decodingDrums.code).toBe("DRUMS_NOT_READY");
    expect(decodingDrums.source).toBeNull();
    expect(validateStems([stem({ id: "m", role: "mix" }), stem({ id: "d", role: "drums", status: "error", buffer: null, error: "kaputt" })]).code).toBe(
      "DRUMS_NOT_READY",
    );
    expect(validateStems([stem({ id: "m", role: "mix", status: "decoding", buffer: null })]).code).toBe("MIX_NOT_READY");
    const err = validateStems([stem({ id: "m", role: "mix", status: "error", buffer: null, error: "kaputt" })]);
    expect(err.code).toBe("MIX_NOT_READY");
    expect(err.message).toContain("kaputt");
    expect(validateStems([stem({ id: "a", role: "mix" }), stem({ id: "b", role: "mix" })]).code).toBe("MULTIPLE_MIX");
    expect(validateStems([stem({ id: "a", role: "bass" }), stem({ id: "b", role: "other" })]).code).toBe("NO_SOURCE");
  });
});

describe("labModel: sections and Frame Engine plan after the analysis", () => {
  const long = labKickBuffer(120, 64, 0.5); // 32 bars at 120 BPM
  const longResult = runLabPipeline(long, "wan-2.1");

  it("song (mix) source: sections OK, stemsUsed [mix], MIX_ONLY, adapter scene count equals the slicer scene count", () => {
    const d = deriveSectionsAndPlan(longResult, { kind: "mix", buffer: long });
    expect(d.sourceKind).toBe("mix");
    expect(d.sections?.status).toBe("OK");
    expect(d.sections?.stemsUsed).toEqual(["mix"]);
    expect(d.sections?.warnings).toContain("MIX_ONLY");
    expect(d.sectionRows.length).toBeGreaterThanOrEqual(1);
    expect(d.sectionsNote).toBeNull();
    for (const sec of d.sectionRows) expect(["intro", "buildup", "breakdown", "drop", "outro", "unknown"]).toContain(sec.label);
    expect(d.frameSceneCount).toBe(longResult.scenes.length);
    expect(d.frameNote).toBeNull();
    expect(LAB_PLAN_FPS).toBe(24);
    expect(analysisCopyReservedBytes()).toBe(0);
  });

  it("drums source: sections use the drums slot (stemsUsed [drums])", () => {
    const d = deriveSectionsAndPlan(longResult, { kind: "drums", buffer: long });
    expect(d.sections?.status).toBe("OK");
    expect(d.sections?.stemsUsed).toEqual(["drums"]);
    expect(d.sections?.warnings).not.toContain("MIX_ONLY");
  });

  it("source and sections are identical for the same audio (mix as default path equals drums slot)", () => {
    const a = deriveSectionsAndPlan(longResult, { kind: "mix", buffer: long });
    const b = deriveSectionsAndPlan(longResult, { kind: "drums", buffer: long });
    expect(JSON.stringify(a.sectionRows)).toBe(JSON.stringify(b.sectionRows));
  });

  it("a piece that is too short gives a German note instead of sections, the plan still works", () => {
    const d = deriveSectionsAndPlan(wan, { kind: "mix", buffer: kick });
    expect(d.sectionRows).toEqual([]);
    expect(d.sectionsNote).toContain("Keine Abschnitte");
    expect(d.frameSceneCount).toBe(wan.scenes.length);
  });

  it("fail closed: not OK result, wrong length audio, exceeded budget; reservation always released", () => {
    const bad = { ...longResult, status: "NO_BEATS" } as unknown as typeof longResult;
    const n = deriveSectionsAndPlan(bad, { kind: "mix", buffer: long });
    expect(n.sections).toBeNull();
    expect(n.sectionsNote).toContain("Analyse nicht OK");
    expect(n.frameSceneCount).toBeNull();
    expect(n.frameNote).toContain("nicht moeglich");
    const w = deriveSectionsAndPlan(longResult, { kind: "mix", buffer: kick });
    expect(w.sections?.status).toBe("INVALID_INPUT");
    expect(w.sectionsNote).toContain("Audio ungueltig");
    const over = deriveSectionsAndPlan(longResult, { kind: "mix", buffer: long }, MAX_DECODED_BYTES_TOTAL);
    expect(over.sections).toBeNull();
    expect(over.sectionsNote).toContain("Abschnitte nicht berechnet");
    expect(over.frameSceneCount).toBe(longResult.scenes.length);
    expect(analysisCopyReservedBytes()).toBe(0);
  });
});

describe("labModel: profiles", () => {
  it("labels Wan and LTX as assumptions and knows the default", () => {
    expect(isLabProfile(DEFAULT_LAB_PROFILE)).toBe(true);
    for (const p of LAB_PROFILES) {
      if (p.id.startsWith("wan") || p.id.startsWith("ltx")) {
        expect(p.assumption).toBe(true);
        expect(p.label).toContain("Annahme");
      }
    }
    expect(isLabProfile("comfy-real")).toBe(false);
  });

  it("profile switch changes only the scene plan, not beats or BPM", () => {
    expect(wan.status).toBe("OK");
    expect(ltx.status).toBe("OK");
    expect(wan.profile.id).toBe("wan-2.1");
    expect(ltx.profile.id).toBe("ltx-video");
    expect(ltx.bpm).toBe(wan.bpm);
    expect(ltx.beats).toEqual(wan.beats);
    expect(ltx.downbeats).toEqual(wan.downbeats);
    for (const s of wan.scenes) expect((s.frameCount - 1) % 4).toBe(0);
    for (const s of ltx.scenes) expect((s.frameCount - 1) % 8).toBe(0);
  });

  it("pipeline equals the unchanged slicer API", () => {
    expect(JSON.stringify(runLabPipeline(kick, "ltx-video"))).toBe(JSON.stringify(analyzeStemBuffer(kick, { modelProfile: "ltx-video" })));
  });

  it("analysis cache is keyed by stem and profile", () => {
    const c = createAnalysisCache();
    c.set("a", "wan-2.1", wan);
    c.set("a", "ltx-video", ltx);
    expect(c.get("a", "wan-2.1")).toBe(wan);
    expect(c.get("a", "ltx-video")).toBe(ltx);
    expect(c.get("b", "wan-2.1")).toBeUndefined();
    expect(c.size()).toBe(2);
    c.clear();
    expect(c.size()).toBe(0);
  });
});

describe("labModel: marker shift", () => {
  it("shift is zero for transient and the configured offset for bass body", () => {
    expect(DEFAULT_BASS_OFFSET_MS).toBe(54);
    expect(markerShiftSec("transient", 54)).toBe(0);
    expect(markerShiftSec("bass", 54)).toBeCloseTo(0.054, 12);
    expect(markerShiftSec("bass", 10)).toBeCloseTo(0.01, 12);
    expect(markerShiftSec("bass", 10_000)).toBeCloseTo(MAX_BASS_OFFSET_MS / 1000, 12);
    expect(markerShiftSec("bass", Number.NaN)).toBe(0);
    expect(shiftTime(1, 0.054, 10)).toBeCloseTo(1.054, 12);
    expect(shiftTime(9.99, 0.054, 10)).toBe(10);
    expect(shiftTime(0.01, -0.054, 10)).toBe(0);
  });

  it("shifts beats, downbeats, cuts and bar 1 without mutating the result", () => {
    const before = JSON.stringify(wan);
    const t = buildDisplayMarkers(wan, "transient", 54);
    const b = buildDisplayMarkers(wan, "bass", 54);
    expect(JSON.stringify(wan)).toBe(before);
    expect(t.beats.length).toBe(wan.beats.length);
    expect(t.cuts.length).toBe(wan.scenes.length - 1);
    for (let i = 0; i < t.beats.length; i++) {
      expect(t.beats[i].time).toBe(wan.beats[i].time);
      expect(b.beats[i].analysisTime).toBe(wan.beats[i].time);
      expect(b.beats[i].time).toBeCloseTo(Math.min(wan.duration, wan.beats[i].time + 0.054), 12);
    }
    for (let i = 0; i < t.cuts.length; i++) {
      expect(t.cuts[i].time).toBe(wan.scenes[i + 1].startTime);
      expect(b.cuts[i].time).toBeCloseTo(Math.min(wan.duration, wan.scenes[i + 1].startTime + 0.054), 12);
    }
    expect(t.bar1).not.toBeNull();
    const firstBar = wan.beats.find((x) => x.beatPosition === 1 && x.barIndex === 0)!;
    expect(t.bar1!.time).toBe(firstBar.time);
    expect(b.bar1!.time).toBeCloseTo(firstBar.time + 0.054, 12);
    expect(t.beats.filter((x) => x.isDownbeat).length).toBe(wan.downbeats.length);
  });

  it("rangeInView finds the visible slice", () => {
    expect(rangeInView([0, 1, 2, 3, 4], 1, 3)).toEqual([1, 4]);
    expect(rangeInView([0, 1, 2], 5, 6)).toEqual([3, 3]);
  });
});

describe("labModel: scene list", () => {
  it("one row per scene with frames, residual, energy and bar position", () => {
    const rows = buildSceneRows(wan, "transient", 54);
    expect(rows.length).toBe(wan.scenes.length);
    for (const [i, r] of rows.entries()) {
      const s = wan.scenes[i];
      expect(r.index).toBe(i);
      expect(r.startTime).toBe(s.startTime);
      expect(r.endTime).toBe(s.endTime);
      expect(r.duration).toBe(s.duration);
      expect(r.frameCount).toBe(s.frameCount);
      expect(r.frameResidual).toBe(s.frameResidual);
      expect(r.energy).toBe(s.energy);
      expect(r.barLabel).toBe(barLabel(s.barPosition, s.beatPosition));
      expect(r.displayStart).toBe(i === 0 ? 0 : s.startTime);
    }
    const shifted = buildSceneRows(wan, "bass", 54);
    expect(shifted[0].displayStart).toBe(0);
    expect(shifted[1].displayStart).toBeCloseTo(wan.scenes[1].startTime + 0.054, 12);
    expect(shifted[1].startTime).toBe(wan.scenes[1].startTime);
  });

  it("bar labels are 1 based and German", () => {
    expect(barLabel(0, 1)).toBe("Takt 1, Schlag 1");
    expect(barLabel(4, 3)).toBe("Takt 5, Schlag 3");
    expect(barLabel(-1, 4)).toBe("Auftakt, Schlag 4");
    expect(barLabel(null, null)).toBe("kein Beat");
  });
});

describe("labModel: clicks", () => {
  const markers: DisplayMarkers = {
    shiftSec: 0,
    beats: [
      { time: 1, analysisTime: 1, beatPosition: 1, barIndex: 0, isDownbeat: true },
      { time: 1.5, analysisTime: 1.5, beatPosition: 2, barIndex: 0, isDownbeat: false },
      { time: 3, analysisTime: 3, beatPosition: 1, barIndex: 1, isDownbeat: true },
    ],
    beatTimes: [1, 1.5, 3],
    cuts: [
      { time: 3.0004, analysisTime: 3.0004, sceneIndex: 1 },
      { time: 4, analysisTime: 4, sceneIndex: 2 },
    ],
    bar1: { time: 1, analysisTime: 1 },
  };

  it("separate toggles for cuts and downbeats, coincident clicks merged", () => {
    expect(buildClickEvents(markers, { cuts: false, downbeats: false })).toEqual([]);
    expect(buildClickEvents(markers, { cuts: true, downbeats: false })).toEqual([
      { time: 3.0004, kind: "cut" },
      { time: 4, kind: "cut" },
    ]);
    expect(buildClickEvents(markers, { cuts: false, downbeats: true })).toEqual([
      { time: 1, kind: "downbeat" },
      { time: 3, kind: "downbeat" },
    ]);
    expect(buildClickEvents(markers, { cuts: true, downbeats: true })).toEqual([
      { time: 1, kind: "downbeat" },
      { time: 3, kind: "downbeat" },
      { time: 4, kind: "cut" },
    ]);
  });

  it("schedules clicks at ctxStart + (t - playFrom), skipping earlier ones", () => {
    const ev = buildClickEvents(markers, { cuts: true, downbeats: true });
    const s = scheduleClicks(ev, 2, 10);
    expect(s.map((x) => x.kind)).toEqual(["downbeat", "cut"]);
    expect(s[0].when).toBeCloseTo(11, 12);
    expect(s[1].when).toBeCloseTo(12, 12);
    expect(s[0].trackTime).toBe(3);
    expect(scheduleClicks(ev, 0, 5).map((x) => x.when)).toEqual([6, 8, 9]);
    expect(scheduleClicks(ev, 4, 0).map((x) => x.when)).toEqual([0]);
    expect(scheduleClicks(ev, 4.1, 0)).toEqual([]);
  });

  it("bass mode moves click times by the offset", () => {
    const b = buildDisplayMarkers(wan, "bass", 54);
    const t = buildDisplayMarkers(wan, "transient", 54);
    const cb = buildClickEvents(b, { cuts: true, downbeats: false });
    const ct = buildClickEvents(t, { cuts: true, downbeats: false });
    expect(cb.length).toBe(ct.length);
    for (let i = 0; i < cb.length; i++) expect(cb[i].time - ct[i].time).toBeCloseTo(0.054, 9);
  });

  it("synth click is deterministic and short", () => {
    const a = synthClick(48000, "cut");
    expect(a.length).toBe(Math.round(48000 * CLICK_LENGTH_SEC));
    expect(Array.from(synthClick(48000, "cut"))).toEqual(Array.from(a));
    expect(Array.from(synthClick(48000, "downbeat"))).not.toEqual(Array.from(a));
    expect(CLICK_FREQ_HZ.cut).not.toBe(CLICK_FREQ_HZ.downbeat);
    let peak = 0;
    for (const v of a) peak = Math.max(peak, Math.abs(v));
    expect(peak).toBeGreaterThan(0.1);
    expect(peak).toBeLessThanOrEqual(1);
  });
});

describe("labModel: waveform and view", () => {
  it("peaks cover the buffer and keep extremes", () => {
    const p = computeWaveformPeaks(kick, 100);
    expect(p.min.length).toBe(100);
    expect(p.duration).toBeCloseTo(24, 6);
    let mx = 0;
    for (const v of p.max) mx = Math.max(mx, v);
    expect(mx).toBeGreaterThan(0.5);
  });

  it("view window clamps to the track", () => {
    expect(viewWindow(100, null, 50)).toEqual({ start: 0, end: 100 });
    expect(viewWindow(100, 20, 50)).toEqual({ start: 45, end: 65 });
    expect(viewWindow(100, 20, 1)).toEqual({ start: 0, end: 20 });
    expect(viewWindow(100, 20, 99)).toEqual({ start: 80, end: 100 });
    expect(viewWindow(10, 20, 5)).toEqual({ start: 0, end: 10 });
  });

  it("formats times", () => {
    expect(formatTime(0)).toBe("0:00.000");
    expect(formatTime(65.4321)).toBe("1:05.432");
    expect(formatTime(-1)).toBe("0:00.000");
  });
});

describe("labModel: import limits", () => {
  it("rejects files larger than 256 MB", () => {
    expect(MAX_STEM_FILE_BYTES).toBe(256 * 1024 * 1024);
    expect(() => assertStemFileSize(MAX_STEM_FILE_BYTES)).not.toThrow();
    expect(() => assertStemFileSize(MAX_STEM_FILE_BYTES + 1)).toThrow(STEM_FILE_TOO_LARGE_MESSAGE);
  });

  it("rejects buffers longer than the slicer duration cap and drops them", () => {
    expect(MAX_DURATION_SEC).toBe(1200);
    const ok = { sampleRate: 1000, length: 1000 * MAX_DURATION_SEC, duration: MAX_DURATION_SEC };
    expect(() => assertStemDuration(ok)).not.toThrow();
    const long = { sampleRate: 1000, length: 1000 * (MAX_DURATION_SEC + 1), duration: MAX_DURATION_SEC + 1 };
    expect(() => assertStemDuration(long)).toThrow(STEM_TOO_LONG_MESSAGE);
    expect(durationOfBuffer({ sampleRate: 48000, length: 96000 })).toBeCloseTo(2, 10);
  });

  it("plans at most 8 stems and marks the overflow", () => {
    expect(MAX_STEMS).toBe(8);
    const files = Array.from({ length: 10 }, (_, i) => new File([new Uint8Array(1)], `s${i}.wav`));
    const first = planStemImport(0, files);
    expect(first.accepted.map((f) => f.name)).toEqual(files.slice(0, 8).map((f) => f.name));
    expect(first.overflow.map((f) => f.name)).toEqual(["s8.wav", "s9.wav"]);
    expect(first.appendOverflowRows).toBe(true);
    const alreadyFull = planStemImport(8, [files[0]]);
    expect(alreadyFull.accepted).toEqual([]);
    expect(alreadyFull.overflow).toHaveLength(1);
    expect(alreadyFull.appendOverflowRows).toBe(false);
    expect(STEM_TOO_MANY_MESSAGE).toContain("Maximal 8");
  });
});
