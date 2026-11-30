/**
 * Ports (hexagonal architecture). The application layer depends ONLY on these
 * interfaces; adapters in src/adapters implement them; src/container.ts wires
 * concrete adapters together based on configuration.
 */
import type {
  AudioChunk,
  AudioFile,
  AudioFormat,
  CaptionTrack,
  ChunkTranscription,
  Platform,
  VideoMetadata,
} from "../domain/types.js";

/* ------------------------------------------------------------------ */
/* Media sources: turn a URL into a video identity and downloaded audio */
/* ------------------------------------------------------------------ */

export interface DownloadedAudio {
  audio: AudioFile;
  /** Metadata learned while downloading (title, author, duration...). */
  video: VideoMetadata;
}

export interface MediaSourcePort {
  readonly platform: Platform;
  /** Cheap, offline check: does this adapter recognise the URL? */
  canHandle(url: string): boolean;
  /**
   * Parse the URL into a VideoMetadata (platform, id, canonical url).
   * MUST NOT do network I/O. Throws TranscriptError("UNSUPPORTED_URL") if invalid.
   */
  parse(url: string): VideoMetadata;
  /** Download the best available audio stream into `workDir`. */
  downloadAudio(
    video: VideoMetadata,
    workDir: string,
    signal?: AbortSignal,
  ): Promise<DownloadedAudio>;
}

/* ------------------------------------------------------------------ */
/* Captions: free transcripts already published by the platform        */
/* ------------------------------------------------------------------ */

export interface CaptionFetchOptions {
  /** Preferred languages in priority order (e.g. ["pt", "en"]). Empty = video's original language. */
  languages: string[];
  signal?: AbortSignal;
}

export interface CaptionProviderPort {
  readonly id: string;
  supports(platform: Platform): boolean;
  /** Returns null when the video has no usable captions. Throws only on unexpected failures. */
  fetchCaptions(video: VideoMetadata, options: CaptionFetchOptions): Promise<CaptionTrack | null>;
}

/* ------------------------------------------------------------------ */
/* Audio processing: normalize / split / decode audio                   */
/* ------------------------------------------------------------------ */

export interface PrepareAudioOptions {
  format: AudioFormat;
  /** Target sample rate (Hz). Output is always mono. */
  sampleRate: number;
  /** Maximum duration of each chunk in seconds. */
  chunkSeconds: number;
  signal?: AbortSignal;
}

export interface AudioProcessorPort {
  /** Probe duration (seconds) of an audio/video file. */
  probeDuration(path: string, signal?: AbortSignal): Promise<number>;
  /**
   * Convert `input` to mono `format` at `sampleRate` and split it into consecutive chunks
   * of at most `chunkSeconds`, written inside `workDir`. Chunks are returned in order.
   */
  prepare(input: AudioFile, workDir: string, options: PrepareAudioOptions): Promise<AudioChunk[]>;
  /** Decode any audio file into mono 32-bit float PCM samples at `sampleRate`. */
  decodeToFloat32(path: string, sampleRate: number, signal?: AbortSignal): Promise<Float32Array>;
}

/* ------------------------------------------------------------------ */
/* Speech-to-text                                                       */
/* ------------------------------------------------------------------ */

export interface TranscriberRequirements {
  format: AudioFormat;
  sampleRate: number;
  /** Longest chunk the provider accepts reliably. */
  maxChunkSeconds: number;
}

export interface TranscribeOptions {
  /** Language hint (e.g. "pt", "en-US"). Undefined = auto-detect when supported. */
  language?: string;
  /** Model override; undefined = adapter default. */
  model?: string;
  signal?: AbortSignal;
}

export interface TranscriberPort {
  /** Stable id used in config / tool input, e.g. "nvidia", "groq", "openai", "local". */
  readonly id: string;
  readonly displayName: string;
  readonly defaultModel: string;
  /** Known model ids (informational; other ids may still work). */
  readonly models: readonly string[];
  readonly requirements: TranscriberRequirements;
  /** Transcribe ONE chunk. Returned segment times are relative to the chunk start. */
  transcribe(chunk: AudioChunk, options: TranscribeOptions): Promise<ChunkTranscription>;
}

/* ------------------------------------------------------------------ */
/* Infrastructure ports                                                 */
/* ------------------------------------------------------------------ */

export interface Workspace {
  readonly dir: string;
  dispose(): Promise<void>;
}

export interface WorkspacePort {
  /** Create a fresh private temp directory. Callers MUST dispose it. */
  create(): Promise<Workspace>;
}

/**
 * Logger. IMPORTANT: implementations must write to stderr only — stdout is
 * reserved for the MCP stdio protocol.
 */
export interface LoggerPort {
  debug(message: string, meta?: Record<string, unknown>): void;
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
}
