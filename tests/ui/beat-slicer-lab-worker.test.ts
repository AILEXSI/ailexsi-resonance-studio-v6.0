import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ANALYSIS_ERROR_MESSAGES,
  AnalysisError,
  handleAnalysisRequest,
  parseAnalyzeRequest,
  parseAnalyzeResponse,
  type AnalyzeErrorResponse,
  type AnalyzeResultResponse,
} from "../../src/ui/beat-slicer-lab/analysisProtocol";
import { copyChannels, createAnalysisClient, createAnalysisWorker } from "../../src/ui/beat-slicer-lab/analysisClient";
import { MAX_SAMPLE_RATE } from "../../src/ai-video/stemBeatSlicer";
import {
  ANALYSIS_COPY_BUDGET_MESSAGE,
  analysisCopyReservedBytes,
  clearAnalysisCopyReservation,
  decodedBytesOf,
  MAX_DECODED_BYTES_TOTAL,
  remainingDecodedBytes,
  runLabPipeline,
} from "../../src/ui/beat-slicer-lab/labModel";
import { fakeWorkerFactory } from "./beat-slicer-lab-fake-worker";
import { labKickBuffer } from "./beat-slicer-lab-signal";

const kick = labKickBuffer(120, 24, 0.5);
const direct = runLabPipeline(kick, "wan-2.1");
const directLtx = runLabPipeline(kick, "ltx-video");

function req(over: Record<string, unknown> = {}) {
  return {
    type: "analyze",
    runId: 7,
    profileId: "wan-2.1",
    sampleRate: kick.sampleRate,
    channels: [new Float32Array(kick.getChannelData(0))],
    ...over,
  };
}

afterEach(() => {
  clearAnalysisCopyReservation();
});

describe("worker protocol (pure handler)", () => {
  it("answers one request with the byte identical pipeline result and echoes the run id", () => {
    const r = handleAnalysisRequest(req()) as AnalyzeResultResponse;
    expect(r.type).toBe("result");
    expect(r.runId).toBe(7);
    expect(JSON.stringify(r.result)).toBe(JSON.stringify(direct));
    const l = handleAnalysisRequest(req({ profileId: "ltx-video", runId: 8 })) as AnalyzeResultResponse;
    expect(l.runId).toBe(8);
    expect(JSON.stringify(l.result)).toBe(JSON.stringify(directLtx));
  });

  it("multi channel input is mixed exactly like the main thread path", () => {
    const a = new Float32Array(kick.getChannelData(0));
    const b = new Float32Array(a.length);
    const stereo = {
      sampleRate: kick.sampleRate,
      numberOfChannels: 2,
      length: a.length,
      getChannelData: (c: number) => (c === 0 ? a : b),
    };
    const viaWorker = handleAnalysisRequest(req({ channels: [new Float32Array(a), new Float32Array(b)] })) as AnalyzeResultResponse;
    expect(JSON.stringify(viaWorker.result)).toBe(JSON.stringify(runLabPipeline(stereo, "wan-2.1")));
  });

  it("fails closed on malformed requests with BAD_REQUEST", () => {
    const bad: unknown[] = [
      null,
      "x",
      {},
      req({ type: "other" }),
      req({ runId: 1.5 }),
      req({ runId: "1" }),
      req({ profileId: "comfy-real" }),
      req({ profileId: 3 }),
      req({ sampleRate: 0 }),
      req({ sampleRate: Number.NaN }),
      req({ sampleRate: MAX_SAMPLE_RATE + 1 }),
      req({ channels: [new Float32Array(0)] }),
      req({ channels: [] }),
      req({ channels: "no" }),
      req({ channels: [new Float64Array(10)] }),
      req({ channels: [new Float32Array(10), new Float32Array(11)] }),
      req({ channels: Array.from({ length: 33 }, () => new Float32Array(1)) }),
    ];
    for (const b of bad) {
      expect(parseAnalyzeRequest(b)).toBeNull();
      const r = handleAnalysisRequest(b) as AnalyzeErrorResponse;
      expect(r.type).toBe("error");
      expect(r.code).toBe("BAD_REQUEST");
      expect(r.message).toBe(ANALYSIS_ERROR_MESSAGES.BAD_REQUEST);
    }
    expect((handleAnalysisRequest(req({ profileId: "x", runId: 42 })) as AnalyzeErrorResponse).runId).toBe(42);
  });

  it("N3: sampleRate above MAX_SAMPLE_RATE and length 0 are rejected, exact max and length 1 are accepted", () => {
    expect(parseAnalyzeRequest(req({ sampleRate: MAX_SAMPLE_RATE + 1 }))).toBeNull();
    expect(parseAnalyzeRequest(req({ channels: [new Float32Array(0)] }))).toBeNull();
    const atMax = parseAnalyzeRequest(req({ sampleRate: MAX_SAMPLE_RATE, channels: [new Float32Array(1)] }));
    expect(atMax).not.toBeNull();
    expect(atMax?.sampleRate).toBe(MAX_SAMPLE_RATE);
    expect(atMax?.channels[0].length).toBe(1);
    const one = parseAnalyzeRequest(req({ channels: [new Float32Array(1)] }));
    expect(one).not.toBeNull();
    expect(one?.channels[0].length).toBe(1);
  });

  it("a throwing pipeline becomes ANALYSIS_FAILED, never a partial result", () => {
    const r = handleAnalysisRequest(req(), () => {
      throw new Error("kaputt");
    }) as AnalyzeErrorResponse;
    expect(r.type).toBe("error");
    expect(r.code).toBe("ANALYSIS_FAILED");
    expect(r.runId).toBe(7);
    expect(r.message).toContain("kaputt");
    expect("result" in r).toBe(false);
  });

  it("validates worker responses (fail closed)", () => {
    expect(parseAnalyzeResponse({ type: "result", runId: 1, result: direct })?.type).toBe("result");
    expect(parseAnalyzeResponse({ type: "error", runId: 1, code: "ANALYSIS_FAILED", message: "m" })?.type).toBe("error");
    for (const bad of [
      null,
      42,
      {},
      { type: "result", runId: 1 },
      { type: "result", runId: 1, result: { status: "OK" } },
      { type: "result", runId: "1", result: direct },
      { type: "error", runId: 1, code: "NOPE", message: "m" },
      { type: "error", runId: 1, code: "BAD_REQUEST" },
      { type: "weird", runId: 1 },
    ]) {
      expect(parseAnalyzeResponse(bad)).toBeNull();
    }
  });
});

describe("analysis client", () => {
  it("copies channels once and transfers that copy (original untouched, no second copy)", async () => {
    const f = fakeWorkerFactory("auto");
    const client = createAnalysisClient(f.factory);
    const original = kick.getChannelData(0);
    const before = original.slice();
    const result = await client.run(kick, "wan-2.1");
    expect(JSON.stringify(result)).toBe(JSON.stringify(direct));
    expect(f.workers).toHaveLength(1);
    const posted = f.workers[0].posted[0];
    const msg = posted.message as { channels: Float32Array[]; runId: number; profileId: string };
    expect(msg.runId).toBe(1);
    expect(msg.profileId).toBe("wan-2.1");
    expect(posted.transfer).toHaveLength(msg.channels.length);
    expect(posted.transfer![0]).toBe(msg.channels[0].buffer);
    expect(msg.channels[0]).not.toBe(original);
    expect(msg.channels[0].buffer).not.toBe(original.buffer);
    expect(Array.from(original.subarray(0, 2000))).toEqual(Array.from(before.subarray(0, 2000)));
    const again = copyChannels(kick)[0];
    expect(again.length).toBe(original.length);
    expect(again.buffer).not.toBe(original.buffer);
    expect(again[1000]).toBe(original[1000]);
    client.dispose();
  });

  it("a newer run supersedes the active one: old run rejected CANCELLED, old worker terminated, old answer discarded", async () => {
    const f = fakeWorkerFactory("manual");
    const client = createAnalysisClient(f.factory);
    const first = client.run(kick, "wan-2.1");
    const firstOutcome = first.then(
      () => "resolved",
      (e: AnalysisError) => e.code,
    );
    const second = client.run(kick, "ltx-video");
    expect(await firstOutcome).toBe("CANCELLED");
    expect(f.workers).toHaveLength(2);
    expect(f.workers[0].terminated).toBe(true);
    expect(f.workers[1].terminated).toBe(false);
    // The terminated worker's late answer must not reach anyone.
    f.workers[0].answer({ type: "result", runId: 1, result: direct });
    f.workers[1].answerPending();
    const r = await second;
    expect(JSON.stringify(r)).toBe(JSON.stringify(directLtx));
    client.dispose();
  });

  it("an answer with a foreign run id on the live worker is ignored", async () => {
    const f = fakeWorkerFactory("manual");
    const client = createAnalysisClient(f.factory);
    const p = client.run(kick, "wan-2.1");
    let settled = false;
    void p.then(() => (settled = true));
    f.workers[0].answer({ type: "result", runId: 99, result: directLtx });
    await Promise.resolve();
    expect(settled).toBe(false);
    f.workers[0].answerPending();
    expect(JSON.stringify(await p)).toBe(JSON.stringify(direct));
    client.dispose();
  });

  it("worker error event: typed German CRASHED error, worker terminated, next run gets a fresh worker", async () => {
    const f = fakeWorkerFactory("manual");
    const client = createAnalysisClient(f.factory);
    const p = client.run(kick, "wan-2.1");
    f.workers[0].onerror?.({ message: "out of memory" });
    await expect(p).rejects.toMatchObject({ name: "AnalysisError", code: "WORKER_CRASHED" });
    await p.catch((e: Error) => {
      expect(e.message).toContain(ANALYSIS_ERROR_MESSAGES.WORKER_CRASHED);
      expect(e.message).toContain("out of memory");
    });
    expect(f.workers[0].terminated).toBe(true);
    expect(client.hasWorker()).toBe(false);
    const p2 = client.run(kick, "wan-2.1");
    expect(f.workers).toHaveLength(2);
    f.workers[1].answerPending();
    expect((await p2).status).toBe("OK");
    client.dispose();
  });

  it("error response, bad response and messageerror all reject typed with no partial result", async () => {
    const f = fakeWorkerFactory("manual");
    const client = createAnalysisClient(f.factory);

    const p1 = client.run(kick, "wan-2.1");
    f.workers[0].answer({ type: "error", runId: 1, code: "ANALYSIS_FAILED", message: "x" });
    await expect(p1).rejects.toMatchObject({ code: "ANALYSIS_FAILED" });
    expect(client.hasWorker()).toBe(true);

    const p2 = client.run(kick, "wan-2.1");
    f.workers[0].answer({ type: "result", runId: 2, result: { status: "OK" } });
    await expect(p2).rejects.toMatchObject({ code: "BAD_RESPONSE" });
    expect(f.workers[0].terminated).toBe(true);

    const p3 = client.run(kick, "wan-2.1");
    f.workers[1].onmessageerror?.({});
    await expect(p3).rejects.toMatchObject({ code: "WORKER_MESSAGE_ERROR" });
    expect(f.workers[1].terminated).toBe(true);
    client.dispose();
  });

  it("postMessage failure rejects with WORKER_MESSAGE_ERROR", async () => {
    const f = fakeWorkerFactory("manual");
    const client = createAnalysisClient(() => {
      const w = f.factory() as ReturnType<typeof f.factory> & { postThrows: Error | null };
      (w as unknown as { postThrows: Error }).postThrows = new Error("clone failed");
      return w;
    });
    await expect(client.run(kick, "wan-2.1")).rejects.toMatchObject({ code: "WORKER_MESSAGE_ERROR" });
    expect(f.workers[0].terminated).toBe(true);
  });

  it("no Worker: typed WORKER_UNAVAILABLE and never a main thread fallback", async () => {
    const pipeline = vi.fn();
    expect(typeof Worker).toBe("undefined");
    expect(() => createAnalysisWorker()).toThrow(AnalysisError);
    const client = createAnalysisClient();
    await expect(client.run(kick, "wan-2.1")).rejects.toMatchObject({ code: "WORKER_UNAVAILABLE" });
    const thrower = createAnalysisClient(() => {
      throw new Error("blocked");
    });
    const err = await thrower.run(kick, "wan-2.1").catch((e: AnalysisError) => e);
    expect(err).toBeInstanceOf(AnalysisError);
    expect((err as AnalysisError).code).toBe("WORKER_UNAVAILABLE");
    expect((err as AnalysisError).message).toContain("Hauptthread");
    expect(pipeline).not.toHaveBeenCalled();
  });

  it("cancel terminates the worker and rejects CANCELLED; dispose terminates and refuses further runs", async () => {
    const f = fakeWorkerFactory("manual");
    const client = createAnalysisClient(f.factory);
    const p = client.run(kick, "wan-2.1");
    client.cancel();
    await expect(p).rejects.toMatchObject({ code: "CANCELLED" });
    expect(f.workers[0].terminated).toBe(true);
    expect(client.hasWorker()).toBe(false);

    const p2 = client.run(kick, "wan-2.1");
    client.dispose();
    await expect(p2).rejects.toMatchObject({ code: "DISPOSED" });
    expect(f.workers[1].terminated).toBe(true);
    await expect(client.run(kick, "wan-2.1")).rejects.toMatchObject({ code: "DISPOSED" });
    expect(f.workers).toHaveLength(2);
  });
});

describe("N2 analysis copy budget", () => {
  it("reserves the drums copy before getChannelData and rejects without copying when it would not fit", async () => {
    let copies = 0;
    const buf = {
      sampleRate: 48000,
      numberOfChannels: 1,
      length: 100,
      getChannelData: () => {
        copies += 1;
        return new Float32Array(100);
      },
    };
    const { factory } = fakeWorkerFactory("manual");
    const client = createAnalysisClient(factory);
    await expect(client.run(buf, "wan-2.1", MAX_DECODED_BYTES_TOTAL)).rejects.toThrow(ANALYSIS_COPY_BUDGET_MESSAGE);
    expect(copies).toBe(0);
    expect(analysisCopyReservedBytes()).toBe(0);
    expect(client.hasWorker()).toBe(true);
  });

  it("holds the reservation until the run finishes, then releases it", async () => {
    const { factory, workers } = fakeWorkerFactory("manual");
    const client = createAnalysisClient(factory);
    const used = 1000;
    const copyBytes = decodedBytesOf(kick);
    const p = client.run(kick, "wan-2.1", used);
    expect(analysisCopyReservedBytes()).toBe(copyBytes);
    expect(remainingDecodedBytes([])).toBe(MAX_DECODED_BYTES_TOTAL - copyBytes);
    workers[0].answerPending();
    await expect(p).resolves.toBeTruthy();
    expect(analysisCopyReservedBytes()).toBe(0);
    expect(remainingDecodedBytes([])).toBe(MAX_DECODED_BYTES_TOTAL);
  });

  it("releases the reservation on cancel and on dispose", async () => {
    const { factory } = fakeWorkerFactory("manual");
    const client = createAnalysisClient(factory);
    const p = client.run(kick, "wan-2.1", 0);
    expect(analysisCopyReservedBytes()).toBe(decodedBytesOf(kick));
    client.cancel();
    await expect(p).rejects.toMatchObject({ code: "CANCELLED" });
    expect(analysisCopyReservedBytes()).toBe(0);

    const p2 = client.run(kick, "wan-2.1", 0);
    expect(analysisCopyReservedBytes()).toBe(decodedBytesOf(kick));
    client.dispose();
    await expect(p2).rejects.toMatchObject({ code: "DISPOSED" });
    expect(analysisCopyReservedBytes()).toBe(0);
  });

  it("a superseding run releases the old reservation before reserving the new one", async () => {
    const { factory, workers } = fakeWorkerFactory("manual");
    const client = createAnalysisClient(factory);
    const first = client.run(kick, "wan-2.1", 0);
    expect(analysisCopyReservedBytes()).toBe(decodedBytesOf(kick));
    const second = client.run(kick, "ltx-video", 0);
    await expect(first).rejects.toMatchObject({ code: "CANCELLED" });
    expect(analysisCopyReservedBytes()).toBe(decodedBytesOf(kick));
    workers[1].answerPending();
    await expect(second).resolves.toBeTruthy();
    expect(analysisCopyReservedBytes()).toBe(0);
  });
});
