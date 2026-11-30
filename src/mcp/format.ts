import { formatTimestamp, segmentsToSrt, segmentsToTimestampedText } from "../domain/text.js";
import type { Transcript } from "../domain/types.js";

export const OUTPUT_FORMATS = ["text", "timestamped", "srt", "json"] as const;
export type OutputFormat = (typeof OUTPUT_FORMATS)[number];

/** Short metadata header so the model knows what it is reading. */
export const transcriptHeader = (t: Transcript): string => {
  const lines = [
    t.video.title ? `Title: ${t.video.title}` : undefined,
    t.video.author ? `Author: ${t.video.author}` : undefined,
    `URL: ${t.video.url}`,
    t.video.durationSeconds ? `Duration: ${formatTimestamp(t.video.durationSeconds)}` : undefined,
    t.origin === "captions"
      ? `Source: ${t.captionKind === "manual" ? "published" : "auto-generated"} captions (${t.provider})`
      : `Source: speech-to-text via ${t.provider}${t.model ? ` (${t.model})` : ""}`,
    t.language ? `Language: ${t.language}` : undefined,
  ];
  return lines.filter(Boolean).join("\n");
};

export const renderTranscript = (t: Transcript, format: OutputFormat): string => {
  switch (format) {
    case "json":
      return JSON.stringify(t, null, 2);
    case "srt":
      return segmentsToSrt(t.segments);
    case "timestamped":
      return `${transcriptHeader(t)}\n\n${segmentsToTimestampedText(t.segments)}`;
    default:
      return `${transcriptHeader(t)}\n\n${t.text}`;
  }
};
