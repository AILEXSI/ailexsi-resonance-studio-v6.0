/**
 * Strict path policy of the AI Studio Control layer.
 *
 * Every path that reaches a command is checked here first:
 *   - string, 1..4096 chars, no NUL and no control characters,
 *   - absolute, no ".." segment at all (rejected before normalization),
 *   - inside one of the allowed roots after normalization,
 *   - and inside an allowed root again after resolving symlinks (realpath of the file, or of the nearest
 *     existing parent for a file that is about to be written), so a symlink cannot escape,
 *   - writes never land inside a deny root (default: the git repository, so no MP4 or audio is written there),
 *   - optional extension allow list and file / directory expectation.
 */
import { StudioError } from "./errors";
import type { StudioHost } from "./host";

export const MAX_PATH_CHARS = 4096;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;

export interface PathPolicy {
  /** Normalized and realpath'd allowed roots. */
  roots: string[];
  /** Normalized and realpath'd roots where nothing may be written. */
  denyWriteRoots: string[];
}

export interface PathCheckOptions {
  access: "read" | "write";
  /** Read paths must exist (default true for read). */
  mustExist?: boolean;
  expect?: "file" | "dir";
  /** Lower case extensions with dot, e.g. [".mp3", ".wav"]. */
  exts?: readonly string[];
  /** Name of the argument, for messages. */
  label?: string;
}

function caseFold(host: StudioHost, p: string): string {
  return host.path.sep === "\\" ? p.toLowerCase() : p;
}

export function isInside(host: StudioHost, p: string, root: string): boolean {
  const a = caseFold(host, p);
  const b = caseFold(host, root);
  if (a === b) return true;
  const withSep = b.endsWith(host.path.sep) ? b : b + host.path.sep;
  return a.startsWith(withSep);
}

async function realOrSelf(host: StudioHost, p: string): Promise<string> {
  try {
    return await host.realpath(p);
  } catch {
    return p;
  }
}

/** Builds a policy from raw root strings (each must be absolute and free of control chars). */
export async function createPathPolicy(host: StudioHost, roots: readonly string[], denyWriteRoots: readonly string[] = []): Promise<PathPolicy> {
  const norm = async (list: readonly string[], what: string) => {
    const out: string[] = [];
    for (const raw of list) {
      if (typeof raw !== "string" || raw.length === 0 || raw.length > MAX_PATH_CHARS || CONTROL.test(raw) || !host.path.isAbsolute(raw)) {
        throw new StudioError("PATH_REJECTED", what + " must be absolute paths without control characters");
      }
      out.push(await realOrSelf(host, host.path.resolve(raw)));
    }
    return out;
  };
  const r = await norm(roots, "roots");
  if (r.length === 0) throw new StudioError("PATH_REJECTED", "at least one allowed root is required");
  return { roots: r, denyWriteRoots: await norm(denyWriteRoots, "denyWriteRoots") };
}

/** Returns the normalized absolute path or throws StudioError PATH_REJECTED / NOT_FOUND. */
export async function checkPath(host: StudioHost, policy: PathPolicy, raw: unknown, opts: PathCheckOptions): Promise<string> {
  const label = opts.label ?? "path";
  const reject = (why: string): never => {
    throw new StudioError("PATH_REJECTED", label + ": " + why);
  };
  if (typeof raw !== "string") return reject("must be a string");
  if (raw.length === 0 || raw.length > MAX_PATH_CHARS) return reject("length must be 1.." + MAX_PATH_CHARS);
  if (CONTROL.test(raw)) return reject("contains NUL or control characters");
  if (raw.split(/[\\/]+/).some((seg) => seg === "..")) return reject("must not contain '..' segments");
  if (!host.path.isAbsolute(raw)) return reject("must be an absolute path");
  const resolved = host.path.resolve(raw);
  if (!policy.roots.some((root) => isInside(host, resolved, root))) return reject("is outside the allowed roots");
  if (opts.exts && opts.exts.length > 0) {
    const ext = host.path.extname(resolved).toLowerCase();
    if (!opts.exts.includes(ext)) return reject("extension must be one of " + opts.exts.join(", "));
  }
  const st = await host.stat(resolved);
  const mustExist = opts.mustExist ?? opts.access === "read";
  if (!st && mustExist) throw new StudioError("NOT_FOUND", label + ": does not exist");
  // symlink escape: the real location must be inside an allowed root as well
  let real: string;
  if (st) {
    real = await realOrSelf(host, resolved);
  } else {
    let parent = host.path.dirname(resolved);
    let guard = 0;
    while (!(await host.stat(parent)) && guard++ < 256) {
      const up = host.path.dirname(parent);
      if (up === parent) break;
      parent = up;
    }
    const realParent = await realOrSelf(host, parent);
    real = host.path.join(realParent, resolved.slice(parent.length));
  }
  if (!policy.roots.some((root) => isInside(host, real, root))) return reject("resolves (symlink) outside the allowed roots");
  if (opts.access === "write") {
    for (const deny of policy.denyWriteRoots) {
      if (isInside(host, resolved, deny) || isInside(host, real, deny)) return reject("writing inside a protected directory (repository) is not allowed");
    }
  }
  if (st && opts.expect === "file" && !st.isFile) return reject("is not a regular file");
  if (st && opts.expect === "dir" && !st.isDirectory) return reject("is not a directory");
  return resolved;
}
