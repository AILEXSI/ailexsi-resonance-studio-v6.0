# AI Studio Control (Resonance Studio V6.0)

Lets any AI agent (or a script) drive the Studio headlessly: create/open a project, import and analyze a song, plan with a
Director (deterministic or any OpenAI compatible model), Auto-Cut the timeline, edit it, import or generate media and render a
verified MP4. One command router, three transports, one schema document.

* Schemas: [`studio-control-schemas.json`](studio-control-schemas.json) (generated from the router; `tests/ai-control/transports.test.ts` keeps it in sync).
* Code: `src/ai-control/` (router, commands, transports), scripts in `scripts/ai-studio-*.mjs`.
* Local first: no cloud, no API key needed. Requirements on the machine: Node 22+, `ffmpeg`/`ffprobe` (or `AILEXSI_FFMPEG`/`AILEXSI_FFPROBE`),
  Chrome/Chromium for `export.render` (`CHROME_BIN`, default `google-chrome`). The real Studio exporter runs unchanged in headless Chrome.

## Commands

| Command | MCP tool | Purpose |
| --- | --- | --- |
| project.create | project_create | New project (schemaVersion 5), optional save to projectPath |
| project.open | project_open | Open a .resonance.json; media relinked through the path policy |
| project.save | project_save | Save (atomic write; overwrite must be explicit) |
| project.inspect | project_inspect | Tracks, clips, markers, assets, analysis and director state |
| audio.import | audio_import | Import .mp3/.wav, place on A1 |
| audio.analyze | audio_analyze | Beat-Slicer: measured BPM, beats, downbeats, sections, kick separate from bass, no 120 BPM fallback |
| director.plan | director_plan | Director recipe and Auto-Cut plan (deterministic or AI, AI falls back deterministically) |
| timeline.autocut | timeline_autocut | Applies the plan as ONE undo step (frame exact cuts, markers) |
| timeline.edit | timeline_edit | Atomic batch of addClip/moveClip/trimClip/removeClip/addMarker/moveMarker/removeMarker/renameMarker, undo, redo (one undo step) |
| media.import | media_import | Add video/image/audio files to the media pool |
| media.generate | media_generate | Optional local video generation (ComfyUI or HTTP), OFF by default, clean fallback to VIS scenes |
| export.render | export_render | Renders and verifies the MP4 (ffprobe: streams, size, frame count, duration, sha256) |
| pipeline.run_music_video | pipeline_run_music_video | Song in, verified music video out (chains all of the above) |

Every call returns `{ ok: true, result }` or `{ ok: false, error: { code, message, details } }`. Error codes include
`INVALID_ARGS`, `UNKNOWN_COMMAND`, `PATH_REJECTED`, `NO_PROJECT`, `NO_SONG`, `ALREADY_EXISTS`, `NO_ANALYSIS`, `RENDER_FAILED`, `VERIFY_FAILED`.

## Path policy (all transports)

Only absolute paths, no `..`, no control characters, symlinks resolved and checked, everything must lie inside the
allowed roots: `--root DIR` (repeatable), else `AILEXSI_STUDIO_ROOTS` (path list separated by `:` or `;` on Windows), else the
current directory. The repository itself is never writable (no audio or MP4 can land in git).

## CLI

```bash
node scripts/ai-studio-cli.mjs --list-tools
node scripts/ai-studio-cli.mjs --schemas --pretty
node scripts/ai-studio-cli.mjs --root /music --root /out \
  --cmd pipeline.run_music_video \
  --args '{"songPath":"/music/song.mp3","outDir":"/out/song-video"}' --pretty
# batch (stdin or --input file): stops at the first failure
echo '{"calls":[{"cmd":"project.create","args":{}},{"cmd":"audio.import","args":{"path":"/music/song.mp3"}}]}' \
  | node scripts/ai-studio-cli.mjs --root /music
```

Exit codes: 0 ok, 1 a command failed, 2 bad CLI input.

## MCP (stdio)

```json
{
  "mcpServers": {
    "resonance-studio": {
      "command": "node",
      "args": ["C:/path/to/ailexsi-resonance-studio-v6.0/scripts/ai-studio-mcp.mjs", "--root", "C:/Users/me/Music", "--root", "C:/Users/me/Videos/studio-out"]
    }
  }
}
```

Supports `initialize` (protocol 2025-06-18, 2025-03-26, 2024-11-05), `ping`, `tools/list`, `tools/call`. Tool results carry
`structuredContent`; command failures come back as `isError: true`.

## HTTP JSON-RPC (opt in, OFF by default)

```bash
export AILEXSI_STUDIO_HTTP_TOKEN="$(node -e "console.log(require('crypto').randomBytes(24).toString('hex'))")"
node scripts/ai-studio-http.mjs --enable --root /music --root /out      # 127.0.0.1:18790 (AILEXSI_STUDIO_HTTP_PORT)
curl -s -H "Authorization: Bearer $AILEXSI_STUDIO_HTTP_TOKEN" -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"project.inspect","params":{}}' http://127.0.0.1:18790/rpc
```

Without `--enable` (or `AILEXSI_STUDIO_HTTP=1`) the script exits with code 3. Binds 127.0.0.1 only; Bearer token of at least 32
characters (random token printed once to stderr if none is set); Host header must be 127.0.0.1/localhost; any `Origin`
header is refused (no browser access); JSON only; 1 MiB body limit; no batches. Routes: `GET /health` (no auth),
`GET /schemas`, `POST /rpc`. Extra methods: `studio.list_tools`, `studio.schemas`.

## Director: any OpenAI compatible model

| Variable | Default | Meaning |
| --- | --- | --- |
| AILEXSI_AI_DIRECTOR | off | `1` enables the AI director (otherwise zero network calls) |
| AILEXSI_AI_BASE_URL | http://127.0.0.1:11434/v1 | OpenAI compatible base URL (Ollama, LM Studio, llama.cpp, vLLM, OpenAI, Grok, ...) |
| AILEXSI_AI_MODEL | qwen2.5:7b | Model name |
| AILEXSI_AI_API_KEY | none | Sent only as `Authorization: Bearer`; never logged, returned or stored |
| AILEXSI_AI_ALLOW_REMOTE | off | `1` allows non loopback hosts (https only) |
| AILEXSI_AI_TIMEOUT_MS | 120000 | Request timeout (1000..600000) |

The model only proposes a recipe per section (cut density, VIS scene ids from the catalog, a short prompt). The recipe is
strictly validated and mapped to planner options; exact cut frames always come from the deterministic planner. Any problem
(off, unreachable, HTTP error, malformed JSON, unknown scene) falls back to the deterministic plan and reports the reason.

## Media generation (optional)

`AILEXSI_MEDIA_GEN=1`, `AILEXSI_MEDIA_GEN_PROVIDER=comfyui|http`, `AILEXSI_MEDIA_GEN_URL` (default http://127.0.0.1:8188),
`AILEXSI_COMFY_WORKFLOW` (API workflow JSON file with `{{PROMPT}} {{SEED}} {{FRAMES}} {{FPS}} {{WIDTH}} {{HEIGHT}}`),
`AILEXSI_MEDIA_GEN_ALLOW_REMOTE`, `AILEXSI_MEDIA_GEN_TIMEOUT_MS`, `AILEXSI_MEDIA_GEN_MAX_BYTES`. The HTTP provider gets
`POST /generate` with the job and answers with a `video/*` body or `{"videoBase64": ...}`. Off or failing means VIS scenes.

## pipeline.run_music_video

Steps: project.create, audio.import, audio.analyze, (media.import), (media.generate), director.plan, timeline.autocut,
project.save, export.render. Writes `<name>.resonance.json`, `<name>.analysis.json`, `<name>.mp4`, `<name>.report.json` into
`outDir` (default 1280x720, 30 fps, h264 + AAC 48 kHz). The result lists each step with its time, the cut and marker counts,
the director used (and fallback reason) and the verified MP4 report.
