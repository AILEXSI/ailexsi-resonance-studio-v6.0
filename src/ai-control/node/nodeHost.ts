/**
 * Node implementation of StudioHost: real filesystem, ffprobe / ffmpeg (no shell), real fetch, and the real
 * exporter in headless Chrome for export.render (see render.ts).
 */
import { parseWav, readWavHeader, type AudioBufferLike } from "../../ai-video/stemBeatSlicer";
import type { HostStat, MediaProbeInfo, Mp4Verification, RenderOutcome, RenderRequest, StudioHost } from "../host";
import { nodeBuiltin, nodeProcess, type NodeCrypto, type NodeFs, type NodePath } from "./builtins";
import { runOk } from "./proc";
import { renderInChrome, type EsbuildBuild } from "./render";

export interface NodeHostOptions {
  /** Repository root (for bundling the render page). */
  repoRoot: string;
  /** esbuild's build function (passed in by the script loader; esbuild is already a dependency of vite). */
  esbuildBuild?: EsbuildBuild;
  ffmpeg?: string;
  ffprobe?: string;
  chromeBin?: string;
  env?: Record<string, string | undefined>;
  log?: (line: string) => void;
}

const IMAGE_EXT = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);
const AUDIO_EXT = new Set([".mp3", ".wav", ".m4a", ".aac", ".flac", ".ogg"]);

function audioBufferFrom(channels: Float32Array[], sampleRate: number): AudioBufferLike {
  const length = channels[0]?.length ?? 0;
  return { sampleRate, numberOfChannels: channels.length, length, getChannelData: (c: number) => channels[c]! };
}

function num(v: unknown): number | null {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function fpsOf(rate: unknown): number {
  if (typeof rate !== "string") return 0;
  const [a, b] = rate.split("/").map(Number);
  return a && b ? a / b : 0;
}

export function createNodeHost(opts: NodeHostOptions): StudioHost {
  const fs = nodeBuiltin<NodeFs>("node:fs");
  const path = nodeBuiltin<NodePath>("node:path");
  const crypto = nodeBuiltin<NodeCrypto>("node:crypto");
  const env = opts.env ?? nodeProcess().env;
  const ffmpeg = opts.ffmpeg ?? env.AILEXSI_FFMPEG ?? "ffmpeg";
  const ffprobe = opts.ffprobe ?? env.AILEXSI_FFPROBE ?? "ffprobe";
  const log = opts.log ?? ((line: string) => nodeProcess().stderr.write(line + "\n"));

  const ffprobeJson = async (p: string, extra: string[] = []) => JSON.parse(new TextDecoder().decode(await runOk(ffprobe, ["-v", "error", ...extra, "-show_streams", "-show_format", "-of", "json", p], { timeoutMs: 600_000 }))) as {
    streams?: Record<string, unknown>[];
    format?: Record<string, unknown>;
  };

  const host: StudioHost = {
    path,
    realpath: (p) => fs.promises.realpath(p),
    async stat(p): Promise<HostStat | null> {
      try {
        const s = await fs.promises.stat(p);
        return { isFile: s.isFile(), isDirectory: s.isDirectory(), size: s.size };
      } catch {
        return null;
      }
    },
    readFile: (p) => fs.promises.readFile(p),
    readText: (p) => fs.promises.readFile(p, "utf8"),
    async writeText(p, text) {
      const tmp = p + ".tmp-" + crypto.randomBytes(6).toString("hex");
      await fs.promises.writeFile(tmp, text);
      await fs.promises.rename(tmp, p);
    },
    async writeBytes(p, bytes) {
      const tmp = p + ".tmp-" + crypto.randomBytes(6).toString("hex");
      await fs.promises.writeFile(tmp, bytes);
      await fs.promises.rename(tmp, p);
    },
    async mkdirp(p) {
      await fs.promises.mkdir(p, { recursive: true });
    },
    async probe(p): Promise<MediaProbeInfo> {
      const ext = path.extname(p).toLowerCase();
      if (ext === ".wav") {
        const st = await fs.promises.stat(p);
        const head = new Uint8Array(Math.min(st.size, 1024 * 1024));
        const fh = await fs.promises.open(p, "r");
        try {
          await fh.read(head, 0, head.length, 0);
        } finally {
          await fh.close();
        }
        const h = readWavHeader(head, st.size);
        return { kind: "audio", durationMs: h.durationSec * 1000, sampleRate: h.sampleRate, channels: h.channels, codec: "pcm" };
      }
      const j = await ffprobeJson(p);
      const streams = j.streams ?? [];
      const v = streams.find((s) => s.codec_type === "video" && (s.disposition as { attached_pic?: number } | undefined)?.attached_pic !== 1);
      const a = streams.find((s) => s.codec_type === "audio");
      const dur = num(j.format?.duration) ?? num(v?.duration) ?? num(a?.duration) ?? 0;
      if (IMAGE_EXT.has(ext)) {
        if (!v) throw new Error("no image stream");
        return { kind: "image", durationMs: 0, width: num(v.width) ?? undefined, height: num(v.height) ?? undefined };
      }
      if (AUDIO_EXT.has(ext)) {
        if (!a) throw new Error("no audio stream");
        // Container durations of compressed audio include encoder delay / padding (MP3: 387.000 s vs 386.96 s of
        // samples). The asset length must be the DECODED length (that is what the analysis and VIS cover), so it is
        // measured by decoding once to 8 kHz mono.
        const pcm = await runOk(ffmpeg, ["-v", "error", "-i", p, "-vn", "-ac", "1", "-ar", "8000", "-f", "s16le", "-"], { maxStdoutBytes: 64 * 1024 * 1024, timeoutMs: 600_000 });
        const decodedMs = (pcm.byteLength / 2 / 8000) * 1000;
        return { kind: "audio", durationMs: decodedMs > 0 ? decodedMs : dur * 1000, sampleRate: num(a.sample_rate) ?? undefined, channels: num(a.channels) ?? undefined, codec: String(a.codec_name ?? "") };
      }
      if (!v) throw new Error("no video stream");
      return { kind: "video", durationMs: dur * 1000, width: num(v.width) ?? undefined, height: num(v.height) ?? undefined, hasAudio: a !== undefined, codec: String(v.codec_name ?? "") };
    },
    async decodeAudio(p, sampleRate): Promise<AudioBufferLike> {
      if (path.extname(p).toLowerCase() === ".wav") {
        const buf = parseWav(await fs.promises.readFile(p));
        if (buf.sampleRate === sampleRate) return buf;
      }
      const raw = await runOk(ffmpeg, ["-v", "error", "-i", p, "-vn", "-f", "f32le", "-ac", "2", "-ar", String(sampleRate), "-"], { maxStdoutBytes: 2 * 1024 * 1024 * 1024, timeoutMs: 900_000 });
      const aligned = new Float32Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + (raw.byteLength - (raw.byteLength % 8))));
      const n = aligned.length / 2;
      const l = new Float32Array(n);
      const r = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        l[i] = aligned[2 * i]!;
        r[i] = aligned[2 * i + 1]!;
      }
      return audioBufferFrom([l, r], sampleRate);
    },
    async render(req: RenderRequest): Promise<RenderOutcome> {
      if (!opts.esbuildBuild) return { success: false, error: "render needs esbuild (run through scripts/ai-studio-*.mjs)", audioMuxed: false, elapsedMs: 0 };
      return renderInChrome(req, { repoRoot: opts.repoRoot, esbuildBuild: opts.esbuildBuild, ffmpeg, chromeBin: opts.chromeBin ?? env.CHROME_BIN ?? "google-chrome", log });
    },
    async verifyMp4(p): Promise<Mp4Verification> {
      const j = await ffprobeJson(p, ["-count_frames"]);
      const streams = j.streams ?? [];
      const v = streams.find((s) => s.codec_type === "video");
      const a = streams.find((s) => s.codec_type === "audio");
      return {
        formatDurationSec: num(j.format?.duration) ?? 0,
        sizeBytes: num(j.format?.size) ?? 0,
        video: v ? { codec: String(v.codec_name), durationSec: num(v.duration), width: num(v.width) ?? 0, height: num(v.height) ?? 0, fps: fpsOf(v.r_frame_rate), frameCount: num(v.nb_read_frames) ?? 0 } : null,
        audio: a ? { codec: String(a.codec_name), durationSec: num(a.duration), sampleRate: num(a.sample_rate) ?? 0, channels: num(a.channels) ?? 0 } : null,
      };
    },
    sha256(p) {
      return new Promise((resolve, reject) => {
        const h = crypto.createHash("sha256");
        fs.createReadStream(p)
          .on("data", (c) => h.update(c))
          .on("end", () => resolve(h.digest("hex")))
          .on("error", reject);
      });
    },
    fetch: (input, init) => globalThis.fetch(input, init),
    env,
    now: () => performance.now(),
    log,
  };
  return host;
}
