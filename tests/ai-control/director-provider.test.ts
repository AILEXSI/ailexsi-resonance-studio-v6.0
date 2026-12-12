import { beforeAll, describe, expect, it, vi } from "vitest";
import { directorConfigFromEnv, normalizeOpenAiBaseUrl, proposeDirectorRecipe, recipeInputsFrom, recipeToPlannerOptions, validateRecipe } from "../../src/ai-control/directorProvider";
import { frameToMs } from "../../src/ai-video/autoCutPlanner";
import { checkPath, createPathPolicy } from "../../src/ai-control/paths";
import type { Section } from "../../src/ai-video/stemSections";
import { makeTestRouter, okResult, tmpDir, writeSong } from "./helpers";

type R = Record<string, any>;

function section(index: number, label: Section["label"], start: number, end: number, energyRel: number): Section {
  return { index, label, startTime: start, endTime: end, startBar: index * 8, endBar: index * 8 + 8, confidence: 0.9, boundaryNovelty: 0, evidence: { energyRel } as Section["evidence"] };
}
const SECTIONS = [section(0, "intro", 0, 15, 0.3), section(1, "drop", 15, 45, 1), section(2, "outro", 45, 60, 0.4)];
const RECIPE = {
  sections: [
    { sectionIndex: 0, cutDensity: "sparse", visScenes: ["aurora-veil"], prompt: "Slow golden fog rising over a dark lake." },
    { sectionIndex: 1, cutDensity: "dense", visScenes: ["crystal-storm", "pulse-orb"], prompt: "Exploding crystal shards in strobing gold light." },
    { sectionIndex: 2, cutDensity: "normal", visScenes: ["nebula-helix"], prompt: "A calm nebula fading to black." },
  ],
};
const KEY = "sk-test-SECRET-1234567890";

function chatResponse(content: string, status = 200): Response {
  return new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status, headers: { "content-type": "application/json" } });
}

describe("provider agnostic AI director adapter", () => {
  it("flag OFF (default): zero network calls, deterministic fallback", async () => {
    const f = vi.fn();
    const r = await proposeDirectorRecipe({ env: {}, sections: SECTIONS, fetchImpl: f as unknown as typeof fetch });
    expect(f).not.toHaveBeenCalled();
    expect(r.used).toBe("deterministic");
    if (r.used === "deterministic") expect(r.code).toBe("FLAG_OFF");
  });

  it("mocked OpenAI compatible endpoint: validated recipe, Bearer only when a key is set, key never in the result", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const f = vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return chatResponse(JSON.stringify(RECIPE));
    });
    const env = { AILEXSI_AI_DIRECTOR: "1", AILEXSI_AI_BASE_URL: "http://localhost:1234/v1", AILEXSI_AI_MODEL: "local-model", AILEXSI_AI_API_KEY: KEY };
    const r = await proposeDirectorRecipe({ env, sections: SECTIONS, fetchImpl: f as unknown as typeof fetch });
    expect(r.used).toBe("ai");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("http://localhost:1234/v1/chat/completions");
    expect((calls[0]!.init.headers as Record<string, string>).Authorization).toBe("Bearer " + KEY);
    expect(calls[0]!.init.redirect).toBe("error");
    const body = JSON.parse(String(calls[0]!.init.body));
    expect(body.model).toBe("local-model");
    expect(body.temperature).toBe(0);
    expect(JSON.stringify(body)).not.toContain(KEY);
    expect(JSON.stringify(r)).not.toContain(KEY);
    if (r.used === "ai") {
      expect(r.provider.hasApiKey).toBe(true);
      expect(r.options.sceneIdsByLabel?.drop).toEqual(["crystal-storm", "pulse-orb"]);
      expect(r.options.introBars).toBe(8);
      expect(r.options.dropBeatEnergyThreshold).toBe(0.6);
    }
    // Ollama style: no key, no Authorization header
    const f2 = vi.fn(async (_u: string, init: RequestInit) => {
      expect((init.headers as Record<string, string>).Authorization).toBeUndefined();
      return chatResponse(JSON.stringify(RECIPE));
    });
    const r2 = await proposeDirectorRecipe({ env: { AILEXSI_AI_DIRECTOR: "1" }, sections: SECTIONS, fetchImpl: f2 as unknown as typeof fetch });
    expect(r2.used).toBe("ai");
    expect(f2).toHaveBeenCalledWith("http://127.0.0.1:11434/v1/chat/completions", expect.anything());
  });

  it("malformed JSON, wrong section count, unknown scene, HTTP 500 and network errors all fall back cleanly", async () => {
    const env = { AILEXSI_AI_DIRECTOR: "1" };
    const cases: [() => Promise<Response>, string][] = [
      [async () => chatResponse("{not json"), "INVALID_RECIPE_NOT_JSON"],
      [async () => chatResponse(JSON.stringify({ sections: RECIPE.sections.slice(0, 2) })), "INVALID_RECIPE_SECTION_COUNT"],
      [async () => chatResponse(JSON.stringify({ sections: [{ ...RECIPE.sections[0], visScenes: ["rm -rf"] }, RECIPE.sections[1], RECIPE.sections[2]] })), "INVALID_RECIPE_BAD_SCENES"],
      [async () => chatResponse(JSON.stringify({ ...RECIPE, extra: 1 })), "INVALID_RECIPE_BAD_KEYS"],
      [async () => new Response("boom", { status: 500 }), "PROVIDER_HTTP"],
      [async () => {
        throw new TypeError("connect ECONNREFUSED");
      }, "PROVIDER_UNAVAILABLE"],
    ];
    for (const [impl, code] of cases) {
      const r = await proposeDirectorRecipe({ env, sections: SECTIONS, fetchImpl: vi.fn(impl) as unknown as typeof fetch });
      expect(r.used, code).toBe("deterministic");
      if (r.used === "deterministic") expect(r.code).toBe(code);
    }
  });

  it("non loopback endpoints are blocked without AILEXSI_AI_ALLOW_REMOTE=1 (and need https with it)", async () => {
    const f = vi.fn();
    const r = await proposeDirectorRecipe({ env: { AILEXSI_AI_DIRECTOR: "1", AILEXSI_AI_BASE_URL: "https://api.example.com/v1", AILEXSI_AI_API_KEY: KEY }, sections: SECTIONS, fetchImpl: f as unknown as typeof fetch });
    expect(r.used).toBe("deterministic");
    if (r.used === "deterministic") expect(r.code).toBe("REMOTE_NOT_ALLOWED");
    expect(f).not.toHaveBeenCalled();
    expect(JSON.stringify(r)).not.toContain(KEY);
    expect(normalizeOpenAiBaseUrl("http://api.example.com/v1", true).ok).toBe(false);
    expect(normalizeOpenAiBaseUrl("https://api.example.com/v1", true).ok).toBe(true);
    expect(normalizeOpenAiBaseUrl("http://user:pw@127.0.0.1:11434/v1", false).ok).toBe(false);
    expect(normalizeOpenAiBaseUrl("file:///etc/passwd", false).ok).toBe(false);
    expect(normalizeOpenAiBaseUrl("http://[::1]:8000/v1", false).ok).toBe(true);
    const cfg = directorConfigFromEnv({ AILEXSI_AI_API_KEY: KEY });
    expect(cfg.ok).toBe(true);
    if (cfg.ok) {
      expect(JSON.stringify(cfg.config)).not.toContain(KEY);
      expect(Object.keys(cfg.config)).not.toContain("apiKey");
    }
  });

  it("recipe validation and mapping are deterministic and stay inside the planner ranges", () => {
    const inputs = recipeInputsFrom(SECTIONS);
    const v = validateRecipe("```json\n" + JSON.stringify(RECIPE) + "\n```", inputs);
    expect(v.ok).toBe(true);
    if (v.ok) {
      const a = recipeToPlannerOptions(v.recipe, inputs);
      const b = recipeToPlannerOptions(v.recipe, inputs);
      expect(a).toEqual(b);
      for (const k of ["introBars", "outroBars"] as const) if (a[k] !== undefined) expect(a[k]).toBeGreaterThanOrEqual(1);
    }
    expect(validateRecipe(JSON.stringify({ sections: [{ ...RECIPE.sections[0], prompt: "x\u0000y" }, RECIPE.sections[1], RECIPE.sections[2]] }), inputs).ok).toBe(false);
  });
});

describe("director.plan through the router with a mocked local provider", () => {
  let dir = "";
  let song = "";
  beforeAll(async () => {
    dir = await tmpDir("director");
    song = await writeSong(dir);
  });

  it("AI recipe changes only planner options; cut times stay on the frame grid; malformed output falls back", async () => {
    const recipeFor = (n: number, labels: string[]) => ({
      sections: Array.from({ length: n }, (_, i) => ({ sectionIndex: i, cutDensity: labels[i] === "drop" ? "dense" : "sparse", visScenes: ["kaleido-hex"], prompt: "Gold kaleidoscope " + i + "." })),
    });
    let mode: "good" | "bad" = "good";
    let sectionLabels: string[] = [];
    const f = vi.fn(async (_u: string, init: RequestInit) => {
      const user = JSON.parse(JSON.parse(String(init.body)).messages[1].content);
      sectionLabels = user.sections.map((s: R) => s.label);
      return chatResponse(mode === "good" ? JSON.stringify(recipeFor(user.sections.length, sectionLabels)) : "Sure! Here is your plan: {");
    });
    const { router } = await makeTestRouter({ roots: [dir], env: { AILEXSI_AI_DIRECTOR: "1" }, override: { fetch: f as unknown as typeof fetch } });
    okResult(await router.call("project.create", {}));
    okResult(await router.call("audio.import", { path: song }));
    okResult(await router.call("audio.analyze", {}));
    const det = okResult<R>(await router.call("director.plan", { mode: "deterministic", maxShots: 0 }));
    expect(f).not.toHaveBeenCalled();
    const ai = okResult<R>(await router.call("director.plan", { maxShots: 1000 }));
    expect(f).toHaveBeenCalledTimes(1);
    expect(ai.directorUsed).toBe("ai");
    expect(ai.recipe.sections.length).toBe(sectionLabels.length);
    expect(ai.plannerOptions.sceneIdsByLabel).toBeDefined();
    for (const s of ai.plan.shots) {
      expect(s.startMs).toBe(frameToMs(s.startFrame, 30));
      if (s.lane === "VIS") expect(s.source.sceneId).toBe("kaleido-hex");
    }
    expect(ai.plan.planHash).not.toBe(det.plan.planHash);
    mode = "bad";
    const fb = okResult<R>(await router.call("director.plan", { maxShots: 0 }));
    expect(fb.directorUsed).toBe("deterministic");
    expect(fb.fallback.code).toBe("INVALID_RECIPE_NOT_JSON");
    expect(fb.plan.planHash).toBe(det.plan.planHash);
    const ac = okResult<R>(await router.call("timeline.autocut", {}));
    expect(ac.cuts).toBe(det.plan.stats.shotCount);
  }, 60_000);

  it("checkPath itself rejects NUL and control characters", async () => {
    const { host } = await makeTestRouter({ roots: [dir] });
    const policy = await createPathPolicy(host, [dir]);
    for (const p of [dir + "/a\u0000b.wav", dir + "/a\nb.wav", dir + "/a\u007fb.wav"]) {
      await expect(checkPath(host, policy, p, { access: "read" })).rejects.toMatchObject({ code: "PATH_REJECTED" });
    }
  });
});
