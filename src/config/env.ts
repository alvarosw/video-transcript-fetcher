/**
 * Configuration is read ONLY from environment variables prefixed with `VTF_`
 * (Video Transcript Fetcher). A speech-to-text provider is enabled when its
 * API key variable is set; the local Whisper provider is enabled when its
 * optional dependency is installed (or forced with VTF_LOCAL_ENABLED).
 *
 * We deliberately do NOT read un-prefixed variables such as OPENAI_API_KEY,
 * so the server never spends money on a key the user set for something else.
 */

export const ENV_PREFIX = "VTF_";

export type LogLevel = "debug" | "info" | "warn" | "error" | "silent";

export interface NvidiaConfig {
  apiKey: string;
  /** Model alias from the NVIDIA catalog (see adapters/transcribers/nvidia/models.ts). */
  model?: string;
  /** Override the NVCF function id (for models not in the built-in catalog). */
  functionId?: string;
  /** gRPC endpoint, default grpc.nvcf.nvidia.com:443. */
  server: string;
}

export interface OpenAICompatibleConfig {
  apiKey: string;
  model?: string;
  baseUrl: string;
}

export interface LocalConfig {
  /** "auto" = enabled if @huggingface/transformers can be imported. */
  enabled: boolean | "auto";
  model: string;
  /** Where model weights are cached. Undefined = transformers.js default. */
  cacheDir?: string;
}

export interface AppConfig {
  /** Provider used when the caller does not pick one. Undefined = first available. */
  defaultProvider?: string;
  /** Preferred caption languages, in order. */
  captionLanguages: string[];
  providers: {
    nvidia?: NvidiaConfig;
    groq?: OpenAICompatibleConfig;
    openai?: OpenAICompatibleConfig;
    local: LocalConfig;
  };
  binaries: {
    ytDlpPath?: string;
    ffmpegPath?: string;
  };
  ytDlp: {
    cookiesFile?: string;
    cookiesFromBrowser?: string;
  };
  /** Base directory for temporary workspaces. Undefined = os.tmpdir(). */
  tmpDir?: string;
  /** Directory for cached binaries (yt-dlp). */
  cacheDir: string;
  /** Refuse to transcribe videos longer than this (seconds). 0 = unlimited. */
  maxDurationSeconds: number;
  logLevel: LogLevel;
}

type Env = Record<string, string | undefined>;

const read = (env: Env, name: string): string | undefined => {
  const value = env[`${ENV_PREFIX}${name}`]?.trim();
  return value ? value : undefined;
};

const readBoolOrAuto = (env: Env, name: string): boolean | "auto" => {
  const v = read(env, name)?.toLowerCase();
  if (v === undefined || v === "auto") return "auto";
  return ["1", "true", "yes", "on"].includes(v);
};

const readInt = (env: Env, name: string, fallback: number): number => {
  const v = read(env, name);
  if (v === undefined) return fallback;
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
};

const readList = (env: Env, name: string): string[] =>
  (read(env, name) ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

const LOG_LEVELS: readonly LogLevel[] = ["debug", "info", "warn", "error", "silent"];

const defaultCacheDir = (env: Env): string => {
  const home = env.HOME ?? env.USERPROFILE ?? ".";
  if (process.platform === "win32") {
    return `${env.LOCALAPPDATA ?? `${home}\\AppData\\Local`}\\video-transcript-fetcher`;
  }
  const xdg = env.XDG_CACHE_HOME ?? `${home}/.cache`;
  return `${xdg}/video-transcript-fetcher`;
};

export const loadConfig = (env: Env = process.env): AppConfig => {
  const nvidiaKey = read(env, "NVIDIA_API_KEY");
  const groqKey = read(env, "GROQ_API_KEY");
  const openaiKey = read(env, "OPENAI_API_KEY");
  const logLevel = read(env, "LOG_LEVEL")?.toLowerCase() as LogLevel | undefined;

  return {
    defaultProvider: read(env, "DEFAULT_PROVIDER")?.toLowerCase(),
    captionLanguages: readList(env, "CAPTION_LANGUAGES"),
    providers: {
      nvidia: nvidiaKey
        ? {
            apiKey: nvidiaKey,
            model: read(env, "NVIDIA_MODEL"),
            functionId: read(env, "NVIDIA_FUNCTION_ID"),
            server: read(env, "NVIDIA_SERVER") ?? "grpc.nvcf.nvidia.com:443",
          }
        : undefined,
      groq: groqKey
        ? {
            apiKey: groqKey,
            model: read(env, "GROQ_MODEL"),
            baseUrl: read(env, "GROQ_BASE_URL") ?? "https://api.groq.com/openai/v1",
          }
        : undefined,
      openai: openaiKey
        ? {
            apiKey: openaiKey,
            model: read(env, "OPENAI_MODEL"),
            baseUrl: read(env, "OPENAI_BASE_URL") ?? "https://api.openai.com/v1",
          }
        : undefined,
      local: {
        enabled: readBoolOrAuto(env, "LOCAL_ENABLED"),
        model: read(env, "LOCAL_MODEL") ?? "onnx-community/whisper-base",
        cacheDir: read(env, "LOCAL_CACHE_DIR"),
      },
    },
    binaries: {
      ytDlpPath: read(env, "YTDLP_PATH"),
      ffmpegPath: read(env, "FFMPEG_PATH"),
    },
    ytDlp: {
      cookiesFile: read(env, "COOKIES_FILE"),
      cookiesFromBrowser: read(env, "COOKIES_FROM_BROWSER"),
    },
    tmpDir: read(env, "TMP_DIR"),
    cacheDir: read(env, "CACHE_DIR") ?? defaultCacheDir(env),
    maxDurationSeconds: readInt(env, "MAX_DURATION_SECONDS", 4 * 60 * 60),
    logLevel: logLevel && LOG_LEVELS.includes(logLevel) ? logLevel : "info",
  };
};

/** Documented variables, used by `doctor`/`setup` and the README. */
export const ENV_DOCS: ReadonlyArray<{ name: string; description: string }> = [
  { name: "VTF_NVIDIA_API_KEY", description: "Enables the NVIDIA (build.nvidia.com) provider." },
  { name: "VTF_NVIDIA_MODEL", description: "NVIDIA model alias (default: whisper-large-v3)." },
  { name: "VTF_NVIDIA_FUNCTION_ID", description: "Override NVCF function id for custom models." },
  { name: "VTF_NVIDIA_SERVER", description: "gRPC endpoint (default grpc.nvcf.nvidia.com:443)." },
  { name: "VTF_GROQ_API_KEY", description: "Enables the Groq provider (Whisper, free tier)." },
  { name: "VTF_GROQ_MODEL", description: "Groq model (default: whisper-large-v3-turbo)." },
  { name: "VTF_OPENAI_API_KEY", description: "Enables the OpenAI provider." },
  { name: "VTF_OPENAI_MODEL", description: "OpenAI model (default: gpt-4o-mini-transcribe)." },
  { name: "VTF_OPENAI_BASE_URL", description: "Any OpenAI-compatible /audio/transcriptions API." },
  { name: "VTF_LOCAL_ENABLED", description: "auto | true | false — local Whisper provider." },
  { name: "VTF_LOCAL_MODEL", description: "Local model (default: onnx-community/whisper-base)." },
  { name: "VTF_LOCAL_CACHE_DIR", description: "Where local model weights are stored." },
  { name: "VTF_DEFAULT_PROVIDER", description: "Provider used when none is requested." },
  { name: "VTF_CAPTION_LANGUAGES", description: "Preferred caption languages, e.g. pt,en." },
  { name: "VTF_COOKIES_FILE", description: "Netscape cookies.txt for yt-dlp (Instagram)." },
  { name: "VTF_COOKIES_FROM_BROWSER", description: "Browser to read cookies from (yt-dlp)." },
  { name: "VTF_YTDLP_PATH", description: "Path to a yt-dlp binary (auto-downloaded if unset)." },
  { name: "VTF_FFMPEG_PATH", description: "Path to ffmpeg (bundled ffmpeg-static by default)." },
  {
    name: "VTF_MAX_DURATION_SECONDS",
    description: "Max video length to transcribe (0 = no limit).",
  },
  { name: "VTF_TMP_DIR", description: "Base directory for temporary files." },
  { name: "VTF_CACHE_DIR", description: "Cache directory for downloaded binaries." },
  { name: "VTF_LOG_LEVEL", description: "debug | info | warn | error | silent (stderr)." },
];
