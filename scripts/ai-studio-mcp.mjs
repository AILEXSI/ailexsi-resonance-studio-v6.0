#!/usr/bin/env node
/**
 * AI Studio Control: local MCP server over stdio (newline delimited JSON-RPC 2.0).
 * Register in any MCP client as command "node", args ["<repo>/scripts/ai-studio-mcp.mjs", "--root", "<allowed dir>"].
 * stdout carries only protocol messages; diagnostics go to stderr.
 */
import { loadStudioEntry } from "./ai-studio-load.mjs";

const { mod, options } = await loadStudioEntry();
await mod.mcpMain(options, process.argv.slice(2));
