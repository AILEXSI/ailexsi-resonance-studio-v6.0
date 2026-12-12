/**
 * Headless CLI over the command router: JSON in, JSON out.
 *
 *   --list-tools                 tool names + descriptions
 *   --schemas                    full machine readable schema document (same as docs/ai/studio-control-schemas.json)
 *   --cmd <name> --args '<json>' one command
 *   --input <file.json>          {"cmd":..,"args":..} or {"calls":[...]} or [...]
 *   (stdin)                      same JSON as --input when neither --cmd nor --input is given
 *   --root <dir>                 allowed root (repeatable; default AILEXSI_STUDIO_ROOTS or the current directory)
 *   --pretty                     indented JSON
 * Exit codes: 0 ok, 1 command failed, 2 usage or invalid JSON input.
 */
import type { CallResult, StudioRouter } from "./router";

export interface CliIo {
  stdout(s: string): void;
  stderr(s: string): void;
  readStdin(): Promise<string>;
  readFile(p: string): Promise<string>;
}

export interface CliOptions {
  roots: string[];
  pretty: boolean;
  mode: "list" | "schemas" | "cmd" | "input" | "stdin" | "help";
  cmd?: string;
  args?: string;
  input?: string;
}

export const CLI_USAGE =
  "usage: node scripts/ai-studio-cli.mjs [--root DIR]... (--list-tools | --schemas | --cmd NAME [--args JSON] | --input FILE | < request.json) [--pretty]";

export function parseCliArgs(argv: readonly string[]): CliOptions | { error: string } {
  const o: CliOptions = { roots: [], pretty: false, mode: "stdin" };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    const val = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(a + " needs a value");
      return v;
    };
    try {
      if (a === "--list-tools") o.mode = "list";
      else if (a === "--schemas") o.mode = "schemas";
      else if (a === "--help" || a === "-h") o.mode = "help";
      else if (a === "--pretty") o.pretty = true;
      else if (a === "--root") o.roots.push(val());
      else if (a === "--cmd") {
        o.mode = "cmd";
        o.cmd = val();
      } else if (a === "--args") o.args = val();
      else if (a === "--input") {
        o.mode = "input";
        o.input = val();
      } else return { error: "unknown argument " + a.slice(0, 40) };
    } catch (e) {
      return { error: e instanceof Error ? e.message : String(e) };
    }
  }
  return o;
}

interface CallSpec {
  cmd: string;
  args?: unknown;
}

function toCalls(data: unknown): CallSpec[] | null {
  const one = (x: unknown): CallSpec | null => {
    if (!x || typeof x !== "object" || Array.isArray(x)) return null;
    const o = x as Record<string, unknown>;
    if (typeof o.cmd !== "string") return null;
    return { cmd: o.cmd, args: o.args ?? {} };
  };
  if (Array.isArray(data)) {
    const list = data.map(one);
    return list.every((x) => x !== null) && list.length > 0 && list.length <= 100 ? (list as CallSpec[]) : null;
  }
  if (data && typeof data === "object" && Array.isArray((data as { calls?: unknown }).calls)) return toCalls((data as { calls: unknown }).calls);
  const single = one(data);
  return single ? [single] : null;
}

export async function runCli(argv: readonly string[], io: CliIo, makeRouter: (roots: string[]) => Promise<StudioRouter>): Promise<number> {
  const parsed = parseCliArgs(argv);
  const out = (v: unknown, pretty: boolean) => io.stdout(JSON.stringify(v, null, pretty ? 2 : undefined) + "\n");
  if ("error" in parsed) {
    out({ ok: false, error: { code: "USAGE", message: parsed.error } }, false);
    io.stderr(CLI_USAGE + "\n");
    return 2;
  }
  if (parsed.mode === "help") {
    io.stdout(CLI_USAGE + "\n");
    return 0;
  }
  let router: StudioRouter;
  try {
    router = await makeRouter(parsed.roots);
  } catch (e) {
    out({ ok: false, error: { code: "CONFIG", message: e instanceof Error ? e.message : String(e) } }, parsed.pretty);
    return 2;
  }
  if (parsed.mode === "list") {
    out({ ok: true, tools: router.list().map((t) => ({ name: t.name, mcpName: t.mcpName, title: t.title, description: t.description })) }, parsed.pretty);
    return 0;
  }
  if (parsed.mode === "schemas") {
    out(router.schemaDocument(), true);
    return 0;
  }
  let calls: CallSpec[] | null;
  try {
    if (parsed.mode === "cmd") {
      calls = [{ cmd: parsed.cmd!, args: parsed.args === undefined ? {} : JSON.parse(parsed.args) }];
    } else {
      const text = parsed.mode === "input" ? await io.readFile(parsed.input!) : await io.readStdin();
      calls = toCalls(JSON.parse(text));
    }
  } catch {
    out({ ok: false, error: { code: "INVALID_JSON", message: "input is not valid JSON" } }, parsed.pretty);
    return 2;
  }
  if (!calls) {
    out({ ok: false, error: { code: "INVALID_INPUT", message: 'expected {"cmd":..,"args":..}, {"calls":[...]} or a non empty array (max 100)' } }, parsed.pretty);
    return 2;
  }
  const results: (CallResult & { cmd: string })[] = [];
  for (const c of calls) {
    const r = await router.call(c.cmd, c.args);
    results.push({ cmd: c.cmd, ...r });
    if (!r.ok) break;
  }
  const ok = results.every((r) => r.ok) && results.length === calls.length;
  if (calls.length === 1) out(results[0], parsed.pretty);
  else out({ ok, results }, parsed.pretty);
  return ok ? 0 : 1;
}
