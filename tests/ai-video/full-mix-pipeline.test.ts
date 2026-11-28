import { describe, expect, it } from "vitest";
import { adaptScenesToFrameEngine } from "../../src/ai-video/frameEngineAdapter";
import { analyzeStemSamples, mixToMono, parseWav } from "../../src/ai-video/stemBeatSlicer";
import { applySectionsToScenes, detectSections } from "../../src/ai-video/stemSections";
import { deriveSectionsAndPlan } from "../../src/ui/beat-slicer-lab/labModel";

// Real finished song WITHOUT stems (full mix is the default path). Local only, audio is never committed.
// Set SBS_MIX_WAV to a WAV of the full mix, e.g. made outside the repo with
//   ffmpeg -i song.mp3 -ac 2 -ar 48000 /tmp/sbs/full-mix.wav
// Default /tmp/sbs/full-mix.wav. Missing file: describe.skipIf, the suite is skipped cleanly.
// Optional comparison: SBS_DRUMS_WAV (default /tmp/sbs/drums-stem.wav), only when that file exists too.
type MiniProc = {
  env?: Record<string, string | undefined>;
  getBuiltinModule?: (id: string) => unknown;
};
type MiniFs = { existsSync(p: string): boolean; readFileSync(p: string): Uint8Array };
const nodeProc = (globalThis as { process?: MiniProc }).process;
const nodeFs = nodeProc?.getBuiltinModule?.("node:fs") as MiniFs | undefined;
const envMix = nodeProc?.env?.SBS_MIX_WAV;
const envDrums = nodeProc?.env?.SBS_DRUMS_WAV;
const MIX_WAV = envMix && envMix.length > 0 ? envMix : "/tmp/sbs/full-mix.wav";
const DRUMS_WAV = envDrums && envDrums.length > 0 ? envDrums : "/tmp/sbs/drums-stem.wav";
const mixAvailable = !!nodeFs && nodeFs.existsSync(MIX_WAV);
const drumsAvailable = !!nodeFs && nodeFs.existsSync(DRUMS_WAV);

const LABELS = ["intro", "buildup", "breakdown", "drop", "outro", "unknown"];

describe.skipIf(!mixAvailable)("full mix only pipeline: real song without stems (local only, not committed)", () => {
  it("BPM, beat grid, downbeats, energy, sections and Frame Engine scenes from the mix as the ONLY input", () => {
    const buf = parseWav(new Uint8Array(nodeFs!.readFileSync(MIX_WAV)));
    const mono = mixToMono(buf);
    const audio = { samples: mono, sampleRate: buf.sampleRate };

    const wan = analyzeStemSamples(mono, buf.sampleRate, { modelProfile: "wan-2.1" });
    expect(wan.status).toBe("OK");
    expect(wan.bpm).not.toBeNull();
    expect(wan.bpm!).toBeGreaterThan(60);
    expect(wan.bpm!).toBeLessThan(200);
    expect(wan.beats.length).toBeGreaterThan(16);
    expect(wan.downbeats.length).toBeGreaterThan(16);
    expect(wan.onsets.length).toBeGreaterThan(0);
    expect(wan.scenes.length).toBeGreaterThan(1);
    for (const s of wan.scenes) {
      expect(Number.isFinite(s.energy)).toBe(true);
      expect(s.energy).toBeGreaterThanOrEqual(0);
      expect(s.energy).toBeLessThanOrEqual(1);
    }
    expect(new Set(wan.scenes.map((s) => s.energy.toFixed(4))).size).toBeGreaterThan(1);

    // Sections: the mix is the ONLY input, no drums stem.
    const sections = detectSections(wan, { mix: audio });
    expect(sections.status).toBe("OK");
    expect(sections.stemsUsed).toEqual(["mix"]);
    expect(sections.warnings).toContain("MIX_ONLY");
    expect(sections.sections.length).toBeGreaterThanOrEqual(3);
    expect(sections.sections[0]!.startTime).toBe(0);
    expect(sections.sections[sections.sections.length - 1]!.endTime).toBe(wan.duration);
    for (const s of sections.sections) {
      expect(LABELS).toContain(s.label);
      expect(s.confidence).toBeGreaterThanOrEqual(0);
      expect(s.confidence).toBeLessThanOrEqual(1);
    }
    expect(applySectionsToScenes(wan, sections.sections).result.scenes.every((s) => s.sectionType !== null)).toBe(true);
    // The mix as the drum slot (the only way before drums became optional) gives the same sections.
    expect(JSON.stringify(detectSections(wan, { drums: audio }).sections)).toBe(JSON.stringify(sections.sections));

    // Frame Engine adapter at the usual output fps, both profiles.
    for (const p of ["wan-2.1", "ltx-video"]) {
      const r = p === "wan-2.1" ? wan : analyzeStemSamples(mono, buf.sampleRate, { modelProfile: p });
      expect(r.status).toBe("OK");
      for (const fps of [24, 25, 30]) {
        const out = adaptScenesToFrameEngine(r, { outputFps: fps });
        expect(out.ok).toBe(true);
        if (out.ok) expect(out.plan.scenes.length).toBe(r.scenes.length);
      }
    }

    // The Lab main thread step with the same buffer.
    const derived = deriveSectionsAndPlan(wan, { kind: "mix", buffer: buf });
    expect(derived.sectionsNote).toBeNull();
    expect(derived.sectionRows.length).toBe(sections.sections.length);
    expect(derived.frameSceneCount).toBe(wan.scenes.length);
  }, 240_000);

  it.skipIf(!drumsAvailable)("optional accuracy check: mix BPM stays close to the drums stem BPM (same song)", () => {
    const mixBuf = parseWav(new Uint8Array(nodeFs!.readFileSync(MIX_WAV)));
    const drumsBuf = parseWav(new Uint8Array(nodeFs!.readFileSync(DRUMS_WAV)));
    const m = analyzeStemSamples(mixToMono(mixBuf), mixBuf.sampleRate, { modelProfile: "wan-2.1" });
    const d = analyzeStemSamples(mixToMono(drumsBuf), drumsBuf.sampleRate, { modelProfile: "wan-2.1" });
    expect(m.status).toBe("OK");
    expect(d.status).toBe("OK");
    expect(Math.abs(m.bpm! - d.bpm!) / d.bpm!).toBeLessThan(0.02);
  }, 240_000);
});
