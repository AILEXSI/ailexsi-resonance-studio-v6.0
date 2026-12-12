/**
 * Loader shared by the AI Studio Control scripts (CLI, MCP stdio, HTTP).
 * Bundles src/ai-control/node/entry.ts with esbuild (already in node_modules through vite, no new dependency)
 * into a private temp directory, imports it and removes the directory again. Nothing is written into the repo.
 */
import { build } from "esbuild";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

export async function loadStudioEntry() {
  const dir = mkdtempSync(join(tmpdir(), "ai-studio-entry-"));
  const outfile = join(dir, "entry.mjs");
  try {
    await build({
      absWorkingDir: repoRoot,
      entryPoints: [join(repoRoot, "src", "ai-control", "node", "entry.ts")],
      outfile,
      bundle: true,
      format: "esm",
      platform: "node",
      target: "node22",
      logLevel: "error",
      define: {
        __AILEXSI_PRODUCT_VERSION__: '"6.0.0"',
        __AILEXSI_GIT_SHA__: '"ai-control"',
        __AILEXSI_GIT_BRANCH__: '"ai-control"',
        __AILEXSI_DIAG_SOURCEMAP__: '"0"',
      },
    });
    const mod = await import(pathToFileURL(outfile).href);
    return { mod, options: { repoRoot, esbuildBuild: build } };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
