/**
 * PR-D render proof (opt-in, NOT part of vitest): song in -> applySongAndAutoCut -> real exporter.
 * Bundled and driven by scripts/autocut-render-proof-run.mjs in headless Chrome. Nothing here changes
 * src/core/exporter: only the documented test hook ExportHooks.audio is used (headless Chrome has no AAC).
 * The audio of the produced MP4 is a stub; the runner muxes the real song with ffmpeg afterwards.
 */
import { analyzeStemBuffer } from "../src/ai-video/stemBeatSlicer";
import { autoCutInputFrom } from "../src/ai-video/autoCutPlanner";
import { applySongAndAutoCut } from "../src/app/autoCutSong";
import { createSession } from "../src/app/session";
import { createMemoryBlobStore } from "../src/core/persistence";
import { jobFromProject } from "../src/core/exporter/job";
import { exportWithWebCodecs } from "../src/core/exporter/webcodecs";
import { clearFrameSources, getFrameSourceBackend, setFrameSourceBackend } from "../src/core/exporter/frame-source";
import { visualizerEventsOf } from "../src/core/visualizer";
import type { MediaAsset, Project } from "../src/core/models";
import type { ExportProgress, ExportResult } from "../src/core/exporter/types";
import { decodeStemFile } from "../src/ui/beat-slicer-lab/labAudio";
import { deriveSectionsAndPlan } from "../src/ui/beat-slicer-lab/labModel";

const qs = new URLSearchParams(location.search);
const RECEIVE = "http://127.0.0.1:" + (qs.get("receive") || "18788");
const TOKEN = qs.get("t") || "";
const AUDIO = qs.get("audio") || "/media/mix.wav";
const VARIANT = qs.get("variant") || "vis";
const WIDTH = Number(qs.get("width") || 640);
const HEIGHT = Number(qs.get("height") || 360);
const FPS = Number(qs.get("fps") || 30);
const EXPORT_AUDIO = qs.get("exportAudio"); // differential proof: same plan, other (e.g. silent) audio file for the export
const POOL = (qs.get("pool") || "").split(",").filter(Boolean);
const POOL_META = JSON.parse(qs.get("poolMeta") || "{}") as Record<string, { durationMs: number; width?: number; height?: number }>;
const out = document.getElementById("out") || document.body;

async function post(path: string, body: BodyInit, type = "application/json") {
  try {
    const u = new URL(path, RECEIVE);
    u.searchParams.set("t", TOKEN);
    await fetch(u.href, { method: "POST", headers: { "content-type": type, "x-autocut-token": TOKEN }, body });
  } catch {
    /* receiver gone */
  }
}
function show(text: string) {
  out.textContent = text;
  void post("/progress", JSON.stringify({ text, t: Math.round(performance.now()) }));
}

function poolAssets(): MediaAsset[] {
  return POOL.map((url, i) => {
    const name = url.split("/").pop()!;
    const kind = /\.(png|jpe?g)$/i.test(name) ? "image" : "video";
    const meta = POOL_META[name] ?? { durationMs: 10_000 };
    return {
      id: `pool-${i}`,
      name,
      kind,
      mimeType: kind === "image" ? "image/png" : "video/mp4",
      durationMs: meta.durationMs,
      blobId: `pool-${i}`,
      objectUrl: new URL(url, location.origin).href,
      missing: false,
      hasAudio: false,
      width: meta.width,
      height: meta.height,
    } as MediaAsset;
  });
}

async function main() {
  const timing: Record<string, number> = {};
  const lap = (k: string, t0: number) => {
    timing[k] = Math.round(performance.now() - t0);
  };
  show(`load ${AUDIO}`);
  let t = performance.now();
  const resp = await fetch(new URL(AUDIO, location.origin));
  const blob = await resp.blob();
  const file = new File([blob], AUDIO.split("/").pop()!, { type: blob.type || "audio/wav" });
  lap("fetchSongMs", t);

  // Lab path: decode, analyse, sections (same functions as the Lab; the worker only moves analyzeStemBuffer).
  t = performance.now();
  const buffer = await decodeStemFile(file);
  lap("decodeMs", t);
  t = performance.now();
  const result = analyzeStemBuffer(buffer, { modelProfile: "wan-2.1" });
  lap("analyzeMs", t);
  t = performance.now();
  const derived = deriveSectionsAndPlan(result, { kind: "mix", buffer });
  lap("sectionsMs", t);
  if (result.status !== "OK" || !derived.sections || derived.sections.status !== "OK") {
    throw new Error(`analysis not usable: ${result.status} / ${derived.sections?.status ?? derived.sectionsNote}`);
  }
  const input = autoCutInputFrom(result, derived.sections);

  let session = createSession(createMemoryBlobStore());
  if (VARIANT === "pool") {
    session = { ...session, project: { ...session.project, assets: poolAssets() } };
  }
  t = performance.now();
  const applied = await applySongAndAutoCut(session, { input, song: { file, kind: "mix" }, rounding: "nearest", replaceExisting: false });
  lap("songAndAutoCutMs", t);
  if (!applied.ok) throw new Error(`applySongAndAutoCut: ${applied.error.code} ${applied.message}`);
  let project: Project = applied.session.project;
  if (EXPORT_AUDIO) {
    const swap = new URL(EXPORT_AUDIO, location.origin).href;
    project = { ...project, assets: project.assets.map((a) => (a.kind === "audio" ? { ...a, objectUrl: swap } : a)) };
  }
  const events = visualizerEventsOf(project).map((e) => ({ id: e.id, sceneId: e.sceneId, startMs: e.startMs, durationMs: e.durationMs }));
  const v1 = project.clips
    .filter((c) => c.trackId === "V1")
    .map((c) => ({ id: c.id, assetId: c.assetId, startMs: c.startMs, durationMs: c.durationMs, sourceInMs: c.sourceInMs }));
  const a1 = project.clips.filter((c) => c.trackId === "A1").map((c) => ({ id: c.id, assetId: c.assetId, startMs: c.startMs, durationMs: c.durationMs }));
  const sections = derived.sections.sections.map((s) => ({ index: s.index, label: s.label, startTime: s.startTime, endTime: s.endTime }));
  await post(
    "/plan",
    JSON.stringify({
      variant: VARIANT,
      message: applied.message,
      report: applied.report,
      songMs: a1[0]?.durationMs ?? null,
      bpm: result.bpm,
      historyPast: applied.session.history.past.length,
      sections,
      events,
      v1,
      a1,
      assets: project.assets.map((a) => ({ id: a.id, name: a.name, kind: a.kind, durationMs: a.durationMs })),
    }),
  );

  const job = jobFromProject(project, { width: WIDTH, height: HEIGHT, fps: FPS, fileName: `autocut-${VARIANT}.mp4` });
  setFrameSourceBackend("ailexsi");
  clearFrameSources();
  const mixedAudioStub = {
    // Headless Chrome has no AAC encoder: announce a layout and hand back a 2 frame stub track.
    probeAac: async () => ({ sampleRate: 44100, channels: 2, bitrate: 128_000 }),
    encodeAac: async () => ({
      description: new Uint8Array([0x12, 0x10]),
      samples: [0, 1].map((i) => ({ data: new Uint8Array([0x21, 0x00, 0x49, 0x90, 0x02, 0x19, 0x00, 0x23, 0x80]), timestampUs: i * 23220, durationUs: 23220 })),
    }),
  };
  let last = null as ExportProgress | null;
  let lastShown = 0;
  t = performance.now();
  let res: ExportResult;
  try {
    res = await exportWithWebCodecs(job, {
      audio: mixedAudioStub,
      onProgress: (p) => {
        last = p;
        const now = performance.now();
        if (now - lastShown > 5000) {
          lastShown = now;
          show(`${p.stage} ${p.percent}% t=${p.currentTimeMs ?? "?"} req/dec/enc ${p.videoFramesRequested}/${p.videoFramesDecoded}/${p.videoFramesEncoded} vis ${p.visFramesEncoded}`);
        }
      },
    });
  } catch (e) {
    res = { success: false, error: e instanceof Error ? e.message : String(e), fileName: job.fileName, durationMs: job.durationMs, fileSizeBytes: 0 };
  }
  lap("exportMs", t);
  if (res.success && res.blob) await post(`/mp4?name=${encodeURIComponent(job.fileName)}`, res.blob, "video/mp4");
  await post(
    "/result",
    JSON.stringify({
      variant: VARIANT,
      success: res.success === true,
      error: res.error ?? null,
      backend: getFrameSourceBackend(),
      job: { durationMs: job.durationMs, width: job.width, height: job.height, fps: job.fps, expectsAudio: res.expectsAudio ?? null },
      fileSizeBytes: res.fileSizeBytes ?? 0,
      videoFramesRequested: res.videoFramesRequested ?? last?.videoFramesRequested ?? null,
      videoFramesDecoded: res.videoFramesDecoded ?? last?.videoFramesDecoded ?? null,
      videoFramesEncoded: res.videoFramesEncoded ?? last?.videoFramesEncoded ?? null,
      visFramesEncoded: res.visFramesEncoded ?? last?.visFramesEncoded ?? null,
      blackFramesEncoded: res.blackFramesEncoded ?? last?.blackFramesEncoded ?? null,
      timing,
    }),
  );
  show(res.success ? `OK ${res.fileSizeBytes} bytes` : `FAIL ${(res.error ?? "").slice(0, 300)}`);
}

void main().catch(async (e) => {
  const msg = e instanceof Error ? `${e.message}\n${e.stack ?? ""}` : String(e);
  show(`FAIL ${msg}`);
  await post("/result", JSON.stringify({ success: false, error: msg }));
});
