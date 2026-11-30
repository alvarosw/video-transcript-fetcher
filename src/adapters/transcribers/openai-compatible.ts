import { readFile } from "node:fs/promises";
import type { OpenAICompatibleConfig } from "../../config/env.js";
import { TranscriptError } from "../../domain/errors.js";
import type {
  AudioChunk,
  AudioFormat,
  ChunkTranscription,
  TranscriptSegment,
} from "../../domain/types.js";
import type {
  LoggerPort,
  TranscribeOptions,
  TranscriberPort,
  TranscriberRequirements,
} from "../../ports/index.js";

/** Retries for HTTP 429 / 5xx responses (in addition to the first attempt). */
const MAX_RETRIES = 2;
const DEFAULT_BACKOFF_MS = 1_000;
const MAX_RETRY_DELAY_MS = 30_000;

const MIME_BY_FORMAT: Readonly<Record<AudioFormat, string>> = {
  flac: "audio/flac",
  wav: "audio/wav",
  mp3: "audio/mpeg",
};

/** Whisper's verbose_json reports the language as an English name ("portuguese"). */
const LANGUAGE_CODES: Readonly<Record<string, string>> = {
  afrikaans: "af",
  arabic: "ar",
  armenian: "hy",
  azerbaijani: "az",
  belarusian: "be",
  bosnian: "bs",
  bulgarian: "bg",
  catalan: "ca",
  chinese: "zh",
  croatian: "hr",
  czech: "cs",
  danish: "da",
  dutch: "nl",
  english: "en",
  estonian: "et",
  finnish: "fi",
  french: "fr",
  galician: "gl",
  german: "de",
  greek: "el",
  hebrew: "he",
  hindi: "hi",
  hungarian: "hu",
  indonesian: "id",
  italian: "it",
  japanese: "ja",
  kannada: "kn",
  kazakh: "kk",
  korean: "ko",
  latvian: "lv",
  lithuanian: "lt",
  macedonian: "mk",
  malay: "ms",
  marathi: "mr",
  norwegian: "no",
  persian: "fa",
  polish: "pl",
  portuguese: "pt",
  romanian: "ro",
  russian: "ru",
  serbian: "sr",
  slovak: "sk",
  slovenian: "sl",
  spanish: "es",
  swahili: "sw",
  swedish: "sv",
  tagalog: "tl",
  tamil: "ta",
  thai: "th",
  turkish: "tr",
  ukrainian: "uk",
  urdu: "ur",
  vietnamese: "vi",
  welsh: "cy",
};

/** "pt-BR" / "en_US" -> "pt" / "en" (the OpenAI and Groq APIs expect ISO-639-1). */
export const toIso639_1 = (language: string): string =>
  (language.trim().split(/[-_]/)[0] ?? "").toLowerCase();

/** Map Whisper's language name to an ISO code when known; otherwise keep it as reported. */
export const normalizeLanguageName = (language: string): string => {
  const trimmed = language.trim();
  return LANGUAGE_CODES[trimmed.toLowerCase()] ?? trimmed;
};

/** Whisper models support verbose_json (segment timestamps); gpt-4o-* models do not. */
const isWhisperModel = (model: string): boolean => model.toLowerCase().includes("whisper");

interface VerboseSegment {
  start?: number;
  end?: number;
  text?: string;
}

interface TranscriptionResponse {
  text?: string;
  language?: string;
  segments?: VerboseSegment[];
}

export interface OpenAICompatibleOptions {
  /** "openai" | "groq" | ... */
  id: string;
  displayName: string;
  config: OpenAICompatibleConfig;
  defaultModel: string;
  models: readonly string[];
  requirements: TranscriberRequirements;
  logger: LoggerPort;
  /** Injectable for tests. */
  fetch?: typeof fetch;
}

const isAbortError = (err: unknown): boolean =>
  err instanceof Error && (err.name === "AbortError" || err.name === "TimeoutError");

const throwIfAborted = (signal?: AbortSignal): void => {
  if (signal?.aborted) throw new TranscriptError("ABORTED", "Transcription was aborted");
};

/** Sleep that rejects as soon as the signal aborts. */
const sleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new TranscriptError("ABORTED", "Transcription was aborted"));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(new TranscriptError("ABORTED", "Transcription was aborted"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });

/** Delay before a retry: honour `retry-after` (seconds) when present, else exponential backoff. */
const retryDelayMs = (retryAfter: string | null, attempt: number): number => {
  if (retryAfter !== null && /^\s*\d+(\.\d+)?\s*$/.test(retryAfter)) {
    return Math.min(Number(retryAfter) * 1000, MAX_RETRY_DELAY_MS);
  }
  return Math.min(DEFAULT_BACKOFF_MS * 2 ** attempt, MAX_RETRY_DELAY_MS);
};

/** Best-effort extraction of the API's error message from a non-2xx body. */
const readErrorDetail = async (res: Response): Promise<string | undefined> => {
  try {
    const text = (await res.text()).trim();
    if (!text) return undefined;
    try {
      const parsed = JSON.parse(text) as {
        error?: { message?: unknown } | string;
        message?: unknown;
      };
      const message =
        typeof parsed.error === "object" ? parsed.error?.message : (parsed.error ?? parsed.message);
      return typeof message === "string" && message.length > 0 ? message : undefined;
    } catch {
      // Not JSON: use the raw text (truncated).
      return text.slice(0, 300);
    }
  } catch {
    return undefined;
  }
};

/**
 * Generic client for OpenAI-compatible `POST {baseUrl}/audio/transcriptions` APIs
 * (OpenAI, Groq, ...). No SDK: plain fetch + multipart FormData.
 */
export class OpenAICompatibleTranscriber implements TranscriberPort {
  readonly id: string;
  readonly displayName: string;
  readonly defaultModel: string;
  readonly models: readonly string[];
  readonly requirements: TranscriberRequirements;

  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly envVar: string;
  private readonly logger: LoggerPort;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: OpenAICompatibleOptions) {
    this.id = opts.id;
    this.displayName = opts.displayName;
    this.defaultModel = opts.defaultModel;
    this.models = opts.models;
    this.requirements = opts.requirements;
    this.apiKey = opts.config.apiKey;
    this.baseUrl = opts.config.baseUrl.replace(/\/+$/, "");
    this.envVar = `VTF_${opts.id.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_API_KEY`;
    this.logger = opts.logger;
    this.fetchImpl = opts.fetch ?? ((input, init) => globalThis.fetch(input, init));
  }

  async transcribe(chunk: AudioChunk, options: TranscribeOptions): Promise<ChunkTranscription> {
    throwIfAborted(options.signal);
    const model = options.model ?? this.defaultModel;
    const whisper = isWhisperModel(model);

    const bytes = await readFile(chunk.path);
    const form = new FormData();
    form.append(
      "file",
      new Blob([new Uint8Array(bytes)], { type: MIME_BY_FORMAT[chunk.format] }),
      `chunk.${chunk.format}`,
    );
    form.append("model", model);
    if (options.language) {
      const language = toIso639_1(options.language);
      if (language) form.append("language", language);
    }
    form.append("temperature", "0");
    form.append("response_format", whisper ? "verbose_json" : "json");
    if (whisper) form.append("timestamp_granularities[]", "segment");

    this.logger.debug(`${this.displayName} transcribing chunk`, {
      model,
      offsetSeconds: chunk.offsetSeconds,
      durationSeconds: chunk.durationSeconds,
    });

    const data = await this.post("audio/transcriptions", form, options.signal);

    if (whisper) {
      return this.parseVerbose(data, chunk);
    }
    const text = (data.text ?? "").trim();
    const segments: TranscriptSegment[] = text
      ? [{ start: 0, end: chunk.durationSeconds, text }]
      : [];
    return { text, segments };
  }

  private parseVerbose(data: TranscriptionResponse, chunk: AudioChunk): ChunkTranscription {
    const segments: TranscriptSegment[] = (data.segments ?? [])
      .map((s) => ({
        start: Number.isFinite(s.start) ? Number(s.start) : 0,
        end: Number.isFinite(s.end) ? Number(s.end) : chunk.durationSeconds,
        text: (s.text ?? "").trim(),
      }))
      .filter((s) => s.text.length > 0);

    const text = (data.text ?? segments.map((s) => s.text).join(" ")).trim();
    const finalSegments: TranscriptSegment[] =
      segments.length === 0 && text ? [{ start: 0, end: chunk.durationSeconds, text }] : segments;

    const result: ChunkTranscription = { text, segments: finalSegments };
    if (data.language) result.language = normalizeLanguageName(data.language);
    return result;
  }

  /** POST a multipart form with bearer auth, retrying 429 / 5xx with backoff. */
  private async post(
    path: string,
    form: FormData,
    signal?: AbortSignal,
  ): Promise<TranscriptionResponse> {
    const url = `${this.baseUrl}/${path}`;

    for (let attempt = 0; ; attempt++) {
      throwIfAborted(signal);

      let res: Response;
      try {
        res = await this.fetchImpl(url, {
          method: "POST",
          headers: { Authorization: `Bearer ${this.apiKey}` },
          body: form,
          signal,
        });
      } catch (err) {
        if (signal?.aborted || isAbortError(err)) {
          throw new TranscriptError("ABORTED", "Transcription was aborted", { cause: err });
        }
        const reason = err instanceof Error ? err.message : String(err);
        throw new TranscriptError(
          "TRANSCRIPTION_FAILED",
          `${this.displayName} request failed: ${reason}`,
          { cause: err },
        );
      }

      if (res.ok) {
        try {
          return (await res.json()) as TranscriptionResponse;
        } catch (err) {
          throw new TranscriptError(
            "TRANSCRIPTION_FAILED",
            `${this.displayName} returned a response that is not valid JSON`,
            { cause: err },
          );
        }
      }

      const retryable = res.status === 429 || res.status >= 500;
      const detail = await readErrorDetail(res);

      if (retryable && attempt < MAX_RETRIES) {
        const delay = retryDelayMs(res.headers.get("retry-after"), attempt);
        this.logger.warn(`${this.displayName} returned HTTP ${res.status}, retrying`, {
          attempt: attempt + 1,
          delayMs: delay,
        });
        await sleep(delay, signal);
        continue;
      }

      let message = `${this.displayName} transcription failed (HTTP ${res.status})`;
      if (detail) message += `: ${detail}`;
      if (res.status === 401) message += `. Check the API key in ${this.envVar}`;
      throw new TranscriptError("TRANSCRIPTION_FAILED", message);
    }
  }
}

export const createOpenAITranscriber = (
  config: OpenAICompatibleConfig,
  logger: LoggerPort,
  fetchImpl?: typeof fetch,
): OpenAICompatibleTranscriber =>
  new OpenAICompatibleTranscriber({
    id: "openai",
    displayName: "OpenAI",
    config,
    defaultModel: config.model ?? "gpt-4o-mini-transcribe",
    models: ["gpt-4o-mini-transcribe", "gpt-4o-transcribe", "whisper-1"],
    requirements: { format: "flac", sampleRate: 16000, maxChunkSeconds: 600 },
    logger,
    fetch: fetchImpl,
  });

export const createGroqTranscriber = (
  config: OpenAICompatibleConfig,
  logger: LoggerPort,
  fetchImpl?: typeof fetch,
): OpenAICompatibleTranscriber =>
  new OpenAICompatibleTranscriber({
    id: "groq",
    displayName: "Groq",
    config,
    defaultModel: config.model ?? "whisper-large-v3-turbo",
    models: ["whisper-large-v3-turbo", "whisper-large-v3"],
    requirements: { format: "flac", sampleRate: 16000, maxChunkSeconds: 600 },
    logger,
    fetch: fetchImpl,
  });
