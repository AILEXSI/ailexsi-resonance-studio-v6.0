/**
 * Apply step for scene planner proposals. Separate from the planner on purpose:
 * the planner only proposes, this is the one place that touches a session.
 *
 * A proposal becomes ONE undoable step through the session withHistory path
 * (applyMarkerBatch): one marker at each section start, label "<label>: <prompt>".
 * Markers are an existing project field, so schemaVersion stays 5 and nothing new is persisted.
 * Flag off: the session is returned unchanged with an error text.
 * A proposal is re-validated with the same validator before any marker is added.
 * A forged or invalid proposal leaves the session (project and history) unchanged.
 */

import { applyMarkerBatch, type Session } from "../app/session";
import { MAX_DURATION_SEC } from "./stemBeatSlicer.ts";
import {
  composePrompt,
  isScenePlannerEnabled,
  PLANNER_MAX_SECTIONS,
  PLANNER_SEED,
  SCENE_PLANNER_FLAG_KEY,
  SCENE_PLANNER_VERSION,
  validatePlannerOutput,
  type PlannerSectionInput,
  type ScenePlanProposal,
} from "./ollamaScenePlanner.ts";
import type { SectionLabel } from "./stemSections.ts";

export const MAX_APPLY_MARKERS = 64;
export const MAX_MARKER_LABEL = 120;

const LABELS: readonly SectionLabel[] = ["intro", "buildup", "breakdown", "drop", "outro", "unknown"];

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

/**
 * Re-runs the planner output validator on a proposal and checks times, labels
 * and composed prompts. Forged or partial objects fail closed.
 */
export function validateProposalForApply(
  proposal: ScenePlanProposal,
): { ok: true } | { ok: false; error: string } {
  if (!proposal || typeof proposal !== "object") return { ok: false, error: "Proposal is missing" };
  if (proposal.version !== SCENE_PLANNER_VERSION) return { ok: false, error: "Proposal version mismatch" };
  if (proposal.applied !== false) return { ok: false, error: "Proposal applied flag is invalid" };
  if (proposal.seed !== PLANNER_SEED) return { ok: false, error: "Proposal seed is invalid" };
  if (!Array.isArray(proposal.sections) || proposal.sections.length === 0) {
    return { ok: false, error: "Proposal has no sections" };
  }
  if (proposal.sections.length > Math.min(MAX_APPLY_MARKERS, PLANNER_MAX_SECTIONS)) {
    return { ok: false, error: "Proposal has too many sections" };
  }
  const inputs: PlannerSectionInput[] = [];
  for (let i = 0; i < proposal.sections.length; i++) {
    const s = proposal.sections[i]!;
    if (!s || typeof s !== "object") return { ok: false, error: `Proposal section ${i} is invalid` };
    if (s.sectionIndex !== i) return { ok: false, error: `Proposal section ${i} has a bad index` };
    if (!(LABELS as readonly string[]).includes(s.label)) return { ok: false, error: `Proposal section ${i} has a bad label` };
    if (!Number.isFinite(s.startTime) || !Number.isFinite(s.endTime) || s.startTime < 0 || s.endTime < s.startTime) {
      return { ok: false, error: `Proposal section ${i} has invalid times` };
    }
    if (s.startTime > MAX_DURATION_SEC || s.endTime > MAX_DURATION_SEC) {
      return { ok: false, error: `Proposal section ${i} time is beyond the allowed duration` };
    }
    if (i > 0 && s.startTime !== proposal.sections[i - 1]!.endTime) {
      return { ok: false, error: `Proposal section ${i} is not contiguous` };
    }
    if (s.composedPrompt !== composePrompt(proposal.anchors, s.prompt)) {
      return { ok: false, error: `Proposal section ${i} composed prompt does not match the anchors` };
    }
    inputs.push({
      sectionIndex: s.sectionIndex,
      label: s.label,
      startTime: s.startTime,
      endTime: s.endTime,
      startBar: s.startBar,
      endBar: s.endBar,
      confidence: s.confidence,
      energyRel: s.energyRel,
      expectedIntensity: s.expectedIntensity,
      sceneCount: s.sceneCount,
    });
  }
  const raw = JSON.stringify({
    anchors: proposal.anchors,
    sections: proposal.sections.map((s) => ({
      sectionIndex: s.sectionIndex,
      prompt: s.prompt,
      camera: s.camera,
      motionIntensity: s.motionIntensity,
      motionText: s.motionText,
    })),
  });
  const checked = validatePlannerOutput(raw, inputs);
  if (!checked.ok) return { ok: false, error: `${checked.error.code}: ${checked.error.message}` };
  return { ok: true };
}

export function applySceneProposal(
  session: Session,
  proposal: ScenePlanProposal,
  options: { enabled?: boolean } = {},
): Session {
  const enabled = options.enabled ?? isScenePlannerEnabled();
  if (!enabled) return { ...session, error: `Scene planner is disabled (flag ${SCENE_PLANNER_FLAG_KEY})` };
  const checked = validateProposalForApply(proposal);
  if (!checked.ok) return { ...session, error: checked.error };
  const markers = proposalToMarkers(proposal);
  if (markers.length === 0) return { ...session, error: "Proposal has no sections" };
  return applyMarkerBatch(session, markers, `Scene plan applied (${markers.length} markers)`);
}
