import { describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config/env.js";

describe("loadConfig", () => {
  it("has sane defaults with an empty env", () => {
    const c = loadConfig({ HOME: "/home/u" });
    expect(c.providers.nvidia).toBeUndefined();
    expect(c.providers.groq).toBeUndefined();
    expect(c.providers.openai).toBeUndefined();
    expect(c.providers.local).toEqual({
      enabled: "auto",
      model: "onnx-community/whisper-base",
      cacheDir: undefined,
    });
    expect(c.maxDurationSeconds).toBe(14400);
    expect(c.logLevel).toBe("info");
    expect(c.captionLanguages).toEqual([]);
    expect(c.defaultProvider).toBeUndefined();
  });

  it("enables providers from VTF_* keys with default endpoints", () => {
    const c = loadConfig({
      VTF_NVIDIA_API_KEY: "n",
      VTF_GROQ_API_KEY: "g",
      VTF_OPENAI_API_KEY: "o",
      VTF_GROQ_MODEL: "m",
    });
    expect(c.providers.nvidia).toMatchObject({ apiKey: "n", server: "grpc.nvcf.nvidia.com:443" });
    expect(c.providers.groq).toMatchObject({
      apiKey: "g",
      model: "m",
      baseUrl: "https://api.groq.com/openai/v1",
    });
    expect(c.providers.openai).toMatchObject({
      apiKey: "o",
      baseUrl: "https://api.openai.com/v1",
    });
  });

  it("honours overrides for server and base URLs", () => {
    const c = loadConfig({
      VTF_NVIDIA_API_KEY: "n",
      VTF_NVIDIA_SERVER: "x:1",
      VTF_NVIDIA_FUNCTION_ID: "fid",
      VTF_OPENAI_API_KEY: "o",
      VTF_OPENAI_BASE_URL: "http://localhost:9/v1",
    });
    expect(c.providers.nvidia).toMatchObject({ server: "x:1", functionId: "fid" });
    expect(c.providers.openai?.baseUrl).toBe("http://localhost:9/v1");
  });

  it("does NOT read un-prefixed provider keys", () => {
    const c = loadConfig({ OPENAI_API_KEY: "x", GROQ_API_KEY: "x", NVIDIA_API_KEY: "x" });
    expect(c.providers.openai).toBeUndefined();
    expect(c.providers.groq).toBeUndefined();
    expect(c.providers.nvidia).toBeUndefined();
  });

  it("ignores whitespace-only values", () => {
    const c = loadConfig({
      VTF_OPENAI_API_KEY: "   ",
      VTF_DEFAULT_PROVIDER: " \t",
      VTF_CACHE_DIR: " ",
      HOME: "/h",
    });
    expect(c.providers.openai).toBeUndefined();
    expect(c.defaultProvider).toBeUndefined();
    expect(c.cacheDir).toBe("/h/.cache/video-transcript-fetcher");
  });

  it("trims keys and lowercases default provider", () => {
    const c = loadConfig({ VTF_GROQ_API_KEY: "  k  ", VTF_DEFAULT_PROVIDER: " Groq " });
    expect(c.providers.groq?.apiKey).toBe("k");
    expect(c.defaultProvider).toBe("groq");
  });

  it.each([
    [undefined, "auto"],
    ["auto", "auto"],
    ["AUTO", "auto"],
    ["true", true],
    ["1", true],
    ["Yes", true],
    ["on", true],
    ["false", false],
    ["0", false],
    ["no", false],
    ["garbage", false],
  ])("VTF_LOCAL_ENABLED=%s -> %s", (value, expected) => {
    const env: Record<string, string> = {};
    if (value !== undefined) env.VTF_LOCAL_ENABLED = value;
    expect(loadConfig(env).providers.local.enabled).toBe(expected);
  });

  it("parses VTF_CAPTION_LANGUAGES", () => {
    expect(loadConfig({ VTF_CAPTION_LANGUAGES: " pt, en ,, en-US " }).captionLanguages).toEqual([
      "pt",
      "en",
      "en-US",
    ]);
  });

  it("falls back to info for invalid log level, accepts valid ones case-insensitively", () => {
    expect(loadConfig({ VTF_LOG_LEVEL: "loud" }).logLevel).toBe("info");
    expect(loadConfig({ VTF_LOG_LEVEL: "DEBUG" }).logLevel).toBe("debug");
    expect(loadConfig({ VTF_LOG_LEVEL: "silent" }).logLevel).toBe("silent");
  });

  it("parses max duration, falling back on invalid values", () => {
    expect(loadConfig({ VTF_MAX_DURATION_SECONDS: "120" }).maxDurationSeconds).toBe(120);
    expect(loadConfig({ VTF_MAX_DURATION_SECONDS: "0" }).maxDurationSeconds).toBe(0);
    expect(loadConfig({ VTF_MAX_DURATION_SECONDS: "abc" }).maxDurationSeconds).toBe(14400);
    expect(loadConfig({ VTF_MAX_DURATION_SECONDS: "-5" }).maxDurationSeconds).toBe(14400);
    expect(loadConfig({ VTF_MAX_DURATION_SECONDS: "  " }).maxDurationSeconds).toBe(14400);
  });

  it.skipIf(process.platform === "win32")("derives cacheDir from XDG_CACHE_HOME or HOME", () => {
    expect(loadConfig({ XDG_CACHE_HOME: "/x", HOME: "/h" }).cacheDir).toBe(
      "/x/video-transcript-fetcher",
    );
    expect(loadConfig({ HOME: "/h" }).cacheDir).toBe("/h/.cache/video-transcript-fetcher");
    expect(loadConfig({ HOME: "/h", VTF_CACHE_DIR: "/c" }).cacheDir).toBe("/c");
  });

  it("reads binaries, cookies, tmp dir and local settings", () => {
    const c = loadConfig({
      VTF_YTDLP_PATH: "/y",
      VTF_FFMPEG_PATH: "/f",
      VTF_COOKIES_FILE: "/c.txt",
      VTF_COOKIES_FROM_BROWSER: "firefox",
      VTF_TMP_DIR: "/tmp/z",
      VTF_LOCAL_MODEL: "m",
      VTF_LOCAL_CACHE_DIR: "/lc",
    });
    expect(c.binaries).toEqual({ ytDlpPath: "/y", ffmpegPath: "/f" });
    expect(c.ytDlp).toEqual({ cookiesFile: "/c.txt", cookiesFromBrowser: "firefox" });
    expect(c.tmpDir).toBe("/tmp/z");
    expect(c.providers.local).toMatchObject({ model: "m", cacheDir: "/lc" });
  });
});
