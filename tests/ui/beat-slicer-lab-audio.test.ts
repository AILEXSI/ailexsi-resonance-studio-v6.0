import { describe, expect, it, vi } from "vitest";
import { MAX_DURATION_SEC, MAX_STEM_FILE_BYTES, STEM_FILE_TOO_LARGE_MESSAGE, STEM_TOO_LONG_MESSAGE } from "../../src/ui/beat-slicer-lab/labModel";
import { createLabPlayer, decodeStemFile, type LabAudioContext } from "../../src/ui/beat-slicer-lab/labAudio";
import { labKickBuffer } from "./beat-slicer-lab-signal";

function fileWithSize(name: string, size: number, arrayBuffer?: () => Promise<ArrayBuffer>): File {
  return {
    name,
    size,
    type: "audio/wav",
    slice: () => ({ arrayBuffer: async () => new ArrayBuffer(0) }),
    arrayBuffer: arrayBuffer ?? vi.fn(async () => new ArrayBuffer(0)),
  } as unknown as File;
}

describe("decodeStemFile limits", () => {
  it("rejects an oversized file before arrayBuffer", async () => {
    const file = fileWithSize("huge.wav", MAX_STEM_FILE_BYTES + 1);
    await expect(decodeStemFile(file)).rejects.toThrow(STEM_FILE_TOO_LARGE_MESSAGE);
    expect(file.arrayBuffer).not.toHaveBeenCalled();
  });

  it("rejects a decoded buffer longer than MAX_DURATION_SEC and does not return it", async () => {
    const long = {
      duration: MAX_DURATION_SEC + 1,
      length: 48000 * (MAX_DURATION_SEC + 1),
      sampleRate: 48000,
      numberOfChannels: 1,
      getChannelData: () => new Float32Array(1),
    };
    const prev = (globalThis as { OfflineAudioContext?: unknown }).OfflineAudioContext;
    (globalThis as { OfflineAudioContext?: unknown }).OfflineAudioContext = class {
      decodeAudioData() {
        return Promise.resolve(long);
      }
    };
    try {
      const file = fileWithSize("long.wav", 16, async () => new ArrayBuffer(16));
      const spy = vi.spyOn(file, "arrayBuffer");
      await expect(decodeStemFile(file)).rejects.toThrow(STEM_TOO_LONG_MESSAGE);
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      (globalThis as { OfflineAudioContext?: unknown }).OfflineAudioContext = prev;
    }
  });
});

describe("createLabPlayer gain cleanup", () => {
  it("disconnects mixGain on stop", () => {
    const disconnect = vi.fn();
    const ctx: LabAudioContext = {
      currentTime: 1,
      sampleRate: 48000,
      destination: {} as AudioNode,
      createBuffer(channels, length, sampleRate) {
        const data = Array.from({ length: channels }, () => new Float32Array(length));
        return { numberOfChannels: channels, length, sampleRate, getChannelData: (c: number) => data[c] } as unknown as AudioBuffer;
      },
      createBufferSource() {
        return { buffer: null, connect() {}, disconnect() {}, start() {}, stop() {} } as unknown as AudioBufferSourceNode;
      },
      createGain() {
        return { gain: { value: 1 }, connect() {}, disconnect } as unknown as GainNode;
      },
    };
    const player = createLabPlayer(() => ctx);
    player.play([labKickBuffer(120, 2, 0.1)], 0, () => []);
    expect(disconnect).not.toHaveBeenCalled();
    player.stop();
    expect(disconnect).toHaveBeenCalledTimes(1);
    player.play([labKickBuffer(120, 2, 0.1)], 0, () => []);
    player.stop();
    expect(disconnect).toHaveBeenCalledTimes(2);
    player.dispose();
    expect(disconnect).toHaveBeenCalledTimes(2);
  });
});
