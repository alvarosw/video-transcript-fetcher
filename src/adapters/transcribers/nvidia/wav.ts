/**
 * Minimal RIFF/WAVE reader: walks the chunk list (no fixed 44-byte header assumption)
 * and returns the raw PCM payload of the "data" chunk.
 */
import { TranscriptError } from "../../../domain/errors.js";

export interface WavPcm {
  pcm: Buffer;
  sampleRate: number;
  channels: number;
  bitsPerSample: number;
}

const WAVE_FORMAT_PCM = 1;
const WAVE_FORMAT_EXTENSIBLE = 0xfffe;

function fail(message: string): never {
  throw new TranscriptError("AUDIO_PROCESSING_FAILED", `Invalid WAV audio: ${message}`);
}

export const extractPcmFromWav = (buf: Buffer): WavPcm => {
  if (
    buf.length < 12 ||
    buf.toString("ascii", 0, 4) !== "RIFF" ||
    buf.toString("ascii", 8, 12) !== "WAVE"
  ) {
    fail("not a RIFF/WAVE file");
  }

  let format: { sampleRate: number; channels: number; bitsPerSample: number } | undefined;
  let pcm: Buffer | undefined;

  let offset = 12;
  while (offset + 8 <= buf.length) {
    const id = buf.toString("ascii", offset, offset + 4);
    const size = buf.readUInt32LE(offset + 4);
    const body = offset + 8;

    if (id === "fmt ") {
      if (body + 16 > buf.length) fail("truncated fmt chunk");
      let tag = buf.readUInt16LE(body);
      if (tag === WAVE_FORMAT_EXTENSIBLE && size >= 26 && body + 26 <= buf.length) {
        // WAVE_FORMAT_EXTENSIBLE: the real format tag is the first 2 bytes of the sub-format GUID.
        tag = buf.readUInt16LE(body + 24);
      }
      if (tag !== WAVE_FORMAT_PCM) {
        fail(`audio format tag ${tag} is not PCM (only uncompressed PCM is supported)`);
      }
      format = {
        channels: buf.readUInt16LE(body + 2),
        sampleRate: buf.readUInt32LE(body + 4),
        bitsPerSample: buf.readUInt16LE(body + 14),
      };
    } else if (id === "data") {
      // Streaming writers leave the size as 0 or 0xFFFFFFFF: take the rest of the file.
      const unknownSize = size === 0 || size === 0xffffffff;
      const end = unknownSize || body + size > buf.length ? buf.length : body + size;
      pcm = buf.subarray(body, end);
      if (unknownSize) break;
    }

    if (format && pcm) break;
    // RIFF chunks are word-aligned: odd-sized chunks carry one padding byte.
    offset = body + size + (size % 2);
  }

  if (!format) fail("missing fmt chunk");
  if (!pcm) fail("missing data chunk");
  if (format.channels < 1 || format.sampleRate < 1 || format.bitsPerSample < 1) {
    fail("invalid fmt chunk values");
  }

  const frameBytes = format.channels * Math.ceil(format.bitsPerSample / 8);
  const usable = pcm.subarray(0, pcm.length - (pcm.length % frameBytes));
  return { pcm: usable, ...format };
};
