/** Shared helpers for the AI Studio Control tests. Audio is synthesized in memory, never committed. */
import { STUDIO_COMMANDS } from "../../src/ai-control/commands";
import type { StudioHost } from "../../src/ai-control/host";
import { createNodeHost } from "../../src/ai-control/node/nodeHost";
import { nodeBuiltin, type NodeFs, type NodeOs, type NodePath } from "../../src/ai-control/node/builtins";
import { createPathPolicy } from "../../src/ai-control/paths";
import { createStudioRouter, type StudioRouter } from "../../src/ai-control/router";

export const fs = nodeBuiltin<NodeFs>("node:fs");
export const path = nodeBuiltin<NodePath>("node:path");
const os = nodeBuiltin<NodeOs>("node:os");

export const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..", "..");

export async function tmpDir(tag: string): Promise<string> {
  return fs.promises.realpath(await fs.promises.mkdtemp(path.join(os.tmpdir(), "ai-control-" + tag + "-")));
}

/** 16 bit PCM WAV. */
export function wavBytes(samples: Float32Array, sampleRate: number): Uint8Array {
  const n = samples.length;
  const buf = new ArrayBuffer(44 + n * 2);
  const v = new DataView(buf);
  const str = (o: number, s: string) => {
    for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i));
  };
  str(0, "RIFF");
  v.setUint32(4, 36 + n * 2, true);
  str(8, "WAVE");
  str(12, "fmt ");
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, 1, true);
  v.setUint32(24, sampleRate, true);
  v.setUint32(28, sampleRate * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  str(36, "data");
  v.setUint32(40, n * 2, true);
  for (let i = 0; i < n; i++) v.setInt16(44 + i * 2, Math.max(-1, Math.min(1, samples[i]!)) * 32767, true);
  return new Uint8Array(buf);
}

/**
 * Synthetic 4/4 track: kick on every beat (accented downbeat), hats from bar 16, bass line and louder from bar 32.
 * Deterministic (LCG noise). 48 kHz so no resampling is needed.
 */
export function synthTrack(bpm = 128, bars = 48, sampleRate = 48000): Float32Array {
  const beat = 60 / bpm;
  const total = Math.ceil(bars * 4 * beat * sampleRate) + sampleRate;
  const out = new Float32Array(total);
  let seed = 12345;
  const rnd = () => {
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
    return seed / 4294967296 - 0.5;
  };
  for (let b = 0; b < bars * 4; b++) {
    const bar = Math.floor(b / 4);
    const t0 = Math.round(b * beat * sampleRate);
    const level = bar < 16 ? 0.35 : bar < 32 ? 0.55 : 0.85;
    const accent = b % 4 === 0 ? 1 : 0.6;
    for (let i = 0; i < Math.round(0.18 * sampleRate) && t0 + i < total; i++) {
      const t = i / sampleRate;
      out[t0 + i]! += level * accent * Math.sin(2 * Math.PI * (55 + 90 * Math.exp(-t * 30)) * t) * Math.exp(-t * 18);
    }
    if (bar >= 16) {
      const h0 = Math.round((b + 0.5) * beat * sampleRate);
      for (let i = 0; i < Math.round(0.04 * sampleRate) && h0 + i < total; i++) out[h0 + i]! += level * 0.25 * rnd() * Math.exp((-i / sampleRate) * 90);
    }
    if (bar >= 32) {
      for (let i = 0; i < Math.round(beat * sampleRate) && t0 + i < total; i++) out[t0 + i]! += 0.12 * Math.sin((2 * Math.PI * 41 * i) / sampleRate);
    }
  }
  return out;
}

let cachedSong: Uint8Array | null = null;
export async function writeSong(dir: string, name = "song.wav"): Promise<string> {
  cachedSong ??= wavBytes(synthTrack(), 48000);
  const p = path.join(dir, name);
  await fs.promises.writeFile(p, cachedSong);
  return p;
}

export async function makeTestRouter(opts: { roots: string[]; env?: Record<string, string | undefined>; override?: Partial<StudioHost> }): Promise<{ router: StudioRouter; host: StudioHost }> {
  const base = createNodeHost({ repoRoot: REPO_ROOT, env: opts.env ?? {}, log: () => undefined });
  const host: StudioHost = { ...base, ...(opts.override ?? {}) } as StudioHost;
  const policy = await createPathPolicy(host, opts.roots, [REPO_ROOT]);
  return { router: createStudioRouter({ host, policy, commands: STUDIO_COMMANDS }), host };
}

export function okResult<T = Record<string, unknown>>(r: { ok: boolean; result?: unknown; error?: unknown }): T {
  if (!r.ok) throw new Error("command failed: " + JSON.stringify(r.error));
  return r.result as T;
}
