/**
 * media.generate adapter interface (provider agnostic, opt-in, local first).
 *
 * Environment (host process only, never stored in a project):
 *   AILEXSI_MEDIA_GEN=1                 opt-in. Anything else = OFF (default): zero network calls, clean fallback.
 *   AILEXSI_MEDIA_GEN_PROVIDER          "comfyui" (default) or "http".
 *   AILEXSI_MEDIA_GEN_URL               default http://127.0.0.1:8188 (ComfyUI). Loopback only unless
 *   AILEXSI_MEDIA_GEN_ALLOW_REMOTE=1    is set (then https is required).
 *   AILEXSI_MEDIA_GEN_TIMEOUT_MS        per clip, default 600000, clamped 1000..3600000.
 *   AILEXSI_MEDIA_GEN_MAX_BYTES         per clip, default 512 MiB, clamped 1 KiB..2 GiB.
 *   AILEXSI_COMFY_WORKFLOW              ComfyUI only: path of an API format workflow JSON (Wan or LTX) with the
 *                                       placeholders {{PROMPT}} {{SEED}} {{FRAMES}} {{FPS}} {{WIDTH}} {{HEIGHT}}.
 *
 * HTTP protocol (any local generator): POST <url>/generate with the MediaGenJob JSON. Answer either a video/*
 * body (the clip bytes) or JSON {"videoBase64": "..."}.
 * ComfyUI protocol: POST <url>/prompt {prompt, client_id}, poll GET <url>/history/<id>, fetch GET <url>/view.
 */
import { isLoopbackHost } from "./directorProvider";

export type MediaGenProviderId = "comfyui" | "http";

export interface MediaGenConfig {
  enabled: boolean;
  provider: MediaGenProviderId;
  baseUrl: string;
  timeoutMs: number;
  maxBytes: number;
  workflowPath: string | null;
}

export interface MediaGenJob {
  sectionIndex: number;
  prompt: string;
  /** Valid frame count of the model profile (Wan 4n+1, LTX 8n+1). */
  frameCount: number;
  fps: number;
  width: number;
  height: number;
  seed: number;
  profileId: string;
  durationSec: number;
}

export interface MediaGenAdapter {
  readonly id: MediaGenProviderId;
  generate(job: MediaGenJob): Promise<Uint8Array>;
}

export class MediaGenError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "MediaGenError";
    this.code = code;
  }
}

const MIN_TIMEOUT = 1000;
const MAX_TIMEOUT = 3_600_000;
const MAX_MAX_BYTES = 2 * 1024 * 1024 * 1024;

export type MediaGenConfigOutcome = { ok: true; config: MediaGenConfig } | { ok: false; code: string; message: string };

export function mediaGenConfigFromEnv(env: Readonly<Record<string, string | undefined>>): MediaGenConfigOutcome {
  const enabled = env.AILEXSI_MEDIA_GEN === "1";
  const provider = (env.AILEXSI_MEDIA_GEN_PROVIDER || "comfyui") as MediaGenProviderId;
  if (provider !== "comfyui" && provider !== "http") return { ok: false, code: "BAD_PROVIDER", message: "AILEXSI_MEDIA_GEN_PROVIDER must be comfyui or http" };
  const raw = env.AILEXSI_MEDIA_GEN_URL || "http://127.0.0.1:8188";
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return { ok: false, code: "BAD_URL", message: "AILEXSI_MEDIA_GEN_URL is not a URL" };
  }
  if ((u.protocol !== "http:" && u.protocol !== "https:") || u.username || u.password || u.search || u.hash) return { ok: false, code: "BAD_URL", message: "media generator URL must be plain http(s)" };
  const remote = !isLoopbackHost(u.hostname);
  if (remote && env.AILEXSI_MEDIA_GEN_ALLOW_REMOTE !== "1") return { ok: false, code: "REMOTE_NOT_ALLOWED", message: "non loopback media generator needs AILEXSI_MEDIA_GEN_ALLOW_REMOTE=1" };
  if (remote && u.protocol !== "https:") return { ok: false, code: "REMOTE_NOT_ALLOWED", message: "a remote media generator must use https" };
  const t = Number(env.AILEXSI_MEDIA_GEN_TIMEOUT_MS || 600_000);
  const b = Number(env.AILEXSI_MEDIA_GEN_MAX_BYTES || 512 * 1024 * 1024);
  return {
    ok: true,
    config: {
      enabled,
      provider,
      baseUrl: u.protocol + "//" + u.host + u.pathname.replace(/\/+$/, ""),
      timeoutMs: Math.min(MAX_TIMEOUT, Math.max(MIN_TIMEOUT, Number.isFinite(t) ? t : 600_000)),
      maxBytes: Math.min(MAX_MAX_BYTES, Math.max(1024, Number.isFinite(b) ? b : 512 * 1024 * 1024)),
      workflowPath: env.AILEXSI_COMFY_WORKFLOW || null,
    },
  };
}

/** Reads a response body with a hard byte cap (Content-Length first, then a counter). */
export async function readCappedBytes(res: Response, maxBytes: number, ctrl: AbortController): Promise<Uint8Array> {
  const cl = Number(res.headers.get("content-length") ?? "");
  if (Number.isFinite(cl) && cl > maxBytes) {
    ctrl.abort();
    throw new MediaGenError("TOO_LARGE", "clip exceeds the size cap");
  }
  const reader = res.body?.getReader();
  if (!reader) return new Uint8Array(0);
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > maxBytes) {
      try {
        await reader.cancel();
      } catch {
        /* ignore */
      }
      ctrl.abort();
      throw new MediaGenError("TOO_LARGE", "clip exceeds the size cap");
    }
    chunks.push(value);
  }
  const all = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    all.set(c, off);
    off += c.byteLength;
  }
  return all;
}

async function withTimeout<T>(timeoutMs: number, run: (ctrl: AbortController) => Promise<T>): Promise<T> {
  const ctrl = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    ctrl.abort();
  }, timeoutMs);
  try {
    return await run(ctrl);
  } catch (e) {
    if (timedOut) throw new MediaGenError("TIMEOUT", "generator did not answer within " + timeoutMs + " ms");
    if (e instanceof MediaGenError) throw e;
    throw new MediaGenError("UNAVAILABLE", "generator not reachable or failed");
  } finally {
    clearTimeout(timer);
  }
}

function base64ToBytes(b64: string, maxBytes: number): Uint8Array {
  if (!/^[A-Za-z0-9+/=\s]*$/.test(b64)) throw new MediaGenError("BAD_RESPONSE", "videoBase64 is not base64");
  if ((b64.length * 3) / 4 > maxBytes) throw new MediaGenError("TOO_LARGE", "clip exceeds the size cap");
  const bin = atob(b64.replace(/\s+/g, ""));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function createHttpGeneratorAdapter(config: MediaGenConfig, fetchImpl: typeof fetch): MediaGenAdapter {
  return {
    id: "http",
    generate: (job) =>
      withTimeout(config.timeoutMs, async (ctrl) => {
        const res = await fetchImpl(config.baseUrl + "/generate", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(job),
          signal: ctrl.signal,
          redirect: "error",
          credentials: "omit",
        });
        if (!res.ok) throw new MediaGenError("HTTP_" + res.status, "generator answered HTTP " + res.status);
        const type = (res.headers.get("content-type") ?? "").toLowerCase();
        if (type.startsWith("video/")) return readCappedBytes(res, config.maxBytes, ctrl);
        const raw = new TextDecoder().decode(await readCappedBytes(res, Math.min(config.maxBytes * 2, MAX_MAX_BYTES), ctrl));
        let body: unknown;
        try {
          body = JSON.parse(raw);
        } catch {
          throw new MediaGenError("BAD_RESPONSE", "generator answer is neither video nor JSON");
        }
        const b64 = (body as { videoBase64?: unknown })?.videoBase64;
        if (typeof b64 !== "string" || b64.length === 0) throw new MediaGenError("BAD_RESPONSE", "JSON answer without videoBase64");
        return base64ToBytes(b64, config.maxBytes);
      }),
  };
}

/** Fills the workflow template. The prompt is JSON string escaped, numbers are integers. */
export function fillComfyWorkflow(template: string, job: MediaGenJob): unknown {
  const esc = JSON.stringify(job.prompt).slice(1, -1);
  const text = template
    .split("{{PROMPT}}").join(esc)
    .split("{{SEED}}").join(String(Math.trunc(job.seed)))
    .split("{{FRAMES}}").join(String(Math.trunc(job.frameCount)))
    .split("{{FPS}}").join(String(Math.trunc(job.fps)))
    .split("{{WIDTH}}").join(String(Math.trunc(job.width)))
    .split("{{HEIGHT}}").join(String(Math.trunc(job.height)));
  try {
    return JSON.parse(text);
  } catch {
    throw new MediaGenError("BAD_WORKFLOW", "ComfyUI workflow is not valid JSON after filling the placeholders");
  }
}

interface ComfyFile {
  filename: string;
  subfolder?: string;
  type?: string;
}

function findComfyVideo(history: unknown, promptId: string): ComfyFile | null {
  const entry = (history as Record<string, { outputs?: Record<string, Record<string, unknown>> }>)?.[promptId];
  const outputs = entry?.outputs;
  if (!outputs || typeof outputs !== "object") return null;
  for (const node of Object.values(outputs)) {
    for (const key of ["videos", "gifs", "images"]) {
      const list = (node as Record<string, unknown>)[key];
      if (!Array.isArray(list)) continue;
      for (const f of list) {
        const file = f as ComfyFile;
        if (file && typeof file.filename === "string" && /\.(mp4|webm|mov)$/i.test(file.filename)) return file;
      }
    }
  }
  return null;
}

export function createComfyUiAdapter(config: MediaGenConfig, workflowTemplate: string, fetchImpl: typeof fetch, sleep: (ms: number) => Promise<void>, pollMs = 2000): MediaGenAdapter {
  return {
    id: "comfyui",
    generate: (job) =>
      withTimeout(config.timeoutMs, async (ctrl) => {
        const workflow = fillComfyWorkflow(workflowTemplate, job);
        const post = await fetchImpl(config.baseUrl + "/prompt", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ prompt: workflow, client_id: "ailexsi-resonance-studio" }),
          signal: ctrl.signal,
          redirect: "error",
          credentials: "omit",
        });
        if (!post.ok) throw new MediaGenError("HTTP_" + post.status, "ComfyUI /prompt answered HTTP " + post.status);
        const queued = JSON.parse(new TextDecoder().decode(await readCappedBytes(post, 1024 * 1024, ctrl))) as { prompt_id?: unknown };
        const id = queued.prompt_id;
        if (typeof id !== "string" || !/^[A-Za-z0-9-]{1,80}$/.test(id)) throw new MediaGenError("BAD_RESPONSE", "ComfyUI returned no prompt_id");
        for (;;) {
          if (ctrl.signal.aborted) throw new MediaGenError("TIMEOUT", "aborted");
          const h = await fetchImpl(config.baseUrl + "/history/" + encodeURIComponent(id), { signal: ctrl.signal, redirect: "error", credentials: "omit" });
          if (h.ok) {
            const hist = JSON.parse(new TextDecoder().decode(await readCappedBytes(h, 8 * 1024 * 1024, ctrl)));
            const file = findComfyVideo(hist, id);
            if (file) {
              const q = new URLSearchParams({ filename: file.filename, subfolder: file.subfolder ?? "", type: file.type ?? "output" });
              const v = await fetchImpl(config.baseUrl + "/view?" + q.toString(), { signal: ctrl.signal, redirect: "error", credentials: "omit" });
              if (!v.ok) throw new MediaGenError("HTTP_" + v.status, "ComfyUI /view answered HTTP " + v.status);
              return readCappedBytes(v, config.maxBytes, ctrl);
            }
          }
          await sleep(pollMs);
        }
      }),
  };
}
