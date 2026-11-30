import { spawn } from "node:child_process";
import { TranscriptError } from "../domain/errors.js";

export interface RunOptions {
  cwd?: string;
  signal?: AbortSignal;
  /** Kill the process after this many ms (0 = no timeout). */
  timeoutMs?: number;
  /** Collect stdout as a Buffer instead of a string (for binary PCM output). */
  binaryStdout?: boolean;
  env?: NodeJS.ProcessEnv;
}

export interface RunResult {
  exitCode: number;
  stdout: string;
  stdoutBuffer: Buffer;
  stderr: string;
}

/** Keep only the tail of long stderr output for error messages. */
const tail = (text: string, max = 2000): string =>
  text.length > max ? `…${text.slice(-max)}` : text;

/**
 * Run an external command without a shell (arguments are never interpolated),
 * honoring AbortSignal and an optional timeout. Never writes to our stdout.
 * Resolves with the exit code; callers decide whether non-zero is an error.
 */
export const runCommand = (
  command: string,
  args: readonly string[],
  options: RunOptions = {},
): Promise<RunResult> =>
  new Promise((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(new TranscriptError("ABORTED", "Operation aborted"));
      return;
    }
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let settled = false;
    let timer: NodeJS.Timeout | undefined;

    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      fn();
    };
    const onAbort = () => {
      child.kill("SIGKILL");
      finish(() => reject(new TranscriptError("ABORTED", "Operation aborted")));
    };

    options.signal?.addEventListener("abort", onAbort, { once: true });
    if (options.timeoutMs && options.timeoutMs > 0) {
      timer = setTimeout(() => {
        child.kill("SIGKILL");
        finish(() => reject(new Error(`${command} timed out after ${options.timeoutMs}ms`)));
      }, options.timeoutMs);
    }

    child.stdout.on("data", (d: Buffer) => out.push(d));
    child.stderr.on("data", (d: Buffer) => err.push(d));
    child.on("error", (e: NodeJS.ErrnoException) =>
      finish(() =>
        reject(
          e.code === "ENOENT"
            ? new TranscriptError("DEPENDENCY_MISSING", `Executable not found: ${command}`, {
                cause: e,
              })
            : e,
        ),
      ),
    );
    child.on("close", (code) =>
      finish(() => {
        const stdoutBuffer = Buffer.concat(out);
        resolve({
          exitCode: code ?? -1,
          stdoutBuffer,
          stdout: options.binaryStdout ? "" : stdoutBuffer.toString("utf8"),
          stderr: Buffer.concat(err).toString("utf8"),
        });
      }),
    );
  });

/** Like runCommand but rejects with `errorCode` when the exit code is non-zero. */
export const runOrThrow = async (
  command: string,
  args: readonly string[],
  errorCode: ConstructorParameters<typeof TranscriptError>[0],
  options: RunOptions = {},
): Promise<RunResult> => {
  const result = await runCommand(command, args, options);
  if (result.exitCode !== 0) {
    throw new TranscriptError(
      errorCode,
      `${command} exited with code ${result.exitCode}: ${tail(result.stderr.trim())}`,
    );
  }
  return result;
};
