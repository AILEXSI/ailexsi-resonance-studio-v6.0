/**
 * Optional local HTTP / JSON-RPC endpoint over the same command router.
 *
 * OFF by default: startStudioHttpServer refuses to start unless enabled is true (CLI flag --enable or
 * AILEXSI_STUDIO_HTTP=1). Binds 127.0.0.1 only (any other host is refused). Every request:
 *   - remote address must be loopback, Host header must be 127.0.0.1:<port> or localhost:<port> (DNS rebinding),
 *   - no CORS at all: a request carrying an Origin header is refused (403), OPTIONS is 405,
 *   - GET /health is the only route without auth; GET /schemas and POST /rpc need Authorization: Bearer <token>,
 *     compared in constant time (sha256 of both sides + crypto.timingSafeEqual),
 *   - POST /rpc: Content-Type application/json (415 otherwise), body limit (default 1 MiB, 413 above), JSON-RPC 2.0.
 */
import { dispatchCommandRpc, rpcError, RPC_PARSE_ERROR } from "./jsonrpc";
import { nodeBuiltin, type NodeCrypto, type NodeHttp, type NodeIncomingMessage, type NodeServerResponse } from "./node/builtins";
import { STUDIO_CONTROL_VERSION, type StudioRouter } from "./router";

export const HTTP_DEFAULT_PORT = 18790;
export const HTTP_DEFAULT_MAX_BODY = 1024 * 1024;
export const HTTP_MIN_TOKEN_CHARS = 32;

export interface StudioHttpOptions {
  enabled: boolean;
  host?: string;
  port: number;
  token: string;
  maxBodyBytes?: number;
}

export class HttpGuardError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "HttpGuardError";
    this.code = code;
  }
}

/** Throws unless the endpoint may start with these options. */
export function assertHttpAllowed(opts: StudioHttpOptions): void {
  if (opts.enabled !== true) throw new HttpGuardError("HTTP_DISABLED", "the HTTP endpoint is off by default: start with --enable or AILEXSI_STUDIO_HTTP=1");
  const host = opts.host ?? "127.0.0.1";
  if (host !== "127.0.0.1") throw new HttpGuardError("HTTP_HOST_REFUSED", "the HTTP endpoint only binds 127.0.0.1");
  if (!Number.isInteger(opts.port) || opts.port < 0 || opts.port > 65535) throw new HttpGuardError("HTTP_BAD_PORT", "port must be 0..65535");
  // eslint-disable-next-line no-control-regex
  if (typeof opts.token !== "string" || opts.token.length < HTTP_MIN_TOKEN_CHARS || /[\s\u0000-\u001f\u007f]/.test(opts.token)) {
    throw new HttpGuardError("HTTP_BAD_TOKEN", "token must be at least " + HTTP_MIN_TOKEN_CHARS + " characters without whitespace");
  }
  const max = opts.maxBodyBytes ?? HTTP_DEFAULT_MAX_BODY;
  if (!Number.isInteger(max) || max < 1024 || max > 64 * 1024 * 1024) throw new HttpGuardError("HTTP_BAD_LIMIT", "maxBodyBytes must be 1 KiB..64 MiB");
}

/** Constant time Bearer check (length independent: both sides are hashed first). */
export function bearerMatches(crypto: NodeCrypto, expected: string, header: string | string[] | undefined): boolean {
  if (typeof header !== "string") return false;
  const m = /^Bearer ([^\s]{1,4096})$/.exec(header);
  const given = m ? m[1]! : "";
  const a = crypto.createHash("sha256").update(expected).digest();
  const b = crypto.createHash("sha256").update(given).digest();
  return crypto.timingSafeEqual(a, b) && m !== null;
}

function isLoopbackAddress(addr: string | undefined): boolean {
  return addr === "127.0.0.1" || addr === "::1" || addr === "::ffff:127.0.0.1";
}

export interface RunningStudioHttp {
  port: number;
  close(): Promise<void>;
}

export async function startStudioHttpServer(router: StudioRouter, opts: StudioHttpOptions): Promise<RunningStudioHttp> {
  assertHttpAllowed(opts);
  const http = nodeBuiltin<NodeHttp>("node:http");
  const crypto = nodeBuiltin<NodeCrypto>("node:crypto");
  const maxBody = opts.maxBodyBytes ?? HTTP_DEFAULT_MAX_BODY;
  let boundPort = opts.port;

  const send = (req: NodeIncomingMessage, res: NodeServerResponse, status: number, body: unknown, extra: Record<string, string> = {}) => {
    if (res.headersSent) return;
    const text = JSON.stringify(body);
    res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", ...extra });
    res.end(text);
    req.resume();
  };

  const server = http.createServer((req, res) => {
    try {
      if (!isLoopbackAddress(req.socket.remoteAddress)) return send(req, res, 403, { error: "forbidden" });
      const hostHeader = typeof req.headers.host === "string" ? req.headers.host.toLowerCase() : "";
      if (hostHeader !== "127.0.0.1:" + boundPort && hostHeader !== "localhost:" + boundPort) return send(req, res, 403, { error: "bad host header" });
      if (req.headers.origin !== undefined) return send(req, res, 403, { error: "cross origin requests are not allowed" });
      const url = new URL(req.url ?? "/", "http://127.0.0.1:" + boundPort);
      if (req.method === "OPTIONS") return send(req, res, 405, { error: "method not allowed" });
      if (req.method === "GET" && url.pathname === "/health") return send(req, res, 200, { ok: true, service: "ailexsi-resonance-studio", version: STUDIO_CONTROL_VERSION });
      if (!bearerMatches(crypto, opts.token, req.headers.authorization)) return send(req, res, 401, { error: "unauthorized" }, { "www-authenticate": "Bearer" });
      if (req.method === "GET" && url.pathname === "/schemas") return send(req, res, 200, router.schemaDocument());
      if (url.pathname !== "/rpc") return send(req, res, 404, { error: "not found" });
      if (req.method !== "POST") return send(req, res, 405, { error: "method not allowed" });
      const type = typeof req.headers["content-type"] === "string" ? (req.headers["content-type"] as string).toLowerCase() : "";
      if (!type.startsWith("application/json")) return send(req, res, 415, { error: "content-type must be application/json" });
      const declared = Number(req.headers["content-length"] ?? "");
      if (Number.isFinite(declared) && declared > maxBody) return send(req, res, 413, { error: "body too large" }, { connection: "close" });
      const chunks: Uint8Array[] = [];
      let total = 0;
      let tooLarge = false;
      req.on("data", (c) => {
        if (tooLarge) return;
        total += c.byteLength;
        if (total > maxBody) {
          tooLarge = true;
          send(req, res, 413, { error: "body too large" }, { connection: "close" });
          return;
        }
        chunks.push(c);
      });
      req.on("error", () => send(req, res, 400, { error: "bad request" }));
      req.on("end", () => {
        if (tooLarge) return;
        const all = new Uint8Array(total);
        let off = 0;
        for (const c of chunks) {
          all.set(c, off);
          off += c.byteLength;
        }
        let msg: unknown;
        try {
          msg = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(all));
        } catch {
          return send(req, res, 200, rpcError(null, RPC_PARSE_ERROR, "Parse error"));
        }
        void dispatchCommandRpc(router, msg).then(
          (r) => (r ? send(req, res, 200, r) : (res.writeHead(204), res.end())),
          () => send(req, res, 500, { error: "internal error" }),
        );
      });
    } catch {
      send(req, res, 500, { error: "internal error" });
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.on("error", reject);
    server.listen(opts.port, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  boundPort = typeof addr === "object" && addr ? addr.port : opts.port;
  return {
    port: boundPort,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}
