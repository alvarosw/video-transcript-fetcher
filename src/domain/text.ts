import type { TranscriptSegment } from "./types.js";

/** Collapse whitespace and trim a caption/transcript fragment. */
export const cleanText = (text: string): string => text.replace(/\s+/g, " ").trim();

/** Join segments into readable plain text. */
export const segmentsToText = (segments: readonly TranscriptSegment[]): string =>
  segments
    .map((s) => cleanText(s.text))
    .filter((t) => t.length > 0)
    .join(" ");

/** Shift segment times by `offset` seconds (used to merge chunk results). */
export const offsetSegments = (
  segments: readonly TranscriptSegment[],
  offset: number,
): TranscriptSegment[] =>
  segments.map((s) => ({ start: s.start + offset, end: s.end + offset, text: s.text }));

const pad = (n: number, width = 2): string => String(n).padStart(width, "0");

/** Format seconds as HH:MM:SS (or MM:SS under one hour). */
export const formatTimestamp = (seconds: number): string => {
  const total = Math.max(0, Math.floor(seconds));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h > 0 ? `${pad(h)}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
};

const srtTime = (seconds: number): string => {
  const ms = Math.max(0, Math.round(seconds * 1000));
  const h = Math.floor(ms / 3_600_000);
  const m = Math.floor((ms % 3_600_000) / 60_000);
  const s = Math.floor((ms % 60_000) / 1000);
  return `${pad(h)}:${pad(m)}:${pad(s)},${pad(ms % 1000, 3)}`;
};

/** Render segments as "[MM:SS] text" lines. */
export const segmentsToTimestampedText = (segments: readonly TranscriptSegment[]): string =>
  segments.map((s) => `[${formatTimestamp(s.start)}] ${cleanText(s.text)}`).join("\n");

/** Render segments as an SRT subtitle document. */
export const segmentsToSrt = (segments: readonly TranscriptSegment[]): string =>
  segments
    .map((s, i) => `${i + 1}\n${srtTime(s.start)} --> ${srtTime(s.end)}\n${cleanText(s.text)}\n`)
    .join("\n");
