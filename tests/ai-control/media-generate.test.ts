import { beforeAll, describe, expect, it, vi } from "vitest";
import { createComfyUiAdapter, createHttpGeneratorAdapter, fillComfyWorkflow, mediaGenConfigFromEnv, type MediaGenJob } from "../../src/ai-control/mediaGenerate";
import type { MediaProbeInfo } from "../../src/ai-control/host";
import { fs, makeTestRouter, okResult, path, tmpDir, writeSong } from "./helpers";

type R = Record<string, any>;
const JOB: MediaGenJob = { sectionIndex: 0, prompt: 'gold "fog"', frameCount: 81, fps: 16, width: 832, height: 480, seed: 42, profileId: "wan-2.1", durationSec: 5.0625 };
const MP4 = new Uint8Array(64).fill(7);

describe("media.generate adapter", () => {
  let dir = "";
  let song = "";
  beforeAll(async () => {
    dir = await tmpDir("mediagen");
    song = await writeSong(dir);
  });

  const probeVideo = async (p: string): Promise<MediaProbeInfo> => (p.endsWith(".mp4") ? { kind: "video", durationMs: 5062, width: 832, height: 480, hasAudio: false } : { kind: "audio", durationMs: 90_000 });

  it("is OFF by default: zero network calls, clean fallback to VIS, the pipeline still auto-cuts", async () => {
    const f = vi.fn();
    const { router } = await makeTestRouter({ roots: [dir], override: { fetch: f as unknown as typeof fetch } });
    okResult(await router.call("project.create", {}));
    okResult(await router.call("audio.import", { path: song }));
    okResult(await router.call("audio.analyze", {}));
    const g = okResult<R>(await router.call("media.generate", { outDir: path.join(dir, "gen-off") }));
    expect(g.enabled).toBe(false);
    expect(g.generated).toBe(0);
    expect(g.fallback).toBe("vis");
    expect(f).not.toHaveBeenCalled();
    const ac = okResult<R>(await router.call("timeline.autocut", {}));
    expect(ac.report.sourceModeUsed).toBe("vis");
  }, 60_000);

  it("mocked local HTTP generator: clips land in the media pool and Auto-Cut uses them on V1", async () => {
    const f = vi.fn(async (url: string, init: RequestInit) => {
      expect(url).toBe("http://127.0.0.1:8899/generate");
      const job = JSON.parse(String(init.body));
      expect((job.frameCount - 1) % 4).toBe(0);
      return new Response(MP4, { status: 200, headers: { "content-type": "video/mp4" } });
    });
    const env = { AILEXSI_MEDIA_GEN: "1", AILEXSI_MEDIA_GEN_PROVIDER: "http", AILEXSI_MEDIA_GEN_URL: "http://127.0.0.1:8899" };
    const base = await makeTestRouter({ roots: [dir], env });
    const { router } = await makeTestRouter({ roots: [dir], env, override: { fetch: f as unknown as typeof fetch, probe: (p: string) => (p.endsWith(".mp4") ? probeVideo(p) : base.host.probe(p)) } });
    okResult(await router.call("project.create", {}));
    okResult(await router.call("audio.import", { path: song }));
    okResult(await router.call("audio.analyze", {}));
    const g = okResult<R>(await router.call("media.generate", { outDir: path.join(dir, "gen-ok"), maxClips: 2 }));
    expect(g.generated).toBe(2);
    expect(g.fallback).toBeNull();
    expect(fs.existsSync(g.clips[0].path)).toBe(true);
    const ac = okResult<R>(await router.call("timeline.autocut", {}));
    expect(ac.report.sourceModeUsed).toBe("pool");
    expect(ac.v1Clips).toBeGreaterThan(0);
  }, 60_000);

  it("generator failure (HTTP 500) falls back cleanly; nothing is added", async () => {
    const f = vi.fn(async () => new Response("err", { status: 500 }));
    const env = { AILEXSI_MEDIA_GEN: "1", AILEXSI_MEDIA_GEN_PROVIDER: "http", AILEXSI_MEDIA_GEN_URL: "http://127.0.0.1:8899" };
    const { router } = await makeTestRouter({ roots: [dir], env, override: { fetch: f as unknown as typeof fetch } });
    okResult(await router.call("project.create", {}));
    okResult(await router.call("audio.import", { path: song }));
    okResult(await router.call("audio.analyze", {}));
    const g = okResult<R>(await router.call("media.generate", { outDir: path.join(dir, "gen-fail"), maxClips: 2 }));
    expect(g.generated).toBe(0);
    expect(g.fallback).toBe("vis");
    expect(g.failures[0].code).toBe("HTTP_500");
    const insp = okResult<R>(await router.call("project.inspect", {}));
    expect(insp.assets.filter((a: R) => a.kind === "video")).toHaveLength(0);
  }, 60_000);

  it("config: remote generator needs opt-in and https; size cap and JSON base64 answers", async () => {
    expect(mediaGenConfigFromEnv({ AILEXSI_MEDIA_GEN: "1", AILEXSI_MEDIA_GEN_URL: "http://10.0.0.5:8188" }).ok).toBe(false);
    expect(mediaGenConfigFromEnv({ AILEXSI_MEDIA_GEN: "1", AILEXSI_MEDIA_GEN_URL: "http://gpu.example.com", AILEXSI_MEDIA_GEN_ALLOW_REMOTE: "1" }).ok).toBe(false);
    expect(mediaGenConfigFromEnv({ AILEXSI_MEDIA_GEN: "1", AILEXSI_MEDIA_GEN_URL: "https://gpu.example.com", AILEXSI_MEDIA_GEN_ALLOW_REMOTE: "1" }).ok).toBe(true);
    const cfg = mediaGenConfigFromEnv({ AILEXSI_MEDIA_GEN: "1", AILEXSI_MEDIA_GEN_PROVIDER: "http", AILEXSI_MEDIA_GEN_URL: "http://127.0.0.1:1", AILEXSI_MEDIA_GEN_MAX_BYTES: "1024" });
    if (!cfg.ok) throw new Error("cfg");
    const big = createHttpGeneratorAdapter(cfg.config, (async () => new Response(new Uint8Array(4096), { headers: { "content-type": "video/mp4" } })) as unknown as typeof fetch);
    await expect(big.generate(JOB)).rejects.toMatchObject({ code: "TOO_LARGE" });
    const b64 = createHttpGeneratorAdapter(cfg.config, (async () => new Response(JSON.stringify({ videoBase64: btoa("abcdefgh") }), { headers: { "content-type": "application/json" } })) as unknown as typeof fetch);
    expect(new TextDecoder().decode(await b64.generate(JOB))).toBe("abcdefgh");
  });

  it("ComfyUI adapter: fills the workflow safely, queues, polls history and downloads the video", async () => {
    const wf = fillComfyWorkflow('{"6":{"inputs":{"text":"{{PROMPT}}","seed":{{SEED}},"length":{{FRAMES}}}}}', JOB) as R;
    expect(wf["6"].inputs.text).toBe('gold "fog"');
    expect(wf["6"].inputs.length).toBe(81);
    const cfg = mediaGenConfigFromEnv({ AILEXSI_MEDIA_GEN: "1" });
    if (!cfg.ok) throw new Error("cfg");
    let polls = 0;
    const f = vi.fn(async (url: string) => {
      if (url.endsWith("/prompt")) return new Response(JSON.stringify({ prompt_id: "abc-123" }));
      if (url.includes("/history/abc-123")) {
        polls++;
        return new Response(JSON.stringify(polls < 2 ? {} : { "abc-123": { outputs: { "9": { gifs: [{ filename: "wan_00001.mp4", subfolder: "", type: "output" }] } } } }));
      }
      if (url.includes("/view?")) {
        expect(url).toContain("filename=wan_00001.mp4");
        return new Response(MP4, { headers: { "content-type": "video/mp4" } });
      }
      return new Response("nope", { status: 404 });
    });
    const adapter = createComfyUiAdapter(cfg.config, '{"1":{"inputs":{"text":"{{PROMPT}}"}}}', f as unknown as typeof fetch, async () => undefined, 1);
    const bytes = await adapter.generate(JOB);
    expect(bytes.byteLength).toBe(64);
    expect(polls).toBe(2);
  });
});
