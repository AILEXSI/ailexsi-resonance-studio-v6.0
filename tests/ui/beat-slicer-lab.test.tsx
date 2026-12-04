import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../../src/app/App";
import { BeatSlicerLab } from "../../src/ui/beat-slicer-lab/BeatSlicerLab";
import {
  DECODED_BUDGET_MESSAGE,
  MAX_DURATION_SEC,
  MAX_DECODED_BYTES_TOTAL,
  MAX_STEM_FILE_BYTES,
  STEM_FILE_TOO_LARGE_MESSAGE,
  STEM_TOO_LONG_MESSAGE,
  STEM_TOO_MANY_MESSAGE,
  deriveSectionsAndPlan,
  formatTime,
  runLabPipeline,
} from "../../src/ui/beat-slicer-lab/labModel";
import type { LabAudioContext } from "../../src/ui/beat-slicer-lab/labAudio";
import { labKickBuffer } from "./beat-slicer-lab-signal";
import { fakeWorkerFactory } from "./beat-slicer-lab-fake-worker";
import "../../src/styles.css";

const kick = labKickBuffer(120, 24, 0.5);
const wan = runLabPipeline(kick, "wan-2.1");
const ltx = runLabPipeline(kick, "ltx-video");

interface FakeSource {
  buffer: unknown;
  startedAt: number | null;
  offset: number | null;
  stopped: boolean;
}

function fakeAudio() {
  const sources: FakeSource[] = [];
  const ctx = {
    currentTime: 100,
    sampleRate: 48000,
    destination: {} as AudioNode,
    createBuffer(channels: number, length: number, sampleRate: number) {
      const data = Array.from({ length: channels }, () => new Float32Array(length));
      return { numberOfChannels: channels, length, sampleRate, getChannelData: (c: number) => data[c] } as unknown as AudioBuffer;
    },
    createBufferSource() {
      const s: FakeSource = { buffer: null, startedAt: null, offset: null, stopped: false };
      sources.push(s);
      return {
        set buffer(b: unknown) {
          s.buffer = b;
        },
        get buffer() {
          return s.buffer;
        },
        connect() {},
        disconnect() {},
        start(when: number, offset?: number) {
          s.startedAt = when;
          s.offset = offset ?? null;
        },
        stop() {
          s.stopped = true;
        },
      } as unknown as AudioBufferSourceNode;
    },
    createGain() {
      return { gain: { value: 1 }, connect() {} } as unknown as GainNode;
    },
    resume: async () => {},
    close: async () => {},
  } satisfies LabAudioContext;
  return { ctx, sources };
}

async function flush(): Promise<void> {
  for (let i = 0; i < 4; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

function setFiles(input: HTMLInputElement, names: string[]): void {
  const files = names.map((n) => new File([new Uint8Array(4)], n, { type: "audio/wav" }));
  Object.defineProperty(input, "files", { configurable: true, value: files });
  input.dispatchEvent(new Event("change", { bubbles: true }));
}

function setSelect(sel: HTMLSelectElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!;
  setter.call(sel, value);
  sel.dispatchEvent(new Event("change", { bubbles: true }));
}

function fileWithSize(name: string, size: number): File {
  const f = new File([new Uint8Array(4)], name, { type: "audio/wav" });
  Object.defineProperty(f, "size", { configurable: true, value: size });
  return f;
}

function setInputFiles(input: HTMLInputElement, files: File[]): void {
  Object.defineProperty(input, "files", { configurable: true, value: files });
  input.dispatchEvent(new Event("change", { bubbles: true }));
}

async function waitFor(predicate: () => boolean, steps = 40): Promise<void> {
  for (let i = 0; i < steps; i++) {
    if (predicate()) return;
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
  throw new Error("timed out waiting for condition");
}

function press(key: string, opts: KeyboardEventInit = {}): void {
  document.body.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...opts }));
}

function playButton(host: HTMLElement): HTMLButtonElement | undefined {
  return [...host.querySelectorAll<HTMLButtonElement>('[data-testid="transport"] button')].find((b) => b.textContent?.trim() === "Play");
}

function markerFlags(host: HTMLElement): number {
  return host.querySelectorAll(".marker-flag").length;
}

const longBuffer = {
  sampleRate: 1000,
  numberOfChannels: 1,
  length: 1000 * (MAX_DURATION_SEC + 1),
  duration: MAX_DURATION_SEC + 1,
  getChannelData: () => new Float32Array(1),
};

describe("BeatSlicerLab component", () => {
  let host: HTMLDivElement | undefined;
  let root: Root | undefined;

  afterEach(() => {
    act(() => root?.unmount());
    host?.remove();
    host = undefined;
    root = undefined;
  });

  it("source required (song or drums), analysis, markers, bar 1, scene list, shift, clicks, profile switch", async () => {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    const decode = vi.fn(async () => kick);
    const audio = fakeAudio();
    const onClose = vi.fn();
    const workers = fakeWorkerFactory("auto");
    await act(async () => {
      root!.render(<BeatSlicerLab open onClose={onClose} decode={decode} audioContextFactory={() => audio.ctx} createWorker={workers.factory} />);
    });
    const q = <T extends Element>(sel: string) => host!.querySelector<T>(sel);
    const qa = (sel: string) => host!.querySelectorAll(sel);

    expect(q('[data-testid="beat-lab-validation"]')?.getAttribute("data-code")).toBe("NO_STEMS");

    await act(async () => setFiles(q<HTMLInputElement>('[data-testid="beat-lab-input"]')!, ["Song (Bass).wav", "Song (Synth).wav"]));
    await flush();
    expect(decode).toHaveBeenCalledTimes(2);
    expect(qa('[data-testid="beat-lab-stem"]').length).toBe(2);
    expect(q('[data-testid="beat-lab-validation"]')?.getAttribute("data-code")).toBe("NO_SOURCE");
    expect(q('[data-testid="beat-lab-validation"]')?.textContent).toContain("Kein Song und kein Drums Stem");
    expect(q<HTMLButtonElement>('[data-testid="beat-lab-analyze"]')!.disabled).toBe(true);

    const roles = qa('[data-testid="beat-lab-role"]') as NodeListOf<HTMLSelectElement>;
    await act(async () => setSelect(roles[1], "drums"));
    expect(q('[data-testid="beat-lab-validation"]')?.getAttribute("data-code")).toBe("OK");

    await act(async () => q<HTMLButtonElement>('[data-testid="beat-lab-analyze"]')!.click());
    await flush();

    expect(q('[data-testid="beat-lab-bpm"]')?.textContent).toBe(`BPM ${wan.bpm!.toFixed(2)}`);
    expect(qa('[data-testid="beat-lab-scene-row"]').length).toBe(wan.scenes.length);
    expect(qa('[data-testid="beat-lab-cut"]').length).toBe(wan.scenes.length - 1);
    expect(qa('[data-testid="beat-lab-downbeat"]').length).toBe(wan.downbeats.length);
    expect(qa('[data-testid="beat-lab-beat"]').length).toBe(wan.beats.length - wan.downbeats.length);
    expect(q('[data-testid="beat-lab-bar1"]')?.textContent).toBe("Takt 1");

    // Row click jumps the playhead (transient).
    const row = (i: number) => qa('[data-testid="beat-lab-scene-row"]')[i] as HTMLTableRowElement;
    await act(async () => row(2).click());
    const playheadText = () => q('[data-testid="beat-lab-playhead"]')!.textContent!;
    expect(playheadText().startsWith(formatTime(wan.scenes[2].startTime))).toBe(true);

    // Bass body: +54 ms on the jump target, analysis values in the table unchanged.
    await act(async () => q<HTMLInputElement>('[data-testid="beat-lab-mode-bass"]')!.click());
    await act(async () => row(2).click());
    expect(playheadText().startsWith(formatTime(wan.scenes[2].startTime + 0.054))).toBe(true);
    expect(row(2).children[1].textContent).toBe(formatTime(wan.scenes[2].startTime));

    // New default: downbeat click on, cut click off. Switch to cut clicks only for this check.
    expect(q<HTMLInputElement>('[data-testid="beat-lab-click-cuts"]')!.checked).toBe(false);
    expect(q<HTMLInputElement>('[data-testid="beat-lab-click-downbeats"]')!.checked).toBe(true);
    await act(async () => q<HTMLInputElement>('[data-testid="beat-lab-click-downbeats"]')!.click());
    await act(async () => q<HTMLInputElement>('[data-testid="beat-lab-click-cuts"]')!.click());
    // Playback from scene 3 with cut clicks only: 1 stem source + one click per later cut.
    await act(async () => q<HTMLInputElement>('[data-testid="beat-lab-mode-transient"]')!.click());
    await act(async () => row(2).click());
    await act(async () => q<HTMLButtonElement>('[data-testid="beat-lab-play"]')!.click());
    expect(q('[data-testid="beat-lab-play"]')?.textContent).toBe("Stopp");
    const laterCuts = wan.scenes.filter((s) => s.index > 0 && s.startTime >= wan.scenes[2].startTime - 1e-9).length;
    expect(audio.sources.length).toBe(1 + laterCuts);
    const stemSrc = audio.sources[0];
    expect(stemSrc.offset).toBeCloseTo(wan.scenes[2].startTime, 9);
    const firstClick = audio.sources[1];
    expect(firstClick.startedAt! - stemSrc.startedAt!).toBeCloseTo(0, 9);
    await act(async () => q<HTMLButtonElement>('[data-testid="beat-lab-play"]')!.click());
    expect(audio.sources.every((s) => s.stopped)).toBe(true);
    expect(q('[data-testid="beat-lab-play"]')?.textContent).toBe("Abspielen");

    // Profile switch re-plans scenes.
    await act(async () => setSelect(q<HTMLSelectElement>('[data-testid="beat-lab-profile"]')!, "ltx-video"));
    await flush();
    expect(qa('[data-testid="beat-lab-scene-row"]').length).toBe(ltx.scenes.length);
    expect(q('[data-testid="beat-lab-stats"]')?.textContent).toContain("24 fps");

    await act(async () => q<HTMLButtonElement>('[data-testid="beat-lab-close"]')!.click());
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("rejects too large, too long and too many stems without decoding extras", async () => {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    const decode = vi.fn(async (file: File) => {
      if (file.name.startsWith("long")) return longBuffer as typeof kick;
      return kick;
    });
    await act(async () => {
      root!.render(<BeatSlicerLab open decode={decode} />);
    });
    const input = host.querySelector<HTMLInputElement>('[data-testid="beat-lab-input"]')!;

    await act(async () => setInputFiles(input, [fileWithSize("huge.wav", MAX_STEM_FILE_BYTES + 1)]));
    await flush();
    expect(decode).not.toHaveBeenCalled();
    expect(host.querySelector('[data-testid="beat-lab-stem"]')?.textContent).toContain(STEM_FILE_TOO_LARGE_MESSAGE);

    await act(async () => setInputFiles(input, [fileWithSize("long.wav", 16)]));
    await flush();
    expect(decode).toHaveBeenCalledTimes(1);
    const longRow = [...host.querySelectorAll('[data-testid="beat-lab-stem"]')].find((r) => r.textContent?.includes("long.wav"));
    expect(longRow?.textContent).toContain(STEM_TOO_LONG_MESSAGE);
    expect(longRow?.textContent).not.toContain("Hz");

    decode.mockClear();
    const many = Array.from({ length: 9 }, (_, i) => fileWithSize(`ok-${i}.wav`, 16));
    await act(async () => setInputFiles(input, many));
    await flush();
    // previous 2 error stems, room = 6, overflow = 3, overflow rows appended
    expect(decode).toHaveBeenCalledTimes(6);
    expect(host.querySelector('[data-testid="beat-lab-stem-limit"]')?.textContent).toBe(STEM_TOO_MANY_MESSAGE);
    const rows = [...host.querySelectorAll('[data-testid="beat-lab-stem"]')];
    expect(rows.length).toBe(2 + 6 + 3);
    expect(rows.filter((r) => r.textContent?.includes(STEM_TOO_MANY_MESSAGE)).length).toBe(3);
  });

  it("clears a stale analysis when the drums stem changes from A to B", async () => {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    const decode = vi.fn(async () => kick);
    const workers = fakeWorkerFactory("auto");
    await act(async () => {
      root!.render(<BeatSlicerLab open decode={decode} createWorker={workers.factory} />);
    });
    const input = host.querySelector<HTMLInputElement>('[data-testid="beat-lab-input"]')!;
    await act(async () => setFiles(input, ["Song (Drums).wav", "Song (Bass).wav"]));
    await flush();
    await act(async () => host!.querySelector<HTMLButtonElement>('[data-testid="beat-lab-analyze"]')!.click());
    await flush();
    expect(host.querySelector('[data-testid="beat-lab-stats"]')).toBeTruthy();
    const roles = host.querySelectorAll<HTMLSelectElement>('[data-testid="beat-lab-role"]');
    expect(roles[0].value).toBe("drums");
    expect(roles[1].value).toBe("bass");
    await act(async () => setSelect(roles[1], "drums"));
    expect(roles[0].value).toBe("other");
    expect(roles[1].value).toBe("drums");
    expect(host.querySelector('[data-testid="beat-lab-stats"]')).toBeNull();
    expect(host.querySelector('[data-testid="beat-lab-validation"]')?.getAttribute("data-code")).toBe("OK");
  });

  async function openWithDrums(workers: ReturnType<typeof fakeWorkerFactory>) {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    const decode = vi.fn(async () => kick);
    await act(async () => {
      root!.render(<BeatSlicerLab open decode={decode} createWorker={workers.factory} />);
    });
    const input = host.querySelector<HTMLInputElement>('[data-testid="beat-lab-input"]')!;
    await act(async () => setFiles(input, ["Song (Drums).wav", "Song (Bass).wav"]));
    await flush();
    return host;
  }
  const q1 = (h: HTMLElement, id: string) => h.querySelector<HTMLElement>(`[data-testid="${id}"]`);

  it("analysis runs in the worker: UI stays usable, result appears only after the worker answers", async () => {
    const workers = fakeWorkerFactory("manual");
    const h = await openWithDrums(workers);
    await act(async () => q1(h, "beat-lab-analyze")!.click());
    expect(workers.workers).toHaveLength(1);
    expect(q1(h, "beat-lab-analyzing-note")?.textContent).toContain("Hintergrund");
    expect(q1(h, "beat-lab-analyze")?.textContent).toBe("Analyse laeuft ...");
    expect(q1(h, "beat-lab-stats")).toBeNull();
    // Nothing was computed on this thread: the request is still pending in the worker.
    expect(workers.workers[0].pending).toHaveLength(1);
    await act(async () => workers.workers[0].answerPending());
    await flush();
    expect(q1(h, "beat-lab-bpm")?.textContent).toBe(`BPM ${wan.bpm!.toFixed(2)}`);
    expect(q1(h, "beat-lab-analyzing-note")).toBeNull();
  });

  it("stale run discard: a newer profile run supersedes the first, only the newer result is shown", async () => {
    const workers = fakeWorkerFactory("manual");
    const h = await openWithDrums(workers);
    await act(async () => q1(h, "beat-lab-analyze")!.click());
    const w0 = workers.workers[0];
    await act(async () => setSelect(q1(h, "beat-lab-profile") as HTMLSelectElement, "ltx-video"));
    expect(w0.terminated).toBe(true);
    expect(workers.workers).toHaveLength(2);
    await act(async () => w0.answer({ type: "result", runId: 1, result: wan }));
    expect(q1(h, "beat-lab-stats")).toBeNull();
    await act(async () => workers.workers[1].answerPending());
    await flush();
    expect(h.querySelectorAll('[data-testid="beat-lab-scene-row"]').length).toBe(ltx.scenes.length);
    expect(q1(h, "beat-lab-stats")?.textContent).toContain("24 fps");
  });

  it("drums change during analysis cancels the run and never shows its result", async () => {
    const workers = fakeWorkerFactory("manual");
    const h = await openWithDrums(workers);
    await act(async () => q1(h, "beat-lab-analyze")!.click());
    const roles = h.querySelectorAll<HTMLSelectElement>('[data-testid="beat-lab-role"]');
    await act(async () => setSelect(roles[1], "drums"));
    expect(workers.workers[0].terminated).toBe(true);
    expect(q1(h, "beat-lab-analyzing-note")).toBeNull();
    await act(async () => workers.workers[0].answer({ type: "result", runId: 1, result: wan }));
    await flush();
    expect(q1(h, "beat-lab-stats")).toBeNull();
  });

  it("Abbrechen terminates the worker and clears the busy state", async () => {
    const workers = fakeWorkerFactory("manual");
    const h = await openWithDrums(workers);
    await act(async () => q1(h, "beat-lab-analyze")!.click());
    await act(async () => q1(h, "beat-lab-cancel")!.click());
    expect(workers.workers[0].terminated).toBe(true);
    expect(q1(h, "beat-lab-analyze")?.textContent).toBe("Analysieren");
    expect(q1(h, "beat-lab-error")).toBeNull();
    expect(q1(h, "beat-lab-stats")).toBeNull();
  });

  it("worker crash shows a typed German error and no partial result", async () => {
    const workers = fakeWorkerFactory("manual");
    const h = await openWithDrums(workers);
    await act(async () => q1(h, "beat-lab-analyze")!.click());
    await act(async () => workers.workers[0].onerror?.({ message: "boom" }));
    await flush();
    expect(q1(h, "beat-lab-error")?.textContent).toContain("Hintergrundanalyse ist abgestuerzt");
    expect(q1(h, "beat-lab-stats")).toBeNull();
    expect(q1(h, "beat-lab-analyze")?.textContent).toBe("Analysieren");
    expect(workers.workers[0].terminated).toBe(true);
  });

  it("worker error response is shown as a German error", async () => {
    const workers = fakeWorkerFactory("auto", () => {
      throw new Error("kaputt");
    });
    const h = await openWithDrums(workers);
    await act(async () => q1(h, "beat-lab-analyze")!.click());
    await flush();
    expect(q1(h, "beat-lab-error")?.textContent).toContain("Analyse fehlgeschlagen");
    expect(q1(h, "beat-lab-stats")).toBeNull();
  });

  it("without a Worker the lab shows an error and does not analyse on the main thread", async () => {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    const decode = vi.fn(async () => kick);
    await act(async () => {
      root!.render(<BeatSlicerLab open decode={decode} />);
    });
    await act(async () => setFiles(host!.querySelector<HTMLInputElement>('[data-testid="beat-lab-input"]')!, ["Song (Drums).wav"]));
    await flush();
    await act(async () => q1(host!, "beat-lab-analyze")!.click());
    await flush();
    expect(q1(host, "beat-lab-error")?.textContent).toContain("Hauptthread");
    expect(q1(host, "beat-lab-stats")).toBeNull();
  });

  it("closing the lab terminates the worker, also while an analysis is running", async () => {
    const workers = fakeWorkerFactory("manual");
    const h = await openWithDrums(workers);
    await act(async () => q1(h, "beat-lab-analyze")!.click());
    expect(workers.workers[0].terminated).toBe(false);
    act(() => root!.unmount());
    root = undefined;
    expect(workers.workers[0].terminated).toBe(true);
  });

  it("R2: the stem that would exceed the 1.5 GB total decoded budget is rejected, earlier stems stay, freeing space allows a new one", async () => {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    // Fake 880 MB buffers (110M frames x 2 ch x 4 B at 192 kHz = 573 s). Nothing is allocated.
    const big = {
      sampleRate: 192000,
      numberOfChannels: 2,
      length: 110_000_000,
      duration: 110_000_000 / 192000,
      getChannelData: () => new Float32Array(1),
    };
    const seen: (number | undefined)[] = [];
    const decode = vi.fn(async (_f: File, opts?: { remainingBytes?: number }) => {
      seen.push(opts?.remainingBytes);
      return big;
    });
    await act(async () => {
      root!.render(<BeatSlicerLab open decode={decode} />);
    });
    const input = host.querySelector<HTMLInputElement>('[data-testid="beat-lab-input"]')!;
    await act(async () => setInputFiles(input, [fileWithSize("a.wav", 16), fileWithSize("b.wav", 16)]));
    await flush();
    const row = (n: string) => [...host!.querySelectorAll('[data-testid="beat-lab-stem"]')].find((r) => r.textContent?.includes(n))!;
    expect(row("a.wav").textContent).toContain("192000 Hz");
    expect(row("b.wav").textContent).toContain(DECODED_BUDGET_MESSAGE);
    expect(seen[0]).toBe(MAX_DECODED_BYTES_TOTAL);
    expect(seen[1]).toBe(MAX_DECODED_BYTES_TOTAL - 880_000_000);
    // Free the first stem: the next import fits again.
    await act(async () => (row("a.wav").querySelector("button") as HTMLButtonElement).click());
    await act(async () => setInputFiles(input, [fileWithSize("c.wav", 16)]));
    await flush();
    expect(row("c.wav").textContent).toContain("192000 Hz");
  });

  it("R3: a stem removed while it waits in the decode queue is never decoded", async () => {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const names: string[] = [];
    const decode = vi.fn(async (f: File) => {
      names.push((f as unknown as { name: string }).name);
      if (names.length === 1) await gate;
      return kick;
    });
    await act(async () => {
      root!.render(<BeatSlicerLab open decode={decode} />);
    });
    const input = host.querySelector<HTMLInputElement>('[data-testid="beat-lab-input"]')!;
    await act(async () => setInputFiles(input, [fileWithSize("first.wav", 16), fileWithSize("second.wav", 16), fileWithSize("third.wav", 16)]));
    await flush();
    expect(names).toEqual(["first.wav"]);
    const row = (n: string) => [...host!.querySelectorAll('[data-testid="beat-lab-stem"]')].find((r) => r.textContent?.includes(n))!;
    await act(async () => (row("second.wav").querySelector("button") as HTMLButtonElement).click());
    release();
    await flush();
    expect(names).toEqual(["first.wav", "third.wav"]);
    expect(host.textContent).not.toContain("second.wav");
    expect(row("third.wav").textContent).toContain("Hz");
  });

  describe("finished song without stems (full mix default)", () => {
    const longSong = labKickBuffer(120, 64, 0.5); // 32 bars, long enough for sections
    const longWan = runLabPipeline(longSong, "wan-2.1");

    async function open(decodeImpl: () => Promise<unknown>) {
      host = document.createElement("div");
      document.body.appendChild(host);
      root = createRoot(host);
      const workers = fakeWorkerFactory("auto");
      const decode = vi.fn(decodeImpl);
      await act(async () => {
        root!.render(<BeatSlicerLab open decode={decode as never} createWorker={workers.factory} />);
      });
      return { h: host, decode, workers };
    }
    const byId = (h: HTMLElement, id: string) => h.querySelector<HTMLElement>(`[data-testid="${id}"]`);
    const all = (h: HTMLElement, id: string) => h.querySelectorAll<HTMLElement>(`[data-testid="${id}"]`);

    it("a single MP3 is enough: role song, Analyze enabled, BPM, sections, Frame Engine scene count, no drums needed", async () => {
      const { h, workers } = await open(async () => longSong);
      expect(h.textContent).toContain("Song oder Stems importieren");
      expect(byId(h, "beat-lab-input")!.getAttribute("accept")).toContain(".mp3");
      await act(async () => setFiles(byId(h, "beat-lab-input") as HTMLInputElement, ["PERCEPTION II.mp3"]));
      await flush();
      expect((byId(h, "beat-lab-role") as HTMLSelectElement).value).toBe("mix");
      expect(byId(h, "beat-lab-validation")!.getAttribute("data-code")).toBe("OK");
      expect((byId(h, "beat-lab-analyze") as HTMLButtonElement).disabled).toBe(false);
      await act(async () => byId(h, "beat-lab-analyze")!.click());
      await flush();
      // The worker received exactly the song buffer.
      expect(workers.workers.length).toBe(1);
      expect(byId(h, "beat-lab-bpm")!.textContent).toBe(`BPM ${longWan.bpm!.toFixed(2)}`);
      expect(byId(h, "beat-lab-source")!.getAttribute("data-kind")).toBe("mix");
      expect(byId(h, "beat-lab-source")!.textContent).toContain("ohne Stems");
      expect(all(h, "beat-lab-scene-row").length).toBe(longWan.scenes.length);
      const rows = all(h, "beat-lab-section-row");
      expect(rows.length).toBeGreaterThanOrEqual(1);
      for (const r of rows) expect(["intro", "buildup", "breakdown", "drop", "outro", "unknown"]).toContain(r.getAttribute("data-label"));
      expect(byId(h, "beat-lab-sections")!.textContent).toContain("Konfidenz");
      expect(byId(h, "beat-lab-sections-warnings")!.textContent).toContain("MIX_ONLY");
      expect(byId(h, "beat-lab-frame-scenes")!.textContent).toBe(`Frame Engine Plan: ${longWan.scenes.length} Szenen bei 24 fps`);
      expect(byId(h, "beat-lab-sections-note")).toBeNull();
    });

    it("drums preferred: song plus drums stem analyses the drums stem and says so", async () => {
      const { h } = await open(async () => longSong);
      await act(async () => setFiles(byId(h, "beat-lab-input") as HTMLInputElement, ["PERCEPTION II.mp3", "PERCEPTION II (Drums).wav"]));
      await flush();
      const roles = all(h, "beat-lab-role") as unknown as NodeListOf<HTMLSelectElement>;
      expect(roles[0].value).toBe("mix");
      expect(roles[1].value).toBe("drums");
      expect(byId(h, "beat-lab-validation")!.textContent).toContain("Drums Stem");
      await act(async () => byId(h, "beat-lab-analyze")!.click());
      await flush();
      expect(byId(h, "beat-lab-source")!.getAttribute("data-kind")).toBe("drums");
      expect(byId(h, "beat-lab-sections-warnings")!.textContent).not.toContain("MIX_ONLY");
      expect(byId(h, "beat-lab-sections-warnings")!.textContent).toContain("DRUMS_ONLY");
    });

    it("a second unmatched file becomes Sonstiges, setting a role to song demotes the previous song", async () => {
      const { h } = await open(async () => longSong);
      await act(async () => setFiles(byId(h, "beat-lab-input") as HTMLInputElement, ["First Song.mp3", "Second Song.mp3"]));
      await flush();
      const roles = () => all(h, "beat-lab-role") as unknown as NodeListOf<HTMLSelectElement>;
      expect(roles()[0].value).toBe("mix");
      expect(roles()[1].value).toBe("other");
      expect(byId(h, "beat-lab-validation")!.getAttribute("data-code")).toBe("OK");
      await act(async () => setSelect(roles()[1], "mix"));
      expect(roles()[0].value).toBe("other");
      expect(roles()[1].value).toBe("mix");
      expect(byId(h, "beat-lab-validation")!.getAttribute("data-code")).toBe("OK");
    });

    it("a piece too short for sections still shows the analysis and the plan, with a German note", async () => {
      const { h } = await open(async () => kick);
      await act(async () => setFiles(byId(h, "beat-lab-input") as HTMLInputElement, ["kurz.wav"]));
      await flush();
      await act(async () => byId(h, "beat-lab-analyze")!.click());
      await flush();
      expect(byId(h, "beat-lab-bpm")).toBeTruthy();
      expect(all(h, "beat-lab-section-row").length).toBe(0);
      expect(byId(h, "beat-lab-sections-note")!.textContent).toContain("Keine Abschnitte");
      expect(byId(h, "beat-lab-frame-scenes")!.textContent).toBe(`Frame Engine Plan: ${wan.scenes.length} Szenen bei 24 fps`);
    });

    it("adding a drums stem after the song analysis drops the shown result (source changed)", async () => {
      const { h } = await open(async () => longSong);
      await act(async () => setFiles(byId(h, "beat-lab-input") as HTMLInputElement, ["PERCEPTION II.mp3"]));
      await flush();
      await act(async () => byId(h, "beat-lab-analyze")!.click());
      await flush();
      expect(byId(h, "beat-lab-stats")).toBeTruthy();
      await act(async () => setFiles(byId(h, "beat-lab-input") as HTMLInputElement, ["PERCEPTION II (Drums).wav"]));
      await flush();
      expect(byId(h, "beat-lab-stats")).toBeNull();
      expect(byId(h, "beat-lab-sections-block")).toBeNull();
      expect(byId(h, "beat-lab-validation")!.getAttribute("data-code")).toBe("OK");
    });

    it("does not derive sections from a stale result after a role switch or after importing drums", async () => {
      const songBuf = labKickBuffer(120, 64, 0.5);
      const drumsBuf = labKickBuffer(120, 80, 0.5);
      expect(Math.abs(songBuf.length / songBuf.sampleRate - drumsBuf.length / drumsBuf.sampleRate)).toBeGreaterThan(1);
      const derive = vi.fn((result: Parameters<typeof deriveSectionsAndPlan>[0], source: Parameters<typeof deriveSectionsAndPlan>[1], used?: number) => {
        const bufDur = source.buffer.length / source.buffer.sampleRate;
        expect(Math.abs(result.duration - bufDur), `stale derive: result ${result.duration}s on buffer ${bufDur}s`).toBeLessThan(1e-6);
        return deriveSectionsAndPlan(result, source, used);
      });
      const mount = async () => {
        host = document.createElement("div");
        document.body.appendChild(host);
        root = createRoot(host);
        const workers = fakeWorkerFactory("auto");
        const decode = vi.fn(async (file: File) => (/drums/i.test(file.name) ? drumsBuf : songBuf));
        await act(async () => {
          root!.render(<BeatSlicerLab open decode={decode} createWorker={workers.factory} derive={derive} />);
        });
        return host;
      };
      const by = (h: HTMLElement, id: string) => h.querySelector<HTMLElement>(`[data-testid="${id}"]`);
      const all = (h: HTMLElement, id: string) => h.querySelectorAll<HTMLElement>(`[data-testid="${id}"]`);

      // Role switch: drums (80 s) is the source, then the drums role becomes other. Source is the 64 s song.
      const h1 = await mount();
      await act(async () => setFiles(by(h1, "beat-lab-input") as HTMLInputElement, ["PERCEPTION II.mp3", "PERCEPTION II (Drums).wav"]));
      await flush();
      await act(async () => by(h1, "beat-lab-analyze")!.click());
      await flush();
      expect(by(h1, "beat-lab-source")!.getAttribute("data-kind")).toBe("drums");
      expect(by(h1, "beat-lab-sections-block")).toBeTruthy();
      const afterDrums = derive.mock.calls.length;
      expect(afterDrums).toBeGreaterThan(0);
      const roles = all(h1, "beat-lab-role") as unknown as NodeListOf<HTMLSelectElement>;
      expect(roles[1].value).toBe("drums");
      await act(async () => setSelect(roles[1], "other"));
      expect(by(h1, "beat-lab-sections-block")).toBeNull();
      expect(by(h1, "beat-lab-stats")).toBeNull();
      expect(derive.mock.calls.length).toBe(afterDrums);
      expect(by(h1, "beat-lab-validation")!.getAttribute("data-code")).toBe("OK");

      await act(async () => root!.unmount());
      host?.remove();
      derive.mockClear();

      // Import: song (64 s) is analyzed, then a drums stem (80 s) is added.
      const h2 = await mount();
      await act(async () => setFiles(by(h2, "beat-lab-input") as HTMLInputElement, ["PERCEPTION II.mp3"]));
      await flush();
      await act(async () => by(h2, "beat-lab-analyze")!.click());
      await flush();
      expect(by(h2, "beat-lab-source")!.getAttribute("data-kind")).toBe("mix");
      const afterMix = derive.mock.calls.length;
      expect(afterMix).toBeGreaterThan(0);
      await act(async () => setFiles(by(h2, "beat-lab-input") as HTMLInputElement, ["PERCEPTION II (Drums).wav"]));
      await flush();
      expect(by(h2, "beat-lab-sections-block")).toBeNull();
      expect(by(h2, "beat-lab-stats")).toBeNull();
      expect(derive.mock.calls.length).toBe(afterMix);
      expect(by(h2, "beat-lab-validation")!.getAttribute("data-code")).toBe("OK");
    });
  });

  it("renders nothing when closed", async () => {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(<BeatSlicerLab open={false} />);
    });
    expect(host.querySelector('[data-testid="beat-lab"]')).toBeNull();
  });
});

describe("Beat-Slicer Lab entry in the Studio", () => {
  let host: HTMLDivElement | undefined;
  let root: Root | undefined;

  afterEach(() => {
    act(() => root?.unmount());
    host?.remove();
    host = undefined;
    root = undefined;
  });

  it("toolbar button opens the lab, editor keys are blocked while open and work when closed", async () => {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(<App />);
    });
    const btn = host.querySelector<HTMLButtonElement>('[data-testid="toolbar-beat-lab"]');
    expect(btn?.textContent?.trim()).toBe("Beat-Slicer Labor");
    expect(host.querySelector('[data-group="file"]')?.contains(btn)).toBe(false);
    expect(host.querySelector('[data-testid="beat-lab"]')).toBeNull();
    await act(async () => btn!.click());
    await waitFor(() => Boolean(host!.querySelector('[data-testid="beat-lab"]')));
    expect(host.querySelector('[data-testid="shortcuts"]')).toBeNull();

    const statusOf = () => host!.querySelector('[data-testid="status"]')?.textContent ?? "";
    const initialStatus = statusOf();
    expect(playButton(host!)?.disabled).toBe(false);
    expect(host.querySelector('[data-testid="project-dirty"]')).toBeNull();

    await act(async () => {
      press("?");
      press(" ");
      press("Delete");
      press("z", { ctrlKey: true });
      press("s");
      press("m");
    });
    expect(host.querySelector('[data-testid="shortcuts"]')).toBeNull();
    expect(host.querySelector('[data-testid="beat-lab"]')).toBeTruthy();
    expect(playButton(host!)?.disabled).toBe(false);
    expect(host.querySelector('[data-testid="project-dirty"]')).toBeNull();
    expect(markerFlags(host!)).toBe(0);
    expect(statusOf()).toBe(initialStatus);
    expect(statusOf()).not.toContain("Split");
    expect(statusOf()).not.toContain("No clip selected");

    // Escape must not reach window bubble listeners (Timeline overflow / VIS).
    let bubbleEscapes = 0;
    const onBubble = (e: KeyboardEvent) => {
      if (e.key === "Escape") bubbleEscapes += 1;
    };
    window.addEventListener("keydown", onBubble);
    try {
      await act(async () => press("Escape"));
      expect(host.querySelector('[data-testid="beat-lab"]')).toBeNull();
      expect(bubbleEscapes).toBe(0);
      expect(statusOf()).toBe(initialStatus);
      expect(host.querySelector('[data-testid="project-dirty"]')).toBeNull();

      await act(async () => press("s"));
      expect(statusOf()).toContain("Split rejected");
      expect(statusOf()).toContain("No selected clip under playhead");

      await act(async () => {
        (document.activeElement instanceof HTMLElement ? document.activeElement : null)?.blur();
        press("z", { ctrlKey: true });
      });
      expect(statusOf()).toContain("Nothing to undo");

      await act(async () => {
        (document.activeElement instanceof HTMLElement ? document.activeElement : null)?.blur();
        press("m");
      });
      expect(host.querySelector('[data-testid="project-dirty"]')).toBeTruthy();
      expect(markerFlags(host!)).toBe(1);

      await act(async () => {
        (document.activeElement instanceof HTMLElement ? document.activeElement : null)?.blur();
        press("Delete");
      });
      expect(markerFlags(host!)).toBe(0);
      expect(statusOf()).toContain("Marker deleted");

      await act(async () => press(" ", { code: "Space" }));
      expect(playButton(host!)?.disabled).toBe(true);

      await act(async () => press("?"));
      expect(host.querySelector('[data-testid="shortcuts"]')).toBeTruthy();

      await act(async () => press("Escape"));
      expect(bubbleEscapes).toBe(1);
    } finally {
      window.removeEventListener("keydown", onBubble);
    }
  });
});
