/**
 * AI Studio Control command set. Every command reuses the real Studio modules:
 *   project.*          createSession / openSerialized / serializeProject (schemaVersion 5) / markProjectClean
 *   audio.import       importMediaFile + persistAssetBlob (same asset model as the app)
 *   audio.analyze      analyzeStemBuffer (StemBeatSlicer) + deriveSectionsAndPlan (stemSections) + adaptScenesToFrameEngine
 *   director.plan      planAutoCut (deterministic) + optional AI recipe via the provider agnostic director adapter
 *   timeline.autocut   applySongAndAutoCut (song on A1, cuts, DB/ABS grid markers, ONE withHistory step)
 *   timeline.edit      core timeline edits collapsed into ONE applyProjectEdit (withHistory) step, applyUndo/applyRedo
 *   media.import       probed local video/image assets into the media pool (one withHistory step)
 *   media.generate     opt-in local generator adapter with clean fallback to the media pool or VIS scenes
 *   export.render      the real exporter (exportWithWebCodecs) in headless Chrome + ffmpeg AAC mux, ffprobe verified
 *   pipeline.run_music_video   all of the above in one call
 * No 120 BPM fallback anywhere: an analysis without a beat grid is an error, never a metronome.
 */
import { analyzeStemBuffer, MAX_DURATION_SEC, resolveProfile, VIDEO_MODEL_PROFILES, frameCountFor, type AudioBufferLike } from "../ai-video/stemBeatSlicer";
import { deriveSectionsAndPlan } from "../ui/beat-slicer-lab/labModel";
import { adaptScenesToFrameEngine } from "../ai-video/frameEngineAdapter";
import { autoCutInputFrom, autoCutPlanHash, planAutoCut, type AutoCutOptions, type AutoCutPlan } from "../ai-video/autoCutPlanner";
import { applySongAndAutoCut, poolFromProject } from "../app/autoCutSong";
import { applyProjectEdit, applyRedo, applyUndo, createSession, isProjectDirty, markProjectClean, openSerialized, type Session } from "../app/session";
import { isAutoDownbeatMarker, isAutoSectionMarker } from "../app/autoCutGridMarkers";
import { createMemoryBlobStore, persistAssetBlob } from "../core/persistence";
import { createEmptyProject, PROJECT_SCHEMA_VERSION, ProjectFormatError, serializeProject } from "../core/project";
import { importMediaFile, type ProbeFn } from "../core/media";
import { clipIsLocked, projectDurationMs, projectHasMixAudio, type MediaAsset, type Project } from "../core/models";
import { addMarker, deleteClip, deleteMarker, exportRangeMs, moveClip, moveMarker, placeAsset, renameMarker, trimClip } from "../core/timeline";
import { visualizerEventsOf } from "../core/visualizer";
import { createId } from "../core/ids";
import { DEFAULT_IMAGE_DURATION_MS } from "../core/still";
import { deterministicPrompts, proposeDirectorRecipe, recipeInputsFrom } from "./directorProvider";
import { createComfyUiAdapter, createHttpGeneratorAdapter, mediaGenConfigFromEnv, type MediaGenAdapter } from "./mediaGenerate";
import { StudioError } from "./errors";
import { checkPath } from "./paths";
import type { CommandContext, CommandDef, StudioState } from "./router";
import type { JsonSchema } from "./schema";

// ---------------------------------------------------------------------------
// Limits and shared schema parts
// ---------------------------------------------------------------------------

export const MAX_SONG_BYTES = 256 * 1024 * 1024;
export const MAX_PROJECT_BYTES = 64 * 1024 * 1024;
export const MAX_MEDIA_BYTES = 8 * 1024 * 1024 * 1024;
export const MAX_TIME_MS = 24 * 60 * 60 * 1000;
export const AUDIO_EXTS = [".mp3", ".wav"] as const;
export const VIDEO_EXTS = [".mp4", ".mov", ".webm", ".m4v", ".mkv"] as const;
export const IMAGE_EXTS = [".png", ".jpg", ".jpeg", ".webp", ".gif"] as const;
export const PROJECT_EXTS = [".json"] as const;
const LAB_DECODE_RATE = 48000;
const PROFILE_IDS = Object.keys(VIDEO_MODEL_PROFILES);
// eslint-disable-next-line no-control-regex
const UNSAFE_TEXT = /[\u0000-\u001f\u007f]/;

const pathSchema = (description: string): JsonSchema => ({ type: "string", minLength: 1, maxLength: 4096, description });
const projectPathArg = pathSchema("Absolute path of a .resonance.json project. When given and different from the open project, it is opened first.");
const saveArg: JsonSchema = { type: "boolean", description: "Save the project back to its path after the change (default false)." };
const fpsArg: JsonSchema = { type: "integer", enum: [24, 25, 30], description: "Frame rate (default 30, the project frame grid)." };
const profileArg: JsonSchema = { type: "string", enum: PROFILE_IDS, description: "Video model profile for the scene plan (wan-2.1 = Wan 2.1 4n+1 frames at 16 fps, ltx-video = LTX 8n+1 at 24 fps)." };
const timeMs: JsonSchema = { type: "integer", minimum: 0, maximum: MAX_TIME_MS };
const idArg: JsonSchema = { type: "string", minLength: 1, maxLength: 256, pattern: "^[A-Za-z0-9_:~.-]+$" };

function obj(properties: Record<string, JsonSchema>, required: string[] = []): JsonSchema {
  return { type: "object", properties, required, additionalProperties: false };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function mimeFor(ext: string): string {
  const e = ext.toLowerCase();
  const map: Record<string, string> = {
    ".mp3": "audio/mpeg", ".wav": "audio/wav", ".mp4": "video/mp4", ".m4v": "video/mp4", ".mov": "video/quicktime", ".webm": "video/webm", ".mkv": "video/x-matroska",
    ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif",
  };
  return map[e] ?? "application/octet-stream";
}

function requireSession(state: StudioState): Session {
  if (!state.session) throw new StudioError("NO_PROJECT", "no project is open: call project.create or project.open first");
  return state.session;
}

function newSession(): Session {
  return createSession(createMemoryBlobStore());
}

async function fileFromDisk(ctx: CommandContext, path: string, maxBytes: number): Promise<File> {
  const st = await ctx.host.stat(path);
  if (!st || !st.isFile) throw new StudioError("NOT_FOUND", "file not found");
  if (st.size <= 0) throw new StudioError("UNSUPPORTED_MEDIA", "file is empty");
  if (st.size > maxBytes) throw new StudioError("UNSUPPORTED_MEDIA", "file is larger than " + maxBytes + " bytes");
  const bytes = await ctx.host.readFile(path);
  const file = new File([bytes as Uint8Array<ArrayBuffer>], ctx.host.path.basename(path), { type: mimeFor(ctx.host.path.extname(path)) });
  // Same field Tauri / WebView2 sets: importMediaFile stores it as MediaAsset.sourcePath.
  Object.defineProperty(file, "path", { value: path, enumerable: true });
  return file;
}

function probeFnFor(ctx: CommandContext, path: string): ProbeFn {
  return async () => {
    const p = await ctx.host.probe(path);
    return { durationMs: p.durationMs, width: p.width, height: p.height, hasAudio: p.hasAudio };
  };
}

async function openProjectAt(ctx: CommandContext, rawPath: unknown): Promise<{ missing: string[] }> {
  const path = await checkPath(ctx.host, ctx.policy, rawPath, { access: "read", expect: "file", exts: PROJECT_EXTS, label: "projectPath" });
  const st = await ctx.host.stat(path);
  if (st && st.size > MAX_PROJECT_BYTES) throw new StudioError("PROJECT_FORMAT", "project file is too large");
  const text = await ctx.host.readText(path);
  let session: Session;
  try {
    session = openSerialized(newSession(), text);
  } catch (e) {
    if (e instanceof ProjectFormatError) throw new StudioError("PROJECT_FORMAT", e.message);
    throw new StudioError("PROJECT_FORMAT", "project could not be read");
  }
  // Relink by sourcePath (the project file is untrusted: every path goes through the policy again).
  const missing: string[] = [];
  const assets: MediaAsset[] = [];
  for (const a of session.project.assets) {
    let ok = false;
    if (a.sourcePath) {
      try {
        const p = await checkPath(ctx.host, ctx.policy, a.sourcePath, { access: "read", expect: "file", label: "asset" });
        ok = true;
        if (a.kind === "audio") {
          const st2 = await ctx.host.stat(p);
          if (st2 && st2.size <= MAX_SONG_BYTES) {
            const file = await fileFromDisk(ctx, p, MAX_SONG_BYTES);
            await persistAssetBlob(session.store, a, file);
          }
        }
      } catch {
        ok = false;
      }
    }
    if (!ok) missing.push(a.name);
    assets.push({ ...a, missing: !ok, objectUrl: undefined });
  }
  session = markProjectClean({ ...session, project: { ...session.project, assets } });
  ctx.state.session = session;
  ctx.state.projectPath = path;
  ctx.state.director = null;
  const song = assets.find((a) => a.kind === "audio" && !a.missing && session.project.clips.some((c) => c.trackId === "A1" && c.assetId === a.id));
  ctx.state.songPath = song?.sourcePath ?? null;
  if (ctx.state.analysis && ctx.state.analysis.songPath !== ctx.state.songPath) ctx.state.analysis = null;
  return { missing };
}

async function maybeOpen(ctx: CommandContext, projectPath: unknown): Promise<void> {
  if (projectPath === undefined) return;
  const p = await checkPath(ctx.host, ctx.policy, projectPath, { access: "read", expect: "file", exts: PROJECT_EXTS, label: "projectPath" });
  if (ctx.state.session && ctx.state.projectPath === p) return;
  await openProjectAt(ctx, p);
}

async function saveProjectTo(ctx: CommandContext, rawPath: unknown, overwrite: boolean): Promise<string> {
  const session = requireSession(ctx.state);
  const path = await checkPath(ctx.host, ctx.policy, rawPath, { access: "write", exts: PROJECT_EXTS, label: "projectPath" });
  const st = await ctx.host.stat(path);
  if (st && !st.isFile) throw new StudioError("PATH_REJECTED", "projectPath is not a file");
  if (st && !overwrite && path !== ctx.state.projectPath) throw new StudioError("ALREADY_EXISTS", "project file exists (set overwrite true)");
  await ctx.host.mkdirp(ctx.host.path.dirname(path));
  await ctx.host.writeText(path, serializeProject(session.project));
  ctx.state.session = markProjectClean(session);
  ctx.state.projectPath = path;
  return path;
}

async function maybeSave(ctx: CommandContext, save: unknown): Promise<string | null> {
  if (save !== true) return null;
  if (!ctx.state.projectPath) throw new StudioError("NO_PROJECT", "save requested but the project has no path yet: call project.save with projectPath");
  return saveProjectTo(ctx, ctx.state.projectPath, true);
}

function markerCounts(project: Project) {
  let downbeats = 0;
  let sections = 0;
  for (const m of project.markers) {
    if (isAutoDownbeatMarker(m)) downbeats++;
    else if (isAutoSectionMarker(m)) sections++;
  }
  return { total: project.markers.length, autoDownbeats: downbeats, autoSections: sections, user: project.markers.length - downbeats - sections };
}

export function inspectProject(state: StudioState, detail: "summary" | "full" = "summary") {
  const session = requireSession(state);
  const p = session.project;
  const tracks = p.tracks.map((t) => ({ id: t.id, kind: t.kind, name: t.name, muted: t.muted, solo: t.solo, volume: t.volume, clipCount: p.clips.filter((c) => c.trackId === t.id).length }));
  const vis = visualizerEventsOf(p);
  const base = {
    schemaVersion: p.schemaVersion,
    id: p.id,
    name: p.name,
    projectPath: state.projectPath,
    fps: state.fps,
    durationMs: Math.round(projectDurationMs(p)),
    exportRange: exportRangeMs(p),
    status: session.status,
    error: session.error,
    dirty: isProjectDirty(session),
    history: { undo: session.history.past.length, redo: session.history.future.length },
    tracks,
    clipCount: p.clips.length,
    visEventCount: vis.length,
    markers: markerCounts(p),
    assets: p.assets.map((a) => ({ id: a.id, name: a.name, kind: a.kind, durationMs: Math.round(a.durationMs), missing: a.missing, sourcePath: a.sourcePath ?? null, width: a.width ?? null, height: a.height ?? null })),
    analysis: state.analysis ? { songPath: state.analysis.songPath, bpm: state.analysis.result.bpm, sections: state.analysis.sections.sections.length, profile: state.analysis.profileId } : null,
    director: state.director ? { used: state.director.used, planHash: state.director.planHash } : null,
  };
  if (detail !== "full") return base;
  return {
    ...base,
    clips: p.clips.map((c) => ({ id: c.id, assetId: c.assetId, trackId: c.trackId, startMs: c.startMs, durationMs: c.durationMs, sourceInMs: c.sourceInMs, sourceOutMs: c.sourceOutMs, enabled: c.enabled !== false, locked: c.locked === true })),
    markerList: p.markers.map((m) => ({ id: m.id, timeMs: m.timeMs, label: m.label })),
    visEvents: vis.map((e) => ({ id: e.id, sceneId: e.sceneId, startMs: e.startMs, durationMs: e.durationMs })),
  };
}

async function loadAnalysisFile(ctx: CommandContext, raw: unknown): Promise<void> {
  const path = await checkPath(ctx.host, ctx.policy, raw, { access: "read", expect: "file", exts: [".json"], label: "analysisPath" });
  const st = await ctx.host.stat(path);
  if (st && st.size > MAX_PROJECT_BYTES) throw new StudioError("ANALYSIS_FAILED", "analysis file too large");
  let data: unknown;
  try {
    data = JSON.parse(await ctx.host.readText(path));
  } catch {
    throw new StudioError("ANALYSIS_FAILED", "analysis file is not JSON");
  }
  const d = data as { kind?: unknown; songPath?: unknown; profileId?: unknown; result?: { status?: unknown; beats?: unknown; scenes?: unknown; duration?: unknown }; sections?: { status?: unknown; sections?: unknown } };
  if (!d || d.kind !== "ailexsi-analysis" || typeof d.songPath !== "string" || !d.result || d.result.status !== "OK" || !Array.isArray(d.result.beats) || !Array.isArray(d.result.scenes) || !d.sections || d.sections.status !== "OK" || !Array.isArray(d.sections.sections)) {
    throw new StudioError("ANALYSIS_FAILED", "analysis file has the wrong shape");
  }
  const songPath = await checkPath(ctx.host, ctx.policy, d.songPath, { access: "read", expect: "file", exts: AUDIO_EXTS, label: "analysis songPath" });
  ctx.state.analysis = { songPath, profileId: typeof d.profileId === "string" ? d.profileId : "wan-2.1", result: d.result as never, sections: d.sections as never };
  ctx.state.songPath = songPath;
}

function requireAnalysis(state: StudioState) {
  if (!state.analysis) throw new StudioError("NO_ANALYSIS", "no analysis: call audio.analyze first (or pass analysisPath)");
  return state.analysis;
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

function planSummary(plan: AutoCutPlan, maxShots: number) {
  return {
    version: plan.version,
    sourceModeUsed: plan.sourceModeUsed,
    durationMs: plan.durationMs,
    fps: plan.options.fps,
    planHash: autoCutPlanHash(plan),
    stats: plan.stats,
    sections: plan.sections,
    warnings: plan.warnings,
    shots: plan.shots.slice(0, maxShots).map((s) => ({ index: s.index, label: s.label, lane: s.lane, startFrame: s.startFrame, endFrame: s.endFrame, startMs: s.startMs, endMs: s.endMs, source: s.source })),
  };
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

const projectCreate: CommandDef = {
  name: "project.create",
  title: "Create project",
  description: "Creates a new empty project (schemaVersion 5, tracks V1 V2 A1 A2) and makes it the open project. Optional projectPath saves it right away.",
  inputSchema: obj({
    name: { type: "string", minLength: 1, maxLength: 120, description: "Project name." },
    projectPath: pathSchema("Where to save the new project (.resonance.json). Optional."),
    overwrite: { type: "boolean", description: "Allow replacing an existing file at projectPath (default false)." },
    fps: fpsArg,
  }),
  async run(ctx, a) {
    const name = typeof a.name === "string" ? a.name : undefined;
    if (name !== undefined && UNSAFE_TEXT.test(name)) throw new StudioError("INVALID_ARGS", "name contains control characters");
    const session = newSession();
    ctx.state.session = { ...session, project: createEmptyProject(name) };
    ctx.state.projectPath = null;
    ctx.state.songPath = null;
    ctx.state.analysis = null;
    ctx.state.director = null;
    ctx.state.fps = typeof a.fps === "number" ? a.fps : 30;
    let saved: string | null = null;
    if (a.projectPath !== undefined) saved = await saveProjectTo(ctx, a.projectPath, a.overwrite === true);
    return { created: true, savedTo: saved, project: inspectProject(ctx.state) };
  },
};

const projectOpen: CommandDef = {
  name: "project.open",
  title: "Open project",
  description: "Opens a .resonance.json project (schemaVersion 5). Media is relinked by sourcePath through the path policy; unreachable media is reported as missing.",
  inputSchema: obj({ projectPath: pathSchema("Absolute path of the .resonance.json file."), fps: fpsArg }, ["projectPath"]),
  async run(ctx, a) {
    const r = await openProjectAt(ctx, a.projectPath);
    if (typeof a.fps === "number") ctx.state.fps = a.fps;
    return { opened: ctx.state.projectPath, missingMedia: r.missing, project: inspectProject(ctx.state) };
  },
};

const projectSave: CommandDef = {
  name: "project.save",
  title: "Save project",
  description: "Saves the open project as JSON (schemaVersion 5). Without projectPath it saves to the path it was opened from or saved to.",
  inputSchema: obj({ projectPath: pathSchema("Target .resonance.json path (optional)."), overwrite: { type: "boolean", description: "Allow replacing another existing file (default false)." } }),
  async run(ctx, a) {
    requireSession(ctx.state);
    const target = a.projectPath ?? ctx.state.projectPath;
    if (!target) throw new StudioError("INVALID_ARGS", "projectPath is required for a project that was never saved");
    const path = await saveProjectTo(ctx, target, a.overwrite === true);
    const st = await ctx.host.stat(path);
    return { savedTo: path, sizeBytes: st?.size ?? null, schemaVersion: PROJECT_SCHEMA_VERSION };
  },
};

const projectInspect: CommandDef = {
  name: "project.inspect",
  title: "Inspect project",
  description: "Returns tracks, clips, markers (auto DB / ABS / user), VIS events, assets, durationMs, fps, schemaVersion, status, dirty flag and undo/redo depth.",
  inputSchema: obj({ projectPath: projectPathArg, detail: { type: "string", enum: ["summary", "full"], description: "summary (default) or full lists." } }),
  async run(ctx, a) {
    await maybeOpen(ctx, a.projectPath);
    return inspectProject(ctx.state, a.detail === "full" ? "full" : "summary");
  },
};

const audioImport: CommandDef = {
  name: "audio.import",
  title: "Import song",
  description: "Imports a local MP3 or WAV (max 256 MB, max 20 min) as an audio asset of the open project. Probes duration and sample rate. placeOnA1 also places it on A1 at 0 (one undo step).",
  inputSchema: obj({ path: pathSchema("Absolute path of the .mp3 or .wav."), projectPath: projectPathArg, placeOnA1: { type: "boolean", description: "Also place it on A1 at 0 (default false; timeline.autocut places it anyway)." }, save: saveArg }, ["path"]),
  async run(ctx, a) {
    await maybeOpen(ctx, a.projectPath);
    const session = requireSession(ctx.state);
    const path = await checkPath(ctx.host, ctx.policy, a.path, { access: "read", expect: "file", exts: AUDIO_EXTS, label: "path" });
    const probe = await ctx.host.probe(path).catch(() => {
      throw new StudioError("PROBE_FAILED", "audio could not be probed");
    });
    if (probe.kind !== "audio" || !(probe.durationMs > 0)) throw new StudioError("UNSUPPORTED_MEDIA", "file is not decodable audio");
    if (probe.durationMs > MAX_DURATION_SEC * 1000) throw new StudioError("UNSUPPORTED_MEDIA", "audio is longer than " + MAX_DURATION_SEC + " s");
    const file = await fileFromDisk(ctx, path, MAX_SONG_BYTES);
    const asset = await importMediaFile(file, probeFnFor(ctx, path));
    await persistAssetBlob(session.store, asset, file);
    let project: Project = { ...session.project, assets: [...session.project.assets, asset] };
    let clipId: string | null = null;
    if (a.placeOnA1 === true) {
      if (session.project.clips.some((c) => c.trackId === "A1" && c.startMs < asset.durationMs)) throw new StudioError("EDIT_FAILED", "A1 is not empty in the song range");
      const placed = placeAsset(project, asset.id, "A1", 0);
      if (placed.error || !placed.clip) throw new StudioError("EDIT_FAILED", placed.error ?? "place failed");
      project = placed.project;
      clipId = placed.clip.id;
    }
    ctx.state.session = applyProjectEdit(session, project, "AI: imported " + asset.name);
    ctx.state.songPath = path;
    if (ctx.state.analysis && ctx.state.analysis.songPath !== path) ctx.state.analysis = null;
    const saved = await maybeSave(ctx, a.save);
    return { assetId: asset.id, name: asset.name, durationMs: Math.round(asset.durationMs), sampleRate: probe.sampleRate ?? null, channels: probe.channels ?? null, codec: probe.codec ?? null, placedClipId: clipId, savedTo: saved };
  },
};

const audioAnalyze: CommandDef = {
  name: "audio.analyze",
  title: "Analyze song (Beat-Slicer)",
  description:
    "Runs the real StemBeatSlicer on the full mix (decoded at 48 kHz like the Lab), then section detection and the Frame Engine scene plan. Returns BPM, confidence, beats, downbeats, energy, sections and the scene plan for the Wan or LTX profile. No 120 BPM fallback: no beat grid = error.",
  inputSchema: obj({
    path: pathSchema("Song path (.mp3/.wav). Default: the imported song of the open project."),
    profile: profileArg,
    fps: fpsArg,
    bpmHint: { type: "number", minimum: 40, maximum: 300, description: "Optional known BPM; only resolves half/double tempo, never overrides the measurement." },
    analysisOut: pathSchema("Optional .json path to store the full analysis (reusable via analysisPath)."),
    includeBeats: { type: "boolean", description: "Return the full beat and downbeat lists (default false)." },
    maxList: { type: "integer", minimum: 0, maximum: 2000, description: "How many scenes to list (default 12)." },
  }),
  async run(ctx, a) {
    let raw = a.path;
    if (raw === undefined) raw = ctx.state.songPath ?? undefined;
    if (raw === undefined) throw new StudioError("NO_SONG", "no song: pass path or call audio.import first");
    const path = await checkPath(ctx.host, ctx.policy, raw, { access: "read", expect: "file", exts: AUDIO_EXTS, label: "path" });
    const st = await ctx.host.stat(path);
    if (!st || st.size > MAX_SONG_BYTES) throw new StudioError("UNSUPPORTED_MEDIA", "song missing or larger than 256 MB");
    const profileId = typeof a.profile === "string" ? a.profile : "wan-2.1";
    const profile = resolveProfile(profileId);
    if (!profile) throw new StudioError("INVALID_ARGS", "unknown profile");
    const fps = typeof a.fps === "number" ? a.fps : ctx.state.fps;
    let buffer: AudioBufferLike;
    try {
      buffer = await ctx.host.decodeAudio(path, LAB_DECODE_RATE);
    } catch (e) {
      throw new StudioError("ANALYSIS_FAILED", "audio could not be decoded: " + (e instanceof Error ? e.message.slice(0, 200) : "error"));
    }
    if (buffer.length / buffer.sampleRate > MAX_DURATION_SEC) throw new StudioError("UNSUPPORTED_MEDIA", "audio is longer than " + MAX_DURATION_SEC + " s");
    const result = analyzeStemBuffer(buffer, { modelProfile: profileId, bpmHint: typeof a.bpmHint === "number" ? a.bpmHint : null });
    if (result.status !== "OK" || result.bpm === null || result.beats.length === 0) {
      throw new StudioError("ANALYSIS_FAILED", "no usable beat grid (status " + result.status + "). No fallback tempo is invented.", { status: result.status, warnings: result.warnings });
    }
    const derived = deriveSectionsAndPlan(result, { kind: "mix", buffer });
    if (!derived.sections || derived.sections.status !== "OK") {
      throw new StudioError("ANALYSIS_FAILED", derived.sectionsNote ?? "sections not available", { status: derived.sections?.status ?? null });
    }
    const fe = adaptScenesToFrameEngine(result, { outputFps: fps });
    ctx.state.analysis = { songPath: path, profileId, result, sections: derived.sections };
    ctx.state.songPath = path;
    ctx.state.director = null;
    let analysisOut: string | null = null;
    if (a.analysisOut !== undefined) {
      analysisOut = await checkPath(ctx.host, ctx.policy, a.analysisOut, { access: "write", exts: [".json"], label: "analysisOut" });
      await ctx.host.mkdirp(ctx.host.path.dirname(analysisOut));
      await ctx.host.writeText(analysisOut, JSON.stringify({ kind: "ailexsi-analysis", songPath: path, profileId, result, sections: derived.sections }) + "\n");
    }
    const energies = result.scenes.map((s) => s.energy);
    const maxList = typeof a.maxList === "number" ? a.maxList : 12;
    const out: Record<string, unknown> = {
      songPath: path,
      durationSec: round3(result.duration),
      sampleRate: result.sampleRate,
      bpm: result.bpm,
      bpmConfidence: round3(result.bpmConfidence),
      bpmCandidates: result.bpmCandidates.slice(0, 5),
      beatsPerBar: result.beatsPerBar,
      beatCount: result.beats.length,
      downbeatCount: result.downbeats.length,
      downbeatConfidence: round3(result.downbeatConfidence),
      barPhase: result.barPhase,
      localBpmRange: result.localBpmRange,
      gridOnsetAgreement: round3(result.analysis.gridOnsetAgreement),
      warnings: [...result.warnings, ...derived.sections.warnings],
      energy: { scenes: energies.length, min: round3(Math.min(...energies)), max: round3(Math.max(...energies)), mean: round3(energies.reduce((x, y) => x + y, 0) / Math.max(1, energies.length)) },
      sections: derived.sections.sections.map((s) => ({ index: s.index, label: s.label, startSec: round3(s.startTime), endSec: round3(s.endTime), startBar: s.startBar, endBar: s.endBar, confidence: round3(s.confidence), energyRel: round3(s.evidence.energyRel) })),
      scenePlan: { profile: profile.id, profileFps: profile.fps, sceneCount: result.scenes.length, scenes: result.scenes.slice(0, maxList).map((s) => ({ index: s.index, startSec: round3(s.startTime), endSec: round3(s.endTime), frameCount: s.frameCount, energy: round3(s.energy), startKind: s.startKind })) },
      frameEngine: fe.ok
        ? { ok: true, outputFps: fe.plan.outputFps, sceneCount: fe.plan.scenes.length, firstFrame: fe.plan.firstFrame, lastFrame: fe.plan.lastFrame, stats: fe.plan.stats }
        : { ok: false, error: fe.error.code, message: fe.error.message },
      analysisOut,
    };
    if (a.includeBeats === true) {
      out.beats = result.beats.map((b) => ({ time: round3(b.time), beatPosition: b.beatPosition, barIndex: b.barIndex }));
      out.downbeats = result.downbeats.map(round3);
    }
    return out;
  },
};

const directorPlan: CommandDef = {
  name: "director.plan",
  title: "Plan the cut (director)",
  description:
    "Deterministic Auto-Cut plan from the analysis (every interior cut on a beat, exact frame times from fixed code). Optional AI director (env opt-in AILEXSI_AI_DIRECTOR=1, any OpenAI compatible endpoint) proposes a validated JSON recipe per section (cut density, VIS scenes, prompt); invalid or missing AI output falls back to the deterministic plan.",
  inputSchema: obj({
    mode: { type: "string", enum: ["auto", "ai", "deterministic"], description: "auto (default): AI only when opted in via env, else deterministic." },
    styleHint: { type: "string", maxLength: 300, description: "Optional style hint for the AI director." },
    sourceMode: { type: "string", enum: ["auto", "vis", "pool"], description: "auto (default): project media when usable, else VIS scenes." },
    rounding: { type: "string", enum: ["nearest", "ceil"] },
    fps: fpsArg,
    seed: { type: "integer", minimum: 0, maximum: 2147483647 },
    analysisPath: pathSchema("Optional analysis JSON written by audio.analyze analysisOut."),
    maxShots: { type: "integer", minimum: 0, maximum: 20000, description: "How many shots to list (default 16)." },
  }),
  async run(ctx, a) {
    if (a.analysisPath !== undefined) await loadAnalysisFile(ctx, a.analysisPath);
    const analysis = requireAnalysis(ctx.state);
    const pool = ctx.state.session ? poolFromProject(ctx.state.session.project) : [];
    const input = autoCutInputFrom(analysis.result, analysis.sections, pool);
    const fps = typeof a.fps === "number" ? a.fps : ctx.state.fps;
    const base: Partial<AutoCutOptions> = { sourceMode: (a.sourceMode as AutoCutOptions["sourceMode"]) ?? "auto", rounding: (a.rounding as AutoCutOptions["rounding"]) ?? "nearest", fps, dropBeatEnergyThreshold: 0.75, timelineOffsetMs: 0 };
    if (typeof a.seed === "number") base.seed = a.seed;
    const outcome = await proposeDirectorRecipe({ env: ctx.host.env, sections: analysis.sections.sections, styleHint: a.styleHint as string | undefined, fetchImpl: ctx.host.fetch, now: () => ctx.host.now(), mode: (a.mode as "auto" | "ai" | "deterministic") ?? "auto" });
    let used: "ai" | "deterministic" = outcome.used;
    let fallback: { code: string; reason: string } | null = outcome.used === "deterministic" ? { code: outcome.code, reason: outcome.reason } : null;
    let options: Partial<AutoCutOptions> = { ...base, ...outcome.options };
    let planned = planAutoCut(input, options);
    if (!planned.ok && used === "ai") {
      fallback = { code: "AI_OPTIONS_REJECTED", reason: planned.error.message };
      used = "deterministic";
      options = base;
      planned = planAutoCut(input, options);
    }
    if (!planned.ok) throw new StudioError("PLAN_FAILED", planned.error.code + ": " + planned.error.message);
    const inputs = recipeInputsFrom(analysis.sections.sections);
    const prompts = used === "ai" && outcome.used === "ai" ? outcome.recipe.sections.map((s) => ({ sectionIndex: s.sectionIndex, prompt: s.prompt })) : deterministicPrompts(inputs);
    const planHash = autoCutPlanHash(planned.plan);
    ctx.state.director = { used, options, prompts, recipe: used === "ai" && outcome.used === "ai" ? outcome.recipe : null, planHash };
    ctx.state.fps = fps;
    return {
      directorUsed: used,
      fallback,
      provider: outcome.provider,
      recipe: ctx.state.director.recipe,
      plannerOptions: options,
      prompts,
      plan: planSummary(planned.plan, typeof a.maxShots === "number" ? a.maxShots : 16),
    };
  },
};

const timelineAutocut: CommandDef = {
  name: "timeline.autocut",
  title: "Auto-Cut onto the timeline",
  description:
    "Song on A1 at 0, cuts as VIS events or V1 clips, downbeat (DB) and section (ABS) markers, all as ONE undo step (applySongAndAutoCut, withHistory). Uses the director.plan options when present.",
  inputSchema: obj({
    projectPath: projectPathArg,
    analysisPath: pathSchema("Optional analysis JSON written by audio.analyze analysisOut."),
    replaceExisting: { type: "boolean", description: "Replace clips / VIS events / A1 clips in the song range (default false)." },
    rounding: { type: "string", enum: ["nearest", "ceil"] },
    useDirector: { type: "boolean", description: "Use the options of the last director.plan (default true)." },
    save: saveArg,
  }),
  async run(ctx, a) {
    await maybeOpen(ctx, a.projectPath);
    if (a.analysisPath !== undefined) await loadAnalysisFile(ctx, a.analysisPath);
    const session = requireSession(ctx.state);
    const analysis = requireAnalysis(ctx.state);
    const songPath = await checkPath(ctx.host, ctx.policy, analysis.songPath, { access: "read", expect: "file", exts: AUDIO_EXTS, label: "songPath" });
    const file = await fileFromDisk(ctx, songPath, MAX_SONG_BYTES);
    const input = autoCutInputFrom(analysis.result, analysis.sections);
    const planOptions: Partial<AutoCutOptions> = a.useDirector === false || !ctx.state.director ? { fps: ctx.state.fps } : { ...ctx.state.director.options };
    const rounding = (a.rounding as "nearest" | "ceil" | undefined) ?? (planOptions.rounding as "nearest" | "ceil" | undefined) ?? "nearest";
    const outcome = await applySongAndAutoCut(session, { input, song: { file, kind: "mix" }, rounding, replaceExisting: a.replaceExisting === true }, probeFnFor(ctx, songPath), planOptions);
    if (!outcome.ok) throw new StudioError("AUTOCUT_FAILED", outcome.error.code + ": " + outcome.message, { code: outcome.error.code });
    ctx.state.session = outcome.session;
    const p = outcome.session.project;
    const saved = await maybeSave(ctx, a.save);
    return {
      message: outcome.message,
      report: outcome.report,
      cuts: outcome.report.shots,
      sections: outcome.report.sections,
      markers: markerCounts(p),
      a1Clips: p.clips.filter((c) => c.trackId === "A1").length,
      v1Clips: p.clips.filter((c) => c.trackId === "V1").length,
      visEvents: visualizerEventsOf(p).length,
      history: { undo: outcome.session.history.past.length, redo: outcome.session.history.future.length },
      savedTo: saved,
    };
  },
};

const EDIT_OPS = ["addClip", "moveClip", "trimClip", "removeClip", "addMarker", "moveMarker", "removeMarker", "renameMarker"] as const;
type EditOp = { op: (typeof EDIT_OPS)[number]; clipId?: string; assetId?: string; trackId?: string; startMs?: number; edge?: "in" | "out"; timeMs?: number; markerId?: string; label?: string };

function need<T>(v: T | undefined, what: string, i: number): T {
  if (v === undefined) throw new StudioError("INVALID_ARGS", "ops[" + i + "]: " + what + " is required");
  return v;
}

export function applyEditOps(project: Project, ops: readonly EditOp[]): { project: Project; results: { op: string; id?: string }[] } {
  let p = project;
  const results: { op: string; id?: string }[] = [];
  const fail = (i: number, msg: string): never => {
    throw new StudioError("EDIT_FAILED", "ops[" + i + "] " + ops[i]!.op + ": " + msg + ". Nothing was applied.");
  };
  ops.forEach((op, i) => {
    if (op.label !== undefined && (op.label.trim().length === 0 || UNSAFE_TEXT.test(op.label))) fail(i, "label is empty or has control characters");
    if (op.trackId !== undefined && !p.tracks.some((t) => t.id === op.trackId)) fail(i, "unknown track " + op.trackId);
    switch (op.op) {
      case "addClip": {
        const r = placeAsset(p, need(op.assetId, "assetId", i), need(op.trackId, "trackId", i), need(op.startMs, "startMs", i));
        if (r.error || !r.clip) fail(i, r.error ?? "place failed");
        p = r.project;
        results.push({ op: op.op, id: r.clip!.id });
        break;
      }
      case "moveClip": {
        const r = moveClip(p, need(op.clipId, "clipId", i), need(op.startMs, "startMs", i), op.trackId);
        if (r.error) fail(i, r.error);
        p = r.project;
        results.push({ op: op.op, id: op.clipId });
        break;
      }
      case "trimClip": {
        const r = trimClip(p, need(op.clipId, "clipId", i), need(op.edge, "edge", i), need(op.timeMs, "timeMs", i));
        if (r.error) fail(i, r.error);
        p = r.project;
        results.push({ op: op.op, id: op.clipId });
        break;
      }
      case "removeClip": {
        const id = need(op.clipId, "clipId", i);
        const c = p.clips.find((x) => x.id === id);
        if (!c) fail(i, "Clip not found");
        if (clipIsLocked(c!)) fail(i, "Clip is locked");
        p = deleteClip(p, id);
        results.push({ op: op.op, id });
        break;
      }
      case "addMarker": {
        const before = new Set(p.markers.map((m) => m.id));
        p = addMarker(p, need(op.timeMs, "timeMs", i), op.label?.trim());
        results.push({ op: op.op, id: p.markers.find((m) => !before.has(m.id))?.id });
        break;
      }
      case "moveMarker": {
        const r = moveMarker(p, need(op.markerId, "markerId", i), need(op.timeMs, "timeMs", i));
        if (r.error) fail(i, r.error);
        p = r.project;
        results.push({ op: op.op, id: op.markerId });
        break;
      }
      case "removeMarker": {
        const r = deleteMarker(p, need(op.markerId, "markerId", i));
        if (r.error) fail(i, r.error);
        p = r.project;
        results.push({ op: op.op, id: op.markerId });
        break;
      }
      case "renameMarker": {
        const r = renameMarker(p, need(op.markerId, "markerId", i), need(op.label, "label", i));
        if (r.error) fail(i, r.error);
        p = r.project;
        results.push({ op: op.op, id: op.markerId });
        break;
      }
    }
  });
  return { project: p, results };
}

const timelineEdit: CommandDef = {
  name: "timeline.edit",
  title: "Edit the timeline (atomic)",
  description:
    "Structured edits applied atomically as ONE undo step (withHistory): addClip, moveClip, trimClip, removeClip, addMarker, moveMarker, removeMarker, renameMarker. Any failing op applies nothing. Alternatively undo or redo N steps.",
  inputSchema: obj({
    projectPath: projectPathArg,
    ops: {
      type: "array",
      minItems: 1,
      maxItems: 500,
      items: obj(
        {
          op: { type: "string", enum: EDIT_OPS },
          clipId: idArg,
          assetId: idArg,
          trackId: { type: "string", pattern: "^(V[12]|A[0-9]{1,2})$" },
          startMs: timeMs,
          edge: { type: "string", enum: ["in", "out"] },
          timeMs,
          markerId: idArg,
          label: { type: "string", minLength: 1, maxLength: 120 },
        },
        ["op"],
      ),
    },
    undo: { type: "integer", minimum: 1, maximum: 100 },
    redo: { type: "integer", minimum: 1, maximum: 100 },
    label: { type: "string", minLength: 1, maxLength: 120, description: "Status text of the undo step." },
    save: saveArg,
  }),
  async run(ctx, a) {
    await maybeOpen(ctx, a.projectPath);
    let session = requireSession(ctx.state);
    const modes = [a.ops !== undefined, a.undo !== undefined, a.redo !== undefined].filter(Boolean).length;
    if (modes !== 1) throw new StudioError("INVALID_ARGS", "pass exactly one of ops, undo, redo");
    let applied: { op: string; id?: string }[] = [];
    let steps = 0;
    if (a.undo !== undefined || a.redo !== undefined) {
      const n = (a.undo ?? a.redo) as number;
      for (let i = 0; i < n; i++) {
        const before = session.history;
        session = a.undo !== undefined ? applyUndo(session) : applyRedo(session);
        if (session.history === before) break;
        steps++;
      }
    } else {
      if (typeof a.label === "string" && UNSAFE_TEXT.test(a.label)) throw new StudioError("INVALID_ARGS", "label has control characters");
      const r = applyEditOps(session.project, a.ops as EditOp[]);
      applied = r.results;
      session = applyProjectEdit(session, r.project, (a.label as string | undefined) ?? "AI edit (" + r.results.length + " ops)");
      steps = 1;
    }
    ctx.state.session = session;
    const saved = await maybeSave(ctx, a.save);
    return { applied, steps, history: { undo: session.history.past.length, redo: session.history.future.length }, clipCount: session.project.clips.length, markers: markerCounts(session.project), savedTo: saved };
  },
};

const mediaImport: CommandDef = {
  name: "media.import",
  title: "Import media into the pool",
  description: "Adds local video (mp4 mov webm m4v mkv) and image (png jpg webp gif) files to the media pool of the open project (probed; one undo step). Auto-Cut uses them on V1 when sourceMode is auto or pool.",
  inputSchema: obj({ paths: { type: "array", minItems: 1, maxItems: 64, items: pathSchema("Absolute media path.") }, projectPath: projectPathArg, save: saveArg }, ["paths"]),
  async run(ctx, a) {
    await maybeOpen(ctx, a.projectPath);
    const session = requireSession(ctx.state);
    const added = await importPoolMedia(ctx, a.paths as string[]);
    ctx.state.session = applyProjectEdit(session, { ...session.project, assets: [...session.project.assets, ...added] }, "AI: imported " + added.length + " media");
    const saved = await maybeSave(ctx, a.save);
    return { added: added.map((x) => ({ id: x.id, name: x.name, kind: x.kind, durationMs: Math.round(x.durationMs), width: x.width ?? null, height: x.height ?? null })), savedTo: saved };
  },
};

async function importPoolMedia(ctx: CommandContext, paths: readonly string[]): Promise<MediaAsset[]> {
  const out: MediaAsset[] = [];
  for (const raw of paths) {
    const path = await checkPath(ctx.host, ctx.policy, raw, { access: "read", expect: "file", exts: [...VIDEO_EXTS, ...IMAGE_EXTS], label: "paths[]" });
    const st = await ctx.host.stat(path);
    if (!st || st.size <= 0 || st.size > MAX_MEDIA_BYTES) throw new StudioError("UNSUPPORTED_MEDIA", ctx.host.path.basename(path) + ": empty or too large");
    const probe = await ctx.host.probe(path).catch(() => {
      throw new StudioError("PROBE_FAILED", ctx.host.path.basename(path) + ": could not be probed");
    });
    if (probe.kind !== "video" && probe.kind !== "image") throw new StudioError("UNSUPPORTED_MEDIA", ctx.host.path.basename(path) + ": not a video or image");
    if (probe.kind === "video" && !(probe.durationMs > 0)) throw new StudioError("UNSUPPORTED_MEDIA", ctx.host.path.basename(path) + ": video without duration");
    const id = createId("asset");
    out.push({
      id,
      name: ctx.host.path.basename(path),
      kind: probe.kind,
      mimeType: mimeFor(ctx.host.path.extname(path)),
      durationMs: probe.kind === "image" ? DEFAULT_IMAGE_DURATION_MS : probe.durationMs,
      blobId: id,
      sourcePath: path,
      missing: false,
      width: probe.width,
      height: probe.height,
      hasAudio: probe.kind === "video" ? probe.hasAudio === true : undefined,
    });
  }
  return out;
}

function fnv(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193) >>> 0;
  return h.toString(16).padStart(8, "0");
}

const mediaGenerate: CommandDef = {
  name: "media.generate",
  title: "Generate clips (optional local model)",
  description:
    "Optional: asks a local video generator (ComfyUI with a Wan/LTX workflow, or any local HTTP generator) for one clip per section and adds them to the media pool. OFF by default (env AILEXSI_MEDIA_GEN=1), loopback only, timeout and size caps. When off or failing, nothing breaks: Auto-Cut falls back to the project media or the VIS scenes.",
  inputSchema: obj({
    projectPath: projectPathArg,
    outDir: pathSchema("Directory for generated clips (outside the repository)."),
    maxClips: { type: "integer", minimum: 1, maximum: 32, description: "Default 8." },
    profile: profileArg,
    width: { type: "integer", minimum: 64, maximum: 3840 },
    height: { type: "integer", minimum: 64, maximum: 2160 },
    seed: { type: "integer", minimum: 0, maximum: 2147483647 },
    save: saveArg,
  }, ["outDir"]),
  async run(ctx, a) {
    const cfg = mediaGenConfigFromEnv(ctx.host.env);
    const hasPool = ctx.state.session ? ctx.state.session.project.assets.some((x) => (x.kind === "video" || x.kind === "image") && !x.missing) : false;
    const fallbackKind = hasPool ? "pool" : "vis";
    if (!cfg.ok) return { enabled: false, generated: 0, fallback: fallbackKind, reason: cfg.code + ": " + cfg.message };
    if (!cfg.config.enabled) return { enabled: false, generated: 0, fallback: fallbackKind, reason: "media generation is off (set AILEXSI_MEDIA_GEN=1 to opt in)" };
    await maybeOpen(ctx, a.projectPath);
    const session = requireSession(ctx.state);
    const analysis = requireAnalysis(ctx.state);
    const outDir = await checkPath(ctx.host, ctx.policy, a.outDir, { access: "write", mustExist: false, label: "outDir" });
    await ctx.host.mkdirp(outDir);
    const profile = resolveProfile(typeof a.profile === "string" ? a.profile : analysis.profileId) ?? VIDEO_MODEL_PROFILES["wan-2.1"]!;
    let adapter: MediaGenAdapter;
    if (cfg.config.provider === "http") adapter = createHttpGeneratorAdapter(cfg.config, ctx.host.fetch);
    else {
      if (!cfg.config.workflowPath) return { enabled: true, generated: 0, fallback: fallbackKind, reason: "AILEXSI_COMFY_WORKFLOW is not set" };
      const wf = await checkPath(ctx.host, ctx.policy, cfg.config.workflowPath, { access: "read", expect: "file", exts: [".json"], label: "AILEXSI_COMFY_WORKFLOW" });
      adapter = createComfyUiAdapter(cfg.config, await ctx.host.readText(wf), ctx.host.fetch, (ms) => new Promise((r) => setTimeout(r, ms)));
    }
    const prompts = ctx.state.director?.prompts ?? deterministicPrompts(recipeInputsFrom(analysis.sections.sections));
    const maxClips = typeof a.maxClips === "number" ? a.maxClips : 8;
    const sections = analysis.sections.sections.slice(0, maxClips);
    const failures: { sectionIndex: number; code: string; message: string }[] = [];
    const generatedPaths: string[] = [];
    for (const s of sections) {
      const prompt = prompts.find((p) => p.sectionIndex === s.index)?.prompt ?? "Abstract music video, dark gold palette.";
      const want = Math.min(s.endTime - s.startTime, profile.maxFrames / profile.fps);
      const fc = frameCountFor(Math.max(0.1, want), profile);
      const job = { sectionIndex: s.index, prompt, frameCount: fc.frameCount, fps: profile.fps, width: (a.width as number) ?? 832, height: (a.height as number) ?? 480, seed: ((a.seed as number) ?? 42) + s.index, profileId: profile.id, durationSec: fc.frameDuration };
      try {
        const bytes = await adapter.generate(job);
        if (bytes.byteLength < 16) throw new StudioError("BAD_RESPONSE", "empty clip");
        const outPath = await checkPath(ctx.host, ctx.policy, ctx.host.path.join(outDir, "gen-s" + s.index + "-" + fnv(prompt + job.seed) + ".mp4"), { access: "write", exts: [".mp4"], label: "generated clip" });
        await ctx.host.writeBytes(outPath, bytes);
        generatedPaths.push(outPath);
      } catch (e) {
        const code = (e as { code?: string }).code ?? "FAILED";
        failures.push({ sectionIndex: s.index, code, message: e instanceof Error ? e.message.slice(0, 200) : "failed" });
      }
    }
    let added: MediaAsset[] = [];
    if (generatedPaths.length > 0) {
      try {
        added = await importPoolMedia(ctx, generatedPaths);
      } catch (e) {
        failures.push({ sectionIndex: -1, code: "IMPORT_FAILED", message: e instanceof Error ? e.message.slice(0, 200) : "import failed" });
        added = [];
      }
    }
    if (added.length > 0) ctx.state.session = applyProjectEdit(session, { ...session.project, assets: [...session.project.assets, ...added] }, "AI: generated " + added.length + " clips");
    const saved = await maybeSave(ctx, a.save);
    return {
      enabled: true,
      provider: adapter.id,
      generated: added.length,
      clips: added.map((x) => ({ id: x.id, name: x.name, durationMs: Math.round(x.durationMs), path: x.sourcePath })),
      failures,
      fallback: added.length > 0 ? null : fallbackKind,
      savedTo: saved,
    };
  },
};

const exportRender: CommandDef = {
  name: "export.render",
  title: "Render MP4",
  description:
    "Renders the open project to an MP4 with the real Studio exporter (exportWithWebCodecs in headless Chrome, real project audio mix encoded to AAC with ffmpeg). Returns a verified report: path, durationMs, sizeBytes, sha256, frameCount and the ffprobe video/audio streams. outPath must be outside the repository.",
  inputSchema: obj({
    projectPath: projectPathArg,
    outPath: pathSchema("Absolute .mp4 output path (outside the repository)."),
    width: { type: "integer", minimum: 16, maximum: 3840, description: "Default 1280." },
    height: { type: "integer", minimum: 16, maximum: 2160, description: "Default 720." },
    fps: fpsArg,
    timeoutMs: { type: "integer", minimum: 10000, maximum: 21600000, description: "Default 3600000." },
    overwrite: { type: "boolean", description: "Replace an existing file (default false)." },
  }, ["outPath"]),
  async run(ctx, a) {
    await maybeOpen(ctx, a.projectPath);
    const session = requireSession(ctx.state);
    const project = session.project;
    const outPath = await checkPath(ctx.host, ctx.policy, a.outPath, { access: "write", exts: [".mp4"], label: "outPath" });
    if ((await ctx.host.stat(outPath)) && a.overwrite !== true) throw new StudioError("ALREADY_EXISTS", "outPath exists (set overwrite true)");
    const fps = typeof a.fps === "number" ? a.fps : ctx.state.fps;
    const width = typeof a.width === "number" ? a.width : 1280;
    const height = typeof a.height === "number" ? a.height : 720;
    if (width % 2 !== 0 || height % 2 !== 0) throw new StudioError("INVALID_ARGS", "width and height must be even (H.264)");
    const used = new Set(project.clips.map((c) => c.assetId));
    const assets = [];
    for (const asset of project.assets) {
      if (!used.has(asset.id)) continue;
      if (!asset.sourcePath) throw new StudioError("RENDER_FAILED", "asset " + asset.name + " has no local file (sourcePath)");
      const p = await checkPath(ctx.host, ctx.policy, asset.sourcePath, { access: "read", expect: "file", label: "asset " + asset.name });
      assets.push({ id: asset.id, path: p, mimeType: asset.mimeType || mimeFor(ctx.host.path.extname(p)) });
    }
    const range = exportRangeMs(project);
    if (!(range.endMs > range.startMs)) throw new StudioError("RENDER_FAILED", "export range is empty (no clips, no VIS events)");
    await ctx.host.mkdirp(ctx.host.path.dirname(outPath));
    const t0 = ctx.host.now();
    const outcome = await ctx.host.render({ projectJson: serializeProject(project), assets, width, height, fps, outPath, timeoutMs: typeof a.timeoutMs === "number" ? a.timeoutMs : 3_600_000 });
    if (!outcome.success) throw new StudioError("RENDER_FAILED", outcome.error ?? "render failed", { exporter: outcome.exporter ?? null });
    const v = await ctx.host.verifyMp4(outPath);
    const sha256 = await ctx.host.sha256(outPath);
    const expectedMs = range.endMs - range.startMs;
    const expectedFrames = Math.round((expectedMs * fps) / 1000);
    const wantsAudio = projectHasMixAudio(project);
    const checks = {
      hasVideoStream: v.video !== null,
      videoSizeMatches: v.video !== null && v.video.width === width && v.video.height === height,
      frameCountMatches: v.video !== null && Math.abs(v.video.frameCount - expectedFrames) <= 2,
      durationMatches: Math.abs(v.formatDurationSec * 1000 - expectedMs) <= Math.max(150, (3 * 1000) / fps),
      audioStreamAsExpected: wantsAudio ? v.audio !== null && v.audio.codec === "aac" : true,
      sizeNonZero: v.sizeBytes > 0,
    };
    const report = {
      outPath,
      durationMs: Math.round(v.formatDurationSec * 1000),
      expectedDurationMs: Math.round(expectedMs),
      sizeBytes: v.sizeBytes,
      sha256,
      frameCount: v.video?.frameCount ?? 0,
      expectedFrameCount: expectedFrames,
      video: v.video,
      audio: v.audio,
      exporter: outcome.exporter ?? null,
      audioMuxed: outcome.audioMuxed,
      renderMs: Math.round(ctx.host.now() - t0),
      checks,
      verified: Object.values(checks).every(Boolean),
    };
    if (!report.verified) throw new StudioError("VERIFY_FAILED", "rendered MP4 failed verification", { report });
    return report;
  },
};

function slugOf(s: string): string {
  const base = s.replace(/\.[A-Za-z0-9]{1,5}$/, "").replace(/[^A-Za-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60);
  return base.length > 0 ? base : "music-video";
}

const pipelineRun: CommandDef = {
  name: "pipeline.run_music_video",
  title: "Song in, finished music video out",
  description:
    "One call: project.create -> audio.import -> audio.analyze -> media.import (optional) -> media.generate (optional, falls back to media/VIS) -> director.plan -> timeline.autocut -> project.save -> export.render. Writes <name>.resonance.json, <name>.analysis.json, <name>.mp4 and <name>.report.json into outDir and returns the verified MP4 report.",
  inputSchema: obj({
    songPath: pathSchema("Absolute .mp3 or .wav path."),
    outDir: pathSchema("Output directory (outside the repository)."),
    name: { type: "string", minLength: 1, maxLength: 60, pattern: "^[A-Za-z0-9_-]+$", description: "Base name of the output files (default from the song file name)." },
    mediaPaths: { type: "array", maxItems: 64, items: pathSchema("Absolute media path.") },
    generateMedia: { type: "boolean", description: "Try media.generate (default false; needs AILEXSI_MEDIA_GEN=1)." },
    director: obj({ mode: { type: "string", enum: ["auto", "ai", "deterministic"] }, styleHint: { type: "string", maxLength: 300 } }),
    profile: profileArg,
    sourceMode: { type: "string", enum: ["auto", "vis", "pool"] },
    width: { type: "integer", minimum: 16, maximum: 3840 },
    height: { type: "integer", minimum: 16, maximum: 2160 },
    fps: fpsArg,
    overwrite: { type: "boolean", description: "Replace existing output files (default false)." },
  }, ["songPath", "outDir"]),
  async run(ctx, a) {
    const t0 = ctx.host.now();
    const steps: { step: string; ms: number; summary: Record<string, unknown> }[] = [];
    const step = async (name: string, args: Record<string, unknown>, pick: (r: Record<string, unknown>) => Record<string, unknown>) => {
      const s0 = ctx.host.now();
      const r = (await ctx.call(name, args)) as Record<string, unknown>;
      steps.push({ step: name, ms: Math.round(ctx.host.now() - s0), summary: pick(r) });
      return r;
    };
    const outDir = await checkPath(ctx.host, ctx.policy, a.outDir, { access: "write", mustExist: false, label: "outDir" });
    await ctx.host.mkdirp(outDir);
    const name = typeof a.name === "string" ? a.name : slugOf(ctx.host.path.basename(String(a.songPath)));
    const files = {
      project: ctx.host.path.join(outDir, name + ".resonance.json"),
      analysis: ctx.host.path.join(outDir, name + ".analysis.json"),
      mp4: ctx.host.path.join(outDir, name + ".mp4"),
      report: ctx.host.path.join(outDir, name + ".report.json"),
    };
    if (a.overwrite !== true) {
      for (const f of Object.values(files)) if (await ctx.host.stat(f)) throw new StudioError("ALREADY_EXISTS", ctx.host.path.basename(f) + " exists in outDir (set overwrite true)");
    }
    const fps = typeof a.fps === "number" ? a.fps : 30;
    await step("project.create", { name, fps }, (r) => ({ schemaVersion: (r.project as { schemaVersion: number }).schemaVersion }));
    await step("audio.import", { path: a.songPath }, (r) => ({ durationMs: r.durationMs, sampleRate: r.sampleRate, codec: r.codec }));
    const an = await step("audio.analyze", { profile: a.profile ?? "wan-2.1", fps, analysisOut: files.analysis }, (r) => ({ bpm: r.bpm, bpmConfidence: r.bpmConfidence, beatCount: r.beatCount, downbeatCount: r.downbeatCount, downbeatConfidence: r.downbeatConfidence, sections: (r.sections as unknown[]).length, scenes: (r.scenePlan as { sceneCount: number }).sceneCount }));
    if (Array.isArray(a.mediaPaths) && a.mediaPaths.length > 0) await step("media.import", { paths: a.mediaPaths }, (r) => ({ added: (r.added as unknown[]).length }));
    if (a.generateMedia === true) await step("media.generate", { outDir: ctx.host.path.join(outDir, name + "-generated"), profile: a.profile ?? "wan-2.1" }, (r) => ({ enabled: r.enabled, generated: r.generated, fallback: r.fallback, reason: r.reason ?? null }));
    const dir = (a.director ?? {}) as { mode?: string; styleHint?: string };
    const dp = await step("director.plan", { mode: dir.mode ?? "auto", styleHint: dir.styleHint, sourceMode: a.sourceMode ?? "auto", fps, maxShots: 0 }, (r) => ({ directorUsed: r.directorUsed, fallback: r.fallback, shots: (r.plan as { stats: { shotCount: number } }).stats.shotCount, planHash: (r.plan as { planHash: string }).planHash }));
    const ac = await step("timeline.autocut", { replaceExisting: true }, (r) => ({ cuts: r.cuts, sections: r.sections, markers: r.markers, visEvents: r.visEvents, v1Clips: r.v1Clips, history: r.history }));
    await step("project.save", { projectPath: files.project, overwrite: a.overwrite === true }, (r) => ({ savedTo: r.savedTo }));
    const render = await step("export.render", { outPath: files.mp4, width: a.width ?? 1280, height: a.height ?? 720, fps, overwrite: a.overwrite === true }, (r) => ({ durationMs: r.durationMs, frameCount: r.frameCount, sizeBytes: r.sizeBytes, verified: r.verified }));
    const report = {
      kind: "ailexsi-music-video-report",
      version: "1",
      songPath: an.songPath,
      outputs: files,
      analysis: { bpm: an.bpm, bpmConfidence: an.bpmConfidence, beatCount: an.beatCount, downbeatCount: an.downbeatCount, sections: an.sections, warnings: an.warnings },
      director: { used: dp.directorUsed, fallback: dp.fallback, planHash: (dp.plan as { planHash: string }).planHash },
      autocut: { cuts: ac.cuts, sections: ac.sections, markers: ac.markers, visEvents: ac.visEvents, v1Clips: ac.v1Clips, message: ac.message },
      render,
      steps,
      elapsedMs: Math.round(ctx.host.now() - t0),
    };
    const reportPath = await checkPath(ctx.host, ctx.policy, files.report, { access: "write", exts: [".json"], label: "report" });
    await ctx.host.writeText(reportPath, JSON.stringify(report, null, 1) + "\n");
    return report;
  },
};

export const STUDIO_COMMANDS: readonly CommandDef[] = [
  projectCreate,
  projectOpen,
  projectSave,
  projectInspect,
  audioImport,
  audioAnalyze,
  directorPlan,
  timelineAutocut,
  timelineEdit,
  mediaImport,
  mediaGenerate,
  exportRender,
  pipelineRun,
];
