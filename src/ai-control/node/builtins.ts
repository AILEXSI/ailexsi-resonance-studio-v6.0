/**
 * Node builtins for the Node host of the AI Studio Control layer, loaded at runtime through
 * process.getBuiltinModule (Node >= 22.3). The repo has no @types/node, so only the small surface used here
 * is typed locally. This module is never imported by the app (main.tsx), so nothing reaches the Tauri bundle.
 */

type GetBuiltin = (id: string) => unknown;

export function nodeBuiltin<T>(id: string): T {
  const p = (globalThis as { process?: { getBuiltinModule?: GetBuiltin } }).process;
  const m = p?.getBuiltinModule?.(id);
  if (!m) throw new Error("Node builtin " + id + " is not available (Node >= 22.3 required)");
  return m as T;
}

export interface NodeProcess {
  env: Record<string, string | undefined>;
  argv: string[];
  cwd(): string;
  exitCode?: number;
  stdout: { write(s: string): boolean };
  stderr: { write(s: string): boolean };
  stdin: { setEncoding(e: string): void; on(ev: "data", cb: (chunk: string) => void): void; on(ev: "end" | "close", cb: () => void): void; isTTY?: boolean };
  getuid?: () => number;
  platform: string;
}

export function nodeProcess(): NodeProcess {
  const p = (globalThis as { process?: NodeProcess }).process;
  if (!p) throw new Error("not running in Node");
  return p;
}

export interface NodeStats {
  isFile(): boolean;
  isDirectory(): boolean;
  size: number;
}

export interface NodeFsPromises {
  realpath(p: string): Promise<string>;
  stat(p: string): Promise<NodeStats>;
  readFile(p: string): Promise<Uint8Array>;
  readFile(p: string, enc: "utf8"): Promise<string>;
  writeFile(p: string, data: string | Uint8Array): Promise<void>;
  rename(a: string, b: string): Promise<void>;
  mkdir(p: string, o: { recursive: true }): Promise<unknown>;
  mkdtemp(prefix: string): Promise<string>;
  rm(p: string, o: { recursive?: boolean; force?: boolean }): Promise<void>;
  open(p: string, flags: string): Promise<{ read(b: Uint8Array, offset: number, length: number, position: number): Promise<{ bytesRead: number }>; close(): Promise<void> }>;
}

export interface NodeReadStream {
  on(ev: "data", cb: (c: Uint8Array) => void): NodeReadStream;
  on(ev: "end", cb: () => void): NodeReadStream;
  on(ev: "error", cb: (e: Error) => void): NodeReadStream;
  pipe(dest: unknown): unknown;
}

export interface NodeFs {
  promises: NodeFsPromises;
  createReadStream(p: string, o?: { start?: number; end?: number }): NodeReadStream;
  createWriteStream(p: string): { write(c: Uint8Array): boolean; end(cb?: () => void): void; destroy(): void; on(ev: "error", cb: (e: Error) => void): void };
  existsSync(p: string): boolean;
  statSync(p: string): NodeStats;
}

export interface NodeHash {
  update(d: Uint8Array | string): NodeHash;
  digest(enc: "hex"): string;
  digest(): Uint8Array;
}

export interface NodeCrypto {
  createHash(alg: "sha256"): NodeHash;
  timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean;
  randomBytes(n: number): { toString(enc: "hex" | "base64url"): string };
}

export interface NodeChild {
  stdout: { on(ev: "data", cb: (c: Uint8Array) => void): void } | null;
  stderr: { on(ev: "data", cb: (c: Uint8Array) => void): void } | null;
  on(ev: "close", cb: (code: number | null) => void): void;
  on(ev: "error", cb: (e: Error) => void): void;
  kill(sig?: string): boolean;
}

export interface NodeChildProcess {
  spawn(cmd: string, args: readonly string[], opts?: { stdio?: unknown; env?: Record<string, string | undefined> }): NodeChild;
}

export interface NodeIncomingMessage {
  method?: string;
  url?: string;
  headers: Record<string, string | string[] | undefined>;
  socket: { remoteAddress?: string };
  on(ev: "data", cb: (c: Uint8Array) => void): void;
  on(ev: "end", cb: () => void): void;
  on(ev: "error", cb: (e: Error) => void): void;
  resume(): void;
  destroy(): void;
}

export interface NodeServerResponse {
  headersSent: boolean;
  statusCode: number;
  setHeader(k: string, v: string): void;
  writeHead(status: number, headers?: Record<string, string>): void;
  end(body?: string | Uint8Array, cb?: () => void): void;
}

export interface NodeServer {
  listen(port: number, host: string, cb: () => void): void;
  close(cb?: () => void): void;
  address(): { port: number; address: string } | string | null;
  on(ev: "error", cb: (e: Error) => void): void;
  closeAllConnections?: () => void;
}

export interface NodeHttp {
  createServer(handler: (req: NodeIncomingMessage, res: NodeServerResponse) => void): NodeServer;
}

export interface NodePath {
  sep: string;
  resolve(...p: string[]): string;
  isAbsolute(p: string): boolean;
  dirname(p: string): string;
  basename(p: string, ext?: string): string;
  extname(p: string): string;
  join(...p: string[]): string;
}

export interface NodeOs {
  tmpdir(): string;
}
