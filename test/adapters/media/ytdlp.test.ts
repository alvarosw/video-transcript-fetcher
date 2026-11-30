import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../../src/infrastructure/process.js", () => ({
  runCommand: vi.fn(),
}));

import { YtDlp, type YtDlpOptions } from "../../../src/adapters/media/ytdlp.js";
import { TranscriptError } from "../../../src/domain/errors.js";
import { runCommand } from "../../../src/infrastructure/process.js";
import { silentLogger } from "../helpers.js";

const run = vi.mocked(runCommand);

const ok = (stdout = "", stderr = "") => ({
  exitCode: 0,
  stdout,
  stdoutBuffer: Buffer.from(stdout),
  stderr,
});
const fail = (stderr: string, exitCode = 1) => ({
  exitCode,
  stdout: "",
  stdoutBuffer: Buffer.alloc(0),
  stderr,
});

let tmp: string;
let cacheDir: string;

beforeEach(async () => {
  run.mockReset();
  tmp = await mkdtemp(join(tmpdir(), "vtf-ytdlp-"));
  cacheDir = join(tmp, "cache");
});
afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

/** A fake yt-dlp executable that exists on disk, configured explicitly. */
const withBinary = async (extra: Partial<YtDlpOptions> = {}) => {
  const bin = join(tmp, "yt-dlp-bin");
  await writeFile(bin, "#!/bin/sh\n", { mode: 0o755 });
  const client = new YtDlp({ binaryPath: bin, cacheDir, logger: silentLogger(), ...extra });
  return { client, bin };
};

const lastArgs = (): string[] => [...(run.mock.calls.at(-1)?.[1] ?? [])];

describe("base args", () => {
  it("includes defaults only", async () => {
    const { client, bin } = await withBinary();
    run.mockResolvedValue(ok("{}"));
    await client.fetchInfo("https://u");
    expect(run.mock.calls[0]?.[0]).toBe(bin);
    expect(lastArgs()).toEqual([
      "--no-warnings",
      "--no-playlist",
      "--no-progress",
      "-J",
      "--skip-download",
      "https://u",
    ]);
  });

  it("adds cookies, cookies-from-browser and ffmpeg-location", async () => {
    const { client } = await withBinary({
      cookiesFile: "/c/cookies.txt",
      cookiesFromBrowser: "firefox",
      ffmpegPath: "/opt/ffmpeg",
    });
    run.mockResolvedValue(ok("{}"));
    await client.fetchInfo("https://u");
    const args = lastArgs();
    expect(args).toContain("--cookies");
    expect(args[args.indexOf("--cookies") + 1]).toBe("/c/cookies.txt");
    expect(args[args.indexOf("--cookies-from-browser") + 1]).toBe("firefox");
    expect(args[args.indexOf("--ffmpeg-location") + 1]).toBe("/opt/ffmpeg");
  });
});

describe("fetchInfo", () => {
  it("parses JSON stdout", async () => {
    const { client } = await withBinary();
    run.mockResolvedValue(ok(JSON.stringify({ id: "abc", title: "T", duration: 3 })));
    await expect(client.fetchInfo("u")).resolves.toMatchObject({ id: "abc", title: "T" });
  });

  it("DOWNLOAD_FAILED on invalid JSON", async () => {
    const { client } = await withBinary();
    run.mockResolvedValue(ok("not json"));
    await expect(client.fetchInfo("u")).rejects.toMatchObject({ code: "DOWNLOAD_FAILED" });
  });

  it("adds the cookies hint for login-required stderr", async () => {
    const { client } = await withBinary();
    run.mockResolvedValue(fail("ERROR: Sign in: login required to view this"));
    const err = await client.fetchInfo("u").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TranscriptError);
    expect((err as TranscriptError).code).toBe("DOWNLOAD_FAILED");
    expect((err as TranscriptError).message).toContain("VTF_COOKIES_FILE");
    expect((err as TranscriptError).message).toContain("VTF_COOKIES_FROM_BROWSER");
  });

  it("hints on rate limit / cookies mentions but not on unrelated errors", async () => {
    const { client } = await withBinary();
    run.mockResolvedValueOnce(fail("rate-limit reached"));
    await expect(client.fetchInfo("u")).rejects.toThrow(/VTF_COOKIES_FILE/);
    run.mockResolvedValueOnce(fail("HTTP Error 404: Not Found", 2));
    const err = (await client.fetchInfo("u").catch((e: unknown) => e)) as Error;
    expect(err.message).toContain("code 2");
    expect(err.message).not.toContain("VTF_COOKIES_FILE");
  });

  it("wraps spawn failures as DOWNLOAD_FAILED but keeps ABORTED / DEPENDENCY_MISSING", async () => {
    const { client } = await withBinary();
    run.mockRejectedValueOnce(new Error("timed out"));
    await expect(client.fetchInfo("u")).rejects.toMatchObject({ code: "DOWNLOAD_FAILED" });
    run.mockRejectedValueOnce(new TranscriptError("ABORTED", "x"));
    await expect(client.fetchInfo("u")).rejects.toMatchObject({ code: "ABORTED" });
    run.mockRejectedValueOnce(new TranscriptError("DEPENDENCY_MISSING", "x"));
    await expect(client.fetchInfo("u")).rejects.toMatchObject({ code: "DEPENDENCY_MISSING" });
  });

  it("forwards the abort signal to runCommand", async () => {
    const { client } = await withBinary();
    run.mockResolvedValue(ok("{}"));
    const signal = new AbortController().signal;
    await client.fetchInfo("u", signal);
    expect(run.mock.calls[0]?.[2]).toMatchObject({ signal });
  });
});

describe("downloadAudio", () => {
  it("passes format/output args and picks the audio.* file, ignoring .part", async () => {
    const { client } = await withBinary();
    const work = join(tmp, "work");
    await mkdir(work);
    await writeFile(join(work, "audio.m4a.part"), "x");
    await writeFile(join(work, "audio.webm.ytdl"), "x");
    await writeFile(join(work, "audio.webm"), "real");
    await writeFile(join(work, "other.txt"), "x");
    run.mockResolvedValue(
      ok(
        `some noise\n${JSON.stringify({ id: "a", title: "first" })}\n${JSON.stringify({ id: "a", title: "last", duration: 4 })}\n`,
      ),
    );
    const res = await client.downloadAudio("https://u", work);
    expect(res.path).toBe(join(work, "audio.webm"));
    expect(res.info).toMatchObject({ title: "last", duration: 4 });
    const args = lastArgs();
    expect(args[args.indexOf("-f") + 1]).toBe("bestaudio/best");
    expect(args[args.indexOf("-o") + 1]).toBe(join(work, "audio.%(ext)s"));
    expect(args).toContain("--print-json");
    expect(args.at(-1)).toBe("https://u");
  });

  it("fails when only partial files exist", async () => {
    const { client } = await withBinary();
    const work = join(tmp, "work");
    await mkdir(work);
    await writeFile(join(work, "audio.m4a.part"), "x");
    run.mockResolvedValue(ok('{"id":"a"}'));
    await expect(client.downloadAudio("u", work)).rejects.toThrow(/no audio file/);
  });

  it("fails when metadata JSON is missing", async () => {
    const { client } = await withBinary();
    const work = join(tmp, "work");
    await mkdir(work);
    await writeFile(join(work, "audio.m4a"), "x");
    run.mockResolvedValue(ok("nothing"));
    await expect(client.downloadAudio("u", work)).rejects.toThrow(/metadata/);
  });

  it("retries transient HTTP 403 failures and then succeeds", async () => {
    const { client } = await withBinary({ retryDelayMs: 0 });
    const work = join(tmp, "work");
    await mkdir(work);
    await writeFile(join(work, "audio.webm"), "real");
    run
      .mockResolvedValueOnce(
        fail("ERROR: unable to download video data: HTTP Error 403: Forbidden"),
      )
      .mockResolvedValueOnce(ok('{"id":"a"}'));
    const promise = client.downloadAudio("u", work);
    await expect(promise).resolves.toMatchObject({ path: join(work, "audio.webm") });
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("gives up after 3 attempts on persistent 403", async () => {
    const { client } = await withBinary({ retryDelayMs: 0 });
    const work = join(tmp, "work");
    await mkdir(work);
    run.mockResolvedValue(fail("HTTP Error 403: Forbidden"));
    const promise = client.downloadAudio("u", work).catch((e: unknown) => e);
    expect(await promise).toMatchObject({ code: "DOWNLOAD_FAILED" });
    expect(run).toHaveBeenCalledTimes(3);
  });

  it("does not retry non-transient failures", async () => {
    const { client } = await withBinary();
    const work = join(tmp, "work");
    await mkdir(work);
    run.mockResolvedValue(fail("ERROR: Video unavailable. This video is private"));
    await expect(client.downloadAudio("u", work)).rejects.toMatchObject({
      code: "DOWNLOAD_FAILED",
    });
    expect(run).toHaveBeenCalledTimes(1);
  });
});

describe("downloadSubtitle", () => {
  const setup = async () => {
    const ctx = await withBinary();
    const work = join(tmp, "subs");
    await mkdir(work);
    return { ...ctx, work };
  };

  it("uses --write-subs for manual tracks", async () => {
    const { client, work } = await setup();
    run.mockResolvedValue(ok());
    await client.downloadSubtitle("u", work, "pt-BR", "manual");
    const args = lastArgs();
    expect(args).toContain("--write-subs");
    expect(args).not.toContain("--write-auto-subs");
    expect(args[args.indexOf("--sub-langs") + 1]).toBe("pt-BR");
    expect(args[args.indexOf("--sub-format") + 1]).toBe("json3/vtt/best");
    expect(args).toContain("--skip-download");
    expect(args[args.indexOf("-o") + 1]).toBe(join(work, "subs.%(ext)s"));
  });

  it("uses --write-auto-subs for auto tracks", async () => {
    const { client, work } = await setup();
    run.mockResolvedValue(ok());
    await client.downloadSubtitle("u", work, "en-orig", "auto");
    const args = lastArgs();
    expect(args).toContain("--write-auto-subs");
    expect(args).not.toContain("--write-subs");
  });

  it("prefers json3 over vtt and returns null when nothing is produced", async () => {
    const { client, work } = await setup();
    run.mockResolvedValue(ok());
    expect(await client.downloadSubtitle("u", work, "en", "manual")).toBeNull();
    await writeFile(join(work, "subs.en.vtt"), "WEBVTT");
    expect(await client.downloadSubtitle("u", work, "en", "manual")).toBe(
      join(work, "subs.en.vtt"),
    );
    await writeFile(join(work, "subs.en.json3"), "{}");
    expect(await client.downloadSubtitle("u", work, "en", "manual")).toBe(
      join(work, "subs.en.json3"),
    );
  });
});

describe("ensureBinary", () => {
  const fetchOk = (body = "BINARY") =>
    vi.fn(async () => new Response(body, { status: 200 })) as unknown as typeof fetch &
      ReturnType<typeof vi.fn>;

  it("configured path missing -> DEPENDENCY_MISSING (no PATH probe)", async () => {
    const client = new YtDlp({
      binaryPath: join(tmp, "nope"),
      cacheDir,
      logger: silentLogger(),
    });
    await expect(client.ensureBinary()).rejects.toMatchObject({ code: "DEPENDENCY_MISSING" });
    expect(run).not.toHaveBeenCalled();
  });

  it("configured path wins over PATH", async () => {
    const { client, bin } = await withBinary();
    expect(await client.ensureBinary()).toBe(bin);
    expect(run).not.toHaveBeenCalled();
  });

  it("uses yt-dlp from PATH when --version succeeds", async () => {
    run.mockResolvedValue(ok("2025.01.01"));
    const fetchFn = fetchOk();
    const client = new YtDlp({ cacheDir, logger: silentLogger(), fetch: fetchFn });
    expect(await client.ensureBinary()).toBe("yt-dlp");
    expect(run).toHaveBeenCalledWith("yt-dlp", ["--version"], expect.any(Object));
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("falls through when PATH probe exits non-zero or throws, using the cached binary", async () => {
    const asset = await cachedAsset();
    if (!asset) return;
    run.mockResolvedValueOnce(fail("boom"));
    const fetchFn = fetchOk();
    const client = new YtDlp({ cacheDir, logger: silentLogger(), fetch: fetchFn });
    expect(await client.ensureBinary()).toBe(asset);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  /** Pre-seed cacheDir/bin/<asset> for the running platform. Returns its path, or null if unsupported. */
  async function cachedAsset(): Promise<string | null> {
    const name = platformAsset();
    if (!name) return null;
    await mkdir(join(cacheDir, "bin"), { recursive: true });
    const p = join(cacheDir, "bin", name);
    await writeFile(p, "cached", { mode: 0o755 });
    return p;
  }

  const platformAsset = (): string | null => {
    if (process.platform === "linux")
      return process.arch === "x64"
        ? "yt-dlp_linux"
        : process.arch === "arm64"
          ? "yt-dlp_linux_aarch64"
          : null;
    if (process.platform === "darwin") return "yt-dlp_macos";
    if (process.platform === "win32") return "yt-dlp.exe";
    return null;
  };

  it("uses the cached binary when PATH has none (ENOENT)", async () => {
    const asset = await cachedAsset();
    if (!asset) return;
    run.mockRejectedValue(new TranscriptError("DEPENDENCY_MISSING", "ENOENT"));
    const fetchFn = fetchOk();
    const client = new YtDlp({ cacheDir, logger: silentLogger(), fetch: fetchFn });
    expect(await client.ensureBinary()).toBe(asset);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("downloads via injected fetch into cacheDir/bin, executable, and memoizes", async () => {
    const asset = platformAsset();
    if (!asset) return;
    run.mockRejectedValue(new TranscriptError("DEPENDENCY_MISSING", "ENOENT"));
    const fetchFn = fetchOk("FAKE-YTDLP");
    const client = new YtDlp({ cacheDir, logger: silentLogger(), fetch: fetchFn });
    const path = await client.ensureBinary();
    expect(path).toBe(join(cacheDir, "bin", asset));
    expect(await readFile(path, "utf8")).toBe("FAKE-YTDLP");
    if (process.platform !== "win32") expect((await stat(path)).mode & 0o111).not.toBe(0);
    expect((fetchFn as unknown as ReturnType<typeof vi.fn>).mock.calls[0]?.[0]).toBe(
      `https://github.com/yt-dlp/yt-dlp/releases/latest/download/${asset}`,
    );
    expect(await client.ensureBinary()).toBe(path);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("failed download -> DEPENDENCY_MISSING, no leftovers, and is retryable", async () => {
    const asset = platformAsset();
    if (!asset) return;
    run.mockRejectedValue(new TranscriptError("DEPENDENCY_MISSING", "ENOENT"));
    const fetchFn = vi
      .fn()
      .mockResolvedValueOnce(new Response("nope", { status: 503, statusText: "Unavailable" }))
      .mockResolvedValueOnce(new Response("GOOD", { status: 200 })) as unknown as typeof fetch;
    const client = new YtDlp({ cacheDir, logger: silentLogger(), fetch: fetchFn });

    const err = (await client.ensureBinary().catch((e: unknown) => e)) as TranscriptError;
    expect(err).toBeInstanceOf(TranscriptError);
    expect(err.code).toBe("DEPENDENCY_MISSING");
    expect(err.message).toContain("503");
    expect(err.message).toContain("VTF_YTDLP_PATH");

    const path = await client.ensureBinary();
    expect(await readFile(path, "utf8")).toBe("GOOD");
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it("network error in fetch -> DEPENDENCY_MISSING", async () => {
    if (!platformAsset()) return;
    run.mockRejectedValue(new TranscriptError("DEPENDENCY_MISSING", "ENOENT"));
    const fetchFn = vi.fn().mockRejectedValue(new Error("offline")) as unknown as typeof fetch;
    const client = new YtDlp({ cacheDir, logger: silentLogger(), fetch: fetchFn });
    await expect(client.ensureBinary()).rejects.toMatchObject({ code: "DEPENDENCY_MISSING" });
  });

  it("aborting the PATH probe propagates ABORTED", async () => {
    run.mockRejectedValue(new TranscriptError("ABORTED", "aborted"));
    const client = new YtDlp({ cacheDir, logger: silentLogger(), fetch: fetchOk() });
    await expect(client.ensureBinary()).rejects.toMatchObject({ code: "ABORTED" });
  });

  it("memoizes the successful result across concurrent calls", async () => {
    run.mockResolvedValue(ok("1"));
    const client = new YtDlp({ cacheDir, logger: silentLogger(), fetch: fetchOk() });
    const [a, b] = await Promise.all([client.ensureBinary(), client.ensureBinary()]);
    expect(a).toBe(b);
    expect(run).toHaveBeenCalledTimes(1);
  });
});
