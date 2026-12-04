import { describe, expect, it } from "vitest";
import type { AutoCutInput, AutoCutLabel } from "../../src/ai-video/autoCutPlanner";
import { applySongAndAutoCut, type AutoCutRequest } from "../../src/app/autoCutSong";
import { autoDownbeatTimesMs, isAutoDownbeatMarker, isAutoGridMarker, isAutoSectionMarker } from "../../src/app/autoCutGridMarkers";
import { applyRedo, applyUndo, createSession, type Session } from "../../src/app/session";
import { createMemoryBlobStore } from "../../src/core/persistence";
import { deserializeProject, serializeProject } from "../../src/core/project";
import type { Project } from "../../src/core/models";

function grid(specs: { label: AutoCutLabel; bars: number }[], bpm = 120): AutoCutInput {
  const beat = 60 / bpm;
  const total = specs.reduce((a, s) => a + s.bars, 0);
  const beats = Array.from({ length: total * 4 }, (_, i) => ({ time: i * beat, beatPosition: (i % 4) + 1 }));
  let bar = 0;
  const sections = specs.map((s, i) => {
    const start = bar * 4 * beat;
    bar += s.bars;
    return { index: i, label: s.label, startTime: start, endTime: bar * 4 * beat };
  });
  return { duration: bar * 4 * beat, beatsPerBar: 4, beats, sections };
}

const input = grid([
  { label: "intro", bars: 4 },
  { label: "buildup", bars: 4 },
  { label: "drop", bars: 8 },
  { label: "breakdown", bars: 4 },
  { label: "outro", bars: 4 },
]);
const SONG_MS = Math.round(input.duration * 1000);
const probeOk = async () => ({ durationMs: SONG_MS });
const songFile = () => new File([new Uint8Array(4096)], "song.wav", { type: "audio/wav" });
const request = (replaceExisting = false): AutoCutRequest => ({ input, song: { file: songFile(), kind: "mix" }, rounding: "nearest", replaceExisting });

function base(): Session {
  const s = createSession(createMemoryBlobStore());
  const user = { id: "mk_user_1", timeMs: 5000, label: "Mein Marker" };
  return { ...s, project: { ...s.project, markers: [user] } };
}

const userMarkers = (p: Project) => p.markers.filter((m) => !isAutoGridMarker(m));

describe("B: Auto-Cut grid markers", () => {
  it("adds downbeat and section markers in the same single undo step, keeps user markers, one undo removes all", async () => {
    const s = base();
    const r = await applySongAndAutoCut(s, request(), probeOk);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const p = r.session.project;
    const db = p.markers.filter(isAutoDownbeatMarker);
    const abs = p.markers.filter(isAutoSectionMarker);
    expect(db.length).toBe(24); // 24 bars, one downbeat per bar
    expect(abs.map((m) => m.label)).toEqual(["ABS:intro", "ABS:buildup", "ABS:drop", "ABS:breakdown", "ABS:outro"]);
    expect(db.every((m) => m.label === "DB")).toBe(true);
    expect(db[1]!.timeMs).toBe(2000);
    expect(abs[2]!.timeMs).toBe(16000);
    expect(userMarkers(p)).toEqual([{ id: "mk_user_1", timeMs: 5000, label: "Mein Marker" }]);
    expect(r.report.gridMarkers).toEqual({ downbeats: 24, sections: 5 });
    expect(r.message).toContain("24 Downbeat Marker und 5 Abschnitts Marker");
    // ONE history entry for song + cuts + markers
    expect(r.session.history.past.length).toBe(s.history.past.length + 1);
    const undone = applyUndo(r.session);
    expect(undone.project).toEqual(s.project);
    expect(applyRedo(undone).project).toEqual(p);
    expect(p.schemaVersion).toBe(5);
  });

  it("replaceExisting replaces only previous auto markers in the song range, no duplicates", async () => {
    const first = await applySongAndAutoCut(base(), request(), probeOk);
    if (!first.ok) throw new Error("first");
    const second = await applySongAndAutoCut(first.session, request(true), probeOk);
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    const p = second.session.project;
    expect(p.markers.filter(isAutoDownbeatMarker).length).toBe(24);
    expect(p.markers.filter(isAutoSectionMarker).length).toBe(5);
    expect(userMarkers(p).length).toBe(1);
    const ids = p.markers.map((m) => m.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("auto markers survive save and load (schemaVersion 5) and feed the Arrange click", async () => {
    const r = await applySongAndAutoCut(base(), request(), probeOk);
    if (!r.ok) throw new Error("run");
    const project = deserializeProject(serializeProject(r.session.project));
    expect(project.schemaVersion).toBe(5);
    expect(autoDownbeatTimesMs(project).length).toBe(24);
    expect(autoDownbeatTimesMs(project)[0]).toBe(0);
  });
});
