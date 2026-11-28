// Synthetic, deterministic kick train for the Beat-Slicer Lab tests (no audio assets).
import type { AudioBufferLike } from "../../src/ai-video/stemBeatSlicer";

export const LAB_SR = 22050;

function addKick(out: Float32Array, sr: number, t: number, amp: number): void {
  const s0 = Math.round(t * sr);
  const len = Math.round(0.25 * sr);
  for (let i = 0; i < len && s0 + i < out.length; i++) {
    const tt = i / sr;
    const f = 50 + 100 * Math.exp(-tt * 30);
    const fade = Math.min(1, (0.25 - tt) / 0.05);
    out[s0 + i] += amp * Math.sin(2 * Math.PI * f * tt) * Math.exp(-tt * 12) * fade;
  }
}

/** 4/4 kick train with accented first beat of each bar. */
export function labKickBuffer(bpm = 120, duration = 24, first = 0.5, sr = LAB_SR): AudioBufferLike {
  const samples = new Float32Array(Math.round(duration * sr));
  const period = 60 / bpm;
  for (let k = 0; ; k++) {
    const t = first + k * period;
    if (t >= duration - 0.3) break;
    addKick(samples, sr, t, k % 4 === 0 ? 1 : 0.6);
  }
  return {
    sampleRate: sr,
    numberOfChannels: 1,
    length: samples.length,
    getChannelData: () => samples,
  };
}
