import { describe, expect, it } from "vitest";
import { MAX_AUTO_CUT_ASSET_DURATION_MS, MAX_AUTO_CUT_SHOTS, autoCutPlanHash, planAutoCut, type AutoCutInput, type AutoCutPoolAsset } from "../../src/ai-video/autoCutPlanner";

function lcg(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

const now = () => (typeof performance !== "undefined" ? performance.now() : Date.now());

function smallInput(): AutoCutInput {
  const beats = Array.from({ length: 64 }, (_, i) => ({ time: i * 0.5, beatPosition: (i % 4) + 1 }));
  return { duration: 32, beatsPerBar: 4, beats, sections: [{ index: 0, label: "drop", startTime: 0, endTime: 32 }], scenes: [{ startTime: 0, endTime: 32, energy: 0.8 }] };
}

// ---------------------------------------------------------------------------
// R1b: index based pick equals the old list based pick (pinned digest from the pre change planner, f749586)
// ---------------------------------------------------------------------------

function fuzzPlan(seed: number) {
  const r = lcg(seed * 7919);
  const bpm = 80 + Math.floor(r() * 100);
  const beat = 60 / bpm;
  const bars = 4 + Math.floor(r() * 30);
  const beats = Array.from({ length: bars * 4 }, (_, i) => ({ time: i * beat, beatPosition: (i % 4) + 1 }));
  const labels = ["intro", "buildup", "drop", "breakdown", "outro"] as const;
  const nsec = 1 + Math.floor(r() * 5);
  const total = bars * 4 * beat;
  const sections = Array.from({ length: nsec }, (_, i) => ({ index: i, label: labels[Math.floor(r() * 5)]!, startTime: (i * total) / nsec, endTime: ((i + 1) * total) / nsec }));
  const poolN = Math.floor(r() * 40);
  const choices = [300, 700, 1500, 1500, 2500, 6000, 20000];
  const pool: AutoCutPoolAsset[] = Array.from({ length: poolN }, (_, i) => {
    const k = r();
    const id = `a${Math.floor(r() * 1e6).toString(36)}${i}`;
    if (k < 0.1) return { id, kind: "audio", durationMs: 1000 };
    if (k < 0.15) return { id, kind: "video", durationMs: 5000, missing: true };
    if (k < 0.45) return { id, kind: "image", durationMs: 3000 };
    return { id, kind: "video", durationMs: choices[Math.floor(r() * choices.length)]! };
  });
  const input: AutoCutInput = { duration: total, beatsPerBar: 4, beats, sections, scenes: [], pool: r() < 0.9 ? pool : undefined };
  const options = {
    seed: Math.floor(r() * 1e9),
    rounding: r() < 0.5 ? ("nearest" as const) : ("ceil" as const),
    fps: [24, 25, 30, 60][Math.floor(r() * 4)]!,
    sourceMode: (["auto", "pool", "vis"] as const)[Math.floor(r() * 3)]!,
  };
  return { input, options };
}

function fnv(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193) >>> 0;
  return h.toString(16).padStart(8, "0");
}

describe("R1b: pool pick by index keeps every pick of the list based version", () => {
  // Digest pinned from the list based pick over frameToMs = Math.round (2ff6bf7c, equal to the index version); it moved to
  // 5301b314 because frameToMs became exact (floor): shot ms differ by up to 1 ms, the pick logic is the same.
  it("1500 seeded plans (ties, short assets, images, audio, missing, repeats) give the pinned digest", () => {
    const parts: string[] = [];
    for (let seed = 1; seed <= 1500; seed++) {
      const { input, options } = fuzzPlan(seed);
      const r = planAutoCut(input, options);
      parts.push(r.ok ? autoCutPlanHash(r.plan) : r.error.code);
    }
    expect(fnv(parts.join("|"))).toBe("5301b314");
  });

  it("never repeats the previous asset when there is a choice and covers each pool entry", () => {
    const pool: AutoCutPoolAsset[] = ["a", "b", "c"].map((id) => ({ id, kind: "video" as const, durationMs: 60_000 }));
    const r = planAutoCut({ ...smallInput(), pool }, { sourceMode: "pool" });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const ids = r.plan.shots.map((s) => (s.source.kind === "vis" ? "" : s.source.assetId));
    for (let i = 1; i < ids.length; i++) expect(ids[i]).not.toBe(ids[i - 1]);
    expect(new Set(ids)).toEqual(new Set(["a", "b", "c"]));
  });

  it("a single usable asset is repeated (no choice)", () => {
    const r = planAutoCut({ ...smallInput(), pool: [{ id: "only", kind: "video", durationMs: 60_000 }] }, { sourceMode: "pool" });
    expect(r.ok && r.plan.shots.every((s) => s.source.kind === "video" && s.source.assetId === "only")).toBe(true);
  });

  it("max load: 19 900 shots x 10 000 pool assets stay fast (list based version: 1.5 to 12 s)", () => {
    const N = 19_900;
    const beats = Array.from({ length: N }, (_, i) => ({ time: i * 0.02, beatPosition: (i % 4) + 1 }));
    const duration = N * 0.02;
    const base: AutoCutInput = { duration, beatsPerBar: 4, beats, sections: [{ index: 0, label: "drop", startTime: 0, endTime: duration }], scenes: [{ startTime: 0, endTime: duration, energy: 1 }] };
    const variants: Record<string, AutoCutPoolAsset[]> = {
      videosOnly: Array.from({ length: 10_000 }, (_, i) => ({ id: `v-${i}`, kind: "video" as const, durationMs: 60_000 })),
      someShort: Array.from({ length: 10_000 }, (_, i) => ({ id: `v-${i}`, kind: "video" as const, durationMs: i % 2 ? 60_000 : 20 + (i % 50) })),
      halfImages: Array.from({ length: 10_000 }, (_, i) => (i % 2 ? { id: `v-${i}`, kind: "video" as const, durationMs: 60_000 } : { id: `i-${i}`, kind: "image" as const, durationMs: 3000 })),
    };
    const lines: string[] = [];
    for (const [name, pool] of Object.entries(variants)) {
      const t0 = now();
      const r = planAutoCut({ ...base, pool }, { fps: 240, minShotSec: 2 / 240, dropBeatEnergyThreshold: 0, sourceMode: "pool" });
      const ms = now() - t0;
      expect(r.ok).toBe(true);
      if (r.ok) expect(r.plan.shots.length).toBeLessThanOrEqual(MAX_AUTO_CUT_SHOTS);
      expect(ms, name).toBeLessThan(1000);
      lines.push(`${name}: ${r.ok ? r.plan.shots.length : "-"} shots ${Math.round(ms)} ms`);
    }
    // eslint-disable-next-line no-console
    console.log(`AUTOCUT POOL LOAD\n${lines.join("\n")}`);
  }, 60_000);
});

// ---------------------------------------------------------------------------
// N5: invisible characters in pool ids
// ---------------------------------------------------------------------------

describe("N5: pool ids with invisible or control characters fail closed", () => {
  const poolWith = (id: string): AutoCutPoolAsset[] => [{ id, kind: "video", durationMs: 5000 }];
  const codes: number[] = [
    0x061c, 0x2028, 0x2029, 0x00ad, 0x2060, 0x2061, 0x2062, 0x2063, 0x2064, 0x206a, 0x206b, 0x206c, 0x206d, 0x206e, 0x206f,
    0xfff9, 0xfffa, 0xfffb, 0x180e, 0x034f, 0xe0001, 0xe0020, 0xe007f, 0x0000, 0x001f, 0x007f, 0x0085, 0x009f, 0x200b, 0x200d, 0x200e,
    0x200f, 0x202a, 0x202e, 0x2066, 0x2069, 0xfeff,
  ];
  it("every listed code point is rejected, at any position, also for audio and missing assets", () => {
    for (const cp of codes) {
      const ch = String.fromCodePoint(cp);
      for (const id of [`${ch}clip`, `cl${ch}ip`, `clip${ch}`]) {
        for (const extra of [{}, { kind: "audio" as const }, { missing: true }]) {
          const r = planAutoCut({ ...smallInput(), pool: [{ ...poolWith(id)[0]!, ...extra }] });
          expect(r.ok, `U+${cp.toString(16)} ${JSON.stringify(extra)}`).toBe(false);
          if (!r.ok) expect(r.error.code).toBe("INVALID_POOL");
        }
      }
    }
  });
  it("normal Unicode ids stay valid", () => {
    for (const id of ["äöü", "素材 01.mp4", "clip 🎬", "a-b_c.mp4", "Ünïcode", "عربى", "ñ"]) {
      const r = planAutoCut({ ...smallInput(), pool: poolWith(id) }, { sourceMode: "pool" });
      expect(r.ok, id).toBe(true);
    }
  });
  it("the error does not echo the id", () => {
    const r = planAutoCut({ ...smallInput(), pool: poolWith("evil\u061c") });
    if (!r.ok) expect(r.error.message).not.toContain("evil");
  });
});

// ---------------------------------------------------------------------------
// N6: 24 h cap for every pool entry
// ---------------------------------------------------------------------------

describe("N6: the 24 h cap holds for every pool entry", () => {
  const over = MAX_AUTO_CUT_ASSET_DURATION_MS + 1;
  it("audio, missing, video and image entries above 24 h fail closed, exactly 24 h is fine", () => {
    for (const a of [
      { id: "s", kind: "audio" as const, durationMs: over },
      { id: "m", kind: "video" as const, durationMs: over, missing: true },
      { id: "m2", kind: "image" as const, durationMs: over, missing: true },
      { id: "v", kind: "video" as const, durationMs: over },
      { id: "i", kind: "image" as const, durationMs: over },
      { id: "inf", kind: "audio" as const, durationMs: Infinity },
    ]) {
      const r = planAutoCut({ ...smallInput(), pool: [{ id: "ok", kind: "video", durationMs: 5000 }, a] });
      expect(r.ok, a.id).toBe(false);
      if (!r.ok) expect(r.error.code).toBe("INVALID_POOL");
    }
    for (const a of [
      { id: "s", kind: "audio" as const, durationMs: MAX_AUTO_CUT_ASSET_DURATION_MS },
      { id: "m", kind: "video" as const, durationMs: MAX_AUTO_CUT_ASSET_DURATION_MS, missing: true },
    ]) {
      const r = planAutoCut({ ...smallInput(), pool: [{ id: "ok", kind: "video", durationMs: 5000 }, a] }, { sourceMode: "pool" });
      expect(r.ok, a.id).toBe(true);
    }
  });
  it("a missing asset above 24 h no longer ends as POOL_EMPTY but as INVALID_POOL", () => {
    const r = planAutoCut({ ...smallInput(), pool: [{ id: "m", kind: "video", durationMs: over, missing: true }] }, { sourceMode: "pool" });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe("INVALID_POOL");
  });
  it("deep frozen inputs: typed error, no mutation", () => {
    const input = JSON.parse(JSON.stringify({ ...smallInput(), pool: [{ id: "s", kind: "audio", durationMs: over }] })) as AutoCutInput;
    const freeze = (v: unknown): void => {
      if (v && typeof v === "object" && !Object.isFrozen(v)) {
        Object.freeze(v);
        for (const k of Object.keys(v)) freeze((v as Record<string, unknown>)[k]);
      }
    };
    freeze(input);
    const before = JSON.stringify(input);
    const r = planAutoCut(input);
    expect(r.ok).toBe(false);
    expect(JSON.stringify(input)).toBe(before);
  });
});
