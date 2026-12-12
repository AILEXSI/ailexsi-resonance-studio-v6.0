/**
 * Host abstraction of the AI Studio Control layer. The command router only talks to this interface,
 * so the same commands run in the Node host (CLI, MCP, HTTP) and in tests with a fake host.
 * Nothing here touches the Frame Engine or the exporter.
 */
import type { AudioBufferLike } from "../ai-video/stemBeatSlicer";

export interface HostPath {
  readonly sep: string;
  resolve(...parts: string[]): string;
  isAbsolute(p: string): boolean;
  dirname(p: string): string;
  basename(p: string, ext?: string): string;
  extname(p: string): string;
  join(...parts: string[]): string;
}

export interface HostStat {
  isFile: boolean;
  isDirectory: boolean;
  size: number;
}

export interface MediaProbeInfo {
  kind: "audio" | "video" | "image";
  durationMs: number;
  width?: number;
  height?: number;
  hasAudio?: boolean;
  sampleRate?: number;
  channels?: number;
  codec?: string;
}

export interface RenderAsset {
  id: string;
  path: string;
  mimeType: string;
}

export interface RenderRequest {
  /** serializeProject() text, schemaVersion 5. */
  projectJson: string;
  assets: RenderAsset[];
  width: number;
  height: number;
  fps: number;
  outPath: string;
  timeoutMs: number;
}

export interface RenderOutcome {
  success: boolean;
  error?: string;
  /** Counters reported by the real exporter (exportWithWebCodecs). */
  exporter?: Record<string, unknown>;
  audioMuxed: boolean;
  elapsedMs: number;
}

export interface Mp4StreamInfo {
  codec: string;
  durationSec: number | null;
}

export interface Mp4Verification {
  formatDurationSec: number;
  sizeBytes: number;
  video: (Mp4StreamInfo & { width: number; height: number; fps: number; frameCount: number }) | null;
  audio: (Mp4StreamInfo & { sampleRate: number; channels: number }) | null;
}

export interface StudioHost {
  readonly path: HostPath;
  realpath(p: string): Promise<string>;
  stat(p: string): Promise<HostStat | null>;
  readFile(p: string): Promise<Uint8Array>;
  readText(p: string): Promise<string>;
  /** Atomic write (temp file + rename). */
  writeText(p: string, text: string): Promise<void>;
  writeBytes(p: string, bytes: Uint8Array): Promise<void>;
  mkdirp(p: string): Promise<void>;
  probe(p: string): Promise<MediaProbeInfo>;
  /** Decoded PCM at the given sample rate (the Lab decodes at 48 kHz). */
  decodeAudio(p: string, sampleRate: number): Promise<AudioBufferLike>;
  render(req: RenderRequest): Promise<RenderOutcome>;
  verifyMp4(p: string): Promise<Mp4Verification>;
  sha256(p: string): Promise<string>;
  fetch: typeof fetch;
  readonly env: Readonly<Record<string, string | undefined>>;
  now(): number;
  log(line: string): void;
}
