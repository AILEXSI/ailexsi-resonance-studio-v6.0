import { describe, expect, it, vi } from "vitest";
import { MAX_DURATION_SEC, parseWav, readWavHeader } from "../../src/ai-video/stemBeatSlicer";
import {
  COMPRESSED_TOO_LARGE_MESSAGE,
  DECODED_BUDGET_MESSAGE,
  MAX_COMPRESSED_FILE_BYTES,
  MAX_DECODED_BYTES_TOTAL,
  STEM_TOO_LONG_MESSAGE,
  assertDecodedBudget,
  ANALYSIS_COPY_BUDGET_MESSAGE,
  analysisCopyReservedBytes,
  assertFitsRemaining,
  clearAnalysisCopyReservation,
  decodedBytesOf,
  decodedBytesOfStems,
  isWavHead,
  remainingDecodedBytes,
  releaseAnalysisCopy,
  reserveAnalysisCopy,

  preflightStemHead,
  type LabStem,
} from "../../src/ui/beat-slicer-lab/labModel";
import { decodeStemFile } from "../../src/ui/beat-slicer-lab/labAudio";

function u32(v: number): number[] {
  return [v & 255, (v >>> 8) & 255, (v >>> 16) & 255, (v >>> 24) & 255];
}
function u16(v: number): number[] {
  return [v & 255, (v >>> 8) & 255];
}
function tag(s: string): number[] {
  return [...s].map((c) => c.charCodeAt(0));
}

/** WAV bytes; `declaredFrames` is what the header claims, `realFrames` how many sample bytes follow. */
function wav(opts: { sr?: number; ch?: number; bits?: number; fmt?: number; declaredFrames?: number; realFrames?: number; extra?: number[]; dataSize?: number }): Uint8Array {
  const sr = opts.sr ?? 8000;
  const ch = opts.ch ?? 1;
  const bits = opts.bits ?? 16;
  const fmt = opts.fmt ?? 1;
  const frameBytes = (bits / 8) * ch;
  const declared = opts.dataSize ?? (opts.declaredFrames ?? 0) * frameBytes;
  const real = (opts.realFrames ?? 0) * frameBytes;
  const fmtChunk = [...tag("fmt "), ...u32(16), ...u16(fmt), ...u16(ch), ...u32(sr), ...u32(sr * frameBytes), ...u16(frameBytes), ...u16(bits)];
  const body = [...tag("WAVE"), ...fmtChunk, ...(opts.extra ?? []), ...tag("data"), ...u32(declared)];
  const out = new Uint8Array(8 + body.length + real);
  out.set([...tag("RIFF"), ...u32(4 + body.length - 4 + real)], 0);
  out.set(body, 8);
  return out;
}


/** data chunk first, then fmt: a legal WAV that the old header loop would miss. */
function wavFmtAfterData(opts: { sr?: number; ch?: number; bits?: number; fmt?: number; frames: number }): Uint8Array {
  const sr = opts.sr ?? 8000;
  const ch = opts.ch ?? 1;
  const bits = opts.bits ?? 16;
  const format = opts.fmt ?? 1;
  const frameBytes = (bits / 8) * ch;
  const dataSize = opts.frames * frameBytes;
  const fmtChunk = [...tag("fmt "), ...u32(16), ...u16(format), ...u16(ch), ...u32(sr), ...u32(sr * frameBytes), ...u16(frameBytes), ...u16(bits)];
  const dataChunk = [...tag("data"), ...u32(dataSize), ...Array(dataSize).fill(0)];
  const body = [...tag("WAVE"), ...dataChunk, ...fmtChunk];
  const out = new Uint8Array(8 + body.length);
  out.set([...tag("RIFF"), ...u32(body.length)], 0);
  out.set(body, 8);
  return out;
}

describe("readWavHeader (additive slicer export)", () => {
  it("agrees with parseWav on real small files: same frames, channels, rate", () => {
    for (const [ch, bits, fmt] of [
      [1, 16, 1],
      [2, 16, 1],
      [2, 24, 1],
      [1, 32, 3],
    ] as const) {
      const bytes = wav({ sr: 8000, ch, bits, fmt, declaredFrames: 800, realFrames: 800 });
      const h = readWavHeader(bytes, bytes.length);
      const p = parseWav(bytes);
      expect(h.frames).toBe(p.length);
      expect(h.channels).toBe(p.numberOfChannels);
      expect(h.sampleRate).toBe(p.sampleRate);
      expect(h.durationSec).toBeCloseTo(0.1, 12);
    }
  });

  it("reads the duration from the header alone (prefix only, data not present)", () => {
    const head = wav({ sr: 48000, ch: 2, bits: 32, fmt: 3, declaredFrames: 48000 * 600, realFrames: 0 });
    const total = head.length + 48000 * 600 * 8;
    const h = readWavHeader(head, total);
    expect(h.durationSec).toBeCloseTo(600, 9);
    expect(h.frames).toBe(48000 * 600);
    expect(h.dataOffset).toBe(head.length);
  });

  it("QA 3: fmt after data is accepted (order independent, still fail closed if fmt is missing from the prefix)", () => {
    const bytes = wavFmtAfterData({ sr: 8000, ch: 2, bits: 16, frames: 800 });
    const h = readWavHeader(bytes, bytes.length);
    const p = parseWav(bytes);
    expect(h.frames).toBe(p.length);
    expect(h.channels).toBe(p.numberOfChannels);
    expect(h.sampleRate).toBe(p.sampleRate);
    expect(h.frames).toBe(800);
    expect(h.channels).toBe(2);
    // Prefix that contains the data header but not the trailing fmt: fail closed.
    const cut = bytes.slice(0, 12 + 8 + 4); // RIFF/WAVE + data id + size, no fmt
    expect(() => readWavHeader(cut, bytes.length)).toThrow(/missing fmt chunk/);
  });

  it("rejects a header longer than MAX_DURATION_SEC without any sample data", () => {
    const head = wav({ sr: 48000, ch: 2, bits: 32, fmt: 3, declaredFrames: 48000 * (MAX_DURATION_SEC + 1), realFrames: 0 });
    expect(() => readWavHeader(head, head.length + 48000 * (MAX_DURATION_SEC + 1) * 8)).toThrow(`duration exceeds ${MAX_DURATION_SEC} s`);
  });

  it("walks over extra chunks and handles streaming size 0xFFFFFFFF from the real file size", () => {
    const list = [...tag("LIST"), ...u32(6), 1, 2, 3, 4, 5, 6];
    const head = wav({ sr: 8000, declaredFrames: 0, dataSize: 0xffffffff, extra: list });
    const total = head.length + 8000 * 2 * 10;
    const h = readWavHeader(head, total);
    expect(h.frames).toBe(80000);
    expect(h.durationSec).toBeCloseTo(10, 12);
  });

  it("validates like parseWav: bad format, bits, channels, sample rate, frame size, missing chunks", () => {
    const cases: [Uint8Array, RegExp][] = [
      [wav({ fmt: 2, declaredFrames: 8 }), /unsupported WAV format 2/],
      [wav({ bits: 8, declaredFrames: 8 }), /unsupported PCM bit depth 8/],
      [wav({ ch: 0, declaredFrames: 8 }), /invalid channel count 0/],
      [wav({ fmt: 3, bits: 16, declaredFrames: 8 }), /IEEE float WAV must be 32 bit/],
      [wav({ sr: 100, declaredFrames: 8 }), /sample rate out of range/],
      [wav({ dataSize: 3 }) as Uint8Array, /multiple of the frame size/],
      [new Uint8Array(4), /not a RIFF\/WAVE file/],
      [new Uint8Array([...tag("RIFF"), 0, 0, 0, 0, ...tag("WAVE")]), /missing fmt chunk/],
    ];
    for (const [bytes, re] of cases) {
      expect(() => readWavHeader(bytes, bytes.length + 1000)).toThrow(re);
    }
  });
});

describe("preflightStemHead (before any decode)", () => {
  it("sniffs WAV by magic bytes, not by name", () => {
    expect(isWavHead(wav({ declaredFrames: 8, realFrames: 8 }))).toBe(true);
    expect(isWavHead(new Uint8Array([0x49, 0x44, 0x33, 3, 0, 0, 0, 0, 0, 0, 0, 0]))).toBe(false);
    expect(isWavHead(new Uint8Array(4))).toBe(false);
  });

  it("R1 WAV: too long by header is rejected with the German duration error", () => {
    const head = wav({ sr: 48000, ch: 2, bits: 32, fmt: 3, declaredFrames: 48000 * 1500, realFrames: 0 });
    expect(() => preflightStemHead(head, head.length + 48000 * 1500 * 8)).toThrow(STEM_TOO_LONG_MESSAGE);
  });

  it("R1 WAV: a broken header is rejected (fail closed) and a good one reports the decoded size estimate", () => {
    const bad = wav({ fmt: 2, declaredFrames: 8 });
    expect(() => preflightStemHead(bad, 5000)).toThrow(/WAV Header ungueltig/);
    const head = wav({ sr: 44100, ch: 2, bits: 16, declaredFrames: 44100 * 100, realFrames: 0 });
    const pre = preflightStemHead(head, head.length + 44100 * 100 * 4);
    expect(pre.kind).toBe("wav");
    if (pre.kind === "wav") {
      expect(pre.durationSec).toBeCloseTo(100, 9);
      expect(pre.decodedBytes).toBe(48000 * 100 * 2 * 4);
    }
  });

  it("R1 compressed: separate 48 MB cap, exactly 48 MB passes, WAV is not subject to it", () => {
    expect(MAX_COMPRESSED_FILE_BYTES).toBe(48 * 1024 * 1024);
    const id3 = new Uint8Array([0x49, 0x44, 0x33, 3, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
    expect(preflightStemHead(id3, MAX_COMPRESSED_FILE_BYTES).kind).toBe("compressed");
    expect(() => preflightStemHead(id3, MAX_COMPRESSED_FILE_BYTES + 1)).toThrow(COMPRESSED_TOO_LARGE_MESSAGE);
    const head = wav({ sr: 48000, ch: 1, bits: 16, declaredFrames: 48000 * 60, realFrames: 0 });
    expect(preflightStemHead(head, 100 * 1024 * 1024 + head.length).kind).toBe("wav");
  });
});

describe("decodeStemFile pre decode rejection", () => {
  function fakeFile(head: Uint8Array, size: number) {
    const arrayBuffer = vi.fn(async () => new ArrayBuffer(8));
    const slice = vi.fn((a: number, b: number) => ({ arrayBuffer: async () => head.slice(a, b).buffer }));
    return { file: { name: "x", size, slice, arrayBuffer } as unknown as File, arrayBuffer, slice };
  }
  function withOffline(decode: () => Promise<unknown>, run: () => Promise<void>) {
    const g = globalThis as { OfflineAudioContext?: unknown };
    const prev = g.OfflineAudioContext;
    g.OfflineAudioContext = class {
      decodeAudioData = decode;
    };
    return run().finally(() => {
      g.OfflineAudioContext = prev;
    });
  }

  it("R1: WAV too long by header never reads the whole file and never decodes", async () => {
    // 8 kHz mono 16 bit, 1500 s = 24 MB: small enough for the 256 MB cap, too long for MAX_DURATION_SEC.
    const head = wav({ sr: 8000, ch: 1, bits: 16, declaredFrames: 8000 * 1500 });
    const { file, arrayBuffer, slice } = fakeFile(head, head.length + 8000 * 1500 * 2);
    const decode = vi.fn(async () => ({}));
    await withOffline(decode, async () => {
      await expect(decodeStemFile(file)).rejects.toThrow(STEM_TOO_LONG_MESSAGE);
    });
    expect(slice).toHaveBeenCalledTimes(1);
    expect(arrayBuffer).not.toHaveBeenCalled();
    expect(decode).not.toHaveBeenCalled();
  });

  it("R1: compressed over 48 MB is rejected before the full read and decode", async () => {
    const id3 = new Uint8Array([0x49, 0x44, 0x33, 3, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
    const { file, arrayBuffer } = fakeFile(id3, MAX_COMPRESSED_FILE_BYTES + 1);
    const decode = vi.fn(async () => ({}));
    await withOffline(decode, async () => {
      await expect(decodeStemFile(file)).rejects.toThrow(COMPRESSED_TOO_LARGE_MESSAGE);
    });
    expect(arrayBuffer).not.toHaveBeenCalled();
    expect(decode).not.toHaveBeenCalled();
  });

  it("R2: a WAV whose estimate does not fit the remaining budget is rejected before decode", async () => {
    const head = wav({ sr: 48000, ch: 2, bits: 16, declaredFrames: 48000 * 600 });
    const { file, arrayBuffer } = fakeFile(head, head.length + 48000 * 600 * 4);
    const decode = vi.fn(async () => ({}));
    const need = 48000 * 600 * 2 * 4;
    await withOffline(decode, async () => {
      await expect(decodeStemFile(file, { remainingBytes: need - 1 })).rejects.toThrow(DECODED_BUDGET_MESSAGE);
    });
    expect(arrayBuffer).not.toHaveBeenCalled();
    expect(decode).not.toHaveBeenCalled();
  });

  it("R2: a decoded buffer that does not fit the remaining budget is dropped, and one that fits is returned", async () => {
    const id3 = new Uint8Array([0x49, 0x44, 0x33, 3, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
    const decoded = { sampleRate: 48000, numberOfChannels: 2, length: 48000 * 10, duration: 10, getChannelData: () => new Float32Array(1) };
    const need = decodedBytesOf(decoded);
    await withOffline(async () => decoded, async () => {
      await expect(decodeStemFile(fakeFile(id3, 1000).file, { remainingBytes: need - 1 })).rejects.toThrow(DECODED_BUDGET_MESSAGE);
      await expect(decodeStemFile(fakeFile(id3, 1000).file, { remainingBytes: need })).resolves.toBe(decoded);
    });
  });
});

describe("decoded budget model", () => {
  const stem = (id: string, length: number, ch: number, status: LabStem["status"] = "ready"): LabStem => ({
    id,
    name: id,
    role: "other",
    status,
    buffer: { sampleRate: 48000, numberOfChannels: ch, length, getChannelData: () => new Float32Array(1) },
    error: null,
    inMix: false,
  });

  it("sums length * channels * 4 over ready stems only", () => {
    expect(decodedBytesOf({ length: 10, numberOfChannels: 2 })).toBe(80);
    expect(decodedBytesOfStems([stem("a", 10, 2), stem("b", 5, 1), stem("c", 1000, 2, "decoding")])).toBe(80 + 20);
  });

  it("budget is 1.5 GiB and the stem that would exceed it is the one rejected", () => {
    expect(MAX_DECODED_BYTES_TOTAL).toBe(1610612736);
    expect(() => assertDecodedBudget(MAX_DECODED_BYTES_TOTAL - 100, 100)).not.toThrow();
    expect(() => assertDecodedBudget(MAX_DECODED_BYTES_TOTAL - 100, 101)).toThrow(DECODED_BUDGET_MESSAGE);
    expect(() => assertFitsRemaining(100, 100)).not.toThrow();
    expect(() => assertFitsRemaining(100, 101)).toThrow(DECODED_BUDGET_MESSAGE);
  });
});

describe("N2 analysis copy reservation (model)", () => {
  it("remainingDecodedBytes subtracts stems and the reserved copy, reserve rejects without taking a slot when it would not fit, release restores it", () => {
    clearAnalysisCopyReservation();
    const stems = [
      {
        id: "a",
        name: "a",
        role: "drums" as const,
        status: "ready" as const,
        buffer: { sampleRate: 48000, numberOfChannels: 2, length: 10, getChannelData: () => new Float32Array(1) },
        error: null,
        inMix: false,
      },
    ];
    const stemBytes = decodedBytesOf(stems[0].buffer!);
    expect(remainingDecodedBytes(stems)).toBe(MAX_DECODED_BYTES_TOTAL - stemBytes);
    reserveAnalysisCopy(100, stemBytes);
    expect(analysisCopyReservedBytes()).toBe(100);
    expect(remainingDecodedBytes(stems)).toBe(MAX_DECODED_BYTES_TOTAL - stemBytes - 100);
    expect(() => reserveAnalysisCopy(MAX_DECODED_BYTES_TOTAL, stemBytes)).toThrow(ANALYSIS_COPY_BUDGET_MESSAGE);
    expect(analysisCopyReservedBytes()).toBe(100);
    releaseAnalysisCopy(100);
    expect(analysisCopyReservedBytes()).toBe(0);
    expect(remainingDecodedBytes(stems)).toBe(MAX_DECODED_BYTES_TOTAL - stemBytes);
    clearAnalysisCopyReservation();
  });
});
