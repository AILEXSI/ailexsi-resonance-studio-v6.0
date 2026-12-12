/**
 * export.render backend: the real Studio exporter (jobFromProject + exportWithWebCodecs, unchanged) runs in
 * headless Chrome on a page bundled from src/ai-control/render/renderPage.ts. Same approach as the PR #35 render
 * proof (scripts/autocut-render-proof*), turned into a reusable host function:
 *   - one loopback server on 127.0.0.1 with a random port and a per run crypto token on every request,
 *     same origin only (no CORS), body caps (MP4 4 GiB, PCM 2 GiB, JSON 1 MiB),
 *   - media is served only from the asset paths the command layer already checked against the path policy,
 *   - the exporter's own audio mix (real mute/solo/gain/fade rules) arrives as float PCM through the documented
 *     test hook ExportHooks.audio.encodeAac (headless Chrome has no AAC encoder) and is encoded to AAC with ffmpeg,
 *   - Chrome profile, bundle and intermediate files live in a mkdtemp directory that is removed at the end.
 */
import type { RenderOutcome, RenderRequest } from "../host";
import { nodeBuiltin, nodeProcess, type NodeChildProcess, type NodeCrypto, type NodeFs, type NodeHttp, type NodeIncomingMessage, type NodeOs, type NodePath, type NodeServerResponse } from "./builtins";
import { runOk } from "./proc";

export type EsbuildBuild = (options: Record<string, unknown>) => Promise<unknown>;

export interface RenderEnv {
  repoRoot: string;
  esbuildBuild: EsbuildBuild;
  ffmpeg: string;
  chromeBin: string;
  log: (line: string) => void;
}

const MP4_LIMIT = 4 * 1024 * 1024 * 1024;
const PCM_LIMIT = 2 * 1024 * 1024 * 1024;
const JSON_LIMIT = 1024 * 1024;

export async function renderInChrome(req: RenderRequest, env: RenderEnv): Promise<RenderOutcome> {
  const fs = nodeBuiltin<NodeFs>("node:fs");
  const path = nodeBuiltin<NodePath>("node:path");
  const os = nodeBuiltin<NodeOs>("node:os");
  const http = nodeBuiltin<NodeHttp>("node:http");
  const crypto = nodeBuiltin<NodeCrypto>("node:crypto");
  const cp = nodeBuiltin<NodeChildProcess>("node:child_process");
  const t0 = performance.now();
  const work = await fs.promises.mkdtemp(path.join(os.tmpdir(), "ai-studio-render-"));
  const profile = path.join(work, "chrome");
  const bundlePath = path.join(work, "render.js");
  const nosound = path.join(work, "video.mp4");
  const pcmPath = path.join(work, "audio.f32");
  const token = crypto.randomBytes(24).toString("hex");
  const assetById = new Map(req.assets.map((a) => [a.id, a]));
  let chrome: ReturnType<NodeChildProcess["spawn"]> | null = null;
  let server: ReturnType<NodeHttp["createServer"]> | null = null;
  let pcmMeta: { sampleRate: number; channels: number } | null = null;
  let mp4Written = false;
  try {
    await env.esbuildBuild({
      absWorkingDir: env.repoRoot,
      entryPoints: [path.join(env.repoRoot, "src", "ai-control", "render", "renderPage.ts")],
      outfile: bundlePath,
      bundle: true,
      format: "esm",
      platform: "browser",
      target: "es2022",
      logLevel: "warning",
      define: { __AILEXSI_PRODUCT_VERSION__: '"6.0.0"', __AILEXSI_GIT_SHA__: '"ai-control"', __AILEXSI_GIT_BRANCH__: '"ai-control"', __AILEXSI_DIAG_SOURCEMAP__: '"0"' },
    });
    const assetUrls: Record<string, string> = {};
    for (const a of req.assets) assetUrls[a.id] = "/asset/" + encodeURIComponent(a.id) + "?t=" + token;
    const jobJson = JSON.stringify({ projectJson: req.projectJson, assetUrls, width: req.width, height: req.height, fps: req.fps, fileName: path.basename(req.outPath) });
    let origin = "";

    const done = new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("render timed out after " + req.timeoutMs + " ms")), req.timeoutMs);
      const finish = (body: Record<string, unknown>) => {
        clearTimeout(timer);
        resolve(body);
      };
      const deny = (r: NodeIncomingMessage, s: NodeServerResponse, status: number) => {
        if (!s.headersSent) {
          s.writeHead(status, { "content-type": "text/plain" });
          s.end(String(status));
        }
        r.resume();
      };
      const toFile = (r: NodeIncomingMessage, dest: string, limit: number) =>
        new Promise<number>((res, rej) => {
          const out = fs.createWriteStream(dest);
          let n = 0;
          let over = false;
          r.on("data", (c) => {
            if (over) return;
            n += c.byteLength;
            if (n > limit) {
              over = true;
              out.destroy();
              r.destroy();
              rej(new Error("too large"));
              return;
            }
            out.write(c);
          });
          r.on("end", () => {
            if (!over) out.end(() => res(n));
          });
          r.on("error", rej);
          out.on("error", rej);
        });
      const readJson = (r: NodeIncomingMessage) =>
        new Promise<Record<string, unknown>>((res, rej) => {
          const chunks: Uint8Array[] = [];
          let n = 0;
          r.on("data", (c) => {
            n += c.byteLength;
            if (n > JSON_LIMIT) {
              r.destroy();
              rej(new Error("too large"));
              return;
            }
            chunks.push(c);
          });
          r.on("end", () => {
            try {
              const all = new Uint8Array(n);
              let off = 0;
              for (const c of chunks) {
                all.set(c, off);
                off += c.byteLength;
              }
              res(JSON.parse(new TextDecoder().decode(all)) as Record<string, unknown>);
            } catch {
              res({});
            }
          });
          r.on("error", rej);
        });

      server = http.createServer((r, s) => {
        const u = new URL(r.url ?? "/", origin || "http://127.0.0.1");
        const o = r.headers.origin;
        if (o !== undefined && o !== origin) return deny(r, s, 403);
        if (u.searchParams.get("t") !== token) return deny(r, s, 403);
        if (r.method === "GET" && u.pathname === "/") {
          s.writeHead(200, { "content-type": "text/html" });
          s.end('<!doctype html><html><head><meta charset="utf-8"><title>render</title></head><body><pre id="out">starting</pre><script type="module" src="/render.js?t=' + token + '"><\/script></body></html>');
          return;
        }
        if (r.method === "GET" && u.pathname === "/render.js") {
          void fs.promises.readFile(bundlePath).then((b) => {
            s.writeHead(200, { "content-type": "text/javascript" });
            s.end(b);
          });
          return;
        }
        if (r.method === "GET" && u.pathname === "/job.json") {
          s.writeHead(200, { "content-type": "application/json" });
          s.end(jobJson);
          return;
        }
        if (r.method === "GET" && u.pathname.startsWith("/asset/")) {
          const a = assetById.get(decodeURIComponent(u.pathname.slice("/asset/".length)));
          if (!a) return deny(r, s, 404);
          let size: number;
          try {
            size = fs.statSync(a.path).size;
          } catch {
            return deny(r, s, 404);
          }
          const range = typeof r.headers.range === "string" ? /bytes=(\d+)-(\d*)/.exec(r.headers.range) : null;
          if (range) {
            const start = Number(range[1]);
            const end = range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
            if (!(start >= 0 && end >= start && start < size)) {
              s.writeHead(416, { "content-range": "bytes */" + size });
              s.end();
              return;
            }
            s.writeHead(206, { "content-type": a.mimeType, "content-length": String(end - start + 1), "content-range": "bytes " + start + "-" + end + "/" + size, "accept-ranges": "bytes" });
            fs.createReadStream(a.path, { start, end }).pipe(s);
            return;
          }
          s.writeHead(200, { "content-type": a.mimeType, "content-length": String(size), "accept-ranges": "bytes" });
          fs.createReadStream(a.path).pipe(s);
          return;
        }
        if (r.method !== "POST") return deny(r, s, 404);
        void (async () => {
          try {
            if (u.pathname === "/mp4") {
              await toFile(r, nosound, MP4_LIMIT);
              mp4Written = true;
            } else if (u.pathname === "/pcm") {
              const sampleRate = Number(u.searchParams.get("sr"));
              const channels = Number(u.searchParams.get("ch"));
              if (!(Number.isInteger(sampleRate) && sampleRate >= 8000 && sampleRate <= 192000 && Number.isInteger(channels) && channels >= 1 && channels <= 8)) return deny(r, s, 400);
              await toFile(r, pcmPath, PCM_LIMIT);
              pcmMeta = { sampleRate, channels };
            } else if (u.pathname === "/progress") {
              const b = await readJson(r);
              env.log("render: " + String(b.text ?? "").slice(0, 200));
            } else if (u.pathname === "/result") {
              const b = await readJson(r);
              s.writeHead(200, { "content-type": "application/json" });
              s.end("{}");
              finish(b);
              return;
            } else return deny(r, s, 404);
            s.writeHead(200, { "content-type": "application/json" });
            s.end("{}");
          } catch {
            deny(r, s, 413);
          }
        })();
      });
      server.listen(0, "127.0.0.1", () => {
        const addr = server!.address();
        const port = typeof addr === "object" && addr ? addr.port : 0;
        origin = "http://127.0.0.1:" + port;
        const proc = nodeProcess();
        const args = [
          "--headless=new",
          ...(typeof proc.getuid === "function" && proc.getuid() === 0 ? ["--no-sandbox"] : []),
          "--disable-gpu",
          "--disable-dev-shm-usage",
          "--disable-extensions",
          "--no-first-run",
          "--user-data-dir=" + profile,
          "--autoplay-policy=no-user-gesture-required",
          "--use-gl=angle",
          "--use-angle=swiftshader-webgl",
          "--window-size=900,700",
          origin + "/?t=" + token,
        ];
        chrome = cp.spawn(env.chromeBin, args, { stdio: ["ignore", "ignore", "ignore"] });
        chrome.on("error", (e) => reject(new Error("chrome could not start: " + e.message)));
      });
    });
    const result = await done;
    if (result.success !== true) return { success: false, error: String(result.error ?? "export failed").slice(0, 600), exporter: result, audioMuxed: false, elapsedMs: Math.round(performance.now() - t0) };
    if (!mp4Written) return { success: false, error: "exporter reported success but no MP4 arrived", exporter: result, audioMuxed: false, elapsedMs: Math.round(performance.now() - t0) };
    const tmpOut = req.outPath + ".tmp-" + crypto.randomBytes(6).toString("hex") + ".mp4";
    const meta = pcmMeta as { sampleRate: number; channels: number } | null;
    if (meta) {
      await runOk(env.ffmpeg, ["-v", "error", "-y", "-i", nosound, "-f", "f32le", "-ar", String(meta.sampleRate), "-ac", String(meta.channels), "-i", pcmPath, "-map", "0:v:0", "-map", "1:a:0", "-c:v", "copy", "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart", tmpOut], { timeoutMs: 1_800_000 });
    } else {
      await runOk(env.ffmpeg, ["-v", "error", "-y", "-i", nosound, "-map", "0:v:0", "-c", "copy", "-movflags", "+faststart", tmpOut], { timeoutMs: 1_800_000 });
    }
    await fs.promises.rename(tmpOut, req.outPath);
    return { success: true, exporter: result, audioMuxed: meta !== null, elapsedMs: Math.round(performance.now() - t0) };
  } catch (e) {
    return { success: false, error: e instanceof Error ? e.message.slice(0, 600) : String(e), audioMuxed: false, elapsedMs: Math.round(performance.now() - t0) };
  } finally {
    try {
      (chrome as { kill(s?: string): boolean } | null)?.kill("SIGTERM");
    } catch {
      /* */
    }
    try {
      (server as { close(): void; closeAllConnections?: () => void } | null)?.closeAllConnections?.();
      (server as { close(): void } | null)?.close();
    } catch {
      /* */
    }
    await new Promise((r) => setTimeout(r, 300));
    await fs.promises.rm(work, { recursive: true, force: true }).catch(() => undefined);
  }
}
