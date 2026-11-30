import { access, chmod, mkdir, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isTranscriptError, TranscriptError } from "../../domain/errors.js";
import { type RunResult, runCommand } from "../../infrastructure/process.js";
import type { LoggerPort } from "../../ports/index.js";
import type { YtDlpClient, YtDlpDownloadResult, YtDlpInfo } from "./ytdlp-types.js";

export interface YtDlpOptions {
  /** config.binaries.ytDlpPath */
  binaryPath?: string;
  /** config.cacheDir; binary cached at <cacheDir>/bin/<asset>. */
  cacheDir: string;
  /** Passed as --ffmpeg-location when set. */
  ffmpegPath?: string;
  /** Passed as --cookies. */
  cookiesFile?: string;
  /** Passed as --cookies-from-browser. */
  cookiesFromBrowser?: string;
  logger: LoggerPort;
  /** Base delay between download retries (ms). Default 1500; tests use 0. */
  retryDelayMs?: number;
  /** Injectable for tests; defaults to globalThis.fetch. */
  fetch?: typeof fetch;
}

const RELEASE_BASE_URL = "https://github.com/yt-dlp/yt-dlp/releases/latest/download";

const INFO_TIMEOUT_MS = 2 * 60 * 1000;
const SUBTITLE_TIMEOUT_MS = 2 * 60 * 1000;
const DOWNLOAD_TIMEOUT_MS = 30 * 60 * 1000;
const DOWNLOAD_BINARY_TIMEOUT_MS = 5 * 60 * 1000;
const DOWNLOAD_ATTEMPTS = 3;
const RETRY_DELAY_MS = 1500;

/** Standalone release asset for the current platform, or null if unsupported. */
const releaseAsset = (): string | null => {
  switch (process.platform) {
    case "linux":
      if (process.arch === "x64") return "yt-dlp_linux";
      if (process.arch === "arm64") return "yt-dlp_linux_aarch64";
      return null;
    case "darwin":
      return "yt-dlp_macos";
    case "win32":
      return "yt-dlp.exe";
    default:
      return null;
  }
};

const exists = (path: string): Promise<boolean> =>
  access(path).then(
    () => true,
    () => false,
  );

const tail = (text: string, max = 2000): string =>
  text.length > max ? `…${text.slice(-max)}` : text;

const errorMessage = (err: unknown): string => (err instanceof Error ? err.message : String(err));

const AUTH_HINT =
  "Instagram and some YouTube videos need cookies. Set VTF_COOKIES_FILE (a Netscape cookies.txt) " +
  "or VTF_COOKIES_FROM_BROWSER (e.g. chrome, firefox).";

export class YtDlp implements YtDlpClient {
  private readonly fetchImpl: typeof fetch;
  private binaryPromise: Promise<string> | undefined;

  constructor(private readonly options: YtDlpOptions) {
    this.fetchImpl = options.fetch ?? globalThis.fetch;
  }

  /** Resolve the yt-dlp executable: configured path, PATH, cache, then download. Memoized. */
  ensureBinary(signal?: AbortSignal): Promise<string> {
    if (!this.binaryPromise) {
      this.binaryPromise = this.resolveBinary(signal).catch((err: unknown) => {
        // Allow a retry on the next call (e.g. after a transient network failure).
        this.binaryPromise = undefined;
        throw err;
      });
    }
    return this.binaryPromise;
  }

  async fetchInfo(url: string, signal?: AbortSignal): Promise<YtDlpInfo> {
    const result = await this.exec([...this.baseArgs(), "-J", "--skip-download", url], {
      signal,
      timeoutMs: INFO_TIMEOUT_MS,
    });
    try {
      return JSON.parse(result.stdout) as YtDlpInfo;
    } catch (err) {
      throw new TranscriptError("DOWNLOAD_FAILED", "yt-dlp returned invalid metadata JSON", {
        cause: err,
      });
    }
  }

  async downloadAudio(
    url: string,
    workDir: string,
    signal?: AbortSignal,
  ): Promise<YtDlpDownloadResult> {
    const args = [
      ...this.baseArgs(),
      "-f",
      "bestaudio/best",
      "-o",
      join(workDir, "audio.%(ext)s"),
      "--print-json",
      url,
    ];
    // YouTube intermittently answers 403 / 5xx on stream URLs; a fresh extraction
    // usually succeeds, so retry a couple of times before giving up.
    let result: Awaited<ReturnType<YtDlp["exec"]>> | undefined;
    for (let attempt = 1; ; attempt++) {
      try {
        result = await this.exec(args, { signal, timeoutMs: DOWNLOAD_TIMEOUT_MS });
        break;
      } catch (err) {
        if (attempt >= DOWNLOAD_ATTEMPTS || signal?.aborted || !isTransientDownloadError(err)) {
          throw err;
        }
        this.options.logger.warn("yt-dlp download failed, retrying", {
          attempt,
          error: err instanceof Error ? err.message : String(err),
        });
        await sleep((this.options.retryDelayMs ?? RETRY_DELAY_MS) * attempt, signal);
      }
    }

    const info = parseLastJsonLine(result.stdout);
    const path = await this.findOutput(workDir, "audio.", (name) => !isPartial(name));
    if (!path) {
      throw new TranscriptError("DOWNLOAD_FAILED", "yt-dlp finished but produced no audio file");
    }
    if (!info) {
      throw new TranscriptError("DOWNLOAD_FAILED", "yt-dlp did not print video metadata");
    }
    return { path, info };
  }

  async downloadSubtitle(
    url: string,
    workDir: string,
    lang: string,
    kind: "manual" | "auto",
    signal?: AbortSignal,
  ): Promise<string | null> {
    await this.exec(
      [
        ...this.baseArgs(),
        "--skip-download",
        kind === "auto" ? "--write-auto-subs" : "--write-subs",
        "--sub-langs",
        lang,
        "--sub-format",
        "json3/vtt/best",
        "-o",
        join(workDir, "subs.%(ext)s"),
        url,
      ],
      { signal, timeoutMs: SUBTITLE_TIMEOUT_MS },
    );

    return (
      (await this.findOutput(workDir, "subs.", (name) => name.endsWith(".json3"))) ??
      (await this.findOutput(workDir, "subs.", (name) => name.endsWith(".vtt")))
    );
  }

  /* ---------------------------------------------------------------- */

  private baseArgs(): string[] {
    const args = ["--no-warnings", "--no-playlist", "--no-progress"];
    const { cookiesFile, cookiesFromBrowser } = this.options;
    if (cookiesFile) args.push("--cookies", cookiesFile);
    if (cookiesFromBrowser) args.push("--cookies-from-browser", cookiesFromBrowser);
    if (this.options.ffmpegPath) args.push("--ffmpeg-location", this.options.ffmpegPath);
    return args;
  }

  /** Run yt-dlp; any failure (non-zero exit, spawn error, timeout) becomes DOWNLOAD_FAILED. */
  private async exec(
    args: readonly string[],
    opts: { signal?: AbortSignal; timeoutMs: number },
  ): Promise<RunResult> {
    const binary = await this.ensureBinary(opts.signal);
    let result: RunResult;
    try {
      result = await runCommand(binary, args, { signal: opts.signal, timeoutMs: opts.timeoutMs });
    } catch (err) {
      if (isTranscriptError(err) && (err.code === "ABORTED" || err.code === "DEPENDENCY_MISSING")) {
        throw err;
      }
      throw new TranscriptError("DOWNLOAD_FAILED", `yt-dlp failed: ${errorMessage(err)}`, {
        cause: err,
      });
    }
    if (result.exitCode !== 0) {
      const stderr = result.stderr.trim();
      const hint = /login|rate.?limit|cookies/i.test(stderr) ? ` Hint: ${AUTH_HINT}` : "";
      throw new TranscriptError(
        "DOWNLOAD_FAILED",
        `yt-dlp exited with code ${result.exitCode}: ${tail(stderr)}${hint}`,
      );
    }
    return result;
  }

  private async resolveBinary(signal?: AbortSignal): Promise<string> {
    // (a) explicitly configured path
    const configured = this.options.binaryPath;
    if (configured) {
      if (!(await exists(configured))) {
        throw new TranscriptError(
          "DEPENDENCY_MISSING",
          `yt-dlp binary not found at ${configured} (VTF_YTDLP_PATH).`,
        );
      }
      return configured;
    }

    // (b) yt-dlp on PATH
    try {
      const probe = await runCommand("yt-dlp", ["--version"], { signal, timeoutMs: 15_000 });
      if (probe.exitCode === 0) return "yt-dlp";
    } catch (err) {
      if (isTranscriptError(err) && err.code === "ABORTED") throw err;
      // Not on PATH (ENOENT) or unusable: fall through to the cached/downloaded binary.
    }

    const asset = releaseAsset();
    if (!asset) {
      throw new TranscriptError(
        "DEPENDENCY_MISSING",
        `yt-dlp is not installed and no standalone build exists for ${process.platform}/${process.arch}. ` +
          "Install yt-dlp or set VTF_YTDLP_PATH.",
      );
    }

    // (c) previously downloaded copy
    const binDir = join(this.options.cacheDir, "bin");
    const cached = join(binDir, asset);
    if (await exists(cached)) return cached;

    // (d) download the standalone binary
    return this.downloadBinary(asset, binDir, cached, signal);
  }

  private async downloadBinary(
    asset: string,
    binDir: string,
    target: string,
    signal?: AbortSignal,
  ): Promise<string> {
    this.options.logger.info("yt-dlp not found; downloading standalone binary", {
      asset,
      target,
    });
    const tempPath = join(binDir, `${asset}.${process.pid}.${Date.now()}.part`);
    try {
      await mkdir(binDir, { recursive: true });
      const response = await this.fetchImpl(`${RELEASE_BASE_URL}/${asset}`, {
        signal: withTimeout(signal, DOWNLOAD_BINARY_TIMEOUT_MS),
        redirect: "follow",
      });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status} ${response.statusText}`);
      }
      const bytes = Buffer.from(await response.arrayBuffer());
      await writeFile(tempPath, bytes);
      await chmod(tempPath, 0o755);
      await rename(tempPath, target);
      return target;
    } catch (err) {
      await removeQuietly(tempPath);
      if (isTranscriptError(err) && err.code === "ABORTED") throw err;
      throw new TranscriptError(
        "DEPENDENCY_MISSING",
        `Could not download yt-dlp (${errorMessage(err)}). Install yt-dlp manually or set VTF_YTDLP_PATH.`,
        { cause: err },
      );
    }
  }

  /** First file in `dir` whose name starts with `prefix` and passes `accept`. */
  private async findOutput(
    dir: string,
    prefix: string,
    accept: (name: string) => boolean,
  ): Promise<string | null> {
    const names = await readdir(dir);
    const match = names.sort().find((name) => name.startsWith(prefix) && accept(name));
    return match ? join(dir, match) : null;
  }
}

/** HTTP 403/429/5xx or network hiccups from YouTube are usually transient. */
const isTransientDownloadError = (err: unknown): boolean =>
  err instanceof TranscriptError &&
  err.code === "DOWNLOAD_FAILED" &&
  /HTTP Error (403|429|5\d\d)|timed out|Connection reset|Unable to download webpage/i.test(
    err.message,
  );

const sleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new TranscriptError("ABORTED", "Operation aborted"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new TranscriptError("ABORTED", "Operation aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });

const isPartial = (name: string): boolean =>
  name.endsWith(".part") || name.endsWith(".ytdl") || name.endsWith(".temp");

/** `--print-json` prints one JSON document per line; take the last parseable object. */
const parseLastJsonLine = (stdout: string): YtDlpInfo | null => {
  const lines = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith("{"));
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      return JSON.parse(lines[i] ?? "") as YtDlpInfo;
    } catch {
      // keep scanning
    }
  }
  return null;
};

/** Combine an optional caller signal with a timeout. */
const withTimeout = (signal: AbortSignal | undefined, ms: number): AbortSignal => {
  const timeout = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
};

const removeQuietly = async (path: string): Promise<void> => {
  try {
    await rm(path, { force: true });
  } catch {
    // best effort
  }
};
