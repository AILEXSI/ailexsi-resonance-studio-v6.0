/** Small child process helpers (ffmpeg / ffprobe) for the Node host. No shell is ever used. */
import { nodeBuiltin, type NodeChildProcess } from "./builtins";

export interface RunResult {
  code: number | null;
  stdout: Uint8Array;
  stderr: string;
}

export function runProcess(cmd: string, args: readonly string[], opts: { maxStdoutBytes?: number; timeoutMs?: number } = {}): Promise<RunResult> {
  const cp = nodeBuiltin<NodeChildProcess>("node:child_process");
  const max = opts.maxStdoutBytes ?? 64 * 1024 * 1024;
  return new Promise((resolve, reject) => {
    const child = cp.spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
    const chunks: Uint8Array[] = [];
    let total = 0;
    let err = "";
    let killed = false;
    const timer = opts.timeoutMs ? setTimeout(() => {
      killed = true;
      child.kill("SIGKILL");
    }, opts.timeoutMs) : null;
    child.stdout?.on("data", (c) => {
      total += c.byteLength;
      if (total > max) {
        killed = true;
        child.kill("SIGKILL");
        return;
      }
      chunks.push(c);
    });
    child.stderr?.on("data", (c) => {
      if (err.length < 64 * 1024) err += new TextDecoder().decode(c);
    });
    child.on("error", (e) => {
      if (timer) clearTimeout(timer);
      reject(e);
    });
    child.on("close", (code) => {
      if (timer) clearTimeout(timer);
      if (killed) return reject(new Error(cmd + " was stopped (output cap or timeout)"));
      const out = new Uint8Array(total);
      let off = 0;
      for (const c of chunks) {
        out.set(c, off);
        off += c.byteLength;
      }
      resolve({ code, stdout: out, stderr: err });
    });
  });
}

export async function runOk(cmd: string, args: readonly string[], opts: { maxStdoutBytes?: number; timeoutMs?: number } = {}): Promise<Uint8Array> {
  const r = await runProcess(cmd, args, opts);
  if (r.code !== 0) throw new Error(cmd + " failed: " + r.stderr.slice(-400));
  return r.stdout;
}
