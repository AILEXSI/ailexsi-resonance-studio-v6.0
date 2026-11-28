import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../../src/app/App";
import { BeatSlicerLab } from "../../src/ui/beat-slicer-lab/BeatSlicerLab";
import { formatTime, runLabPipeline } from "../../src/ui/beat-slicer-lab/labModel";
import type { LabAudioContext } from "../../src/ui/beat-slicer-lab/labAudio";
import { labKickBuffer } from "./beat-slicer-lab-signal";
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

describe("BeatSlicerLab component", () => {
  let host: HTMLDivElement | undefined;
  let root: Root | undefined;

  afterEach(() => {
    act(() => root?.unmount());
    host?.remove();
    host = undefined;
    root = undefined;
  });

  it("drums required, analysis, markers, bar 1, scene list, shift, clicks, profile switch", async () => {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    const decode = vi.fn(async () => kick);
    const audio = fakeAudio();
    const onClose = vi.fn();
    await act(async () => {
      root!.render(<BeatSlicerLab open onClose={onClose} decode={decode} audioContextFactory={() => audio.ctx} />);
    });
    const q = <T extends Element>(sel: string) => host!.querySelector<T>(sel);
    const qa = (sel: string) => host!.querySelectorAll(sel);

    expect(q('[data-testid="beat-lab-validation"]')?.getAttribute("data-code")).toBe("NO_STEMS");

    await act(async () => setFiles(q<HTMLInputElement>('[data-testid="beat-lab-input"]')!, ["Song (Bass).wav", "loop.wav"]));
    await flush();
    expect(decode).toHaveBeenCalledTimes(2);
    expect(qa('[data-testid="beat-lab-stem"]').length).toBe(2);
    expect(q('[data-testid="beat-lab-validation"]')?.getAttribute("data-code")).toBe("NO_DRUMS");
    expect(q('[data-testid="beat-lab-validation"]')?.textContent).toContain("Drums Stem fehlt");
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

  it("toolbar button opens the lab, Escape closes it, editor keys are blocked while open", async () => {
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
    expect(host.querySelector('[data-testid="beat-lab"]')).toBeTruthy();
    expect(host.querySelector('[data-testid="shortcuts"]')).toBeNull();
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "?", bubbles: true }));
    });
    expect(host.querySelector('[data-testid="shortcuts"]')).toBeNull();
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(host.querySelector('[data-testid="beat-lab"]')).toBeNull();
    // Control: with the lab closed the same key opens the shortcuts again.
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "?", bubbles: true }));
    });
    expect(host.querySelector('[data-testid="shortcuts"]')).toBeTruthy();
  });
});
