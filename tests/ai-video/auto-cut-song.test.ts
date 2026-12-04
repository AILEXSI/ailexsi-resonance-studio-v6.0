import { describe, expect, it } from "vitest";
import { autoCutInputFrom, type AutoCutInput, type AutoCutLabel } from "../../src/ai-video/autoCutPlanner";
import { applySongAndAutoCut, poolFromProject, type AutoCutRequest } from "../../src/app/autoCutSong";
import { applyRedo, applyUndo, createSession, type Session } from "../../src/app/session";
import { createMemoryBlobStore } from "../../src/core/persistence";
import { jobFromProject } from "../../src/core/exporter";
import { visualizerEventsOf } from "../../src/core/visualizer";
import type { MediaAsset, Project } from "../../src/core/models";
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

const SONG_SPEC = [
  { label: "intro" as const, bars: 4, energy: 0.2 },
  { label: "buildup" as const, bars: 4, energy: 0.5 },
  { label: "drop" as const, bars: 8, energy: 0.9 },
  { label: "breakdown" as const, bars: 4, energy: 0.3 },
  { label: "outro" as const, bars: 4, energy: 0.2 },
];
const input = grid(SONG_SPEC);
const SONG_MS = Math.round(input.duration * 1000);

function songFile(name = "PERCEPTION II.mp3", bytes = 4096): File {
  return new File([new Uint8Array(bytes)], name, { type: "audio/mpeg" });
}
const probeOk = async () => ({ durationMs: SONG_MS });

function request(patch: Partial<AutoCutRequest> = {}): AutoCutRequest {
  return { input, song: { file: songFile(), kind: "mix" }, rounding: "nearest", replaceExisting: false, ...patch };
}

function base(patch: Partial<Project> = {}): Session {
  const s = createSession(createMemoryBlobStore());
  return { ...s, project: { ...s.project, ...patch } };
}

const VIDEOS: MediaAsset[] = [
  asset({ id: "v-a", kind: "video", durationMs: 60_000, hasAudio: false, objectUrl: "blob:a" }),
  asset({ id: "v-b", kind: "video", durationMs: 90_000, hasAudio: false, objectUrl: "blob:b" }),
];

function audioAssets(p: Project): MediaAsset[] {
  return p.assets.filter((a) => a.kind === "audio");
}

describe("applySongAndAutoCut", () => {
  it("imports the song on A1 at 0, persists the blob, cuts, and is ONE undo step", async () => {
    const s = base({ assets: VIDEOS });
    const r = await applySongAndAutoCut(s, request(), probeOk);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const p = r.session.project;
    const songs = audioAssets(p);
    expect(songs.length).toBe(1);
    expect(songs[0]!.name).toBe("PERCEPTION II.mp3");
    expect((await r.session.store.get(songs[0]!.blobId))?.blob.size).toBe(4096);
    const a1 = p.clips.filter((c) => c.trackId === "A1");
    expect(a1.length).toBe(1);
    expect(a1[0]).toMatchObject({ assetId: songs[0]!.id, startMs: 0, durationMs: SONG_MS });
    expect(visualizerEventsOf(p).length + p.clips.filter((c) => c.trackId === "V1").length).toBeGreaterThan(10);
    expect(r.session.history.past.length).toBe(s.history.past.length + 1);
    expect(r.session.error).toBeNull();
    expect(r.message).toContain("Schnitte");
    expect(r.message).toContain("Abschnitte");
    expect(r.message).toContain("Quelle");
    expect(r.message).not.toMatch(/[–—]/);
    expect(r.report.songImported).toBe(true);
    // undo restores the project from before (no song, no cut), redo brings it back
    const undone = applyUndo(r.session);
    expect(undone.project).toEqual(s.project);
    expect(applyRedo(undone).project).toEqual(r.session.project);
    // job covers the whole song
    const job = jobFromProject(p);
    expect(job.durationMs).toBe(SONG_MS);
  });

  it("works without any media pool (VIS only) and reports the source", async () => {
    const r = await applySongAndAutoCut(base(), request(), probeOk);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.report.sourceModeUsed).toBe("vis");
    expect(r.message).toContain("VIS Szenen");
    expect(r.session.project.clips.filter((c) => c.trackId === "V1").length).toBe(0);
  });

  it("uses the pool on V1 when videos are present (auto)", async () => {
    const r = await applySongAndAutoCut(base({ assets: VIDEOS }), request(), probeOk);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.report.sourceModeUsed).toBe("pool");
    expect(r.session.project.clips.some((c) => c.trackId === "V1")).toBe(true);
    expect(poolFromProject(r.session.project).length).toBe(VIDEOS.length + 1);
  });

  it("second click without replaceExisting fails closed and changes nothing", async () => {
    const first = await applySongAndAutoCut(base({ assets: VIDEOS }), request(), probeOk);
    if (!first.ok) throw new Error("first");
    const second = await applySongAndAutoCut(first.session, request(), probeOk);
    expect(second.ok).toBe(false);
    if (second.ok) return;
    expect(second.error.code).toBe("AUTOCUT_TARGET_NOT_EMPTY");
    expect(second.message).toContain("Vorhandenes ersetzen");
    expect(second.session).toBe(first.session);
    expect(second.session.history.past.length).toBe(first.session.history.past.length);
    expect(audioAssets(second.session.project).length).toBe(1);
  });

  it("replaceExisting reuses the same song (dedupe by name, size, duration), one asset, one A1 clip, one more undo step", async () => {
    const first = await applySongAndAutoCut(base({ assets: VIDEOS }), request(), probeOk);
    if (!first.ok) throw new Error("first");
    const again = await applySongAndAutoCut(first.session, request({ replaceExisting: true }), probeOk);
    expect(again.ok).toBe(true);
    if (!again.ok) return;
    expect(audioAssets(again.session.project).length).toBe(1);
    expect(again.session.project.clips.filter((c) => c.trackId === "A1").length).toBe(1);
    expect(again.report.songAlreadyOnA1).toBe(true);
    expect(again.report.songImported).toBe(false);
    expect(again.session.history.past.length).toBe(first.session.history.past.length + 1);
    expect(applyUndo(again.session).project).toEqual(first.session.project);
  });

  it("a different file with the same name (other size) is not deduped; A1 busy fails closed, replaceExisting swaps it", async () => {
    const first = await applySongAndAutoCut(base(), request(), probeOk);
    if (!first.ok) throw new Error("first");
    const other = request({ song: { file: songFile("PERCEPTION II.mp3", 8192), kind: "mix" }, replaceExisting: false });
    const busy = await applySongAndAutoCut(first.session, other, probeOk);
    expect(busy.ok).toBe(false);
    if (busy.ok) return;
    expect(["AUTOCUT_A1_BELEGT", "AUTOCUT_TARGET_NOT_EMPTY"]).toContain(busy.error.code);
    expect(busy.session).toBe(first.session);
    const swapped = await applySongAndAutoCut(first.session, { ...other, replaceExisting: true }, probeOk);
    expect(swapped.ok).toBe(true);
    if (!swapped.ok) return;
    expect(swapped.session.project.clips.filter((c) => c.trackId === "A1").length).toBe(1);
    expect(audioAssets(swapped.session.project).length).toBe(2);
    expect(swapped.report.songImported).toBe(true);
  });

  it("foreign A1 content fails closed with a German error before anything is stored", async () => {
    const other = asset({ id: "x", kind: "audio", durationMs: 5000, objectUrl: "blob:x" });
    const s = base({ assets: [other], clips: [clip({ id: "cx", assetId: "x", trackId: "A1", startMs: 1000, durationMs: 3000 })] });
    const r = await applySongAndAutoCut(s, request(), probeOk);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error.code).toBe("AUTOCUT_A1_BELEGT");
    expect(r.message).toContain("A1");
    expect(r.session).toBe(s);
    expect(await s.store.get("anything")).toBeNull();
  });

  it("replaceExisting removes foreign A1 content, but refuses locked or linked clips", async () => {
    const other = asset({ id: "x", kind: "audio", durationMs: 5000, objectUrl: "blob:x" });
    const mk = (extra: object) => base({ assets: [other], clips: [clip({ id: "cx", assetId: "x", trackId: "A1", startMs: 1000, durationMs: 3000, ...extra })] });
    const ok = await applySongAndAutoCut(mk({}), request({ replaceExisting: true }), probeOk);
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.session.project.clips.some((c) => c.id === "cx")).toBe(false);
    const locked = await applySongAndAutoCut(mk({ locked: true }), request({ replaceExisting: true }), probeOk);
    expect(locked.ok).toBe(false);
    if (!locked.ok) expect(locked.error.code).toBe("AUTOCUT_A1_GESPERRT");
  });

  it("a typed apply error (V1 occupied) comes before the import: no blob, no asset", async () => {
    const vclip = clip({ id: "cv", assetId: "v-a", trackId: "V1", startMs: 0, durationMs: 4000 });
    const s = base({ assets: VIDEOS, clips: [vclip] });
    const r = await applySongAndAutoCut(s, request(), probeOk);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error.code).toBe("AUTOCUT_TARGET_NOT_EMPTY");
    expect(r.session).toBe(s);
  });

  it("probe failure and non audio files give German typed errors", async () => {
    const s = base();
    const bad = await applySongAndAutoCut(s, request(), async () => {
      throw new Error("kaputt");
    });
    expect(bad.ok).toBe(false);
    if (!bad.ok) {
      expect(bad.error.code).toBe("AUTOCUT_SONG_LESEFEHLER");
      expect(bad.message).toContain("kaputt");
    }
    const video = await applySongAndAutoCut(s, request({ song: { file: new File([new Uint8Array(10)], "clip.mp4", { type: "video/mp4" }), kind: "mix" } }), probeOk);
    expect(video.ok).toBe(false);
    if (!video.ok) expect(video.error.code).toBe("AUTOCUT_SONG_KEIN_AUDIO");
    expect(bad.session).toBe(s);
  });

  it("a song file of another length than the analysis fails closed and stores nothing", async () => {
    const s = base();
    const r = await applySongAndAutoCut(s, request(), async () => ({ durationMs: SONG_MS + 5000 }));
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.code).toBe("AUTOCUT_SONG_LAENGE");
      expect(r.message).toContain("Laenge");
    }
    expect(r.session).toBe(s);
    const near = await applySongAndAutoCut(s, request(), async () => ({ durationMs: SONG_MS + 300 }));
    expect(near.ok).toBe(true);
  });

  it("a drums only song is imported and the result line warns", async () => {
    const r = await applySongAndAutoCut(base(), request({ song: { file: songFile("Song (Drums).wav"), kind: "drums" } }), probeOk);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.message).toContain("Drums Stem");
  });

  it("plan errors are German (no sections)", async () => {
    const r = await applySongAndAutoCut(base(), request({ input: { ...input, sections: [] } }), probeOk);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.code).toBe("AUTOCUT_PLAN_FEHLER");
      expect(r.message).not.toMatch(/[–—]/);
    }
  });

  it("autoCutInputFrom stays the Lab contract (input has no pool, the host fills it)", () => {
    expect(typeof autoCutInputFrom).toBe("function");
    expect((input as { pool?: unknown }).pool).toBeUndefined();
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

describe.skipIf(!mixAvailable)("applySongAndAutoCut: real full mix (local only, SBS_MIX_WAV, not committed)", () => {
  it("song in, A1, cut, one undo step; planning time on the main thread; VIS from the real PCM", async () => {
    const { analyzeStemSamples, mixToMono, parseWav } = await import("../../src/ai-video/stemBeatSlicer");
    const { detectSections } = await import("../../src/ai-video/stemSections");
    const { planAutoCut } = await import("../../src/ai-video/autoCutPlanner");
    const { featuresAt, featuresFromMix } = await import("../../src/core/visualizer");
    const bytes = new Uint8Array(nodeFs!.readFileSync(MIX_WAV));
    const buf = parseWav(bytes);
    const mono = mixToMono(buf);
    const slicer = analyzeStemSamples(mono, buf.sampleRate, { modelProfile: "wan-2.1" });
    const sec = detectSections(slicer, { mix: { samples: mono, sampleRate: buf.sampleRate } });
    expect(sec.status).toBe("OK");
    const real = autoCutInputFrom(slicer, sec.sections);
    const songMs = Math.round(slicer.duration * 1000);
    const lines: string[] = [];
    for (const rounding of ["nearest", "ceil"] as const) {
      const t0 = performance.now();
      const planned = planAutoCut({ ...real, pool: [] }, { rounding });
      const planMs = performance.now() - t0;
      expect(planned.ok).toBe(true);
      expect(planMs).toBeLessThan(1000);
      const s = base({ assets: VIDEOS });
      const t1 = performance.now();
      const r = await applySongAndAutoCut(
        s,
        { input: real, song: { file: new File([bytes.subarray(0, 64)], "mix.wav", { type: "audio/wav" }), kind: "mix" }, rounding, replaceExisting: false },
        async () => ({ durationMs: songMs }),
      );
      const totalMs = performance.now() - t1;
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.session.history.past.length).toBe(s.history.past.length + 1);
      expect(applyUndo(r.session).project).toEqual(s.project);
      expect(r.session.project.clips.filter((c) => c.trackId === "A1")[0]).toMatchObject({ startMs: 0, durationMs: songMs });
      lines.push(`${rounding}: plan ${planMs.toFixed(1)} ms, song+plan+apply ${totalMs.toFixed(1)} ms, ${r.message}`);
    }
    const pcm = { sampleRate: buf.sampleRate, length: mono.length, numberOfChannels: 1, getChannelData: () => mono } as never;
    let differs = 0;
    for (const t of [10_000, 60_000, 120_000, 186_000]) {
      const f = featuresFromMix(pcm, Math.min(t, songMs - 100));
      expect(f.tempoBpm).toBeNull();
      if (Math.abs(f.rms - featuresAt(t, songMs).rms) > 1e-4) differs++;
    }
    expect(differs).toBeGreaterThanOrEqual(3);
    // eslint-disable-next-line no-console
    console.log(`AUTOCUT SONG REAL\n${lines.join("\n")}`);
  }, 180_000);
});
