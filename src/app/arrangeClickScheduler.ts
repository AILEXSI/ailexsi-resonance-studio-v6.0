/**
 * D: drift free downbeat click for Arrange (pure scheduler maths, no DOM, no audio).
 *
 * The click is scheduled on the AudioContext clock. The reference for "where the song is" is the
 * media element time of the song on A1 (timeline ms), read on every tick. Between ticks the
 * AudioContext clock advances the position, so clicks land at exact context times.
 * Resync: if the media time differs from the predicted time by more than RESYNC_TOLERANCE_MS
 * (seek, loop jump, rate change, drift correction of the preview), pending clicks are cancelled and
 * the anchor is reset to the media time. Polling uses chained timeouts only to wake up; all timing
 * decisions use the AudioContext clock. No Math.random, no wall clock.
 */

export const LOOKAHEAD_SEC = 0.25;
export const TICK_MS = 40;
export const RESYNC_TOLERANCE_MS = 30;
/** Safety margin: never schedule a click closer than this to now (avoids late clicks after a tick). */
export const MIN_LEAD_SEC = 0.005;

export interface ClickClock {
  /** AudioContext time, seconds. */
  ctxNow: number;
  /** Song position on the timeline from the media element, ms. */
  mediaMs: number;
  /** Timeline speed: 1 = normal, 0 = paused. */
  rate: number;
  playing: boolean;
  enabled: boolean;
}

export interface ClickSchedulePlan {
  /** Clicks to start, with their AudioContext time. */
  schedule: { timeMs: number; ctxWhen: number }[];
  /** Stop every pending click (pause, toggle off, resync). */
  cancelPending: boolean;
  resynced: boolean;
}

interface Anchor {
  ctxTime: number;
  mediaMs: number;
  rate: number;
}

function lowerBound(times: readonly number[], t: number): number {
  let lo = 0;
  let hi = times.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (times[mid]! < t) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export class ArrangeClickScheduler {
  private anchor: Anchor | null = null;
  /** Timeline ms up to which clicks have been scheduled (exclusive lower bound for the next scan). */
  private scheduledUntilMs = Number.NEGATIVE_INFINITY;

  constructor(private clicksMs: readonly number[] = []) {}

  setClicks(clicksMs: readonly number[]): void {
    this.clicksMs = [...clicksMs].sort((a, b) => a - b);
    this.anchor = null;
  }

  /** Predicted timeline position at ctxTime from the anchor. */
  private predictedMs(ctxTime: number): number {
    const a = this.anchor!;
    return a.mediaMs + (ctxTime - a.ctxTime) * 1000 * a.rate;
  }

  tick(clock: ClickClock, opts: { endMs?: number } = {}): ClickSchedulePlan {
    if (!clock.enabled || !clock.playing || !(clock.rate > 0)) {
      const had = this.anchor !== null;
      this.anchor = null;
      this.scheduledUntilMs = Number.NEGATIVE_INFINITY;
      return { schedule: [], cancelPending: had, resynced: false };
    }
    let resynced = false;
    if (!this.anchor || this.anchor.rate !== clock.rate) {
      resynced = this.anchor !== null;
      this.anchor = { ctxTime: clock.ctxNow, mediaMs: clock.mediaMs, rate: clock.rate };
    } else if (Math.abs(this.predictedMs(clock.ctxNow) - clock.mediaMs) > RESYNC_TOLERANCE_MS) {
      resynced = true;
      this.anchor = { ctxTime: clock.ctxNow, mediaMs: clock.mediaMs, rate: clock.rate };
    }
    if (resynced || this.scheduledUntilMs === Number.NEGATIVE_INFINITY) {
      // Start scanning from the current position: a click exactly at the start position plays.
      this.scheduledUntilMs = this.anchor.mediaMs - 1e-6;
    }

    const horizonCtx = clock.ctxNow + LOOKAHEAD_SEC;
    const horizonMs = this.predictedMs(horizonCtx);
    const schedule: { timeMs: number; ctxWhen: number }[] = [];
    const endMs = opts.endMs ?? Number.POSITIVE_INFINITY;
    const i0 = lowerBound(this.clicksMs, this.scheduledUntilMs);
    for (let i = i0; i < this.clicksMs.length; i++) {
      const t = this.clicksMs[i]!;
      if (t > horizonMs) break;
      if (t > endMs) break;
      const ctxWhen = this.anchor.ctxTime + (t - this.anchor.mediaMs) / (1000 * this.anchor.rate);
      if (ctxWhen >= clock.ctxNow - MIN_LEAD_SEC || t >= this.anchor.mediaMs - RESYNC_TOLERANCE_MS) {
        schedule.push({ timeMs: t, ctxWhen: Math.max(ctxWhen, clock.ctxNow) });
      }
    }
    this.scheduledUntilMs = Math.max(this.scheduledUntilMs, horizonMs + 1e-6);

    return { schedule, cancelPending: resynced, resynced };
  }

  reset(): void {
    this.anchor = null;
    this.scheduledUntilMs = Number.NEGATIVE_INFINITY;
  }
}
