/**
 * Provider agnostic AI Director adapter (Direction 2).
 *
 * Any OpenAI compatible chat/completions endpoint can act as director: local Ollama
 * (http://127.0.0.1:11434/v1, no key), LM Studio, vLLM, or any compatible server. Configuration comes ONLY
 * from environment variables of the host process:
 *   AILEXSI_AI_DIRECTOR=1        opt-in flag. Anything else = OFF (default). OFF means zero network calls.
 *   AILEXSI_AI_BASE_URL          default http://127.0.0.1:11434/v1
 *   AILEXSI_AI_MODEL             default qwen2.5:7b
 *   AILEXSI_AI_API_KEY           optional. Sent only as Authorization: Bearer to the configured endpoint.
 *                                Never written to a project, a result, a log line or the frontend bundle.
 *   AILEXSI_AI_ALLOW_REMOTE=1    required for any non loopback endpoint (which must then be https).
 *   AILEXSI_AI_TIMEOUT_MS        default 120000, clamped 1000..600000.
 *
 * The AI only PROPOSES a structured JSON recipe per section (cut density, VIS scene choice, a visual prompt).
 * The recipe is strictly validated and mapped to planner OPTIONS; the fixed deterministic planner
 * (planAutoCut) computes every cut and frame time. Flag off, unreachable provider, HTTP error, invalid JSON or a
 * recipe that fails validation all fall back cleanly to the deterministic planner (never an invented plan).
 */
import {
  PLANNER_DEFAULT_TIMEOUT_MS,
  PLANNER_MAX_RESPONSE_CHARS,
  PLANNER_MAX_TIMEOUT_MS,
  PLANNER_MIN_TIMEOUT_MS,
  PLANNER_SEED,
  PlannerTransportError,
  readLimitedBody,
  type ChatRequest,
  type PlannerTransport,
} from "../ai-video/ollamaScenePlanner";
import { AUTO_CUT_LABELS, DEFAULT_AUTO_CUT_OPTIONS, DEFAULT_SCENE_IDS_BY_LABEL, type AutoCutLabel, type AutoCutOptions } from "../ai-video/autoCutPlanner";
import type { Section } from "../ai-video/stemSections";
import { VISUALIZER_SCENE_IDS } from "../core/visualz/scene-catalog";

export const DIRECTOR_RECIPE_VERSION = "director-recipe-1.0.0";
export const DIRECTOR_DEFAULT_BASE_URL = "http://127.0.0.1:11434/v1";
export const DIRECTOR_DEFAULT_MODEL = "qwen2.5:7b";
export const MAX_RECIPE_SECTIONS = 64;
export const MAX_RECIPE_PROMPT = 400;
export const MAX_RECIPE_SCENES = 4;
export type CutDensity = "sparse" | "normal" | "dense";
export const CUT_DENSITIES: readonly CutDensity[] = ["sparse", "normal", "dense"];

// eslint-disable-next-line no-control-regex
const UNSAFE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

export interface DirectorProviderConfig {
  enabled: boolean;
  baseUrl: string;
  model: string;
  allowRemote: boolean;
  timeoutMs: number;
  /** Kept out of every serializable object. Only the transport reads it. */
  readonly apiKey?: string;
}

/** What may be shown to a caller: never the key. */
export interface DirectorProviderInfo {
  enabled: boolean;
  baseUrl: string;
  model: string;
  hasApiKey: boolean;
  remote: boolean;
}

export type DirectorConfigOutcome = { ok: true; config: DirectorProviderConfig } | { ok: false; code: "BAD_BASE_URL" | "REMOTE_NOT_ALLOWED" | "BAD_MODEL"; message: string };

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

export function isLoopbackHost(host: string): boolean {
  return LOOPBACK_HOSTS.has(host.toLowerCase());
}

/**
 * Canonical base URL or a typed refusal. http(s) only, no credentials, no query, no hash.
 * localhost and [::1] stay loopback. Non loopback needs allowRemote AND https.
 */
export function normalizeOpenAiBaseUrl(raw: string, allowRemote: boolean): { ok: true; url: string; remote: boolean } | { ok: false; code: "BAD_BASE_URL" | "REMOTE_NOT_ALLOWED"; message: string } {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 300 || UNSAFE.test(raw)) return { ok: false, code: "BAD_BASE_URL", message: "base URL missing or invalid" };
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return { ok: false, code: "BAD_BASE_URL", message: "base URL is not a URL" };
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return { ok: false, code: "BAD_BASE_URL", message: "only http and https are allowed" };
  if (u.username !== "" || u.password !== "" || u.search !== "" || u.hash !== "") return { ok: false, code: "BAD_BASE_URL", message: "no credentials, query or hash in the base URL" };
  const host = u.hostname.toLowerCase();
  const remote = !isLoopbackHost(host);
  if (remote && !allowRemote) return { ok: false, code: "REMOTE_NOT_ALLOWED", message: "non loopback endpoint needs AILEXSI_AI_ALLOW_REMOTE=1" };
  if (remote && u.protocol !== "https:") return { ok: false, code: "REMOTE_NOT_ALLOWED", message: "a remote endpoint must use https" };
  const path = u.pathname.replace(/\/+$/, "");
  return { ok: true, url: u.protocol + "//" + u.host + path, remote };
}

export function directorConfigFromEnv(env: Readonly<Record<string, string | undefined>>): DirectorConfigOutcome {
  const enabled = env.AILEXSI_AI_DIRECTOR === "1";
  const allowRemote = env.AILEXSI_AI_ALLOW_REMOTE === "1";
  const norm = normalizeOpenAiBaseUrl(env.AILEXSI_AI_BASE_URL || DIRECTOR_DEFAULT_BASE_URL, allowRemote);
  if (!norm.ok) return { ok: false, code: norm.code, message: norm.message };
  const model = env.AILEXSI_AI_MODEL || DIRECTOR_DEFAULT_MODEL;
  if (model.length > 120 || UNSAFE.test(model)) return { ok: false, code: "BAD_MODEL", message: "model name invalid" };
  const t = Number(env.AILEXSI_AI_TIMEOUT_MS || PLANNER_DEFAULT_TIMEOUT_MS);
  const timeoutMs = Math.min(PLANNER_MAX_TIMEOUT_MS, Math.max(PLANNER_MIN_TIMEOUT_MS, Number.isFinite(t) ? t : PLANNER_DEFAULT_TIMEOUT_MS));
  const key = env.AILEXSI_AI_API_KEY;
  const config: DirectorProviderConfig = { enabled, baseUrl: norm.url, model, allowRemote, timeoutMs };
  if (key && key.length > 0) Object.defineProperty(config, "apiKey", { value: key, enumerable: false, writable: false });
  return { ok: true, config };
}

export function providerInfo(c: DirectorProviderConfig): DirectorProviderInfo {
  let remote = false;
  try {
    remote = !isLoopbackHost(new URL(c.baseUrl).hostname);
  } catch {
    remote = false;
  }
  return { enabled: c.enabled, baseUrl: c.baseUrl, model: c.model, hasApiKey: typeof c.apiKey === "string" && c.apiKey.length > 0, remote };
}

/** OpenAI compatible chat transport for ANY configured endpoint (Bearer only when a key is configured). */
export function createOpenAiCompatibleTransport(config: DirectorProviderConfig, fetchImpl: typeof fetch): PlannerTransport {
  const norm = normalizeOpenAiBaseUrl(config.baseUrl, config.allowRemote);
  if (!norm.ok) throw new PlannerTransportError("unavailable", norm.message);
  const url = norm.url + "/chat/completions";
  return {
    async chat(request: ChatRequest, signal?: AbortSignal): Promise<string> {
      const ctrl = new AbortController();
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        ctrl.abort();
      }, config.timeoutMs);
      const onAbort = () => ctrl.abort();
      signal?.addEventListener("abort", onAbort, { once: true });
      try {
        const headers: Record<string, string> = { "Content-Type": "application/json" };
        if (config.apiKey) headers.Authorization = "Bearer " + config.apiKey;
        let res: Response;
        try {
          res = await fetchImpl(url, { method: "POST", headers, body: JSON.stringify(request), signal: ctrl.signal, redirect: "error", credentials: "omit" });
        } catch {
          if (timedOut) throw new PlannerTransportError("timeout", "no answer within " + config.timeoutMs + " ms");
          if (signal?.aborted) throw new PlannerTransportError("aborted", "aborted");
          throw new PlannerTransportError("unavailable", "provider not reachable");
        }
        if (!res.ok) throw new PlannerTransportError("http", "HTTP " + res.status, res.status);
        const text = await readLimitedBody(res, ctrl);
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
// Recipe: prompt, validation, mapping (pure, deterministic)
// ---------------------------------------------------------------------------

export interface RecipeSectionInput {
  sectionIndex: number;
  label: AutoCutLabel;
  startSec: number;
  endSec: number;
  energyRel: number;
  confidence: number;
}

export interface RecipeSection {
  sectionIndex: number;
  cutDensity: CutDensity;
  visScenes: string[];
  prompt: string;
}

export interface DirectorRecipe {
  version: string;
  sections: RecipeSection[];
}

export function recipeInputsFrom(sections: readonly Section[]): RecipeSectionInput[] {
  return sections.slice(0, MAX_RECIPE_SECTIONS).map((s) => ({
    sectionIndex: s.index,
    label: s.label,
    startSec: Math.round(s.startTime * 1000) / 1000,
    endSec: Math.round(s.endTime * 1000) / 1000,
    energyRel: Math.round(s.evidence.energyRel * 1000) / 1000,
    confidence: Math.round(s.confidence * 1000) / 1000,
  }));
}

export function buildRecipePrompt(inputs: readonly RecipeSectionInput[], styleHint?: string): { system: string; user: string } {
  const system = [
    "You are the director of a music video. You only propose; deterministic code sets every cut on the beat grid.",
    "Answer with ONE JSON object and nothing else. No markdown.",
    'Schema: {"sections":[{"sectionIndex":integer,"cutDensity":"sparse"|"normal"|"dense","visScenes":[string,...],"prompt":string}]}',
    "Rules: exactly one entry per input section, same order, same sectionIndex.",
    "cutDensity: sparse for calm parts, dense for drops and high energy, normal otherwise.",
    "visScenes: 1 to " + MAX_RECIPE_SCENES + " ids, ONLY from this list: " + VISUALIZER_SCENE_IDS.join(", ") + ".",
    "prompt: one English sentence for a generated video clip of that section (max " + MAX_RECIPE_PROMPT + " characters).",
    "No other keys.",
  ].join("\n");
  const hint = typeof styleHint === "string" ? styleHint.replace(UNSAFE, " ").slice(0, 300) : "";
  const user = JSON.stringify({ styleHint: hint, sections: inputs });
  return { system, user };
}

export type RecipeErrorCode = "NOT_JSON" | "NOT_OBJECT" | "BAD_KEYS" | "SECTION_COUNT" | "SECTION_INDEX" | "BAD_DENSITY" | "BAD_SCENES" | "BAD_PROMPT";

function unfence(raw: string): string {
  const m = /^\s*```(?:json)?\s*\n([\s\S]*?)\n\s*```\s*$/.exec(raw);
  return m ? m[1]! : raw;
}

function exactKeys(o: Record<string, unknown>, keys: readonly string[]): boolean {
  const ks = Object.keys(o);
  return ks.length === keys.length && keys.every((k) => Object.prototype.hasOwnProperty.call(o, k));
}

export function validateRecipe(raw: string, inputs: readonly RecipeSectionInput[]): { ok: true; recipe: DirectorRecipe } | { ok: false; code: RecipeErrorCode; message: string } {
  const bad = (code: RecipeErrorCode, message: string) => ({ ok: false as const, code, message });
  if (typeof raw !== "string" || raw.length > PLANNER_MAX_RESPONSE_CHARS) return bad("NOT_JSON", "content missing or too large");
  let data: unknown;
  try {
    data = JSON.parse(unfence(raw));
  } catch {
    return bad("NOT_JSON", "model output is not valid JSON");
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) return bad("NOT_OBJECT", "top level is not an object");
  const top = data as Record<string, unknown>;
  if (!exactKeys(top, ["sections"]) || !Array.isArray(top.sections)) return bad("BAD_KEYS", "root must be exactly {sections:[...]}");
  const list = top.sections as unknown[];
  if (list.length !== inputs.length) return bad("SECTION_COUNT", "expected " + inputs.length + " sections, got " + list.length);
  const catalog = new Set<string>(VISUALIZER_SCENE_IDS);
  const out: RecipeSection[] = [];
  for (let i = 0; i < list.length; i++) {
    const s = list[i];
    if (!s || typeof s !== "object" || Array.isArray(s)) return bad("NOT_OBJECT", "section " + i + " is not an object");
    const so = s as Record<string, unknown>;
    if (!exactKeys(so, ["sectionIndex", "cutDensity", "visScenes", "prompt"])) return bad("BAD_KEYS", "section " + i + " keys must be sectionIndex, cutDensity, visScenes, prompt");
    if (so.sectionIndex !== inputs[i]!.sectionIndex) return bad("SECTION_INDEX", "section " + i + " has the wrong sectionIndex");
    if (!CUT_DENSITIES.includes(so.cutDensity as CutDensity)) return bad("BAD_DENSITY", "section " + i + " cutDensity invalid");
    const scenes = so.visScenes;
    if (!Array.isArray(scenes) || scenes.length < 1 || scenes.length > MAX_RECIPE_SCENES || !scenes.every((x) => typeof x === "string" && catalog.has(x))) {
      return bad("BAD_SCENES", "section " + i + " visScenes must be 1.." + MAX_RECIPE_SCENES + " catalog ids");
    }
    const prompt = typeof so.prompt === "string" ? so.prompt.trim() : "";
    if (prompt.length === 0 || prompt.length > MAX_RECIPE_PROMPT || UNSAFE.test(prompt)) return bad("BAD_PROMPT", "section " + i + " prompt invalid");
    out.push({ sectionIndex: so.sectionIndex as number, cutDensity: so.cutDensity as CutDensity, visScenes: [...new Set(scenes as string[])], prompt });
  }
  return { ok: true, recipe: { version: DIRECTOR_RECIPE_VERSION, sections: out } };
}

const BARS: Readonly<Record<CutDensity, Partial<Record<"introBars" | "buildupStartBars" | "buildupMidBars" | "breakdownBars" | "outroBars" | "unknownBars", number>>>> = {
  sparse: { introBars: 8, buildupStartBars: 4, buildupMidBars: 2, breakdownBars: 4, outroBars: 8, unknownBars: 4 },
  normal: {},
  dense: { introBars: 2, buildupStartBars: 1, buildupMidBars: 1, breakdownBars: 1, outroBars: 4, unknownBars: 1 },
};

const LABEL_KEYS: Readonly<Record<AutoCutLabel, readonly (keyof typeof BARS.sparse)[]>> = {
  intro: ["introBars"],
  buildup: ["buildupStartBars", "buildupMidBars"],
  breakdown: ["breakdownBars"],
  drop: [],
  outro: ["outroBars"],
  unknown: ["unknownBars"],
};

/**
 * Maps a validated recipe to planner options. Per label: the VIS scenes of all its sections (catalog ids only)
 * and the most frequent density (ties: normal). Drops keep their beat rule (dropBeatEnergyThreshold), dense drops
 * lower it to 0.6, sparse drops raise it to 0.9. Every value stays inside the planner's validated ranges.
 */
export function recipeToPlannerOptions(recipe: DirectorRecipe, inputs: readonly RecipeSectionInput[]): Partial<AutoCutOptions> {
  const byLabel = new Map<AutoCutLabel, { scenes: string[]; votes: Record<CutDensity, number> }>();
  for (let i = 0; i < recipe.sections.length; i++) {
    const label = inputs[i]!.label;
    const entry = byLabel.get(label) ?? { scenes: [], votes: { sparse: 0, normal: 0, dense: 0 } };
    for (const id of recipe.sections[i]!.visScenes) if (!entry.scenes.includes(id) && entry.scenes.length < 16) entry.scenes.push(id);
    entry.votes[recipe.sections[i]!.cutDensity] += 1;
    byLabel.set(label, entry);
  }
  const sceneIdsByLabel: Partial<Record<AutoCutLabel, string[]>> = {};
  const opts: Partial<AutoCutOptions> = {};
  const record = opts as Record<string, number>;
  for (const label of AUTO_CUT_LABELS) {
    const e = byLabel.get(label);
    if (!e) continue;
    sceneIdsByLabel[label] = e.scenes.length > 0 ? e.scenes : [...DEFAULT_SCENE_IDS_BY_LABEL[label]];
    const v = e.votes;
    const density: CutDensity = v.dense > v.normal && v.dense > v.sparse ? "dense" : v.sparse > v.normal && v.sparse > v.dense ? "sparse" : "normal";
    for (const k of LABEL_KEYS[label]) {
      const n = BARS[density][k];
      if (n !== undefined) record[k] = n;
    }
    if (label === "drop") opts.dropBeatEnergyThreshold = density === "dense" ? 0.6 : density === "sparse" ? 0.9 : DEFAULT_AUTO_CUT_OPTIONS.dropBeatEnergyThreshold;
  }
  opts.sceneIdsByLabel = sceneIdsByLabel;
  return opts;
}

/** Deterministic per section prompts (no AI): used for media.generate when the director is off. */
export function deterministicPrompts(inputs: readonly RecipeSectionInput[]): { sectionIndex: number; prompt: string }[] {
  const mood: Record<AutoCutLabel, string> = {
    intro: "slow establishing shot, soft light, calm abstract motion",
    buildup: "rising tension, accelerating camera, growing light",
    breakdown: "floating calm, wide space, gentle drift",
    drop: "explosive energy, fast motion, strobing gold light",
    outro: "fading light, slow pull back, calm ending",
    unknown: "abstract resonance waves, steady motion",
  };
  return inputs.map((s) => ({ sectionIndex: s.sectionIndex, prompt: "Abstract music video, " + mood[s.label] + ", dark gold palette." }));
}

export type DirectorOutcome =
  | { used: "ai"; recipe: DirectorRecipe; options: Partial<AutoCutOptions>; provider: DirectorProviderInfo; requestMs: number }
  | { used: "deterministic"; reason: string; code: string; options: Partial<AutoCutOptions>; provider: DirectorProviderInfo | null };

/**
 * Asks the configured provider for a recipe. Never throws. Flag off: no transport is created, zero network calls.
 */
export async function proposeDirectorRecipe(args: {
  env: Readonly<Record<string, string | undefined>>;
  sections: readonly Section[];
  styleHint?: string;
  fetchImpl: typeof fetch;
  now?: () => number;
  /** "deterministic" skips the provider. "auto" and "ai" still need the env opt-in flag AILEXSI_AI_DIRECTOR=1. */
  mode?: "auto" | "ai" | "deterministic";
}): Promise<DirectorOutcome> {
  const cfg = directorConfigFromEnv(args.env);
  if (args.mode === "deterministic") return { used: "deterministic", code: "MODE_DETERMINISTIC", reason: "deterministic mode requested", options: {}, provider: cfg.ok ? providerInfo(cfg.config) : null };
  if (!cfg.ok) return { used: "deterministic", code: cfg.code, reason: cfg.message, options: {}, provider: null };
  const info = providerInfo(cfg.config);
  if (!cfg.config.enabled) return { used: "deterministic", code: "FLAG_OFF", reason: "AI director is off (set AILEXSI_AI_DIRECTOR=1 to opt in)", options: {}, provider: info };
  const inputs = recipeInputsFrom(args.sections);
  if (inputs.length === 0) return { used: "deterministic", code: "NO_SECTIONS", reason: "no sections to direct", options: {}, provider: info };
  let transport: PlannerTransport;
  try {
    transport = createOpenAiCompatibleTransport(cfg.config, args.fetchImpl);
  } catch (e) {
    return { used: "deterministic", code: "TRANSPORT_REFUSED", reason: e instanceof Error ? e.message : "transport refused", options: {}, provider: info };
  }
  const prompt = buildRecipePrompt(inputs, args.styleHint);
  const request: ChatRequest = {
    model: cfg.config.model,
    messages: [
      { role: "system", content: prompt.system },
      { role: "user", content: prompt.user },
    ],
    temperature: 0,
    seed: PLANNER_SEED,
    stream: false,
    response_format: { type: "json_object" },
  };
  const now = args.now ?? (() => Date.now());
  const t0 = now();
  let content: string;
  try {
    content = await transport.chat(request);
  } catch (e) {
    const kind = e instanceof PlannerTransportError ? e.kind : "unavailable";
    const msg = e instanceof PlannerTransportError ? e.message : "transport failed";
    return { used: "deterministic", code: "PROVIDER_" + kind.toUpperCase(), reason: msg, options: {}, provider: info };
  }
  const checked = validateRecipe(content, inputs);
  if (!checked.ok) return { used: "deterministic", code: "INVALID_RECIPE_" + checked.code, reason: checked.message, options: {}, provider: info };
  return { used: "ai", recipe: checked.recipe, options: recipeToPlannerOptions(checked.recipe, inputs), provider: info, requestMs: Math.max(0, now() - t0) };
}
