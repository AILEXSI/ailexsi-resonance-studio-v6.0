/**
 * Apply step for scene planner proposals. Separate from the planner on purpose:
 * the planner only proposes, this is the one place that touches a session.
 *
 * A proposal becomes ONE undoable step through the session withHistory path
 * (applyMarkerBatch): one marker at each section start, label "<label>: <prompt>".
 * Markers are an existing project field, so schemaVersion stays 5 and nothing new is persisted.
 * Flag off: the session is returned unchanged with an error text.
 */

import { applyMarkerBatch, type Session } from "../app/session";
import { isScenePlannerEnabled, SCENE_PLANNER_FLAG_KEY, type ScenePlanProposal } from "./ollamaScenePlanner.ts";

export const MAX_APPLY_MARKERS = 64;
export const MAX_MARKER_LABEL = 120;

export interface PlannerMarker {
  timeMs: number;
  label: string;
}

/** Pure, deterministic mapping of a proposal to marker data (no side effects). */
export function proposalToMarkers(proposal: ScenePlanProposal): PlannerMarker[] {
  return proposal.sections.slice(0, MAX_APPLY_MARKERS).map((s) => {
    const label = `${s.label}: ${s.prompt}`.replace(/\s+/g, " ").trim();
    return {
      timeMs: Math.max(0, Math.round(s.startTime * 1000)),
      label: label.length > MAX_MARKER_LABEL ? `${label.slice(0, MAX_MARKER_LABEL - 1)}…` : label,
    };
  });
}

export function applySceneProposal(
  session: Session,
  proposal: ScenePlanProposal,
  options: { enabled?: boolean } = {},
): Session {
  const enabled = options.enabled ?? isScenePlannerEnabled();
  if (!enabled) return { ...session, error: `Scene planner is disabled (flag ${SCENE_PLANNER_FLAG_KEY})` };
  const markers = proposalToMarkers(proposal);
  if (markers.length === 0) return { ...session, error: "Proposal has no sections" };
  return applyMarkerBatch(session, markers, `Scene plan applied (${markers.length} markers)`);
}
