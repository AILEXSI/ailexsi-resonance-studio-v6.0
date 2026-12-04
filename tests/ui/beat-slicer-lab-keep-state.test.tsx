import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../../src/app/App";
import { BeatSlicerLab } from "../../src/ui/beat-slicer-lab/BeatSlicerLab";
import { labKickBuffer } from "./beat-slicer-lab-signal";
import { fakeWorkerFactory } from "./beat-slicer-lab-fake-worker";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const kick = labKickBuffer(120, 24, 0.5);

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

async function waitFor(predicate: () => boolean, steps = 60): Promise<void> {
  for (let i = 0; i < steps; i++) {
    if (predicate()) return;
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
  }
  throw new Error("timed out");
}

describe("C: the lab keeps song, analysis and settings after closing", () => {
  let host: HTMLDivElement | undefined;
  let root: Root | undefined;
  afterEach(() => {
    act(() => root?.unmount());
    host?.remove();
    host = undefined;
    root = undefined;
  });

  it("component: open=false hides the lab but keeps stems, analysis and click settings", async () => {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    const decode = vi.fn(async () => kick);
    const workers = fakeWorkerFactory("auto");
    const render = (open: boolean) =>
      act(async () => {
        root!.render(<BeatSlicerLab open={open} decode={decode} createWorker={workers.factory} />);
      });
    const q = <T extends Element>(sel: string) => host!.querySelector<T>(sel);
    await render(true);
    await act(async () => setFiles(q<HTMLInputElement>('[data-testid="beat-lab-input"]')!, ["song.wav"]));
    await flush();
    await act(async () => q<HTMLButtonElement>('[data-testid="beat-lab-analyze"]')!.click());
    await flush();
    const bpm = q('[data-testid="beat-lab-bpm"]')?.textContent;
    expect(bpm).toMatch(/^BPM /);
    await act(async () => q<HTMLInputElement>('[data-testid="beat-lab-click-cuts"]')!.click());

    await render(false);
    expect(q('[data-testid="beat-lab"]')).toBeNull();
    const hidden = q<HTMLElement>('[data-testid="beat-lab-hidden"]');
    expect(hidden).toBeTruthy();
    expect(hidden!.hidden).toBe(true);

    await render(true);
    expect(q('[data-testid="beat-lab"]')).toBeTruthy();
    expect(host.querySelectorAll('[data-testid="beat-lab-stem"]').length).toBe(1);
    expect(q('[data-testid="beat-lab-bpm"]')?.textContent).toBe(bpm);
    expect(q<HTMLInputElement>('[data-testid="beat-lab-click-cuts"]')!.checked).toBe(true);
    expect(decode).toHaveBeenCalledTimes(1);
  });

  it("Studio: closing with the close button and Escape, then reopening, shows the same loaded song", async () => {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(<App />);
    });
    const q = <T extends Element>(sel: string) => host!.querySelector<T>(sel);
    expect(q('[data-testid="beat-lab-host"]')).toBeNull();
    await act(async () => q<HTMLButtonElement>('[data-testid="toolbar-beat-lab"]')!.click());
    await waitFor(() => Boolean(q('[data-testid="beat-lab"]')));
    await act(async () => setFiles(q<HTMLInputElement>('[data-testid="beat-lab-input"]')!, ["TRACK 15.wav"]));
    await flush();
    expect(host.querySelectorAll('[data-testid="beat-lab-stem"]').length).toBe(1);

    await act(async () => q<HTMLButtonElement>('[data-testid="beat-lab-close"]')!.click());
    expect(q('[data-testid="beat-lab"]')).toBeNull();
    expect(q<HTMLElement>('[data-testid="beat-lab-host"]')!.hidden).toBe(true);

    await act(async () => q<HTMLButtonElement>('[data-testid="toolbar-beat-lab"]')!.click());
    await waitFor(() => Boolean(q('[data-testid="beat-lab"]')));
    expect(host.querySelectorAll('[data-testid="beat-lab-stem"]').length).toBe(1);
    expect(q('[data-testid="beat-lab-stem"]')?.textContent).toContain("TRACK 15.wav");

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    expect(q('[data-testid="beat-lab"]')).toBeNull();
    await act(async () => q<HTMLButtonElement>('[data-testid="toolbar-beat-lab"]')!.click());
    await waitFor(() => Boolean(q('[data-testid="beat-lab"]')));
    expect(host.querySelectorAll('[data-testid="beat-lab-stem"]').length).toBe(1);
  });
});
