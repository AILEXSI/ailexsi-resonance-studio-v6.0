/**
 * Transports: CLI (spawned script), MCP stdio (spawned script), HTTP JSON-RPC (off by default, 127.0.0.1, Bearer token).
 * The schema document is pinned against docs/ai/studio-control-schemas.json.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { STUDIO_COMMANDS } from "../../src/ai-control/commands";
import { assertHttpAllowed, startStudioHttpServer, type RunningStudioHttp } from "../../src/ai-control/http";
import { nodeBuiltin } from "../../src/ai-control/node/builtins";
import { buildSchemaDocument } from "../../src/ai-control/router";
import { fs, makeTestRouter, path, REPO_ROOT, tmpDir } from "./helpers";

/* eslint-disable @typescript-eslint/no-explicit-any */
const cp = nodeBuiltin<any>("node:child_process");
const http = nodeBuiltin<any>("node:http");
const readText = (p: string): string => nodeBuiltin<any>("node:fs").readFileSync(p, "utf8");
const NODE = (nodeBuiltin<any>("node:process") as { execPath: string }).execPath;
const SCHEMA_FILE = path.join(REPO_ROOT, "docs", "ai", "studio-control-schemas.json");

type Run = { code: number | null; stdout: string; stderr: string };
function runScript(script: string, args: string[], input = "", env: Record<string, string> = {}, timeoutMs = 60_000): Promise<Run> {
  return new Promise((resolve, reject) => {
    const child = cp.spawn(NODE, [path.join(REPO_ROOT, "scripts", script), ...args], { cwd: REPO_ROOT, env: { PATH: "/usr/bin:/bin", HOME: "/tmp", ...env }, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const t = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.stdout.on("data", (d: unknown) => (stdout += String(d)));
    child.stderr.on("data", (d: unknown) => (stderr += String(d)));
    child.on("error", reject);
    child.on("close", (code: number | null) => {
      clearTimeout(t);
      resolve({ code, stdout, stderr });
    });
    child.stdin.end(input);
  });
}

describe("schema document", () => {
  it("docs/ai/studio-control-schemas.json is in sync with the command router", () => {
    const onDisk = JSON.parse(readText(SCHEMA_FILE));
    expect(onDisk).toEqual(JSON.parse(JSON.stringify(buildSchemaDocument(STUDIO_COMMANDS))));
    expect(onDisk.schemaVersion).toBe(5);
    expect(onDisk.commands.map((c: any) => c.name)).toEqual([
      "project.create", "project.open", "project.save", "project.inspect", "audio.import", "audio.analyze", "director.plan",
      "timeline.autocut", "timeline.edit", "media.import", "media.generate", "export.render", "pipeline.run_music_video",
    ]);
  });
});

describe("CLI transport (scripts/ai-studio-cli.mjs)", () => {
  let dir = "";
  beforeAll(async () => {
    dir = await tmpDir("cli");
  });

  it("--schemas prints exactly the docs file; --cmd runs; batches stop at the first failure; exit codes 0/1/2", async () => {
    const s = await runScript("ai-studio-cli.mjs", ["--schemas", "--pretty"]);
    expect(s.code).toBe(0);
    expect(s.stdout).toBe(readText(SCHEMA_FILE));

    const proj = path.join(dir, "cli.resonance.json");
    const ok = await runScript("ai-studio-cli.mjs", ["--root", dir, "--cmd", "project.create", "--args", JSON.stringify({ name: "CLI", projectPath: proj })]);
    expect(ok.code, ok.stderr).toBe(0);
    expect(JSON.parse(ok.stdout).ok).toBe(true);
    expect(JSON.parse(readText(proj)).schemaVersion).toBe(5);

    const batch = await runScript("ai-studio-cli.mjs", ["--root", dir], JSON.stringify({ calls: [{ cmd: "project.open", args: { projectPath: proj } }, { cmd: "project.inspect", args: {} }, { cmd: "nope.nope", args: {} }, { cmd: "project.inspect", args: {} }] }));
    expect(batch.code).toBe(1);
    const out = JSON.parse(batch.stdout);
    expect(out.results).toHaveLength(3);
    expect(out.results[2].error.code).toBe("UNKNOWN_COMMAND");

    const bad = await runScript("ai-studio-cli.mjs", ["--root", dir, "--cmd", "project.create", "--args", "{oops"]);
    expect(bad.code).toBe(2);
    const unknown = await runScript("ai-studio-cli.mjs", ["--root", dir, "--cmd", "rm.rf", "--args", "{}"]);
    expect(unknown.code).toBe(1);
    expect(JSON.parse(unknown.stdout).error.code).toBe("UNKNOWN_COMMAND");
    const escape = await runScript("ai-studio-cli.mjs", ["--root", dir, "--cmd", "project.save", "--args", JSON.stringify({ projectPath: dir + "/../evil.resonance.json" })]);
    expect(escape.code).toBe(1);
    expect(fs.existsSync(path.join(path.dirname(dir), "evil.resonance.json"))).toBe(false);
  }, 120_000);
});

describe("MCP stdio transport (scripts/ai-studio-mcp.mjs)", () => {
  it("initialize, tools/list, tools/call, unknown tool and parse errors", async () => {
    const dir = await tmpDir("mcp");
    const lines = [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } } },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "project_create", arguments: { name: "MCP" } } },
      { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "shell_exec", arguments: {} } },
      { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "project_open", arguments: { projectPath: "relative.json" } } },
    ].map((m) => JSON.stringify(m));
    const r = await runScript("ai-studio-mcp.mjs", ["--root", dir], lines.join("\n") + "\n{broken json\n");
    expect(r.code, r.stderr).toBe(0);
    const msgs = r.stdout.trim().split("\n").map((l) => JSON.parse(l));
    const byId = new Map(msgs.map((m: any) => [m.id, m]));
    expect(byId.get(1).result.protocolVersion).toBe("2025-06-18");
    expect(byId.get(1).result.serverInfo.name).toBe("ailexsi-resonance-studio");
    const tools = byId.get(2).result.tools;
    expect(tools).toHaveLength(13);
    expect(tools.map((t: any) => t.name)).toContain("pipeline_run_music_video");
    for (const t of tools) expect(t.inputSchema.type).toBe("object");
    expect(byId.get(3).result.isError).toBeFalsy();
    expect(byId.get(3).result.structuredContent.project.schemaVersion).toBe(5);
    expect(byId.get(4).error.code).toBe(-32602);
    expect(byId.get(5).result.isError).toBe(true);
    expect(JSON.parse(byId.get(5).result.content[0].text).error.code).toBe("PATH_REJECTED");
    expect(byId.get(null).error.code).toBe(-32700);
    expect(msgs.some((m: any) => m.id === undefined)).toBe(false);
  }, 60_000);
});

describe("HTTP JSON-RPC transport", () => {
  const TOKEN = "t".repeat(20) + "0123456789abcdef";
  let srv: RunningStudioHttp;
  beforeAll(async () => {
    const dir = await tmpDir("http");
    const { router } = await makeTestRouter({ roots: [dir] });
    srv = await startStudioHttpServer(router, { enabled: true, port: 0, token: TOKEN, maxBodyBytes: 4096 });
  });
  afterAll(async () => {
    await srv?.close();
  });

  function req(method: string, p: string, headers: Record<string, string>, body?: string): Promise<{ status: number; body: string }> {
    return new Promise((resolve, reject) => {
      const r = http.request({ host: "127.0.0.1", port: srv.port, method, path: p, headers }, (res: any) => {
        let b = "";
        res.on("data", (d: unknown) => (b += String(d)));
        res.on("end", () => resolve({ status: res.statusCode, body: b }));
      });
      r.on("error", (e: { code?: string }) => (e.code === "ECONNRESET" || e.code === "EPIPE" ? resolve({ status: 413, body: "" }) : reject(e)));
      r.end(body);
    });
  }
  const auth = { authorization: "Bearer " + TOKEN, "content-type": "application/json" };
  const rpc = (m: string, params: unknown = {}) => JSON.stringify({ jsonrpc: "2.0", id: 1, method: m, params });

  it("guards: off by default, 127.0.0.1 only, strong token, sane body limit", () => {
    expect(() => assertHttpAllowed({ enabled: false, port: 0, token: TOKEN })).toThrow(/off by default/);
    expect(() => assertHttpAllowed({ enabled: true, host: "0.0.0.0", port: 0, token: TOKEN })).toThrow(/127\.0\.0\.1/);
    expect(() => assertHttpAllowed({ enabled: true, port: 0, token: "short" })).toThrow(/token/);
    expect(() => assertHttpAllowed({ enabled: true, port: 0, token: TOKEN, maxBodyBytes: 10 })).toThrow(/maxBodyBytes/);
  });

  it("auth, routing, Origin, content type and body limit", async () => {
    expect((await req("GET", "/health", {})).status).toBe(200);
    expect((await req("GET", "/schemas", {})).status).toBe(401);
    expect((await req("GET", "/schemas", { authorization: "Bearer " + TOKEN.slice(0, -1) + "x" })).status).toBe(401);
    const sch = await req("GET", "/schemas", { authorization: "Bearer " + TOKEN });
    expect(sch.status).toBe(200);
    expect(JSON.parse(sch.body)).toEqual(JSON.parse(readText(SCHEMA_FILE)));
    expect((await req("POST", "/rpc", { "content-type": "application/json" }, rpc("project.create"))).status).toBe(401);
    const ok = await req("POST", "/rpc", auth, rpc("project.create", { name: "HTTP" }));
    expect(ok.status).toBe(200);
    expect(JSON.parse(ok.body).result.project.schemaVersion).toBe(5);
    const unknown = JSON.parse((await req("POST", "/rpc", auth, rpc("os.exec"))).body);
    expect(unknown.error.code).toBe(-32601);
    const invalid = JSON.parse((await req("POST", "/rpc", auth, rpc("project.create", { name: 5, evil: true }))).body);
    expect(invalid.error.code).toBe(-32602);
    expect((await req("POST", "/rpc", { ...auth, origin: "https://evil.example" }, rpc("project.inspect"))).status).toBe(403);
    expect((await req("POST", "/rpc", { ...auth, "content-type": "text/plain" }, rpc("project.inspect"))).status).toBe(415);
    expect((await req("POST", "/rpc", { ...auth, host: "evil.example:80" }, rpc("project.inspect"))).status).toBe(403);
    expect((await req("POST", "/rpc", auth, JSON.stringify({ pad: "x".repeat(10_000) }))).status).toBe(413);
    expect((await req("OPTIONS", "/rpc", {})).status).toBe(405);
  });

  it("scripts/ai-studio-http.mjs refuses to start without --enable (exit 3)", async () => {
    const r = await runScript("ai-studio-http.mjs", []);
    expect(r.code).toBe(3);
    expect(r.stderr).toMatch(/off by default/i);
  }, 60_000);
});
