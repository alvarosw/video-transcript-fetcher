import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { LoggerPort } from "../ports/index.js";
import { runOrThrow } from "./process.js";

/**
 * The local Whisper provider needs `@huggingface/transformers` (+ onnxruntime, a
 * few hundred MB). Instead of forcing it on every user, `setup` installs it on
 * demand into `<cacheDir>/local-runtime`. It is also picked up if the user
 * installed it next to this package.
 */

const PACKAGE = "@huggingface/transformers";
const VERSION_RANGE = "^4.3.2";

export const localRuntimeDir = (cacheDir: string): string => join(cacheDir, "local-runtime");

const shimPath = (cacheDir: string): string => join(localRuntimeDir(cacheDir), "entry.mjs");

const resolvableNextToUs = (): boolean => {
  try {
    createRequire(import.meta.url).resolve(PACKAGE);
    return true;
  } catch {
    return false;
  }
};

/** Cheap check (no heavy import): is the runtime installed somewhere we can load it from? */
export const isLocalRuntimeInstalled = (cacheDir: string): boolean =>
  resolvableNextToUs() ||
  (existsSync(shimPath(cacheDir)) &&
    existsSync(join(localRuntimeDir(cacheDir), "node_modules", ...PACKAGE.split("/"))));

/** Dynamically import transformers.js from wherever it is installed. */
export const loadTransformers = async (cacheDir: string): Promise<unknown> => {
  const bare: string = PACKAGE; // held in a variable so TypeScript does not resolve it
  try {
    return await import(bare);
  } catch {
    // fall through to the cache-installed runtime
  }
  const shim = shimPath(cacheDir);
  if (!existsSync(shim)) {
    throw new Error(`${PACKAGE} is not installed`);
  }
  return import(pathToFileURL(shim).href);
};

/** Install transformers.js into the cache dir with npm. */
export const installLocalRuntime = async (cacheDir: string, logger: LoggerPort): Promise<void> => {
  const dir = localRuntimeDir(cacheDir);
  await mkdir(dir, { recursive: true });
  if (!existsSync(join(dir, "package.json"))) {
    await writeFile(
      join(dir, "package.json"),
      `${JSON.stringify({ name: "vtf-local-runtime", private: true, type: "module" }, null, 2)}\n`,
    );
  }
  const npmArgs = [
    "install",
    "--no-audit",
    "--no-fund",
    "--loglevel=error",
    `${PACKAGE}@${VERSION_RANGE}`,
  ];
  logger.info(`Installing ${PACKAGE} into ${dir} (this can take a few minutes)…`);
  if (process.platform === "win32") {
    // npm is a .cmd shim on Windows; fixed arguments only, no user input.
    await runOrThrow("cmd.exe", ["/d", "/s", "/c", "npm", ...npmArgs], "DEPENDENCY_MISSING", {
      cwd: dir,
      timeoutMs: 20 * 60_000,
    });
  } else {
    await runOrThrow("npm", npmArgs, "DEPENDENCY_MISSING", { cwd: dir, timeoutMs: 20 * 60_000 });
  }
  await writeFile(shimPath(cacheDir), `export * from "${PACKAGE}";\n`);
};
