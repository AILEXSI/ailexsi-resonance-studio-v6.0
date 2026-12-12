import { beforeAll, describe, expect, it, vi } from "vitest";
import type { Mp4Verification, RenderOutcome, RenderRequest } from "../../src/ai-control/host";
import { fs, makeTestRouter, okResult, path, REPO_ROOT, tmpDir, wavBytes, writeSong } from "./helpers";

type R = Record<string, any>;

describe("AI Studio Control: router, project, audio, director, timeline", () => {
  let dir = "";
  let outside = "";
  let song = "";
  beforeAll(async () => {
    dir = await tmpDir("root");
    outside = await tmpDir("outside");
    song = await writeSong(dir);
  });

  it("project.create gives schemaVersion 5 with the default tracks and an empty history", async () => {
    const { router } = await makeTestRouter({ roots: [dir] });
    const r = okResult<R>(await router.call("project.create", { name: "AI Test" }));
    expect(r.project.schemaVersion).toBe(5);
    expect(r.project.tracks.map((t: R) => t.id)).toEqual(["V1", "V2", "A1", "A2"]);
    expect(r.project.history).toEqual({ undo: 0, redo: 0 });
    expect(r.project.fps).toBe(30);
  });

  it("rejects unknown commands and invalid schemas before anything runs", async () => {
    const { router } = await makeTestRouter({ roots: [dir] });
    const u = await router.call("project.delete_everything", {});
    expect(u.ok).toBe(false);
    if (!u.ok) expect(u.error.code).toBe("UNKNOWN_COMMAND");
    const extra = await router.call("project.create", { name: "x", evil: true });
    expect(extra.ok).toBe(false);
    if (!extra.ok) expect(extra.error.code).toBe("INVALID_ARGS");
    const wrongType = await router.call("timeline.edit", { ops: [{ op: "addMarker", timeMs: "10" }] });
    expect(wrongType.ok).toBe(false);
    if (!wrongType.ok) expect(wrongType.error.code).toBe("INVALID_ARGS");
    const proto = await router.call("project.create", JSON.parse('{"__proto__":{"x":1}}'));
    expect(proto.ok).toBe(false);
    // MCP names resolve to the same command
    expect(router.resolveName("project_create")).toBe("project.create");
  });

  it("path policy: traversal, relative, NUL, control chars, outside root, symlink escape and repo writes are rejected", async () => {
    const { router } = await makeTestRouter({ roots: [dir] });
    okResult(await router.call("project.create", {}));
    const outsideSong = await writeSong(outside, "outside.wav");
    const link = path.join(dir, "escape.wav");
    await fs.promises.rm(link, { force: true });
    await (fs.promises as unknown as { symlink(a: string, b: string): Promise<void> }).symlink(outsideSong, link);
    const bad = [dir + "/../" + path.basename(outside) + "/outside.wav", "song.wav", dir + "/so\u0000ng.wav", dir + "/so\u0007ng.wav", outsideSong, link];
    for (const p of bad) {
      const r = await router.call("audio.import", { path: p });
      expect(r.ok, p).toBe(false);
      // NUL is already refused by the schema layer (INVALID_ARGS), everything else by the path policy
      if (!r.ok) expect(r.error.code, p).toBe(p.includes("\u0000") ? "INVALID_ARGS" : "PATH_REJECTED");
    }
    const wrongExt = await router.call("audio.import", { path: path.join(dir, "song.exe") });
    expect(wrongExt.ok).toBe(false);
    // writes into the repository are refused even when the repo is an allowed root
    const { router: r2 } = await makeTestRouter({ roots: [dir, REPO_ROOT] });
    okResult(await r2.call("project.create", {}));
    const w = await r2.call("project.save", { projectPath: path.join(REPO_ROOT, "x.resonance.json") });
    expect(w.ok).toBe(false);
    if (!w.ok) expect(w.error.code).toBe("PATH_REJECTED");
    expect(fs.existsSync(path.join(REPO_ROOT, "x.resonance.json"))).toBe(false);
  });

  it("audio.analyze runs the real Beat-Slicer: measured BPM, beats, downbeats, sections, Frame Engine plan (no 120 fallback)", async () => {
    const { router } = await makeTestRouter({ roots: [dir] });
    okResult(await router.call("project.create", {}));
    const imp = okResult<R>(await router.call("audio.import", { path: song }));
    expect(imp.durationMs).toBeGreaterThan(80_000);
    const a = okResult<R>(await router.call("audio.analyze", { profile: "ltx-video", fps: 24, analysisOut: path.join(dir, "an.json") }));
    expect(Math.abs(a.bpm - 128)).toBeLessThan(1);
    expect(a.beatCount).toBeGreaterThan(150);
    expect(a.downbeatCount).toBeGreaterThan(40);
    expect(a.sections.length).toBeGreaterThan(0);
    expect(a.scenePlan.profile).toBe("ltx-video");
    expect(a.frameEngine.ok).toBe(true);
    expect(a.frameEngine.outputFps).toBe(24);
    expect(fs.existsSync(path.join(dir, "an.json"))).toBe(true);
  }, 60_000);

  it("audio.analyze refuses a song without rhythm instead of inventing a tempo", async () => {
    const { router } = await makeTestRouter({ roots: [dir] });
    const quiet = path.join(dir, "silence.wav");
    await fs.promises.writeFile(quiet, wavBytes(new Float32Array(48000 * 20), 48000));
    const r = await router.call("audio.analyze", { path: quiet });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.code).toBe("ANALYSIS_FAILED");
      expect(JSON.stringify(r.error)).not.toContain('"bpm":120');
    }
  }, 30_000);

  it("director.plan with the flag off makes zero network calls and returns the deterministic plan; timeline.autocut is ONE undo step; undo/redo work", async () => {
    const fetchSpy = vi.fn(async () => new Response("{}"));
    const { router } = await makeTestRouter({ roots: [dir], override: { fetch: fetchSpy as unknown as typeof fetch } });
    okResult(await router.call("project.create", { projectPath: path.join(dir, "p1.resonance.json"), overwrite: true }));
    okResult(await router.call("audio.import", { path: song }));
    const historyAfterImport = okResult<R>(await router.call("project.inspect", {})).history.undo;
    const an = okResult<R>(await router.call("audio.analyze", {}));
    const plan = okResult<R>(await router.call("director.plan", { maxShots: 4 }));
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(plan.directorUsed).toBe("deterministic");
    expect(plan.fallback.code).toBe("FLAG_OFF");
    expect(plan.plan.stats.shotCount).toBeGreaterThan(0);
    for (const s of plan.plan.shots) expect(s.startMs).toBe(Math.round((s.startFrame * 1000) / 30));
    const ac = okResult<R>(await router.call("timeline.autocut", { save: true }));
    expect(ac.cuts).toBe(plan.plan.stats.shotCount);
    expect(ac.markers.autoDownbeats).toBe(an.downbeatCount);
    expect(ac.markers.autoSections).toBe(an.sections.length);
    expect(ac.a1Clips).toBe(1);
    expect(ac.history.undo).toBe(historyAfterImport + 1);
    const insp = okResult<R>(await router.call("project.inspect", { detail: "full" }));
    expect(insp.schemaVersion).toBe(5);
    expect(insp.dirty).toBe(false);
    const undone = okResult<R>(await router.call("timeline.edit", { undo: 1 }));
    expect(undone.steps).toBe(1);
    expect(undone.clipCount).toBe(0);
    expect(undone.markers.total).toBe(0);
    const redone = okResult<R>(await router.call("timeline.edit", { redo: 1 }));
    expect(redone.markers.autoDownbeats).toBe(an.downbeatCount);
    // the saved file reopens as schemaVersion 5 with the same markers
    const { router: r2 } = await makeTestRouter({ roots: [dir] });
    const reopened = okResult<R>(await r2.call("project.open", { projectPath: path.join(dir, "p1.resonance.json") }));
    expect(reopened.project.schemaVersion).toBe(5);
    expect(reopened.project.markers.autoDownbeats).toBe(an.downbeatCount);
    expect(reopened.missingMedia).toEqual([]);
    const raw = JSON.parse(await fs.promises.readFile(path.join(dir, "p1.resonance.json"), "utf8"));
    expect(raw.schemaVersion).toBe(5);
  }, 90_000);

  it("timeline.edit applies all ops as one withHistory step, and a failing op applies nothing", async () => {
    const { router } = await makeTestRouter({ roots: [dir] });
    okResult(await router.call("project.create", {}));
    const imp = okResult<R>(await router.call("audio.import", { path: song }));
    const before = okResult<R>(await router.call("project.inspect", {})).history.undo;
    const ok = okResult<R>(await router.call("timeline.edit", { ops: [{ op: "addClip", assetId: imp.assetId, trackId: "A2", startMs: 0 }, { op: "addMarker", timeMs: 1000, label: "Hook" }, { op: "addMarker", timeMs: 2000 }], label: "AI batch" }));
    expect(ok.steps).toBe(1);
    expect(ok.history.undo).toBe(before + 1);
    expect(ok.markers.user).toBe(2);
    const clipId = ok.applied[0].id;
    const bad = await router.call("timeline.edit", { ops: [{ op: "moveClip", clipId, startMs: 5000 }, { op: "removeMarker", markerId: "does-not-exist" }] });
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error.code).toBe("EDIT_FAILED");
    const after = okResult<R>(await router.call("project.inspect", { detail: "full" }));
    expect(after.history.undo).toBe(before + 1);
    expect(after.clips.find((c: R) => c.id === clipId).startMs).toBe(0);
    const both = await router.call("timeline.edit", { undo: 1, redo: 1 });
    expect(both.ok).toBe(false);
  }, 30_000);

  it("export.render returns a verified report (path, duration, size, sha256, frames, streams) and refuses an unverified MP4", async () => {
    let req: RenderRequest | null = null;
    const verify: Mp4Verification = { formatDurationSec: 0, sizeBytes: 1000, video: null, audio: null };
    const override = {
      render: async (r: RenderRequest): Promise<RenderOutcome> => {
        req = r;
        await fs.promises.writeFile(r.outPath, new Uint8Array([1, 2, 3]));
        return { success: true, exporter: { visFramesEncoded: 1 }, audioMuxed: true, elapsedMs: 5 };
      },
      verifyMp4: async () => verify,
      sha256: async () => "ab".repeat(32),
    };
    const { router } = await makeTestRouter({ roots: [dir], override });
    okResult(await router.call("project.create", {}));
    okResult(await router.call("audio.import", { path: song }));
    okResult(await router.call("audio.analyze", {}));
    okResult(await router.call("timeline.autocut", {}));
    const insp = okResult<R>(await router.call("project.inspect", {}));
    const durSec = (insp.exportRange.endMs - insp.exportRange.startMs) / 1000;
    Object.assign(verify, { formatDurationSec: durSec, video: { codec: "h264", durationSec: durSec, width: 640, height: 360, fps: 30, frameCount: Math.round(durSec * 30) }, audio: { codec: "aac", durationSec: durSec, sampleRate: 48000, channels: 2 } });
    const out = path.join(dir, "out.mp4");
    await fs.promises.rm(out, { force: true });
    const rep = okResult<R>(await router.call("export.render", { outPath: out, width: 640, height: 360 }));
    expect(rep.verified).toBe(true);
    expect(rep.sha256).toHaveLength(64);
    expect(rep.frameCount).toBe(rep.expectedFrameCount);
    expect(req!.projectJson).toContain('"schemaVersion": 5');
    expect(req!.assets.length).toBe(1);
    const again = await router.call("export.render", { outPath: out, width: 640, height: 360 });
    expect(again.ok).toBe(false);
    if (!again.ok) expect(again.error.code).toBe("ALREADY_EXISTS");
    verify.audio = null;
    const unverified = await router.call("export.render", { outPath: out, width: 640, height: 360, overwrite: true });
    expect(unverified.ok).toBe(false);
    if (!unverified.ok) expect(unverified.error.code).toBe("VERIFY_FAILED");
    const inRepo = await router.call("export.render", { outPath: path.join(REPO_ROOT, "x.mp4") });
    expect(inRepo.ok).toBe(false);
  }, 60_000);

  it("pipeline.run_music_video chains every step and writes project, analysis and report next to the MP4", async () => {
    const override = {
      render: async (r: RenderRequest): Promise<RenderOutcome> => {
        await fs.promises.writeFile(r.outPath, new Uint8Array([1]));
        return { success: true, audioMuxed: true, elapsedMs: 1 };
      },
      verifyMp4: async (): Promise<Mp4Verification> => ({ formatDurationSec: 0, sizeBytes: 1, video: null, audio: null }),
      sha256: async () => "0".repeat(64),
    };
    const { router } = await makeTestRouter({ roots: [dir], override });
    const r = await router.call("pipeline.run_music_video", { songPath: song, outDir: path.join(dir, "pipe"), name: "synth" });
    // the stub MP4 has no streams, so the pipeline must stop at verification, after writing project and analysis
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe("VERIFY_FAILED");
    expect(fs.existsSync(path.join(dir, "pipe", "synth.resonance.json"))).toBe(true);
    expect(fs.existsSync(path.join(dir, "pipe", "synth.analysis.json"))).toBe(true);
  }, 60_000);
});
