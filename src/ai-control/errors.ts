/** Typed errors of the AI Studio Control layer. Messages never contain secrets. */

export type StudioErrorCode =
  | "UNKNOWN_COMMAND"
  | "INVALID_ARGS"
  | "PATH_REJECTED"
  | "NOT_FOUND"
  | "ALREADY_EXISTS"
  | "NO_PROJECT"
  | "NO_ANALYSIS"
  | "NO_SONG"
  | "UNSUPPORTED_MEDIA"
  | "PROBE_FAILED"
  | "ANALYSIS_FAILED"
  | "PLAN_FAILED"
  | "AUTOCUT_FAILED"
  | "EDIT_FAILED"
  | "PROJECT_FORMAT"
  | "RENDER_FAILED"
  | "VERIFY_FAILED"
  | "IO_ERROR"
  | "INTERNAL";

export class StudioError extends Error {
  readonly code: StudioErrorCode | string;
  readonly details: Record<string, unknown> | undefined;
  constructor(code: StudioErrorCode | string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = "StudioError";
    this.code = code;
    this.details = details;
  }
}

export interface StudioErrorJson {
  code: string;
  message: string;
  details?: Record<string, unknown>;
}

export function toErrorJson(e: unknown): StudioErrorJson {
  if (e instanceof StudioError) return e.details ? { code: e.code, message: e.message, details: e.details } : { code: e.code, message: e.message };
  const message = e instanceof Error ? e.message : String(e);
  return { code: "INTERNAL", message: message.slice(0, 500) };
}
