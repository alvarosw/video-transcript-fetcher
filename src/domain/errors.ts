/**
 * Domain errors. Every error carries a stable `code` so the MCP layer can
 * return actionable messages without string matching.
 */

export type ErrorCode =
  | "UNSUPPORTED_URL"
  | "CAPTIONS_NOT_FOUND"
  | "NO_PROVIDER_AVAILABLE"
  | "PROVIDER_NOT_AVAILABLE"
  | "DOWNLOAD_FAILED"
  | "AUDIO_PROCESSING_FAILED"
  | "TRANSCRIPTION_FAILED"
  | "DEPENDENCY_MISSING"
  | "VIDEO_TOO_LONG"
  | "ABORTED";

export class TranscriptError extends Error {
  readonly code: ErrorCode;

  constructor(code: ErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "TranscriptError";
    this.code = code;
  }
}

export const isTranscriptError = (err: unknown): err is TranscriptError =>
  err instanceof TranscriptError;
