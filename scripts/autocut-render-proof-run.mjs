/**
 * PR-D runner (opt-in): AUTOCUT_RENDER=1 node scripts/autocut-render-proof-run.mjs
 * Bundles scripts/autocut-render-proof.ts with esbuild (already a devDependency), serves MEDIA_DIR
 * (outside the repo, never committed) and drives headless Chrome. Output goes to ARTIFACT_DIR.
 *
 * The receiver on RECEIVE requires a per-run crypto.randomUUID token (query t= or header
 * x-autocut-token), CORS only for http://127.0.0.1:PORT, and body limits (2 GiB for /mp4, 1 MiB JSON).
 * TAG must match /^[A-Za-z0-9_-]{1,40}$/. Chrome profile and bundle dir are mkdtemp, removed at the end.
 *
 * env: AUTOCUT_RENDER=1 (required), AUDIO (file name inside MEDIA_DIR, default mix.wav), VARIANT (vis|pool),
 *      POOL (comma list of file names in MEDIA_DIR), EXPORT_AUDIO (differential: file in MEDIA_DIR used for the export instead of the song), POOL_META (json {name:{durationMs,width,height}}),
 *      WIDTH, HEIGHT, FPS, MEDIA_DIR, ARTIFACT_DIR, TIMEOUT_MS, CHROME_BIN, TAG
 */
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import {
  mkdirSync,
  writeFileSync,
  readFileSync,
  existsSync,
  statSync,
  createReadStream,
  createWriteStream,
  mkdtempSync,
  rmSync,
  unlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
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
if (!/^[A-Za-z0-9_-]{1,40}$/.test(TAG)) {
  console.error("TAG must match [A-Za-z0-9_-]{1,40}");
  process.exit(1);
}
const MEDIA_DIR = process.env.MEDIA_DIR || "/workspace/artifacts/autocut-render/media";
const ARTIFACT_DIR = process.env.ARTIFACT_DIR || "/workspace/artifacts/autocut-render";
const TIMEOUT_MS = Number(process.env.TIMEOUT_MS || 3_000_000);
const MP4_LIMIT = 2 * 1024 * 1024 * 1024;
const JSON_LIMIT = 1024 * 1024;
const PAGE_ORIGIN = `http://127.0.0.1:${PORT}`;
const TOKEN = crypto.randomUUID();
mkdirSync(ARTIFACT_DIR, { recursive: true });
const profile = mkdtempSync(join(tmpdir(), "autocut-render-chrome-"));
const tmpDir = mkdtempSync(join(tmpdir(), "autocut-render-bundle-"));
const bundlePath = join(tmpDir, "proof.js");

let chrome = null;
let files = null;
let recv = null;
function cleanup() {
  try {
    chrome?.kill("SIGTERM");
  } catch {
    /* */
  }
  try {
    files?.close();
  } catch {
    /* */
  }
  try {
    recv?.close();
  } catch {
    /* */
  }
  try {
    rmSync(profile, { recursive: true, force: true });
  } catch {
    /* */
  }
  try {
    rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    /* */
  }
}

function setCors(req, res) {
  const origin = req.headers.origin;
  if (origin && origin !== PAGE_ORIGIN) return false;
  res.setHeader("Access-Control-Allow-Origin", PAGE_ORIGIN);
  res.setHeader("Access-Control-Allow-Headers", "content-type, x-autocut-token");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Vary", "Origin");
  return true;
}

function tokenOk(req, u) {
  const q = u.searchParams.get("t");
  const h = req.headers["x-autocut-token"];
  return q === TOKEN || h === TOKEN;
}

function reject(req, res, status, text) {
  if (!res.headersSent) {
    res.writeHead(status, { "content-type": "text/plain" });
    res.end(text);
  }
  req.resume();
}

function readBody(req, limit) {
  return new Promise((resolve, rejectRead) => {
    const chunks = [];
    let n = 0;
    const fail = () => {
      const err = new Error("too large");
      err.code = 413;
      req.destroy();
      rejectRead(err);
    };
    req.on("data", (c) => {
      n += c.length;
      if (n > limit) {
        fail();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", rejectRead);
  });
}

function writeBodyToFile(req, dest, limit) {
  return new Promise((resolve, rejectWrite) => {
    const out = createWriteStream(dest);
    let n = 0;
    let limited = false;
    const fail = () => {
      limited = true;
      const err = new Error("too large");
      err.code = 413;
      req.destroy();
      out.destroy();
      try {
        unlinkSync(dest);
      } catch {
        /* */
      }
      rejectWrite(err);
    };
    req.on("data", (c) => {
      if (limited) return;
      n += c.length;
      if (n > limit) {
        fail();
        return;
      }
      out.write(c);
    });
    req.on("end", () => {
      if (limited) return;
      out.end(() => resolve(n));
    });
    req.on("error", (e) => {
      out.destroy();
      rejectWrite(e);
    });
    out.on("error", rejectWrite);
  });
}

try {
  await build({
    absWorkingDir: root,
    entryPoints: [join(root, "scripts", "autocut-render-proof.ts")],
    outfile: bundlePath,
    bundle: true,
    format: "esm",
    platform: "browser",
    target: "es2022",
    logLevel: "warning",
  });

  const html = `<!doctype html><html><head><meta charset="utf-8"><title>autocut render proof</title></head><body><pre id="out">starting</pre><script type="module" src="/bundle.js"></script></body></html>`;
  const MIME = { ".js": "text/javascript", ".mp4": "video/mp4", ".mp3": "audio/mpeg", ".wav": "audio/wav", ".png": "image/png", ".html": "text/html" };

  const done = new Promise((resolve, rejectDone) => {
    const timer = setTimeout(() => rejectDone(new Error("timed out")), TIMEOUT_MS);
    recv = createServer((req, res) => {
      if (!setCors(req, res)) {
        reject(req, res, 403, "forbidden");
        return;
      }
      const u = new URL(req.url || "/", `http://127.0.0.1:${RECEIVE}`);
      if (!tokenOk(req, u)) {
        reject(req, res, 403, "forbidden");
        return;
      }
      if (req.method === "OPTIONS") {
        res.writeHead(204);
        res.end();
        return;
      }
      if (req.method !== "POST") {
        reject(req, res, 404, "not found");
        return;
      }
      void (async () => {
        try {
          if (u.pathname === "/mp4") {
            const mp4Path = join(ARTIFACT_DIR, `${TAG}-nosound.mp4`);
            await writeBodyToFile(req, mp4Path, MP4_LIMIT);
            res.writeHead(200, { "content-type": "application/json" });
            res.end("{}");
            console.log("wrote", mp4Path);
            return;
          }
          const raw = await readBody(req, JSON_LIMIT);
          if (u.pathname !== "/progress" && u.pathname !== "/plan" && u.pathname !== "/result") {
            reject(req, res, 404, "not found");
            return;
          }
          res.writeHead(200, { "content-type": "application/json" });
          res.end("{}");
          let body = {};
          try {
            body = JSON.parse(raw.toString("utf8"));
          } catch {
            /* */
          }
          if (u.pathname === "/progress") console.log("progress", String(body.text ?? "").slice(0, 200));
          if (u.pathname === "/plan") {
            writeFileSync(join(ARTIFACT_DIR, `${TAG}-plan.json`), JSON.stringify(body, null, 1));
            console.log("plan", body.message);
          }
          if (u.pathname === "/result") {
            clearTimeout(timer);
            recv.close();
            resolve(body);
          }
        } catch (e) {
          if (e && e.code === 413) reject(req, res, 413, "too large");
          else reject(req, res, 500, "error");
        }
      })();
    });
    recv.listen(RECEIVE, "127.0.0.1");
  });

  files = createServer((req, res) => {
    const url = new URL(req.url || "/", PAGE_ORIGIN);
    if (url.pathname === "/" || url.pathname === "/qa.html") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(html);
      return;
    }
    if (url.pathname === "/bundle.js") {
      res.writeHead(200, { "content-type": "text/javascript" });
      res.end(readFileSync(bundlePath));
      return;
    }
    if (!url.pathname.startsWith("/media/") || url.pathname.includes("..")) {
      res.writeHead(404);
      res.end();
      return;
    }
    const file = join(MEDIA_DIR, url.pathname.slice("/media/".length));
    if (!existsSync(file)) {
      res.writeHead(404);
      res.end();
      return;
    }
    const size = statSync(file).size;
    const type = MIME[extname(file)] || "application/octet-stream";
    const range = req.headers.range && /bytes=(\d+)-(\d*)/.exec(req.headers.range);
    if (range) {
      const start = Number(range[1]);
      const end = range[2] ? Number(range[2]) : size - 1;
      if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start || start >= size || end >= size) {
        res.writeHead(416, { "content-range": `bytes */${size}` });
        res.end();
        return;
      }
      res.writeHead(206, {
        "content-type": type,
        "content-length": String(end - start + 1),
        "content-range": `bytes ${start}-${end}/${size}`,
        "accept-ranges": "bytes",
      });
      createReadStream(file, { start, end }).pipe(res);
      return;
    }
    res.writeHead(200, {
      "content-type": type,
      "content-length": String(size),
      "accept-ranges": "bytes",
    });
    createReadStream(file).pipe(res);
  });
  await new Promise((r) => files.listen(PORT, "127.0.0.1", r));

  const qs = new URLSearchParams({
    receive: String(RECEIVE),
    variant: VARIANT,
    audio: `/media/${process.env.AUDIO || "mix.wav"}`,
    width: process.env.WIDTH || "640",
    height: process.env.HEIGHT || "360",
    fps: process.env.FPS || "30",
    t: TOKEN,
  });
  if (process.env.EXPORT_AUDIO) qs.set("exportAudio", `/media/${process.env.EXPORT_AUDIO}`);
  if (process.env.POOL) qs.set("pool", process.env.POOL.split(",").map((n) => `/media/${n}`).join(","));
  if (process.env.POOL_META) qs.set("poolMeta", process.env.POOL_META);
  const chromeArgs = [
    "--headless=new",
    ...(typeof process.getuid === "function" && process.getuid() === 0 ? ["--no-sandbox"] : []),
    "--disable-gpu",
    "--disable-dev-shm-usage",
    "--disable-extensions",
    "--no-first-run",
    `--user-data-dir=${profile}`,
    "--autoplay-policy=no-user-gesture-required",
    "--use-gl=angle",
    "--use-angle=swiftshader-webgl",
    "--window-size=900,700",
    `${PAGE_ORIGIN}/qa.html?${qs}`,
  ];
  chrome = spawn(process.env.CHROME_BIN || "google-chrome", chromeArgs, { stdio: ["ignore", "pipe", "pipe"] });
  let chromeErr = "";
  chrome.stderr.on("data", (d) => {
    chromeErr += String(d);
  });
  try {
    const result = await done;
    writeFileSync(join(ARTIFACT_DIR, `${TAG}-result.json`), JSON.stringify(result, null, 1));
    console.log("result", JSON.stringify(result));
    if (!result.success) process.exitCode = 1;
  } catch (e) {
    console.error(e);
    if (chromeErr) console.error(chromeErr.slice(-1500));
    process.exitCode = 1;
  }
} catch (e) {
  console.error(e);
  process.exitCode = 1;
} finally {
  try {
    chrome?.kill("SIGTERM");
  } catch {
    /* */
  }
  try {
    files?.close();
  } catch {
    /* */
  }
  try {
    recv?.close();
  } catch {
    /* */
  }
  await new Promise((r) => setTimeout(r, 500));
  cleanup();
  process.exit(process.exitCode ?? 0);
}
