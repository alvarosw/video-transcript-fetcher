import { readFile } from "node:fs/promises";
import type { NvidiaConfig } from "../../../config/env.js";
import { TranscriptError } from "../../../domain/errors.js";
import type { AudioChunk, ChunkTranscription, TranscriptSegment } from "../../../domain/types.js";
import type { LoggerPort, TranscribeOptions, TranscriberPort } from "../../../ports/index.js";
import {
  DEFAULT_NVIDIA_MODEL,
  NVIDIA_MODELS,
  type NvidiaModel,
  resolveNvidiaModel,
  toRivaLanguage,
} from "./models.js";
import {
  isRetryableRivaError,
  type RivaRecognizeParams,
  type RivaResult,
  type RivaWord,
  rivaRecognize,
} from "./riva-client.js";
import { extractPcmFromWav } from "./wav.js";

export type RivaRecognizeFn = (params: RivaRecognizeParams) => Promise<RivaResult[]>;

const MAX_SEGMENT_SECONDS = 12;
const RETRY_DELAY_MS = 2000;
const SENTENCE_END = /[.?!]["')\]]*$/;

const sleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new TranscriptError("ABORTED", "NVIDIA transcription was aborted"));
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new TranscriptError("ABORTED", "NVIDIA transcription was aborted"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });

/**
 * Group word timings into segments of up to ~MAX_SEGMENT_SECONDS, also ending at
 * sentence-final punctuation. Times are converted from ms to seconds (chunk-relative).
 */
const buildSegments = (words: RivaWord[]): TranscriptSegment[] => {
  const segments: TranscriptSegment[] = [];
  let current: string[] = [];
  let start = 0;
  let end = 0;

  const flush = (): void => {
    if (current.length === 0) return;
    segments.push({
      start,
      end: Math.max(start, end),
      text: current.join(" "),
    });
    current = [];
  };

  for (const w of words) {
    if (current.length === 0) start = w.startMs / 1000;
    current.push(w.word);
    end = w.endMs / 1000;
    if (SENTENCE_END.test(w.word) || end - start >= MAX_SEGMENT_SECONDS) flush();
  }
  flush();
  return segments;
};

export class NvidiaTranscriber implements TranscriberPort {
  readonly id = "nvidia";
  readonly displayName = "NVIDIA (build.nvidia.com)";
  readonly defaultModel: string;
  readonly models: readonly string[] = NVIDIA_MODELS.map((m) => m.id);
  readonly requirements = {
    format: "wav" as const,
    sampleRate: 16000,
    // ~1.9 MB of 16 kHz mono s16le per request: well below gRPC / NVCF message limits.
    maxChunkSeconds: 60,
  };

  // Explicit fields (no parameter properties): `node --experimental-strip-types` rejects them.
  private readonly config: NvidiaConfig;
  private readonly logger: LoggerPort;
  private readonly recognize: RivaRecognizeFn;

  constructor(
    config: NvidiaConfig,
    logger: LoggerPort,
    recognize: RivaRecognizeFn = rivaRecognize,
  ) {
    this.config = config;
    this.logger = logger;
    this.recognize = recognize;
    this.defaultModel = config.model ?? DEFAULT_NVIDIA_MODEL;
  }

  async transcribe(chunk: AudioChunk, options: TranscribeOptions): Promise<ChunkTranscription> {
    if (options.signal?.aborted) {
      throw new TranscriptError("ABORTED", "NVIDIA transcription was aborted");
    }

    const modelId = options.model ?? this.defaultModel;
    // The configured function id override only applies to the configured/default model.
    const functionIdOverride = modelId === this.defaultModel ? this.config.functionId : undefined;
    const model: NvidiaModel = resolveNvidiaModel(modelId, functionIdOverride);

    let wav: ReturnType<typeof extractPcmFromWav>;
    try {
      wav = extractPcmFromWav(await readFile(chunk.path, { signal: options.signal }));
    } catch (err) {
      if (err instanceof TranscriptError) throw err;
      if (options.signal?.aborted) {
        throw new TranscriptError("ABORTED", "NVIDIA transcription was aborted", { cause: err });
      }
      throw new TranscriptError(
        "AUDIO_PROCESSING_FAILED",
        `Could not read audio chunk: ${String(err)}`,
        {
          cause: err,
        },
      );
    }
    if (wav.bitsPerSample !== 16 || wav.channels !== 1) {
      throw new TranscriptError(
        "AUDIO_PROCESSING_FAILED",
        `NVIDIA needs 16-bit mono PCM, got ${wav.bitsPerSample}-bit / ${wav.channels} channel(s)`,
      );
    }

    const languageCode = toRivaLanguage(model, options.language);
    const params: RivaRecognizeParams = {
      server: this.config.server,
      apiKey: this.config.apiKey,
      functionId: model.functionId,
      audio: wav.pcm,
      sampleRate: wav.sampleRate,
      languageCode,
      enableWordTimeOffsets: true,
      ...(options.signal ? { signal: options.signal } : {}),
    };

    this.logger.debug("nvidia recognize", {
      model: model.id,
      languageCode,
      bytes: wav.pcm.length,
      offsetSeconds: chunk.offsetSeconds,
    });

    const results = await this.recognizeWithRetry(params, options.signal);

    const words = results.flatMap((r) => r.words);
    const text = results
      .map((r) => r.transcript.trim())
      .filter(Boolean)
      .join(" ");
    const segments: TranscriptSegment[] =
      words.length > 0
        ? buildSegments(words)
        : text
          ? [{ start: 0, end: chunk.durationSeconds, text }]
          : [];

    const detected = results.find((r) => r.languageCode)?.languageCode;
    const language = detected ?? (languageCode === "multi" ? undefined : languageCode);

    return { text, segments, ...(language ? { language } : {}) };
  }

  /** One retry after a short delay for rate limits and transient unavailability. */
  private async recognizeWithRetry(
    params: RivaRecognizeParams,
    signal?: AbortSignal,
  ): Promise<RivaResult[]> {
    try {
      return await this.recognize(params);
    } catch (err) {
      if (!isRetryableRivaError(err) || signal?.aborted) throw err;
      this.logger.warn("NVIDIA request failed transiently, retrying once", {
        error: err instanceof Error ? err.message : String(err),
      });
      await sleep(RETRY_DELAY_MS, signal);
      return this.recognize(params);
    }
  }
}
