/**
 * Beat-Slicer Lab: module Web Worker entry. Runs the StemBeatSlicer for one
 * request at a time off the main thread. All logic is in analysisProtocol.ts.
 */

import { handleAnalysisRequest } from "./analysisProtocol.ts";

interface WorkerScope {
  onmessage: ((e: { data: unknown }) => void) | null;
  postMessage(message: unknown): void;
}

const scope = self as unknown as WorkerScope;

scope.onmessage = (e) => {
  scope.postMessage(handleAnalysisRequest(e.data));
};
