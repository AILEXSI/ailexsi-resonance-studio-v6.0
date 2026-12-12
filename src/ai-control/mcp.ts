/**
 * Local MCP server (Model Context Protocol, stdio transport, newline delimited JSON-RPC 2.0).
 * Methods: initialize, notifications/initialized, ping, tools/list, tools/call. Every Studio Control command is a
 * tool with its JSON Schema as inputSchema. Tool names use underscores (project_create) because many MCP clients
 * only accept [A-Za-z0-9_-]; the dotted names are accepted on tools/call as well.
 */
import { asRequest, rpcError, rpcResult, RPC_INVALID_PARAMS, RPC_METHOD_NOT_FOUND, RPC_PARSE_ERROR, type RpcResponse } from "./jsonrpc";
import { STUDIO_CONTROL_VERSION, type StudioRouter } from "./router";

export const MCP_PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"] as const;
export const MCP_SERVER_NAME = "ailexsi-resonance-studio";
export const MAX_MCP_LINE_BYTES = 4 * 1024 * 1024;

const INSTRUCTIONS =
  "AILEXSI Resonance Studio V6.0. Fastest path: call pipeline_run_music_video with songPath and outDir (absolute paths inside the allowed roots). " +
  "Step by step: project_create, audio_import, audio_analyze, director_plan, timeline_autocut, project_save, export_render. " +
  "All edits are single undo steps; timeline_edit can undo/redo. Results are JSON.";

export interface McpHandler {
  /** Returns the response, or null for notifications. */
  handle(msg: unknown): Promise<RpcResponse | null>;
}

export function createMcpHandler(router: StudioRouter): McpHandler {
  return {
    async handle(msg) {
      const parsed = asRequest(msg);
      if (!parsed.ok) return parsed.response;
      const { req, isNotification } = parsed;
      const id = req.id ?? null;
      if (isNotification) return null;
      const params = (req.params && typeof req.params === "object" ? req.params : {}) as Record<string, unknown>;
      switch (req.method) {
        case "initialize": {
          const asked = typeof params.protocolVersion === "string" ? params.protocolVersion : "";
          const protocolVersion = (MCP_PROTOCOL_VERSIONS as readonly string[]).includes(asked) ? asked : MCP_PROTOCOL_VERSIONS[0];
          return rpcResult(id, { protocolVersion, capabilities: { tools: { listChanged: false } }, serverInfo: { name: MCP_SERVER_NAME, version: STUDIO_CONTROL_VERSION }, instructions: INSTRUCTIONS });
        }
        case "ping":
          return rpcResult(id, {});
        case "tools/list":
          return rpcResult(id, { tools: router.list().map((t) => ({ name: t.mcpName, title: t.title, description: t.description, inputSchema: t.inputSchema })) });
        case "tools/call": {
          const name = params.name;
          if (typeof name !== "string" || !router.resolveName(name)) return rpcError(id, RPC_INVALID_PARAMS, "Unknown tool: " + String(name).slice(0, 80));
          const args = params.arguments === undefined ? {} : params.arguments;
          const r = await router.call(name, args);
          if (r.ok) {
            const structured = r.result && typeof r.result === "object" && !Array.isArray(r.result) ? (r.result as Record<string, unknown>) : { value: r.result };
            return rpcResult(id, { content: [{ type: "text", text: JSON.stringify(r.result) }], structuredContent: structured, isError: false });
          }
          return rpcResult(id, { content: [{ type: "text", text: JSON.stringify({ error: r.error }) }], isError: true });
        }
        default:
          return rpcError(id, RPC_METHOD_NOT_FOUND, "Method not found: " + req.method.slice(0, 80));
      }
    },
  };
}

/** Line framing for stdio. write() must only ever receive protocol JSON (logs go to stderr). */
export function createMcpLineProcessor(handler: McpHandler, write: (line: string) => void): { push(chunk: string): void; end(): Promise<void> } {
  let buf = "";
  const pending = new Set<Promise<void>>();
  const processLine = (line: string) => {
    const trimmed = line.trim();
    if (trimmed.length === 0) return;
    let msg: unknown;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      write(JSON.stringify(rpcError(null, RPC_PARSE_ERROR, "Parse error")) + "\n");
      return;
    }
    const p = handler
      .handle(msg)
      .then((res) => {
        if (res) write(JSON.stringify(res) + "\n");
      })
      .catch(() => {
        write(JSON.stringify(rpcError(null, -32603, "Internal error")) + "\n");
      })
      .finally(() => pending.delete(p));
    pending.add(p);
  };
  return {
    push(chunk) {
      buf += chunk;
      if (buf.length > MAX_MCP_LINE_BYTES && !buf.includes("\n")) {
        buf = "";
        write(JSON.stringify(rpcError(null, RPC_PARSE_ERROR, "line too long")) + "\n");
        return;
      }
      let i: number;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        processLine(line);
      }
    },
    async end() {
      if (buf.trim().length > 0) processLine(buf);
      buf = "";
      while (pending.size > 0) await Promise.all([...pending]);
    },
  };
}
