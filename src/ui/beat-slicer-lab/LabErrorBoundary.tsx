import { Component, type ErrorInfo, type ReactNode } from "react";

/**
 * Faengt Fehler beim Laden des Labor Chunks (und seines Worker Chunks) ab,
 * damit ein fehlgeschlagener dynamischer Import keinen unbehandelten Absturz
 * der ganzen App ausloest. Bewusst klein und statisch importiert; die Stile sind
 * inline, weil das Labor CSS im Labor Chunk liegt und bei einem Ladefehler fehlt.
 */
export const LAB_LOAD_ERROR_MESSAGE =
  "Das Labor konnte nicht geladen werden. Bitte Verbindung pruefen und das Labor erneut oeffnen.";

type Props = { onClose: () => void; children: ReactNode };
type State = { failed: boolean };

export class LabErrorBoundary extends Component<Props, State> {
  state: State = { failed: false };

  static getDerivedStateFromError(): State {
    return { failed: true };
  }

  componentDidCatch(error: unknown, info: ErrorInfo): void {
    // Sichtbar fuer Diagnose, ohne die UI zu stoeren.
    console.error("BeatSlicerLab konnte nicht geladen oder gerendert werden", error, info.componentStack);
  }

  render(): ReactNode {
    if (!this.state.failed) return this.props.children;
    return (
      <div
        role="alertdialog"
        aria-label="Labor Fehler"
        data-testid="beat-lab-load-error"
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
          {LAB_LOAD_ERROR_MESSAGE}
        </p>
        <button type="button" data-testid="beat-lab-load-error-close" onClick={() => this.props.onClose()}>
          Schliessen
        </button>
      </div>
    );
  }
}
