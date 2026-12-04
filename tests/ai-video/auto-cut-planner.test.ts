import { describe, expect, it } from "vitest";
import {
  AUTO_CUT_LABELS,
  DEFAULT_SCENE_IDS_BY_LABEL,
  MAX_AUTO_CUT_ASSET_DURATION_MS,
  MAX_AUTO_CUT_ASSET_ID,
  MAX_AUTO_CUT_SCENE_IDS,
  MAX_AUTO_CUT_SCENES,
  MAX_AUTO_CUT_SHOTS,
  autoCutInputFrom,
  autoCutPlanHash,
  planAutoCut,
  rand01,
  seedFrom,
  timeToFrame,
  type AutoCutInput,
  type AutoCutLabel,
  type AutoCutOptions,
  type AutoCutPlan,
  type AutoCutPoolAsset,
} from "../../src/ai-video/autoCutPlanner";
import { VISUALIZER_SCENE_IDS } from "../../src/core/visualz/scene-catalog";
import { analyzeStemSamples, mixToMono, parseWav } from "../../src/ai-video/stemBeatSlicer";
import { detectSections } from "../../src/ai-video/stemSections";

// ---------------------------------------------------------------------------
// Synthetic grids
// ---------------------------------------------------------------------------

interface Spec {
  label: AutoCutLabel;
  bars: number;
  energy?: number;
}

function grid(specs: Spec[], opts: { bpm?: number; bpb?: number; firstBeat?: number; tail?: number } = {}): AutoCutInput {
  const bpm = opts.bpm ?? 120;
  const bpb = opts.bpb ?? 4;
  const beat = 60 / bpm;
  const first = opts.firstBeat ?? 0;
  const totalBars = specs.reduce((a, s) => a + s.bars, 0);
  const beats: { time: number; beatPosition: number }[] = [];
  for (let i = 0; i < totalBars * bpb; i++) beats.push({ time: first + i * beat, beatPosition: (i % bpb) + 1 });
  const sections: AutoCutInput["sections"][number][] = [];
  const scenes: { startTime: number; endTime: number; energy: number }[] = [];
  let t = 0;
  specs.forEach((s, i) => {
    const start = i === 0 ? 0 : first + (specs.slice(0, i).reduce((a, x) => a + x.bars, 0) * bpb) * beat;
    const end = first + ((specs.slice(0, i + 1).reduce((a, x) => a + x.bars, 0)) * bpb) * beat;
    sections.push({ index: i, label: s.label, startTime: start, endTime: end });
    scenes.push({ startTime: start, endTime: end, energy: s.energy ?? 0.5 });
    t = end;
  });
  const duration = t + (opts.tail ?? 0);
  sections[sections.length - 1]!.endTime = duration;
  scenes[scenes.length - 1]!.endTime = duration;
  return { duration, beatsPerBar: bpb, beats, sections, scenes };
}

const SONG: Spec[] = [
  { label: "intro", bars: 8, energy: 0.2 },
  { label: "buildup", bars: 8, energy: 0.5 },
  { label: "drop", bars: 16, energy: 0.9 },
  { label: "breakdown", bars: 8, energy: 0.3 },
  { label: "drop", bars: 8, energy: 0.6 },
  { label: "outro", bars: 8, energy: 0.2 },
];

function must(input: AutoCutInput, options?: AutoCutOptions): AutoCutPlan {
  const r = planAutoCut(input, options);
  if (!r.ok) throw new Error(`${r.error.code}: ${r.error.message}`);
  return r.plan;
}

const CATALOG = new Set<string>(VISUALIZER_SCENE_IDS);

function checkInvariants(plan: AutoCutPlan, input: AutoCutInput): void {
  const shots = plan.shots;
  expect(shots.length).toBeGreaterThan(0);
  const offset = plan.options.timelineOffsetMs;
  const minMs = Math.round(plan.options.minShotSec * 1000);
  // gapless, no overlap, shared boundaries
  expect(shots[0]!.startFrame).toBe(0);
  expect(shots[0]!.startSec).toBe(0);
  for (let i = 0; i < shots.length; i++) {
    const s = shots[i]!;
    expect(s.index).toBe(i);
    expect(s.endFrame).toBeGreaterThan(s.startFrame);
    expect(s.durationMs).toBe(s.endMs - s.startMs);
    // the cut structure is decided with rounded ms, the exact (floor) conversion can take 1 ms off a shot
    expect(s.durationMs).toBeGreaterThanOrEqual(minMs - 1);
    if (i > 0) {
      expect(s.startFrame).toBe(shots[i - 1]!.endFrame);
      expect(s.startMs).toBe(shots[i - 1]!.endMs);
      expect(s.startSec).toBe(shots[i - 1]!.endSec);
    }
  }
  expect(shots[shots.length - 1]!.endMs).toBe(offset + plan.durationMs);
  expect(shots[shots.length - 1]!.endSec).toBe(input.duration);
  // every interior cut sits exactly on a beat (before frame rounding)
  const beatSet = new Set(input.beats.map((b) => b.time));
  for (let i = 1; i < shots.length; i++) {
    expect(beatSet.has(shots[i]!.startSec)).toBe(true);
    expect(shots[i]!.startBeatIndex).not.toBeNull();
    expect(input.beats[shots[i]!.startBeatIndex!]!.time).toBe(shots[i]!.startSec);
  }
  // no cut crosses a section boundary
  for (const s of shots) {
    const sec = plan.sections.find((x) => x.sectionIndex === s.sectionIndex)!;
    expect(sec).toBeDefined();
    expect(s.startMs).toBeGreaterThanOrEqual(sec.startMs);
    expect(s.endMs).toBeLessThanOrEqual(sec.endMs);
  }
  for (let i = 1; i < plan.sections.length; i++) expect(plan.sections[i]!.startMs).toBe(plan.sections[i - 1]!.endMs);
  // VIS events never overlap, ids exist in the catalog
  const vis = shots.filter((s) => s.lane === "VIS").sort((a, b) => a.startMs - b.startMs);
  for (let i = 0; i < vis.length; i++) {
    if (i > 0) expect(vis[i]!.startMs).toBeGreaterThanOrEqual(vis[i - 1]!.endMs);
  }
  for (const s of shots) {
    if (s.source.kind === "vis") expect(CATALOG.has(s.source.sceneId)).toBe(true);
    expect(s.lane).toBe(s.source.kind === "vis" ? "VIS" : "V1");
  }
  expect(plan.stats.shotCount).toBe(shots.length);
  expect(plan.stats.visShots + plan.stats.mediaShots).toBe(shots.length);
}

const lens = (plan: AutoCutPlan, label: AutoCutLabel, sectionIndex?: number) =>
  plan.shots.filter((s) => s.label === label && (sectionIndex === undefined || s.sectionIndex === sectionIndex)).map((s) => s.endSec - s.startSec);

// ---------------------------------------------------------------------------
// Rules per section type
// ---------------------------------------------------------------------------

describe("auto cut planner: section rules on synthetic grids (120 BPM, 4/4, bar = 2 s)", () => {
  const input = grid(SONG);
  const plan = must(input);

  it("keeps every invariant on a whole song", () => {
    checkInvariants(plan, input);
    expect(plan.version).toBe("autocut-1.0.0");
    expect(plan.sourceModeUsed).toBe("vis");
    expect(plan.warnings).toEqual([]);
  });

  it("intro: one shot per 4 bars", () => {
    expect(lens(plan, "intro")).toEqual([8, 8]);
  });

  it("buildup: 2 bars, then 1 bar, then every beat at the end (shots only get shorter)", () => {
    const l = lens(plan, "buildup");
    expect(l).toEqual([4, 4, 2, 2, 2, 0.5, 0.5, 0.5, 0.5]);
    for (let i = 1; i < l.length; i++) expect(l[i]!).toBeLessThanOrEqual(l[i - 1]!);
  });

  it("drop: every bar at low energy, every beat above the threshold", () => {
    const low = must(grid([{ label: "intro", bars: 4 }, { label: "drop", bars: 8, energy: 0.5 }]));
    expect(lens(low, "drop").every((x) => x === 2)).toBe(true);
    expect(lens(low, "drop").length).toBe(8);
    const high = must(grid([{ label: "intro", bars: 4 }, { label: "drop", bars: 8, energy: 0.9 }]));
    expect(lens(high, "drop").every((x) => x === 0.5)).toBe(true);
    expect(lens(high, "drop").length).toBe(32);
    // first drop of SONG (0.9): beats, second drop (0.6): bars
    expect(lens(plan, "drop", 2).every((x) => x === 0.5)).toBe(true);
    expect(lens(plan, "drop", 4).every((x) => x === 2)).toBe(true);
  });

  it("drop threshold is an option", () => {
    const g = grid([{ label: "intro", bars: 4 }, { label: "drop", bars: 8, energy: 0.6 }]);
    expect(lens(must(g), "drop").every((x) => x === 2)).toBe(true);
    expect(lens(must(g, { dropBeatEnergyThreshold: 0.5 }), "drop").every((x) => x === 0.5)).toBe(true);
  });

  it("breakdown: 2 bars (option breakdownBars)", () => {
    expect(lens(plan, "breakdown")).toEqual([4, 4, 4, 4]);
    expect(lens(must(input, { breakdownBars: 4 }), "breakdown")).toEqual([8, 8]);
  });

  it("outro: one long shot up to outroBars", () => {
    expect(lens(plan, "outro")).toEqual([16]);
    expect(lens(must(input, { outroBars: 2 }), "outro")).toEqual([4, 4, 4, 4]);
  });

  it("unknown sections use 2 bars", () => {
    const p = must(grid([{ label: "unknown", bars: 4 }]));
    expect(lens(p, "unknown")).toEqual([4, 4]);
  });

  it("works for 3/4 and for a first beat that is not at 0 (lead-in before the first beat)", () => {
    const g = grid(SONG, { bpb: 3, firstBeat: 0.3, bpm: 100 });
    checkInvariants(must(g), g);
    const g2 = grid(SONG, { tail: 0.7, bpm: 130 });
    checkInvariants(must(g2), g2);
  });

  it("fast tempo: the minimum shot holds, cuts stay on beats (200 BPM, beat 0.3 s)", () => {
    const g = grid([{ label: "intro", bars: 2 }, { label: "drop", bars: 16, energy: 1 }], { bpm: 200 });
    const p = must(g);
    checkInvariants(p, g);
    for (const s of p.shots) expect(s.durationMs).toBeGreaterThanOrEqual(400);
    expect(lens(p, "drop").every((x) => Math.abs(x - 0.6) < 1e-9 || x >= 0.6 - 1e-9)).toBe(true);
  });

  it("a minShotSec option changes the floor", () => {
    const g = grid([{ label: "intro", bars: 2 }, { label: "drop", bars: 8, energy: 1 }]);
    const p = must(g, { minShotSec: 1.2 });
    checkInvariants(p, g);
    for (const s of p.shots) expect(s.durationMs).toBeGreaterThanOrEqual(1200);
  });

  it("a section shorter than the minimum shot is absorbed, boundaries stay valid", () => {
    const g = grid([{ label: "intro", bars: 4 }, { label: "drop", bars: 8 }]);
    // insert a 0.5 s section (1 beat) between by hand
    const t0 = 8;
    const sections = [
      { index: 0, label: "intro" as const, startTime: 0, endTime: t0 },
      { index: 1, label: "buildup" as const, startTime: t0, endTime: t0 + 0.25 },
      { index: 2, label: "drop" as const, startTime: t0 + 0.25, endTime: g.duration },
    ];
    const p = must({ ...g, sections, scenes: undefined }, { minShotSec: 0.6 });
    expect(p.warnings.some((w) => w.startsWith("SECTION_ABSORBED"))).toBe(true);
    checkInvariants(p, { ...g, sections });
    expect(p.sections.map((s) => s.sectionIndex)).not.toContain(1);
  });

  it("an interior section boundary between beats is snapped to the nearest beat", () => {
    const g = grid([{ label: "intro", bars: 4 }, { label: "drop", bars: 4 }]);
    const sections = [
      { index: 0, label: "intro" as const, startTime: 0, endTime: 8.12 },
      { index: 1, label: "drop" as const, startTime: 8.12, endTime: g.duration },
    ];
    const p = must({ ...g, sections });
    const boundary = p.shots.find((s) => s.sectionIndex === 1)!.startSec;
    expect(boundary).toBe(8);
    checkInvariants(p, { ...g, sections });
  });

  it("every label has scene ids that exist in the catalog", () => {
    for (const label of AUTO_CUT_LABELS) {
      expect(DEFAULT_SCENE_IDS_BY_LABEL[label].length).toBeGreaterThan(0);
      for (const id of DEFAULT_SCENE_IDS_BY_LABEL[label]) expect(CATALOG.has(id)).toBe(true);
    }
  });

  it("scene choice never repeats the previous scene back to back", () => {
    for (let i = 1; i < plan.shots.length; i++) {
      const a = plan.shots[i - 1]!.source;
      const b = plan.shots[i]!.source;
      if (a.kind === "vis" && b.kind === "vis") expect(b.sceneId).not.toBe(a.sceneId);
    }
  });

  it("sceneIdsByLabel override works and unknown ids fail closed", () => {
    const p = must(input, { sceneIdsByLabel: { drop: ["lexi"], intro: ["pulse-orb"] } });
    for (const s of p.shots) {
      if (s.label === "drop" && s.source.kind === "vis" && p.shots[s.index - 1]?.label === "drop") {
        expect(s.source.sceneId).toBe("lexi");
      }
    }
    const r = planAutoCut(input, { sceneIdsByLabel: { drop: ["resonance-dunes"] } });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe("INVALID_OPTIONS");
  });

  it("energy is the time weighted mean of the scene energies", () => {
    const g = grid([{ label: "intro", bars: 4, energy: 0.2 }, { label: "outro", bars: 4, energy: 0.8 }]);
    const p = must(g, { introBars: 8, outroBars: 8 });
    expect(p.shots[0]!.energy).toBeCloseTo(0.2, 9);
    expect(p.shots[1]!.energy).toBeCloseTo(0.8, 9);
  });
});

// ---------------------------------------------------------------------------
// Determinism
// ---------------------------------------------------------------------------

describe("auto cut planner: determinism", () => {
  const input = grid(SONG, { bpm: 145, firstBeat: 0.2 });

  it("same input and options give identical JSON and hash", () => {
    const a = must(input);
    const b = must(JSON.parse(JSON.stringify(input)) as AutoCutInput);
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
    expect(autoCutPlanHash(a)).toBe(autoCutPlanHash(b));
    expect(autoCutPlanHash(a)).toMatch(/^[0-9a-f]{16}$/);
  });

  it("does not mutate the input", () => {
    const before = JSON.stringify(input);
    must(input);
    expect(JSON.stringify(input)).toBe(before);
  });

  it("a different seed changes the scene choice, the cut times stay identical", () => {
    const a = must(input, { seed: 1 });
    const b = must(input, { seed: 2 });
    expect(autoCutPlanHash(a)).not.toBe(autoCutPlanHash(b));
    expect(a.shots.map((s) => s.startMs)).toEqual(b.shots.map((s) => s.startMs));
  });

  it("does not use the wall clock or Math.random", () => {
    const realRandom = Math.random;
    const realNow = Date.now;
    Math.random = () => {
      throw new Error("Math.random used");
    };
    Date.now = () => {
      throw new Error("Date.now used");
    };
    try {
      expect(planAutoCut(input).ok).toBe(true);
    } finally {
      Math.random = realRandom;
      Date.now = realNow;
    }
  });

  it("seedFrom and rand01 are pure and in range", () => {
    expect(seedFrom(1, 2, 3)).toBe(seedFrom(1, 2, 3));
    expect(seedFrom(1, 2, 3)).not.toBe(seedFrom(3, 2, 1));
    for (let i = 0; i < 1000; i++) {
      const r = rand01(seedFrom(42, i));
      expect(r).toBeGreaterThanOrEqual(0);
      expect(r).toBeLessThan(1);
    }
    const hist = new Array(10).fill(0) as number[];
    for (let i = 0; i < 5000; i++) hist[Math.floor(rand01(seedFrom(7, i)) * 10)]! += 1;
    for (const h of hist) expect(h).toBeGreaterThan(350);
  });
});

// ---------------------------------------------------------------------------
// Frame rounding
// ---------------------------------------------------------------------------

describe("auto cut planner: frame rounding (nearest default, ceil available)", () => {
  const input = grid(SONG, { bpm: 145, firstBeat: 0.137 });
  const nearest = must(input);
  const ceil = must(input, { rounding: "ceil" });

  it("default is nearest", () => {
    expect(nearest.options.rounding).toBe("nearest");
    expect(ceil.options.rounding).toBe("ceil");
  });

  it("both modes keep every invariant", () => {
    checkInvariants(nearest, input);
    checkInvariants(ceil, input);
  });

  it("nearest stays within half a frame, ceil never lands before the grid time and within one frame", () => {
    const fps = nearest.options.fps;
    for (const s of nearest.shots) expect(Math.abs(s.startFrame / fps - s.startSec)).toBeLessThanOrEqual(0.5 / fps + 1e-9);
    for (const s of ceil.shots) {
      expect(s.startFrame / fps).toBeGreaterThanOrEqual(s.startSec - 1e-9);
      expect(s.startFrame / fps - s.startSec).toBeLessThan(1 / fps + 1e-9);
    }
  });

  it("the modes give different frames somewhere, but the same cut positions on the beat grid", () => {
    expect(nearest.shots.map((s) => s.startSec)).toEqual(ceil.shots.map((s) => s.startSec));
    expect(nearest.shots.some((s, i) => s.startFrame !== ceil.shots[i]!.startFrame)).toBe(true);
  });

  it("timeToFrame", () => {
    expect(timeToFrame(0.5, 30, "nearest")).toBe(15);
    expect(timeToFrame(0.5, 30, "ceil")).toBe(15);
    expect(timeToFrame(0.51, 30, "ceil")).toBe(16);
    expect(timeToFrame(0.51, 30, "nearest")).toBe(15);
    expect(timeToFrame(0.52, 30, "nearest")).toBe(16);
    expect(timeToFrame(0, 24, "ceil")).toBe(0);
  });

  it("other frame rates work (24, 25, 60)", () => {
    for (const fps of [24, 25, 60]) {
      for (const rounding of ["nearest", "ceil"] as const) {
        checkInvariants(must(input, { fps, rounding }), input);
      }
    }
  });

  it("timelineOffsetMs shifts ms only, not frames or durations", () => {
    const base = must(input);
    const shifted = must(input, { timelineOffsetMs: 12_000 });
    checkInvariants(shifted, input);
    expect(shifted.shots.map((s) => s.startFrame)).toEqual(base.shots.map((s) => s.startFrame));
    expect(shifted.shots.map((s) => s.startMs - 12_000)).toEqual(base.shots.map((s) => s.startMs));
    expect(shifted.durationMs).toBe(base.durationMs);
  });
});

// ---------------------------------------------------------------------------
// Source modes
// ---------------------------------------------------------------------------

describe("auto cut planner: sourceMode vis | pool | auto", () => {
  const input = grid(SONG);
  const pool: AutoCutPoolAsset[] = [
    { id: "v-a", kind: "video", durationMs: 60_000 },
    { id: "v-b", kind: "video", durationMs: 90_000 },
    { id: "img-1", kind: "image", durationMs: 5000 },
    { id: "song", kind: "audio", durationMs: 200_000 },
  ];

  it("default is auto: no pool gives VIS only", () => {
    const p = must(input);
    expect(p.options.sourceMode).toBe("auto");
    expect(p.sourceModeUsed).toBe("vis");
    expect(p.stats.mediaShots).toBe(0);
  });

  it("auto with usable assets puts shots on V1", () => {
    const p = must({ ...input, pool });
    checkInvariants(p, { ...input, pool });
    expect(p.sourceModeUsed).toBe("pool");
    expect(p.stats.mediaShots).toBe(p.shots.length);
    for (const s of p.shots) {
      expect(s.lane).toBe("V1");
      if (s.source.kind === "video" || s.source.kind === "image") {
        expect(["v-a", "v-b", "img-1"]).toContain(s.source.assetId);
        expect(s.source.sourceOutMs - s.source.sourceInMs).toBe(s.durationMs);
        expect(s.source.sourceInMs).toBeGreaterThanOrEqual(0);
        const a = pool.find((x) => x.id === (s.source as { assetId: string }).assetId)!;
        if (s.source.kind === "video") expect(s.source.sourceOutMs).toBeLessThanOrEqual(a.durationMs);
      }
    }
  });

  it("vis mode ignores the pool", () => {
    const p = must({ ...input, pool }, { sourceMode: "vis" });
    expect(p.sourceModeUsed).toBe("vis");
    expect(p.stats.mediaShots).toBe(0);
    expect(autoCutPlanHash(p)).toBe(autoCutPlanHash(must({ ...input, pool }, { sourceMode: "vis" })));
  });

  it("pool mode without usable assets fails closed, auto falls back to VIS", () => {
    const only = [{ id: "song", kind: "audio" as const, durationMs: 1000 }, { id: "gone", kind: "video" as const, durationMs: 1000, missing: true }];
    const r = planAutoCut({ ...input, pool: only }, { sourceMode: "pool" });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe("POOL_EMPTY");
    const a = must({ ...input, pool: only });
    expect(a.sourceModeUsed).toBe("vis");
    expect(a.warnings).toContain("POOL_ASSET_MISSING:1");
  });

  it("VIS fills the shots no video can cover (video shorter than the shot)", () => {
    const short: AutoCutPoolAsset[] = [{ id: "clip", kind: "video", durationMs: 1000 }];
    const p = must({ ...input, pool: short });
    checkInvariants(p, { ...input, pool: short });
    expect(p.stats.visShots).toBeGreaterThan(0);
    expect(p.stats.mediaShots).toBeGreaterThan(0);
    expect(p.warnings.some((w) => w.startsWith("VIS_FILLER:"))).toBe(true);
    for (const s of p.shots) {
      if (s.lane === "V1") expect(s.durationMs).toBeLessThanOrEqual(1000);
      else expect(s.durationMs).toBeGreaterThan(1000);
    }
  });

  it("an image fits every shot length", () => {
    const img: AutoCutPoolAsset[] = [{ id: "i", kind: "image", durationMs: 5000 }];
    const p = must({ ...input, pool: img });
    expect(p.stats.visShots).toBe(0);
  });

  it("does not repeat an asset back to back when there is a choice", () => {
    const p = must({ ...input, pool });
    for (let i = 1; i < p.shots.length; i++) {
      const a = p.shots[i - 1]!.source;
      const b = p.shots[i]!.source;
      if (a.kind !== "vis" && b.kind !== "vis") expect(b.assetId).not.toBe(a.assetId);
    }
  });

  it("pool order does not matter", () => {
    const a = must({ ...input, pool });
    const b = must({ ...input, pool: [...pool].reverse() });
    expect(autoCutPlanHash(a)).toBe(autoCutPlanHash(b));
  });

  it("invalid pools fail closed", () => {
    const bad: unknown[] = [
      [{ id: "", kind: "video", durationMs: 100 }],
      [{ id: "a", kind: "gif", durationMs: 100 }],
      [{ id: "a", kind: "video", durationMs: Number.NaN }],
      [{ id: "a", kind: "video", durationMs: 0 }],
      [{ id: "a", kind: "video", durationMs: 100 }, { id: "a", kind: "image", durationMs: 100 }],
      [null],
      [{ id: "a".repeat(MAX_AUTO_CUT_ASSET_ID + 1), kind: "video", durationMs: 100 }],
      [{ id: "clip\u200b", kind: "video", durationMs: 100 }],
      [{ id: "clip\u0001", kind: "video", durationMs: 100 }],
      [{ id: "clip\u202e", kind: "video", durationMs: 100 }],
      [{ id: "ok", kind: "video", durationMs: MAX_AUTO_CUT_ASSET_DURATION_MS + 1 }],
      [{ id: "ok", kind: "video", durationMs: 1e300 }],
    ];
    for (const p of bad) {
      const r = planAutoCut({ ...input, pool: p as AutoCutPoolAsset[] });
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error.code).toBe("INVALID_POOL");
    }
  });
});

// ---------------------------------------------------------------------------
// Fail closed
// ---------------------------------------------------------------------------

describe("auto cut planner: invalid input fails closed with typed errors", () => {
  const good = grid(SONG);
  const code = (input: unknown, options?: AutoCutOptions): string => {
    const r = planAutoCut(input as AutoCutInput, options);
    return r.ok ? "OK" : r.error.code;
  };

  it("input errors", () => {
    expect(code(null)).toBe("INVALID_INPUT");
    expect(code(undefined)).toBe("INVALID_INPUT");
    expect(code("x")).toBe("INVALID_INPUT");
    expect(code({ ...good, duration: Number.NaN })).toBe("INVALID_INPUT");
    expect(code({ ...good, duration: 0 })).toBe("INVALID_INPUT");
    expect(code({ ...good, duration: 1300 })).toBe("INVALID_INPUT");
    expect(code({ ...good, beatsPerBar: 1 })).toBe("INVALID_INPUT");
    expect(code({ ...good, beatsPerBar: 4.5 })).toBe("INVALID_INPUT");
    expect(code({ ...good, beats: [] })).toBe("NO_BEATS");
    expect(code({ ...good, beats: undefined })).toBe("NO_BEATS");
    expect(code({ ...good, sections: [] })).toBe("NO_SECTIONS");
    expect(code({ ...good, sections: undefined })).toBe("NO_SECTIONS");
  });

  it("beat errors", () => {
    const b = good.beats;
    expect(code({ ...good, beats: [{ time: Number.NaN, beatPosition: 1 }, ...b] })).toBe("INVALID_INPUT");
    expect(code({ ...good, beats: [{ time: 0, beatPosition: 0 }, ...b.slice(1)] })).toBe("INVALID_INPUT");
    expect(code({ ...good, beats: [{ time: 0, beatPosition: 5 }, ...b.slice(1)] })).toBe("INVALID_INPUT");
    expect(code({ ...good, beats: [b[1]!, b[0]!, ...b.slice(2)] })).toBe("INVALID_INPUT");
    expect(code({ ...good, beats: [b[0]!, b[0]!, ...b.slice(1)] })).toBe("INVALID_INPUT");
    expect(code({ ...good, beats: [...b, { time: good.duration + 5, beatPosition: 1 }] })).toBe("INVALID_INPUT");
    expect(code({ ...good, beats: [{ time: -1, beatPosition: 1 }, ...b] })).toBe("INVALID_INPUT");
  });

  it("section errors", () => {
    const s = good.sections;
    expect(code({ ...good, sections: [{ ...s[0]!, label: "chorus" }, ...s.slice(1)] })).toBe("INVALID_INPUT");
    expect(code({ ...good, sections: [{ ...s[0]!, startTime: 1 }, ...s.slice(1)] })).toBe("INVALID_INPUT");
    expect(code({ ...good, sections: [s[0]!, { ...s[1]!, startTime: s[1]!.startTime + 1 }, ...s.slice(2)] })).toBe("INVALID_INPUT");
    expect(code({ ...good, sections: [{ ...s[0]!, endTime: s[0]!.startTime }, ...s.slice(1)] })).toBe("INVALID_INPUT");
    expect(code({ ...good, sections: s.slice(0, -1) })).toBe("INVALID_INPUT");
    expect(code({ ...good, sections: [{ ...s[0]!, endTime: Number.NaN }, ...s.slice(1)] })).toBe("INVALID_INPUT");
    expect(code({ ...good, sections: [null, ...s.slice(1)] })).toBe("INVALID_INPUT");
    expect(code({ ...good, sections: [{ ...s[0]!, index: -1 }, ...s.slice(1)] })).toBe("INVALID_INPUT");
    expect(code({ ...good, sections: [{ ...s[0]!, index: s[1]!.index }, ...s.slice(1)] })).toBe("INVALID_INPUT");
    expect(code({ ...good, sections: s.map((x, i) => (i === 0 ? x : { ...x, index: s[0]!.index })) })).toBe("INVALID_INPUT");
  });

  it("scene errors", () => {
    expect(code({ ...good, scenes: [{ startTime: 0, endTime: 1, energy: 2 }] })).toBe("INVALID_INPUT");
    expect(code({ ...good, scenes: [{ startTime: 0, endTime: 1, energy: Number.NaN }] })).toBe("INVALID_INPUT");
    expect(code({ ...good, scenes: [{ startTime: 2, endTime: 3, energy: 0.5 }, { startTime: 0, endTime: 1, energy: 0.5 }] })).toBe("INVALID_INPUT");
    expect(code({ ...good, scenes: { startTime: 0, endTime: 1, energy: 0.5 } as never })).toBe("INVALID_INPUT");
    const tooMany = Array.from({ length: MAX_AUTO_CUT_SCENES + 1 }, (_, i) => ({ startTime: i, endTime: i + 0.5, energy: 0.5 }));
    expect(code({ ...good, scenes: tooMany })).toBe("INVALID_INPUT");
  });

  it("too short", () => {
    const g = grid([{ label: "intro", bars: 1 }], { bpm: 1000 });
    expect(code(g)).toBe("TOO_SHORT");
  });

  it("option errors", () => {
    const bad: AutoCutOptions[] = [
      { fps: 0 },
      { fps: 1000 },
      { fps: Number.NaN },
      { rounding: "floor" as never },
      { sourceMode: "cloud" as never },
      { minShotSec: 0 },
      { minShotSec: 0.01 },
      { dropBeatEnergyThreshold: 2 },
      { buildupBeatFrom: -1 },
      { introBars: 0 },
      { introBars: 1.5 },
      { outroBars: 100 },
      { seed: 1.5 },
      { timelineOffsetMs: -1 },
      { timelineOffsetMs: 1.5 },
      { sceneIdsByLabel: { drop: [] } },
      { sceneIdsByLabel: { drop: ["nope"] } },
      { sceneIdsByLabel: { drop: Array.from({ length: MAX_AUTO_CUT_SCENE_IDS + 1 }, () => "lexi") } },
    ];
    for (const o of bad) expect(code(good, o)).toBe("INVALID_OPTIONS");
  });

  it("never throws on garbage", () => {
    const junk: unknown[] = [[], {}, 5, { beats: 5, sections: 5, duration: 5, beatsPerBar: 4 }, { duration: 10, beatsPerBar: 4, beats: [1], sections: [1] }];
    for (const j of junk) expect(() => planAutoCut(j as AutoCutInput)).not.toThrow();
    expect(() => planAutoCut(good, null as never)).not.toThrow();
  });
});

describe("auto cut planner: adapter from slicer and sections", () => {
  it("autoCutInputFrom maps plain data", () => {
    const g = grid(SONG);
    const fake = {
      duration: g.duration,
      beatsPerBar: 4,
      beats: g.beats.map((b, i) => ({ index: i, time: b.time, beatPosition: b.beatPosition, barIndex: 0, accent: 1 })),
      scenes: g.scenes!.map((s, i) => ({ index: i, ...s })),
    };
    const sections = g.sections.map((s) => ({ ...s, startBar: 0, endBar: 0, confidence: 1, boundaryNovelty: 0, evidence: { energyRel: 0.4 } }));
    const input = autoCutInputFrom(fake as never, sections as never);
    expect(input.beats.length).toBe(g.beats.length);
    expect(input.sections[0]!.evidence!.energyRel).toBe(0.4);
    checkInvariants(must(input), input);
  });
});

// ---------------------------------------------------------------------------
// Real song (env gated, audio never committed)
// ---------------------------------------------------------------------------

type MiniProc = { env?: Record<string, string | undefined>; getBuiltinModule?: (id: string) => unknown };
type MiniFs = { existsSync(p: string): boolean; readFileSync(p: string): Uint8Array };
type MiniCrypto = { createHash(a: string): { update(s: string): { digest(e: string): string } } };
const nodeProc = (globalThis as { process?: MiniProc }).process;
const nodeFs = nodeProc?.getBuiltinModule?.("node:fs") as MiniFs | undefined;
const nodeCrypto = nodeProc?.getBuiltinModule?.("node:crypto") as MiniCrypto | undefined;
const MIX_WAV = nodeProc?.env?.SBS_MIX_WAV && nodeProc.env.SBS_MIX_WAV.length > 0 ? nodeProc.env.SBS_MIX_WAV : "/tmp/sbs/full-mix.wav";
const mixAvailable = !!nodeFs && nodeFs.existsSync(MIX_WAV);

describe.skipIf(!mixAvailable)("auto cut planner: real full mix (local only, SBS_MIX_WAV, not committed)", () => {
  it("plans the real song with both roundings and reports cuts per section", () => {
    const buf = parseWav(new Uint8Array(nodeFs!.readFileSync(MIX_WAV)));
    const mono = mixToMono(buf);
    const slicer = analyzeStemSamples(mono, buf.sampleRate, { modelProfile: "wan-2.1" });
    expect(slicer.status).toBe("OK");
    const sec = detectSections(slicer, { mix: { samples: mono, sampleRate: buf.sampleRate } });
    expect(sec.status).toBe("OK");
    const input = autoCutInputFrom(slicer, sec.sections);
    const lines: string[] = [];
    for (const rounding of ["nearest", "ceil"] as const) {
      const plan = must(input, { rounding });
      checkInvariants(plan, input);
      expect(autoCutPlanHash(plan)).toBe(autoCutPlanHash(must(input, { rounding })));
      const sha = nodeCrypto ? nodeCrypto.createHash("sha256").update(JSON.stringify(plan)).digest("hex").slice(0, 16) : "n/a";
      lines.push(`rounding=${rounding} bpm=${slicer.bpm?.toFixed(2)} shots=${plan.shots.length} min=${plan.stats.minShotMs}ms max=${plan.stats.maxShotMs}ms hash=${autoCutPlanHash(plan)} sha256=${sha}`);
      expect(plan.shots.length).toBe(481);
      // exporter proof: frame i is rendered at (i / fps) * 1000 ms and a cut owns the frames with time >= startMs
      const fps = plan.options.fps;
      const timeOf = (f: number) => (f / fps) * 1000;
      const lateExact = plan.shots.filter((x) => timeOf(x.startFrame) < x.startMs || (x.startFrame > 0 && timeOf(x.startFrame - 1) >= x.startMs)).length;
      const lateOld = plan.shots.filter((x) => x.startFrame / fps * 1000 < Math.round((x.startFrame * 1000) / fps)).length;
      expect(lateExact).toBe(0);
      lines.push(`  exporter frame check: late cuts now ${lateExact}, with the old Math.round conversion ${lateOld} of ${plan.shots.length - 1}`);
      if (rounding === "nearest") expect(autoCutPlanHash(plan)).toBe("6246467f608f4596");
      if (rounding === "ceil") expect(autoCutPlanHash(plan)).toBe("8c7218e6cf6895af");
      for (const s of plan.sections) {
        // Window on the summary (not only sectionIndex), so a duplicate index cannot mix two sections.
        const own = plan.shots.filter((x) => x.startMs >= s.startMs && x.endMs <= s.endMs);
        expect(own.length).toBe(s.shotCount);
        expect(own.every((x) => x.sectionIndex === s.sectionIndex)).toBe(true);
        const lensMs = own.map((x) => x.durationMs);
        lines.push(
          `  sec ${String(s.sectionIndex).padStart(2)} ${s.label.padEnd(9)} ${(s.startMs / 1000).toFixed(2).padStart(7)}-${(s.endMs / 1000).toFixed(2).padStart(7)}s cuts=${String(s.shotCount).padStart(3)} shot ms ${Math.min(...lensMs)}..${Math.max(...lensMs)}`,
        );
      }
    }
    // eslint-disable-next-line no-console
    console.log(`AUTOCUT REAL SONG\n${lines.join("\n")}`);
    const p = must(input);
    expect(p.stats.shotCount).toBeGreaterThan(sec.sections.length);
  }, 120_000);
});

// ---------------------------------------------------------------------------
// Load and fail-closed speed (R1)
// ---------------------------------------------------------------------------

function beatGrid(duration: number, bpm: number, sectionCount: number, label: AutoCutLabel = "drop"): AutoCutInput {
  const beat = 60 / bpm;
  const beats: AutoCutInput["beats"][number][] = [];
  for (let i = 0; ; i++) {
    const t = i * beat;
    if (t > duration + 1e-12) break;
    beats.push({ time: t, beatPosition: (i % 4) + 1 });
  }
  if (beats.length > 0 && beats[beats.length - 1]!.time > duration) beats.pop();
  const sections: AutoCutInput["sections"][number][] = [];
  for (let i = 0; i < sectionCount; i++) {
    const start = (i * duration) / sectionCount;
    const end = ((i + 1) * duration) / sectionCount;
    sections.push({ index: i, label, startTime: start, endTime: end });
  }
  if (sections.length > 0) {
    sections[0]!.startTime = 0;
    sections[sections.length - 1]!.endTime = duration;
    for (let i = 1; i < sections.length; i++) sections[i]!.startTime = sections[i - 1]!.endTime;
  }
  return { duration, beatsPerBar: 4, beats, sections, scenes: [{ startTime: 0, endTime: duration, energy: 1 }] };
}

describe("auto cut planner: load and fail-closed speed", () => {
  const now = () => (typeof performance !== "undefined" ? performance.now() : Date.now());

  it("20 min at 200 BPM stays well under 1 s", () => {
    const input = beatGrid(20 * 60, 200, 10);
    const t0 = now();
    const plan = must(input);
    const ms = now() - t0;
    expect(plan.shots.length).toBeGreaterThan(100);
    expect(plan.shots.length).toBeLessThanOrEqual(MAX_AUTO_CUT_SHOTS);
    expect(ms).toBeLessThan(1000);
  });

  it("too many shots and oversized scenes fail closed quickly", () => {
    // Dense grid that would produce well over 20 000 shots (every beat, tiny minShot).
    const input = beatGrid(400, 4000, 1);
    expect(input.beats.length).toBeGreaterThan(MAX_AUTO_CUT_SHOTS);
    const pool: AutoCutPoolAsset[] = Array.from({ length: 10_000 }, (_, i) => ({ id: `v-${i}`, kind: "video" as const, durationMs: 60_000 }));
    const t0 = now();
    const r = planAutoCut({ ...input, pool }, { fps: 240, minShotSec: 2 / 240, dropBeatEnergyThreshold: 0, sourceMode: "pool" });
    const ms = now() - t0;
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe("TOO_MANY_SHOTS");
    expect(ms).toBeLessThan(1000);

    const t1 = now();
    const manyScenes = planAutoCut({
      ...grid(SONG),
      scenes: Array.from({ length: MAX_AUTO_CUT_SCENES + 1 }, (_, i) => ({ startTime: i, endTime: i + 0.25, energy: 0.5 })),
    });
    expect(manyScenes.ok).toBe(false);
    if (!manyScenes.ok) expect(manyScenes.error.code).toBe("INVALID_INPUT");
    expect(now() - t1).toBeLessThan(100);
  });
});
