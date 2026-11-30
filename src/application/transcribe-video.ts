import { TranscriptError } from "../domain/errors.js";
import { offsetSegments, segmentsToText } from "../domain/text.js";
import type {
  Transcript,
  TranscriptionMode,
  TranscriptSegment,
  VideoMetadata,
} from "../domain/types.js";
import type {
  AudioProcessorPort,
  CaptionProviderPort,
  LoggerPort,
  MediaSourcePort,
  WorkspacePort,
} from "../ports/index.js";
import type { TranscriberRegistry } from "./transcriber-registry.js";

export interface TranscribeVideoInput {
  url: string;
  /**
   * auto       – use platform captions when available, otherwise speech-to-text (default)
   * captions   – only platform captions (free, fast); fail if none
   * transcribe – always download audio and run speech-to-text
   */
  mode?: TranscriptionMode;
  /** Speech-to-text provider id; undefined = registry default. */
  provider?: string;
  model?: string;
  /** Language hint, e.g. "pt" or "en". Used for caption selection and STT. */
  language?: string;
  signal?: AbortSignal;
  /** Progress callback (e.g. forwarded as MCP progress notifications). */
  onProgress?: (progress: { message: string; ratio?: number }) => void;
}

export interface TranscribeVideoDeps {
  sources: readonly MediaSourcePort[];
  captionProviders: readonly CaptionProviderPort[];
  audio: AudioProcessorPort;
  registry: TranscriberRegistry;
  workspace: WorkspacePort;
  logger: LoggerPort;
  /** Caption languages to try when the caller gives no language. */
  defaultCaptionLanguages?: readonly string[];
  /** 0 = unlimited. */
  maxDurationSeconds?: number;
}

/** Use case: URL in, Transcript out. Depends only on ports. */
export class TranscribeVideo {
  constructor(private readonly deps: TranscribeVideoDeps) {}

  findSource(url: string): MediaSourcePort {
    const source = this.deps.sources.find((s) => s.canHandle(url));
    if (!source) {
      const platforms = this.deps.sources.map((s) => s.platform).join(", ");
      throw new TranscriptError(
        "UNSUPPORTED_URL",
        `Unsupported URL: ${url}. Supported platforms: ${platforms}.`,
      );
    }
    return source;
  }

  async execute(input: TranscribeVideoInput): Promise<Transcript> {
    const mode = input.mode ?? "auto";
    const source = this.findSource(input.url);
    const video = source.parse(input.url);
    const progress = input.onProgress ?? (() => {});

    if (mode !== "transcribe") {
      progress({ message: "Looking for published captions" });
      const fromCaptions = await this.tryCaptions(video, input);
      if (fromCaptions) return fromCaptions;
      if (mode === "captions") {
        throw new TranscriptError(
          "CAPTIONS_NOT_FOUND",
          `No captions found for ${video.url}. Use mode "transcribe" (or "auto") to run speech-to-text.`,
        );
      }
    }

    return this.transcribeAudio(source, video, input, progress);
  }

  private languagePreferences(input: TranscribeVideoInput): string[] {
    if (input.language) return [input.language];
    return [...(this.deps.defaultCaptionLanguages ?? [])];
  }

  private async tryCaptions(
    video: VideoMetadata,
    input: TranscribeVideoInput,
  ): Promise<Transcript | null> {
    const providers = this.deps.captionProviders.filter((p) => p.supports(video.platform));
    for (const provider of providers) {
      try {
        const track = await provider.fetchCaptions(video, {
          languages: this.languagePreferences(input),
          signal: input.signal,
        });
        if (track && track.segments.length > 0) {
          this.deps.logger.info("Using published captions", {
            provider: provider.id,
            language: track.language,
            kind: track.kind,
          });
          return {
            video: { ...video, ...track.video },
            origin: "captions",
            provider: provider.id,
            language: track.language,
            captionKind: track.kind,
            text: segmentsToText(track.segments),
            segments: track.segments,
          };
        }
      } catch (err) {
        if (input.signal?.aborted) throw err;
        // A failing caption provider must never block the speech-to-text fallback.
        this.deps.logger.warn("Caption provider failed", {
          provider: provider.id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return null;
  }

  private async transcribeAudio(
    source: MediaSourcePort,
    parsed: VideoMetadata,
    input: TranscribeVideoInput,
    progress: NonNullable<TranscribeVideoInput["onProgress"]>,
  ): Promise<Transcript> {
    // Resolve provider first: fail fast before downloading anything.
    const transcriber = await this.deps.registry.resolve(input.provider);
    const workspace = await this.deps.workspace.create();
    try {
      progress({ message: "Downloading audio" });
      const { audio, video } = await source.downloadAudio(parsed, workspace.dir, input.signal);

      const duration =
        audio.durationSeconds ??
        video.durationSeconds ??
        (await this.deps.audio.probeDuration(audio.path, input.signal));
      const max = this.deps.maxDurationSeconds ?? 0;
      if (max > 0 && duration > max) {
        throw new TranscriptError(
          "VIDEO_TOO_LONG",
          `Video is ${Math.round(duration)}s long; the limit is ${max}s (VTF_MAX_DURATION_SECONDS).`,
        );
      }

      // Explicit request wins; otherwise use the language the platform reports (if any),
      // because some engines (e.g. local Whisper) assume English when given no hint.
      const languageHint = input.language ?? video.language;

      progress({ message: "Preparing audio" });
      const { format, sampleRate, maxChunkSeconds } = transcriber.requirements;
      const chunks = await this.deps.audio.prepare(audio, workspace.dir, {
        format,
        sampleRate,
        chunkSeconds: maxChunkSeconds,
        signal: input.signal,
      });

      const segments: TranscriptSegment[] = [];
      let language: string | undefined;
      for (const [index, chunk] of chunks.entries()) {
        if (input.signal?.aborted) throw new TranscriptError("ABORTED", "Operation aborted");
        progress({
          message: `Transcribing with ${transcriber.displayName} (${index + 1}/${chunks.length})`,
          ratio: index / chunks.length,
        });
        let result: Awaited<ReturnType<typeof transcriber.transcribe>>;
        try {
          result = await transcriber.transcribe(chunk, {
            language: languageHint,
            model: input.model,
            signal: input.signal,
          });
        } catch (err) {
          if (err instanceof TranscriptError) throw err;
          throw new TranscriptError(
            "TRANSCRIPTION_FAILED",
            `${transcriber.displayName} failed on chunk ${index + 1}/${chunks.length}: ${
              err instanceof Error ? err.message : String(err)
            }`,
            { cause: err },
          );
        }
        language ??= result.language;
        const chunkSegments =
          result.segments.length > 0
            ? result.segments
            : result.text.trim()
              ? [{ start: 0, end: chunk.durationSeconds, text: result.text }]
              : [];
        segments.push(...offsetSegments(chunkSegments, chunk.offsetSeconds));
      }
      progress({ message: "Done", ratio: 1 });

      return {
        video: { ...parsed, ...video, durationSeconds: duration },
        origin: "speech-to-text",
        provider: transcriber.id,
        model: input.model ?? transcriber.defaultModel,
        language: language ?? languageHint,
        text: segmentsToText(segments),
        segments,
      };
    } finally {
      await workspace.dispose().catch((err: unknown) =>
        this.deps.logger.warn("Failed to clean temp workspace", {
          dir: workspace.dir,
          error: String(err),
        }),
      );
    }
  }
}
