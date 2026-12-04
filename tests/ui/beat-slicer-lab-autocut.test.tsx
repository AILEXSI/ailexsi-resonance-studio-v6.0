import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BeatSlicerLab } from "../../src/ui/beat-slicer-lab/BeatSlicerLab";
import { pickAutoCutSong, DRUMS_ONLY_WARNING } from "../../src/ui/beat-slicer-lab/labAutoCut";
import type { AutoCutHostOutcome } from "../../src/ui/beat-slicer-lab/labAutoCut";
import type { LabStem } from "../../src/ui/beat-slicer-lab/labModel";
import { applySongAndAutoCut, type AutoCutRequest } from "../../src/app/autoCutSong";
import { applyUndo, createSession, type Session } from "../../src/app/session";
import { createMemoryBlobStore } from "../../src/core/persistence";
import { visualizerEventsOf } from "../../src/core/visualizer";
import { asset } from "../helpers";
import { labKickBuffer } from "./beat-slicer-lab-signal";
import { fakeWorkerFactory } from "./beat-slicer-lab-fake-worker";
import "../../src/styles.css";

const song = labKickBuffer(120, 64, 0.5); // 32 bars, 64 s
const SONG_MS = 64_000;

async function flush(): Promise<void> {
  for (let i = 0; i < 8; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

function setFiles(input: HTMLInputElement, names: string[]): void {
  const files = names.map((n) => new File([new Uint8Array(32)], n, { type: "audio/mpeg" }));
  Object.defineProperty(input, "files", { configurable: true, value: files });
  input.dispatchEvent(new Event("change", { bubbles: true }));
}

function setSelect(sel: HTMLSelectElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!;
  setter.call(sel, value);
  sel.dispatchEvent(new Event("change", { bubbles: true }));
}

describe("Lab Auto-Cut button", () => {
  let host: HTMLDivElement | undefined;
  let root: Root | undefined;
  afterEach(() => {
    act(() => root?.unmount());
    host?.remove();
    host = undefined;
    root = undefined;
  });

  const by = (id: string) => host!.querySelector<HTMLElement>(`[data-testid="${id}"]`);

  /** The test plays the App: it owns the session and hands the Lab a callback onto the real host function. */
  async function mount() {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    const state: { session: Session; requests: AutoCutRequest[] } = { session: createSession(createMemoryBlobStore()), requests: [] };
    state.session = {
      ...state.session,
      project: {
        ...state.session.project,
        assets: [
          asset({ id: "v1", kind: "video", durationMs: 120_000, hasAudio: false, objectUrl: "blob:v1" }),
          asset({ id: "v2", kind: "video", durationMs: 90_000, hasAudio: false, objectUrl: "blob:v2" }),
        ],
      },
    };
    const onAutoCut = vi.fn(async (request: AutoCutRequest): Promise<AutoCutHostOutcome> => {
      state.requests.push(request);
      const out = await applySongAndAutoCut(state.session, request, async () => ({ durationMs: SONG_MS }));
      if (out.ok) state.session = out.session;
      return { ok: out.ok, message: out.message };
    });
    const workers = fakeWorkerFactory("auto");
    await act(async () => {
      root!.render(<BeatSlicerLab open decode={(async () => song) as never} createWorker={workers.factory} onAutoCut={onAutoCut} />);
    });
    return { state, onAutoCut };
  }

  async function analyzeSong() {
    await act(async () => setFiles(by("beat-lab-input") as HTMLInputElement, ["PERCEPTION II.mp3"]));
    await flush();
    await act(async () => by("beat-lab-analyze")!.click());
    await flush();
  }

  it("no button without a host callback", async () => {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    const workers = fakeWorkerFactory("auto");
    await act(async () => {
      root!.render(<BeatSlicerLab open decode={(async () => song) as never} createWorker={workers.factory} />);
    });
    await analyzeSong();
    expect(by("beat-lab-sections-block")).toBeTruthy();
    expect(by("beat-lab-autocut")).toBeNull();
  });

  it("is disabled before analysis, enabled after, applies once, fails closed the second time, replaceExisting works, undo is one step", async () => {
    const { state, onAutoCut } = await mount();
    // Before any analysis (and with a song loaded but not analyzed) the button is disabled.
    expect((by("beat-lab-autocut") as HTMLButtonElement).disabled).toBe(true);
    await act(async () => setFiles(by("beat-lab-input") as HTMLInputElement, ["PERCEPTION II.mp3"]));
    await flush();
    expect((by("beat-lab-autocut") as HTMLButtonElement).disabled).toBe(true);
    await act(async () => by("beat-lab-analyze")!.click());
    await flush();
    const btn = () => by("beat-lab-autocut") as HTMLButtonElement;
    expect(btn()).toBeTruthy();
    expect(btn().disabled).toBe(false);
    expect(by("beat-lab-autocut-hint")!.textContent).toContain("Rueckgaengig");
    expect(by("beat-lab-autocut-result")).toBeNull();

    const before = state.session;
    await act(async () => btn().click());
    await flush();
    expect(onAutoCut).toHaveBeenCalledTimes(1);
    const req = state.requests[0]!;
    expect(req.rounding).toBe("nearest");
    expect(req.replaceExisting).toBe(false);
    expect(req.song.kind).toBe("mix");
    expect(req.song.file.name).toBe("PERCEPTION II.mp3");
    expect(req.input.sections.length).toBeGreaterThan(0);
    const res = by("beat-lab-autocut-result")!;
    expect(res.getAttribute("data-ok")).toBe("1");
    expect(res.textContent).toMatch(/\d+ Schnitte, \d+ Abschnitte, Quelle/);
    expect(res.textContent).not.toMatch(/[–—]/);

    const p = state.session.project;
    const a1 = p.clips.filter((c) => c.trackId === "A1");
    expect(a1.length).toBe(1);
    expect(a1[0]).toMatchObject({ startMs: 0, durationMs: SONG_MS });
    expect(p.clips.filter((c) => c.trackId === "V1").length + visualizerEventsOf(p).length).toBeGreaterThan(10);
    expect(state.session.history.past.length).toBe(before.history.past.length + 1);

    // second click without replaceExisting: typed German error, nothing changes
    const afterFirst = state.session;
    await act(async () => btn().click());
    await flush();
    expect(by("beat-lab-autocut-result")!.getAttribute("data-ok")).toBe("0");
    expect(by("beat-lab-autocut-result")!.textContent).toContain("Vorhandenes ersetzen");
    expect(state.session).toBe(afterFirst);

    // with replaceExisting: works again, still one song asset, one A1 clip
    await act(async () => by("beat-lab-autocut-replace")!.click());
    await act(async () => btn().click());
    await flush();
    expect(by("beat-lab-autocut-result")!.getAttribute("data-ok")).toBe("1");
    expect(state.requests[2]!.replaceExisting).toBe(true);
    expect(state.session.project.assets.filter((a) => a.kind === "audio").length).toBe(1);
    expect(state.session.project.clips.filter((c) => c.trackId === "A1").length).toBe(1);
    expect(state.session.history.past.length).toBe(afterFirst.history.past.length + 1);

    // undo goes back exactly one step
    expect(applyUndo(state.session).project).toEqual(afterFirst.project);
    expect(applyUndo(applyUndo(state.session)).project).toEqual(before.project);
  });

  it("rounding select is passed on", async () => {
    const { state } = await mount();
    await analyzeSong();
    await act(async () => setSelect(by("beat-lab-autocut-rounding") as HTMLSelectElement, "ceil"));
    await act(async () => by("beat-lab-autocut")!.click());
    await flush();
    expect(state.requests[0]!.rounding).toBe("ceil");
  });

  it("button is disabled while the host works and shows host exceptions in German", async () => {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    const workers = fakeWorkerFactory("auto");
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const onAutoCut = vi.fn(async (): Promise<AutoCutHostOutcome> => {
      await gate;
      throw new Error("boom");
    });
    await act(async () => {
      root!.render(<BeatSlicerLab open decode={(async () => song) as never} createWorker={workers.factory} onAutoCut={onAutoCut} />);
    });
    await analyzeSong();
    await act(async () => by("beat-lab-autocut")!.click());
    expect((by("beat-lab-autocut") as HTMLButtonElement).disabled).toBe(true);
    await act(async () => by("beat-lab-autocut")!.click());
    expect(onAutoCut).toHaveBeenCalledTimes(1);
    release();
    await flush();
    expect(by("beat-lab-autocut-result")!.textContent).toContain("Auto-Cut fehlgeschlagen: boom");
    expect((by("beat-lab-autocut") as HTMLButtonElement).disabled).toBe(false);
  });

  it("a piece too short for sections has no Auto-Cut button", async () => {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    const workers = fakeWorkerFactory("auto");
    const short = labKickBuffer(120, 16, 0.5);
    await act(async () => {
      root!.render(<BeatSlicerLab open decode={(async () => short) as never} createWorker={workers.factory} onAutoCut={vi.fn()} />);
    });
    await analyzeSong();
    expect(by("beat-lab-sections-note")).toBeTruthy();
    expect((by("beat-lab-autocut") as HTMLButtonElement).disabled).toBe(true);
  });
});

describe("pickAutoCutSong", () => {
  const f = (n: string) => new File([new Uint8Array(1)], n);
  const stem = (id: string, role: LabStem["role"], file: File | null, status: LabStem["status"] = "ready"): LabStem => ({
    id,
    name: id,
    role,
    status,
    buffer: null,
    error: null,
    inMix: true,
    file,
  });
  it("prefers the full mix, falls back to drums with a warning, else none", () => {
    expect(pickAutoCutSong([stem("a", "drums", f("d.wav")), stem("b", "mix", f("m.mp3"))]).song?.file.name).toBe("m.mp3");
    const drumsOnly = pickAutoCutSong([stem("a", "drums", f("d.wav")), stem("c", "bass", f("b.wav"))]);
    expect(drumsOnly.song?.kind).toBe("drums");
    expect(drumsOnly.warning).toBe(DRUMS_ONLY_WARNING);
    expect(pickAutoCutSong([stem("a", "bass", f("b.wav"))]).song).toBeNull();
    expect(pickAutoCutSong([stem("a", "mix", f("m.mp3"), "decoding")]).song).toBeNull();
    expect(pickAutoCutSong([stem("a", "mix", null)]).song).toBeNull();
    expect(DRUMS_ONLY_WARNING).not.toMatch(/[–—]/);
  });
});
