#!/usr/bin/env node
/**
 * AI Studio Control: optional local HTTP JSON-RPC endpoint. OFF by default.
 *   AILEXSI_STUDIO_HTTP=1 AILEXSI_STUDIO_HTTP_TOKEN=<32+ chars> node scripts/ai-studio-http.mjs --root /abs/dir [--port 18790]
 *   node scripts/ai-studio-http.mjs --enable --root /abs/dir      (a random token is printed once on stderr)
 * Binds 127.0.0.1 only. GET /health, GET /schemas and POST /rpc (Bearer token).
 */
import { loadStudioEntry } from "./ai-studio-load.mjs";

const { mod, options } = await loadStudioEntry();
const server = await mod.httpMain(options, process.argv.slice(2));
if (server) {
  const stop = () => void server.close().then(() => process.exit(0));
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}
