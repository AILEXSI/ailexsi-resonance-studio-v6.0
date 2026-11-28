#!/usr/bin/env node
/**
 * StemBeatSlicer CLI (Phase 1, no dependencies).
 *
 * Analyses a PCM WAV file (16/24/32 bit int or 32 bit float, any channel
 * count) with src/ai-video/stemBeatSlicer.ts and prints a JSON summary.
 * Needs Node >= 22.18 / 23.6 (built in TypeScript type stripping).
 *
 * Usage:
 *   node scripts/analyze-stem-wav.mjs <file.wav> [--profile wan-2.1] [--bpm-hint 128]
 *        [--min-bpm 60] [--max-bpm 200] [--full] [--out result.json]
 *
 * Other formats (MP3, FLAC): convert first, e.g.
 *   ffmpeg -i stem.flac -c:a pcm_f32le stem.wav
 * Audio files never belong in the repository.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { analyzeStemBuffer } from "../src/ai-video/stemBeatSlicer.ts";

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

export function parseWav(buf) {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const tag = (o) => String.fromCharCode(buf[o], buf[o + 1], buf[o + 2], buf[o + 3]);
  if (tag(0) !== "RIFF" || tag(8) !== "WAVE") throw new Error("not a RIFF/WAVE file");
  let off = 12;
  let fmt = null;
  let data = null;
  while (off + 8 <= buf.length) {
    const id = tag(off);
    let size = dv.getUint32(off + 4, true);
    const body = off + 8;
    if (id === "data" && (size === 0xffffffff || body + size > buf.length)) size = buf.length - body;
    if (id === "fmt ") {
      let format = dv.getUint16(body, true);
      const channels = dv.getUint16(body + 2, true);
      const sampleRate = dv.getUint32(body + 4, true);
      const bits = dv.getUint16(body + 14, true);
      if (format === 0xfffe && size >= 26) format = dv.getUint16(body + 24, true);
      fmt = { format, channels, sampleRate, bits };
    } else if (id === "data") {
      data = { offset: body, size };
    }
    off = body + size + (size % 2);
  }
  if (!fmt || !data) throw new Error("missing fmt or data chunk");
  const { format, channels, sampleRate, bits } = fmt;
  const bytes = bits / 8;
  const frames = Math.floor(data.size / (bytes * channels));
  const chans = Array.from({ length: channels }, () => new Float32Array(frames));
  for (let f = 0; f < frames; f++) {
    for (let c = 0; c < channels; c++) {
      const p = data.offset + (f * channels + c) * bytes;
      let v;
      if (format === 3 && bits === 32) v = dv.getFloat32(p, true);
      else if (format === 1 && bits === 16) v = dv.getInt16(p, true) / 32768;
      else if (format === 1 && bits === 24) {
        let x = buf[p] | (buf[p + 1] << 8) | (buf[p + 2] << 16);
        if (x & 0x800000) x -= 0x1000000;
        v = x / 8388608;
      } else if (format === 1 && bits === 32) v = dv.getInt32(p, true) / 2147483648;
      else throw new Error(`unsupported WAV format ${format} / ${bits} bit`);
      chans[c][f] = v;
    }
  }
  return {
    sampleRate,
    numberOfChannels: channels,
    length: frames,
    getChannelData: (c) => chans[c],
  };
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
