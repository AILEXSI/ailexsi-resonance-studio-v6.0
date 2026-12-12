/**
 * Browser side of export.render (bundled by src/ai-control/node/render.ts, runs in headless Chrome).
 * Loads the serialized project (schemaVersion 5), points every asset at the loopback media URL and calls the
 * REAL exporter unchanged: jobFromProject + exportWithWebCodecs with the ailexsi frame source backend.
 * Headless Chrome has no AAC encoder, so the documented test hook ExportHooks.audio.encodeAac receives the
 * exporter's real mixed AudioBuffer, sends its PCM to the host (ffmpeg encodes AAC) and returns a 2 frame stub.
 */
import { deserializeProject } from "../../core/project";
import { jobFromProject } from "../../core/exporter/job";
import { exportWithWebCodecs } from "../../core/exporter/webcodecs";
import { clearFrameSources, getFrameSourceBackend, setFrameSourceBackend } from "../../core/exporter/frame-source";
import type { ExportProgress, ExportResult } from "../../core/exporter/types";

const TOKEN = new URLSearchParams(location.search).get("t") ?? "";
const out = document.getElementById("out") ?? document.body;

async function post(path: string, body: BodyInit, type = "application/json"): Promise<void> {
  try {
    const sep = path.includes("?") ? "&" : "?";
    await fetch(path + sep + "t=" + encodeURIComponent(TOKEN), { method: "POST", headers: { "content-type": type }, body });
  } catch {
    /* host gone */
  }
}

function show(text: string): void {
  out.textContent = text;
  void post("/progress", JSON.stringify({ text }));
}

async function main(): Promise<void> {
  const job = (await (await fetch("/job.json?t=" + encodeURIComponent(TOKEN))).json()) as { projectJson: string; assetUrls: Record<string, string>; width: number; height: number; fps: number; fileName: string };
  const parsed = deserializeProject(job.projectJson);
  const project = {
    ...parsed,
    assets: parsed.assets.map((a) => (job.assetUrls[a.id] ? { ...a, objectUrl: new URL(job.assetUrls[a.id]!, location.origin).href, missing: false } : a)),
  };
  const exportJob = jobFromProject(project, { width: job.width, height: job.height, fps: job.fps, fileName: job.fileName });
  setFrameSourceBackend("ailexsi");
  clearFrameSources();
  let pcmSent = false;
  const audioHooks = {
    probeAac: async () => ({ sampleRate: 48000, channels: 2, bitrate: 192_000 }),
    encodeAac: async (buffer: AudioBuffer) => {
      const ch = buffer.numberOfChannels;
      const n = buffer.length;
      const inter = new Float32Array(n * ch);
      for (let c = 0; c < ch; c++) {
        const d = buffer.getChannelData(c);
        for (let i = 0; i < n; i++) inter[i * ch + c] = d[i]!;
      }
      await post("/pcm?sr=" + buffer.sampleRate + "&ch=" + ch, inter, "application/octet-stream");
      pcmSent = true;
      return {
        description: new Uint8Array([0x12, 0x10]),
        samples: [0, 1].map((i) => ({ data: new Uint8Array([0x21, 0x00, 0x49, 0x90, 0x02, 0x19, 0x00, 0x23, 0x80]), timestampUs: i * 23220, durationUs: 23220 })),
      };
    },
  };
  let last: ExportProgress | null = null;
  let lastShown = 0;
  const t0 = performance.now();
  let res: ExportResult;
  try {
    res = await exportWithWebCodecs(exportJob, {
      audio: audioHooks,
      onProgress: (p) => {
        last = p;
        const now = performance.now();
        if (now - lastShown > 10_000) {
          lastShown = now;
          show(p.stage + " " + p.percent + "%");
        }
      },
    });
  } catch (e) {
    res = { success: false, error: e instanceof Error ? e.message : String(e), fileName: exportJob.fileName, durationMs: exportJob.durationMs, fileSizeBytes: 0 };
  }
  const exportMs = Math.round(performance.now() - t0);
  if (res.success && res.blob) await post("/mp4", res.blob, "video/mp4");
  const lp = last as ExportProgress | null;
  await post(
    "/result",
    JSON.stringify({
      success: res.success === true && !!res.blob,
      error: res.error ?? null,
      backend: getFrameSourceBackend(),
      jobDurationMs: exportJob.durationMs,
      expectsAudio: res.expectsAudio ?? null,
      pcmSent,
      fileSizeBytes: res.fileSizeBytes ?? 0,
      videoFramesEncoded: res.videoFramesEncoded ?? lp?.videoFramesEncoded ?? null,
      visFramesEncoded: res.visFramesEncoded ?? lp?.visFramesEncoded ?? null,
      blackFramesEncoded: res.blackFramesEncoded ?? lp?.blackFramesEncoded ?? null,
      videoFramesDecoded: res.videoFramesDecoded ?? lp?.videoFramesDecoded ?? null,
      exportMs,
    }),
  );
  show(res.success ? "OK" : "FAIL " + String(res.error ?? "").slice(0, 300));
}

void main().catch(async (e) => {
  await post("/result", JSON.stringify({ success: false, error: e instanceof Error ? e.message : String(e) }));
});
