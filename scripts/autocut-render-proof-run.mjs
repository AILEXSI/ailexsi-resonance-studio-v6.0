/**
 * PR-D runner (opt-in): AUTOCUT_RENDER=1 node scripts/autocut-render-proof-run.mjs
 * Bundles scripts/autocut-render-proof.ts with esbuild (already a devDependency), serves the repo and
 * MEDIA_DIR (outside the repo, never committed) and drives headless Chrome. Output goes to ARTIFACT_DIR.
 *
 * env: AUTOCUT_RENDER=1 (required), AUDIO (file name inside MEDIA_DIR, default mix.wav), VARIANT (vis|pool),
 *      POOL (comma list of file names in MEDIA_DIR), EXPORT_AUDIO (differential: file in MEDIA_DIR used for the export instead of the song), POOL_META (json {name:{durationMs,width,height}}),
 *      WIDTH, HEIGHT, FPS, MEDIA_DIR, ARTIFACT_DIR, TIMEOUT_MS, CHROME_BIN, TAG
 */
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync, readFileSync, existsSync, statSync, createReadStream } from "node:fs";
import { dirname, extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

if (process.env.AUTOCUT_RENDER !== "1") {
  console.log("autocut render proof is opt-in: set AUTOCUT_RENDER=1");
  process.exit(0);
}
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const PORT = Number(process.env.PORT || 1438);
const RECEIVE = Number(process.env.RECEIVE || 18788);
const VARIANT = process.env.VARIANT || "vis";
const TAG = process.env.TAG || VARIANT;
const MEDIA_DIR = process.env.MEDIA_DIR || "/workspace/artifacts/autocut-render/media";
const ARTIFACT_DIR = process.env.ARTIFACT_DIR || "/workspace/artifacts/autocut-render";
const TIMEOUT_MS = Number(process.env.TIMEOUT_MS || 3_000_000);
const profile = `/tmp/autocut-render-chrome-${TAG}`;
mkdirSync(ARTIFACT_DIR, { recursive: true });
const tmpDir = join("/tmp", "autocut-render-bundle");
mkdirSync(tmpDir, { recursive: true });
const bundlePath = join(tmpDir, `proof-${TAG}.js`);
await build({ absWorkingDir: root, entryPoints: [join(root, "scripts", "autocut-render-proof.ts")], outfile: bundlePath, bundle: true, format: "esm", platform: "browser", target: "es2022", logLevel: "warning" });

const html = `<!doctype html><html><head><meta charset="utf-8"><title>autocut render proof</title></head><body><pre id="out">starting</pre><script type="module" src="/bundle.js"></script></body></html>`;
const MIME = { ".js": "text/javascript", ".mp4": "video/mp4", ".mp3": "audio/mpeg", ".wav": "audio/wav", ".png": "image/png", ".html": "text/html" };

let planJson = null;
let mp4Path = null;
const done = new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error("timed out")), TIMEOUT_MS);
  const recv = createServer((req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Headers", "content-type");
    if (req.method === "OPTIONS") { res.writeHead(204); res.end(); return; }
    const u = new URL(req.url, "http://x");
    if (req.method === "POST" && u.pathname === "/mp4") {
      mp4Path = join(ARTIFACT_DIR, `${TAG}-nosound.mp4`);
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => { writeFileSync(mp4Path, Buffer.concat(chunks)); res.writeHead(200); res.end("{}"); console.log("wrote", mp4Path); });
      return;
    }
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" }); res.end("{}");
      let body = {}; try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch {}
      if (u.pathname === "/progress") console.log("progress", String(body.text ?? "").slice(0, 200));
      if (u.pathname === "/plan") { planJson = body; writeFileSync(join(ARTIFACT_DIR, `${TAG}-plan.json`), JSON.stringify(body, null, 1)); console.log("plan", body.message); }
      if (u.pathname === "/result") { clearTimeout(timer); recv.close(); resolve(body); }
    });
  });
  recv.listen(RECEIVE, "127.0.0.1");
});

const files = createServer((req, res) => {
  const url = new URL(req.url || "/", `http://127.0.0.1:${PORT}`);
  if (url.pathname === "/" || url.pathname === "/qa.html") { res.writeHead(200, { "content-type": "text/html" }); res.end(html); return; }
  if (url.pathname === "/bundle.js") { res.writeHead(200, { "content-type": "text/javascript" }); res.end(readFileSync(bundlePath)); return; }
  if (!url.pathname.startsWith("/media/") || url.pathname.includes("..")) { res.writeHead(404); res.end(); return; }
  const file = join(MEDIA_DIR, url.pathname.slice("/media/".length));
  if (!existsSync(file)) { res.writeHead(404); res.end(); return; }
  const size = statSync(file).size;
  const type = MIME[extname(file)] || "application/octet-stream";
  const range = req.headers.range && /bytes=(\d+)-(\d*)/.exec(req.headers.range);
  if (range) {
    const start = Number(range[1]); const end = range[2] ? Number(range[2]) : size - 1;
    res.writeHead(206, { "content-type": type, "content-length": String(end - start + 1), "content-range": `bytes ${start}-${end}/${size}`, "accept-ranges": "bytes" });
    createReadStream(file, { start, end }).pipe(res);
    return;
  }
  res.writeHead(200, { "content-type": type, "content-length": String(size), "accept-ranges": "bytes" });
  createReadStream(file).pipe(res);
});
await new Promise((r) => files.listen(PORT, "127.0.0.1", r));

const qs = new URLSearchParams({ receive: String(RECEIVE), variant: VARIANT, audio: `/media/${process.env.AUDIO || "mix.wav"}`, width: process.env.WIDTH || "640", height: process.env.HEIGHT || "360", fps: process.env.FPS || "30" });
if (process.env.EXPORT_AUDIO) qs.set("exportAudio", `/media/${process.env.EXPORT_AUDIO}`);
if (process.env.POOL) qs.set("pool", process.env.POOL.split(",").map((n) => `/media/${n}`).join(","));
if (process.env.POOL_META) qs.set("poolMeta", process.env.POOL_META);
const chrome = spawn(process.env.CHROME_BIN || "google-chrome", [
  "--headless=new", "--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage", "--disable-extensions", "--no-first-run",
  `--user-data-dir=${profile}`, "--autoplay-policy=no-user-gesture-required", "--use-gl=angle", "--use-angle=swiftshader-webgl",
  "--window-size=900,700", `http://127.0.0.1:${PORT}/qa.html?${qs}`,
], { stdio: ["ignore", "pipe", "pipe"] });
let chromeErr = ""; chrome.stderr.on("data", (d) => { chromeErr += String(d); });
try {
  const result = await done;
  writeFileSync(join(ARTIFACT_DIR, `${TAG}-result.json`), JSON.stringify(result, null, 1));
  console.log("result", JSON.stringify(result));
  if (!result.success) process.exitCode = 1;
} catch (e) {
  console.error(e); if (chromeErr) console.error(chromeErr.slice(-1500)); process.exitCode = 1;
} finally {
  chrome.kill("SIGTERM"); files.close(); setTimeout(() => process.exit(process.exitCode ?? 0), 500);
}
