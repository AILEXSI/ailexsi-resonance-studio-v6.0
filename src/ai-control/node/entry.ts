/**
 * Node entry of the AI Studio Control layer, bundled at start by scripts/ai-studio-load.mjs (esbuild, already in
 * node_modules through vite). Exposes the three transports over ONE router factory.
 */
import { STUDIO_COMMANDS } from "../commands";
import { runCli } from "../cli";
import { createMcpHandler, createMcpLineProcessor } from "../mcp";
import { startStudioHttpServer, HTTP_DEFAULT_PORT } from "../http";
import { createPathPolicy } from "../paths";
import { createStudioRouter, type StudioRouter } from "../router";
import { nodeBuiltin, nodeProcess, type NodeCrypto, type NodeFs } from "./builtins";
import { createNodeHost } from "./nodeHost";
import type { EsbuildBuild } from "./render";

export interface EntryOptions {
  repoRoot: string;
  esbuildBuild?: EsbuildBuild;
}

function rootsFrom(cliRoots: readonly string[]): string[] {
  if (cliRoots.length > 0) return [...cliRoots];
  const env = nodeProcess().env.AILEXSI_STUDIO_ROOTS;
  if (env && env.length > 0) return env.split(nodeProcess().platform === "win32" ? ";" : ":").filter((x) => x.length > 0);
  return [nodeProcess().cwd()];
}

export async function makeRouter(opts: EntryOptions, cliRoots: readonly string[] = []): Promise<StudioRouter> {
  const host = createNodeHost({ repoRoot: opts.repoRoot, esbuildBuild: opts.esbuildBuild });
  // Nothing is ever written into the repository (no MP4, no audio, no project files by accident).
  const policy = await createPathPolicy(host, rootsFrom(cliRoots), [opts.repoRoot]);
  return createStudioRouter({ host, policy, commands: STUDIO_COMMANDS });
}

export async function cliMain(opts: EntryOptions, argv: string[]): Promise<number> {
  const proc = nodeProcess();
  const fs = nodeBuiltin<NodeFs>("node:fs");
  return runCli(
    argv,
    {
      stdout: (s) => void proc.stdout.write(s),
      stderr: (s) => void proc.stderr.write(s),
      readFile: (p) => fs.promises.readFile(p, "utf8"),
      readStdin: () =>
        new Promise((resolve) => {
          let buf = "";
          proc.stdin.setEncoding("utf8");
          proc.stdin.on("data", (c) => {
            buf += c;
          });
          proc.stdin.on("end", () => resolve(buf));
        }),
    },
    (roots) => makeRouter(opts, roots),
  );
}

export async function mcpMain(opts: EntryOptions, argv: string[]): Promise<void> {
  const roots: string[] = [];
  for (let i = 0; i < argv.length; i++) if (argv[i] === "--root" && argv[i + 1]) roots.push(argv[++i]!);
  const router = await makeRouter(opts, roots);
  const proc = nodeProcess();
  const lines = createMcpLineProcessor(createMcpHandler(router), (line) => void proc.stdout.write(line));
  proc.stdin.setEncoding("utf8");
  await new Promise<void>((resolve) => {
    proc.stdin.on("data", (c) => lines.push(c));
    proc.stdin.on("end", () => void lines.end().then(resolve));
  });
}

export async function httpMain(opts: EntryOptions, argv: string[]): Promise<{ port: number; close(): Promise<void> } | null> {
  const proc = nodeProcess();
  const roots: string[] = [];
  let enable = proc.env.AILEXSI_STUDIO_HTTP === "1";
  let port = Number(proc.env.AILEXSI_STUDIO_HTTP_PORT || HTTP_DEFAULT_PORT);
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--enable") enable = true;
    else if (argv[i] === "--root" && argv[i + 1]) roots.push(argv[++i]!);
    else if (argv[i] === "--port" && argv[i + 1]) port = Number(argv[++i]);
  }
  if (!enable) {
    proc.stderr.write("AI Studio HTTP endpoint is OFF by default. Start with --enable or AILEXSI_STUDIO_HTTP=1 (binds 127.0.0.1 only, Bearer token required).\n");
    proc.exitCode = 3;
    return null;
  }
  let token = proc.env.AILEXSI_STUDIO_HTTP_TOKEN ?? "";
  let generated = false;
  if (token.length === 0) {
    token = nodeBuiltin<NodeCrypto>("node:crypto").randomBytes(32).toString("base64url");
    generated = true;
  }
  const router = await makeRouter(opts, roots);
  const server = await startStudioHttpServer(router, { enabled: true, host: "127.0.0.1", port, token });
  proc.stderr.write("AI Studio HTTP endpoint on http://127.0.0.1:" + server.port + " (GET /health, GET /schemas, POST /rpc)\n");
  if (generated) proc.stderr.write("Bearer token for this run (not stored anywhere): " + token + "\n");
  return server;
}
