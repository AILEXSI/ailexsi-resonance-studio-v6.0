// In-process stand-in for the module Web Worker (tests only). It runs the same
// pure handler the real worker entry runs, but never silently: every message,
// transfer list and terminate() is recorded.
import { handleAnalysisRequest, type AnalyzeResponse, type LabPipeline } from "../../src/ui/beat-slicer-lab/analysisProtocol";
import type { CreateAnalysisWorker, WorkerLike } from "../../src/ui/beat-slicer-lab/analysisClient";

export type FakeMode = "auto" | "manual";

export class FakeWorker implements WorkerLike {
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onerror: ((e: { message?: string }) => void) | null = null;
  onmessageerror: ((e: unknown) => void) | null = null;
  terminated = false;
  posted: { message: unknown; transfer: Transferable[] | undefined }[] = [];
  /** Requests received but not answered yet (manual mode). */
  pending: unknown[] = [];
  postThrows: Error | null = null;

  constructor(
    readonly mode: FakeMode,
    private readonly pipeline?: LabPipeline,
  ) {}

  postMessage(message: unknown, transfer?: Transferable[]): void {
    if (this.postThrows) throw this.postThrows;
    this.posted.push({ message, transfer });
    if (this.terminated) return;
    if (this.mode === "auto") {
      setTimeout(() => {
        if (this.terminated) return;
        this.answer(handleAnalysisRequest(message, this.pipeline));
      }, 0);
    } else {
      this.pending.push(message);
    }
  }

  /** Deliver a response the way a real worker would (ignored after terminate()). */
  answer(response: unknown): void {
    if (this.terminated) return;
    this.onmessage?.({ data: response });
  }

  /** Answer the oldest pending request with the real pure handler. */
  answerPending(): void {
    const req = this.pending.shift();
    if (req !== undefined) this.answer(handleAnalysisRequest(req, this.pipeline));
  }

  terminate(): void {
    this.terminated = true;
  }
}

export interface FakeWorkerFactory {
  factory: CreateAnalysisWorker;
  workers: FakeWorker[];
}

export function fakeWorkerFactory(mode: FakeMode = "auto", pipeline?: LabPipeline): FakeWorkerFactory {
  const workers: FakeWorker[] = [];
  return {
    workers,
    factory: () => {
      const w = new FakeWorker(mode, pipeline);
      workers.push(w);
      return w;
    },
  };
}

export type { AnalyzeResponse };
