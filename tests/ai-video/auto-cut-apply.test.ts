import { describe, expect, it } from "vitest";
import {
  AUTOCUT_ID_PREFIX,
  AUTOCUT_SUPPORTED_PLAN_VERSIONS,
  autoCutProject,
  autoCutTag,
  isAutoCutId,
  validateAutoCutPlan,
} from "../../src/ai-video/autoCutApply";
import {
  AUTO_CUT_VERSION,
  autoCutInputFrom,
  planAutoCut,
  type AutoCutInput,
  type AutoCutLabel,
  type AutoCutOptions,
  type AutoCutPlan,
  type AutoCutPoolAsset,
} from "../../src/ai-video/autoCutPlanner";
import { applyAutoCut, applyRedo, applyUndo, createSession, openSerialized, projectJson, type Session } from "../../src/app/session";
import { createMemoryBlobStore } from "../../src/core/persistence";
import { exportPictureKind, jobFromProject, videoClipAt } from "../../src/core/exporter";
import { visualizerEventAt, visualizerEventsOf } from "../../src/core/visualizer";
import { isVisualizerSceneId } from "../../src/core/models";
import type { Clip, MediaAsset, Project } from "../../src/core/models";
import { analyzeStemSamples, mixToMono, parseWav } from "../../src/ai-video/stemBeatSlicer";
import { detectSections } from "../../src/ai-video/stemSections";
import { asset, clip } from "../helpers";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function grid(specs: { label: AutoCutLabel; bars: number; energy?: number }[], bpm = 120): AutoCutInput {
  const beat = 60 / bpm;
  const total = specs.reduce((a, s) => a + s.bars, 0);
  const beats = Array.from({ length: total * 4 }, (_, i) => ({ time: i * beat, beatPosition: (i % 4) + 1 }));
  let bar = 0;
  const sections = specs.map((s, i) => {
    const start = bar * 4 * beat;
    bar += s.bars;
    return { index: i, label: s.label, startTime: start, endTime: bar * 4 * beat };
  });
  const scenes = sections.map((s, i) => ({ startTime: s.startTime, endTime: s.endTime, energy: specs[i]!.energy ?? 0.5 }));
  return { duration: bar * 4 * beat, beatsPerBar: 4, beats, sections, scenes };
}

const SONG = [
  { label: "intro" as const, bars: 4, energy: 0.2 },
  { label: "buildup" as const, bars: 4, energy: 0.5 },
  { label: "drop" as const, bars: 8, energy: 0.9 },
  { label: "breakdown" as const, bars: 4, energy: 0.3 },
  { label: "outro" as const, bars: 4, energy: 0.2 },
];

function planOf(input: AutoCutInput, options?: AutoCutOptions): AutoCutPlan {
  const r = planAutoCut(input, options);
  if (!r.ok) throw new Error(r.error.code);
  return r.plan;
}

const VIDEOS: MediaAsset[] = [
  asset({ id: "v-a", kind: "video", durationMs: 60_000, hasAudio: true, objectUrl: "blob:a" }),
  asset({ id: "v-b", kind: "video", durationMs: 90_000, hasAudio: false, objectUrl: "blob:b" }),
  asset({ id: "img", kind: "image", durationMs: 5000, objectUrl: "blob:i" }),
];
const POOL: AutoCutPoolAsset[] = VIDEOS.map((a) => ({ id: a.id, kind: a.kind as "video" | "image", durationMs: a.durationMs }));

function sessionWith(patch: Partial<Project> = {}): Session {
  const s = createSession(createMemoryBlobStore());
  return { ...s, project: { ...s.project, ...patch } };
}

const input = grid(SONG);
const visPlan = planOf(input);
const poolInput = { ...input, pool: POOL };
const poolPlan = planOf(poolInput);

function unchangedExceptError(before: Session, after: Session) {
  expect(after.project).toBe(before.project);
  expect(after.history).toBe(before.history);
  expect(after.history.past.length).toBe(before.history.past.length);
  expect(after.error).not.toBeNull();
}

// ---------------------------------------------------------------------------
// VIS only
// ---------------------------------------------------------------------------

describe("applyAutoCut: VIS only", () => {
  const base = sessionWith();
  const done = applyAutoCut(base, visPlan);

  it("writes one VIS event per shot, sorted, gapless, non overlapping, sanitized", () => {
    expect(done.error).toBeNull();
    const ev = visualizerEventsOf(done.project);
    expect(ev.length).toBe(visPlan.shots.length);
    expect(done.project.clips).toEqual([]);
    for (let i = 0; i < ev.length; i++) {
      const s = visPlan.shots[i]!;
      expect(ev[i]!.startMs).toBe(s.startMs);
      expect(ev[i]!.durationMs).toBe(s.durationMs);
      expect(isVisualizerSceneId(ev[i]!.sceneId)).toBe(true);
      expect(ev[i]!.id.startsWith(AUTOCUT_ID_PREFIX)).toBe(true);
      expect(isAutoCutId(ev[i]!.id)).toBe(true);
      if (i > 0) expect(ev[i]!.startMs).toBe(ev[i - 1]!.startMs + ev[i - 1]!.durationMs);
    }
    expect(new Set(ev.map((e) => e.id)).size).toBe(ev.length);
    expect(done.project.visualizer.enabled).toBe(true);
    expect(done.project.visualizer.muted).toBe(false);
  });

  it("is exactly ONE history entry; undo restores the project exactly, redo reapplies", () => {
    expect(done.history.past.length).toBe(base.history.past.length + 1);
    expect(done.status).toContain("Auto-Cut applied");
    const undone = applyUndo(done);
    expect(undone.project).toEqual(base.project);
    expect(undone.history.past.length).toBe(base.history.past.length);
    const redone = applyRedo(undone);
    expect(redone.project).toEqual(done.project);
  });

  it("does not touch tracks, transitions, markers, playhead, IN/OUT or other fields", () => {
    const p = done.project;
    expect(p.tracks).toEqual(base.project.tracks);
    expect(p.transitions).toEqual([]);
    expect(p.markers).toEqual(base.project.markers);
    expect(p.playheadMs).toBe(base.project.playheadMs);
    expect(p.inPointMs).toBe(base.project.inPointMs);
    expect(p.outPointMs).toBe(base.project.outPointMs);
    expect(p.updatedAt).toBe(base.project.updatedAt);
    expect(p.schemaVersion).toBe(5);
  });

  it("is deterministic: same plan, same project JSON, ids stable", () => {
    const again = applyAutoCut(sessionWith({ id: base.project.id, createdAt: base.project.createdAt, updatedAt: base.project.updatedAt }), visPlan);
    expect(JSON.stringify(visualizerEventsOf(again.project))).toBe(JSON.stringify(visualizerEventsOf(done.project)));
    expect(autoCutTag(visPlan.shots)).toBe(autoCutTag(planOf(input).shots));
  });

  it("uses no Math.random, Date.now or randomUUID", () => {
    const replaceBase = sessionWith({ visualizer: { ...base.project.visualizer, events: [{ id: "x", sceneId: "pulse-orb", startMs: 0, durationMs: 100 }] } });
    const rnd = Math.random;
    const now = Date.now;
    const uuid = globalThis.crypto?.randomUUID;
    Math.random = () => {
      throw new Error("Math.random used");
    };
    Date.now = () => {
      throw new Error("Date.now used");
    };
    if (globalThis.crypto) (globalThis.crypto as { randomUUID: () => string }).randomUUID = () => {
      throw new Error("randomUUID used");
    };
    try {
      expect(applyAutoCut(base, visPlan).error).toBeNull();
      expect(applyAutoCut(replaceBase, visPlan, { replaceExisting: true }).error).toBeNull();
    } finally {
      Math.random = rnd;
      Date.now = now;
      if (globalThis.crypto && uuid) (globalThis.crypto as { randomUUID: unknown }).randomUUID = uuid;
    }
  });

  it("stamp sets updatedAt, a bad stamp fails closed", () => {
    const stamped = applyAutoCut(base, visPlan, { stamp: "2026-11-28T18:00:00.000Z" });
    expect(stamped.project.updatedAt).toBe("2026-11-28T18:00:00.000Z");
    const bad = applyAutoCut(base, visPlan, { stamp: "not a date" });
    unchangedExceptError(base, bad);
    expect(bad.error).toContain("AUTOCUT_INVALID_OPTIONS");
  });

  it("survives a save and reload (schema unchanged)", () => {
    const text = projectJson(done);
    const reopened = openSerialized(sessionWith(), text);
    expect(visualizerEventsOf(reopened.project)).toEqual(visualizerEventsOf(done.project));
    expect(reopened.project.schemaVersion).toBe(5);
  });

  it("module pins the planner version", () => {
    expect(AUTOCUT_SUPPORTED_PLAN_VERSIONS).toContain(AUTO_CUT_VERSION);
  });
});

// ---------------------------------------------------------------------------
// Pool (media on V1)
// ---------------------------------------------------------------------------

describe("applyAutoCut: pool shots become V1 clips", () => {
  const base = sessionWith({ assets: VIDEOS });
  const done = applyAutoCut(base, poolPlan);

  it("creates gapless V1 clips with their own source windows, hard cuts, no A tracks, no transitions", () => {
    expect(done.error).toBeNull();
    const clips = done.project.clips.filter((c) => c.trackId === "V1").sort((a, b) => a.startMs - b.startMs);
    expect(clips.length).toBe(poolPlan.shots.length);
    expect(done.project.clips.length).toBe(clips.length);
    expect(done.project.clips.some((c) => c.trackId.startsWith("A") || c.trackId.startsWith("a_"))).toBe(false);
    expect(done.project.transitions).toEqual([]);
    for (let i = 0; i < clips.length; i++) {
      const s = poolPlan.shots[i]!;
      const c = clips[i]!;
      expect(c.startMs).toBe(s.startMs);
      expect(c.durationMs).toBe(s.durationMs);
      expect(c.rate).toBe(1);
      expect(c.gain).toBe(1);
      expect(c.linkId).toBeUndefined();
      expect(isAutoCutId(c.id)).toBe(true);
      if (s.source.kind !== "vis") {
        expect(c.assetId).toBe(s.source.assetId);
        expect(c.sourceInMs).toBe(s.source.sourceInMs);
        expect(c.sourceOutMs).toBe(s.source.sourceOutMs);
      }
      if (i > 0) expect(c.startMs).toBe(clips[i - 1]!.startMs + clips[i - 1]!.durationMs);
    }
    expect(visualizerEventsOf(done.project)).toEqual([]);
  });

  it("mutes V1 (picture stays) because a placed video has sound; silenceMediaAudio false keeps V1 as is", () => {
    expect(done.project.tracks.find((t) => t.id === "V1")!.muted).toBe(true);
    expect(done.project.tracks.filter((t) => t.id !== "V1")).toEqual(base.project.tracks.filter((t) => t.id !== "V1"));
    const keep = applyAutoCut(base, poolPlan, { silenceMediaAudio: false });
    expect(keep.project.tracks.find((t) => t.id === "V1")!.muted).toBe(false);
    const job = jobFromProject(done.project);
    const v1 = job.tracks.find((t) => t.id === "V1")!;
    expect(v1.clips.length).toBe(poolPlan.shots.length);
    for (const c of v1.clips) {
      expect(c.gain).toBe(0);
      expect(c.videoGain).toBe(1);
    }
  });

  it("images only: V1 stays unmuted", () => {
    const imgs = [asset({ id: "img", kind: "image", durationMs: 5000, objectUrl: "blob:i" })];
    const p = planOf({ ...input, pool: [{ id: "img", kind: "image", durationMs: 5000 }] });
    const r = applyAutoCut(sessionWith({ assets: imgs }), p);
    expect(r.error).toBeNull();
    expect(r.project.tracks.find((t) => t.id === "V1")!.muted).toBe(false);
  });

  it("one undo restores exactly, redo reapplies, one history entry", () => {
    expect(done.history.past.length).toBe(1);
    expect(applyUndo(done).project).toEqual(base.project);
    expect(applyRedo(applyUndo(done)).project).toEqual(done.project);
  });

  it("mixed plan: short video leaves VIS filler events, clips and events never share a time", () => {
    const shortAssets = [asset({ id: "short", kind: "video", durationMs: 1000, hasAudio: false, objectUrl: "blob:s" })];
    const p = planOf({ ...input, pool: [{ id: "short", kind: "video", durationMs: 1000 }] });
    expect(p.stats.visShots).toBeGreaterThan(0);
    expect(p.stats.mediaShots).toBeGreaterThan(0);
    const r = applyAutoCut(sessionWith({ assets: shortAssets }), p);
    expect(r.error).toBeNull();
    const ev = visualizerEventsOf(r.project);
    expect(ev.length).toBe(p.stats.visShots);
    for (const e of ev) {
      for (const c of r.project.clips) {
        expect(e.startMs < c.startMs + c.durationMs && e.startMs + e.durationMs > c.startMs).toBe(false);
      }
    }
    const sorted = [...ev].sort((a, b) => a.startMs - b.startMs);
    for (let i = 1; i < sorted.length; i++) expect(sorted[i]!.startMs).toBeGreaterThanOrEqual(sorted[i - 1]!.startMs + sorted[i - 1]!.durationMs);
  });
});

// ---------------------------------------------------------------------------
// Fail closed
// ---------------------------------------------------------------------------

describe("applyAutoCut: re-validation fails closed, nothing is written", () => {
  const base = sessionWith({ assets: VIDEOS });
  const codeOf = (s: Session) => (s.error ?? "").split(":")[0];
  const clone = (): AutoCutPlan => JSON.parse(JSON.stringify(poolPlan)) as AutoCutPlan;

  it("forged or damaged plans", () => {
    const cases: [string, (p: AutoCutPlan) => unknown, string][] = [
      ["version", (p) => ((p as { version: string }).version = "x"), "AUTOCUT_INVALID_PLAN"],
      ["no shots", (p) => (p.shots = []), "AUTOCUT_INVALID_PLAN"],
      ["gap", (p) => (p.shots[1]!.startMs += 5), "AUTOCUT_INVALID_PLAN"],
      ["bad index", (p) => (p.shots[2]!.index = 9), "AUTOCUT_INVALID_PLAN"],
      ["duration mismatch", (p) => (p.shots[0]!.durationMs += 1), "AUTOCUT_INVALID_PLAN"],
      ["negative start", (p) => (p.shots[0]!.startMs = -1), "AUTOCUT_INVALID_PLAN"],
      ["non integer", (p) => (p.shots[0]!.endMs += 0.5), "AUTOCUT_INVALID_PLAN"],
      ["window mismatch", (p) => ((p.shots[0]!.source as { sourceOutMs: number }).sourceOutMs += 1), "AUTOCUT_INVALID_PLAN"],
      ["past asset end", (p) => {
        const s = p.shots.find((x) => x.source.kind === "video")!;
        (s.source as { sourceInMs: number; sourceOutMs: number }).sourceInMs = 59_999_000;
        (s.source as { sourceOutMs: number }).sourceOutMs = 59_999_000 + s.durationMs;
      }, "AUTOCUT_INVALID_PLAN"],
      ["unknown asset", (p) => ((p.shots[0]!.source as { assetId: string }).assetId = "nope"), "AUTOCUT_ASSET_MISSING"],
      ["wrong kind", (p) => {
        const s = p.shots.find((x) => x.source.kind === "image") ?? p.shots[0]!;
        (s.source as { kind: string; assetId: string }).kind = "video";
        (s.source as { assetId: string }).assetId = "img";
      }, "AUTOCUT_ASSET_MISSING"],
      ["lane mismatch", (p) => ((p.shots[0]! as { lane: string }).lane = "VIS"), "AUTOCUT_INVALID_PLAN"],
      ["unknown kind", (p) => ((p.shots[0]!.source as { kind: string }).kind = "gif"), "AUTOCUT_INVALID_PLAN"],
    ];
    for (const [name, mutate, code] of cases) {
      const p = clone();
      mutate(p);
      const r = applyAutoCut(base, p);
      expect(codeOf(r), name).toBe(code);
      unchangedExceptError(base, r);
    }
    const vis = JSON.parse(JSON.stringify(visPlan)) as AutoCutPlan;
    (vis.shots[0]!.source as { sceneId: string }).sceneId = "resonance-dunes";
    const visBase = sessionWith();
    const r = applyAutoCut(visBase, vis);
    expect(codeOf(r)).toBe("AUTOCUT_INVALID_PLAN");
    unchangedExceptError(visBase, r);
    for (const junk of [null, undefined, 5, "x", {}, { version: "autocut-1.0.0", shots: "x" }]) {
      const rr = applyAutoCut(base, junk as never);
      expect(codeOf(rr)).toBe("AUTOCUT_INVALID_PLAN");
      unchangedExceptError(base, rr);
    }
  });

  it("a missing asset in the project fails closed (project differs from the plan)", () => {
    const empty = sessionWith({ assets: [] });
    const r = applyAutoCut(empty, poolPlan);
    expect(codeOf(r)).toBe("AUTOCUT_ASSET_MISSING");
    unchangedExceptError(empty, r);
    const gone = sessionWith({ assets: VIDEOS.map((a) => ({ ...a, missing: true })) });
    expect(codeOf(applyAutoCut(gone, poolPlan))).toBe("AUTOCUT_ASSET_MISSING");
  });

  it("invalid options fail closed", () => {
    for (const o of [{ replaceExisting: "yes" }, { silenceMediaAudio: 1 }, { stamp: 5 }, null]) {
      const r = applyAutoCut(base, poolPlan, o as never);
      expect(codeOf(r)).toBe("AUTOCUT_INVALID_OPTIONS");
      unchangedExceptError(base, r);
    }
  });

  it("validateAutoCutPlan and autoCutProject never throw on garbage", () => {
    expect(() => validateAutoCutPlan(base.project, null as never)).not.toThrow();
    expect(() => autoCutProject(base.project, {} as never)).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// Existing content
// ---------------------------------------------------------------------------

describe("applyAutoCut: existing content in the target range", () => {
  const offset = 10_000;
  const plan = planOf(poolInput, { timelineOffsetMs: offset });
  const rs = plan.shots[0]!.startMs;
  const re = plan.shots[plan.shots.length - 1]!.endMs;
  const longClip: Clip = clip({ id: "long", assetId: "v-b", trackId: "V1", startMs: 0, durationMs: 120_000, sourceInMs: 1000, sourceOutMs: 121_000 });
  const withClip = sessionWith({ assets: VIDEOS, clips: [longClip] });

  it("default: refuses (V1 clip, VIS event, VIS cue) and writes nothing", () => {
    const r = applyAutoCut(withClip, plan);
    expect(r.error).toContain("AUTOCUT_TARGET_NOT_EMPTY");
    unchangedExceptError(withClip, r);
    const visOnly = planOf(input, { timelineOffsetMs: offset });
    const ev = sessionWith({ visualizer: { ...sessionWith().project.visualizer, events: [{ id: "u1", sceneId: "pulse-orb", startMs: rs - 100, durationMs: 200 }] } });
    expect(applyAutoCut(ev, visOnly).error).toContain("AUTOCUT_TARGET_NOT_EMPTY");
    const cue = sessionWith({ visualizer: { ...sessionWith().project.visualizer, cues: [{ startMs: rs + 5, sceneId: "pulse-orb" }] } });
    expect(applyAutoCut(cue, visOnly).error).toContain("AUTOCUT_TARGET_NOT_EMPTY");
    // content outside the range is fine
    const outside = sessionWith({ visualizer: { ...sessionWith().project.visualizer, events: [{ id: "u2", sceneId: "pulse-orb", startMs: 0, durationMs: rs }] } });
    expect(applyAutoCut(outside, visOnly).error).toBeNull();
  });

  it("replaceExisting: clears only the range, splits a spanning clip, all in ONE history entry", () => {
    const r = applyAutoCut(withClip, plan, { replaceExisting: true });
    expect(r.error).toBeNull();
    expect(r.history.past.length).toBe(withClip.history.past.length + 1);
    const v1 = r.project.clips.filter((c) => c.trackId === "V1").sort((a, b) => a.startMs - b.startMs);
    const left = v1.find((c) => c.id === "long")!;
    const right = v1.find((c) => c.id === "long~r")!;
    expect(left.startMs).toBe(0);
    expect(left.durationMs).toBe(rs);
    expect(left.sourceInMs).toBe(1000);
    expect(left.sourceOutMs).toBe(1000 + rs);
    expect(right.startMs).toBe(re);
    expect(right.durationMs).toBe(120_000 - re);
    expect(right.sourceInMs).toBe(1000 + re);
    expect(right.sourceOutMs).toBe(121_000);
    const mid = v1.filter((c) => c.startMs >= rs && c.startMs < re);
    expect(mid.length).toBe(plan.shots.length);
    expect(mid.every((c) => isAutoCutId(c.id))).toBe(true);
    for (let i = 1; i < v1.length; i++) expect(v1[i]!.startMs).toBe(v1[i - 1]!.startMs + v1[i - 1]!.durationMs);
    expect(applyUndo(r).project).toEqual(withClip.project);
  });

  it("replaceExisting: a clip fully inside the range is removed together with its transitions", () => {
    const inside = clip({ id: "in", assetId: "v-a", trackId: "V1", startMs: rs + 100, durationMs: 500 });
    const inside2 = clip({ id: "in2", assetId: "v-a", trackId: "V2", startMs: rs + 100, durationMs: 500 });
    const tr = { id: "t1", type: "crossfade" as const, startMs: rs + 100, durationMs: 100, sourceAClipId: "in", sourceBClipId: "in2", audioMode: "cut" as const, audioDurationMs: 0 };
    const s = sessionWith({ assets: VIDEOS, clips: [inside, inside2], transitions: [tr] });
    const r = applyAutoCut(s, plan, { replaceExisting: true });
    expect(r.error).toBeNull();
    expect(r.project.clips.some((c) => c.id === "in")).toBe(false);
    expect(r.project.clips.some((c) => c.id === "in2")).toBe(true);
    expect(r.project.transitions).toEqual([]);
    expect(applyUndo(r).project).toEqual(s.project);
  });

  it("replaceExisting: trims VIS events that stick out, drops inside ones, removes cues in range", () => {
    const visOnly = planOf(input, { timelineOffsetMs: offset });
    const events = [
      { id: "e-left", sceneId: "pulse-orb" as const, startMs: rs - 1000, durationMs: 1500 },
      { id: "e-in", sceneId: "pulse-orb" as const, startMs: rs + 1000, durationMs: 500 },
      { id: "e-span", sceneId: "lexi" as const, startMs: re - 500, durationMs: 5000 },
    ];
    const cues = [{ startMs: rs + 20, sceneId: "pulse-orb" as const }, { startMs: 10, sceneId: "lexi" as const }];
    const s = sessionWith({ visualizer: { ...sessionWith().project.visualizer, events, cues } });
    const r = applyAutoCut(s, visOnly, { replaceExisting: true });
    expect(r.error).toBeNull();
    const ev = visualizerEventsOf(r.project);
    expect(ev.find((e) => e.id === "e-left")).toEqual({ id: "e-left", sceneId: "pulse-orb", startMs: rs - 1000, durationMs: 1000 });
    expect(ev.some((e) => e.id === "e-in")).toBe(false);
    expect(ev.find((e) => e.id === "e-span")).toEqual({ id: "e-span", sceneId: "lexi", startMs: re, durationMs: 4500 });
    expect(r.project.visualizer.cues).toEqual([{ startMs: 10, sceneId: "lexi" }]);
    for (let i = 1; i < ev.length; i++) expect(ev[i]!.startMs).toBeGreaterThanOrEqual(ev[i - 1]!.startMs + ev[i - 1]!.durationMs);
    expect(applyUndo(r).project).toEqual(s.project);
  });

  it("a spanning VIS event is split in two with a deterministic id", () => {
    const visOnly = planOf(input, { timelineOffsetMs: offset });
    const s = sessionWith({ visualizer: { ...sessionWith().project.visualizer, events: [{ id: "big", sceneId: "lexi", startMs: 0, durationMs: 200_000 }] } });
    const r = applyAutoCut(s, visOnly, { replaceExisting: true });
    expect(r.error).toBeNull();
    const ev = visualizerEventsOf(r.project);
    expect(ev.find((e) => e.id === "big")!.durationMs).toBe(rs);
    expect(ev.find((e) => e.id === "big~r")!.startMs).toBe(re);
  });

  it("locked or linked V1 clips are refused, an A track is never touched", () => {
    const locked = sessionWith({ assets: VIDEOS, clips: [{ ...longClip, locked: true }] });
    const a = applyAutoCut(locked, plan, { replaceExisting: true });
    expect(a.error).toContain("AUTOCUT_TARGET_LOCKED");
    unchangedExceptError(locked, a);
    const v = clip({ id: "vl", assetId: "v-a", trackId: "V1", startMs: 0, durationMs: 120_000, linkId: "L1" });
    const au = clip({ id: "al", assetId: "v-a", trackId: "A1", startMs: 0, durationMs: 120_000, linkId: "L1" });
    const linked = sessionWith({ assets: VIDEOS, clips: [v, au] });
    const b = applyAutoCut(linked, plan, { replaceExisting: true });
    expect(b.error).toContain("AUTOCUT_TARGET_LINKED");
    unchangedExceptError(linked, b);
  });

  it("an id collision fails closed", () => {
    const first = applyAutoCut(sessionWith({ assets: VIDEOS }), poolPlan);
    const dup = sessionWith({ assets: VIDEOS, clips: [clip({ id: first.project.clips[0]!.id, assetId: "v-a", trackId: "V2", startMs: 500_000, durationMs: 100 })] });
    const r = applyAutoCut(dup, poolPlan);
    expect(r.error).toContain("AUTOCUT_ID_COLLISION");
    unchangedExceptError(dup, r);
  });

  it("a project without V1 fails closed for media shots", () => {
    const s = sessionWith({ assets: VIDEOS });
    const noV1 = { ...s, project: { ...s.project, tracks: s.project.tracks.filter((t) => t.id !== "V1") } };
    const r = applyAutoCut(noV1, poolPlan);
    expect(r.error).toContain("AUTOCUT_NO_V1");
    unchangedExceptError(noV1, r);
  });
});

// ---------------------------------------------------------------------------
// Export job planning
// ---------------------------------------------------------------------------

function songClip(durationMs: number): { a: MediaAsset; c: Clip } {
  return {
    a: asset({ id: "song", kind: "audio", durationMs, hasAudio: true, objectUrl: "blob:song" }),
    c: clip({ id: "song-clip", assetId: "song", trackId: "A1", startMs: 0, durationMs }),
  };
}

function checkJob(project: Project, plan: AutoCutPlan, songMs: number): void {
  const job = jobFromProject(project);
  const fps = job.fps;
  const lastEnd = plan.shots[plan.shots.length - 1]!.endMs;
  expect(job.startMs).toBe(0);
  expect(job.durationMs).toBe(Math.max(songMs, lastEnd));
  expect(job.durationMs).toBeGreaterThanOrEqual(songMs);
  for (const s of plan.shots) {
    for (const t of [s.startMs - 1, s.startMs, s.startMs + 1, s.endMs - 1]) {
      if (t < 0) continue;
      const expectVis = s.lane === "VIS";
      const kind = exportPictureKind(job, t);
      expect(kind, `shot ${s.index} at ${t}`).toBe(expectVis ? "vis" : "video");
    }
    const at = s.startMs;
    if (s.source.kind === "vis") {
      expect(visualizerEventAt(job.visualizer, at)!.sceneId).toBe(s.source.sceneId);
    } else {
      const c = videoClipAt(job, at)!;
      expect(c.id.startsWith(AUTOCUT_ID_PREFIX)).toBe(true);
      expect(c.sourceInMs).toBe(s.source.sourceInMs);
      expect(c.endMs - c.startMs).toBe(s.durationMs);
    }
  }
  // every exported frame has a picture, no black frame inside the song
  const total = Math.max(1, Math.round((job.durationMs / 1000) * fps));
  for (let i = 0; i < total; i++) expect(exportPictureKind(job, (i / fps) * 1000)).not.toBe("black");
}

describe("applyAutoCut: export job planning covers the full song", () => {
  const songMs = Math.round(input.duration * 1000);
  const song = songClip(songMs);

  it("VIS only", () => {
    const s = sessionWith({ assets: [song.a], clips: [song.c] });
    const r = applyAutoCut(s, visPlan);
    expect(r.error).toBeNull();
    checkJob(r.project, visPlan, songMs);
  });

  it("pool (video, image, VIS filler)", () => {
    const short = asset({ id: "short", kind: "video", durationMs: 1000, hasAudio: false, objectUrl: "blob:s" });
    const p = planOf({ ...input, pool: [...POOL, { id: "short", kind: "video", durationMs: 1000 }] }, { rounding: "ceil" });
    const s = sessionWith({ assets: [song.a, ...VIDEOS, short], clips: [song.c] });
    const r = applyAutoCut(s, p);
    expect(r.error).toBeNull();
    checkJob(r.project, p, songMs);
  });

  it("with a timeline offset the plan starts where the song starts", () => {
    const p = planOf(input, { timelineOffsetMs: 4000 });
    const s = sessionWith({ assets: [song.a], clips: [{ ...song.c, startMs: 4000 }] });
    const r = applyAutoCut(s, p);
    const job = jobFromProject(r.project);
    expect(job.durationMs).toBe(4000 + songMs);
    expect(exportPictureKind(job, 4000)).toBe("vis");
    expect(exportPictureKind(job, 3999)).toBe("black");
  });
});

// ---------------------------------------------------------------------------
// Real song (env gated, audio never committed)
// ---------------------------------------------------------------------------

type MiniProc = { env?: Record<string, string | undefined>; getBuiltinModule?: (id: string) => unknown };
type MiniFs = { existsSync(p: string): boolean; readFileSync(p: string): Uint8Array };
const nodeProc = (globalThis as { process?: MiniProc }).process;
const nodeFs = nodeProc?.getBuiltinModule?.("node:fs") as MiniFs | undefined;
const MIX_WAV = nodeProc?.env?.SBS_MIX_WAV && nodeProc.env.SBS_MIX_WAV.length > 0 ? nodeProc.env.SBS_MIX_WAV : "/tmp/sbs/full-mix.wav";
const mixAvailable = !!nodeFs && nodeFs.existsSync(MIX_WAV);

describe.skipIf(!mixAvailable)("applyAutoCut: real full mix (local only, SBS_MIX_WAV, not committed)", () => {
  it("song in, plan, apply as one undo step, export job covers the whole song at every cut", () => {
    const buf = parseWav(new Uint8Array(nodeFs!.readFileSync(MIX_WAV)));
    const mono = mixToMono(buf);
    const slicer = analyzeStemSamples(mono, buf.sampleRate, { modelProfile: "wan-2.1" });
    const sec = detectSections(slicer, { mix: { samples: mono, sampleRate: buf.sampleRate } });
    expect(sec.status).toBe("OK");
    const songMs = Math.round(slicer.duration * 1000);
    const song = songClip(songMs);
    const lines: string[] = [];
    for (const rounding of ["nearest", "ceil"] as const) {
      for (const withPool of [false, true]) {
        const plan = planOf(autoCutInputFrom(slicer, sec.sections, withPool ? POOL : undefined), { rounding });
        const s = sessionWith({ assets: [song.a, ...VIDEOS], clips: [song.c] });
        const t0 = s.project;
        // the song check is on: the real plan overshoots the song by less than one frame and must be accepted
        const r = applyAutoCut(s, plan, { song: { assetId: "song", durationMs: songMs } });
        expect(r.error).toBeNull();
        expect(r.history.past.length).toBe(1);
        expect(applyUndo(r).project).toEqual(t0);
        expect(applyRedo(applyUndo(r)).project).toEqual(r.project);
        checkJob(r.project, plan, songMs);
        const job = jobFromProject(r.project);
        const frames = Math.round((job.durationMs / 1000) * job.fps);
        lines.push(
          `${rounding}/${withPool ? "pool" : "vis"}: shots=${plan.shots.length} events=${visualizerEventsOf(r.project).length} v1clips=${r.project.clips.filter((c) => c.trackId === "V1").length} job=${job.durationMs}ms (${frames} frames, song ${songMs}ms) v1muted=${r.project.tracks.find((t) => t.id === "V1")!.muted}`,
        );
      }
    }
    // eslint-disable-next-line no-console
    console.log(`AUTOCUT APPLY REAL SONG\n${lines.join("\n")}`);
  }, 180_000);
});
