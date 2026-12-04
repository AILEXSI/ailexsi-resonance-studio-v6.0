import { beforeEach, describe, expect, it, vi } from "vitest";

// A sanitizer that disagrees with the clip we built must make apply fail closed (R1). The real sanitizer never disagrees
// for a valid plan, so it is replaced here.
const mode = vi.hoisted(() => ({ value: "real" as "real" | "changes" | "null" }));
vi.mock("../../src/core/project", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../src/core/project")>();
  return {
    ...real,
    sanitizeClip: (raw: unknown) => {
      if (mode.value === "null") return null;
      const out = real.sanitizeClip(raw);
      if (mode.value === "changes" && out) return { ...out, rate: 2 };
      return out;
    },
  };
});

import { autoCutProject } from "../../src/ai-video/autoCutApply";
import { planAutoCut, type AutoCutPlan } from "../../src/ai-video/autoCutPlanner";
import { applyAutoCut, createSession } from "../../src/app/session";
import { createMemoryBlobStore } from "../../src/core/persistence";
import { asset } from "../helpers";

function deepFreeze<T>(v: T): T {
  if (v && typeof v === "object" && !Object.isFrozen(v)) {
    Object.freeze(v);
    for (const k of Object.keys(v as object)) deepFreeze((v as Record<string, unknown>)[k]);
  }
  return v;
}

const beats = Array.from({ length: 64 }, (_, i) => ({ time: i * 0.5, beatPosition: (i % 4) + 1 }));
const r = planAutoCut(
  {
    duration: 32,
    beatsPerBar: 4,
    beats,
    sections: [{ index: 0, label: "drop", startTime: 0, endTime: 32 }],
    scenes: [{ startTime: 0, endTime: 32, energy: 0.8 }],
    pool: [{ id: "v", kind: "video", durationMs: 60_000 }],
  },
  {},
);
if (!r.ok) throw new Error(r.error.code);
const plan: AutoCutPlan = r.plan;

describe("R1: sanitizeClip guard", () => {
  beforeEach(() => {
    mode.value = "real";
  });
  const s0 = createSession(createMemoryBlobStore());
  const project = { ...s0.project, assets: [asset({ id: "v", kind: "video", durationMs: 60_000, hasAudio: false, objectUrl: "blob:v" })] };

  it("the real sanitizer agrees: media clips are written", () => {
    const out = autoCutProject(deepFreeze(JSON.parse(JSON.stringify(project))), deepFreeze(JSON.parse(JSON.stringify(plan))));
    expect(out.ok).toBe(true);
  });

  for (const m of ["changes", "null"] as const) {
    it(`sanitizer ${m === "null" ? "rejects" : "changes"} the clip: typed error, nothing written, frozen input untouched`, () => {
      mode.value = m;
      const fp = deepFreeze(JSON.parse(JSON.stringify(project)));
      const fplan = deepFreeze(JSON.parse(JSON.stringify(plan)));
      const out = autoCutProject(fp, fplan);
      expect(out.ok).toBe(false);
      if (out.ok) return;
      expect(out.error.code).toBe("AUTOCUT_CLIP_NOT_SANITARY");
      const session = { ...s0, project: fp };
      const done = applyAutoCut(session, fplan);
      expect(done.error?.startsWith("AUTOCUT_CLIP_NOT_SANITARY:")).toBe(true);
      expect(done.project).toBe(fp);
      expect(done.history).toBe(session.history);
    });
  }
});
