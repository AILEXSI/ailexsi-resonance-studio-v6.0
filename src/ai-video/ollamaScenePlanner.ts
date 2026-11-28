/**
 * Ollama Scene Planner (Stem Beat Analysis, last phase).
 *
 * PROPOSALS ONLY. Given the section detection (stemSections) and the slicer scenes, a LOCAL
 * OpenAI-compatible model (default http://127.0.0.1:11434/v1, qwen2.5:7b) is asked for one
 * consistent description per section with camera and motion. Nothing is applied here.
 * Applying a proposal is a separate step (scenePlannerApply.ts, via the session withHistory path).
 *
 * Hard rules:
 *   - Feature flag, default OFF. Flag off = status DISABLED and the transport is never called.
 *   - Loopback only, port 11434, host canonical 127.0.0.1 (localhost and ::1 are rewritten).
 *     Non-loopback or other ports are rejected before any request.
 *   - No API key, no Authorization header, no secrets, no cloud adapter, no redirects.
 *   - temperature 0 and a fixed seed, stream false.
 *   - Strict JSON schema validation. Invalid or partial output gives a typed error and NO plan.
 *   - Network / timeout: PROVIDER_UNAVAILABLE. HTTP non-200 / bad body / oversize: PROVIDER_ERROR.
 *     Nothing is invented as a fallback.
 *   - Prompt building, validation and mapping to scenes are pure and deterministic.
 *   - No project schema change (schemaVersion stays 5). Proposals live in memory only.
 *
 * Note: there is no existing local OpenAI-compatible provider in this codebase, so this file
 * contains a minimal fetch transport with timeout and abort.
 */

import {
  applySectionsToScenes,
  type Section,
  type SectionLabel,
  type StemSectionsResult,
} from "./stemSections.ts";
import type { StemBeatSlicerResult } from "./stemBeatSlicer.ts";

export const SCENE_PLANNER_VERSION = "planner-1.0.0";
export const OLLAMA_DEFAULT_BASE_URL = "http://127.0.0.1:11434/v1";
export const OLLAMA_DEFAULT_MODEL = "qwen2.5:7b";
export const PLANNER_SEED = 42;
export const PLANNER_DEFAULT_TIMEOUT_MS = 120_000;
export const PLANNER_MIN_TIMEOUT_MS = 1_000;
export const PLANNER_MAX_TIMEOUT_MS = 600_000;
export const PLANNER_MAX_SECTIONS = 64;
export const PLANNER_MAX_STYLE_HINT = 300;
export const PLANNER_MAX_RESPONSE_CHARS = 256 * 1024;
/** Hard cap on the raw HTTP body. Read via getReader; never call text() on the response first. */
export const PLANNER_MAX_RESPONSE_BYTES = 256 * 1024;
export const OLLAMA_ALLOWED_PORT = 11434;
/** Allowed distance between the model's motion intensity and the deterministic expectation. */
export const INTENSITY_TOLERANCE = 0.4;
export const MAX_PROMPT_CHARS = 600;
export const MAX_ANCHOR_CHARS = 160;
export const MAX_MOTION_TEXT_CHARS = 200;

export const SCENE_PLANNER_FLAG_KEY = "ailexsi.flags.ollamaScenePlanner";

/** Feature flag. Default OFF. Only the exact value "1" in storage turns it on. */
export function isScenePlannerEnabled(storage?: Pick<Storage, "getItem"> | null): boolean {
  try {
    const s = storage === undefined ? (typeof localStorage !== "undefined" ? localStorage : null) : storage;
    return !!s && s.getItem(SCENE_PLANNER_FLAG_KEY) === "1";
  } catch {
    return false;
  }
}

export const CAMERA_MOVES = [
  "static",
  "slow-push-in",
  "pull-out",
  "pan-left",
  "pan-right",
  "tilt-up",
  "tilt-down",
  "orbit",
  "handheld",
  "whip-pan",
  "crash-zoom",
] as const;
export type CameraMove = (typeof CAMERA_MOVES)[number];

// ---------------------------------------------------------------------------
// Loopback guard
// ---------------------------------------------------------------------------

/**
 * Canonical planner base URL, or null if rejected.
 * Allowed: http(s), path exactly /v1, no credentials / query / hash, port 11434,
 * host 127.0.0.1 after WHATWG normalization (localhost and ::1 become 127.0.0.1).
 * The fetch URL is always this canonical string, never raw "localhost".
 */
export function normalizePlannerBaseUrl(raw: string): string | null {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 200) return null;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  if (u.username !== "" || u.password !== "" || u.search !== "" || u.hash !== "") return null;
  const path = u.pathname.replace(/\/+$/, "");
  if (path !== "/v1") return null;
  if (u.port !== String(OLLAMA_ALLOWED_PORT)) return null;
  let host = u.hostname.toLowerCase();
  if (host === "localhost" || host === "[::1]") host = "127.0.0.1";
  if (host !== "127.0.0.1") return null;
  return `${u.protocol}//127.0.0.1:${OLLAMA_ALLOWED_PORT}/v1`;
}

/** True only for a URL that normalizePlannerBaseUrl accepts. */
export function isLoopbackBaseUrl(raw: string): boolean {
  return normalizePlannerBaseUrl(raw) !== null;
}

// ---------------------------------------------------------------------------
// Transport
// ---------------------------------------------------------------------------

export interface ChatMessage {
  role: "system" | "user";
  content: string;
}

export interface ChatRequest {
  model: string;
  messages: ChatMessage[];
  temperature: 0;
  seed: number;
  stream: false;
  response_format: { type: "json_object" };
}

/** Returns the assistant message content. Throws PlannerTransportError. */
export interface PlannerTransport {
  chat(request: ChatRequest, signal?: AbortSignal): Promise<string>;
}

export type PlannerTransportErrorKind = "unavailable" | "timeout" | "aborted" | "http" | "bad_response";

export class PlannerTransportError extends Error {
  readonly kind: PlannerTransportErrorKind;
  readonly httpStatus: number | null;
  constructor(kind: PlannerTransportErrorKind, message: string, httpStatus: number | null = null) {
    super(message);
    this.name = "PlannerTransportError";
    this.kind = kind;
    this.httpStatus = httpStatus;
  }
}

export interface FetchTransportOptions {
  baseUrl?: string;
  timeoutMs?: number;
  /** Injectable for tests. Default: global fetch. */
  fetchImpl?: typeof fetch;
}

/**
 * Reads the response body with a byte counter. Content-Length is checked first
 * (when present). The body is never loaded via text() on the response before the size check.
 * Over 256 KB: abort, typed bad_response, no partial content is returned.
 */
export async function readLimitedBody(res: Response, ctrl: AbortController): Promise<string> {
  const cl = res.headers.get("content-length");
  if (cl !== null && cl !== "") {
    const n = Number(cl);
    if (Number.isFinite(n) && n > PLANNER_MAX_RESPONSE_BYTES) {
      try { await res.body?.cancel(); } catch { /* ignore */ }
      ctrl.abort();
      throw new PlannerTransportError("bad_response", "content-length exceeds 256 KB");
    }
  }
  const reader = res.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > PLANNER_MAX_RESPONSE_BYTES) {
        try { await reader.cancel(); } catch { /* ignore */ }
        ctrl.abort();
        throw new PlannerTransportError("bad_response", "response exceeds 256 KB");
      }
      chunks.push(value);
    }
  } catch (e) {
    if (e instanceof PlannerTransportError) throw e;
    throw e;
  }
  const all = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    all.set(c, off);
    off += c.byteLength;
  }
  return new TextDecoder("utf-8").decode(all);
}

/** Minimal OpenAI compatible chat transport for a loopback Ollama. Throws if the URL is not loopback. */
export function createFetchTransport(options: FetchTransportOptions = {}): PlannerTransport {
  const baseUrl = normalizePlannerBaseUrl(options.baseUrl ?? OLLAMA_DEFAULT_BASE_URL);
  if (!baseUrl) {
    throw new PlannerTransportError("unavailable", `base URL is not loopback: ${String(options.baseUrl ?? "").slice(0, 80)}`);
  }
  const timeoutMs = Math.min(PLANNER_MAX_TIMEOUT_MS, Math.max(PLANNER_MIN_TIMEOUT_MS, options.timeoutMs ?? PLANNER_DEFAULT_TIMEOUT_MS));
  return {
    async chat(request, signal) {
      const f = options.fetchImpl ?? (typeof fetch === "function" ? fetch : undefined);
      if (!f) throw new PlannerTransportError("unavailable", "fetch is not available");
      const ctrl = new AbortController();
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        ctrl.abort();
      }, timeoutMs);
      const onAbort = () => ctrl.abort();
      if (signal) {
        if (signal.aborted) {
          clearTimeout(timer);
          throw new PlannerTransportError("aborted", "aborted before start");
        }
        signal.addEventListener("abort", onAbort, { once: true });
      }
      try {
        let res: Response;
        try {
          res = await f(`${baseUrl}/chat/completions`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(request),
            signal: ctrl.signal,
            redirect: "error",
            credentials: "omit",
          });
        } catch (e) {
          if (timedOut) throw new PlannerTransportError("timeout", `no answer within ${timeoutMs} ms`);
          if (signal?.aborted) throw new PlannerTransportError("aborted", "aborted");
          throw new PlannerTransportError("unavailable", e instanceof Error ? e.message : "request failed");
        }
        if (!res.ok) throw new PlannerTransportError("http", `HTTP ${res.status}`, res.status);
        let text: string;
        try {
          text = await readLimitedBody(res, ctrl);
        } catch (e) {
          if (e instanceof PlannerTransportError) throw e;
          if (timedOut) throw new PlannerTransportError("timeout", `no answer within ${timeoutMs} ms`);
          if (signal?.aborted) throw new PlannerTransportError("aborted", "aborted");
          throw new PlannerTransportError("unavailable", e instanceof Error ? e.message : "read failed");
        }
        let body: unknown;
        try {
          body = JSON.parse(text);
        } catch {
          throw new PlannerTransportError("bad_response", "response is not JSON");
        }
        const content = (body as { choices?: { message?: { content?: unknown } }[] })?.choices?.[0]?.message?.content;
        if (typeof content !== "string") throw new PlannerTransportError("bad_response", "no choices[0].message.content string");
        return content;
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Prompt building (pure, deterministic)
// ---------------------------------------------------------------------------

const LABEL_BASE: Record<SectionLabel, number> = {
  intro: 0.25,
  buildup: 0.6,
  breakdown: 0.2,
  drop: 0.95,
  outro: 0.3,
  unknown: 0.5,
};

/** Deterministic motion intensity expectation from label and relative energy (0..1). */
export function expectedIntensity(label: SectionLabel, energyRel: number): number {
  const e = Number.isFinite(energyRel) ? Math.min(1, Math.max(0, energyRel)) : 0.5;
  const v = 0.6 * LABEL_BASE[label] + 0.4 * e;
  return Math.round(v * 100) / 100;
}

function r3(x: number): number {
  return Math.round(x * 1000) / 1000;
}

/** Control (Cc), format (Cf, bidi marks, joiners, soft hyphen, tag chars), line and paragraph separators (Zl, Zp) and U+034F. */
const UNSAFE_CHARS = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\u034f]/u;
/** Same set with `g` for `replace` only (`.test` must never use it, it keeps lastIndex state). */
const UNSAFE_CHARS_ALL = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\u034f]/gu;

function cleanText(s: string, max: number): string {
  return s.replace(UNSAFE_CHARS_ALL, " ").replace(/\s+/g, " ").trim().slice(0, max);
}

export interface PlannerSectionInput {
  sectionIndex: number;
  label: SectionLabel;
  startTime: number;
  endTime: number;
  startBar: number;
  endBar: number;
  confidence: number;
  energyRel: number;
  expectedIntensity: number;
  sceneCount: number;
}

export interface BuiltPrompt {
  system: string;
  user: string;
  sections: PlannerSectionInput[];
}

export interface PlannerOptions {
  /** Optional user style / subject hint (plain text, truncated). */
  styleHint?: string;
  baseUrl?: string;
  model?: string;
  timeoutMs?: number;
}

const SYSTEM_PROMPT = [
  "You are a music video scene planner. You propose, a human decides.",
  "Answer with ONE JSON object and nothing else. No markdown, no comments.",
  "Schema:",
  '{"anchors":{"style":string,"subject":string,"palette":string},',
  ' "sections":[{"sectionIndex":integer,"prompt":string,"camera":string,"motionIntensity":number,"motionText":string}]}',
  "Rules:",
  "1. anchors are shared by ALL sections: one visual style, one recurring subject, one color palette.",
  "2. sections has exactly one entry per input section, in the same order, with the same sectionIndex.",
  "3. prompt describes what is visible in that section (max 600 characters). Do not repeat the anchors, they are added automatically.",
  `4. camera is one of: ${CAMERA_MOVES.join(", ")}.`,
  "5. motionIntensity is a number from 0 to 1 and must stay within 0.3 of expectedIntensity of that section.",
  "6. motionText describes the movement in one short sentence (max 200 characters).",
  "7. Use the section label and energy: calm for intro, breakdown and outro, rising for buildup, strongest for drop.",
  "8. English only. No other keys.",
].join("\n");

/** Builds the section inputs, deterministic. Scenes are used for the per section scene count. */
export function buildSectionInputs(
  result: StemBeatSlicerResult,
  sections: StemSectionsResult,
): PlannerSectionInput[] {
  const linked = applySectionsToScenes(result, sections.sections);
  const counts = new Array<number>(sections.sections.length).fill(0);
  for (const l of linked.links) if (l.sectionIndex >= 0) counts[l.sectionIndex]!++;
  return sections.sections.map((s: Section, i) => ({
    sectionIndex: s.index,
    label: s.label,
    startTime: r3(s.startTime),
    endTime: r3(s.endTime),
    startBar: s.startBar,
    endBar: s.endBar,
    confidence: r3(s.confidence),
    energyRel: r3(s.evidence.energyRel),
    expectedIntensity: expectedIntensity(s.label, s.evidence.energyRel),
    sceneCount: counts[i]!,
  }));
}

export function buildPlannerPrompt(
  result: StemBeatSlicerResult,
  sections: StemSectionsResult,
  options: PlannerOptions = {},
): BuiltPrompt {
  const inputs = buildSectionInputs(result, sections);
  const hint = options.styleHint ? cleanText(options.styleHint, PLANNER_MAX_STYLE_HINT) : "";
  const user = JSON.stringify({
    task: "Plan one consistent visual description with camera and motion for each section.",
    songDurationSec: r3(sections.duration),
    bpm: result.bpm === null ? null : r3(result.bpm),
    styleHint: hint,
    sections: inputs,
  });
  return { system: SYSTEM_PROMPT, user, sections: inputs };
}

// ---------------------------------------------------------------------------
// Strict output validation (pure)
// ---------------------------------------------------------------------------

export type PlannerErrorCode =
  | "NOT_JSON"
  | "NOT_OBJECT"
  | "UNEXPECTED_KEY"
  | "MISSING_KEY"
  | "BAD_TYPE"
  | "BAD_ANCHOR"
  | "SECTION_COUNT"
  | "SECTION_INDEX"
  | "BAD_PROMPT"
  | "BAD_CAMERA"
  | "BAD_INTENSITY"
  | "INTENSITY_OUT_OF_RANGE"
  | "BAD_MOTION_TEXT";

export interface PlannerValidationError {
  code: PlannerErrorCode;
  message: string;
}

export interface ValidatedSection {
  sectionIndex: number;
  prompt: string;
  camera: CameraMove;
  motionIntensity: number;
  motionText: string;
}

export interface ValidatedPlan {
  anchors: { style: string; subject: string; palette: string };
  sections: ValidatedSection[];
}

function hasControl(s: string): boolean {
  return UNSAFE_CHARS.test(s);
}

function onlyKeys(o: Record<string, unknown>, keys: readonly string[], where: string): PlannerValidationError | null {
  for (const k of Object.keys(o)) if (!keys.includes(k)) return { code: "UNEXPECTED_KEY", message: `${where}: unexpected key ${k.slice(0, 40)}` };
  for (const k of keys) if (!Object.prototype.hasOwnProperty.call(o, k)) return { code: "MISSING_KEY", message: `${where}: missing key ${k}` };
  return null;
}

function text(v: unknown, max: number): string | null {
  if (typeof v !== "string") return null;
  const t = v.trim();
  if (t.length === 0 || t.length > max || hasControl(t)) return null;
  return t;
}

/** Strips exactly one surrounding ```json fence, nothing else. */
function unfence(raw: string): string {
  const m = /^\s*```(?:json)?\s*\n([\s\S]*?)\n\s*```\s*$/.exec(raw);
  return m ? m[1]! : raw;
}

export function validatePlannerOutput(
  raw: string,
  sections: readonly PlannerSectionInput[],
): { ok: true; plan: ValidatedPlan } | { ok: false; error: PlannerValidationError } {
  const bad = (code: PlannerErrorCode, message: string) => ({ ok: false as const, error: { code, message } });
  let data: unknown;
  try {
    data = JSON.parse(unfence(raw));
  } catch {
    return bad("NOT_JSON", "model output is not valid JSON");
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) return bad("NOT_OBJECT", "top level is not an object");
  const top = data as Record<string, unknown>;
  const k0 = onlyKeys(top, ["anchors", "sections"], "root");
  if (k0) return { ok: false, error: k0 };
  const a = top.anchors;
  if (!a || typeof a !== "object" || Array.isArray(a)) return bad("BAD_TYPE", "anchors is not an object");
  const ao = a as Record<string, unknown>;
  const k1 = onlyKeys(ao, ["style", "subject", "palette"], "anchors");
  if (k1) return { ok: false, error: k1 };
  const style = text(ao.style, MAX_ANCHOR_CHARS);
  const subject = text(ao.subject, MAX_ANCHOR_CHARS);
  const palette = text(ao.palette, MAX_ANCHOR_CHARS);
  if (!style || !subject || !palette) return bad("BAD_ANCHOR", "anchors style, subject and palette must be non empty strings within the length limit");
  if (!Array.isArray(top.sections)) return bad("BAD_TYPE", "sections is not an array");
  if (top.sections.length !== sections.length) {
    return bad("SECTION_COUNT", `expected ${sections.length} sections, got ${top.sections.length}`);
  }
  const out: ValidatedSection[] = [];
  for (let i = 0; i < sections.length; i++) {
    const s = top.sections[i];
    if (!s || typeof s !== "object" || Array.isArray(s)) return bad("BAD_TYPE", `section ${i} is not an object`);
    const so = s as Record<string, unknown>;
    const k = onlyKeys(so, ["sectionIndex", "prompt", "camera", "motionIntensity", "motionText"], `section ${i}`);
    if (k) return { ok: false, error: k };
    if (so.sectionIndex !== sections[i]!.sectionIndex) {
      return bad("SECTION_INDEX", `section ${i} has sectionIndex ${String(so.sectionIndex)}, expected ${sections[i]!.sectionIndex}`);
    }
    const prompt = text(so.prompt, MAX_PROMPT_CHARS);
    if (!prompt) return bad("BAD_PROMPT", `section ${i} prompt must be a non empty string up to ${MAX_PROMPT_CHARS} characters`);
    if (typeof so.camera !== "string" || !(CAMERA_MOVES as readonly string[]).includes(so.camera)) {
      return bad("BAD_CAMERA", `section ${i} camera is not one of the allowed moves`);
    }
    const mi = so.motionIntensity;
    if (typeof mi !== "number" || !Number.isFinite(mi) || mi < 0 || mi > 1) {
      return bad("BAD_INTENSITY", `section ${i} motionIntensity must be a number in 0..1`);
    }
    if (Math.abs(mi - sections[i]!.expectedIntensity) > INTENSITY_TOLERANCE) {
      return bad(
        "INTENSITY_OUT_OF_RANGE",
        `section ${i} (${sections[i]!.label}) motionIntensity ${mi} is more than ${INTENSITY_TOLERANCE} away from expected ${sections[i]!.expectedIntensity}`,
      );
    }
    const motionText = text(so.motionText, MAX_MOTION_TEXT_CHARS);
    if (!motionText) return bad("BAD_MOTION_TEXT", `section ${i} motionText must be a non empty string up to ${MAX_MOTION_TEXT_CHARS} characters`);
    out.push({ sectionIndex: so.sectionIndex as number, prompt, camera: so.camera as CameraMove, motionIntensity: mi, motionText });
  }
  return { ok: true, plan: { anchors: { style, subject, palette }, sections: out } };
}

// ---------------------------------------------------------------------------
// Proposal (pure mapping)
// ---------------------------------------------------------------------------

export interface SectionProposal extends PlannerSectionInput, Omit<ValidatedSection, "sectionIndex"> {
  /** subject, section prompt, style, palette: the shared anchors guarantee consistency by construction. */
  composedPrompt: string;
}

export interface SceneProposal {
  sceneIndex: number;
  sectionIndex: number;
  startTime: number;
  endTime: number;
  frameCount: number;
  composedPrompt: string;
  camera: CameraMove;
  motionIntensity: number;
  motionText: string;
}

export interface ScenePlanProposal {
  version: string;
  /** Proposals are never applied automatically. */
  applied: false;
  model: string;
  baseUrl: string;
  seed: number;
  anchors: ValidatedPlan["anchors"];
  sections: SectionProposal[];
  scenes: SceneProposal[];
  /** Deterministic FNV-1a over the request, to tell identical requests apart. */
  requestId: string;
}

export function composePrompt(anchors: ValidatedPlan["anchors"], prompt: string): string {
  return `${anchors.subject}. ${prompt} Style: ${anchors.style}. Palette: ${anchors.palette}.`;
}

export function fnv1aHex(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

export function buildProposal(
  result: StemBeatSlicerResult,
  sections: StemSectionsResult,
  inputs: readonly PlannerSectionInput[],
  plan: ValidatedPlan,
  meta: { model: string; baseUrl: string; requestId: string },
): ScenePlanProposal {
  const secProps: SectionProposal[] = inputs.map((inp, i) => {
    const v = plan.sections[i]!;
    return {
      ...inp,
      prompt: v.prompt,
      camera: v.camera,
      motionIntensity: v.motionIntensity,
      motionText: v.motionText,
      composedPrompt: composePrompt(plan.anchors, v.prompt),
    };
  });
  const linked = applySectionsToScenes(result, sections.sections);
  const scenes: SceneProposal[] = linked.scenes.map((sc) => {
    const sp = secProps[sc.sectionIndex];
    // Scenes always map into a section (first section starts at 0). Defensive: skip nothing, fail closed upstream.
    return {
      sceneIndex: sc.index,
      sectionIndex: sc.sectionIndex,
      startTime: sc.startTime,
      endTime: sc.endTime,
      frameCount: sc.frameCount,
      composedPrompt: sp ? sp.composedPrompt : "",
      camera: sp ? sp.camera : "static",
      motionIntensity: sp ? sp.motionIntensity : 0,
      motionText: sp ? sp.motionText : "",
    };
  });
  return {
    version: SCENE_PLANNER_VERSION,
    applied: false,
    model: meta.model,
    baseUrl: meta.baseUrl,
    seed: PLANNER_SEED,
    anchors: plan.anchors,
    sections: secProps,
    scenes,
    requestId: meta.requestId,
  };
}

// ---------------------------------------------------------------------------
// Orchestration
// ---------------------------------------------------------------------------

export type PlannerStatus =
  | "DISABLED"
  | "INVALID_INPUT"
  | "NON_LOOPBACK_URL"
  | "PROVIDER_UNAVAILABLE"
  | "PROVIDER_ERROR"
  | "INVALID_OUTPUT"
  | "ABORTED";

export type PlannerOutcome =
  | { ok: true; status: "OK"; proposal: ScenePlanProposal }
  | {
      ok: false;
      status: PlannerStatus;
      error: { code: string; message: string };
    };

export interface PlanScenesArgs {
  result: StemBeatSlicerResult;
  sections: StemSectionsResult;
  options?: PlannerOptions;
  /** Default: isScenePlannerEnabled() (flag off). */
  enabled?: boolean;
  /** Default: createFetchTransport(options). Tests inject a mock. */
  transport?: PlannerTransport;
  signal?: AbortSignal;
}

function failed(status: PlannerStatus, code: string, message: string): PlannerOutcome {
  return { ok: false, status, error: { code, message } };
}

/**
 * Asks the local model for a plan. Never throws. Fail closed: any problem is a typed failure
 * and no partial plan is returned. When the provider is unavailable nothing is invented.
 */
export async function planScenesWithOllama(args: PlanScenesArgs): Promise<PlannerOutcome> {
  const enabled = args.enabled ?? isScenePlannerEnabled();
  if (!enabled) return failed("DISABLED", "FLAG_OFF", `scene planner is disabled (flag ${SCENE_PLANNER_FLAG_KEY})`);
  const { result, sections } = args;
  const options = args.options ?? {};
  if (!result || typeof result !== "object" || result.status !== "OK" || !Array.isArray(result.scenes) || result.scenes.length === 0) {
    return failed("INVALID_INPUT", "RESULT_NOT_OK", "slicer result missing, not OK or without scenes");
  }
  if (!sections || typeof sections !== "object" || sections.status !== "OK" || !Array.isArray(sections.sections) || sections.sections.length === 0) {
    return failed("INVALID_INPUT", "SECTIONS_NOT_OK", "sections result missing, not OK or empty");
  }
  if (sections.sections.length > PLANNER_MAX_SECTIONS) {
    return failed("INVALID_INPUT", "TOO_MANY_SECTIONS", `more than ${PLANNER_MAX_SECTIONS} sections`);
  }
  const baseUrl = normalizePlannerBaseUrl(options.baseUrl ?? OLLAMA_DEFAULT_BASE_URL);
  if (!baseUrl) {
    return failed("NON_LOOPBACK_URL", "NON_LOOPBACK", "only loopback base URLs are allowed (127.0.0.1:11434, path /v1)");
  }
  const model = options.model ?? OLLAMA_DEFAULT_MODEL;
  if (typeof model !== "string" || model.length === 0 || model.length > 100 || hasControl(model)) {
    return failed("INVALID_INPUT", "BAD_MODEL", "model name invalid");
  }
  let built: BuiltPrompt;
  try {
    built = buildPlannerPrompt(result, sections, options);
  } catch (e) {
    return failed("INVALID_INPUT", "PROMPT_BUILD_FAILED", e instanceof Error ? e.message : "prompt build failed");
  }
  let transport = args.transport;
  if (!transport) {
    try {
      transport = createFetchTransport({ baseUrl, timeoutMs: options.timeoutMs });
    } catch (e) {
      return failed("NON_LOOPBACK_URL", "NON_LOOPBACK", e instanceof Error ? e.message : "transport refused");
    }
  }
  const request: ChatRequest = {
    model,
    messages: [
      { role: "system", content: built.system },
      { role: "user", content: built.user },
    ],
    temperature: 0,
    seed: PLANNER_SEED,
    stream: false,
    response_format: { type: "json_object" },
  };
  let content: string;
  try {
    content = await transport.chat(request, args.signal);
  } catch (e) {
    if (e instanceof PlannerTransportError) {
      if (e.kind === "aborted") return failed("ABORTED", "ABORTED", e.message);
      if (e.kind === "unavailable" || e.kind === "timeout") {
        // Network failure or timeout: the provider was not reached.
        return failed("PROVIDER_UNAVAILABLE", e.kind === "timeout" ? "TIMEOUT" : "UNREACHABLE", e.message);
      }
      // HTTP non-200, oversize, or a broken response body.
      return failed("PROVIDER_ERROR", e.kind === "http" ? `HTTP_${e.httpStatus ?? 0}` : "BAD_RESPONSE", e.message);
    }
    return failed("PROVIDER_ERROR", "TRANSPORT_FAILED", e instanceof Error ? e.message : "transport failed");
  }
  if (typeof content !== "string" || content.length > PLANNER_MAX_RESPONSE_CHARS) {
    return failed("INVALID_OUTPUT", "BAD_CONTENT", "provider content is not a string within the size limit");
  }
  const checked = validatePlannerOutput(content, built.sections);
  if (!checked.ok) return failed("INVALID_OUTPUT", checked.error.code, checked.error.message);
  const requestId = fnv1aHex(`${model}\n${baseUrl}\n${built.system}\n${built.user}`);
  const proposal = buildProposal(result, sections, built.sections, checked.plan, { model, baseUrl, requestId });
  return { ok: true, status: "OK", proposal };
}
