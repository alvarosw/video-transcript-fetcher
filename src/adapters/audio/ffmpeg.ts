import { mkdir, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { TranscriptError } from "../../domain/errors.js";
import type { AudioChunk, AudioFile, AudioFormat } from "../../domain/types.js";
import { resolveFfmpegPath } from "../../infrastructure/binaries.js";
import { runCommand, runOrThrow } from "../../infrastructure/process.js";
import type { AudioProcessorPort, LoggerPort, PrepareAudioOptions } from "../../ports/index.js";

const PROBE_TIMEOUT_MS = 2 * 60_000;
const DECODE_TIMEOUT_MS = 60 * 60_000;
const PREPARE_TIMEOUT_MS = 60 * 60_000;
/** Chunks shorter than this are silence/tail artifacts of the segment muxer. */
const MIN_CHUNK_SECONDS = 0.1;

const hmsToSeconds = (h: string | undefined, m: string | undefined, s: string | undefined) =>
  Number(h ?? 0) * 3600 + Number(m ?? 0) * 60 + Number(s ?? 0);

/**
 * Extract the duration from ffmpeg's `Duration: HH:MM:SS.xx` banner (stderr of `ffmpeg -i`).
 * Returns null when missing or "N/A".
 */
export const parseFfmpegDuration = (stderr: string): number | null => {
  const match = /Duration:\s*(\d+):(\d{2}):(\d{2}(?:\.\d+)?)/.exec(stderr);
  if (!match) return null;
  const seconds = hmsToSeconds(match[1], match[2], match[3]);
  return Number.isFinite(seconds) ? seconds : null;
};

/** Last `time=HH:MM:SS.xx` progress value in ffmpeg stderr (used when decoding to null muxer). */
const parseLastProgressTime = (stderr: string): number | null => {
  let last: number | null = null;
  for (const match of stderr.matchAll(/time=(\d+):(\d{2}):(\d{2}(?:\.\d+)?)/g)) {
    last = hmsToSeconds(match[1], match[2], match[3]);
  }
  return last !== null && Number.isFinite(last) ? last : null;
};

const codecArgs = (format: AudioFormat): string[] => {
  switch (format) {
    case "wav":
      return ["-c:a", "pcm_s16le"];
    case "flac":
      return ["-c:a", "flac"];
    case "mp3":
      return ["-c:a", "libmp3lame", "-b:a", "64k"];
  }
};

/**
 * Audio processing via the ffmpeg binary (configured path, ffmpeg-static, or PATH).
 * ffmpeg-static ships no ffprobe, so durations are read from ffmpeg's own output.
 */
export class FfmpegAudioProcessor implements AudioProcessorPort {
  private readonly ffmpegPath: string | undefined;
  private readonly logger: LoggerPort;

  constructor(opts: { ffmpegPath?: string; logger: LoggerPort }) {
    this.ffmpegPath = opts.ffmpegPath;
    this.logger = opts.logger;
  }

  private binary(): Promise<string> {
    return resolveFfmpegPath(this.ffmpegPath);
  }

  async probeDuration(path: string, signal?: AbortSignal): Promise<number> {
    const ffmpeg = await this.binary();
    // `ffmpeg -i <file>` without an output always exits non-zero; the banner is on stderr.
    const info = await runCommand(ffmpeg, ["-hide_banner", "-nostdin", "-i", path], {
      signal,
      timeoutMs: PROBE_TIMEOUT_MS,
    });
    const fromHeader = parseFfmpegDuration(info.stderr);
    if (fromHeader !== null) return fromHeader;

    // Header has no duration (N/A, some containers): decode and read the last progress time.
    const fromDecode = await this.decodedDuration(path, signal);
    if (fromDecode !== null) return fromDecode;

    throw new TranscriptError(
      "AUDIO_PROCESSING_FAILED",
      `Could not determine the duration of ${path}`,
    );
  }

  /** Duration of the samples actually decoded (null if ffmpeg reports no progress time). */
  private async decodedDuration(path: string, signal?: AbortSignal): Promise<number | null> {
    const ffmpeg = await this.binary();
    const decoded = await runCommand(
      ffmpeg,
      ["-hide_banner", "-nostdin", "-i", path, "-f", "null", "-"],
      { signal, timeoutMs: DECODE_TIMEOUT_MS },
    );
    return parseLastProgressTime(decoded.stderr);
  }

  async prepare(
    input: AudioFile,
    workDir: string,
    options: PrepareAudioOptions,
  ): Promise<AudioChunk[]> {
    const { format, sampleRate, chunkSeconds, signal } = options;
    if (!(chunkSeconds > 0)) {
      throw new TranscriptError("AUDIO_PROCESSING_FAILED", `Invalid chunkSeconds: ${chunkSeconds}`);
    }
    const ffmpeg = await this.binary();

    const dir = join(workDir, "chunks");
    await rm(dir, { recursive: true, force: true });
    await mkdir(dir, { recursive: true });

    // One ffmpeg pass: mono, resampled, encoded and split by the segment muxer.
    const args = [
      "-hide_banner",
      "-nostdin",
      "-y",
      "-i",
      input.path,
      "-vn",
      "-ac",
      "1",
      "-ar",
      String(sampleRate),
      ...codecArgs(format),
      "-f",
      "segment",
      "-segment_time",
      String(chunkSeconds),
      "-reset_timestamps",
      "1",
      join(dir, `chunk_%04d.${format}`),
    ];
    this.logger.debug("ffmpeg: splitting audio", { format, sampleRate, chunkSeconds });
    await runOrThrow(ffmpeg, args, "AUDIO_PROCESSING_FAILED", {
      signal,
      timeoutMs: PREPARE_TIMEOUT_MS,
    });

    const names = (await readdir(dir))
      .filter((name) => name.startsWith("chunk_") && name.endsWith(`.${format}`))
      .sort((a, b) => a.localeCompare(b, "en", { numeric: true }));
    if (names.length === 0) {
      throw new TranscriptError(
        "AUDIO_PROCESSING_FAILED",
        "ffmpeg produced no audio chunks (no audio stream?)",
      );
    }

    // Offsets use the segment index. Only the tail chunk can be dropped, so indices stay valid.
    const probed: AudioChunk[] = [];
    for (const [index, name] of names.entries()) {
      const path = join(dir, name);
      // Segment headers can carry the source's total duration (FLAC), so measure by decoding.
      const durationSeconds =
        (await this.decodedDuration(path, signal)) ?? (await this.probeDuration(path, signal));
      probed.push({
        path,
        format,
        sampleRate,
        offsetSeconds: index * chunkSeconds,
        durationSeconds,
      });
    }

    const kept =
      probed.length === 1 ? probed : probed.filter((c) => c.durationSeconds >= MIN_CHUNK_SECONDS);
    if (kept.length === 0) {
      throw new TranscriptError(
        "AUDIO_PROCESSING_FAILED",
        "ffmpeg produced only empty audio chunks (no audio stream?)",
      );
    }
    this.logger.debug("ffmpeg: audio prepared", {
      chunks: kept.length,
      dropped: probed.length - kept.length,
    });
    return kept;
  }

  async decodeToFloat32(
    path: string,
    sampleRate: number,
    signal?: AbortSignal,
  ): Promise<Float32Array> {
    const ffmpeg = await this.binary();
    const result = await runOrThrow(
      ffmpeg,
      [
        "-hide_banner",
        "-nostdin",
        "-i",
        path,
        "-vn",
        "-ac",
        "1",
        "-ar",
        String(sampleRate),
        "-f",
        "f32le",
        "-",
      ],
      "AUDIO_PROCESSING_FAILED",
      { signal, binaryStdout: true, timeoutMs: DECODE_TIMEOUT_MS },
    );
    const buf = result.stdoutBuffer;
    // Copy into a fresh, aligned ArrayBuffer (Buffer may be a view into a shared pool).
    const usable = buf.byteLength - (buf.byteLength % Float32Array.BYTES_PER_ELEMENT);
    const aligned = buf.buffer.slice(buf.byteOffset, buf.byteOffset + usable);
    return new Float32Array(aligned);
  }
}
