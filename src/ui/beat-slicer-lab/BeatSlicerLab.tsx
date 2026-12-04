/**
 * Beat-Slicer Lab: isolated test page for the StemBeatSlicer (PR #26).
 *
 * Opens as an overlay from the toolbar. A finished song (MP3 or WAV, no stems
 * needed) or stems are loaded with a browser file input and decoded in the
 * webview (Web Audio). Analysis source: the drums stem when one is loaded, else
 * the song (mix). After the analysis, sections and the Frame Engine plan are
 * derived on the main thread. Without onAutoCut nothing is persisted into the project
 * (no Tauri commands, no clip management); the optional Auto-Cut button hands a
 * request to the host.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { StemBeatSlicerResult } from "../../ai-video/stemBeatSlicer.ts";
import {
  DEFAULT_BASS_OFFSET_MS,
  DEFAULT_LAB_PROFILE,
  LAB_PROFILES,
  MAX_BASS_OFFSET_MS,
  MAX_STEM_FILE_BYTES,
  LAB_PLAN_FPS,
  STEM_FILE_TOO_LARGE_MESSAGE,
  STEM_ROLES,
  STEM_ROLE_LABELS,
  STEM_TOO_MANY_MESSAGE,
  assertFitsRemaining,
  assertStemDuration,
  decodedBytesOf,
  decodedBytesOfStems,
  deriveSectionsAndPlan,
  remainingDecodedBytes,
  resultMatchesSource,
  buildClickEvents,
  buildDisplayMarkers,
  buildSceneRows,
  computeWaveformPeaks,
  createAnalysisCache,
  formatTime,
  roleForImport,
  planStemImport,
  rangeInView,
  scheduleClicks,
  validateStems,
  viewWindow,
  type LabDerived,
  type LabStem,
  type MarkerMode,
  type StemRole,
} from "./labModel.ts";
import { createAnalysisClient, type AnalysisClient, type CreateAnalysisWorker } from "./analysisClient.ts";
import { AnalysisError } from "./analysisProtocol.ts";
import {
  createLabPlayer,
  decodeStemFile,
  type LabAudioContextFactory,
  type LabPlayer,
  type StemDecoder,
} from "./labAudio.ts";
import { autoCutReady, buildAutoCutRequest, pickAutoCutSong, type AutoCutHandler, type AutoCutRounding } from "./labAutoCut.ts";
import "./beat-slicer-lab.css";

export interface BeatSlicerLabProps {
  open: boolean;
  onClose?: () => void;
  /** Injectable for tests; default decodes with Web Audio in the webview. */
  decode?: StemDecoder;
  /** Injectable for tests; default creates a browser AudioContext on first play. */
  audioContextFactory?: LabAudioContextFactory;
  /**
   * Injectable for tests; default creates the module Web Worker. There is no
   * main thread fallback: without a Worker the analysis shows an error.
   */
  createWorker?: CreateAnalysisWorker;
  /**
   * Injectable for tests; default runs detectSections + the Frame Engine adapter
   * on the main thread. The lab only calls this when the shown result belongs
   * to the current analysis source (no stale derive after a role or import change).
   */
  derive?: typeof deriveSectionsAndPlan;
  /**
   * Host callback for the Auto-Cut button (song to A1 + cut + one undo step). Without it the
   * lab stays read only and shows no button.
   */
  onAutoCut?: AutoCutHandler;
}

const WAVE_BINS = 1200;
const VB_W = 1000;
const VB_H = 120;

const VIEW_SPANS: readonly { id: string; label: string; span: number | null }[] = [
  { id: "all", label: "Gesamt", span: null },
  { id: "60", label: "60 s", span: 60 },
  { id: "20", label: "20 s", span: 20 },
  { id: "8", label: "8 s", span: 8 },
];

let stemSeq = 0;

export function BeatSlicerLab({ open, onClose, decode = decodeStemFile, audioContextFactory, createWorker, derive = deriveSectionsAndPlan, onAutoCut }: BeatSlicerLabProps) {
  // C: closed means hidden, not unmounted, so the loaded song, the analysis and the settings survive
  // closing and reopening. The host keeps this component mounted after the first open.
  return (
    <BeatSlicerLabBody
      open={open}
      onClose={onClose}
      decode={decode}
      audioContextFactory={audioContextFactory}
      createWorker={createWorker}
      derive={derive}
      onAutoCut={onAutoCut}
    />
  );
}

function BeatSlicerLabBody({
  open,
  onClose,
  decode,
  audioContextFactory,
  createWorker,
  derive = deriveSectionsAndPlan,
  onAutoCut,
}: BeatSlicerLabProps & { decode: StemDecoder; derive: typeof deriveSectionsAndPlan }) {
  const [stems, setStems] = useState<LabStem[]>([]);
  const [profileId, setProfileId] = useState(DEFAULT_LAB_PROFILE);
  const [result, setResult] = useState<StemBeatSlicerResult | null>(null);
  /** Stem id the current `result` was computed for. Derive only when this matches the source. */
  const [resultSourceId, setResultSourceId] = useState<string | null>(null);
  const [analyzing, setAnalyzing] = useState(false);
  const [analysisError, setAnalysisError] = useState<string | null>(null);
  const [mode, setMode] = useState<MarkerMode>("transient");
  const [offsetMs, setOffsetMs] = useState(DEFAULT_BASS_OFFSET_MS);
  // Default: downbeat click on, cut click off (the cut click follows scene changes, not the beat).
  const [clickCuts, setClickCuts] = useState(false);
  const [clickDownbeats, setClickDownbeats] = useState(true);
  const [playhead, setPlayhead] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [viewId, setViewId] = useState("all");
  const [stemLimitWarning, setStemLimitWarning] = useState<string | null>(null);

  const cacheRef = useRef(createAnalysisCache());
  const playerRef = useRef<LabPlayer | null>(null);
  const clientRef = useRef<AnalysisClient | null>(null);
  const runIdRef = useRef(0);
  const stemsRef = useRef<LabStem[]>([]);
  /** Synchronous source of truth for the stem list; state mirrors it for rendering. */
  const commitStems = useCallback((fn: (cur: LabStem[]) => LabStem[]) => {
    const next = fn(stemsRef.current);
    stemsRef.current = next;
    setStems(next);
  }, []);
  const decodeChainRef = useRef(Promise.resolve());
  const resultSourceIdRef = useRef<string | null>(null);
  const showResult = useCallback((r: StemBeatSlicerResult | null, stemId: string | null) => {
    const id = r && stemId ? stemId : null;
    resultSourceIdRef.current = id;
    setResult(r);
    setResultSourceId(id);
  }, []);
  const dropShownAnalysis = useCallback(() => {
    resultSourceIdRef.current = null;
    setResult(null);
    setResultSourceId(null);
    setAnalyzing(false);
    setAnalysisError(null);
    runIdRef.current += 1;
    clientRef.current?.cancel();
  }, []);
  /** If the analysis source id would change, drop the shown result in the same turn (H1). */
  const dropIfSourceChanges = useCallback((next: LabStem[]) => {
    const nextId = validateStems(next).source?.id ?? null;
    const shownId = resultSourceIdRef.current;
    const currentId = validateStems(stemsRef.current).source?.id ?? null;
    if (nextId !== currentId || (shownId !== null && nextId !== shownId)) dropShownAnalysis();
  }, [dropShownAnalysis]);

  const validation = useMemo(() => validateStems(stems), [stems]);
  /** Analysis source: the drums stem when loaded (preferred), else the song (mix). */
  const source = validation.source;
  const sourceKind = validation.sourceKind;

  useEffect(() => {
    return () => {
      playerRef.current?.dispose();
      playerRef.current = null;
      // Lab closed or unmounted: terminate the analysis worker, drop the run.
      runIdRef.current += 1;
      clientRef.current?.dispose();
      clientRef.current = null;
    };
  }, []);

  const addFiles = useCallback(
    (files: FileList | File[]) => {
      const list = Array.from(files);
      if (list.length === 0) return;
      const plan = planStemImport(stemsRef.current.length, list);
      setStemLimitWarning(plan.overflow.length > 0 ? STEM_TOO_MANY_MESSAGE : null);
      const added: LabStem[] = [];
      const taken: StemRole[] = stemsRef.current.map((x) => x.role);
      const roleFor = (name: string): StemRole => {
        const r = roleForImport(name, taken);
        taken.push(r);
        return r;
      };
      const toDecode: { id: string; file: File }[] = [];
      for (const f of plan.accepted) {
        const id = `stem-${++stemSeq}`;
        if (f.size > MAX_STEM_FILE_BYTES) {
          added.push({
            id,
            name: f.name,
            role: roleFor(f.name),
            status: "error",
            buffer: null,
            error: STEM_FILE_TOO_LARGE_MESSAGE,
            inMix: false,
            file: f,
          });
        } else {
          added.push({
            id,
            name: f.name,
            role: roleFor(f.name),
            status: "decoding",
            buffer: null,
            error: null,
            inMix: false,
            file: f,
          });
          toDecode.push({ id, file: f });
        }
      }
      if (plan.appendOverflowRows) {
        for (const f of plan.overflow) {
          added.push({
            id: `stem-${++stemSeq}`,
            name: f.name,
            role: roleFor(f.name),
            status: "error",
            buffer: null,
            error: STEM_TOO_MANY_MESSAGE,
            inMix: false,
          });
        }
      }
      if (added.length === 0) return;
      dropIfSourceChanges([...stemsRef.current, ...added]);
      commitStems((cur) => [...cur, ...added]);
      if (toDecode.length === 0) return;
      decodeChainRef.current = decodeChainRef.current.then(async () => {
        for (const item of toDecode) {
          // R3: a stem removed while it waited in the queue is never decoded.
          if (!stemsRef.current.some((x) => x.id === item.id)) continue;
          try {
            const remaining = remainingDecodedBytes(stemsRef.current);
            const buffer = await decode(item.file, { remainingBytes: remaining });
            if (!stemsRef.current.some((x) => x.id === item.id)) continue; // removed during decode: drop the buffer
            assertStemDuration(buffer);
            // R2: total decoded budget, authoritative check on the real buffer.
            assertFitsRemaining(remainingDecodedBytes(stemsRef.current), decodedBytesOf(buffer));
            commitStems((cur) => {
              const next = cur.map((x) => (x.id === item.id ? { ...x, status: "ready" as const, buffer, error: null } : x));
              dropIfSourceChanges(next);
              return next;
            });
          } catch (err: unknown) {
            commitStems((cur) =>
              cur.map((x) =>
                x.id === item.id
                  ? { ...x, status: "error" as const, buffer: null, error: err instanceof Error ? err.message : String(err) }
                  : x,
              ),
            );
          }
        }
      });
    },
    [decode, commitStems, dropIfSourceChanges],
  );

  const stopPlayback = useCallback(() => {
    playerRef.current?.stop();
    setPlaying(false);
  }, []);

  // C: closing the lab stops its playback (the lab stays mounted but hidden).
  useEffect(() => {
    if (!open) stopPlayback();
  }, [open, stopPlayback]);

  const analyze = useCallback(
    (pid: string) => {
      if (!source || !source.buffer) return;
      const cached = cacheRef.current.get(source.id, pid);
      if (cached) {
        // A cached result also supersedes a run that is still in flight.
        runIdRef.current += 1;
        clientRef.current?.cancel();
        setAnalyzing(false);
        showResult(cached, source.id);
        setAnalysisError(null);
        return;
      }
      const runId = ++runIdRef.current;
      const stemId = source.id;
      setAnalyzing(true);
      setAnalysisError(null);
      if (!clientRef.current) clientRef.current = createAnalysisClient(createWorker);
      clientRef.current.run(source.buffer, pid, decodedBytesOfStems(stemsRef.current)).then(
        (r) => {
          // Stale run (newer analysis, source change, close): never shown, never cached.
          if (runIdRef.current !== runId) return;
          cacheRef.current.set(stemId, pid, r);
          showResult(r, stemId);
          setAnalyzing(false);
        },
        (err: unknown) => {
          if (runIdRef.current !== runId) return;
          if (err instanceof AnalysisError && (err.code === "CANCELLED" || err.code === "DISPOSED")) return;
          // Fail closed: typed German error, no partial result.
          showResult(null, null);
          setAnalysisError(err instanceof Error ? err.message : String(err));
          setAnalyzing(false);
        },
      );
    },
    [source, createWorker, showResult],
  );

  const cancelAnalysis = () => {
    runIdRef.current += 1;
    clientRef.current?.cancel();
    setAnalyzing(false);
  };

  // A different analysis source (including A to B in one update) invalidates the shown result.
  const sourceId = source?.id ?? null;
  useEffect(() => {
    dropShownAnalysis();
    if (!sourceId) cacheRef.current.clear();
  }, [sourceId, dropShownAnalysis]);

  const setRole = (id: string, role: StemRole) => {
    stopPlayback();
    cacheRef.current.clear();
    const next = stemsRef.current.map((x) => {
      if (x.id === id) return { ...x, role };
      if ((role === "drums" || role === "mix") && x.role === role) return { ...x, role: "other" as const };
      return x;
    });
    dropIfSourceChanges(next);
    commitStems(() => next);
  };
  const removeStem = (id: string) => {
    stopPlayback();
    commitStems((cur) => cur.filter((x) => x.id !== id));
    if (source?.id === id) {
      cacheRef.current.clear();
      dropShownAnalysis();
    }
  };
  const toggleMix = (id: string) => commitStems((cur) => cur.map((x) => (x.id === id ? { ...x, inMix: !x.inMix } : x)));

  const changeProfile = (pid: string) => {
    setProfileId(pid);
    if (result || analyzing) {
      stopPlayback();
      analyze(pid);
    }
  };

  const markers = useMemo(() => (result ? buildDisplayMarkers(result, mode, offsetMs) : null), [result, mode, offsetMs]);
  const rows = useMemo(() => (result ? buildSceneRows(result, mode, offsetMs) : []), [result, mode, offsetMs]);
  const peaks = useMemo(() => (source?.buffer ? computeWaveformPeaks(source.buffer, WAVE_BINS) : null), [source]);
  const sourceBuffer = source?.buffer ?? null;
  // Sections and Frame Engine plan: main thread, source audio only (see deriveSectionsAndPlan).
  const derived = useMemo((): LabDerived | null => {
    if (!result || !sourceBuffer || !sourceKind || !resultMatchesSource(resultSourceId, source?.id)) return null;
    return derive(result, { kind: sourceKind, buffer: sourceBuffer }, decodedBytesOfStems(stemsRef.current));
  }, [result, resultSourceId, source?.id, sourceBuffer, sourceKind, derive]);
  const duration = result?.duration ?? peaks?.duration ?? 0;

  // Auto-Cut (host callback): enabled only for a finished analysis with sections and a song file.
  const [cutRounding, setCutRounding] = useState<AutoCutRounding>("nearest");
  const [cutReplace, setCutReplace] = useState(false);
  const [cutBusy, setCutBusy] = useState(false);
  const [cutOutcome, setCutOutcome] = useState<{ ok: boolean; message: string; warnings: string[] } | null>(null);
  const cutSong = useMemo(() => pickAutoCutSong(stems), [stems]);
  useEffect(() => {
    setCutOutcome(null);
  }, [result]);
  const cutReady = autoCutReady(result, derived) && cutSong.song !== null && !analyzing;
  const runAutoCut = useCallback(async () => {
    if (!onAutoCut || cutBusy) return;
    const built = buildAutoCutRequest(result, derived, stemsRef.current, { rounding: cutRounding, replaceExisting: cutReplace });
    if (!built.ok) {
      setCutOutcome({ ok: false, message: built.message, warnings: [] });
      return;
    }
    setCutBusy(true);
    setCutOutcome(null);
    try {
      const out = await onAutoCut(built.request);
      setCutOutcome({ ok: out.ok, message: out.message, warnings: out.ok && out.warnings ? out.warnings : [] });
    } catch (e) {
      setCutOutcome({ ok: false, message: `Auto-Cut fehlgeschlagen: ${e instanceof Error ? e.message : String(e)}`, warnings: [] });
    } finally {
      setCutBusy(false);
    }
  }, [onAutoCut, cutBusy, result, derived, cutRounding, cutReplace]);

  const span = VIEW_SPANS.find((v) => v.id === viewId)?.span ?? null;
  const view = viewWindow(duration, span, playhead);
  const xOf = (t: number) => ((t - view.start) / Math.max(1e-9, view.end - view.start)) * VB_W;

  // Playhead animation while playing.
  useEffect(() => {
    if (!playing) return;
    let handle = 0;
    const raf: (cb: () => void) => number =
      typeof window.requestAnimationFrame === "function" ? (cb) => window.requestAnimationFrame(cb) : (cb) => window.setTimeout(cb, 33);
    const caf: (h: number) => void =
      typeof window.cancelAnimationFrame === "function" ? (h) => window.cancelAnimationFrame(h) : (h) => window.clearTimeout(h);
    const tick = () => {
      const pos = playerRef.current?.position();
      if (pos === null || pos === undefined) return;
      if (pos >= duration) {
        playerRef.current?.stop();
        setPlaying(false);
        setPlayhead(duration);
        return;
      }
      setPlayhead(pos);
      handle = raf(tick);
    };
    handle = raf(tick);
    return () => caf(handle);
  }, [playing, duration]);

  const startPlayback = (from: number) => {
    if (!source?.buffer) return;
    try {
      if (!playerRef.current) playerRef.current = createLabPlayer(audioContextFactory);
      const buffers = [source.buffer, ...stems.filter((s) => s.id !== source.id && s.inMix && s.buffer).map((s) => s.buffer!)];
      const events = markers ? buildClickEvents(markers, { cuts: clickCuts, downbeats: clickDownbeats }) : [];
      playerRef.current.play(buffers, from, (ctxStart) => scheduleClicks(events, from, ctxStart));
      setPlayhead(from);
      setPlaying(true);
    } catch (err) {
      setAnalysisError(err instanceof Error ? err.message : String(err));
    }
  };

  // Click / marker settings change while playing: restart at the current position.
  const restartRef = useRef(false);
  useEffect(() => {
    if (!restartRef.current) {
      restartRef.current = true;
      return;
    }
    if (playing) {
      const pos = playerRef.current?.position() ?? playhead;
      startPlayback(pos);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [clickCuts, clickDownbeats, mode, offsetMs]);

  const seek = (t: number) => {
    const clamped = Math.max(0, Math.min(duration, t));
    if (playing) startPlayback(clamped);
    else setPlayhead(clamped);
  };

  const onWaveClick = (e: React.MouseEvent<HTMLDivElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    if (!(rect.width > 0)) return;
    seek(view.start + ((e.clientX - rect.left) / rect.width) * (view.end - view.start));
  };

  const wavePath = useMemo(() => {
    if (!peaks || !(peaks.duration > 0)) return "";
    const n = peaks.min.length;
    const i0 = Math.max(0, Math.floor((view.start / peaks.duration) * n));
    const i1 = Math.min(n, Math.ceil((view.end / peaks.duration) * n));
    const mid = VB_H / 2;
    const parts: string[] = [];
    for (let i = i0; i < i1; i++) {
      const t = ((i + 0.5) / n) * peaks.duration;
      const x = ((t - view.start) / (view.end - view.start)) * VB_W;
      parts.push(`M${x.toFixed(2)} ${(mid - peaks.max[i] * mid).toFixed(2)}V${(mid - peaks.min[i] * mid).toFixed(2)}`);
    }
    return parts.join("");
  }, [peaks, view.start, view.end]);

  const beatLines: { x: number; down: boolean; key: number }[] = [];
  const cutLines: { x: number; key: number }[] = [];
  if (markers) {
    const [b0, b1] = rangeInView(markers.beatTimes, view.start, view.end);
    for (let i = b0; i < b1; i++) beatLines.push({ x: xOf(markers.beats[i].time), down: markers.beats[i].isDownbeat, key: i });
    const cutTimes = markers.cuts.map((c) => c.time);
    const [c0, c1] = rangeInView(cutTimes, view.start, view.end);
    for (let i = c0; i < c1; i++) cutLines.push({ x: xOf(markers.cuts[i].time), key: markers.cuts[i].sceneIndex });
  }
  const bar1Visible = markers?.bar1 && markers.bar1.time >= view.start && markers.bar1.time <= view.end;

  return (
    <div className="beat-lab-overlay" data-testid={open ? "beat-lab" : "beat-lab-hidden"} hidden={!open} aria-hidden={open ? undefined : true}>
      <div className="beat-lab-card" role="dialog" aria-label="Beat-Slicer Labor" aria-modal="true">
        <header className="beat-lab-head">
          <div>
            <h2>Beat-Slicer Labor</h2>
            <p>
              Testseite fuer den StemBeatSlicer. Ein fertiger Song (MP3 oder WAV) reicht, Stems sind optional. Die Analyse bleibt im Speicher, auch wenn das Labor geschlossen und wieder geoeffnet wird. Nur der Auto-Cut Knopf schreibt ins Projekt (Song auf A1 und Schnitte).
            </p>
          </div>
          <button type="button" className="beat-lab-close" data-testid="beat-lab-close" aria-label="Schliessen" onClick={() => onClose?.()}>
            ×
          </button>
        </header>

        <section className="beat-lab-section" data-testid="beat-lab-stems">
          <div className="beat-lab-row">
            <label className="beat-lab-file">
              Song oder Stems importieren
              <input
                type="file"
                accept="audio/*,.wav,.mp3,.flac,.ogg,.m4a"
                multiple
                data-testid="beat-lab-input"
                onChange={(e) => {
                  if (e.target.files) addFiles(e.target.files);
                  e.target.value = "";
                }}
              />
            </label>
            <span className={validation.ok ? "beat-lab-ok" : "beat-lab-warn"} data-testid="beat-lab-validation" data-code={validation.code}>
              {validation.message}
            </span>
            {stemLimitWarning ? (
              <span className="beat-lab-warn" data-testid="beat-lab-stem-limit">
                {stemLimitWarning}
              </span>
            ) : null}
          </div>
          {stems.length > 0 ? (
            <table className="beat-lab-stem-table">
              <thead>
                <tr>
                  <th>Datei</th>
                  <th>Rolle</th>
                  <th>Status</th>
                  <th>Im Mix</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {stems.map((s) => (
                  <tr key={s.id} data-testid="beat-lab-stem" data-role={s.role}>
                    <td className="beat-lab-name" title={s.name}>
                      {s.name}
                    </td>
                    <td>
                      <select aria-label={`Rolle ${s.name}`} data-testid="beat-lab-role" value={s.role} onChange={(e) => setRole(s.id, e.target.value as StemRole)}>
                        {STEM_ROLES.map((r) => (
                          <option key={r} value={r}>
                            {STEM_ROLE_LABELS[r]}
                          </option>
                        ))}
                      </select>
                    </td>
                    <td>
                      {s.status === "decoding"
                        ? "dekodiert ..."
                        : s.status === "error"
                          ? `Fehler: ${s.error ?? ""}`
                          : `${(s.buffer!.length / s.buffer!.sampleRate).toFixed(2)} s, ${s.buffer!.sampleRate} Hz`}
                    </td>
                    <td>
                      {s.id === source?.id ? (
                        "immer"
                      ) : (
                        <input type="checkbox" aria-label={`Im Mix ${s.name}`} checked={s.inMix} disabled={s.status !== "ready"} onChange={() => toggleMix(s.id)} />
                      )}
                    </td>
                    <td>
                      <button type="button" onClick={() => removeStem(s.id)}>
                        Entfernen
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : null}
        </section>

        <section className="beat-lab-section beat-lab-controls">
          <label>
            Profil{" "}
            <select data-testid="beat-lab-profile" value={profileId} onChange={(e) => changeProfile(e.target.value)}>
              {LAB_PROFILES.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.label}
                </option>
              ))}
            </select>
          </label>
          <button type="button" className="primary" data-testid="beat-lab-analyze" disabled={!validation.ok || analyzing} onClick={() => analyze(profileId)}>
            {analyzing ? "Analyse laeuft ..." : "Analysieren"}
          </button>
          {analyzing ? (
            <button type="button" data-testid="beat-lab-cancel" onClick={cancelAnalysis}>
              Abbrechen
            </button>
          ) : null}
          {analyzing ? (
            <span className="beat-lab-ok" data-testid="beat-lab-analyzing-note">
              Analyse im Hintergrund, die Oberflaeche bleibt bedienbar.
            </span>
          ) : null}
          <fieldset className="beat-lab-mode">
            <legend>Marker</legend>
            <label>
              <input type="radio" name="beat-lab-mode" data-testid="beat-lab-mode-transient" checked={mode === "transient"} onChange={() => setMode("transient")} />
              Transient
            </label>
            <label>
              <input type="radio" name="beat-lab-mode" data-testid="beat-lab-mode-bass" checked={mode === "bass"} onChange={() => setMode("bass")} />
              Bass-Koerper
            </label>
            <label title="Gemessener Versatz Transient zu Bass-Koerper am echten Drum-Stem (PR #26): 54 ms">
              +
              <input
                type="number"
                data-testid="beat-lab-offset"
                min={-MAX_BASS_OFFSET_MS}
                max={MAX_BASS_OFFSET_MS}
                step={1}
                value={offsetMs}
                onChange={(e) => setOffsetMs(Number(e.target.value))}
              />{" "}
              ms
            </label>
          </fieldset>
          <label>
            <input type="checkbox" data-testid="beat-lab-click-cuts" checked={clickCuts} onChange={(e) => setClickCuts(e.target.checked)} />
            Klick auf Schnitte
          </label>
          <label>
            <input type="checkbox" data-testid="beat-lab-click-downbeats" checked={clickDownbeats} onChange={(e) => setClickDownbeats(e.target.checked)} />
            Klick auf Downbeats
          </label>
        </section>

        {analysisError ? (
          <p className="beat-lab-warn" data-testid="beat-lab-error">
            Fehler: {analysisError}
          </p>
        ) : null}

        {result ? (
          <section className="beat-lab-section beat-lab-stats" data-testid="beat-lab-stats">
            <span data-testid="beat-lab-bpm">BPM {result.bpm !== null ? result.bpm.toFixed(2) : "keine"}</span>
            <span>BPM Konfidenz {result.bpmConfidence.toFixed(3)}</span>
            <span>Downbeat Konfidenz {result.downbeatConfidence.toFixed(3)}</span>
            <span>Status {result.status}</span>
            <span data-testid="beat-lab-source" data-kind={sourceKind ?? ""}>
              Quelle: {sourceKind === "drums" ? "Drums Stem (bevorzugt)" : "Song (Mix), ohne Stems"}
            </span>
            <span>
              {result.beats.length} Beats, {result.downbeats.length} Downbeats, {result.scenes.length} Szenen
            </span>
            <span>
              Profil {result.profile.label} ({result.profile.fps} fps)
            </span>
            {result.warnings.length > 0 ? (
              <ul className="beat-lab-warnings" data-testid="beat-lab-warnings">
                {result.warnings.map((w) => (
                  <li key={w}>{w}</li>
                ))}
              </ul>
            ) : null}
          </section>
        ) : null}

        {result && derived ? (
          <section className="beat-lab-section" data-testid="beat-lab-sections-block">
            <h3>Abschnitte</h3>
            {derived.sectionRows.length > 0 ? (
              <table data-testid="beat-lab-sections">
                <thead>
                  <tr>
                    <th>#</th>
                    <th>Label</th>
                    <th>Start</th>
                    <th>Ende</th>
                    <th>Takte</th>
                    <th>Konfidenz</th>
                  </tr>
                </thead>
                <tbody>
                  {derived.sectionRows.map((sec) => (
                    <tr key={sec.index} data-testid="beat-lab-section-row" data-label={sec.label}>
                      <td>{sec.index + 1}</td>
                      <td>{sec.label}</td>
                      <td>{formatTime(sec.startTime)}</td>
                      <td>{formatTime(sec.endTime)}</td>
                      <td>
                        {sec.startBar + 1} bis {sec.endBar}
                      </td>
                      <td>{sec.confidence.toFixed(2)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : null}
            {derived.sectionsNote ? (
              <p className="beat-lab-warn" data-testid="beat-lab-sections-note">
                {derived.sectionsNote}
              </p>
            ) : null}
            {derived.sections && derived.sections.warnings.length > 0 ? (
              <ul className="beat-lab-warnings" data-testid="beat-lab-sections-warnings">
                {derived.sections.warnings.map((w) => (
                  <li key={w}>{w}</li>
                ))}
              </ul>
            ) : null}
            <p data-testid="beat-lab-frame-scenes">
              {derived.frameSceneCount !== null
                ? `Frame Engine Plan: ${derived.frameSceneCount} Szenen bei ${LAB_PLAN_FPS} fps`
                : (derived.frameNote ?? "Frame Engine Plan nicht moeglich.")}
            </p>
          </section>
        ) : null}

        {onAutoCut ? (
          <section className="beat-lab-section">
            <div className="beat-lab-autocut" data-testid="beat-lab-autocut-block">
              <div className="beat-lab-row">
                <button type="button" className="primary" data-testid="beat-lab-autocut" disabled={!cutReady || cutBusy} onClick={() => void runAutoCut()}>
                  {cutBusy ? "Auto-Cut laeuft" : "Auto-Cut"}
                </button>
                <label>
                  Rundung
                  <select data-testid="beat-lab-autocut-rounding" value={cutRounding} onChange={(e) => setCutRounding(e.target.value === "ceil" ? "ceil" : "nearest")}>
                    <option value="nearest">Naechster Frame</option>
                    <option value="ceil">Aufrunden</option>
                  </select>
                </label>
                <label>
                  <input type="checkbox" data-testid="beat-lab-autocut-replace" checked={cutReplace} onChange={(e) => setCutReplace(e.target.checked)} />
                  Vorhandenes ersetzen
                </label>
              </div>
              <p className="beat-lab-note" data-testid="beat-lab-autocut-hint">
                Legt den Song auf Spur A1 und schneidet das Projekt nach den Abschnitten. Alles zusammen ist ein Rueckgaengig Schritt.
              </p>
              {cutSong.warning ? (
                <p className="beat-lab-warn" data-testid="beat-lab-autocut-warning">
                  {cutSong.warning}
                </p>
              ) : null}
              {cutOutcome ? (
                <p className={cutOutcome.ok ? "beat-lab-ok" : "beat-lab-warn"} data-testid="beat-lab-autocut-result" data-ok={cutOutcome.ok ? "1" : "0"}>
                  {cutOutcome.message}
                </p>
              ) : null}
              {cutOutcome && cutOutcome.warnings.length > 0 ? (
                <ul className="beat-lab-warn" data-testid="beat-lab-autocut-warnings">
                  {cutOutcome.warnings.map((line) => (
                    <li key={line}>{line}</li>
                  ))}
                </ul>
              ) : null}
            </div>
          </section>
        ) : null}

        {source?.buffer ? (
          <section className="beat-lab-section">
            <div className="beat-lab-row">
              <button type="button" data-testid="beat-lab-play" onClick={() => (playing ? stopPlayback() : startPlayback(playhead))}>
                {playing ? "Stopp" : "Abspielen"}
              </button>
              <button type="button" onClick={() => seek(0)}>
                Zum Anfang
              </button>
              {markers?.bar1 ? (
                <button type="button" data-testid="beat-lab-goto-bar1" onClick={() => seek(markers.bar1!.time)}>
                  Zu Takt 1
                </button>
              ) : null}
              <span className="beat-lab-time" data-testid="beat-lab-playhead">
                {formatTime(playhead)} / {formatTime(duration)}
              </span>
              <label>
                Ansicht{" "}
                <select data-testid="beat-lab-view" value={viewId} onChange={(e) => setViewId(e.target.value)}>
                  {VIEW_SPANS.map((v) => (
                    <option key={v.id} value={v.id}>
                      {v.label}
                    </option>
                  ))}
                </select>
              </label>
            </div>
            <div className="beat-lab-wave" data-testid="beat-lab-wave" onClick={onWaveClick}>
              <svg viewBox={`0 0 ${VB_W} ${VB_H}`} preserveAspectRatio="none" width="100%" height="100%">
                <path d={wavePath} className="beat-lab-wave-path" />
                {beatLines.map((b) => (
                  <line
                    key={`b${b.key}`}
                    x1={b.x}
                    x2={b.x}
                    y1={b.down ? 0 : VB_H * 0.7}
                    y2={VB_H}
                    className={b.down ? "beat-lab-downbeat" : "beat-lab-beat"}
                    data-testid={b.down ? "beat-lab-downbeat" : "beat-lab-beat"}
                  />
                ))}
                {cutLines.map((c) => (
                  <line key={`c${c.key}`} x1={c.x} x2={c.x} y1={0} y2={VB_H} className="beat-lab-cut" data-testid="beat-lab-cut" />
                ))}
                {bar1Visible ? <line x1={xOf(markers!.bar1!.time)} x2={xOf(markers!.bar1!.time)} y1={0} y2={VB_H} className="beat-lab-bar1-line" /> : null}
                <line x1={xOf(playhead)} x2={xOf(playhead)} y1={0} y2={VB_H} className="beat-lab-playhead" data-testid="beat-lab-playhead-line" />
              </svg>
              {bar1Visible ? (
                <span className="beat-lab-bar1" data-testid="beat-lab-bar1" style={{ left: `${(xOf(markers!.bar1!.time) / VB_W) * 100}%` }}>
                  Takt 1
                </span>
              ) : null}
            </div>
            <p className="beat-lab-legend">
              Grau: Beat. Gelb: Downbeat. Rot: Szenenschnitt. Gruen: Takt 1. Weiss: Abspielposition.
              {mode === "bass" ? ` Anzeige um +${offsetMs} ms verschoben (Bass-Koerper), Analyse unveraendert.` : ""}
            </p>
          </section>
        ) : null}

        {result ? (
          <section className="beat-lab-section beat-lab-scenes">
            <table data-testid="beat-lab-scenes">
              <thead>
                <tr>
                  <th>#</th>
                  <th>Start</th>
                  <th>Ende</th>
                  <th>Dauer</th>
                  <th>Frames</th>
                  <th>Rest</th>
                  <th>Energie</th>
                  <th>Takt / Schlag</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.index} data-testid="beat-lab-scene-row" onClick={() => seek(r.displayStart)} className="beat-lab-scene-row">
                    <td>{r.index + 1}</td>
                    <td>{formatTime(r.startTime)}</td>
                    <td>{formatTime(r.endTime)}</td>
                    <td>{r.duration.toFixed(3)} s</td>
                    <td>{r.frameCount}</td>
                    <td>{r.frameResidual.toFixed(3)} s</td>
                    <td>{r.energy.toFixed(2)}</td>
                    <td>{r.barLabel}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
        ) : null}
      </div>
    </div>
  );
}

export default BeatSlicerLab;
