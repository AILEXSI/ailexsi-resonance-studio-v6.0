/**
 * Beat-Slicer Lab: main thread client for the analysis worker.
 *
 * - One run at a time. A newer run, cancel() or dispose() terminates the
 *   worker, which really stops a running analysis, and rejects the old run.
 * - Channel data is copied once on the main thread (an AudioBuffer cannot be
 *   detached) and that copy is transferred to the worker, no second copy.
 * - The copy is reserved against the 1.5 GiB decoded budget before it is made,
 *   and released after the transfer settles, the run finishes, or it is cancelled.
 * - Fail closed: a worker error, a bad message or a missing Worker rejects with
 *   a typed AnalysisError. There is no fallback to main thread analysis.
 */

import type { AudioBufferLike, StemBeatSlicerResult } from "../../ai-video/stemBeatSlicer.ts";
import { AnalysisError, parseAnalyzeResponse, type AnalyzeRequest } from "./analysisProtocol.ts";
import { decodedBytesOf, releaseAnalysisCopy, reserveAnalysisCopy } from "./labModel.ts";

export interface WorkerLike {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  terminate(): void;
  onmessage: ((e: { data: unknown }) => void) | null;
  onerror: ((e: { message?: string }) => void) | null;
  onmessageerror: ((e: unknown) => void) | null;
}

export type CreateAnalysisWorker = () => WorkerLike;

/** Real module worker. Vite bundles analysis.worker.ts into its own chunk. */
export const createAnalysisWorker: CreateAnalysisWorker = () => {
  if (typeof Worker === "undefined") throw new AnalysisError("WORKER_UNAVAILABLE");
  return new Worker(new URL("./analysis.worker.ts", import.meta.url), { type: "module" }) as unknown as WorkerLike;
};

export interface AnalysisClient {
  /** `usedByStems` is the already decoded total (length*channels*4) so the drums copy can count against the 1.5 GiB budget. */
  run(buffer: AudioBufferLike, profileId: string, usedByStems?: number): Promise<StemBeatSlicerResult>;
  /** Rejects the active run (CANCELLED) and terminates the worker. */
  cancel(): void;
  /** cancel() and refuse further runs. */
  dispose(): void;
  /** For tests: true while a worker instance exists. */
  hasWorker(): boolean;
}

interface Active {
  runId: number;
  resolve: (r: StemBeatSlicerResult) => void;
  reject: (e: AnalysisError) => void;
}

export function copyChannels(buffer: AudioBufferLike): Float32Array[] {
  const out: Float32Array[] = [];
  for (let c = 0; c < buffer.numberOfChannels; c++) out.push(new Float32Array(buffer.getChannelData(c)));
  return out;
}

export function createAnalysisClient(createWorker: CreateAnalysisWorker = createAnalysisWorker): AnalysisClient {
  let worker: WorkerLike | null = null;
  let active: Active | null = null;
  let seq = 0;
  let disposed = false;
  /** Bytes currently reserved for the in-flight drums copy; 0 if none. */
  let reservedCopy = 0;

  const dropReservation = () => {
    if (reservedCopy <= 0) return;
    releaseAnalysisCopy(reservedCopy);
    reservedCopy = 0;
  };

  const killWorker = () => {
    const w = worker;
    worker = null;
    if (!w) return;
    w.onmessage = null;
    w.onerror = null;
    w.onmessageerror = null;
    try {
      w.terminate();
    } catch {
      // already gone
    }
  };

  const settleActive = (err: AnalysisError) => {
    const a = active;
    active = null;
    dropReservation();
    a?.reject(err);
  };

  const fail = (w: WorkerLike, err: AnalysisError) => {
    if (worker !== w) return;
    killWorker();
    settleActive(err);
  };

  const ensureWorker = (): WorkerLike => {
    if (worker) return worker;
    let w: WorkerLike;
    try {
      w = createWorker();
    } catch (e) {
      throw e instanceof AnalysisError ? e : new AnalysisError("WORKER_UNAVAILABLE", e instanceof Error ? e.message : undefined);
    }
    w.onmessage = (ev) => {
      if (worker !== w) return;
      const msg = parseAnalyzeResponse(ev.data);
      if (!msg) return fail(w, new AnalysisError("BAD_RESPONSE"));
      const a = active;
      if (!a || msg.runId !== a.runId) return; // stale answer of an older run: discard
      active = null;
      dropReservation();
      if (msg.type === "result") a.resolve(msg.result);
      else a.reject(new AnalysisError(msg.code, undefined));
    };
    w.onerror = (ev) => fail(w, new AnalysisError("WORKER_CRASHED", ev?.message));
    w.onmessageerror = () => fail(w, new AnalysisError("WORKER_MESSAGE_ERROR"));
    worker = w;
    return w;
  };

  return {
    run(buffer, profileId, usedByStems = 0) {
      if (disposed) return Promise.reject(new AnalysisError("DISPOSED"));
      // A newer run supersedes the active one: terminate so the old compute stops.
      if (active) {
        killWorker();
        settleActive(new AnalysisError("CANCELLED"));
      }
      let w: WorkerLike;
      try {
        w = ensureWorker();
      } catch (e) {
        return Promise.reject(e);
      }
      const copyBytes = decodedBytesOf(buffer);
      try {
        // Reserve before the copy so a 1.5 GiB stem set cannot peak another ~460 MB.
        reserveAnalysisCopy(copyBytes, usedByStems);
        reservedCopy = copyBytes;
      } catch (e) {
        return Promise.reject(e);
      }
      const runId = ++seq;
      return new Promise<StemBeatSlicerResult>((resolve, reject) => {
        active = { runId, resolve, reject };
        try {
          const channels = copyChannels(buffer);
          const req: AnalyzeRequest = { type: "analyze", runId, profileId, sampleRate: buffer.sampleRate, channels };
          w.postMessage(req, channels.map((c) => c.buffer));
        } catch (e) {
          fail(w, new AnalysisError("WORKER_MESSAGE_ERROR", e instanceof Error ? e.message : undefined));
        }
      });
    },
    cancel() {
      killWorker();
      settleActive(new AnalysisError("CANCELLED"));
    },
    dispose() {
      disposed = true;
      killWorker();
      settleActive(new AnalysisError("DISPOSED"));
    },
    hasWorker: () => worker !== null,
  };
}
