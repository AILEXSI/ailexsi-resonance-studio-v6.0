#!/usr/bin/env node
/**
 * StemBeatSlicer CLI (Phase 1, no dependencies).
 *
 * Analyses a PCM or IEEE float WAV file (16/24/32 bit integer or 32 bit float,
 * 1 to 32 channels, sampleRate 8000 to 384000, duration at most 20 minutes)
 * with src/ai-video/stemBeatSlicer.ts and prints a JSON summary.
 * Needs Node >= 22.18 / 23.6 (built in TypeScript type stripping).
 *
 * The CLI accepts WAV only. It does not decode MP3, FLAC or any other format
 * and adds no decoder dependency. Convert first, for example:
 *   ffmpeg -i stem.mp3 -vn -c:a pcm_f32le stem.wav
 * That is how the real drum stem and full mix tests were run.
 *
 * Usage:
 *   node scripts/analyze-stem-wav.mjs <file.wav> [--profile wan-2.1] [--bpm-hint 128]
 *        [--min-bpm 60] [--max-bpm 200] [--full] [--out result.json]
 *
 * Audio files never belong in the repository.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { analyzeStemBuffer, parseWav } from "../src/ai-video/stemBeatSlicer.ts";
export { parseWav };

function parseArgs(argv) {
  const args = { file: null, profile: "wan-2.1", bpmHint: null, minBpm: 60, maxBpm: 200, full: false, out: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--profile") args.profile = argv[++i];
    else if (a === "--bpm-hint") args.bpmHint = Number(argv[++i]);
    else if (a === "--min-bpm") args.minBpm = Number(argv[++i]);
    else if (a === "--max-bpm") args.maxBpm = Number(argv[++i]);
    else if (a === "--full") args.full = true;
    else if (a === "--out") args.out = argv[++i];
    else if (!args.file) args.file = a;
  }
  return args;
}

function summarize(result, full) {
  const durs = result.scenes.map((s) => s.duration);
  const hist = {};
  for (const d of durs) {
    const key = `${Math.floor(d * 2) / 2}-${Math.floor(d * 2) / 2 + 0.5}s`;
    hist[key] = (hist[key] ?? 0) + 1;
  }
  const kinds = {};
  for (const s of result.scenes) kinds[s.endKind] = (kinds[s.endKind] ?? 0) + 1;
  const summary = {
    version: result.version,
    status: result.status,
    warnings: result.warnings,
    sampleRate: result.sampleRate,
    durationSec: result.duration,
    bpm: result.bpm,
    bpmConfidence: result.bpmConfidence,
    bpmCandidates: result.bpmCandidates,
    gridOnsetAgreement: result.analysis.gridOnsetAgreement,
    onsetCount: result.onsets.length,
    beatCount: result.beats.length,
    downbeatCount: result.downbeats.length,
    downbeatConfidence: result.downbeatConfidence,
    downbeatPhaseScores: result.downbeatPhaseScores,
    barPhase: result.barPhase,
    localBpmRange: result.localBpmRange,
    firstDownbeats: result.downbeats.slice(0, 8),
    profile: result.profile.id,
    sceneCount: result.scenes.length,
    sceneDuration: durs.length
      ? { min: Math.min(...durs), max: Math.max(...durs), mean: durs.reduce((a, b) => a + b, 0) / durs.length }
      : null,
    sceneDurationHistogram: hist,
    sceneEndKinds: kinds,
    maxAbsFrameResidualSec: result.scenes.reduce((m, s) => Math.max(m, Math.abs(s.frameResidual)), 0),
    firstScenes: result.scenes.slice(0, 6),
  };
  return full ? { summary, result } : summary;
}

const isMain = import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith("analyze-stem-wav.mjs");
if (isMain) {
  const args = parseArgs(process.argv.slice(2));
  if (!args.file) {
    console.error("usage: node scripts/analyze-stem-wav.mjs <file.wav> [--profile wan-2.1] [--bpm-hint N] [--full] [--out f.json]");
    process.exit(2);
  }
  const buffer = parseWav(readFileSync(args.file));
  const result = analyzeStemBuffer(buffer, {
    modelProfile: args.profile,
    bpmHint: args.bpmHint,
    minBpm: args.minBpm,
    maxBpm: args.maxBpm,
  });
  const json = JSON.stringify(summarize(result, args.full), null, 2);
  if (args.out) writeFileSync(args.out, json);
  console.log(json);
}
