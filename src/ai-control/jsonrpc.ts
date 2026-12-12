/** JSON-RPC 2.0 helpers shared by the MCP stdio server and the HTTP endpoint. */
import type { StudioRouter } from "./router";

export const RPC_PARSE_ERROR = -32700;
export const RPC_INVALID_REQUEST = -32600;
export const RPC_METHOD_NOT_FOUND = -32601;
export const RPC_INVALID_PARAMS = -32602;
export const RPC_INTERNAL_ERROR = -32603;
/** Command failed (typed StudioError in data). */
export const RPC_COMMAND_FAILED = -32000;

export type RpcId = string | number | null;

export interface RpcRequest {
  jsonrpc: "2.0";
  id?: RpcId;
  method: string;
  params?: unknown;
}

export interface RpcResponse {
  jsonrpc: "2.0";
  id: RpcId;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export function rpcResult(id: RpcId, result: unknown): RpcResponse {
  return { jsonrpc: "2.0", id, result };
}

export function rpcError(id: RpcId, code: number, message: string, data?: unknown): RpcResponse {
  return data === undefined ? { jsonrpc: "2.0", id, error: { code, message } } : { jsonrpc: "2.0", id, error: { code, message, data } };
}

/** Structural check of one request object. */
export function asRequest(msg: unknown): { ok: true; req: RpcRequest; isNotification: boolean } | { ok: false; response: RpcResponse } {
  if (!msg || typeof msg !== "object" || Array.isArray(msg)) return { ok: false, response: rpcError(null, RPC_INVALID_REQUEST, Array.isArray(msg) ? "batch requests are not supported" : "request must be an object") };
  const m = msg as Record<string, unknown>;
  const id = m.id;
  const validId = id === undefined || id === null || typeof id === "string" || (typeof id === "number" && Number.isFinite(id));
  if (m.jsonrpc !== "2.0" || typeof m.method !== "string" || m.method.length === 0 || m.method.length > 128 || !validId) {
    return { ok: false, response: rpcError(validId ? ((id as RpcId) ?? null) : null, RPC_INVALID_REQUEST, "invalid JSON-RPC 2.0 request") };
  }
  return { ok: true, req: m as unknown as RpcRequest, isNotification: id === undefined };
}

/**
 * Plain JSON-RPC dispatch (HTTP): method = command name (e.g. "project.inspect") or studio.list_tools / studio.schemas.
 * Command failures become error -32000 with the typed error in data; invalid args -32602; unknown -32601.
 */
export async function dispatchCommandRpc(router: StudioRouter, msg: unknown): Promise<RpcResponse | null> {
  const parsed = asRequest(msg);
  if (!parsed.ok) return parsed.response;
  const { req, isNotification } = parsed;
  const id = req.id ?? null;
  let response: RpcResponse;
  if (req.method === "studio.list_tools") response = rpcResult(id, { tools: router.list() });
  else if (req.method === "studio.schemas") response = rpcResult(id, router.schemaDocument());
  else if (!router.resolveName(req.method)) response = rpcError(id, RPC_METHOD_NOT_FOUND, "unknown method " + req.method.slice(0, 80));
  else {
    const r = await router.call(req.method, req.params ?? {});
    if (r.ok) response = rpcResult(id, r.result);
    else response = rpcError(id, r.error.code === "INVALID_ARGS" ? RPC_INVALID_PARAMS : RPC_COMMAND_FAILED, r.error.message, r.error);
  }
  return isNotification ? null : response;
}
