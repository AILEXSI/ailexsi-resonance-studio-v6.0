/**
 * Lab side of Auto-Cut (PR-C): which loaded file becomes the song on A1, and the request the
 * host (App) turns into song import + planAutoCut + applyAutoCut. Pure, German user texts.
 */
import { autoCutInputFrom } from "../../ai-video/autoCutPlanner.ts";
import type { StemBeatSlicerResult } from "../../ai-video/stemBeatSlicer.ts";
import type { AutoCutRequest, AutoCutRounding } from "../../app/autoCutSong.ts";
import type { LabDerived, LabStem } from "./labModel.ts";

export type { AutoCutRequest, AutoCutRounding };

/** What the host tells the Lab after a click: one German line, ok or error. */
export type AutoCutHostOutcome = { ok: true; message: string; warnings?: string[] } | { ok: false; message: string };

export type AutoCutHandler = (request: AutoCutRequest) => Promise<AutoCutHostOutcome>;

export const DRUMS_ONLY_WARNING =
  "Nur ein Drums Stem geladen: Er wird als Song auf A1 gelegt. Fuer den vollen Ton besser den fertigen Song laden.";

/** The full mix (role mix) wins; without it the drums stem is used and the caller must warn. */
export function pickAutoCutSong(stems: readonly LabStem[]): { song: AutoCutRequest["song"] | null; warning: string | null } {
  const ready = (s: LabStem) => s.status === "ready" && s.file instanceof File;
  const mix = stems.find((s) => s.role === "mix" && ready(s));
  if (mix) return { song: { file: mix.file as File, kind: "mix" }, warning: null };
  const drums = stems.find((s) => s.role === "drums" && ready(s));
  if (drums) return { song: { file: drums.file as File, kind: "drums" }, warning: DRUMS_ONLY_WARNING };
  return { song: null, warning: null };
}

/** Sections with status OK, shown for the current analysis source. */
export function autoCutReady(result: StemBeatSlicerResult | null, derived: LabDerived | null): boolean {
  return Boolean(result && result.status === "OK" && derived && derived.sections && derived.sections.status === "OK" && derived.sectionRows.length > 0);
}

export function buildAutoCutRequest(
  result: StemBeatSlicerResult | null,
  derived: LabDerived | null,
  stems: readonly LabStem[],
  options: { rounding: AutoCutRounding; replaceExisting: boolean },
): { ok: true; request: AutoCutRequest; warning: string | null } | { ok: false; message: string } {
  if (!result || !autoCutReady(result, derived) || !derived?.sections) {
    return { ok: false, message: "Erst analysieren: Auto-Cut braucht eine gelungene Analyse mit Abschnitten." };
  }
  const { song, warning } = pickAutoCutSong(stems);
  if (!song) return { ok: false, message: "Keine Song Datei vorhanden. Bitte den Song oder einen Drums Stem importieren." };
  return {
    ok: true,
    request: { input: autoCutInputFrom(result, derived.sections), song, rounding: options.rounding, replaceExisting: options.replaceExisting },
    warning,
  };
}
