/**
 * D: audible downbeat click in Arrange. Toggle in the transport (default OFF), not stored in the project.
 * Clicks come from the Auto-Cut downbeat markers (B, id prefix acgrid-db-), so they survive saving and
 * reopening the project. Audio goes straight to the AudioContext destination of a context created for
 * the click; nothing is written into the project, the mix or the export.
 */

import { useEffect, useRef } from "react";
import { audioTracksOf, clipEndMs, clipRateOf, type Project } from "../../core/models";
import { playbackBounds } from "../../core/playback";
import { ArrangeClickScheduler, TICK_MS } from "../../app/arrangeClickScheduler";
import { autoDownbeatTimesMs } from "../../app/autoCutGridMarkers";

export const ARRANGE_CLICK_LABEL = "Klick";

/**
 * Same deterministic downbeat click as the lab (labModel.synthClick, kind "downbeat"), copied so the
 * Arrange transport does not pull the lazy lab chunk into the main bundle.
 */
export function synthDownbeatClick(sampleRate: number): Float32Array {
  const n = Math.max(1, Math.round(sampleRate * 0.025));
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const t = i / sampleRate;
    out[i] = 0.45 * Math.sin(2 * Math.PI * 1000 * t) * Math.exp(-t * 180);
  }
  return out;
}

interface ClockContext {
  readonly currentTime: number;
  readonly sampleRate: number;
  readonly state?: string;
  readonly destination: AudioNode;
  createBuffer(channels: number, length: number, sampleRate: number): AudioBuffer;
  createBufferSource(): AudioBufferSourceNode;
  resume?(): Promise<void>;
}

function createContext(): ClockContext | null {
  const g = globalThis as unknown as { AudioContext?: new () => ClockContext; webkitAudioContext?: new () => ClockContext };
  const Ctor = g.AudioContext ?? g.webkitAudioContext;
  if (!Ctor) return null;
  try {
    return new Ctor();
  } catch {
    return null;
  }
}

/**
 * Timeline position of the song as played by the A1 media element, or null when no A1 element plays a
 * project clip (then the playhead is used).
 */
export function mediaTimelineMs(project: Project, elements: readonly HTMLMediaElement[]): number | null {
  const lanes = ["A1", ...audioTracksOf(project).map((t) => t.id).filter((id) => id !== "A1")];
  for (const lane of lanes) {
    const el = elements.find((e) => e.getAttribute("data-testid") === (lane === "A1" ? "preview-a1" : lane === "A2" ? "preview-a2" : `preview-audio-${lane}`));
    if (!el || !el.getAttribute("src") || el.paused) continue;
    const src = el.getAttribute("src");
    const clips = project.clips.filter((c) => c.trackId === lane && project.assets.some((a) => a.id === c.assetId && a.objectUrl === src));
    if (clips.length === 0) continue;
    const ph = project.playheadMs;
    const clip = clips.find((c) => ph >= c.startMs && ph < clipEndMs(c)) ?? clips[0]!;
    const rate = clipRateOf(clip);
    return clip.startMs + (el.currentTime * 1000 - clip.sourceInMs) / (rate > 0 ? rate : 1);
  }
  return null;
}

export function ArrangeClickEngine(props: { project: Project; playing: boolean; shuttleRate: number; enabled: boolean }) {
  const { project, playing, shuttleRate, enabled } = props;
  const stateRef = useRef({ project, playing, shuttleRate, enabled });
  stateRef.current = { project, playing, shuttleRate, enabled };
  const clicks = autoDownbeatTimesMs(project);
  const clicksKey = clicks.join(",");
  const schedulerRef = useRef<ArrangeClickScheduler | null>(null);
  const ctxRef = useRef<ClockContext | null>(null);
  const bufferRef = useRef<AudioBuffer | null>(null);
  const pendingRef = useRef<AudioBufferSourceNode[]>([]);

  useEffect(() => {
    schedulerRef.current = new ArrangeClickScheduler(clicksKey === "" ? [] : clicksKey.split(",").map(Number));
  }, [clicksKey]);

  const active = enabled && clicks.length > 0;
  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    let timer = 0;
    const cancelPending = () => {
      for (const n of pendingRef.current) {
        try {
          n.stop();
        } catch {
          // already ended
        }
        try {
          n.disconnect();
        } catch {
          // not connected
        }
      }
      pendingRef.current = [];
    };
    const tick = () => {
      if (cancelled) return;
      const s = stateRef.current;
      const scheduler = schedulerRef.current;
      if (!ctxRef.current) ctxRef.current = createContext();
      const ctx = ctxRef.current;
      if (ctx && scheduler) {
        if (ctx.state === "suspended" && s.playing) void ctx.resume?.();
        const els = Array.from(document.querySelectorAll<HTMLMediaElement>("audio.hidden-audio"));
        const media = mediaTimelineMs(s.project, els);
        const bounds = playbackBounds(s.project);
        const plan = scheduler.tick(
          {
            ctxNow: ctx.currentTime,
            mediaMs: media ?? s.project.playheadMs,
            rate: s.shuttleRate > 0 ? s.shuttleRate : s.playing ? 1 : 0,
            playing: s.playing || s.shuttleRate !== 0,
            enabled: s.enabled,
          },
          { endMs: bounds.endMs },
        );
        if (plan.cancelPending) cancelPending();
        if (plan.schedule.length > 0) {
          if (!bufferRef.current) {
            const data = synthDownbeatClick(ctx.sampleRate);
            const b = ctx.createBuffer(1, data.length, ctx.sampleRate);
            b.getChannelData(0).set(data);
            bufferRef.current = b;
          }
          for (const c of plan.schedule) {
            const src = ctx.createBufferSource();
            src.buffer = bufferRef.current;
            src.connect(ctx.destination);
            src.start(c.ctxWhen);
            pendingRef.current.push(src);
          }
          if (pendingRef.current.length > 64) pendingRef.current = pendingRef.current.slice(-32);
        }
      }
      timer = window.setTimeout(tick, TICK_MS);
    };
    tick();
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      cancelPending();
      schedulerRef.current?.reset();
    };
  }, [active]);

  return null;
}
