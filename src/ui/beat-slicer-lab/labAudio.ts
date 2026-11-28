/**
 * Beat-Slicer Lab: Web Audio glue (decode in the webview, playback, clicks).
 *
 * Files come from a browser <input type=file>; decoding uses decodeAudioData
 * of an OfflineAudioContext at a fixed 48 kHz so the analysis does not depend
 * on the output device rate. No Tauri / Rust commands, nothing is written to
 * disk or into the project.
 */

import type { AudioBufferLike } from "../../ai-video/stemBeatSlicer.ts";
import {
  HEADER_PROBE_BYTES,
  assertFitsRemaining,
  assertStemDuration,
  assertStemFileSize,
  decodedBytesOf,
  preflightStemHead,
  synthClick,
  type ClickKind,
  type ScheduledClick,
} from "./labModel.ts";

export const LAB_DECODE_SAMPLE_RATE = 48000;

export interface DecodeOptions {
  /** Decoded bytes still available in the total stem budget (MAX_DECODED_BYTES_TOTAL minus loaded stems). */
  remainingBytes?: number;
}

export type StemDecoder = (file: File, opts?: DecodeOptions) => Promise<AudioBufferLike>;

type OfflineCtor = new (channels: number, length: number, sampleRate: number) => {
  decodeAudioData(data: ArrayBuffer): Promise<AudioBuffer>;
};

export const decodeStemFile: StemDecoder = async (file, opts) => {
  assertStemFileSize(file.size);
  const g = globalThis as unknown as { OfflineAudioContext?: OfflineCtor; webkitOfflineAudioContext?: OfflineCtor };
  const Ctor = g.OfflineAudioContext ?? g.webkitOfflineAudioContext;
  if (!Ctor) throw new Error("Web Audio ist in dieser Umgebung nicht verfuegbar.");
  // Pre decode checks from the first bytes only: WAV header duration, compressed size cap.
  const head = new Uint8Array(await file.slice(0, Math.min(file.size, HEADER_PROBE_BYTES)).arrayBuffer());
  const pre = preflightStemHead(head, file.size);
  const remaining = opts?.remainingBytes;
  if (remaining !== undefined && pre.kind === "wav") assertFitsRemaining(remaining, pre.decodedBytes);
  const data = await file.arrayBuffer();
  const ctx = new Ctor(2, 1, LAB_DECODE_SAMPLE_RATE);
  const buffer = await ctx.decodeAudioData(data);
  // Post decode checks (authoritative for compressed formats). Throwing drops the buffer.
  assertStemDuration(buffer);
  if (remaining !== undefined) assertFitsRemaining(remaining, decodedBytesOf(buffer));
  return buffer;
};

/** Minimal AudioContext surface the player needs (injectable for tests). */
export interface LabAudioContext {
  readonly currentTime: number;
  readonly sampleRate: number;
  readonly destination: AudioNode;
  createBuffer(channels: number, length: number, sampleRate: number): AudioBuffer;
  createBufferSource(): AudioBufferSourceNode;
  createGain(): GainNode;
  resume?(): Promise<void>;
  close?(): Promise<void>;
}

export type LabAudioContextFactory = () => LabAudioContext;

export const createBrowserAudioContext: LabAudioContextFactory = () => {
  const g = globalThis as unknown as { AudioContext?: new () => LabAudioContext; webkitAudioContext?: new () => LabAudioContext };
  const Ctor = g.AudioContext ?? g.webkitAudioContext;
  if (!Ctor) throw new Error("Web Audio ist in dieser Umgebung nicht verfuegbar.");
  return new Ctor();
};

function toAudioBuffer(ctx: LabAudioContext, buf: AudioBufferLike): AudioBuffer {
  if (typeof AudioBuffer !== "undefined" && buf instanceof AudioBuffer) return buf;
  const out = ctx.createBuffer(Math.max(1, buf.numberOfChannels), Math.max(1, buf.length), buf.sampleRate);
  for (let c = 0; c < buf.numberOfChannels; c++) out.getChannelData(c).set(buf.getChannelData(c));
  return out;
}

export interface LabPlayer {
  /** Starts playback of `buffers` at track time `from`, with clicks scheduled via `schedule`. */
  play(buffers: readonly AudioBufferLike[], from: number, schedule: (ctxStart: number) => ScheduledClick[]): void;
  stop(): void;
  /** Current track time, or null when stopped. */
  position(): number | null;
  dispose(): void;
}

export function createLabPlayer(factory: LabAudioContextFactory = createBrowserAudioContext): LabPlayer {
  let ctx: LabAudioContext | null = null;
  let nodes: AudioBufferSourceNode[] = [];
  let mixGainNode: GainNode | null = null;
  let startCtx = 0;
  let startTrack = 0;
  let playing = false;
  const clickCache = new Map<ClickKind, AudioBuffer>();

  const ensure = (): LabAudioContext => {
    if (!ctx) ctx = factory();
    return ctx;
  };
  const clickBuffer = (c: LabAudioContext, kind: ClickKind): AudioBuffer => {
    let b = clickCache.get(kind);
    if (!b) {
      const data = synthClick(c.sampleRate, kind);
      b = c.createBuffer(1, data.length, c.sampleRate);
      b.getChannelData(0).set(data);
      clickCache.set(kind, b);
    }
    return b;
  };
  const stop = () => {
    for (const n of nodes) {
      try {
        n.stop();
      } catch {
        // already stopped
      }
      try {
        n.disconnect();
      } catch {
        // not connected
      }
    }
    nodes = [];
    if (mixGainNode) {
      try {
        mixGainNode.disconnect();
      } catch {
        // already disconnected
      }
      mixGainNode = null;
    }
    playing = false;
  };

  return {
    play(buffers, from, schedule) {
      stop();
      const c = ensure();
      void c.resume?.();
      const lead = 0.05;
      startCtx = c.currentTime + lead;
      startTrack = Math.max(0, from);
      const mixGain = c.createGain();
      mixGain.gain.value = buffers.length > 1 ? 1 / Math.sqrt(buffers.length) : 1;
      mixGain.connect(c.destination);
      mixGainNode = mixGain;
      for (const b of buffers) {
        const src = c.createBufferSource();
        src.buffer = toAudioBuffer(c, b);
        src.connect(mixGain);
        src.start(startCtx, startTrack);
        nodes.push(src);
      }
      for (const s of schedule(startCtx)) {
        const src = c.createBufferSource();
        src.buffer = clickBuffer(c, s.kind);
        src.connect(c.destination);
        src.start(Math.max(startCtx, s.when));
        nodes.push(src);
      }
      playing = true;
    },
    stop,
    position() {
      if (!playing || !ctx) return null;
      return startTrack + Math.max(0, ctx.currentTime - startCtx);
    },
    dispose() {
      stop();
      const c = ctx;
      ctx = null;
      clickCache.clear();
      void c?.close?.();
    },
  };
}
