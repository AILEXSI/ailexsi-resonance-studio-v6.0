/**
 * STRESS-03 physical `1000001827 - Kopie.mp4` open/parse/configure.
 * Uses node:fs — excluded from `tsc --noEmit` like STRESS-01.
 */
import { existsSync, readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import {
  decoderConfigOf,
  firstAvcCSps,
  firstBlockedStage,
  inspectAvcSpsRestriction,
  markStage,
  parseIsoBmff,
  planSampleIndexes,
  resetStageTrace,
  sampleIndexAtTime,
  stageTraceEntries,
  ticksToUs,
} from "../../src/core/frame-engine";
import { sourceTimeSec } from "../../src/core/exporter/frame-source";
import { box, concat, fullBox, u32 } from "./mp4-synth";

const HUMAN = {
  originTimelineMs: 168733.3333333333,
  originExportFrame: 5062,
  clipName: "1000001827 - Kopie.mp4",
  sourceInMs: 0,
  sourceOutMs: 5208,
  fps: 30,
};

const CLIP_CANDIDATES = [
  process.env.STRESS03_CLIP,
  "/home/ubuntu/.cursor/projects/workspace/uploads/stress-03-1000001827-Kopie_0828.mp4",
  "uploads/stress-03-1000001827-Kopie_0828.mp4",
  "scripts/stress-03-evidence/1000001827-Kopie.mp4",
].filter((p): p is string => typeof p === "string" && p.length > 0);


/**
 * Deterministic synthetic STRESS-03 surrogate, generated inside the test
 * (no committed binary, no ffmpeg, no new dependency). It reproduces the
 * structural property that made `1000001827 - Kopie.mp4` fail at SAMPLE_SELECT:
 * no edit list, first composition PTS 1024 / 12288 = 83333 µs, while the
 * clip-start request (sourceTimeSec at sourceInMs 0, 30 fps) is 16667 µs.
 * Same 464×832 High@3.1 avcC, 24 fps (timescale 12288, stts delta 512),
 * 125 samples, 2 sync samples, CTTS delay present.
 * Sample payloads are placeholders (these tests parse tables, they do not decode).
 */
const SYNTH_AVC_C_HEX =
  "0164001fffe100186764001facd981d069a1000003000100000300300f18319a01000568e97823cb";
const SYNTH_TIMESCALE = 12288;
const SYNTH_DELTA = 512;
const SYNTH_SAMPLES = 125;
const SYNTH_CTTS_CYCLE = [1024, 2560, 1024, 0, 512];

function u16(n: number): Uint8Array {
  return new Uint8Array([(n >>> 8) & 0xff, n & 0xff]);
}

function ascii(tag: string): Uint8Array {
  return new Uint8Array([...tag].map((c) => c.charCodeAt(0)));
}

function hexBytes(hex: string): Uint8Array {
  return new Uint8Array(hex.match(/../g)!.map((h) => parseInt(h, 16)));
}

function synthStress03Clip(): Uint8Array {
  const ftyp = box("ftyp", concat(ascii("isom"), u32(0x200), ascii("isom"), ascii("avc1")));
  const samplePayload = new Uint8Array([0, 0, 0, 2, 0x41, 0x9a]);
  const mdatPayload = concat(...Array.from({ length: SYNTH_SAMPLES }, () => samplePayload));
  const mediaDuration = SYNTH_SAMPLES * SYNTH_DELTA;

  const avc1 = box(
    "avc1",
    concat(
      new Uint8Array(6),
      u16(1),
      u16(0),
      u16(0),
      u32(0),
      u32(0),
      u32(0),
      u16(464),
      u16(832),
      u32(0x00480000),
      u32(0x00480000),
      u32(0),
      u16(1),
      concat(new Uint8Array([12]), ascii("SyntheticTst"), new Uint8Array(19)),
      u16(0x0018),
      u16(0xffff),
      box("avcC", hexBytes(SYNTH_AVC_C_HEX)),
    ),
  );
  const stsd = fullBox("stsd", 0, concat(u32(1), avc1));
  const stts = fullBox("stts", 0, concat(u32(1), u32(SYNTH_SAMPLES), u32(SYNTH_DELTA)));
  const cttsEntries: Uint8Array[] = [];
  for (let i = 0; i < SYNTH_SAMPLES; i++) {
    cttsEntries.push(u32(1), u32(SYNTH_CTTS_CYCLE[i % SYNTH_CTTS_CYCLE.length]!));
  }
  const ctts = fullBox("ctts", 0, concat(u32(SYNTH_SAMPLES), ...cttsEntries));
  const stsc = fullBox("stsc", 0, concat(u32(1), u32(1), u32(SYNTH_SAMPLES), u32(1)));
  const stsz = fullBox("stsz", 0, concat(u32(samplePayload.length), u32(SYNTH_SAMPLES)));
  const stss = fullBox("stss", 0, concat(u32(2), u32(1), u32(121)));

  const hdlr = fullBox(
    "hdlr",
    0,
    concat(u32(0), ascii("vide"), u32(0), u32(0), u32(0), ascii("VideoHandler\0")),
  );
  const mdhd = fullBox(
    "mdhd",
    0,
    concat(u32(0), u32(0), u32(SYNTH_TIMESCALE), u32(mediaDuration), u16(0x55c4), u16(0)),
  );
  const url = fullBox("url ", 0, new Uint8Array(0));
  url[11] = 0x01; // flags bit 0: media data is in this file
  const dinf = box("dinf", fullBox("dref", 0, concat(u32(1), url)));
  const vmhd = fullBox("vmhd", 0, concat(u16(0), u16(0), u16(0), u16(0)));
  vmhd[11] = 0x01;
  const tkhd = fullBox(
    "tkhd",
    0,
    concat(
      u32(0), u32(0),
      u32(1),
      u32(0),
      u32(mediaDuration),
      u32(0), u32(0),
      u16(0), u16(0),
      u16(0), u16(0),
      u32(0x00010000), u32(0), u32(0),
      u32(0), u32(0x00010000), u32(0),
      u32(0), u32(0), u32(0x40000000),
      u32(464 << 16),
      u32(832 << 16),
    ),
  );
  tkhd[11] = 0x07; // enabled | in movie | in preview

  const build = (chunkOffset: number) => {
    const stco = fullBox("stco", 0, concat(u32(1), u32(chunkOffset)));
    const stbl = box("stbl", concat(stsd, stts, ctts, stsc, stsz, stco, stss));
    const minf = box("minf", concat(vmhd, dinf, stbl));
    const mdia = box("mdia", concat(mdhd, hdlr, minf));
    const trak = box("trak", concat(tkhd, mdia));
    const moov = box("moov", trak);
    const mdat = box("mdat", mdatPayload);
    return concat(ftyp, moov, mdat);
  };
  const probe = build(0);
  return build(probe.length - mdatPayload.length);
}

const PRECEDING = "tests/fixtures/user-video.mp4";
const PRECEDING_AFE = "tests/fixtures/afe/afe-cfr-30-g60-8s.mp4";

function clipPath(): string | null {
  return CLIP_CANDIDATES.find((p) => existsSync(p)) ?? null;
}

function loadMovie(path: string) {
  if (!existsSync(path)) return null;
  return parseIsoBmff(new Uint8Array(readFileSync(path)));
}

let synthBytes: Uint8Array | null = null;

/**
 * The physical operator clip when it is available (STRESS03_CLIP or known copy),
 * otherwise the deterministic synthetic surrogate with the same clip-start
 * structure (first composition PTS 83333 µs, no edit list).
 */
function loadStress03Movie() {
  const path = clipPath();
  if (path) return loadMovie(path);
  synthBytes ??= synthStress03Clip();
  return parseIsoBmff(synthBytes);
}

afterEach(() => {
  resetStageTrace();
});

describe("STRESS-03 physical source 1000001827 - Kopie.mp4", () => {
  it("H. alone at sourceInMs 0: parse + sample select + decoderConfig succeed", () => {
    const movie = loadStress03Movie();
    expect(movie).not.toBeNull();
    if (!movie) return;
    expect(movie.sampleCount).toBeGreaterThan(0);
    expect(movie.avc.width).toBe(464);
    expect(movie.avc.height).toBe(832);
    expect(movie.avc.codec.startsWith("avc1.")).toBe(true);

    const clip = {
      startMs: 0,
      sourceInMs: HUMAN.sourceInMs,
      sourceOutMs: HUMAN.sourceOutMs,
      rate: 1,
    } as never;
    const t0 = sourceTimeSec(clip, 0, HUMAN.fps);
    const selected = sampleIndexAtTime(movie, t0);
    expect(selected).not.toBeNull();
    const sample = movie.samples[selected!];
    expect(sample).toBeTruthy();
    expect(ticksToUs(sample!.ptsTimescale, movie.timescale)).toBeGreaterThanOrEqual(0);

    const indexes = planSampleIndexes(
      movie,
      Array.from({ length: Math.ceil((HUMAN.sourceOutMs / 1000) * HUMAN.fps) }, (_, i) =>
        sourceTimeSec(clip, (i / HUMAN.fps) * 1000, HUMAN.fps),
      ),
    );
    expect(indexes[0]).toBe(selected);
    expect(indexes.every((idx) => idx != null)).toBe(true);

    const cfg = decoderConfigOf(movie.avc);
    expect(cfg.codec).toBe(movie.avc.codec);
    expect(cfg.codedWidth).toBe(464);
    expect(cfg.codedHeight).toBe(832);
    expect(cfg.hardwareAcceleration).toBe("prefer-software");
    const sps = inspectAvcSpsRestriction(firstAvcCSps(movie.avc.description)!);
    expect(sps).not.toBeNull();
  });

  it("I. after preceding clip in the same project: parse/select/configure still succeed", () => {
    const precedingPath = existsSync(PRECEDING) ? PRECEDING : PRECEDING_AFE;
    const preceding = loadMovie(precedingPath);
    expect(preceding).not.toBeNull();
    if (!preceding) return;
    const precedingT0 = sourceTimeSec(
      { startMs: 0, sourceInMs: 0, sourceOutMs: 2000, rate: 1 } as never,
      0,
      30,
    );
    expect(sampleIndexAtTime(preceding, precedingT0)).not.toBeNull();
    const precedingCfg = decoderConfigOf(preceding.avc);
    expect(precedingCfg.codec.startsWith("avc1.")).toBe(true);

    const movie = loadStress03Movie();
    expect(movie).not.toBeNull();
    if (!movie) return;
    const t0 = sourceTimeSec(
      { startMs: HUMAN.originTimelineMs, sourceInMs: 0, sourceOutMs: HUMAN.sourceOutMs, rate: 1 } as never,
      HUMAN.originTimelineMs,
      HUMAN.fps,
    );
    const selected = sampleIndexAtTime(movie, t0);
    expect(selected).not.toBeNull();
    const cfg = decoderConfigOf(movie.avc);
    expect(cfg.codedWidth).toBe(movie.avc.width);
    expect(cfg.hardwareAcceleration).toBe("prefer-software");
    expect(movie.sampleCount).not.toBe(preceding.sampleCount);
  });

  it("J. clip-start timestamps plan to sample 0 (SAMPLE_SELECT no longer returns n/a)", () => {
    const movie = loadStress03Movie();
    expect(movie).not.toBeNull();
    if (!movie) return;
    resetStageTrace();
    markStage("FRAME_REQUESTED", {
      timelineMs: 0,
      exportFrame: 0,
      clipId: "clip-k",
      clipName: HUMAN.clipName,
      sourceId: "1000001827_-_Kopie.mp4",
    });
    markStage("CLIP_SELECTED");
    markStage("SOURCE_RESOLVED");
    markStage("SAMPLE_SELECT");
    const clip = { startMs: 0, sourceInMs: 0, sourceOutMs: HUMAN.sourceOutMs, rate: 1 } as never;
    const times = Array.from({ length: 8 }, (_, i) => sourceTimeSec(clip, (i / HUMAN.fps) * 1000, HUMAN.fps));
    const indexes = planSampleIndexes(movie, times);
    expect(indexes[0]).toBe(0);
    expect(indexes.every((idx) => idx != null)).toBe(true);
    expect(firstBlockedStage()).toBe("SAMPLE_SELECT");
    expect(stageTraceEntries().map((e) => e.stage)).toContain("SAMPLE_SELECT");
  });

  it("K. after-preceding parse of the same physical source still selects sample 0 at clip start", () => {
    const precedingPath = existsSync(PRECEDING) ? PRECEDING : PRECEDING_AFE;
    const preceding = loadMovie(precedingPath);
    expect(preceding).not.toBeNull();
    if (!preceding) return;
    expect(
      sampleIndexAtTime(
        preceding,
        sourceTimeSec({ startMs: 0, sourceInMs: 0, sourceOutMs: 2000, rate: 1 } as never, 0, 30),
      ),
    ).not.toBeNull();

    const movie = loadStress03Movie();
    expect(movie).not.toBeNull();
    if (!movie) return;
    const t0 = sourceTimeSec(
      { startMs: HUMAN.originTimelineMs, sourceInMs: 0, sourceOutMs: HUMAN.sourceOutMs, rate: 1 } as never,
      HUMAN.originTimelineMs,
      HUMAN.fps,
    );
    expect(sampleIndexAtTime(movie, t0)).toBe(0);
    expect(decoderConfigOf(movie.avc).hardwareAcceleration).toBe("prefer-software");
  });
});
