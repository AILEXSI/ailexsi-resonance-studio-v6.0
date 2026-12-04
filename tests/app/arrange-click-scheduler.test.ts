import { describe, expect, it } from "vitest";
import { ArrangeClickScheduler, LOOKAHEAD_SEC } from "../../src/app/arrangeClickScheduler";

// downbeats every 1.6 s (150 BPM, 4/4)
const db = Array.from({ length: 50 }, (_, i) => Math.round(i * 1600));

function run(s: ArrangeClickScheduler, from: number, to: number, step: number, media: (ctx: number) => number, playing = true, rate = 1) {
  const got: { timeMs: number; ctxWhen: number }[] = [];
  let cancels = 0;
  for (let ctx = from; ctx <= to + 1e-9; ctx += step) {
    const p = s.tick({ ctxNow: ctx, mediaMs: media(ctx), rate, playing, enabled: true });
    if (p.cancelPending) cancels++;
    got.push(...p.schedule);
  }
  return { got, cancels };
}

describe("ArrangeClickScheduler", () => {
  it("schedules each downbeat once at the AudioContext time matching the media time", () => {
    const s = new ArrangeClickScheduler(db);
    // play starts at ctx 10, media 0
    const { got } = run(s, 10, 16, 0.04, (ctx) => (ctx - 10) * 1000);
    const times = got.map((g) => g.timeMs);
    // ctx 16: media 6000, horizon +250 ms = 6250, so 6400 is not scheduled yet
    expect(times).toEqual([0, 1600, 3200, 4800]);
    for (const g of got) expect(g.ctxWhen).toBeCloseTo(10 + g.timeMs / 1000, 6);
    expect(new Set(times).size).toBe(times.length);
  });

  it("starts mid song: only clicks from the start position on", () => {
    const s = new ArrangeClickScheduler(db);
    const { got } = run(s, 0, 2, 0.04, (ctx) => 3300 + ctx * 1000);
    expect(got.map((g) => g.timeMs)).toEqual([4800]);
    expect(got[0]!.ctxWhen).toBeCloseTo((4800 - 3300) / 1000, 6);
  });

  it("seek forward: pending cancelled, clicks continue from the new position without duplicates", () => {
    const s = new ArrangeClickScheduler(db);
    const a = run(s, 0, 1, 0.04, (ctx) => ctx * 1000);
    let seeked = false;
    const b = run(s, 1.04, 3, 0.04, (ctx) => {
      seeked = true;
      return 10000 + (ctx - 1.04) * 1000;
    });
    expect(seeked).toBe(true);
    expect(b.cancels).toBe(1);
    const all = [...a.got, ...b.got].map((g) => g.timeMs);
    expect(new Set(all).size).toBe(all.length);
    // ctx 3: media 11960, horizon 12210
    expect(b.got.map((g) => g.timeMs)).toEqual([11200]);
  });

  it("loop jump back: resync, clicks of the new pass are scheduled again", () => {
    const s = new ArrangeClickScheduler(db);
    const loopLen = 5000;
    const a = run(s, 0, 4.96, 0.04, (ctx) => ctx * 1000);
    const b = run(s, 5.0, 7, 0.04, (ctx) => (ctx * 1000) % loopLen);
    expect(b.cancels).toBeGreaterThanOrEqual(1);
    expect(a.got.map((g) => g.timeMs)).toEqual([0, 1600, 3200, 4800]);
    expect(b.got.map((g) => g.timeMs)).toContain(0);
    expect(b.got.map((g) => g.timeMs)).toContain(1600);
  });

  it("pause and toggle off cancel pending and schedule nothing", () => {
    const s = new ArrangeClickScheduler(db);
    run(s, 0, 1, 0.04, (ctx) => ctx * 1000);
    const paused = s.tick({ ctxNow: 1.04, mediaMs: 1040, rate: 1, playing: false, enabled: true });
    expect(paused.schedule).toEqual([]);
    expect(paused.cancelPending).toBe(true);
    const off = s.tick({ ctxNow: 2, mediaMs: 1040, rate: 1, playing: true, enabled: false });
    expect(off.schedule).toEqual([]);
  });

  it("rate 2: clicks come twice as fast in context time", () => {
    const s = new ArrangeClickScheduler(db);
    const { got } = run(s, 0, 2, 0.04, (ctx) => ctx * 2000, true, 2);
    expect(got.map((g) => g.timeMs)).toEqual([0, 1600, 3200]);
    expect(got[2]!.ctxWhen).toBeCloseTo(1.6, 6);
    expect(LOOKAHEAD_SEC).toBeGreaterThan(0);
  });
});

describe("ArrangeClickScheduler pause and resume", () => {
  it("resume at the same position after pause schedules upcoming clicks again (pending were cancelled)", () => {
    const s = new ArrangeClickScheduler(db);
    const a = run(s, 0, 1.0, 0.04, (ctx) => ctx * 1000);
    expect(a.got.map((g) => g.timeMs)).toEqual([0]);
    const paused = s.tick({ ctxNow: 1.04, mediaMs: 1000, rate: 1, playing: false, enabled: true });
    expect(paused.cancelPending).toBe(true);
    // resume 1 s later (context time) at media 1000
    const b = run(s, 2.04, 2.6, 0.04, (ctx) => 1000 + (ctx - 2.04) * 1000);
    expect(b.got.map((g) => g.timeMs)).toEqual([1600]);
    expect(b.got[0]!.ctxWhen).toBeCloseTo(2.04 + 0.6, 6);
  });
});
