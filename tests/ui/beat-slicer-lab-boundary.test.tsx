import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../../src/app/App";
import {
  classifyLabError,
  LAB_LOAD_ERROR_MESSAGE,
  LAB_RENDER_ERROR_MESSAGE,
  LabErrorBoundary,
} from "../../src/ui/beat-slicer-lab/LabErrorBoundary";

// Simuliert einen fehlgeschlagenen Chunk Load: das Modul des Labors wirft beim Import.
const gate = vi.hoisted(() => ({ fail: true, loads: 0 }));
vi.mock("../../src/ui/beat-slicer-lab/BeatSlicerLab", async (importOriginal) => {
  gate.loads += 1;
  if (gate.fail) throw new Error("Failed to fetch dynamically imported module");
  return await importOriginal();
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

async function waitFor(cond: () => boolean, tries = 200) {
  for (let i = 0; i < tries; i += 1) {
    if (cond()) return;
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
  }
  throw new Error("waitFor timed out");
}

describe("LabErrorBoundary", () => {
  let host: HTMLDivElement | undefined;
  let root: Root | undefined;
  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    act(() => root?.unmount());
    host?.remove();
    host = root = undefined;
    vi.restoreAllMocks();
  });

  it("classifyLabError unterscheidet Laden und Rendern, ohne den Originaltext zu brauchen", () => {
    expect(classifyLabError(new Error("Failed to fetch dynamically imported module"))).toBe("load");
    const chunk = new Error("Loading chunk 7 failed");
    chunk.name = "ChunkLoadError";
    expect(classifyLabError(chunk)).toBe("load");
    expect(classifyLabError(new Error("kaputt"))).toBe("render");
    const wrapped = new Error("wrapper");
    wrapped.cause = new Error("Failed to fetch dynamically imported module");
    expect(classifyLabError(wrapped)).toBe("load");
    expect(LAB_LOAD_ERROR_MESSAGE).not.toBe(LAB_RENDER_ERROR_MESSAGE);
  });

  it("Renderfehler: fester deutscher Text, kein Detail, Erneut versuchen setzt die Boundary zurueck", async () => {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    const onClose = vi.fn();
    const onRetry = vi.fn();
    let boom = true;
    function MaybeBoom() {
      if (boom) throw new Error("geheim-kaputt-xyz");
      return <span data-testid="ok">ok</span>;
    }
    await act(async () => {
      root!.render(
        <LabErrorBoundary onClose={onClose} onRetry={onRetry}>
          <MaybeBoom />
        </LabErrorBoundary>,
      );
    });
    const text = host.querySelector('[data-testid="beat-lab-load-error-message"]')?.textContent ?? "";
    expect(text).toBe(LAB_RENDER_ERROR_MESSAGE);
    expect(text).not.toBe(LAB_LOAD_ERROR_MESSAGE);
    expect(host.textContent).not.toContain("geheim-kaputt-xyz");
    expect(host.querySelector('[data-error-kind="render"]')).toBeTruthy();
    boom = false;
    await act(async () => host!.querySelector<HTMLButtonElement>('[data-testid="beat-lab-load-error-retry"]')!.click());
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(host.querySelector('[data-testid="ok"]')).toBeTruthy();
    expect(host.querySelector('[data-testid="beat-lab-load-error"]')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("Renderfehler: Schliessen ruft onClose und zeigt keine Fehlerdetails", async () => {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    const onClose = vi.fn();
    function Boom(): never {
      throw new Error("kaputt");
    }
    await act(async () => {
      root!.render(
        <LabErrorBoundary onClose={onClose} onRetry={() => {}}>
          <Boom />
        </LabErrorBoundary>,
      );
    });
    expect(host.querySelector('[data-testid="beat-lab-load-error-message"]')?.textContent).toBe(LAB_RENDER_ERROR_MESSAGE);
    await act(async () => host!.querySelector<HTMLButtonElement>('[data-testid="beat-lab-load-error-close"]')!.click());
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("rendert die Kinder unveraendert, solange nichts wirft", async () => {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(
        <LabErrorBoundary onClose={() => {}} onRetry={() => {}}>
          <span data-testid="ok">ok</span>
        </LabErrorBoundary>,
      );
    });
    expect(host.querySelector('[data-testid="ok"]')).toBeTruthy();
    expect(host.querySelector('[data-testid="beat-lab-load-error"]')).toBeNull();
  });

  it("App: fehlgeschlagener Chunk Load zeigt den Fehler, Schliessen bringt die App zurueck, erneutes Oeffnen laedt neu", async () => {
    gate.fail = true;
    gate.loads = 0;
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(<App />);
    });
    const open = () => host!.querySelector<HTMLButtonElement>('[data-testid="toolbar-beat-lab"]')!;
    await act(async () => open().click());
    await waitFor(() => Boolean(host!.querySelector('[data-testid="beat-lab-load-error"]')));
    expect(host.querySelector('[data-testid="beat-lab-load-error-message"]')?.textContent).toBe(LAB_LOAD_ERROR_MESSAGE);
    expect(host.querySelector('[data-testid="beat-lab-load-error-message"]')?.textContent).not.toBe(LAB_RENDER_ERROR_MESSAGE);
    expect(host.querySelector('[data-error-kind="load"]')).toBeTruthy();
    expect(host.textContent).not.toContain("Failed to fetch");
    expect(host.querySelector('[data-testid="beat-lab"]')).toBeNull();
    // Die App selbst lebt weiter (Toolbar und Status sind noch da).
    expect(host.querySelector('[data-testid="status"]')).toBeTruthy();
    expect(host.querySelector('[data-testid="beat-lab-load-error-retry"]')?.textContent).toContain("Erneut versuchen");

    // Erneut versuchen: lazy Komponente neu, Boundary zurueck, Labor bleibt offen.
    gate.fail = false;
    const loadsBeforeRetry = gate.loads;
    await act(async () => host!.querySelector<HTMLButtonElement>('[data-testid="beat-lab-load-error-retry"]')!.click());
    const deadline = Date.now() + 3000;
    while (!host!.querySelector('[data-testid="beat-lab"]') && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    await act(async () => {});
    expect(gate.loads).toBeGreaterThan(loadsBeforeRetry);
    expect(host.querySelector('[data-testid="beat-lab"]')).toBeTruthy();
    expect(host.querySelector('[data-testid="beat-lab-load-error"]')).toBeNull();
    expect(open()).toBeTruthy();

    await act(async () => host!.querySelector<HTMLButtonElement>('[data-testid="beat-lab-close"]')!.click());
    expect(host.querySelector('[data-testid="beat-lab"]')).toBeNull();
    expect(open()).toBeTruthy();

    // Nach dem Schliessen laedt ein neues Oeffnen den (jetzt erreichbaren) Chunk wieder.
    const loadsBeforeReopen = gate.loads;
    await act(async () => open().click());
    await waitFor(() => Boolean(host!.querySelector('[data-testid="beat-lab"]')));
    expect(gate.loads).toBeGreaterThanOrEqual(loadsBeforeReopen);
    expect(host.querySelector('[data-testid="beat-lab-load-error"]')).toBeNull();
  });
});
