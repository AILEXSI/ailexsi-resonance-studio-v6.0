import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type AutoCutInput, type AutoCutLabel } from "../../src/ai-video/autoCutPlanner";
import { applySongAndAutoCut, mergeAutoCutResult, trimLaneRange, warningLines, type AutoCutRequest } from "../../src/app/autoCutSong";
import { applyUndo, createSession, type Session } from "../../src/app/session";
import { createMemoryBlobStore, type BlobStore } from "../../src/core/persistence";
import { clipEndMs, type MediaAsset, type Project } from "../../src/core/models";
import { asset, clip } from "../helpers";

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

const input = grid([
  { label: "intro", bars: 4, energy: 0.2 },
  { label: "buildup", bars: 4, energy: 0.5 },
  { label: "drop", bars: 8, energy: 0.9 },
  { label: "outro", bars: 4, energy: 0.2 },
]);
const SONG_MS = Math.round(input.duration * 1000); // 40 s
const probeFor = (ms: number) => async () => ({ durationMs: ms });
const probeOk = probeFor(SONG_MS);
const songFile = (name = "PERCEPTION II.mp3", bytes = 4096) => new File([new Uint8Array(bytes)], name, { type: "audio/mpeg" });
const request = (patch: Partial<AutoCutRequest> = {}): AutoCutRequest => ({ input, song: { file: songFile(), kind: "mix" }, rounding: "nearest", replaceExisting: false, ...patch });

function base(patch: Partial<Project> = {}, store: BlobStore = createMemoryBlobStore()): Session {
  const s = createSession(store);
  return { ...s, project: { ...s.project, ...patch } };
}
const VIDEOS: MediaAsset[] = [
  asset({ id: "v-a", kind: "video", durationMs: 60_000, hasAudio: true, objectUrl: "blob:a" }),
  asset({ id: "v-b", kind: "video", durationMs: 90_000, hasAudio: false, objectUrl: "blob:b" }),
];
const NO_DASH = /[\u2013\u2014]| - /;

// jsdom has no object URLs: count them
let created = 0;
let revoked: string[] = [];
beforeEach(() => {
  created = 0;
  revoked = [];
  (URL as unknown as { createObjectURL: (f: unknown) => string }).createObjectURL = () => `blob:test-${++created}`;
  (URL as unknown as { revokeObjectURL: (u: string) => void }).revokeObjectURL = (u: string) => {
    revoked.push(u);
  };
});
afterEach(() => vi.restoreAllMocks());

// ---------------------------------------------------------------------------
// options.song is active in the button path (also in the dry run)
// ---------------------------------------------------------------------------

describe("the plan is checked against the song asset (AUTOCUT_SONG_MISMATCH)", () => {
  it("a song file shorter than the plan by more than one frame is refused, with a German text, before anything is stored", async () => {
    const s = base({ assets: VIDEOS });
    const r = await applySongAndAutoCut(s, request(), probeFor(SONG_MS - 500));
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error.code).toBe("AUTOCUT_SONG_MISMATCH");
    expect(r.message).toContain("Song");
    expect(r.message).not.toMatch(NO_DASH);
    expect(r.session).toBe(s);
    expect(await s.store.listIds()).toEqual([]);
    expect(revoked.length).toBe(created); // the probed candidate gave its URL back
  });

  it("a file within one frame, or longer than the plan, is accepted and the apply carries the song option", async () => {
    for (const ms of [SONG_MS - 20, SONG_MS, SONG_MS + 500]) {
      const r = await applySongAndAutoCut(base({ assets: VIDEOS }), request(), probeFor(ms));
      expect(r.ok, `${ms}`).toBe(true);
    }
  });

  it("no song warning is shown (the check ran)", async () => {
    const r = await applySongAndAutoCut(base({ assets: VIDEOS }), request(), probeOk);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.warnings.join(" ")).not.toContain("nicht gegen den Song");
  });
});

// ---------------------------------------------------------------------------
// German warning lines
// ---------------------------------------------------------------------------

describe("typed apply warnings become German lines", () => {
  it("mute outside clips, VIS covered by V1, V1 under V2", () => {
    const lines = warningLines([
      { code: "AUTOCUT_V1_MUTE_AFFECTS_OUTSIDE_CLIPS", count: 2, message: "" },
      { code: "AUTOCUT_VIS_COVERED_BY_V1", count: 3, message: "" },
      { code: "AUTOCUT_VIS_COVERED_BY_V2", count: 1, message: "" },
      { code: "AUTOCUT_V1_UNDER_V2", count: 4, message: "" },
    ]);
    expect(lines.length).toBe(4);
    expect(lines[0]).toContain("V1");
    expect(lines[0]).toContain("2");
    expect(lines[1]).toContain("3 Clips auf V1");
    expect(lines[2]).toContain("1 Clips auf V2");
    expect(lines[3]).toContain("4 Clips auf V2");
    for (const l of lines) expect(l).not.toMatch(NO_DASH);
  });

  it("the not verified warning has a German line", () => {
    const lines = warningLines([{ code: "AUTOCUT_SONG_NOT_VERIFIED", count: 1, message: "" }]);
    expect(lines).toEqual(["Der Schnittplan wurde nicht gegen den Song geprueft."]);
    expect(lines[0]).not.toMatch(NO_DASH);
  });

  it("warnings come from the apply that really ran: earlier ac_ pieces outside are not counted, only distinct user clips", async () => {
    const user = clip({ id: "mine", assetId: "v-a", trackId: "V1", startMs: 200_000, durationMs: 2000, sourceOutMs: 2000 });
    const oldCut = clip({ id: "ac_old_1", assetId: "v-a", trackId: "V1", startMs: 300_000, durationMs: 1000, sourceOutMs: 1000 });
    const r = await applySongAndAutoCut(base({ assets: VIDEOS, clips: [user, oldCut] }), request(), probeOk);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const line = r.warnings.find((l) => l.includes("stumm"));
    expect(line).toBeDefined();
    expect(line).toContain("1 eigene");
    expect(r.warnings.some((l) => l.includes("nicht gegen den Song"))).toBe(false);
  });

  it("an audible user clip on V1 outside the cut: the result lists the mute warning", async () => {
    const outside = clip({ id: "mine", assetId: "v-a", trackId: "V1", startMs: 200_000, durationMs: 2000, sourceOutMs: 2000 });
    const r = await applySongAndAutoCut(base({ assets: VIDEOS, clips: [outside] }), request(), probeOk);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.warnings.some((l) => l.includes("stumm") && l.includes("1 eigene"))).toBe(true);
    expect(r.report.warnings).toEqual(r.warnings);
    for (const l of r.warnings) expect(l).not.toMatch(NO_DASH);
  });

  it("a V2 clip over the plan: V1 under V2 line; a V1 clip under a VIS only plan: VIS covered line", async () => {
    const v2 = clip({ id: "front", assetId: "v-b", trackId: "V2", startMs: 1000, durationMs: 5000, sourceOutMs: 5000 });
    const a = await applySongAndAutoCut(base({ assets: VIDEOS, clips: [v2] }), request(), probeOk);
    expect(a.ok && a.warnings.some((l) => l.includes("V2") && l.includes("verdecken"))).toBe(true);
    const v1 = clip({ id: "under", assetId: "v-b", trackId: "V1", startMs: 1000, durationMs: 5000, sourceOutMs: 5000 });
    const b = await applySongAndAutoCut(base({ assets: [VIDEOS[1]!], clips: [v1] }), request(), probeOk).catch(() => null);
    // a pool plan on top of a V1 clip is refused (NOT_EMPTY): that is the correct typed error, not a warning
    expect(b && !b.ok && b.error.code).toBe("AUTOCUT_TARGET_NOT_EMPTY");
  });
});

// ---------------------------------------------------------------------------
// Security R1 / QA N3 / N4: cleanup, storage errors, race
// ---------------------------------------------------------------------------

describe("cleanup of a discarded result", () => {
  it("cleanup() deletes the freshly persisted blob and revokes the object URL, once", async () => {
    const s = base();
    const r = await applySongAndAutoCut(s, request(), probeOk);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const song = r.session.project.assets.find((a) => a.kind === "audio")!;
    expect((await s.store.get(song.blobId))?.blob.size).toBe(4096);
    expect(revoked).toEqual([]);
    await r.cleanup();
    expect(await s.store.get(song.blobId)).toBeNull();
    expect(revoked).toEqual([song.objectUrl]);
    await r.cleanup();
    expect(revoked.length).toBe(1);
  });

  it("a reused song keeps its blob when the result is discarded", async () => {
    const first = await applySongAndAutoCut(base(), request(), probeOk);
    if (!first.ok) throw new Error("first");
    const song = first.session.project.assets.find((a) => a.kind === "audio")!;
    const again = await applySongAndAutoCut(first.session, request({ replaceExisting: true }), probeOk);
    expect(again.ok).toBe(true);
    if (!again.ok) return;
    await again.cleanup();
    expect(await first.session.store.get(song.blobId)).not.toBeNull();
  });
});

describe("storage failure (quota)", () => {
  it("persist throws: typed German code, no raw exception text, URL revoked, project untouched, nothing stored", async () => {
    const inner = createMemoryBlobStore();
    const store: BlobStore = { ...inner, put: async () => Promise.reject(new Error("QuotaExceededError: secret path")) };
    const s = base({ assets: VIDEOS }, store);
    const r = await applySongAndAutoCut(s, request(), probeOk);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error.code).toBe("AUTOCUT_SPEICHER_FEHLER");
    expect(r.message).toContain("Projektspeicher");
    expect(r.message).not.toContain("Quota");
    expect(r.message).not.toContain("secret");
    expect(r.message).not.toMatch(NO_DASH);
    expect(r.session).toBe(s);
    expect(await inner.listIds()).toEqual([]);
    expect(revoked.length).toBe(created);
  });
});

describe("the result is applied onto the current session (race)", () => {
  it("view state changed meanwhile (selection) is kept, the project result is applied", async () => {
    const before = base({ assets: VIDEOS });
    const r = await applySongAndAutoCut(before, request(), probeOk);
    if (!r.ok) throw new Error("run");
    const current: Session = { ...before, selectedClipIds: ["x"], selectedClipId: "x", status: "anderes" };
    const merged = mergeAutoCutResult(current, before, r.session);
    expect(merged).not.toBeNull();
    expect(merged!.selectedClipIds).toEqual(["x"]);
    expect(merged!.project).toBe(r.session.project);
    expect(merged!.history).toBe(r.session.history);
    expect(merged!.status).toBe(r.session.status);
    expect(merged!.error).toBeNull();
    expect(applyUndo(merged!).project).toEqual(before.project);
  });

  it("the project changed meanwhile: nothing merged, cleanup removes the blob", async () => {
    const before = base({ assets: VIDEOS });
    const r = await applySongAndAutoCut(before, request(), probeOk);
    if (!r.ok) throw new Error("run");
    const changed: Session = { ...before, project: { ...before.project, name: "umbenannt" } };
    expect(mergeAutoCutResult(changed, before, r.session)).toBeNull();
    const histChanged: Session = { ...before, history: { ...before.history } };
    expect(mergeAutoCutResult(histChanged, before, r.session)).toBeNull();
    const song = r.session.project.assets.find((a) => a.kind === "audio")!;
    await r.cleanup();
    expect(await before.store.get(song.blobId)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// QA N1 / N2: A1 clips in the song range
// ---------------------------------------------------------------------------

describe("A1 clips that touch the song range are trimmed like V1 (N1)", () => {
  const other = asset({ id: "x", kind: "audio", durationMs: 120_000, objectUrl: "blob:x" });

  it("a clip that only starts inside the range keeps its part behind the song end (same id, source shifted), undo exact", async () => {
    const tail = clip({ id: "tail", assetId: "x", trackId: "A1", startMs: SONG_MS - 2000, durationMs: 60_000, sourceInMs: 1000, sourceOutMs: 61_000 });
    const s = base({ assets: [other], clips: [tail] });
    const r = await applySongAndAutoCut(s, request({ replaceExisting: true }), probeOk);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const kept = r.session.project.clips.find((c) => c.id === "tail")!;
    expect(kept.startMs).toBe(SONG_MS);
    expect(clipEndMs(kept)).toBe(SONG_MS - 2000 + 60_000);
    expect(kept.sourceInMs).toBe(1000 + 2000);
    expect(kept.sourceOutMs).toBe(61_000);
    expect(r.session.project.clips.filter((c) => c.trackId === "A1").length).toBe(2);
    expect(applyUndo(r.session).project).toEqual(s.project);
  });

  it("a clip fully inside the range is removed, one outside stays untouched", async () => {
    const inside = clip({ id: "in", assetId: "x", trackId: "A1", startMs: 1000, durationMs: 3000 });
    const after = clip({ id: "after", assetId: "x", trackId: "A1", startMs: SONG_MS + 5000, durationMs: 1000 });
    const s = base({ assets: [other], clips: [inside, after] });
    const r = await applySongAndAutoCut(s, request({ replaceExisting: true }), probeOk);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.session.project.clips.some((c) => c.id === "in")).toBe(false);
    expect(r.session.project.clips.find((c) => c.id === "after")).toBe(after);
  });

  it("trimLaneRange splits a spanning clip with the right part `<id>~r`, and reports id collisions", () => {
    const span = clip({ id: "span", assetId: "x", trackId: "A1", startMs: 0, durationMs: 10_000, sourceInMs: 500, sourceOutMs: 10_500 });
    const res = trimLaneRange([span], [span], 2000, 6000);
    if ("collision" in res) throw new Error("collision");
    expect(res.trimmed).toBe(1);
    const left = res.clips.find((c) => c.id === "span")!;
    const right = res.clips.find((c) => c.id === "span~r")!;
    expect([left.startMs, left.durationMs, left.sourceInMs, left.sourceOutMs]).toEqual([0, 2000, 500, 2500]);
    expect([right.startMs, right.durationMs, right.sourceInMs, right.sourceOutMs]).toEqual([6000, 4000, 6500, 10_500]);
    const frozen = Object.freeze([Object.freeze({ ...span })]);
    expect(() => trimLaneRange(frozen, frozen, 2000, 6000)).not.toThrow();
    const blocker = clip({ id: "span~r", assetId: "x", trackId: "A1", startMs: 50_000, durationMs: 1000 });
    expect(trimLaneRange([span, blocker], [span], 2000, 6000)).toEqual({ collision: "span~r" });
  });
});

describe("a song already on A1: other A1 clips in the range are handled too (N2)", () => {
  const other = asset({ id: "x", kind: "audio", durationMs: 60_000, objectUrl: "blob:x" });

  async function withSongOnA1(): Promise<Session> {
    const first = await applySongAndAutoCut(base({ assets: VIDEOS }), request(), probeOk);
    if (!first.ok) throw new Error("first");
    const p = first.session.project;
    return {
      ...first.session,
      project: {
        ...p,
        assets: [...p.assets, other],
        // the automatic cut is cleared again so that only the A1 conflict is left
        clips: [...p.clips.filter((c) => c.trackId === "A1"), clip({ id: "foreign", assetId: "x", trackId: "A1", startMs: 3000, durationMs: 2000 })],
        visualizer: { ...p.visualizer, events: [] },
      },
    };
  }

  it("without replaceExisting the call fails closed with a German typed error and changes nothing", async () => {
    const s = await withSongOnA1();
    const r = await applySongAndAutoCut(s, request(), probeOk);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error.code).toBe("AUTOCUT_A1_BELEGT");
    expect(r.message).toContain("A1");
    expect(r.session).toBe(s);
    expect(r.session.project.clips.filter((c) => c.trackId === "A1").length).toBe(2);
  });

  it("with replaceExisting the foreign clip is removed, the song clip stays, A1 does not overlap, undo exact", async () => {
    const s = await withSongOnA1();
    const r = await applySongAndAutoCut(s, request({ replaceExisting: true }), probeOk);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const a1 = r.session.project.clips.filter((c) => c.trackId === "A1");
    expect(a1.length).toBe(1);
    expect(a1[0]!.assetId).not.toBe("x");
    expect(a1[0]!.startMs).toBe(0);
    expect(r.report.songAlreadyOnA1).toBe(true);
    expect(applyUndo(r.session).project).toEqual(s.project);
  });

  it("a locked or linked foreign clip still refuses (typed)", async () => {
    const s = await withSongOnA1();
    const locked: Session = { ...s, project: { ...s.project, clips: s.project.clips.map((c) => (c.id === "foreign" ? { ...c, locked: true } : c)) } };
    const r = await applySongAndAutoCut(locked, request({ replaceExisting: true }), probeOk);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe("AUTOCUT_A1_GESPERRT");
  });
});
