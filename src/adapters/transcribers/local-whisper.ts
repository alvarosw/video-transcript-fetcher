import type { LocalConfig } from "../../config/env.js";
import { TranscriptError } from "../../domain/errors.js";
import type { AudioChunk, ChunkTranscription, TranscriptSegment } from "../../domain/types.js";
import type {
  AudioProcessorPort,
  LoggerPort,
  TranscribeOptions,
  TranscriberPort,
  TranscriberRequirements,
} from "../../ports/index.js";

/** Whisper models expect 16 kHz mono audio. */
const SAMPLE_RATE = 16_000;
const PROGRESS_LOG_INTERVAL_MS = 2_000;
const PIPELINE_TASK = "automatic-speech-recognition";
const INSTALL_HINT =
  "Local transcription requires @huggingface/transformers: run `npx video-transcript-fetcher setup` or `npm i @huggingface/transformers`";

/**
 * Name of the optional dependency. Kept in a variable so TypeScript does not try to
 * resolve it: the package is not installed by default.
 */
const MODULE_NAME = "@huggingface/transformers";

/* Minimal structural types for the parts of transformers.js we use. */
interface AsrChunk {
  timestamp: [number, number | null];
  text: string;
}

interface AsrOutput {
  text: string;
  chunks?: AsrChunk[];
}

type AsrPipeline = (
  audio: Float32Array,
  options: Record<string, unknown>,
) => Promise<AsrOutput | AsrOutput[]>;

interface ProgressInfo {
  status: string;
  file?: string;
  progress?: number;
}

interface TransformersModule {
  pipeline: (
    task: string,
    model: string,
    options?: Record<string, unknown>,
  ) => Promise<AsrPipeline>;
  env?: { cacheDir?: string };
}

// The module is untyped (optional dependency); callers may return any shape.
// biome-ignore lint/suspicious/noExplicitAny: optional dependency has no static types here
export type LoadModule = () => Promise<any>;

const defaultLoadModule: LoadModule = () => import(MODULE_NAME) as Promise<TransformersModule>;

let installedCheck: Promise<boolean> | undefined;

/** True when @huggingface/transformers can be imported. The result is cached. */
export const isLocalWhisperInstalled = (): Promise<boolean> => {
  installedCheck ??= defaultLoadModule().then(
    () => true,
    () => false,
  );
  return installedCheck;
};

const errorMessage = (err: unknown): string => (err instanceof Error ? err.message : String(err));

const importTransformers = async (loadModule: LoadModule): Promise<TransformersModule> => {
  try {
    return await loadModule();
  } catch (err) {
    throw new TranscriptError("DEPENDENCY_MISSING", INSTALL_HINT, { cause: err });
  }
};

/** Logs model download progress at info level, at most once per PROGRESS_LOG_INTERVAL_MS. */
const createProgressLogger = (logger: LoggerPort, model: string) => {
  let lastLoggedAt = 0;
  return (info: ProgressInfo): void => {
    if (info.status === "progress" && typeof info.progress === "number") {
      const now = Date.now();
      if (now - lastLoggedAt < PROGRESS_LOG_INTERVAL_MS) return;
      lastLoggedAt = now;
      logger.info(`Downloading ${model} ${info.file ?? ""} ${Math.floor(info.progress)}%`.trim());
    } else if (info.status === "done" || info.status === "ready") {
      logger.info(`${model}: ${info.status}${info.file ? ` (${info.file})` : ""}`);
    }
  };
};

/**
 * Create the ASR pipeline. Tries q8 quantisation first (smaller, faster on CPU) and
 * falls back to the library defaults if that fails.
 */
const loadAsrPipeline = async (
  model: string,
  opts: {
    cacheDir?: string;
    logger: LoggerPort;
    loadModule: LoadModule;
  },
): Promise<AsrPipeline> => {
  const mod = await importTransformers(opts.loadModule);
  if (opts.cacheDir && mod.env) mod.env.cacheDir = opts.cacheDir;

  const progress_callback = createProgressLogger(opts.logger, model);
  opts.logger.info(`Loading local Whisper model ${model}`);
  try {
    return await mod.pipeline(PIPELINE_TASK, model, { dtype: "q8", progress_callback });
  } catch (err) {
    opts.logger.warn("Loading q8 model failed, retrying with default dtype", {
      model,
      error: errorMessage(err),
    });
  }
  try {
    return await mod.pipeline(PIPELINE_TASK, model, { progress_callback });
  } catch (err) {
    throw new TranscriptError(
      "TRANSCRIPTION_FAILED",
      `Could not load local Whisper model "${model}": ${errorMessage(err)}`,
      { cause: err },
    );
  }
};

/**
 * Download and cache a model's weights ahead of time (used by `video-transcript-fetcher setup`).
 */
export const preloadLocalModel = async (
  config: LocalConfig,
  logger: LoggerPort,
  loadModule: LoadModule = defaultLoadModule,
): Promise<void> => {
  await loadAsrPipeline(config.model, {
    cacheDir: config.cacheDir,
    logger,
    loadModule,
  });
};

/** "pt-BR" / "en_US" -> "pt" / "en". Whisper's language tokens are ISO-639-1 codes. */
const toIso639_1 = (language: string): string =>
  (language.trim().split(/[-_]/)[0] ?? "").toLowerCase();

const throwIfAborted = (signal?: AbortSignal): void => {
  if (signal?.aborted) throw new TranscriptError("ABORTED", "Transcription was aborted");
};

/**
 * Offline speech-to-text with transformers.js (Whisper ONNX, CPU). No API key.
 *
 * Note: transformers.js cannot be cancelled once inference has started. The abort
 * signal is honoured before and after each step, so a cancelled call may still run
 * one inference pass to completion before it stops.
 */
export class LocalWhisperTranscriber implements TranscriberPort {
  readonly id = "local";
  readonly displayName = "Local Whisper (transformers.js)";
  readonly defaultModel: string;
  readonly models: readonly string[] = [
    "onnx-community/whisper-tiny",
    "onnx-community/whisper-base",
    "onnx-community/whisper-small",
    "onnx-community/whisper-large-v3-turbo",
  ];
  readonly requirements: TranscriberRequirements = {
    format: "wav",
    sampleRate: SAMPLE_RATE,
    maxChunkSeconds: 600,
  };

  private readonly cacheDir: string | undefined;
  private readonly audio: AudioProcessorPort;
  private readonly logger: LoggerPort;
  private readonly loadModule: LoadModule;
  private readonly pipelines = new Map<string, Promise<AsrPipeline>>();

  constructor(opts: {
    config: LocalConfig;
    audio: AudioProcessorPort;
    logger: LoggerPort;
    loadModule?: LoadModule;
  }) {
    this.defaultModel = opts.config.model;
    this.cacheDir = opts.config.cacheDir;
    this.audio = opts.audio;
    this.logger = opts.logger;
    this.loadModule = opts.loadModule ?? defaultLoadModule;
  }

  async transcribe(chunk: AudioChunk, options: TranscribeOptions): Promise<ChunkTranscription> {
    throwIfAborted(options.signal);
    const model = options.model ?? this.defaultModel;
    const asr = await this.getPipeline(model);

    const samples = await this.audio.decodeToFloat32(chunk.path, SAMPLE_RATE, options.signal);
    throwIfAborted(options.signal);

    const language = options.language ? toIso639_1(options.language) : "";
    const asrOptions: Record<string, unknown> = {
      chunk_length_s: 30,
      stride_length_s: 5,
      return_timestamps: true,
      task: "transcribe",
      ...(language ? { language } : {}),
    };

    this.logger.debug("Local Whisper transcribing chunk", {
      model,
      offsetSeconds: chunk.offsetSeconds,
      durationSeconds: chunk.durationSeconds,
    });

    let output: AsrOutput | AsrOutput[];
    try {
      output = await asr(samples, asrOptions);
    } catch (err) {
      throw new TranscriptError(
        "TRANSCRIPTION_FAILED",
        `Local Whisper inference failed: ${errorMessage(err)}`,
        { cause: err },
      );
    }
    throwIfAborted(options.signal);

    return toChunkTranscription(
      Array.isArray(output) ? (output[0] ?? { text: "" }) : output,
      chunk,
    );
  }

  /** Lazy, memoised pipeline per model. A failed load is forgotten so it can be retried. */
  private getPipeline(model: string): Promise<AsrPipeline> {
    let pipeline = this.pipelines.get(model);
    if (!pipeline) {
      pipeline = loadAsrPipeline(model, {
        cacheDir: this.cacheDir,
        logger: this.logger,
        loadModule: this.loadModule,
      });
      this.pipelines.set(model, pipeline);
      pipeline.catch(() => this.pipelines.delete(model));
    }
    return pipeline;
  }
}

const toChunkTranscription = (output: AsrOutput, chunk: AudioChunk): ChunkTranscription => {
  const text = (output.text ?? "").trim();
  let segments: TranscriptSegment[] = (output.chunks ?? [])
    .map((c) => {
      const start = Number.isFinite(c.timestamp[0]) ? c.timestamp[0] : 0;
      const end = c.timestamp[1] ?? (chunk.durationSeconds || start);
      return { start, end, text: c.text.trim() };
    })
    .filter((s) => s.text.length > 0);

  if (segments.length === 0 && text) {
    segments = [{ start: 0, end: chunk.durationSeconds, text }];
  }
  return { text, segments };
};
