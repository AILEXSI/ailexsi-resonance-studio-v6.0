/**
 * B: Auto-Cut grid markers (downbeats + section boundaries) as project markers.
 *
 * Pure helpers, no history of their own: `applySongAndAutoCut` adds them to the project of its ONE
 * undo step. Markers are recognised by a stable id prefix (`acgrid-db-`, `acgrid-abs-`), so the user's
 * own markers (id `mk_...`) are never touched. Labels: "DB" and "ABS:<label>" (e.g. "ABS:intro").
 * schemaVersion stays 5: the marker model {id, timeMs, label} is unchanged.
 */

import type { AutoCutInput } from "../ai-video/autoCutPlanner";
import type { Marker, Project } from "../core/models";

export const AUTO_DOWNBEAT_ID_PREFIX = "acgrid-db-";
export const AUTO_SECTION_ID_PREFIX = "acgrid-abs-";
export const AUTO_DOWNBEAT_LABEL = "DB";
export const AUTO_SECTION_LABEL_PREFIX = "ABS:";

export function isAutoDownbeatMarker(m: Pick<Marker, "id">): boolean {
  return m.id.startsWith(AUTO_DOWNBEAT_ID_PREFIX);
}

export function isAutoSectionMarker(m: Pick<Marker, "id">): boolean {
  return m.id.startsWith(AUTO_SECTION_ID_PREFIX);
}

export function isAutoGridMarker(m: Pick<Marker, "id">): boolean {
  return isAutoDownbeatMarker(m) || isAutoSectionMarker(m);
}

/** Timeline ms of the Auto-Cut downbeat markers, ascending (the Arrange click source). */
export function autoDownbeatTimesMs(project: Pick<Project, "markers">): number[] {
  return project.markers
    .filter(isAutoDownbeatMarker)
    .map((m) => m.timeMs)
    .sort((a, b) => a - b);
}

export interface AutoGridMarkerCounts {
  downbeats: number;
  sections: number;
}

const secToMs = (sec: number): number => Math.round(sec * 1000);

/**
 * Downbeat markers (beatPosition 1) and one marker per section start inside the song range
 * [rangeStartMs, rangeEndMs]. Deterministic ids, no duplicates at the same time within one kind.
 */
export function buildAutoGridMarkers(input: Pick<AutoCutInput, "beats" | "sections">, rangeStartMs: number, rangeEndMs: number): Marker[] {
  const out: Marker[] = [];
  const inRange = (t: number) => t >= rangeStartMs && t <= rangeEndMs;
  const seenDb = new Set<number>();
  let dbIndex = 0;
  const beats = [...input.beats].filter((b) => b.beatPosition === 1 && Number.isFinite(b.time)).sort((a, b) => a.time - b.time);
  for (const b of beats) {
    const t = secToMs(b.time);
    if (!inRange(t) || seenDb.has(t)) continue;
    seenDb.add(t);
    out.push({ id: `${AUTO_DOWNBEAT_ID_PREFIX}${dbIndex++}`, timeMs: t, label: AUTO_DOWNBEAT_LABEL });
  }
  const seenAbs = new Set<number>();
  let absIndex = 0;
  const sections = [...input.sections].filter((s) => Number.isFinite(s.startTime)).sort((a, b) => a.startTime - b.startTime);
  for (const s of sections) {
    const t = secToMs(s.startTime);
    if (!inRange(t) || seenAbs.has(t)) continue;
    seenAbs.add(t);
    out.push({ id: `${AUTO_SECTION_ID_PREFIX}${absIndex++}`, timeMs: t, label: `${AUTO_SECTION_LABEL_PREFIX}${s.label}` });
  }
  return out;
}

/**
 * Returns the project with the auto grid markers in the song range replaced by `fresh`.
 * Previous auto markers outside the song range and all user markers stay. If an id of a fresh
 * marker is already taken by a kept marker, the fresh id gets a suffix.
 */
export function replaceAutoGridMarkers(project: Project, fresh: readonly Marker[], rangeStartMs: number, rangeEndMs: number): { project: Project; counts: AutoGridMarkerCounts } {
  const kept = project.markers.filter((m) => !(isAutoGridMarker(m) && m.timeMs >= rangeStartMs && m.timeMs <= rangeEndMs));
  const used = new Set(kept.map((m) => m.id));
  const added: Marker[] = [];
  for (const m of fresh) {
    let id = m.id;
    let n = 1;
    while (used.has(id)) id = `${m.id}x${n++}`;
    used.add(id);
    added.push({ ...m, id });
  }
  const markers = [...kept, ...added].sort((a, b) => a.timeMs - b.timeMs);
  return {
    project: { ...project, markers },
    counts: { downbeats: added.filter(isAutoDownbeatMarker).length, sections: added.filter(isAutoSectionMarker).length },
  };
}
