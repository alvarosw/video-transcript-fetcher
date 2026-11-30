/**
 * Composition root: the only place that knows concrete adapters. Builds the
 * application from an AppConfig (normally loaded from VTF_* env variables).
 */

import { join } from "node:path";
import { FfmpegAudioProcessor } from "./adapters/audio/ffmpeg.js";
import { YouTubeInnertubeCaptions } from "./adapters/captions/youtube-innertube.js";
import { YtDlpCaptions } from "./adapters/captions/ytdlp-captions.js";
import { InstagramSource } from "./adapters/media/instagram-source.js";
import { YouTubeSource } from "./adapters/media/youtube-source.js";
import { YtDlp } from "./adapters/media/ytdlp.js";
import { LocalWhisperTranscriber } from "./adapters/transcribers/local-whisper.js";
import {
  DEFAULT_NVIDIA_MODEL,
  NVIDIA_MODELS,
  NvidiaTranscriber,
} from "./adapters/transcribers/nvidia/index.js";
import {
  createGroqTranscriber,
  createOpenAITranscriber,
} from "./adapters/transcribers/openai-compatible.js";
import { TranscribeVideo } from "./application/transcribe-video.js";
import {
  type ProviderDescriptor,
  TranscriberRegistry,
} from "./application/transcriber-registry.js";
import { type AppConfig, loadConfig } from "./config/env.js";
import { isLocalRuntimeInstalled, loadTransformers } from "./infrastructure/local-runtime.js";
import { createStderrLogger } from "./infrastructure/logger.js";
import { TempWorkspace } from "./infrastructure/workspace.js";
import type { LoggerPort } from "./ports/index.js";

export interface Container {
  config: AppConfig;
  logger: LoggerPort;
  registry: TranscriberRegistry;
  transcribeVideo: TranscribeVideo;
  ytdlp: YtDlp;
  audio: FfmpegAudioProcessor;
}

const LOCAL_MODELS = [
  "onnx-community/whisper-tiny",
  "onnx-community/whisper-base",
  "onnx-community/whisper-small",
  "onnx-community/whisper-large-v3-turbo",
] as const;

export const buildProviderDescriptors = (
  config: AppConfig,
  logger: LoggerPort,
  audio: FfmpegAudioProcessor,
): ProviderDescriptor[] => {
  const { nvidia, groq, openai, local } = config.providers;
  const localAvailable =
    local.enabled === true ||
    (local.enabled === "auto" && isLocalRuntimeInstalled(config.cacheDir));

  return [
    {
      id: "nvidia",
      displayName: "NVIDIA (build.nvidia.com)",
      available: Boolean(nvidia),
      reason: nvidia ? undefined : "set VTF_NVIDIA_API_KEY (free key at build.nvidia.com)",
      free: true,
      defaultModel: nvidia?.model ?? DEFAULT_NVIDIA_MODEL,
      models: NVIDIA_MODELS.map((m) => m.id),
      create: () => {
        if (!nvidia) throw new Error("unreachable: nvidia not configured");
        return new NvidiaTranscriber(nvidia, logger);
      },
    },
    {
      id: "groq",
      displayName: "Groq",
      available: Boolean(groq),
      reason: groq ? undefined : "set VTF_GROQ_API_KEY (free tier at console.groq.com)",
      free: true,
      defaultModel: groq?.model ?? "whisper-large-v3-turbo",
      models: ["whisper-large-v3-turbo", "whisper-large-v3"],
      create: () => {
        if (!groq) throw new Error("unreachable: groq not configured");
        return createGroqTranscriber(groq, logger);
      },
    },
    {
      id: "openai",
      displayName: "OpenAI",
      available: Boolean(openai),
      reason: openai ? undefined : "set VTF_OPENAI_API_KEY",
      free: false,
      defaultModel: openai?.model ?? "gpt-4o-mini-transcribe",
      models: ["gpt-4o-mini-transcribe", "gpt-4o-transcribe", "whisper-1"],
      create: () => {
        if (!openai) throw new Error("unreachable: openai not configured");
        return createOpenAITranscriber(openai, logger);
      },
    },
    {
      id: "local",
      displayName: "Local Whisper (transformers.js, offline)",
      available: localAvailable,
      reason: localAvailable
        ? undefined
        : local.enabled === false
          ? "disabled by VTF_LOCAL_ENABLED=false"
          : "run `npx video-transcript-fetcher setup` to install the local model runtime",
      free: true,
      defaultModel: local.model,
      models: LOCAL_MODELS,
      create: () =>
        new LocalWhisperTranscriber({
          config: { ...local, cacheDir: local.cacheDir ?? join(config.cacheDir, "models") },
          audio,
          logger,
          loadModule: () => loadTransformers(config.cacheDir),
        }),
    },
  ];
};

export const createContainer = (config: AppConfig = loadConfig()): Container => {
  const logger = createStderrLogger(config.logLevel);
  const workspace = new TempWorkspace(config.tmpDir);
  const audio = new FfmpegAudioProcessor({ ffmpegPath: config.binaries.ffmpegPath, logger });
  const ytdlp = new YtDlp({
    binaryPath: config.binaries.ytDlpPath,
    cacheDir: config.cacheDir,
    ffmpegPath: config.binaries.ffmpegPath,
    cookiesFile: config.ytDlp.cookiesFile,
    cookiesFromBrowser: config.ytDlp.cookiesFromBrowser,
    logger,
  });

  const registry = new TranscriberRegistry(
    buildProviderDescriptors(config, logger, audio),
    config.defaultProvider,
  );

  const transcribeVideo = new TranscribeVideo({
    sources: [new YouTubeSource(ytdlp), new InstagramSource(ytdlp)],
    // Order matters: the dependency-free HTTP provider first, yt-dlp as fallback.
    captionProviders: [
      new YouTubeInnertubeCaptions({ logger }),
      new YtDlpCaptions({ ytdlp, workspace, logger }),
    ],
    audio,
    registry,
    workspace,
    logger,
    defaultCaptionLanguages: config.captionLanguages,
    maxDurationSeconds: config.maxDurationSeconds,
  });

  return { config, logger, registry, transcribeVideo, ytdlp, audio };
};
