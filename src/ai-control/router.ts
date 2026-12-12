/**
 * AI Studio Control: the ONE command router behind every transport (CLI, MCP stdio, HTTP JSON-RPC).
 *
 * Every call: name lookup -> strict JSON Schema validation of the arguments -> command (paths go through the
 * path policy inside the command) -> JSON result or typed error. Calls are serialized (one at a time), because
 * all commands share one in memory studio state (session with its single withHistory undo path, analysis,
 * director plan). Nothing here touches the Frame Engine, the decoder or the exporter directly.
 */
import type { Session } from "../app/session";
import type { AutoCutOptions } from "../ai-video/autoCutPlanner";
import type { StemBeatSlicerResult } from "../ai-video/stemBeatSlicer";
import type { StemSectionsResult } from "../ai-video/stemSections";
import type { DirectorRecipe } from "./directorProvider";
import { StudioError, toErrorJson, type StudioErrorJson } from "./errors";
import type { StudioHost } from "./host";
import type { PathPolicy } from "./paths";
import { formatIssues, validateSchema, type JsonSchema } from "./schema";

export const STUDIO_CONTROL_VERSION = "ai-studio-control-1.0.0";

export interface AnalysisState {
  songPath: string;
  profileId: string;
  result: StemBeatSlicerResult;
  sections: StemSectionsResult;
}

export interface DirectorState {
  used: "ai" | "deterministic";
  options: Partial<AutoCutOptions>;
  prompts: { sectionIndex: number; prompt: string }[];
  recipe: DirectorRecipe | null;
  planHash: string;
}

export interface StudioState {
  session: Session | null;
  projectPath: string | null;
  /** Export / planner frame rate. The project model (schemaVersion 5) has no fps field. */
  fps: number;
  songPath: string | null;
  analysis: AnalysisState | null;
  director: DirectorState | null;
}

export function createStudioState(): StudioState {
  return { session: null, projectPath: null, fps: 30, songPath: null, analysis: null, director: null };
}

export interface CommandContext {
  readonly host: StudioHost;
  readonly policy: PathPolicy;
  readonly state: StudioState;
  /** Nested call through the same validation (used by pipeline.run_music_video). */
  call(name: string, args: unknown): Promise<unknown>;
}

export interface CommandDef {
  name: string;
  title: string;
  description: string;
  inputSchema: JsonSchema;
  run(ctx: CommandContext, args: Record<string, unknown>): Promise<unknown>;
}

export type CallResult = { ok: true; result: unknown } | { ok: false; error: StudioErrorJson };

export interface ToolInfo {
  name: string;
  /** MCP safe name (dots become underscores): project_create. */
  mcpName: string;
  title: string;
  description: string;
  inputSchema: JsonSchema;
}

export interface SchemaDocument {
  $schema: string;
  title: string;
  version: string;
  schemaVersion: 5;
  commands: ToolInfo[];
}

export function mcpNameOf(name: string): string {
  return name.replace(/\./g, "_");
}

export interface StudioRouter {
  readonly state: StudioState;
  list(): ToolInfo[];
  schemaDocument(): SchemaDocument;
  /** Accepts the dotted name or the MCP name. */
  resolveName(name: string): string | null;
  call(name: string, args: unknown): Promise<CallResult>;
}

export function buildSchemaDocument(commands: readonly CommandDef[]): SchemaDocument {
  return {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    title: "AILEXSI Resonance Studio V6.0 AI Studio Control commands",
    version: STUDIO_CONTROL_VERSION,
    schemaVersion: 5,
    commands: commands.map((c) => ({ name: c.name, mcpName: mcpNameOf(c.name), title: c.title, description: c.description, inputSchema: c.inputSchema })),
  };
}

export function createStudioRouter(opts: { host: StudioHost; policy: PathPolicy; commands: readonly CommandDef[]; state?: StudioState }): StudioRouter {
  const byName = new Map<string, CommandDef>();
  for (const c of opts.commands) {
    if (byName.has(c.name)) throw new Error("duplicate command " + c.name);
    byName.set(c.name, c);
    byName.set(mcpNameOf(c.name), c);
  }
  const state = opts.state ?? createStudioState();
  let queue: Promise<unknown> = Promise.resolve();
  let depth = 0;

  const runOne = async (name: string, args: unknown): Promise<unknown> => {
    const def = typeof name === "string" ? byName.get(name) : undefined;
    if (!def) throw new StudioError("UNKNOWN_COMMAND", "unknown command " + String(name).slice(0, 80));
    const a = args === undefined || args === null ? {} : args;
    const issues = validateSchema(def.inputSchema, a);
    if (issues.length > 0) throw new StudioError("INVALID_ARGS", def.name + ": " + formatIssues(issues), { issues: issues.slice(0, 20) });
    return def.run(ctx, a as Record<string, unknown>);
  };
  const ctx: CommandContext = {
    host: opts.host,
    policy: opts.policy,
    state,
    call: async (name, args) => {
      if (depth > 4) throw new StudioError("INTERNAL", "nested call depth exceeded");
      depth++;
      try {
        return await runOne(name, args);
      } finally {
        depth--;
      }
    },
  };

  return {
    state,
    list: () => buildSchemaDocument(opts.commands).commands,
    schemaDocument: () => buildSchemaDocument(opts.commands),
    resolveName: (name) => (typeof name === "string" ? byName.get(name)?.name ?? null : null),
    call(name, args) {
      const next = queue.then(async (): Promise<CallResult> => {
        try {
          return { ok: true, result: await runOne(name, args) };
        } catch (e) {
          return { ok: false, error: toErrorJson(e) };
        }
      });
      queue = next.catch(() => undefined);
      return next;
    },
  };
}
