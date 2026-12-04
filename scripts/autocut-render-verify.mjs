/**
 * PR-D verification (opt-in): AUTOCUT_RENDER=1 TAG=<tag> AUDIO=<file in MEDIA_DIR> node scripts/autocut-render-verify.mjs
 * Reads <TAG>-nosound.mp4 and <TAG>-plan.json from ARTIFACT_DIR (written by autocut-render-proof-run.mjs),
 * measures with ffprobe/ffmpeg, muxes the real song into <TAG>-with-song.mp4 (proof artifact, outside the repo),
 * writes <TAG>-report.json/.md plus stills and a low-res preview. No dependencies beyond ffmpeg on the box.
 * env: SILENT_FROM / SILENT_TO (seconds) mark a digital silence in the song for the freeze check.
 */
import { spawnSync, spawn } from "node:child_process";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

if (process.env.AUTOCUT_RENDER !== "1") { console.log("opt-in: set AUTOCUT_RENDER=1"); process.exit(0); }
const TAG = process.env.TAG || "vis";
const DIR = process.env.ARTIFACT_DIR || "/workspace/artifacts/autocut-render";
const MEDIA = process.env.MEDIA_DIR || join(DIR, "media");
const AUDIO = join(MEDIA, process.env.AUDIO || "mix.wav");
const mp4 = join(DIR, `${TAG}-nosound.mp4`);
const plan = JSON.parse(readFileSync(join(DIR, `${TAG}-plan.json`), "utf8"));
const result = JSON.parse(readFileSync(join(DIR, `${TAG}-result.json`), "utf8"));
const W = 96, H = 54;

function run(cmd, args) {
  const r = spawnSync(cmd, args, { encoding: "utf8", maxBuffer: 1 << 28 });
  if (r.status !== 0) throw new Error(`${cmd} failed: ${r.stderr}`);
  return r.stdout;
}
function rawPipe(args) {
  return new Promise((resolve, reject) => {
    const p = spawn("ffmpeg", ["-v", "error", ...args], { stdio: ["ignore", "pipe", "inherit"] });
    const chunks = []; p.stdout.on("data", (c) => chunks.push(c));
    p.on("close", (code) => (code === 0 ? resolve(Buffer.concat(chunks)) : reject(new Error("ffmpeg " + code))));
  });
}
const median = (a) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[s.length >> 1] : 0; };
function pearson(x, y) {
  const n = Math.min(x.length, y.length); let mx = 0, my = 0;
  for (let i = 0; i < n; i++) { mx += x[i]; my += y[i]; } mx /= n; my /= n;
  let sxy = 0, sxx = 0, syy = 0;
  for (let i = 0; i < n; i++) { const a = x[i] - mx, b = y[i] - my; sxy += a * b; sxx += a * a; syy += b * b; }
  return sxx > 0 && syy > 0 ? sxy / Math.sqrt(sxx * syy) : 0;
}

// --- container facts
const probe = JSON.parse(run("ffprobe", ["-v", "error", "-count_frames", "-select_streams", "v:0", "-show_entries", "stream=codec_name,profile,width,height,r_frame_rate,nb_read_frames,duration", "-of", "json", mp4])).streams[0];
const songProbe = JSON.parse(run("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "json", AUDIO]));
const songSec = Number(songProbe.format.duration);
const [fn, fd] = probe.r_frame_rate.split("/").map(Number);
const fps = fn / fd;
const frames = Number(probe.nb_read_frames);
const videoSec = Number(probe.duration);

// --- frames
const rawV = await rawPipe(["-i", mp4, "-vf", `scale=${W}:${H},format=gray`, "-f", "rawvideo", "-"]);
const fsz = W * H, n = Math.floor(rawV.length / fsz);
const mean = new Float64Array(n), maxv = new Uint8Array(n), diff = new Float64Array(n);
for (let i = 0; i < n; i++) {
  let s = 0, m = 0, d = 0; const o = i * fsz;
  for (let k = 0; k < fsz; k++) { const v = rawV[o + k]; s += v; if (v > m) m = v; if (i > 0) d += Math.abs(v - rawV[o - fsz + k]); }
  mean[i] = s / fsz; maxv[i] = m; diff[i] = i > 0 ? d / fsz : 0;
}
const blackFrames = [...maxv].filter((m) => m <= 8).length;

// --- planned boundaries (frame index = round(ms * fps / 1000))
const starts = new Set();
for (const e of plan.events) starts.add(e.startMs);
for (const c of plan.v1) { starts.add(c.startMs); starts.add(c.startMs + c.durationMs); }
const boundariesMs = [...starts].filter((ms) => ms > 0 && ms < plan.songMs - 1).sort((a, b) => a - b);
const boundaries = [...starts].filter((ms) => ms > 0 && ms < plan.songMs - 1).sort((a, b) => a - b).map((ms) => Math.round((ms * fps) / 1000)).filter((f, i, a) => i === 0 || f !== a[i - 1]);

// Exporter semantics: frame i is painted at i/fps*1000 ms and belongs to the event with startMs <= t, so the first
// frame of a shot is ceil(startMs * fps / 1000). "round" above is the ideal frame; both are reported.
const boundariesCeil = boundariesMs.map((ms) => Math.ceil((ms * fps) / 1000 - 1e-9)).filter((f, i, a) => i === 0 || f !== a[i - 1]);

// --- detected cuts: diff far above the local baseline
const win = 15, detected = [];
for (let i = 1; i < n; i++) {
  const nb = []; for (let k = Math.max(1, i - win); k <= Math.min(n - 1, i + win); k++) if (Math.abs(k - i) > 1) nb.push(diff[k]);
  const base = median(nb);
  if (diff[i] > Math.max(4, 4 * base) && diff[i] >= diff[i - 1] && (i + 1 >= n || diff[i] >= diff[i + 1])) detected.push(i);
}
const near = (f, list, tol) => list.some((g) => Math.abs(g - f) <= tol);
const hit1 = boundaries.filter((f) => near(f, detected, 1)).length;
const hit0 = boundaries.filter((f) => near(f, detected, 0)).length;
const precise = detected.filter((f) => near(f, boundaries, 1)).length;
const offsets = boundaries.map((f) => { let best = null; for (const g of detected) if (Math.abs(g - f) <= 3 && (best === null || Math.abs(g - f) < Math.abs(best))) best = g - f; return best; }).filter((v) => v !== null);
const offHist = {}; for (const o of offsets) offHist[o] = (offHist[o] ?? 0) + 1;
// weak boundaries: planned cut where both sides look alike (scene to same-looking scene)
const hitCeil0 = boundariesCeil.filter((f) => near(f, detected, 0)).length;
const lateByRounding = boundariesMs.filter((ms) => Math.ceil((ms * fps) / 1000 - 1e-9) !== Math.round((ms * fps) / 1000)).length;
// Direct test at the exporter frame: the first frame of a shot must differ strongly from the frame before it,
// and the frame before the boundary must not already have changed (no early cut).
const baseAt = (f) => { const nb = []; for (let k = Math.max(1, f - win); k <= Math.min(n - 1, f + win); k++) if (Math.abs(k - f) > 1) nb.push(diff[k]); return median(nb); };
const strongAtFrame = boundariesCeil.filter((f) => f < n && diff[f] > Math.max(3, 4 * baseAt(f))).length;
const noEarlyChange = boundariesCeil.filter((f) => f < n && !(diff[f - 1] > 0.5 * diff[f] && diff[f - 1] > Math.max(3, 4 * baseAt(f)))).length;
const weak = boundaries.filter((f) => !near(f, detected, 1)).length;

// --- VIS follows the music: audio rms per video frame vs frame-to-frame motion
const SR = 22050;
const rawA = await rawPipe(["-i", AUDIO, "-ac", "1", "-ar", String(SR), "-f", "f32le", "-"]);
const a = new Float32Array(rawA.buffer, rawA.byteOffset, Math.floor(rawA.length / 4));
const per = SR / fps, rms = new Float64Array(n);
for (let i = 0; i < n; i++) { let s = 0, c = 0; for (let k = Math.floor(i * per); k < Math.min(a.length, Math.floor((i + 1) * per)); k++) { s += a[k] * a[k]; c++; } rms[i] = c ? Math.sqrt(s / c) : 0; }
const cutMask = new Uint8Array(n); for (const f of boundaries) for (let k = f - 1; k <= f + 1; k++) if (k >= 0 && k < n) cutMask[k] = 1;
const mx = [], my = [], mz = [];
for (let i = 2; i < n; i++) if (!cutMask[i]) { mx.push(diff[i]); my.push(rms[i]); mz.push(mean[i]); }
const smooth = (v, w) => v.map((_, i) => { let s = 0, c = 0; for (let k = Math.max(0, i - w); k <= Math.min(v.length - 1, i + w); k++) { s += v[k]; c++; } return s / c; });
const corrMotionRmsSmooth = pearson(smooth(mx, 3), smooth(my, 3));
const meanMotionNonCut = mx.reduce((x, y) => x + y, 0) / Math.max(1, mx.length);
const corrMotionRms = pearson(mx, my), corrLumaRms = pearson(mz, my);
// 120 BPM metronome fallback ignores the song: its energy is a pulse at 0.5 s. Correlate motion with that pulse too.
const metro = []; for (let i = 2; i < n; i++) if (!cutMask[i]) { const ph = ((i / fps) % 0.5) / 0.5; metro.push(Math.exp(-ph * 6)); }
const corrMotionMetronome = pearson(mx, metro);

// --- freeze in silence
let silence = null;
if (process.env.SILENT_FROM) {
  const s0 = Math.round(Number(process.env.SILENT_FROM) * fps) + 2, s1 = Math.round(Number(process.env.SILENT_TO) * fps) - 2;
  const inS = [], outS = [];
  for (let i = 2; i < n; i++) if (!cutMask[i]) (i >= s0 && i <= s1 ? inS : outS).push(diff[i]);
  const avg = (v) => v.reduce((x, y) => x + y, 0) / Math.max(1, v.length);
  const onBeat = [], offBeat = [];
  for (let i = s0; i <= s1; i++) if (!cutMask[i]) (((i / fps) % 0.5) < 2 / fps ? onBeat : offBeat).push(diff[i]);
  silence = { metronomePhaseRatio: avg(onBeat) / Math.max(1e-9, avg(offBeat)), darkFramesInSilence: [...maxv].map((m, i) => (m <= 8 && i >= s0 && i <= s1 ? i : null)).filter((x) => x !== null).length, fromSec: Number(process.env.SILENT_FROM), toSec: Number(process.env.SILENT_TO), framesInSilence: inS.length, meanMotionSilence: avg(inS), maxMotionSilence: Math.max(0, ...inS), meanMotionMusic: avg(outS), ratioSilenceToMusic: avg(inS) / Math.max(1e-9, avg(outS)) };
}

// --- differential: same plan, silent audio (COMPARE_TAG = run of the same plan with the real song)
let differential = null;
if (process.env.COMPARE_TAG) {
  const ref = JSON.parse(readFileSync(join(DIR, `${process.env.COMPARE_TAG}-report.json`), "utf8"));
  const pulse = []; const off = [];
  for (let i = 2; i < n; i++) if (!cutMask[i]) (((i / fps) % 0.5) < 2 / fps ? pulse : off).push(diff[i]);
  const av = (v) => v.reduce((x, y) => x + y, 0) / Math.max(1, v.length);
  differential = { referenceTag: process.env.COMPARE_TAG, meanMotionRealSong: ref.visFollowsMusic.meanMotionNonCutFrames, meanMotionSilentAudio: Number(meanMotionNonCut.toFixed(3)), ratioSilentToReal: Number((meanMotionNonCut / ref.visFollowsMusic.meanMotionNonCutFrames).toFixed(4)), silentMetronomePhaseRatio: Number((av(pulse) / Math.max(1e-9, av(off))).toFixed(3)) };
}

// --- artifacts: song mux, stills, preview
const withSong = join(DIR, `${TAG}-with-song.mp4`);
run("ffmpeg", ["-v", "error", "-y", "-i", mp4, "-i", AUDIO, "-map", "0:v:0", "-map", "1:a:0", "-c:v", "copy", "-c:a", "aac", "-b:a", "192k", withSong]);
const muxed = JSON.parse(run("ffprobe", ["-v", "error", "-show_entries", "format=duration:stream=codec_type,codec_name,duration", "-of", "json", withSong]));
mkdirSync(join(DIR, `${TAG}-stills`), { recursive: true });
const pickB = boundaries.filter((_, i) => i % Math.max(1, Math.floor(boundaries.length / 4)) === 0).slice(0, 4);
const stills = [];
for (const f of pickB) for (const d of [-1, 0]) {
  const idx = Math.max(0, f + d), out = join(DIR, `${TAG}-stills`, `cut-f${f}${d < 0 ? "a" : "b"}.png`);
  run("ffmpeg", ["-v", "error", "-y", "-i", mp4, "-vf", `select=eq(n\\,${idx})`, "-frames:v", "1", out]); stills.push(out);
}
const mid = Math.floor(n / 2);
const pv = join(DIR, `${TAG}-preview-lowres.mp4`);
run("ffmpeg", ["-v", "error", "-y", "-ss", String(mid / fps), "-t", "12", "-i", withSong, "-vf", "scale=320:180", "-c:v", "libx264", "-crf", "30", "-preset", "veryfast", "-c:a", "aac", "-b:a", "64k", pv]);

const report = {
  tag: TAG, variant: plan.variant, message: plan.message, report: plan.report,
  container: { codec: probe.codec_name, profile: probe.profile, width: probe.width, height: probe.height, fps, frames, videoSec, songSec, lengthDiffMs: Math.round((videoSec - songSec) * 1000), lengthDiffFrames: Number(((videoSec - songSec) * fps).toFixed(2)), fileMB: Number((result.fileSizeBytes / 1e6).toFixed(1)) },
  expectedFrames: Math.round(plan.songMs / 1000 * fps), exporter: { frames: result.videoFramesEncoded, vis: result.visFramesEncoded, black: result.blackFramesEncoded, requested: result.videoFramesRequested, decoded: result.videoFramesDecoded, timing: result.timing, backend: result.backend },
  black: { framesWithMaxLumaLE8: blackFrames },
  cuts: { planned: boundaries.length, detected: detected.length, plannedHitWithin1Frame: hit1, plannedStrongChangeAtExporterFrame: strongAtFrame, plannedWithoutEarlyChange: noEarlyChange, plannedHitExact: hit0, plannedHitExactAtExporterFrame: hitCeil0, plannedWhereMsRoundingMakesTheCutOneFrameLate: lateByRounding, detectedMatchingPlanWithin1: precise, plannedWithoutVisibleChange: weak, offsetHistogramFrames: offHist },
  visFollowsMusic: { meanMotionNonCutFrames: Number(meanMotionNonCut.toFixed(3)), corrMotionVsRmsSmoothed: Number(corrMotionRmsSmooth.toFixed(3)), corrMotionVsRms: Number(corrMotionRms.toFixed(3)), corrLumaVsRms: Number(corrLumaRms.toFixed(3)), corrMotionVsMetronome120: Number(corrMotionMetronome.toFixed(3)) },
  silence, differential, muxed: muxed.streams.map((s) => ({ type: s.codec_type, codec: s.codec_name, dur: s.duration })), muxedFormatDuration: muxed.format.duration,
  files: { withSong, preview: pv, stills },
};
writeFileSync(join(DIR, `${TAG}-report.json`), JSON.stringify(report, null, 1));
console.log(JSON.stringify(report, null, 1));
