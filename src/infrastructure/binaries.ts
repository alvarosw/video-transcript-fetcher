import { access, constants } from "node:fs/promises";
import { TranscriptError } from "../domain/errors.js";

/** Memoized results keyed by the configured path ("" = not configured). */
const cache = new Map<string, Promise<string>>();

const isExecutable = async (path: string): Promise<boolean> => {
  try {
    await access(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

/** Binary bundled by the `ffmpeg-static` package, or null when unavailable on this platform. */
const bundledFfmpeg = async (): Promise<string | null> => {
  try {
    const mod = await import("ffmpeg-static");
    const candidate: unknown = mod.default;
    if (typeof candidate === "string" && (await isExecutable(candidate))) return candidate;
    return null;
  } catch {
    return null;
  }
};

const resolveUncached = async (configured: string | undefined): Promise<string> => {
  if (configured) {
    if (!(await isExecutable(configured))) {
      throw new TranscriptError(
        "DEPENDENCY_MISSING",
        `Configured ffmpeg path does not exist or is not executable: ${configured}`,
      );
    }
    return configured;
  }
  const bundled = await bundledFfmpeg();
  if (bundled) return bundled;
  // Last resort: rely on ffmpeg being on PATH (spawn reports ENOENT if it is not).
  return "ffmpeg";
};

/**
 * Resolve the ffmpeg executable: configured path (must exist) > ffmpeg-static bundled
 * binary (if present on disk) > "ffmpeg" from PATH. Memoized per configured value.
 */
export const resolveFfmpegPath = async (configured?: string): Promise<string> => {
  const trimmed = configured?.trim() || undefined;
  const key = trimmed ?? "";
  let pending = cache.get(key);
  if (!pending) {
    pending = resolveUncached(trimmed);
    cache.set(key, pending);
    // Do not memoize failures: a later call (after fixing config/install) may succeed.
    pending.catch(() => cache.delete(key));
  }
  return pending;
};
