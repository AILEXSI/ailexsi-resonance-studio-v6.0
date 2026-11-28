import { describe, expect, it } from "vitest";
import { frameToMs, planAutoCut, type AutoCutInput } from "../../src/ai-video/autoCutPlanner";

/** The exporter renders frame i at this time (src/core/exporter/webcodecs.ts) and a clip owns every frame with time >= startMs. */
const exporterTimeMs = (i: number, fps: number) => (i / fps) * 1000;
const firstFrameAtOrAfter = (startMs: number, fps: number): number => {
  let i = Math.max(0, Math.floor((startMs * fps) / 1000) - 2);
  while (exporterTimeMs(i, fps) < startMs) i += 1;
  while (i > 0 && exporterTimeMs(i - 1, fps) >= startMs) i -= 1;
  return i;
};

describe("frameToMs is exact for the exporter", () => {
  it("every frame up to 24 h maps to the ms whose first exporter frame is exactly that frame (24, 25, 30, 50, 60 fps)", () => {
    for (const fps of [24, 25, 30, 50, 60]) {
      const frames = 24 * 3600 * fps;
      let bad = 0;
      let prev = -1;
      for (let k = 0; k <= frames; k++) {
        const ms = frameToMs(k, fps);
        // frame k is at or after its cut, frame k-1 is before it
        if (!(exporterTimeMs(k, fps) >= ms) || (k > 0 && !(exporterTimeMs(k - 1, fps) < ms))) bad += 1;
        // strictly increasing integers (no two frames share a cut)
        if (!Number.isInteger(ms) || ms <= prev) bad += 1;
        prev = ms;
      }
      expect(bad, `fps ${fps}`).toBe(0);
    }
  }, 120_000);

  it("the QA render cases 129700 ms and 260400 ms at 30 fps: the float value is on the wrong side of the integer, floor covers it", () => {
    for (const [k, ms] of [
      [3891, 129_700],
      [7812, 260_400],
    ] as const) {
      const t = exporterTimeMs(k, 30);
      const rounded = Math.round((k * 1000) / 30);
      // whichever side the float lands on, the planned ms is never above the exporter's frame time
      expect(frameToMs(k, 30)).toBeLessThanOrEqual(t);
      expect(Math.abs(frameToMs(k, 30) - ms)).toBeLessThanOrEqual(1);
      expect(firstFrameAtOrAfter(frameToMs(k, 30), 30)).toBe(k);
      // the rounded value is the one that can be late
      if (t < rounded) expect(firstFrameAtOrAfter(rounded, 30)).toBe(k + 1);
    }
  });

  it("also exact for other rates up to 240 fps (one hour)", () => {
    for (const fps of [23.976, 29.97, 48, 50, 59.94, 100, 120, 240]) {
      const frames = Math.floor(3600 * fps);
      let bad = 0;
      for (let k = 0; k <= frames; k++) {
        const ms = frameToMs(k, fps);
        if (!(exporterTimeMs(k, fps) >= ms) || (k > 0 && !(exporterTimeMs(k - 1, fps) < ms))) bad += 1;
      }
      expect(bad, `fps ${fps}`).toBe(0);
    }
  }, 120_000);

  it("the old Math.round conversion was late for a share of frames (guards the test itself)", () => {
    let late = 0;
    for (let k = 0; k < 3000; k++) if (exporterTimeMs(k, 30) < Math.round((k * 1000) / 30)) late += 1;
    expect(late).toBeGreaterThan(900);
  });

  it("plans: every cut starts on exactly its own exporter frame (24/25/30/60 fps, nearest and ceil, odd tempo)", () => {
    const bpm = 145.36;
    const beat = 60 / bpm;
    const bars = 40;
    const beats = Array.from({ length: bars * 4 }, (_, i) => ({ time: i * beat, beatPosition: (i % 4) + 1 }));
    const dur = bars * 4 * beat;
    const input: AutoCutInput = {
      duration: dur,
      beatsPerBar: 4,
      beats,
      sections: [
        { index: 0, label: "intro", startTime: 0, endTime: dur / 4 },
        { index: 1, label: "drop", startTime: dur / 4, endTime: dur },
      ],
      scenes: [{ startTime: 0, endTime: dur, energy: 0.8 }],
    };
    for (const fps of [24, 25, 30, 50, 60]) {
      for (const rounding of ["nearest", "ceil"] as const) {
        const r = planAutoCut(input, { fps, rounding });
        expect(r.ok).toBe(true);
        if (!r.ok) return;
        expect(r.plan.shots.length).toBeGreaterThan(50);
        for (const s of r.plan.shots) {
          expect(firstFrameAtOrAfter(s.startMs, fps), `${fps} ${rounding} shot ${s.index}`).toBe(s.startFrame);
          expect(s.endMs).toBe(frameToMs(s.endFrame, fps));
        }
      }
    }
  });
});
