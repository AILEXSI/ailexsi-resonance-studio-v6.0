import { describe, expect, it } from "vitest";
import {
  AUTOCUT_MAX_TIME_MS,
  autoCutProject,
  safeIdForMessage,
  validateAutoCutPlan,
  type AutoCutApplyOptions,
} from "../../src/ai-video/autoCutApply";
import { planAutoCut, type AutoCutInput, type AutoCutLabel, type AutoCutOptions, type AutoCutPlan, type AutoCutPoolAsset } from "../../src/ai-video/autoCutPlanner";
import { applyAutoCut, applyAutoCutDetailed, applyUndo, createSession, type Session } from "../../src/app/session";
import { createMemoryBlobStore } from "../../src/core/persistence";
import { sanitizeClip } from "../../src/core/project";
import { clipEndMs, FRAME_MS } from "../../src/core/models";
import type { Clip, MediaAsset, Project } from "../../src/core/models";
import { clipsOverlapMs, compositeVideoAt, contextFromProject, type Transition } from "../../src/core/transition";
import { asset, clip } from "../helpers";

// ---------------------------------------------------------------------------
// Fixtures (same song grid as auto-cut-apply.test.ts)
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
const input = grid(SONG);
const visPlan = planOf(input);
const poolPlan = planOf({ ...input, pool: POOL });

function sessionWith(patch: Partial<Project> = {}): Session {
  const s = createSession(createMemoryBlobStore());
  return { ...s, project: { ...s.project, ...patch } };
}

function deepFreeze<T>(v: T): T {
  if (v && typeof v === "object" && !Object.isFrozen(v)) {
    Object.freeze(v);
    for (const k of Object.keys(v as object)) deepFreeze((v as Record<string, unknown>)[k]);
  }
  return v;
}
const frozen = <T,>(v: T): T => deepFreeze(JSON.parse(JSON.stringify(v)) as T);
const planCopy = (p: AutoCutPlan): AutoCutPlan => JSON.parse(JSON.stringify(p)) as AutoCutPlan;

/** The fail closed contract on a deep frozen project and plan: typed code, nothing written, input unchanged. */
function expectRefused(project: Project, plan: AutoCutPlan, options: AutoCutApplyOptions, code: string): string {
  const fp = frozen(project);
  const fplan = frozen(plan);
  const before = JSON.stringify({ fp, fplan, options });
  const out = autoCutProject(fp, fplan, options);
  expect(out.ok).toBe(false);
  if (out.ok) throw new Error("unreachable");
  expect(out.error.code).toBe(code);
  expect(JSON.stringify({ fp, fplan, options })).toBe(before);
  const session = { ...sessionWith(), project: fp };
  const r = applyAutoCut(session, fplan, options);
  expect(r.error?.startsWith(`${code}:`)).toBe(true);
  expect(r.project).toBe(fp);
  expect(r.history).toBe(session.history);
  return out.error.message;
}

function expectOk(project: Project, plan: AutoCutPlan, options: AutoCutApplyOptions = {}) {
  const fp = frozen(project);
  const out = autoCutProject(fp, frozen(plan), options);
  if (!out.ok) throw new Error(`${out.error.code}: ${out.error.message}`);
  return out;
}

const re = poolPlan.shots[poolPlan.shots.length - 1]!.endMs;
const codesOf = (o: ReturnType<typeof expectOk>) => o.summary.warnings.map((w) => `${w.code}:${w.count}`);

// ---------------------------------------------------------------------------
// Security R1 (range, sanitizer parity, message hygiene, stamp)
// ---------------------------------------------------------------------------

describe("R1: timeline range", () => {
  const oneVis = (startMs: number, endMs: number): AutoCutPlan => ({
    ...planCopy(visPlan),
    shots: [{ ...planCopy(visPlan).shots[0]!, index: 0, startMs, endMs, durationMs: endMs - startMs }],
  });

  it("the limit is 24 h plus 1200 s", () => {
    expect(AUTOCUT_MAX_TIME_MS).toBe(24 * 3600 * 1000 + 1200 * 1000);
  });

  it("rejects any end or start beyond the limit, also Number.MAX_SAFE_INTEGER, fail closed", () => {
    const p = sessionWith().project;
    for (const [a, b] of [
      [0, AUTOCUT_MAX_TIME_MS + 1],
      [0, Number.MAX_SAFE_INTEGER],
      [AUTOCUT_MAX_TIME_MS + 1, AUTOCUT_MAX_TIME_MS + 2],
      [Number.MAX_SAFE_INTEGER - 5, Number.MAX_SAFE_INTEGER],
    ] as const) {
      const msg = expectRefused(p, oneVis(a, b), {}, "AUTOCUT_INVALID_PLAN");
      expect(msg).toContain("timeline range");
    }
  });

  it("a plan exactly at the limit passes validation, one ms more does not", () => {
    const p = sessionWith().project;
    expect(validateAutoCutPlan(p, oneVis(0, AUTOCUT_MAX_TIME_MS))).toBeNull();
    expect(validateAutoCutPlan(p, oneVis(0, AUTOCUT_MAX_TIME_MS + 1))?.code).toBe("AUTOCUT_INVALID_PLAN");
  });

  it("source windows beyond the limit are rejected (image shots)", () => {
    const p = sessionWith({ assets: VIDEOS }).project;
    const plan = planCopy(poolPlan);
    const s = plan.shots.find((x) => x.source.kind === "image") ?? plan.shots[0]!;
    const src = s.source as { kind: string; sourceInMs: number; sourceOutMs: number; assetId: string };
    src.kind = "image";
    src.assetId = "img";
    src.sourceInMs = AUTOCUT_MAX_TIME_MS + 1;
    src.sourceOutMs = AUTOCUT_MAX_TIME_MS + 1 + s.durationMs;
    expectRefused(p, plan, {}, "AUTOCUT_INVALID_PLAN");
  });
});

describe("R1: new V1 clips are exactly what the load sanitizer makes of them", () => {
  it("every written clip is sanitizeClip-stable (same fields, optional keys absent or undefined)", () => {
    const out = expectOk(sessionWith({ assets: VIDEOS }).project, poolPlan);
    const written = out.project.clips.filter((c) => c.trackId === "V1");
    expect(written.length).toBe(poolPlan.stats.mediaShots);
    for (const c of written) {
      const clean = sanitizeClip(JSON.parse(JSON.stringify(c)));
      expect(clean).toEqual(c);
    }
  });
});

describe("R1: message hygiene and stamp", () => {
  it("safeIdForMessage cuts at 64 characters and replaces control and bidi characters", () => {
    expect(safeIdForMessage("a".repeat(5000))).toBe(`${"a".repeat(64)}...`);
    expect(safeIdForMessage("ok")).toBe("ok");
    expect(safeIdForMessage("a\nb\u202ec\u0000")).toBe("a?b?c?");
    expect(safeIdForMessage(42)).toBe("number");
  });

  it("AUTOCUT_ASSET_MISSING does not echo a huge or hostile asset id", () => {
    const plan = planCopy(poolPlan);
    (plan.shots[0]!.source as { assetId: string }).assetId = `${"x".repeat(5000)}\n\u202eevil`;
    const msg = expectRefused(sessionWith({ assets: VIDEOS }).project, plan, {}, "AUTOCUT_ASSET_MISSING");
    expect(msg.length).toBeLessThan(200);
    expect(msg).toContain("...");
    // eslint-disable-next-line no-control-regex
    expect(/[\u0000-\u001f\u202e]/.test(msg)).toBe(false);
  });

  it("stamp: ISO 8601 only, bounded length, parsed with Date.parse", () => {
    const base = sessionWith({ assets: VIDEOS }).project;
    const ok = expectOk(base, visPlan, { stamp: "2026-11-28T10:00:00Z" });
    expect(ok.project.updatedAt).toBe("2026-11-28T10:00:00Z");
    expect(expectOk(base, visPlan, { stamp: "2026-11-28T10:00:00.123+01:00" }).project.updatedAt).toBe("2026-11-28T10:00:00.123+01:00");
    for (const stamp of ["2026-11-28", "Nov 28 2026", "28 Nov 2026 10:00 GMT", "2026-13-45T00:00:00Z", `2026-11-28T10:00:00Z${" ".repeat(100)}`, "", 5]) {
      expectRefused(base, visPlan, { stamp: stamp as never }, "AUTOCUT_INVALID_OPTIONS");
    }
    expect(expectOk(base, visPlan).project.updatedAt).toBe(base.updatedAt);
  });
});

// ---------------------------------------------------------------------------
// Transition geometry on trimmed edge clips (QA focus)
// ---------------------------------------------------------------------------

function tr(id: string, a: string, b: string, startMs: number, durationMs: number): Transition {
  return { id, type: "crossfade", startMs, durationMs, sourceAClipId: a, sourceBClipId: b, audioMode: "cut", audioDurationMs: 0 };
}

describe("Transitions of trimmed edge clips stay valid", () => {
  const offset = 10_000;
  const plan = planOf({ ...input, pool: POOL }, { timelineOffsetMs: offset });
  const prs = plan.shots[0]!.startMs;
  const pre = plan.shots[plan.shots.length - 1]!.endMs;

  /** Every transition must lie inside the overlap of its two clips, and compositing inside it only uses clips that cover that time. */
  function expectGeometry(p: Project): void {
    const ctx = contextFromProject(p);
    for (const t of p.transitions ?? []) {
      const a = p.clips.find((c) => c.id === t.sourceAClipId)!;
      const b = p.clips.find((c) => c.id === t.sourceBClipId)!;
      expect(a && b, t.id).toBeTruthy();
      const ov = clipsOverlapMs(a, b)!;
      expect(ov, t.id).toBeTruthy();
      expect(t.startMs).toBeGreaterThanOrEqual(ov.startMs);
      expect(t.startMs + t.durationMs).toBeLessThanOrEqual(ov.startMs + ov.durationMs);
      for (const at of [t.startMs, t.startMs + Math.floor(t.durationMs / 2), t.startMs + t.durationMs - 1]) {
        for (const layer of compositeVideoAt(ctx, at).layers) {
          const c = p.clips.find((x) => x.id === layer.clipId)!;
          expect(c.startMs <= at && at < clipEndMs(c), `${t.id} @${at}`).toBe(true);
        }
      }
    }
  }

  const x: Clip = clip({ id: "X", assetId: "v-b", trackId: "V1", startMs: 0, durationMs: 120_000, sourceInMs: 0, sourceOutMs: 120_000 });
  const mk = (clips: Clip[], transitions: Transition[]) => sessionWith({ assets: VIDEOS, clips, transitions }).project;

  it("left trim: keeps a transition left of the range, drops those that reach into the cut-away part", () => {
    const keepClip = clip({ id: "Yk", assetId: "v-a", trackId: "V2", startMs: 2000, durationMs: 3000 });
    const cross = clip({ id: "Yc", assetId: "v-a", trackId: "V2", startMs: prs - 500, durationMs: 1000 });
    const right = clip({ id: "Yr", assetId: "v-a", trackId: "V2", startMs: pre + 1000, durationMs: 6000 });
    const flush = clip({ id: "Yf", assetId: "v-a", trackId: "V2", startMs: prs - 3000, durationMs: 2500 });
    const project = mk(
      [x, keepClip, cross, right, flush],
      [
        tr("t-keep", "Yk", "X", 2000, 3000), // fully left of the range
        tr("t-cross", "Yc", "X", prs - 500, 1000), // reaches into the range
        tr("t-right", "X", "Yr", pre + 1000, 2000), // right of the range, X keeps only the left part
        tr("t-flush", "Yf", "X", prs - 3000, 2500), // fully left, ends before the cut
      ],
    );
    const out = expectOk(project, plan, { replaceExisting: true });
    expect(out.project.transitions!.map((t) => t.id).sort()).toEqual(["t-flush", "t-keep"]);
    expect(out.summary.transitionsRemoved).toBe(2);
    expect(out.summary.clipsTrimmed).toBe(1);
    expectGeometry(out.project);
    // Undo through the session restores all four.
    const s: Session = { ...sessionWith(), project };
    const r = applyAutoCut(s, plan, { replaceExisting: true });
    expect(r.error).toBeNull();
    expect(applyUndo(r).project.transitions!.length).toBe(4);
    expect(applyUndo(r).project).toEqual(project);
  });

  it("right trim only: a clip that starts inside the range keeps its id and only transitions inside its remainder survive", () => {
    const z: Clip = clip({ id: "Z", assetId: "v-b", trackId: "V1", startMs: prs + 100, durationMs: pre - prs + 9000, sourceInMs: 500, sourceOutMs: 500 + pre - prs + 9000 });
    const inside = clip({ id: "Wi", assetId: "v-a", trackId: "V2", startMs: pre + 1000, durationMs: 3000 });
    const across = clip({ id: "Wa", assetId: "v-a", trackId: "V2", startMs: pre - 200, durationMs: 1000 });
    const project = mk([z, inside, across], [tr("t-in", "Wi", "Z", pre + 1000, 2000), tr("t-across", "Wa", "Z", pre - 200, 700)]);
    const out = expectOk(project, plan, { replaceExisting: true });
    const zNow = out.project.clips.find((c) => c.id === "Z")!;
    expect(zNow.startMs).toBe(pre);
    expect(zNow.sourceInMs).toBe(500 + (pre - (prs + 100)));
    expect(out.project.transitions!.map((t) => t.id)).toEqual(["t-in"]);
    expect(out.summary.transitionsRemoved).toBe(1);
    expectGeometry(out.project);
  });

  it("a spanning clip is split: the transition stays with the left piece only if it fits there", () => {
    const tail = clip({ id: "Yt", assetId: "v-a", trackId: "V2", startMs: pre + 500, durationMs: 4000 });
    const head = clip({ id: "Yh", assetId: "v-a", trackId: "V2", startMs: 1000, durationMs: 3000 });
    const project = mk([x, tail, head], [tr("t-tail", "Yt", "X", pre + 500, 3000), tr("t-head", "Yh", "X", 1000, 3000)]);
    const out = expectOk(project, plan, { replaceExisting: true });
    expect(out.project.clips.some((c) => c.id === "X~r")).toBe(true);
    expect(out.project.transitions!.map((t) => t.id)).toEqual(["t-head"]);
    expectGeometry(out.project);
  });

  it("transitions of untouched clips and without replaceExisting are not touched", () => {
    const far = clip({ id: "Far", assetId: "v-b", trackId: "V1", startMs: 200_000, durationMs: 4000 });
    const farV2 = clip({ id: "FarV2", assetId: "v-a", trackId: "V2", startMs: 201_000, durationMs: 4000 });
    const t = tr("t-far", "FarV2", "Far", 201_000, 3000);
    const project = mk([far, farV2], [t]);
    const out = expectOk(project, plan);
    expect(out.project.transitions).toEqual([t]);
    expect(out.summary.transitionsRemoved).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// QA N1: V1 mute side effect
// ---------------------------------------------------------------------------

describe("N1: the V1 mute warns about audible clips outside the range", () => {
  const userClip = (id: string, assetId: string, patch: Partial<Clip> = {}) =>
    clip({ id, assetId, trackId: "V1", startMs: 200_000, durationMs: 1000, sourceInMs: 0, sourceOutMs: 1000, ...patch });

  it("warns with the count, keeps the default mute", () => {
    const project = sessionWith({ assets: VIDEOS, clips: [userClip("u1", "v-a"), userClip("u2", "v-a", { startMs: 210_000 })] }).project;
    const out = expectOk(project, poolPlan);
    expect(out.summary.v1Muted).toBe(true);
    expect(out.project.tracks.find((t) => t.id === "V1")!.muted).toBe(true);
    const w = out.summary.warnings.find((x) => x.code === "AUTOCUT_V1_MUTE_AFFECTS_OUTSIDE_CLIPS")!;
    expect(w.count).toBe(2);
    expect(w.message).toContain("silenceMediaAudio");
  });

  it("session status carries the code and count, one undo step", () => {
    const s = sessionWith({ assets: VIDEOS, clips: [userClip("u1", "v-a")] });
    const r = applyAutoCut(s, poolPlan);
    expect(r.error).toBeNull();
    expect(r.status).toContain("AUTOCUT_V1_MUTE_AFFECTS_OUTSIDE_CLIPS:1");
    expect(r.history.past.length).toBe(s.history.past.length + 1);
  });

  it("no warning without audible outside clips, with the opt out, with an already muted V1", () => {
    const quiet = sessionWith({
      assets: VIDEOS,
      clips: [userClip("img1", "img"), userClip("vb", "v-b", { startMs: 210_000 }), userClip("off", "v-a", { startMs: 220_000, enabled: false })],
    }).project;
    // images, silent videos and disabled clips do not count
    const out = expectOk(quiet, poolPlan);
    const w = out.summary.warnings.find((x) => x.code === "AUTOCUT_V1_MUTE_AFFECTS_OUTSIDE_CLIPS");
    expect(w).toBeUndefined();
    const loud = sessionWith({ assets: VIDEOS, clips: [userClip("u1", "v-a")] }).project;
    const optOut = expectOk(loud, poolPlan, { silenceMediaAudio: false });
    expect(optOut.summary.v1Muted).toBe(false);
    expect(codesOf(optOut).some((c) => c.startsWith("AUTOCUT_V1_MUTE"))).toBe(false);
    const already = { ...loud, tracks: loud.tracks.map((t) => (t.id === "V1" ? { ...t, muted: true } : t)) };
    expect(codesOf(expectOk(already, poolPlan)).some((c) => c.startsWith("AUTOCUT_V1_MUTE"))).toBe(false);
  });

  it("clips trimmed or inside the range are not counted as outside", () => {
    const spanning = clip({ id: "span", assetId: "v-a", trackId: "V1", startMs: 0, durationMs: 50_000, sourceOutMs: 50_000 });
    const out = expectOk(sessionWith({ assets: VIDEOS, clips: [spanning] }).project, poolPlan, { replaceExisting: true });
    // one user clip with sound outside the range is one clip, however many pieces it is cut into (N10)
    const w = out.summary.warnings.find((x) => x.code === "AUTOCUT_V1_MUTE_AFFECTS_OUTSIDE_CLIPS");
    expect(re).toBeLessThan(50_000);
    expect(w?.count).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// QA N2: content above the plan
// ---------------------------------------------------------------------------

describe("N2: warnings when other content hides the plan", () => {
  it("VIS plan under a user V1 clip warns, still applies", () => {
    const project = sessionWith({
      assets: VIDEOS,
      clips: [clip({ id: "u", assetId: "v-b", trackId: "V1", startMs: 1000, durationMs: 4000, sourceOutMs: 4000 }), clip({ id: "far", assetId: "v-b", trackId: "V1", startMs: 100_000, durationMs: 1000 })],
    }).project;
    const out = expectOk(project, visPlan);
    expect(codesOf(out)).toContain("AUTOCUT_VIS_COVERED_BY_V1:1");
    expect(out.project.visualizer.events!.length).toBe(visPlan.shots.length);
    expect(out.project.clips.length).toBe(2);
  });

  it("VIS plan under a V2 clip warns", () => {
    const project = sessionWith({ assets: VIDEOS, clips: [clip({ id: "u2", assetId: "v-b", trackId: "V2", startMs: 0, durationMs: 60_000, sourceOutMs: 60_000 })] }).project;
    expect(codesOf(expectOk(project, visPlan))).toContain("AUTOCUT_VIS_COVERED_BY_V2:1");
  });

  it("a disabled clip does not hide anything", () => {
    const project = sessionWith({ assets: VIDEOS, clips: [clip({ id: "d", assetId: "v-b", trackId: "V1", startMs: 1000, durationMs: 4000, enabled: false })] }).project;
    expect(codesOf(expectOk(project, visPlan)).some((c) => c.startsWith("AUTOCUT_VIS_COVERED"))).toBe(false);
  });

  it("pool plan on V1 under an existing V2 clip warns once per clip, even if it spans many shots", () => {
    const project = sessionWith({
      assets: VIDEOS,
      clips: [
        clip({ id: "big", assetId: "v-a", trackId: "V2", startMs: 2000, durationMs: 20_000, sourceOutMs: 20_000 }),
        clip({ id: "after", assetId: "v-a", trackId: "V2", startMs: re + 10, durationMs: 1000 }),
      ],
    }).project;
    const out = expectOk(project, poolPlan);
    expect(codesOf(out)).toContain("AUTOCUT_V1_UNDER_V2:1");
    expect(out.summary.clipsAdded).toBe(poolPlan.stats.mediaShots);
  });

  it("no hiding content, no N2 warnings", () => {
    const out = expectOk(sessionWith({ assets: VIDEOS }).project, poolPlan);
    expect(codesOf(out).some((c) => c.startsWith("AUTOCUT_VIS_COVERED") || c.startsWith("AUTOCUT_V1_UNDER"))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// QA N3: plan against song
// ---------------------------------------------------------------------------

describe("N3: song check", () => {
  const planEnd = visPlan.shots[visPlan.shots.length - 1]!.endMs;
  const songAsset = (patch: Partial<MediaAsset> = {}) => asset({ id: "song", kind: "audio", durationMs: planEnd, hasAudio: true, objectUrl: "blob:song", ...patch });
  const proj = (a: MediaAsset[] = [songAsset()]) => sessionWith({ assets: a }).project;
  const song = (durationMs = planEnd) => ({ assetId: "song", durationMs });

  it("a matching song passes, no NOT_VERIFIED warning", () => {
    const out = expectOk(proj(), visPlan, { song: song() });
    expect(codesOf(out).some((c) => c.startsWith("AUTOCUT_SONG"))).toBe(false);
  });

  it("without song the apply still works and says so", () => {
    expect(codesOf(expectOk(proj(), visPlan))).toContain("AUTOCUT_SONG_NOT_VERIFIED:1");
  });

  it("refuses: asset missing, flagged missing, wrong kind", () => {
    expectRefused(proj([]), visPlan, { song: song() }, "AUTOCUT_SONG_MISMATCH");
    expectRefused(proj([songAsset({ missing: true })]), visPlan, { song: song() }, "AUTOCUT_SONG_MISMATCH");
    expectRefused(proj([songAsset({ kind: "video" })]), visPlan, { song: song() }, "AUTOCUT_SONG_MISMATCH");
    expectRefused(proj([songAsset({ id: "other" })]), visPlan, { song: song() }, "AUTOCUT_SONG_MISMATCH");
  });

  it("refuses: asset duration differs from the planned song by more than one frame, accepts within one frame", () => {
    expectRefused(proj([songAsset({ durationMs: planEnd + 100 })]), visPlan, { song: song() }, "AUTOCUT_SONG_MISMATCH");
    expectRefused(proj([songAsset({ durationMs: planEnd - 100 })]), visPlan, { song: song() }, "AUTOCUT_SONG_MISMATCH");
    const within = Math.floor(FRAME_MS);
    expectOk(proj([songAsset({ durationMs: planEnd + within })]), visPlan, { song: song() });
    expectOk(proj([songAsset({ durationMs: planEnd - within })]), visPlan, { song: song() });
    expectRefused(proj([songAsset({ durationMs: planEnd + Math.ceil(FRAME_MS) + 1 })]), visPlan, { song: song() }, "AUTOCUT_SONG_MISMATCH");
  });

  it("refuses a plan that runs more than one frame past the song, keeps the real 7 ms overshoot", () => {
    const short = (cut: number) => expectRefused(proj([songAsset({ durationMs: planEnd - cut })]), visPlan, { song: song(planEnd - cut) }, "AUTOCUT_SONG_MISMATCH");
    short(40);
    short(Math.ceil(FRAME_MS) + 1);
    expectOk(proj([songAsset({ durationMs: planEnd - 7 })]), visPlan, { song: song(planEnd - 7) });
  });

  it("the timeline offset is not part of the song length", () => {
    const off = planOf(input, { timelineOffsetMs: 2500 });
    const end = off.shots[off.shots.length - 1]!.endMs;
    expect(end).toBe(planEnd + 2500);
    expectOk(proj(), off, { song: song() });
    expectRefused(proj([songAsset({ durationMs: planEnd - 100 })]), off, { song: song(planEnd - 100) }, "AUTOCUT_SONG_MISMATCH");
  });

  it("invalid song options fail closed", () => {
    for (const s of [null, 5, {}, { assetId: "", durationMs: 1000 }, { assetId: "song", durationMs: 0 }, { assetId: "song", durationMs: 1.5 }, { assetId: "song", durationMs: AUTOCUT_MAX_TIME_MS + 1 }, { assetId: 5, durationMs: 1000 }]) {
      expectRefused(proj(), visPlan, { song: s as never }, "AUTOCUT_INVALID_OPTIONS");
    }
  });

  it("a plan without options cannot be matched to a song (fail closed)", () => {
    const p = planCopy(visPlan);
    delete (p as { options?: unknown }).options;
    expectRefused(proj(), p, { song: song() }, "AUTOCUT_INVALID_PLAN");
  });

  it("a wrong long asset id is cut in the message", () => {
    const msg = expectRefused(proj(), visPlan, { song: { assetId: "s".repeat(3000), durationMs: planEnd } }, "AUTOCUT_SONG_MISMATCH");
    expect(msg.length).toBeLessThan(250);
  });
});

// ---------------------------------------------------------------------------
// Re-QA N7 to N10
// ---------------------------------------------------------------------------

describe("N7: the song tolerance is one frame of the plan fps", () => {
  const gridFor = (songMs: number): AutoCutInput => {
    const dur = songMs / 1000;
    const beats = Array.from({ length: Math.floor(dur / 0.5) }, (_, i) => ({ time: i * 0.5, beatPosition: (i % 4) + 1 }));
    return { duration: dur, beatsPerBar: 4, beats, sections: [{ index: 0, label: "drop", startTime: 0, endTime: dur }], scenes: [{ startTime: 0, endTime: dur, energy: 0.7 }] };
  };
  const projectFor = (songMs: number) => sessionWith({ assets: [asset({ id: "song", kind: "audio", durationMs: songMs, hasAudio: true, objectUrl: "blob:s" })] }).project;

  it("song lengths 12000 to 12999 ms: no valid plan is rejected at 24, 25, 30 and 60 fps, nearest and ceil", () => {
    for (const fps of [24, 25, 30, 60]) {
      for (const rounding of ["nearest", "ceil"] as const) {
        let rejected = 0;
        let maxOver = 0;
        for (let songMs = 12_000; songMs < 13_000; songMs++) {
          const plan = planOf(gridFor(songMs), { fps, rounding });
          maxOver = Math.max(maxOver, plan.shots[plan.shots.length - 1]!.endMs - songMs);
          const out = autoCutProject(projectFor(songMs), plan, { song: { assetId: "song", durationMs: songMs } });
          if (!out.ok) rejected += 1;
        }
        expect(rejected, `${fps} ${rounding} (max overshoot ${maxOver} ms)`).toBe(0);
      }
    }
  }, 60_000);

  it("24 fps ceil really overshoots by more than 1/30 s, and still more than one 24 fps frame is refused", () => {
    let over = 0;
    for (let songMs = 12_000; songMs < 12_100; songMs++) {
      const plan = planOf(gridFor(songMs), { fps: 24, rounding: "ceil" });
      over = Math.max(over, plan.shots[plan.shots.length - 1]!.endMs - songMs);
    }
    expect(over).toBeGreaterThan(FRAME_MS);
    expect(over).toBeLessThanOrEqual(1000 / 24 + 1);
    const plan = planOf(gridFor(12_000), { fps: 24, rounding: "ceil" });
    const end = plan.shots[plan.shots.length - 1]!.endMs;
    expectRefused(projectFor(end - 43), plan, { song: { assetId: "song", durationMs: end - 43 } }, "AUTOCUT_SONG_MISMATCH");
    expectOk(projectFor(end - 41), plan, { song: { assetId: "song", durationMs: end - 41 } });
  });

  it("the tolerance never drops below 1/30 s (60 fps plan)", () => {
    const plan = planOf(gridFor(12_000), { fps: 60, rounding: "nearest" });
    const end = plan.shots[plan.shots.length - 1]!.endMs;
    expectOk(projectFor(end - 33), plan, { song: { assetId: "song", durationMs: end - 33 } });
    expectRefused(projectFor(end - 34), plan, { song: { assetId: "song", durationMs: end - 34 } }, "AUTOCUT_SONG_MISMATCH");
  });

  it("an invalid fps in the plan fails closed when a song is given", () => {
    for (const fps of [0, -1, 241, Number.NaN, "30", undefined]) {
      const plan = planCopy(visPlan);
      (plan.options as { fps: unknown }).fps = fps;
      expectRefused(sessionWith({ assets: [asset({ id: "song", kind: "audio", durationMs: songMsOf(plan) })] }).project, plan, { song: { assetId: "song", durationMs: songMsOf(plan) } }, "AUTOCUT_INVALID_PLAN");
    }
  });
});

function songMsOf(plan: AutoCutPlan): number {
  return plan.shots[plan.shots.length - 1]!.endMs;
}

describe("N8: the song check uses the first shot start, not the claimed offset", () => {
  const withOffset = (offsetMs: number): AutoCutPlan => planOf(input, { timelineOffsetMs: offsetMs });
  const songProject = (ms: number) => sessionWith({ assets: [asset({ id: "song", kind: "audio", durationMs: ms, hasAudio: true, objectUrl: "blob:s" })] }).project;

  it("an offset in the options that disagrees with shots[0].startMs is refused (both directions)", () => {
    const base = withOffset(7000);
    const dur = songMsOf(base) - 7000;
    for (const claimed of [99_999, 0, 6999, 7001]) {
      const plan = planCopy(base);
      (plan.options as { timelineOffsetMs: number }).timelineOffsetMs = claimed;
      const msg = expectRefused(songProject(dur), plan, { song: { assetId: "song", durationMs: dur } }, "AUTOCUT_INVALID_PLAN");
      expect(msg).toContain("timelineOffsetMs");
    }
  });

  it("the QA case: shots start at 7000, options claim 99999, a 5 s song is not accepted", () => {
    const plan = planCopy(withOffset(7000));
    (plan.options as { timelineOffsetMs: number }).timelineOffsetMs = 99_999;
    expectRefused(songProject(5000), plan, { song: { assetId: "song", durationMs: 5000 } }, "AUTOCUT_INVALID_PLAN");
  });

  it("a consistent offset works and the overshoot is measured from the first shot", () => {
    const plan = withOffset(7000);
    const dur = songMsOf(plan) - 7000;
    expectOk(songProject(dur), plan, { song: { assetId: "song", durationMs: dur } });
    expectRefused(songProject(dur - 100), plan, { song: { assetId: "song", durationMs: dur - 100 } }, "AUTOCUT_SONG_MISMATCH");
  });

  it("without song the offset claim is not checked (no song, no check)", () => {
    const plan = planCopy(withOffset(7000));
    (plan.options as { timelineOffsetMs: number }).timelineOffsetMs = 99_999;
    expectOk(sessionWith().project, plan);
  });
});

describe("N9: session.applyAutoCutDetailed passes summary and warnings through", () => {
  it("returns the summary with the SONG_NOT_VERIFIED warning (count 1) and shows it in the status", () => {
    const s = sessionWith();
    const r = applyAutoCutDetailed(s, visPlan);
    expect(r.error).toBeNull();
    expect(r.summary).not.toBeNull();
    const w = r.summary!.warnings.find((x) => x.code === "AUTOCUT_SONG_NOT_VERIFIED");
    expect(w?.count).toBe(1);
    expect(r.session.status).toContain("AUTOCUT_SONG_NOT_VERIFIED:1");
    expect(r.session.history.past.length).toBe(s.history.past.length + 1);
    expect(applyAutoCut(s, visPlan).project).toEqual(r.session.project);
  });

  it("with a song there is no such warning, other warnings are passed through with their counts", () => {
    const end = songMsOf(visPlan);
    const s = sessionWith({
      assets: [asset({ id: "song", kind: "audio", durationMs: end }), ...VIDEOS],
      clips: [clip({ id: "u", assetId: "v-b", trackId: "V1", startMs: 1000, durationMs: 4000 })],
    });
    const r = applyAutoCutDetailed(s, visPlan, { song: { assetId: "song", durationMs: end } });
    expect(r.error).toBeNull();
    const codes = r.summary!.warnings.map((x) => `${x.code}:${x.count}`);
    expect(codes).toEqual(["AUTOCUT_VIS_COVERED_BY_V1:1"]);
    expect(r.session.status).toContain("AUTOCUT_VIS_COVERED_BY_V1:1");
  });

  it("an error returns the typed error and no summary, session unchanged except error", () => {
    const s = sessionWith();
    const bad = planCopy(visPlan);
    bad.shots = [];
    const fs = frozen(s);
    const r = applyAutoCutDetailed(fs, frozen(bad));
    expect(r.summary).toBeNull();
    expect(r.error?.code).toBe("AUTOCUT_INVALID_PLAN");
    expect(r.session.project).toBe(fs.project);
    expect(r.session.history.past.length).toBe(s.history.past.length);
    expect(r.session.error).toContain("AUTOCUT_INVALID_PLAN");
  });
});

describe("N10: the mute warning counts distinct user clips", () => {
  const userClip = (id: string, patch: Partial<Clip> = {}) =>
    clip({ id, assetId: "v-a", trackId: "V1", startMs: 200_000, durationMs: 1000, sourceInMs: 0, sourceOutMs: 1000, ...patch });

  it("a clip cut into two pieces counts once, a clip removed inside the range does not count", () => {
    const spanning = clip({ id: "span", assetId: "v-a", trackId: "V1", startMs: 0, durationMs: 200_000, sourceOutMs: 200_000 });
    const out = expectOk(sessionWith({ assets: VIDEOS, clips: [spanning] }).project, planOf({ ...input, pool: POOL }, { timelineOffsetMs: 10_000 }), { replaceExisting: true });
    expect(out.project.clips.filter((c) => c.id.startsWith("span")).length).toBe(2);
    expect(out.summary.warnings.find((w) => w.code === "AUTOCUT_V1_MUTE_AFFECTS_OUTSIDE_CLIPS")?.count).toBe(1);
    const inside = userClip("inside", { startMs: 10_100, durationMs: 500 });
    const out2 = expectOk(sessionWith({ assets: VIDEOS, clips: [inside] }).project, planOf({ ...input, pool: POOL }, { timelineOffsetMs: 10_000 }), { replaceExisting: true });
    expect(out2.summary.clipsRemoved).toBe(1);
    expect(out2.summary.warnings.some((w) => w.code === "AUTOCUT_V1_MUTE_AFFECTS_OUTSIDE_CLIPS")).toBe(false);
  });

  it("earlier Auto-Cut clips outside the range are not user clips and are not counted", () => {
    const first = expectOk(sessionWith({ assets: VIDEOS }).project, poolPlan);
    expect(first.project.clips.some((c) => c.id.startsWith("ac_"))).toBe(true);
    // unmute V1 again and put one real user clip with sound far away; then run a second Auto-Cut elsewhere
    const reopened: Project = {
      ...first.project,
      tracks: first.project.tracks.map((t) => (t.id === "V1" ? { ...t, muted: false } : t)),
      clips: [...first.project.clips, userClip("mine")],
    };
    const out = expectOk(reopened, planOf({ ...input, pool: POOL }, { timelineOffsetMs: 100_000 }));
    expect(out.summary.v1Muted).toBe(true);
    expect(out.summary.warnings.find((w) => w.code === "AUTOCUT_V1_MUTE_AFFECTS_OUTSIDE_CLIPS")?.count).toBe(1);
  });
});
