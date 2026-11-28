import { describe, expect, it } from "vitest";
import {
  buildPlannerPrompt,
  buildSectionInputs,
  CAMERA_MOVES,
  createFetchTransport,
  expectedIntensity,
  INTENSITY_TOLERANCE,
  isLoopbackBaseUrl,
  isScenePlannerEnabled,
  normalizePlannerBaseUrl,
  OLLAMA_DEFAULT_BASE_URL,
  OLLAMA_DEFAULT_MODEL,
  PLANNER_MAX_RESPONSE_BYTES,
  PLANNER_MAX_SECTIONS,
  PLANNER_SEED,
  planScenesWithOllama,
  PlannerTransportError,
  SCENE_PLANNER_FLAG_KEY,
  validatePlannerOutput,
  type ChatRequest,
  type PlannerOutcome,
  type PlannerTransport,
  type ScenePlanProposal,
} from "../../src/ai-video/ollamaScenePlanner";
import { applySceneProposal, MAX_MARKER_LABEL, proposalToMarkers, validateProposalForApply } from "../../src/ai-video/scenePlannerApply";
import type { Section, SectionLabel, StemSectionsResult } from "../../src/ai-video/stemSections";
import type { SceneSegment, StemBeatSlicerResult } from "../../src/ai-video/stemBeatSlicer";
import { applyUndo, applyRedo, createSession } from "../../src/app/session";
import { createMemoryBlobStore } from "../../src/core/persistence";

// Mock transport only. No network. A live run against the real Ollama (M.G.M.'s machine) is an OPEN HUMAN TEST.

const LABELS: SectionLabel[] = ["intro", "buildup", "breakdown", "drop", "outro"];
const BARS = [8, 8, 8, 16, 8];

function makeFixture(): { result: StemBeatSlicerResult; sections: StemSectionsResult } {
  const barSec = 2;
  let bar = 0;
  const secs: Section[] = LABELS.map((label, i) => {
    const startBar = bar;
    bar += BARS[i]!;
    const energyRel = [0.2, 0.55, 0.3, 1, 0.45][i]!;
    return {
      index: i,
      label,
      startTime: startBar * barSec,
      endTime: bar * barSec,
      startBar,
      endBar: bar,
      confidence: 0.8,
      boundaryNovelty: 0.3,
      evidence: {
        energyRel, energySlope: 0, densitySlope: 0, drumsLevel: 0.5, drumsActiveShare: 1, bassActiveShare: null,
        othersActiveShare: null, prevEnergyRel: null, nextEnergyRel: null,
        scores: { intro: 0, buildup: 0, breakdown: 0, drop: 0, outro: 0 }, rules: ["test"],
      },
    };
  });
  const duration = bar * barSec;
  const scenes: SceneSegment[] = [];
  for (let s = 0; s < bar / 4; s++) {
    scenes.push({
      index: s, startTime: s * 8, endTime: (s + 1) * 8, duration: 8, frameCount: 129, frameDuration: 8, frameResidual: 0, energy: 0.5,
      beatPosition: 1, barPosition: s * 4, beatIndex: s * 16, startKind: "downbeat", endKind: "downbeat", sectionType: null,
    });
  }
  const result = {
    version: "t", status: "OK", warnings: [], sampleRate: 48000, duration, bpm: 120, bpmConfidence: 1, bpmCandidates: [], beatPeriodSec: 0.5,
    beats: [], downbeats: [], downbeatConfidence: 0.5, downbeatPhaseScores: [], barPhase: 0, localBpmRange: null, beatsPerBar: 4, onsets: [], scenes,
    profile: { id: "generic-24", label: "g", fps: 24, frameStep: 1, frameOffset: 0, minFrames: 1, maxFrames: 100000, assumption: "" },
    analysis: { hopSize: 1, frameSize: 1, frameRate: 1, gridOnsetAgreement: 1 },
  } as StemBeatSlicerResult;
  const sections: StemSectionsResult = {
    version: "s", status: "OK", warnings: [], error: null, duration, stemsUsed: ["drums"], barCount: bar, bars: [], novelty: [], sections: secs,
    params: { minSectionBars: 8, minNovelty: 0.08, relNovelty: 0.3, activeAbsFloor: 0.001, activeRel: 0.1 },
  };
  return { result, sections };
}

const ANCHORS = { style: "gritty 35mm cyberpunk film", subject: "a lone dancer in a silver jacket", palette: "teal and magenta neon" };

function goodModelOutput(fx = makeFixture()): string {
  const inputs = buildSectionInputs(fx.result, fx.sections);
  return JSON.stringify({
    anchors: ANCHORS,
    sections: inputs.map((s) => ({
      sectionIndex: s.sectionIndex,
      prompt: `${s.label} scene, wide shot of the empty street`,
      camera: s.label === "drop" ? "crash-zoom" : "slow-push-in",
      motionIntensity: s.expectedIntensity,
      motionText: `camera moves with ${s.label} energy`,
    })),
  });
}

class MockTransport implements PlannerTransport {
  calls: ChatRequest[] = [];
  constructor(private readonly reply: string | (() => Promise<string>)) {}
  async chat(req: ChatRequest): Promise<string> {
    this.calls.push(structuredClone(req));
    return typeof this.reply === "string" ? this.reply : this.reply();
  }
}

const fail = (o: PlannerOutcome) => (o.ok ? "OK" : `${o.status}:${o.error.code}`);

describe("scene planner: flag and loopback guard", () => {
  it("flag defaults to OFF, only the exact value 1 turns it on", () => {
    expect(isScenePlannerEnabled({ getItem: () => null })).toBe(false);
    expect(isScenePlannerEnabled({ getItem: () => "true" })).toBe(false);
    expect(isScenePlannerEnabled({ getItem: () => "0" })).toBe(false);
    expect(isScenePlannerEnabled({ getItem: (k) => (k === SCENE_PLANNER_FLAG_KEY ? "1" : null) })).toBe(true);
    expect(isScenePlannerEnabled({ getItem: () => { throw new Error("denied"); } })).toBe(false);
    expect(isScenePlannerEnabled(null)).toBe(false);
  });

  it("flag off: no transport call, status DISABLED (also when enabled is omitted)", async () => {
    const t = new MockTransport(goodModelOutput());
    const fx = makeFixture();
    expect(fail(await planScenesWithOllama({ ...fx, transport: t, enabled: false }))).toBe("DISABLED:FLAG_OFF");
    expect(fail(await planScenesWithOllama({ ...fx, transport: t }))).toBe("DISABLED:FLAG_OFF");
    expect(t.calls).toHaveLength(0);
  });

  it("accepts only port 11434 on canonical 127.0.0.1 and normalizes localhost / ::1", () => {
    for (const u of [
      OLLAMA_DEFAULT_BASE_URL,
      "http://localhost:11434/v1",
      "http://LOCALHOST:11434/v1",
      "http://[::1]:11434/v1",
      "https://127.0.0.1:11434/v1",
      "http://127.0.0.1:11434/v1/",
      "http://127.1:11434/v1",
    ]) {
      expect(isLoopbackBaseUrl(u), u).toBe(true);
    }
    expect(normalizePlannerBaseUrl("http://localhost:11434/v1")).toBe("http://127.0.0.1:11434/v1");
    expect(normalizePlannerBaseUrl("http://[::1]:11434/v1")).toBe("http://127.0.0.1:11434/v1");
    expect(normalizePlannerBaseUrl("https://127.0.0.1:11434/v1")).toBe("https://127.0.0.1:11434/v1");
  });

  it("rejects other loopback ports and non 127.0.0.1 hosts", () => {
    for (const u of ["http://127.0.0.1:7777/v1", "http://127.0.0.1:1421/v1", "http://localhost:7777/v1", "http://[::1]:1421/v1"]) {
      expect(isLoopbackBaseUrl(u), u).toBe(false);
    }
    for (const u of ["http://127.1.2.3:11434/v1", "http://127.0.0.2:11434/v1", "https://127.0.0.1/v1", "http://127.0.0.1/v1"]) {
      expect(isLoopbackBaseUrl(u), u).toBe(false);
    }
  });

  it("rejects the security bypass variants", () => {
    const bypass = [
      "http://localhost./v1",
      "http://localhost.evil.com/v1",
      "http://127.0.0.1@evil.com/v1",
      "http://evil.com#@127.0.0.1/v1",
      "http://[::ffff:127.0.0.1]/v1",
      "http://[0:0:0:0:0:0:0:1]/v1",
      "http://0.0.0.0/v1",
      "http://127.1/v1",
      "http://2130706433/v1",
      "http://0x7f.0.0.1/v1",
      "http://0177.0.0.1/v1",
      "http://127.0.0.1.nip.io/v1",
      "http://LOCALHOST/v1",
      "http://127.0.0.1:11434/v1%2f",
      "http://127.0.0.1\\@evil.com/v1",
      "http://127.0.0.1:7777/v1",
      "http://127.0.0.1:1421/v1",
      "file:///v1",
      "http://xn--localhost/v1",
      "http://localhost%2eevil.com/v1",
      "http://example.com/v1",
      "http://192.168.1.5:11434/v1",
      "http://10.0.0.1/v1",
      "http://0.0.0.0:11434/v1",
      "http://127.0.0.1.evil.com/v1",
      "http://user:pw@127.0.0.1:11434/v1",
      "http://127.0.0.1:11434/v1?x=1",
      "http://127.0.0.1:11434/v2",
      "http://127.0.0.1:11434/",
      "ftp://127.0.0.1/v1",
      "",
      "not a url",
      "http://127.0.0.256/v1",
      "http://[::2]/v1",
    ];
    expect(bypass.length).toBeGreaterThanOrEqual(24);
    for (const u of bypass) expect(isLoopbackBaseUrl(u), u).toBe(false);
  });

  it("non loopback base URL: NON_LOOPBACK_URL, nothing is called", async () => {
    const t = new MockTransport(goodModelOutput());
    const out = await planScenesWithOllama({ ...makeFixture(), transport: t, enabled: true, options: { baseUrl: "http://api.openai.com/v1" } });
    expect(fail(out)).toBe("NON_LOOPBACK_URL:NON_LOOPBACK");
    expect(t.calls).toHaveLength(0);
    expect(() => createFetchTransport({ baseUrl: "https://example.com/v1" })).toThrow(PlannerTransportError);
  });
});

describe("scene planner: protocol", () => {
  it("sends one OpenAI compatible request: temperature 0, seed, no stream, json mode, no auth, deterministic prompt", async () => {
    const fx = makeFixture();
    const t1 = new MockTransport(goodModelOutput(fx));
    const t2 = new MockTransport(goodModelOutput(fx));
    const a = await planScenesWithOllama({ ...fx, transport: t1, enabled: true, options: { styleHint: "neon noir" } });
    const b = await planScenesWithOllama({ ...makeFixture(), transport: t2, enabled: true, options: { styleHint: "neon noir" } });
    expect(a.ok && b.ok).toBe(true);
    expect(t1.calls).toHaveLength(1);
    const req = t1.calls[0]!;
    expect(req.model).toBe(OLLAMA_DEFAULT_MODEL);
    expect(req.temperature).toBe(0);
    expect(req.seed).toBe(PLANNER_SEED);
    expect(req.stream).toBe(false);
    expect(req.response_format).toEqual({ type: "json_object" });
    expect(req.messages.map((m) => m.role)).toEqual(["system", "user"]);
    expect(JSON.stringify(req)).not.toMatch(/api[_-]?key|authorization|bearer/i);
    expect(JSON.stringify(t1.calls)).toBe(JSON.stringify(t2.calls));
    expect(a).toEqual(b);
    const user = JSON.parse(req.messages[1]!.content);
    expect(user.sections).toHaveLength(5);
    expect(user.sections[3].expectedIntensity).toBe(expectedIntensity("drop", 1));
    expect(user.styleHint).toBe("neon noir");
  });

  it("buildPlannerPrompt is pure and sanitizes the style hint", () => {
    const fx = makeFixture();
    const before = JSON.stringify(fx);
    const p1 = buildPlannerPrompt(fx.result, fx.sections, { styleHint: "a\u0000b\n\n" + "x".repeat(1000) });
    const p2 = buildPlannerPrompt(fx.result, fx.sections, { styleHint: "a\u0000b\n\n" + "x".repeat(1000) });
    expect(p1).toEqual(p2);
    expect(JSON.stringify(fx)).toBe(before);
    const hint = JSON.parse(p1.user).styleHint as string;
    expect(hint.length).toBeLessThanOrEqual(300);
    expect(hint).not.toMatch(/[\u0000-\u001f]/);
    expect(hint.startsWith("a b x")).toBe(true);
  });

  it("expectedIntensity follows label and energy and stays in 0..1", () => {
    expect(expectedIntensity("drop", 1)).toBeGreaterThan(expectedIntensity("breakdown", 0.3));
    expect(expectedIntensity("buildup", 0.6)).toBeGreaterThan(expectedIntensity("intro", 0.2));
    for (const l of LABELS) for (const e of [-1, 0, 0.5, 1, 7, NaN]) {
      const v = expectedIntensity(l, e);
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThanOrEqual(1);
    }
  });
});

describe("scene planner: proposal", () => {
  it("one consistent description per section, shared anchors in every composed prompt, scenes mapped, applied false", async () => {
    const fx = makeFixture();
    const out = await planScenesWithOllama({ ...fx, transport: new MockTransport(goodModelOutput(fx)), enabled: true });
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    const p = out.proposal;
    expect(p.applied).toBe(false);
    expect(p.sections).toHaveLength(5);
    expect(p.anchors).toEqual(ANCHORS);
    for (const s of p.sections) {
      expect(s.composedPrompt).toContain(ANCHORS.subject);
      expect(s.composedPrompt).toContain(ANCHORS.style);
      expect(s.composedPrompt).toContain(ANCHORS.palette);
      expect((CAMERA_MOVES as readonly string[]).includes(s.camera)).toBe(true);
      expect(Math.abs(s.motionIntensity - s.expectedIntensity)).toBeLessThanOrEqual(INTENSITY_TOLERANCE);
    }
    expect(p.sections[3]!.motionIntensity).toBeGreaterThan(p.sections[0]!.motionIntensity);
    expect(p.scenes).toHaveLength(fx.result.scenes.length);
    for (const sc of p.scenes) {
      const sec = p.sections[sc.sectionIndex]!;
      expect(sc.composedPrompt).toBe(sec.composedPrompt);
      expect(sc.camera).toBe(sec.camera);
      const slicerScene = fx.result.scenes[sc.sceneIndex]!;
      expect(sc.startTime).toBe(slicerScene.startTime);
      expect(slicerScene.startTime).toBeGreaterThanOrEqual(sec.startTime - 1e-9);
      expect(slicerScene.startTime).toBeLessThan(sec.endTime);
    }
    expect(p.sections.map((s) => s.sceneCount)).toEqual([2, 2, 2, 4, 2]);
    expect(p.requestId).toMatch(/^[0-9a-f]{8}$/);
  });

  it("does not mutate the slicer or section inputs", async () => {
    const fx = makeFixture();
    const before = JSON.stringify(fx);
    await planScenesWithOllama({ ...fx, transport: new MockTransport(goodModelOutput(fx)), enabled: true });
    expect(JSON.stringify(fx)).toBe(before);
  });
});

describe("scene planner: strict validation, fail closed", () => {
  const fx = makeFixture();
  const inputs = buildSectionInputs(fx.result, fx.sections);
  const good = () => JSON.parse(goodModelOutput(fx));
  const code = (raw: string) => {
    const r = validatePlannerOutput(raw, inputs);
    return r.ok ? "OK" : r.error.code;
  };

  it("accepts the good output and one surrounding json fence", () => {
    expect(code(JSON.stringify(good()))).toBe("OK");
    expect(code("```json\n" + JSON.stringify(good()) + "\n```")).toBe("OK");
  });

  it("rejects text around the JSON, non JSON and non objects", () => {
    expect(code("Here is the plan: " + JSON.stringify(good()))).toBe("NOT_JSON");
    expect(code("")).toBe("NOT_JSON");
    expect(code("[]")).toBe("NOT_OBJECT");
    expect(code("null")).toBe("NOT_OBJECT");
    expect(code("42")).toBe("NOT_OBJECT");
  });

  it("rejects extra and missing keys at every level", () => {
    const a = good(); a.extra = 1;
    expect(code(JSON.stringify(a))).toBe("UNEXPECTED_KEY");
    const b = good(); delete b.anchors;
    expect(code(JSON.stringify(b))).toBe("MISSING_KEY");
    const c = good(); c.anchors.mood = "x";
    expect(code(JSON.stringify(c))).toBe("UNEXPECTED_KEY");
    const d = good(); delete d.sections[2].camera;
    expect(code(JSON.stringify(d))).toBe("MISSING_KEY");
    const e = good(); e.sections[1].note = "x";
    expect(code(JSON.stringify(e))).toBe("UNEXPECTED_KEY");
    expect(code('{"anchors":{"style":"a","subject":"b","palette":"c"},"sections":[],"__proto__":{"x":1}}')).toBe("UNEXPECTED_KEY");
  });

  it("rejects partial output (too few or too many sections) and wrong index order", () => {
    const a = good(); a.sections.pop();
    expect(code(JSON.stringify(a))).toBe("SECTION_COUNT");
    const b = good(); b.sections.push(b.sections[0]);
    expect(code(JSON.stringify(b))).toBe("SECTION_COUNT");
    const c = good(); [c.sections[0], c.sections[1]] = [c.sections[1], c.sections[0]];
    expect(code(JSON.stringify(c))).toBe("SECTION_INDEX");
    const d = good(); d.sections[0].sectionIndex = "0";
    expect(code(JSON.stringify(d))).toBe("SECTION_INDEX");
    const e = good(); e.sections = {};
    expect(code(JSON.stringify(e))).toBe("BAD_TYPE");
  });

  it("rejects bad anchors, prompts, cameras, intensities and motion text", () => {
    const a = good(); a.anchors.style = "";
    expect(code(JSON.stringify(a))).toBe("BAD_ANCHOR");
    const a2 = good(); a2.anchors.subject = "x".repeat(161);
    expect(code(JSON.stringify(a2))).toBe("BAD_ANCHOR");
    const a3 = good(); a3.anchors.palette = 5;
    expect(code(JSON.stringify(a3))).toBe("BAD_ANCHOR");
    const b = good(); b.sections[0].prompt = "   ";
    expect(code(JSON.stringify(b))).toBe("BAD_PROMPT");
    const b2 = good(); b2.sections[0].prompt = "x".repeat(601);
    expect(code(JSON.stringify(b2))).toBe("BAD_PROMPT");
    const b3 = good(); b3.sections[0].prompt = "line\u0007bell";
    expect(code(JSON.stringify(b3))).toBe("BAD_PROMPT");
    const wide = [0x061c, 0x2028, 0x2029, 0x00ad, 0x2060, 0x2064, 0x206a, 0x206f, 0xfff9, 0xfffb, 0x180e, 0x034f, 0xe0001, 0xe0020].map((c) => String.fromCodePoint(c));
    for (const ch of ["\u0080", "\u200b", "\u200f", "\u202a", "\u202e", "\u2066", "\u2069", "\ufeff", ...wide]) {
      const bx = good(); bx.sections[0].prompt = `clean${ch}text`;
      expect(code(JSON.stringify(bx)), ch).toBe("BAD_PROMPT");
      const ax = good(); ax.anchors.style = `gritty${ch}film`;
      expect(code(JSON.stringify(ax)), ch).toBe("BAD_ANCHOR");
      const mx = good(); mx.sections[0].motionText = `moves${ch}in`;
      expect(code(JSON.stringify(mx)), ch).toBe("BAD_MOTION_TEXT");
    }
    const c = good(); c.sections[0].camera = "dolly-zoom-of-doom";
    expect(code(JSON.stringify(c))).toBe("BAD_CAMERA");
    for (const v of [-0.1, 1.1, "0.5", null]) {
      const d = good(); d.sections[0].motionIntensity = v;
      expect(code(JSON.stringify(d))).toBe("BAD_INTENSITY");
    }
    const e = good(); e.sections[0].motionText = "";
    expect(code(JSON.stringify(e))).toBe("BAD_MOTION_TEXT");
  });

  it("rejects a motion intensity that contradicts the section label and energy", () => {
    const a = good(); a.sections[3].motionIntensity = 0.1; // drop expected about 0.9
    expect(code(JSON.stringify(a))).toBe("INTENSITY_OUT_OF_RANGE");
    const b = good(); b.sections[0].motionIntensity = 0.95; // intro expected about 0.23
    expect(code(JSON.stringify(b))).toBe("INTENSITY_OUT_OF_RANGE");
    const c = good(); c.sections[0].motionIntensity = inputs[0]!.expectedIntensity + INTENSITY_TOLERANCE - 0.01;
    expect(code(JSON.stringify(c))).toBe("OK");
  });

  it("planScenesWithOllama maps every invalid output to INVALID_OUTPUT and returns no proposal", async () => {
    const a = good(); a.sections.pop();
    for (const raw of ["not json", JSON.stringify(a), "{}", ""]) {
      const out = await planScenesWithOllama({ ...fx, transport: new MockTransport(raw), enabled: true });
      expect(out.ok).toBe(false);
      if (!out.ok) {
        expect(out.status).toBe("INVALID_OUTPUT");
        expect("proposal" in out).toBe(false);
      }
    }
  });
});

describe("scene planner: provider failures never invent a plan", () => {
  const fx = makeFixture();
  const run = (reply: () => Promise<string>, signal?: AbortSignal) =>
    planScenesWithOllama({ ...fx, transport: new MockTransport(reply), enabled: true, signal });

  it("unreachable and timeout: PROVIDER_UNAVAILABLE", async () => {
    expect(fail(await run(async () => { throw new PlannerTransportError("unavailable", "ECONNREFUSED"); }))).toBe("PROVIDER_UNAVAILABLE:UNREACHABLE");
    expect(fail(await run(async () => { throw new PlannerTransportError("timeout", "slow"); }))).toBe("PROVIDER_UNAVAILABLE:TIMEOUT");
  });

  it("HTTP errors, bad responses and unknown errors: PROVIDER_ERROR", async () => {
    expect(fail(await run(async () => { throw new PlannerTransportError("http", "HTTP 404", 404); }))).toBe("PROVIDER_ERROR:HTTP_404");
    expect(fail(await run(async () => { throw new PlannerTransportError("bad_response", "x"); }))).toBe("PROVIDER_ERROR:BAD_RESPONSE");
    expect(fail(await run(async () => { throw new Error("boom"); }))).toBe("PROVIDER_ERROR:TRANSPORT_FAILED");
  });

  it("abort: ABORTED", async () => {
    expect(fail(await run(async () => { throw new PlannerTransportError("aborted", "a"); }))).toBe("ABORTED:ABORTED");
  });

  it("non string content from a misbehaving transport is INVALID_OUTPUT", async () => {
    expect(fail(await run(async () => 42 as unknown as string))).toBe("INVALID_OUTPUT:BAD_CONTENT");
  });

  it("invalid inputs fail before any call", async () => {
    const t = new MockTransport(goodModelOutput(fx));
    const base = { transport: t, enabled: true };
    expect(fail(await planScenesWithOllama({ ...base, result: { ...fx.result, status: "NO_RHYTHM" }, sections: fx.sections }))).toBe("INVALID_INPUT:RESULT_NOT_OK");
    expect(fail(await planScenesWithOllama({ ...base, result: fx.result, sections: { ...fx.sections, status: "TOO_SHORT" } }))).toBe("INVALID_INPUT:SECTIONS_NOT_OK");
    expect(fail(await planScenesWithOllama({ ...base, result: fx.result, sections: { ...fx.sections, sections: [] } }))).toBe("INVALID_INPUT:SECTIONS_NOT_OK");
    const many = Array.from({ length: PLANNER_MAX_SECTIONS + 1 }, (_, i) => ({ ...fx.sections.sections[0]!, index: i }));
    expect(fail(await planScenesWithOllama({ ...base, result: fx.result, sections: { ...fx.sections, sections: many } }))).toBe("INVALID_INPUT:TOO_MANY_SECTIONS");
    expect(fail(await planScenesWithOllama({ ...base, result: fx.result, sections: fx.sections, options: { model: "" } }))).toBe("INVALID_INPUT:BAD_MODEL");
    expect(fail(await planScenesWithOllama({ ...base, result: null as unknown as StemBeatSlicerResult, sections: fx.sections }))).toBe("INVALID_INPUT:RESULT_NOT_OK");
    expect(t.calls).toHaveLength(0);
  });
});

describe("scene planner: fetch transport", () => {
  const req = (): ChatRequest => ({
    model: "m", messages: [{ role: "user", content: "x" }], temperature: 0, seed: 1, stream: false, response_format: { type: "json_object" },
  });
  const okFetch = (body: unknown, status = 200) =>
    (async () => new Response(typeof body === "string" ? body : JSON.stringify(body), { status })) as unknown as typeof fetch;

  it("posts to <base>/chat/completions without credentials or auth header and returns the content", async () => {
    let seen: { url: string; init: RequestInit } | null = null;
    const f = (async (url: string, init: RequestInit) => {
      seen = { url, init };
      return new Response(JSON.stringify({ choices: [{ message: { content: "{\"a\":1}" } }] }), { status: 200 });
    }) as unknown as typeof fetch;
    const t = createFetchTransport({ fetchImpl: f });
    expect(await t.chat(req())).toBe("{\"a\":1}");
    expect(seen!.url).toBe("http://127.0.0.1:11434/v1/chat/completions");
    const tLocal = createFetchTransport({ baseUrl: "http://localhost:11434/v1", fetchImpl: f });
    await tLocal.chat(req());
    expect(seen!.url).toBe("http://127.0.0.1:11434/v1/chat/completions");
    expect(seen!.init.method).toBe("POST");
    expect(seen!.init.redirect).toBe("error");
    expect(seen!.init.credentials).toBe("omit");
    expect(JSON.stringify(seen!.init.headers)).not.toMatch(/authorization|api/i);
    expect(JSON.parse(seen!.init.body as string).temperature).toBe(0);
  });

  it("maps connection failure, HTTP error, bad bodies and oversize to typed errors", async () => {
    const kind = async (f: typeof fetch) => {
      try { await createFetchTransport({ fetchImpl: f }).chat(req()); return "none"; } catch (e) { return e instanceof PlannerTransportError ? `${e.kind}:${e.httpStatus}` : "other"; }
    };
    expect(await kind((async () => { throw new TypeError("fetch failed"); }) as unknown as typeof fetch)).toBe("unavailable:null");
    expect(await kind(okFetch("nope", 500))).toBe("http:500");
    expect(await kind(okFetch("not json"))).toBe("bad_response:null");
    expect(await kind(okFetch({ choices: [] }))).toBe("bad_response:null");
    expect(await kind(okFetch({ choices: [{ message: { content: 5 } }] }))).toBe("bad_response:null");
    expect(await kind(okFetch("x".repeat(PLANNER_MAX_RESPONSE_BYTES + 1)))).toBe("bad_response:null");
  });

  it("checks Content-Length before reading and caps the body at 256 KB via the reader", async () => {
    let read = false;
    const tooLong = async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ "content-length": String(PLANNER_MAX_RESPONSE_BYTES + 1) }),
      body: { getReader() { read = true; throw new Error("body should not be read"); }, cancel: async () => {} },
    }) as unknown as Response;
    await expect(createFetchTransport({ fetchImpl: (async () => tooLong()) as unknown as typeof fetch }).chat(req()))
      .rejects.toMatchObject({ kind: "bad_response" });
    expect(read).toBe(false);

    const chunks = [new Uint8Array(200_000), new Uint8Array(PLANNER_MAX_RESPONSE_BYTES - 200_000 + 1)];
    let i = 0;
    let cancelled = false;
    const streamFetch = async () => ({
      ok: true,
      status: 200,
      headers: new Headers(),
      body: {
        getReader() {
          return {
            async read() {
              if (i < chunks.length) return { done: false, value: chunks[i++] };
              return { done: true, value: undefined };
            },
            async cancel() { cancelled = true; },
          };
        },
      },
    }) as unknown as Response;
    await expect(createFetchTransport({ fetchImpl: (async () => streamFetch()) as unknown as typeof fetch }).chat(req()))
      .rejects.toMatchObject({ kind: "bad_response" });
    expect(cancelled).toBe(true);
  });

  it("times out and honors an external abort", async () => {
    const hang = ((_u: string, init: RequestInit) =>
      new Promise((_r, rej) => { init.signal!.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError"))); })) as unknown as typeof fetch;
    const t = createFetchTransport({ fetchImpl: hang, timeoutMs: 1000 });
    await expect(t.chat(req())).rejects.toMatchObject({ kind: "timeout" });
    const ctrl = new AbortController();
    const p = createFetchTransport({ fetchImpl: hang, timeoutMs: 600_000 }).chat(req(), ctrl.signal);
    ctrl.abort();
    await expect(p).rejects.toMatchObject({ kind: "aborted" });
    const pre = new AbortController();
    pre.abort();
    await expect(createFetchTransport({ fetchImpl: hang }).chat(req(), pre.signal)).rejects.toMatchObject({ kind: "aborted" });
  }, 10_000);
});

describe("scene planner: apply via withHistory (undoable, flag gated)", () => {
  async function proposal() {
    const fx = makeFixture();
    const out = await planScenesWithOllama({ ...fx, transport: new MockTransport(goodModelOutput(fx)), enabled: true });
    if (!out.ok) throw new Error("fixture plan failed");
    return out.proposal;
  }

  it("maps sections to markers deterministically", async () => {
    const p = await proposal();
    const m = proposalToMarkers(p);
    expect(m).toEqual(proposalToMarkers(p));
    expect(m.map((x) => x.timeMs)).toEqual([0, 16000, 32000, 48000, 80000]);
    expect(m[0]!.label.startsWith("intro: ")).toBe(true);
    for (const x of m) expect(x.label.length).toBeLessThanOrEqual(MAX_MARKER_LABEL);
  });

  it("flag off: session unchanged, error text, no history step", async () => {
    const s = createSession(createMemoryBlobStore());
    const out = applySceneProposal(s, await proposal(), { enabled: false });
    expect(out.project).toBe(s.project);
    expect(out.history).toBe(s.history);
    expect(out.error).toMatch(/disabled/i);
  });

  it("flag on: ONE history step adds the markers, undo restores the exact project, redo reapplies", async () => {
    const s = createSession(createMemoryBlobStore());
    const p = await proposal();
    const applied = applySceneProposal(s, p, { enabled: true });
    expect(applied.error).toBeNull();
    expect(applied.project.markers).toHaveLength(5);
    expect(applied.project.schemaVersion).toBe(5);
    expect(applied.history).not.toBe(s.history);
    const undone = applyUndo(applied);
    expect(undone.project.markers).toEqual(s.project.markers);
    expect(undone.project.markers).toHaveLength(0);
    const redone = applyRedo(undone);
    expect(redone.project.markers).toHaveLength(5);
    // One undo removes all five (single step), not just one.
    expect(applyUndo(redone).project.markers).toHaveLength(0);
  });

  it("the proposal itself is never modified by applying it", async () => {
    const p = await proposal();
    const before = JSON.stringify(p);
    applySceneProposal(createSession(createMemoryBlobStore()), p, { enabled: true });
    expect(JSON.stringify(p)).toBe(before);
    expect(p.applied).toBe(false);
  });

  it("a forged proposal is revalidated and does not add markers or a history entry", async () => {
    const s = createSession(createMemoryBlobStore());
    const p = await proposal();
    expect(validateProposalForApply(p).ok).toBe(true);

    const far = structuredClone(p) as ScenePlanProposal;
    far.sections[0]!.startTime = 10_000;
    expect(validateProposalForApply(far).ok).toBe(false);
    const outFar = applySceneProposal(s, far, { enabled: true });
    expect(outFar.project).toBe(s.project);
    expect(outFar.history).toBe(s.history);
    expect(outFar.project.markers).toHaveLength(0);
    expect(outFar.error).toMatch(/time|contiguous/i);

    const bidi = structuredClone(p) as ScenePlanProposal;
    bidi.sections[0]!.prompt = `intro\u202escene`;
    bidi.sections[0]!.composedPrompt = "will be rejected by the validator";
    const outBidi = applySceneProposal(s, bidi, { enabled: true });
    expect(outBidi.project).toBe(s.project);
    expect(outBidi.history).toBe(s.history);
    expect(outBidi.project.markers).toHaveLength(0);

    const empty = structuredClone(p) as ScenePlanProposal;
    (empty as { sections: unknown }).sections = [];
    const outEmpty = applySceneProposal(s, empty, { enabled: true });
    expect(outEmpty.project).toBe(s.project);
    expect(outEmpty.history).toBe(s.history);
    expect(outEmpty.project.markers).toHaveLength(0);
  });
});
