import { Component, Fragment, type ErrorInfo, type ReactNode } from "react";

/**
 * Faengt Fehler beim Laden des Labor Chunks (und seines Worker Chunks) sowie
 * Renderfehler im Labor ab, damit kein unbehandelter Absturz der ganzen App
 * entsteht. Bewusst klein und statisch importiert; die Stile sind inline, weil
 * das Labor CSS im Labor Chunk liegt und bei einem Ladefehler fehlt.
 * Die UI zeigt nur feste deutsche Texte, nie Fehlerdetails.
 */
export const LAB_LOAD_ERROR_MESSAGE =
  "Das Labor konnte nicht geladen werden. Bitte Verbindung pruefen und das Labor erneut oeffnen.";

export const LAB_RENDER_ERROR_MESSAGE =
  "Das Labor konnte nicht angezeigt werden. Sie koennen es erneut versuchen oder schliessen.";

export type LabErrorKind = "load" | "render";

/** Classifies a caught error without exposing its text to the UI. */
export function classifyLabError(error: unknown): LabErrorKind {
  // Walk error.cause too: React or the test runner may wrap a chunk load failure.
  let cur: unknown = error;
  for (let i = 0; i < 5 && cur; i += 1) {
    const name = cur instanceof Error ? cur.name : "";
    const msg = cur instanceof Error ? cur.message : typeof cur === "string" ? cur : "";
    if (name === "ChunkLoadError") return "load";
    if (/Failed to fetch|dynamically imported module|Loading chunk|Loading CSS chunk|error loading dynamically imported/i.test(msg)) {
      return "load";
    }
    cur = cur instanceof Error ? cur.cause : undefined;
  }
  return "render";
}

type Props = { onClose: () => void; onRetry: () => void; children: ReactNode };
type State = { failed: boolean; kind: LabErrorKind | null; gen: number };

export class LabErrorBoundary extends Component<Props, State> {
  state: State = { failed: false, kind: null, gen: 0 };

  static getDerivedStateFromError(error: unknown): Partial<State> {
    return { failed: true, kind: classifyLabError(error) };
  }

  componentDidCatch(error: unknown, info: ErrorInfo): void {
    // Sichtbar fuer Diagnose, ohne die UI zu stoeren. Die UI bekommt den Text nicht.
    console.error("BeatSlicerLab konnte nicht geladen oder gerendert werden", error, info.componentStack);
  }

  private retry = (): void => {
    this.props.onRetry();
    this.setState((s) => ({ failed: false, kind: null, gen: s.gen + 1 }));
  };

  render(): ReactNode {
    if (this.state.failed) {
      const message = this.state.kind === "render" ? LAB_RENDER_ERROR_MESSAGE : LAB_LOAD_ERROR_MESSAGE;
      return (
        <div
          role="alertdialog"
          aria-label="Labor Fehler"
          data-testid="beat-lab-load-error"
          data-error-kind={this.state.kind ?? "load"}
          style={{
            position: "fixed",
            inset: 0,
            zIndex: 1000,
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            justifyContent: "center",
            gap: 12,
            background: "rgba(10, 12, 16, 0.92)",
            color: "#f2f4f8",
            padding: 24,
            textAlign: "center",
          }}
        >
          <p role="alert" data-testid="beat-lab-load-error-message" style={{ margin: 0, maxWidth: 520 }}>
            {message}
          </p>
          <div style={{ display: "flex", gap: 8 }}>
            <button type="button" data-testid="beat-lab-load-error-retry" onClick={this.retry}>
              Erneut versuchen
            </button>
            <button type="button" data-testid="beat-lab-load-error-close" onClick={() => this.props.onClose()}>
              Schliessen
            </button>
          </div>
        </div>
      );
    }
    return <Fragment key={this.state.gen}>{this.props.children}</Fragment>;
  }
}
