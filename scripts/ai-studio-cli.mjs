#!/usr/bin/env node
/**
 * AI Studio Control: headless CLI (JSON in, JSON out). See docs/ai/AI_STUDIO_CONTROL.md.
 *   node scripts/ai-studio-cli.mjs --root /workspace --list-tools
 *   node scripts/ai-studio-cli.mjs --root /workspace --schemas
 *   node scripts/ai-studio-cli.mjs --root /workspace --cmd project.inspect --args '{"projectPath":"/workspace/x.resonance.json"}'
 *   echo '{"cmd":"pipeline.run_music_video","args":{"songPath":"/abs/song.mp3","outDir":"/abs/out"}}' | node scripts/ai-studio-cli.mjs --root /abs
 * Exit codes: 0 ok, 1 command failed, 2 usage / invalid JSON.
 */
import { loadStudioEntry } from "./ai-studio-load.mjs";

const { mod, options } = await loadStudioEntry();
const code = await mod.cliMain(options, process.argv.slice(2));
process.exitCode = code;
