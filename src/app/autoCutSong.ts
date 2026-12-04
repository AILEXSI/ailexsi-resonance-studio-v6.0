/**
 * Song import + Auto-Cut as ONE undo step (PR-C host side).
 *
 * `applySongAndAutoCut(session, request)`:
 *   1. plans the cut (pure planAutoCut, defaults: sourceMode auto, nearest, drop energy 0.75) from the
 *      Lab analysis and the project's media pool,
 *   2. dry-runs the apply on the project so every typed error comes BEFORE anything is imported,
 *   3. imports the song as an audio asset with the existing mechanism (importMediaFile + persistAssetBlob)
 *      and places it on A1 at 0, unless the same song (name, duration, size) is already there,
 *   4. applies the plan with applyAutoCut (PR-B),
 *   5. collapses everything into ONE history entry: the song import has no withHistory of its own here
 *      (importFiles would add one entry per file and place the clip at the end of the lane), the
 *      history stack just gets the project from before the whole operation.
 * On any error the original session object is returned untouched (no history entry). An imported blob
 * that was already persisted is deleted again. The plan is checked against the song asset on every apply
 * (options.song, AUTOCUT_SONG_MISMATCH), also in the dry run. A1 clips that touch the song range are
 * trimmed like PR-B trims V1 (same id, `~r` for a split) when `replaceExisting` is set, otherwise the call fails
 * with AUTOCUT_A1_BELEGT, also when the song already sits on A1. The ok result carries `cleanup()` for a result
 * the caller throws away (it deletes the freshly persisted blob and revokes the object URL).
 *
 * The song on A1 is what makes VIS read the real analyser vector: Preview and export build the mix PCM from
 * project audio clips, and without a clip VIS would fall back to the 120 BPM metronome.
 *
 * All user facing texts are German. No Math.random, no wall clock in here (persistAssetBlob stamps savedAt).
 */

import { planAutoCut, type AutoCutInput, type AutoCutOptions, type AutoCutPlan, type AutoCutPoolAsset } from "../ai-video/autoCutPlanner";
import { autoCutProject, type AutoCutApplyWarning } from "../ai-video/autoCutApply";
import { importMediaFile, type ProbeFn } from "../core/media";
import { applyNormalizedFades } from "../core/fades";
import { clipEndMs, clipIsEnabled, clipIsLocked, sourceTimeAt, type Clip, type MediaAsset, type Project } from "../core/models";
import { livingLinkedMate } from "../core/link";
import { persistAssetBlob } from "../core/persistence";
import { placeAsset, pushHistory } from "../core/timeline";
import { applyAutoCutDetailed, type Session } from "./session";
import { buildAutoGridMarkers, replaceAutoGridMarkers, type AutoGridMarkerCounts } from "./autoCutGridMarkers";

export type AutoCutRounding = "nearest" | "ceil";

export interface AutoCutSongFile {
  file: File;
  /** Which lab stem the file is. 'drums' means no full mix was loaded. */
  kind: "mix" | "drums";
}

export interface AutoCutRequest {
  /** Beats, sections and scene energy from the Lab. The pool is filled from the project here. */
  input: AutoCutInput;
  song: AutoCutSongFile;
  rounding: AutoCutRounding;
  replaceExisting: boolean;
}

export type AutoCutSongErrorCode =
  | "AUTOCUT_SONG_FEHLT"
  | "AUTOCUT_SONG_KEIN_AUDIO"
  | "AUTOCUT_SONG_LESEFEHLER"
  | "AUTOCUT_SONG_LAENGE"
  | "AUTOCUT_KEIN_A1"
  | "AUTOCUT_A1_BELEGT"
  | "AUTOCUT_A1_GESPERRT"
  | "AUTOCUT_A1_VERKNUEPFT"
  | "AUTOCUT_PLAN_FEHLER"
  | "AUTOCUT_SPEICHER_FEHLER"
  | "AUTOCUT_ANWENDEN_FEHLER";

export interface AutoCutSongError {
  code: string;
  message: string;
}

export interface AutoCutSongReport {
  /** German lines for the typed apply warnings (mute outside clips, VIS covered, V1 under V2). */
  warnings: string[];
  songImported: boolean;
  songAlreadyOnA1: boolean;
  shots: number;
  sections: number;
  sourceModeUsed: "vis" | "pool";
  visShots: number;
  mediaShots: number;
  /** B: auto grid markers written in this undo step (downbeats "DB", section starts "ABS:<label>"). */
  gridMarkers?: AutoGridMarkerCounts;
}

export type AutoCutSongOutcome =
  | {
      ok: true;
      session: Session;
      message: string;
      report: AutoCutSongReport;
      /** German warning lines, also in `report.warnings`. */
      warnings: string[];
      /** Undo the side effects outside the project when the caller discards this result (blob in the store, object URL). Idempotent. */
      cleanup: () => Promise<void>;
    }
  | { ok: false; session: Session; error: AutoCutSongError; message: string };

const DURATION_TOLERANCE_MS = 20;
const SONG_LENGTH_TOLERANCE_MS = 1000;

const PLAN_ERRORS: Readonly<Record<string, string>> = {
  INVALID_INPUT: "Die Analyse ist fuer den Auto-Cut ungueltig.",
  INVALID_OPTIONS: "Die Auto-Cut Optionen sind ungueltig.",
  INVALID_POOL: "Die Projektmedien sind fuer den Auto-Cut ungueltig.",
  POOL_EMPTY: "Keine brauchbaren Video oder Bild Medien im Projekt.",
  NO_BEATS: "Kein Beat Raster vorhanden.",
  NO_SECTIONS: "Keine Abschnitte vorhanden.",
  TOO_SHORT: "Der Song ist zu kurz fuer den Auto-Cut.",
};

const APPLY_ERRORS: Readonly<Record<string, string>> = {
  AUTOCUT_INVALID_PLAN: "Der Schnittplan ist ungueltig.",
  AUTOCUT_INVALID_OPTIONS: "Die Optionen fuer das Anwenden sind ungueltig.",
  AUTOCUT_ASSET_MISSING: "Ein Medium aus dem Schnittplan fehlt im Projekt.",
  AUTOCUT_NO_V1: "Das Projekt hat keine Spur V1.",
  AUTOCUT_TARGET_NOT_EMPTY: "Im Schnittbereich liegen schon Clips oder VIS Events. Mit dem Haken bei Vorhandenes ersetzen werden sie ersetzt.",
  AUTOCUT_TARGET_LOCKED: "Ein gesperrter Clip liegt im Schnittbereich. Bitte erst entsperren.",
  AUTOCUT_TARGET_LINKED: "Ein Clip im Schnittbereich ist mit einem Audio Clip verknuepft. Bitte erst trennen oder entfernen.",
  AUTOCUT_ID_COLLISION: "Eine ID ist im Projekt schon vergeben. Bitte Vorhandenes ersetzen waehlen oder die alten Auto-Cut Objekte entfernen.",
  AUTOCUT_SONG_MISMATCH: "Der Schnittplan passt nicht zur Song Datei im Projekt (andere Laenge oder Song fehlt). Bitte die Datei analysieren, die auf A1 liegen soll.",
  AUTOCUT_CLIP_NOT_SANITARY: "Ein neuer Clip waere beim Laden des Projekts veraendert worden. Es wurde nichts angewendet.",
};

const SPEICHER_TEXT =
  "Der Song konnte nicht im Projektspeicher abgelegt werden. Bitte freien Speicherplatz pruefen und noch einmal versuchen. Das Projekt wurde nicht veraendert.";

/** German lines for the typed apply warnings. No dashes, plain sentences. */
export function warningLines(warnings: readonly AutoCutApplyWarning[]): string[] {
  const out: string[] = [];
  for (const w of warnings) {
    if (w.code === "AUTOCUT_V1_MUTE_AFFECTS_OUTSIDE_CLIPS") {
      out.push(`Spur V1 wurde stumm geschaltet. Dadurch sind auch ${w.count} eigene Video Clips mit Ton ausserhalb des Schnittbereichs stumm.`);
    } else if (w.code === "AUTOCUT_VIS_COVERED_BY_V1") {
      out.push(`${w.count} Clips auf V1 liegen ueber VIS Schnitten. Dort ist der Clip zu sehen, nicht das VIS Bild.`);
    } else if (w.code === "AUTOCUT_VIS_COVERED_BY_V2") {
      out.push(`${w.count} Clips auf V2 liegen ueber VIS Schnitten. Dort ist der Clip zu sehen, nicht das VIS Bild.`);
    } else if (w.code === "AUTOCUT_V1_UNDER_V2") {
      out.push(`${w.count} Clips auf V2 liegen vor neuen Schnitten auf V1 und verdecken sie.`);
    } else if (w.code === "AUTOCUT_SONG_NOT_VERIFIED") {
      out.push("Der Schnittplan wurde nicht gegen den Song geprueft.");
    }
  }
  return out;
}

/**
 * Clears `[rs, re)` on one audio lane the way PR-B clears V1: clips inside are removed, clips that stick out are trimmed and
 * keep their id, a clip spanning the whole range is split and the right part gets `<id>~r`. Pure, never mutates.
 */
export function trimLaneRange(clips: readonly Clip[], hits: readonly Clip[], rs: number, re: number): { clips: Clip[]; removed: number; trimmed: number } | { collision: string } {
  const hit = new Set(hits.map((c) => c.id));
  const ids = new Set(clips.map((c) => c.id));
  const out: Clip[] = [];
  let removed = 0;
  let trimmed = 0;
  for (const c of clips) {
    if (!hit.has(c.id)) {
      out.push(c);
      continue;
    }
    const end = clipEndMs(c);
    const pieces: Clip[] = [];
    if (c.startMs < rs) pieces.push(applyNormalizedFades({ ...c, durationMs: rs - c.startMs, sourceOutMs: sourceTimeAt(c, rs) }));
    if (end > re) {
      const rightId = c.startMs < rs ? `${c.id}~r` : c.id;
      if (rightId !== c.id && ids.has(rightId)) return { collision: rightId };
      pieces.push(applyNormalizedFades({ ...c, id: rightId, startMs: re, durationMs: end - re, sourceInMs: sourceTimeAt(c, re) }));
    }
    if (pieces.length === 0) removed += 1;
    else {
      trimmed += 1;
      out.push(...pieces);
    }
  }
  return { clips: out, removed, trimmed };
}

/** The session after a finished Auto-Cut applied onto the CURRENT session, or null when the project changed meanwhile. */
export function mergeAutoCutResult(current: Session, before: Session, result: Session): Session | null {
  if (current.project !== before.project || current.history !== before.history) return null;
  return { ...current, project: result.project, history: result.history, status: result.status, error: null };
}

function failure(session: Session, code: string, message: string): AutoCutSongOutcome {
  return { ok: false, session, error: { code, message }, message };
}

/** Video and image assets of the project as plain pool data (audio is ignored by the planner anyway). */
export function poolFromProject(project: Project): AutoCutPoolAsset[] {
  return project.assets.map((a) => ({
    id: a.id,
    kind: a.kind,
    durationMs: a.durationMs,
    missing: a.missing === true,
  }));
}

function sameSong(existing: MediaAsset, candidate: MediaAsset, existingSize: number | null, fileSize: number): boolean {
  if (existing.kind !== "audio" || existing.missing) return false;
  if (existing.name !== candidate.name) return false;
  if (Math.abs(existing.durationMs - candidate.durationMs) > DURATION_TOLERANCE_MS) return false;
  return existingSize !== null && existingSize === fileSize;
}

async function findExistingSong(session: Session, candidate: MediaAsset, file: File): Promise<MediaAsset | null> {
  for (const a of session.project.assets) {
    if (a.kind !== "audio" || a.name !== candidate.name) continue;
    let size: number | null = null;
    try {
      const rec = await session.store.get(a.blobId);
      size = rec ? rec.blob.size : null;
    } catch {
      size = null;
    }
    if (sameSong(a, candidate, size, file.size)) return a;
  }
  return null;
}

/** True when this exact song already sits on A1 from 0 to its end. */
function songClipOnA1(project: Project, asset: MediaAsset): Clip | undefined {
  return project.clips.find(
    (c) =>
      c.trackId === "A1" &&
      c.assetId === asset.id &&
      clipIsEnabled(c) &&
      c.startMs === 0 &&
      c.sourceInMs === 0 &&
      c.durationMs >= asset.durationMs - DURATION_TOLERANCE_MS,
  );
}

function plainFailure(session: Session, code: AutoCutSongErrorCode, message: string): AutoCutSongOutcome {
  return failure(session, code, message);
}

function sourceText(report: { sourceModeUsed: "vis" | "pool"; visShots: number; mediaShots: number }): string {
  if (report.sourceModeUsed === "vis") return "VIS Szenen";
  return report.visShots > 0 ? `Projektmedien auf V1 mit VIS Fueller (${report.visShots} Schnitte)` : "Projektmedien auf V1";
}

export function resultMessage(report: AutoCutSongReport, drumsOnly: boolean): string {
  const song = report.songAlreadyOnA1 ? "Song lag schon auf A1." : "Song auf A1 importiert.";
  const warn = drumsOnly ? " Hinweis: Es war nur ein Drums Stem geladen, er liegt als Song auf A1." : "";
  return `Auto-Cut fertig: ${report.shots} Schnitte, ${report.sections} Abschnitte, Quelle: ${sourceText(report)}. ${song}${warn} Alles ist ein Rueckgaengig Schritt.`;
}

export async function applySongAndAutoCut(
  session: Session,
  request: AutoCutRequest,
  probe?: ProbeFn,
  planOptions: Partial<AutoCutOptions> = {},
): Promise<AutoCutSongOutcome> {
  const fail = (code: AutoCutSongErrorCode | string, message: string) => failure(session, code, message);
  if (!request || !request.song || !request.song.file || !request.input) {
    return fail("AUTOCUT_SONG_FEHLT", "Keine Song Datei vorhanden. Bitte den Song im Labor importieren.");
  }
  const project = session.project;
  if (!project.tracks.some((t) => t.id === "A1" && t.kind === "audio")) {
    return fail("AUTOCUT_KEIN_A1", "Das Projekt hat keine Spur A1.");
  }

  // 1. probe the song (does not touch the project) and dedupe. The song asset id and duration are known
  // from here on, so every later plan or apply call is checked against them (options.song).
  let candidate: MediaAsset;
  try {
    candidate = await importMediaFile(request.song.file, probe);
  } catch (e) {
    return plainFailure(session, "AUTOCUT_SONG_LESEFEHLER", `Der Song konnte nicht gelesen werden: ${e instanceof Error ? e.message : String(e)}`);
  }
  const revoke = (a: MediaAsset) => {
    if (a.objectUrl && typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") URL.revokeObjectURL(a.objectUrl);
  };
  if (candidate.kind !== "audio") {
    revoke(candidate);
    return plainFailure(session, "AUTOCUT_SONG_KEIN_AUDIO", "Die Song Datei ist keine Audio Datei.");
  }
  const existing = await findExistingSong(session, candidate, request.song.file);
  const asset = existing ?? candidate;
  if (existing) revoke(candidate);
  const alreadyOnA1 = existing ? songClipOnA1(project, existing) : undefined;

  // A freshly probed candidate that is not used must give its object URL back.
  const release = () => {
    if (!existing) revoke(candidate);
  };
  // The song file must be the analysed song: the file length may differ from the analysis only by decoder rounding.
  if (Math.abs(asset.durationMs - request.input.duration * 1000) > SONG_LENGTH_TOLERANCE_MS) {
    release();
    return fail("AUTOCUT_SONG_LAENGE", "Die Song Datei passt nicht zur Analyse (andere Laenge). Bitte die Datei analysieren, die auf A1 liegen soll.");
  }

  // 2. plan (pure)
  const planned = planAutoCut(
    { ...request.input, pool: poolFromProject(project) },
    { sourceMode: "auto", rounding: request.rounding, dropBeatEnergyThreshold: 0.75, timelineOffsetMs: 0, ...planOptions },
  );
  if (!planned.ok) {
    release();
    return fail("AUTOCUT_PLAN_FEHLER", PLAN_ERRORS[planned.error.code] ?? `Planungsfehler: ${planned.error.code}`);
  }
  const plan: AutoCutPlan = planned.plan;
  const songOption = { assetId: asset.id, durationMs: asset.durationMs };

  // 3. dry run of the apply, typed error before anything is imported. The song check is on: the candidate asset is
  // part of the dry run project, so a plan that does not fit the song is refused here as well.
  const dryProject: Project = existing ? project : { ...project, assets: [...project.assets, candidate] };
  const dry = autoCutProject(dryProject, plan, { replaceExisting: request.replaceExisting, song: songOption });
  if (!dry.ok) {
    release();
    return fail(dry.error.code, APPLY_ERRORS[dry.error.code] ?? `Anwenden nicht moeglich: ${dry.error.code}`);
  }

  // A1 must be free in the song range, except for this very song. Other A1 clips are trimmed (replaceExisting) or refuse the call,
  // also when the song is already on A1.
  let workProject: Project = project;
  {
    const songEnd = asset.durationMs;
    const hits = project.clips.filter((c) => c.trackId === "A1" && c.id !== alreadyOnA1?.id && c.startMs < songEnd && clipEndMs(c) > 0);
    if (hits.length > 0) {
      if (!request.replaceExisting) {
        release();
        return plainFailure(session, "AUTOCUT_A1_BELEGT", "Spur A1 ist im Songbereich nicht leer. Haken bei Vorhandenes ersetzen setzen oder A1 leeren.");
      }
      for (const c of hits) {
        if (clipIsLocked(c)) {
          release();
          return plainFailure(session, "AUTOCUT_A1_GESPERRT", "Ein gesperrter Clip liegt auf A1. Bitte erst entsperren.");
        }
        if (livingLinkedMate(project, c.id)) {
          release();
          return plainFailure(session, "AUTOCUT_A1_VERKNUEPFT", "Ein Clip auf A1 ist mit einem Video Clip verknuepft. Bitte erst trennen oder entfernen.");
        }
      }
      const cleared = trimLaneRange(project.clips, hits, 0, songEnd);
      if ("collision" in cleared) {
        release();
        return fail("AUTOCUT_ID_COLLISION", APPLY_ERRORS["AUTOCUT_ID_COLLISION"]!);
      }
      workProject = { ...project, clips: cleared.clips };
    }
  }

  // 4. place the song on A1 at 0 (no history entry of its own)
  let persistedBlobId: string | null = null;
  let cleaned = false;
  const cleanup = async (): Promise<void> => {
    if (cleaned) return;
    cleaned = true;
    if (persistedBlobId) await session.store.delete(persistedBlobId).catch(() => undefined);
    if (!existing) revoke(candidate);
  };
  if (!alreadyOnA1) {
    if (!existing) {
      if (!candidate.missing) {
        try {
          await persistAssetBlob(session.store, candidate, request.song.file);
          persistedBlobId = candidate.blobId;
        } catch {
          // quota or store failure: nothing in the project, give the URL back, drop a half written record, fixed German text
          await session.store.delete(candidate.blobId).catch(() => undefined);
          revoke(candidate);
          return fail("AUTOCUT_SPEICHER_FEHLER", SPEICHER_TEXT);
        }
      }
      workProject = { ...workProject, assets: [...workProject.assets, candidate] };
    }
    const placed = placeAsset(workProject, asset.id, "A1", 0);
    if (placed.error || !placed.clip) {
      await cleanup();
      return fail("AUTOCUT_ANWENDEN_FEHLER", `Der Song konnte nicht auf A1 gelegt werden: ${placed.error ?? "unbekannt"}`);
    }
    workProject = placed.project;
  }

  // 5. apply the plan on the project with the song, then collapse to ONE history entry
  const working: Session = { ...session, project: workProject };
  const detailed = applyAutoCutDetailed(working, plan, { replaceExisting: request.replaceExisting, song: songOption });
  const applied = detailed.session;
  if (applied.history === working.history || !detailed.summary) {
    await cleanup();
    const code = detailed.error?.code ?? (applied.error ?? "").split(":")[0] ?? "";
    return fail(code || "AUTOCUT_ANWENDEN_FEHLER", APPLY_ERRORS[code] ?? `Anwenden nicht moeglich: ${applied.error ?? "unbekannt"}`);
  }
  // the warnings of the apply that really ran (passed through from the session), not of the dry run
  const warnings = warningLines(detailed.summary.warnings);
  const report: AutoCutSongReport = {
    warnings,
    songImported: !alreadyOnA1 && !existing,
    songAlreadyOnA1: Boolean(alreadyOnA1),
    shots: plan.stats.shotCount,
    sections: plan.sections.length,
    sourceModeUsed: plan.sourceModeUsed,
    visShots: plan.stats.visShots,
    mediaShots: plan.stats.mediaShots,
  };
  const message = resultMessage(report, request.song.kind === "drums");
  // 6. B: downbeats + section boundaries as project markers, inside the same single history entry below.
  // Previous auto markers in the song range are replaced (no duplicates), user markers stay.
  const gridRangeEnd = asset.durationMs;
  const grid = replaceAutoGridMarkers(applied.project, buildAutoGridMarkers(request.input, 0, gridRangeEnd), 0, gridRangeEnd);
  const gridNote = ` ${grid.counts.downbeats} Downbeat Marker und ${grid.counts.sections} Abschnitts Marker gesetzt.`;
  const finalSession: Session = {
    ...applied,
    project: grid.project,
    history: pushHistory(session.history, session.project),
    status: message + gridNote,
    error: null,
  };
  return { ok: true, session: finalSession, message: message + gridNote, report: { ...report, gridMarkers: grid.counts }, warnings, cleanup };
}
