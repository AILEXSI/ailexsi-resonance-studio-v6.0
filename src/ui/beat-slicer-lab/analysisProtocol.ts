/**
 * Beat-Slicer Lab: worker message protocol (pure, no DOM, no Worker).
 *
 * The page posts one `analyze` request with the decoded channel buffers
 * (transferred, not copied) and gets exactly one `result` or `error` back for
 * the same run id. The handler below is what the module worker runs; it is a
 * plain function so it can be tested without a real Worker.
 */

import { MAX_SAMPLE_RATE, type AudioBufferLike, type StemBeatSlicerResult } from "../../ai-video/stemBeatSlicer.ts";
import { isLabProfile, runLabPipeline } from "./labModel.ts";

export const MAX_ANALYSIS_CHANNELS = 32;

export interface AnalyzeRequest {
  type: "analyze";
  runId: number;
  profileId: string;
  sampleRate: number;
  channels: Float32Array[];
}

export type AnalysisErrorCode =
  | "WORKER_UNAVAILABLE"
  | "WORKER_CRASHED"
  | "WORKER_MESSAGE_ERROR"
  | "BAD_REQUEST"
  | "BAD_RESPONSE"
  | "ANALYSIS_FAILED"
  | "CANCELLED"
  | "DISPOSED";

export interface AnalyzeResultResponse {
  type: "result";
  runId: number;
  result: StemBeatSlicerResult;
}

export interface AnalyzeErrorResponse {
  type: "error";
  runId: number;
  code: AnalysisErrorCode;
  message: string;
}

export type AnalyzeResponse = AnalyzeResultResponse | AnalyzeErrorResponse;

/** German, user facing. CANCELLED / DISPOSED are never shown. */
export const ANALYSIS_ERROR_MESSAGES: Readonly<Record<AnalysisErrorCode, string>> = Object.freeze({
  WORKER_UNAVAILABLE:
    "Hintergrundanalyse nicht verfuegbar: Web Worker wird hier nicht unterstuetzt. Es wird bewusst nicht im Hauptthread gerechnet.",
  WORKER_CRASHED: "Die Hintergrundanalyse ist abgestuerzt (zu wenig Speicher oder interner Fehler). Es gibt kein Teilergebnis.",
  WORKER_MESSAGE_ERROR: "Die Hintergrundanalyse konnte die Audiodaten nicht uebernehmen. Es gibt kein Teilergebnis.",
  BAD_REQUEST: "Ungueltige Analyseanfrage.",
  BAD_RESPONSE: "Ungueltige Antwort der Hintergrundanalyse. Es gibt kein Teilergebnis.",
  ANALYSIS_FAILED: "Analyse fehlgeschlagen.",
  CANCELLED: "Analyse abgebrochen.",
  DISPOSED: "Analyse beendet, Labor geschlossen.",
});

export class AnalysisError extends Error {
  readonly code: AnalysisErrorCode;
  constructor(code: AnalysisErrorCode, detail?: string) {
    super(detail ? `${ANALYSIS_ERROR_MESSAGES[code]} ${detail}` : ANALYSIS_ERROR_MESSAGES[code]);
    this.name = "AnalysisError";
    this.code = code;
  }
}

function isFloat32Array(x: unknown): x is Float32Array {
  return ArrayBuffer.isView(x) && Object.prototype.toString.call(x) === "[object Float32Array]";
}

/** Fail closed: returns the typed request or null. */
export function parseAnalyzeRequest(data: unknown): AnalyzeRequest | null {
  if (data === null || typeof data !== "object") return null;
  const d = data as Record<string, unknown>;
  if (d.type !== "analyze") return null;
  if (typeof d.runId !== "number" || !Number.isSafeInteger(d.runId)) return null;
  if (typeof d.profileId !== "string" || !isLabProfile(d.profileId)) return null;
  if (typeof d.sampleRate !== "number" || !Number.isFinite(d.sampleRate) || d.sampleRate <= 0 || d.sampleRate > MAX_SAMPLE_RATE) return null;
  const ch = d.channels;
  if (!Array.isArray(ch) || ch.length < 1 || ch.length > MAX_ANALYSIS_CHANNELS) return null;
  if (!ch.every(isFloat32Array)) return null;
  const len = (ch[0] as Float32Array).length;
  if (len < 1 || !ch.every((c) => (c as Float32Array).length === len)) return null;
  return { type: "analyze", runId: d.runId, profileId: d.profileId, sampleRate: d.sampleRate, channels: ch as Float32Array[] };
}

export type LabPipeline = (drums: AudioBufferLike, profileId: string) => StemBeatSlicerResult;

/** What the worker runs for one message. Never throws. `pipeline` is injectable for tests only. */
export function handleAnalysisRequest(data: unknown, pipeline: LabPipeline = runLabPipeline): AnalyzeResponse {
  const req = parseAnalyzeRequest(data);
  if (!req) {
    const id = data !== null && typeof data === "object" && typeof (data as { runId?: unknown }).runId === "number" ? (data as { runId: number }).runId : -1;
    return { type: "error", runId: id, code: "BAD_REQUEST", message: ANALYSIS_ERROR_MESSAGES.BAD_REQUEST };
  }
  try {
    const channels = req.channels;
    const result = pipeline(
      {
        sampleRate: req.sampleRate,
        numberOfChannels: channels.length,
        length: channels[0].length,
        getChannelData: (c) => channels[c],
      },
      req.profileId,
    );
    return { type: "result", runId: req.runId, result };
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return { type: "error", runId: req.runId, code: "ANALYSIS_FAILED", message: `${ANALYSIS_ERROR_MESSAGES.ANALYSIS_FAILED} ${detail}` };
  }
}

/** Minimal shape check of a worker response (fail closed). */
export function parseAnalyzeResponse(data: unknown): AnalyzeResponse | null {
  if (data === null || typeof data !== "object") return null;
  const d = data as Record<string, unknown>;
  if (typeof d.runId !== "number" || !Number.isSafeInteger(d.runId)) return null;
  if (d.type === "result") {
    const r = d.result as Partial<StemBeatSlicerResult> | null | undefined;
    if (!r || typeof r !== "object" || typeof r.status !== "string" || !Array.isArray(r.scenes) || !Array.isArray(r.beats)) return null;
    return { type: "result", runId: d.runId, result: r as StemBeatSlicerResult };
  }
  if (d.type === "error") {
    if (typeof d.message !== "string" || typeof d.code !== "string" || !(d.code in ANALYSIS_ERROR_MESSAGES)) return null;
    return { type: "error", runId: d.runId, code: d.code as AnalysisErrorCode, message: d.message };
  }
  return null;
}
