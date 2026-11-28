import { describe, expect, it } from "vitest";
import type { AutoCutInput } from "../../src/ai-video/autoCutPlanner";
import { applySongAndAutoCut } from "../../src/app/autoCutSong";
import { createSession } from "../../src/app/session";
import { createMemoryBlobStore } from "../../src/core/persistence";
import { analysisAudioClipAt, projectHasMixAudio } from "../../src/core/models";
import { createExportFeatureSession, featuresAt, featuresFromMix, visFeaturesForExport, visFeaturesForPreview, type MixPcm } from "../../src/core/visualizer";

// 140 BPM kick burst song (not 120, so the metronome fallback cannot match by accident), mono, 11.025 kHz.
const SR = 11025;
const BPM = 140;
const BEAT = 60 / BPM;
const BARS = 24;
const SECONDS = BARS * 4 * BEAT;
const SONG_MS = Math.round(SECONDS * 1000);

function kickSong(): MixPcm {
  const n = Math.round(SECONDS * SR);
  const data = new Float32Array(n);
  for (let b = 0; b < BARS * 4; b++) {
    const start = Math.round(b * BEAT * SR);
    const len = Math.round(0.12 * SR);
    for (let i = 0; i < len && start + i < n; i++) {
      const t = i / SR;
      data[start + i] = 0.9 * Math.sin(2 * Math.PI * (60 + 80 * Math.exp(-t * 30)) * t) * Math.exp(-t * 22);
    }
  }
  return { sampleRate: SR, length: n, numberOfChannels: 1, getChannelData: () => data } as MixPcm;
}

function inputFor(): AutoCutInput {
  const beats = Array.from({ length: BARS * 4 }, (_, i) => ({ time: i * BEAT, beatPosition: (i % 4) + 1 }));
  const bar = 4 * BEAT;
  const labels = ["intro", "buildup", "drop", "breakdown", "outro"] as const;
  const bars = [4, 4, 8, 4, 4];
  let at = 0;
  const sections = labels.map((label, i) => {
    const startTime = at * bar;
    at += bars[i]!;
    return { index: i, label, startTime, endTime: at * bar };
  });
  return { duration: SECONDS, beatsPerBar: 4, beats, sections, scenes: sections.map((s) => ({ startTime: s.startTime, endTime: s.endTime, energy: 0.6 })) };
}

describe("Auto-Cut song on A1: VIS reads the real analyser vector, not the 120 BPM fallback", () => {
  it("A1 carries the song over the whole timeline, so the project has mix audio at every cut", async () => {
    const r = await applySongAndAutoCut(createSession(createMemoryBlobStore()), {
      input: inputFor(),
      song: { file: new File([new Uint8Array(64)], "kick140.wav", { type: "audio/wav" }), kind: "mix" },
      rounding: "nearest",
      replaceExisting: false,
    }, async () => ({ durationMs: SONG_MS }));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const p = r.session.project;
    expect(projectHasMixAudio(p)).toBe(true);
    const events = p.visualizer?.events ?? [];
    expect(events.length).toBeGreaterThan(8);
    for (const ev of events) {
      const t = ev.startMs + Math.floor(ev.durationMs / 2);
      const c = analysisAudioClipAt(p, t);
      expect(c?.trackId).toBe("A1");
    }
    expect(analysisAudioClipAt(p, 0)?.trackId).toBe("A1");
    expect(analysisAudioClipAt(p, SONG_MS - 1)?.trackId).toBe("A1");
  });

  it("with the song's mixed PCM, preview and export features come from the PCM, never from featuresAt", () => {
    const mix = kickSong();
    const times = [0, 1000, 2500, 7000, 12000, 20000, 30000];
    let differs = 0;
    for (const t of times) {
      const fromPcm = visFeaturesForPreview({ timeMs: t, durationMs: SONG_MS, mix, audioLoaded: true, hasClipAtPlayhead: true });
      const fallback = featuresAt(t, SONG_MS);
      // The extractor never invents a tempo, the metronome fallback always says 120.
      expect(fromPcm.tempoBpm).toBeNull();
      expect(fallback.tempoBpm).toBe(120);
      if (Math.abs(fromPcm.rms - fallback.rms) > 1e-4 || Math.abs(fromPcm.bass - fallback.bass) > 1e-4) differs++;
      const exportDirect = visFeaturesForExport(t, SONG_MS, mix);
      expect(exportDirect.tempoBpm).toBeNull();
      const session = createExportFeatureSession(mix, { durationMs: SONG_MS });
      expect(session.sample(t).tempoBpm).toBeNull();
    }
    expect(differs).toBeGreaterThanOrEqual(times.length - 1);
    // Same call twice on fresh buffers: deterministic.
    const a = featuresFromMix(kickSong(), 7000);
    const b = featuresFromMix(kickSong(), 7000);
    expect(a.rms).toBe(b.rms);
    expect(a.bass).toBe(b.bass);
  });

  it("the mix vector follows the music: loud on a kick, near silent between kicks (a metronome cannot know the 140 BPM grid)", () => {
    const mix = kickSong();
    const kickT = Math.round(8 * BEAT * 1000) + 30;
    const gapT = Math.round((8 + 0.75) * BEAT * 1000);
    const on = visFeaturesForPreview({ timeMs: kickT, durationMs: SONG_MS, mix, audioLoaded: true, hasClipAtPlayhead: true });
    const off = visFeaturesForPreview({ timeMs: gapT, durationMs: SONG_MS, mix, audioLoaded: true, hasClipAtPlayhead: true });
    expect(on.bass).toBeGreaterThan(off.bass);
    expect(on.rms).toBeGreaterThan(off.rms);
  });

  it("without any audio clip the preview would take the 120 BPM fallback (the bug this PR prevents)", () => {
    const p = createSession(createMemoryBlobStore()).project;
    expect(projectHasMixAudio(p)).toBe(false);
    const f = visFeaturesForPreview({ timeMs: 3000, durationMs: SONG_MS, mix: null, audioLoaded: false });
    expect(f.tempoBpm).toBe(120);
  });
});
