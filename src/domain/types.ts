/**
 * Core domain model. Pure types only: no I/O, no dependencies on adapters.
 */

export type Platform = "youtube" | "instagram";

/** Identity + (optionally enriched) metadata of an online video. */
export interface VideoMetadata {
  platform: Platform;
  /** Platform-specific id (YouTube video id, Instagram shortcode). */
  id: string;
  /** Canonical URL for the video. */
  url: string;
  title?: string;
  author?: string;
  durationSeconds?: number;
  /** Spoken language when the platform reports it (e.g. "pt"). Used as a speech-to-text hint. */
  language?: string;
}

/** A timed piece of transcript. Times are in seconds from the start of the video. */
export interface TranscriptSegment {
  start: number;
  end: number;
  text: string;
}

/** Where the transcript came from. */
export type TranscriptOrigin = "captions" | "speech-to-text";

export interface Transcript {
  video: VideoMetadata;
  origin: TranscriptOrigin;
  /** Adapter id that produced the transcript, e.g. "youtube-innertube", "nvidia", "local". */
  provider: string;
  model?: string;
  /** BCP-47-ish language code when known (e.g. "pt", "en-US"). */
  language?: string;
  /** For captions: whether the track was uploaded by the author or auto-generated. */
  captionKind?: "manual" | "auto";
  /** Full plain text (segments joined by spaces / newlines). */
  text: string;
  segments: TranscriptSegment[];
}

/** A caption track fetched from a platform (no speech-to-text involved). */
export interface CaptionTrack {
  language: string;
  kind: "manual" | "auto";
  segments: TranscriptSegment[];
  /** Metadata discovered while fetching captions (title, author, duration...). */
  video?: Partial<VideoMetadata>;
}

/** An audio file on local (temporary) disk. */
export interface AudioFile {
  path: string;
  durationSeconds?: number;
}

/** Audio container/codec a transcriber wants to receive. */
export type AudioFormat = "wav" | "flac" | "mp3";

/** A slice of normalized audio ready to be sent to a transcriber. */
export interface AudioChunk {
  path: string;
  format: AudioFormat;
  sampleRate: number;
  /** Position of this chunk inside the full audio, in seconds. */
  offsetSeconds: number;
  durationSeconds: number;
}

/** Result of transcribing a single chunk. Segment times are RELATIVE to the chunk start. */
export interface ChunkTranscription {
  text: string;
  segments: TranscriptSegment[];
  language?: string;
}

export type TranscriptionMode = "auto" | "captions" | "transcribe";
