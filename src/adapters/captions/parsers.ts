/**
 * Parsers for the caption formats published by YouTube:
 * - json3 (`fmt=json3`), srv1 and srv3 timed-text XML, and WebVTT (yt-dlp output).
 * All parsers are pure: they take text/objects and return TranscriptSegment[].
 */
import { cleanText } from "../../domain/text.js";
import type { TranscriptSegment } from "../../domain/types.js";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const NAMED_ENTITIES = new Map<string, string>([
  ["amp", "&"],
  ["lt", "<"],
  ["gt", ">"],
  ["quot", '"'],
  ["apos", "'"],
  ["nbsp", " "],
]);

const codePointOr = (codePoint: number, fallback: string): string =>
  Number.isInteger(codePoint) && codePoint > 0 && codePoint <= 0x10ffff
    ? String.fromCodePoint(codePoint)
    : fallback;

const decodeOnce = (text: string): string =>
  text.replace(/&(#[xX][0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);/g, (match, body: string) => {
    if (body[1] === "x" || body[1] === "X") return codePointOr(parseInt(body.slice(2), 16), match);
    if (body.startsWith("#")) return codePointOr(parseInt(body.slice(1), 10), match);
    return NAMED_ENTITIES.get(body) ?? match;
  });

/**
 * Decode XML/HTML entities. YouTube double-encodes timed-text (`&amp;#39;` for an
 * apostrophe), so decoding repeats until the text is stable (at most 3 passes).
 */
const decodeEntities = (text: string): string => {
  let current = text;
  for (let pass = 0; pass < 3; pass++) {
    const next = decodeOnce(current);
    if (next === current) break;
    current = next;
  }
  return current;
};

/** Remove markup tags. Must run BEFORE decodeEntities so escaped `&lt;` survives. */
const stripTags = (markup: string): string => markup.replace(/<[^>]*>/g, "");

const toPlainText = (markup: string): string => cleanText(decodeEntities(stripTags(markup)));

const parseAttributes = (raw: string): Record<string, string> => {
  const attrs: Record<string, string> = {};
  for (const match of raw.matchAll(/([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
    attrs[match[1] ?? ""] = match[2] ?? match[3] ?? "";
  }
  return attrs;
};

/**
 * Parse YouTube json3 captions: `{ events: [{ tStartMs, dDurationMs, segs: [{ utf8 }] }] }`.
 * Accepts the raw JSON text or an already-decoded object. Invalid input yields [].
 */
export const parseJson3 = (json: string | unknown): TranscriptSegment[] => {
  let data: unknown = json;
  if (typeof json === "string") {
    try {
      data = JSON.parse(json);
    } catch {
      return [];
    }
  }
  if (!isRecord(data) || !Array.isArray(data.events)) return [];

  const segments: TranscriptSegment[] = [];
  for (const event of data.events) {
    if (!isRecord(event) || !Array.isArray(event.segs)) continue;
    if (typeof event.tStartMs !== "number" || !Number.isFinite(event.tStartMs)) continue;

    // Whitespace-only segs (usually "\n") become a single space separator.
    const text = cleanText(
      event.segs
        .map((seg: unknown) => {
          const utf8 = isRecord(seg) && typeof seg.utf8 === "string" ? seg.utf8 : "";
          return utf8.trim() === "" ? " " : utf8;
        })
        .join(""),
    );
    if (!text) continue;

    const durationMs = typeof event.dDurationMs === "number" ? event.dDurationMs : 0;
    segments.push({
      start: event.tStartMs / 1000,
      end: (event.tStartMs + durationMs) / 1000,
      text,
    });
  }
  return segments;
};

/**
 * Parse YouTube timed-text XML in both flavours:
 * - srv1: `<transcript><text start="1.2" dur="3.4">…</text></transcript>` (seconds)
 * - srv3: `<timedtext format="3"><body><p t="1200" d="3400">…<s>word</s>…</p></body></timedtext>` (ms)
 */
export const parseTimedTextXml = (xml: string): TranscriptSegment[] => {
  const segments: TranscriptSegment[] = [];
  for (const match of xml.matchAll(/<(p|text)\b([^>]*)>([\s\S]*?)<\/\1>/g)) {
    const tag = match[1];
    const attrs = parseAttributes(match[2] ?? "");
    const inner = match[3] ?? "";

    const isSrv3 = tag === "p";
    const toSeconds = (value: string | undefined, msFactor: number): number | undefined => {
      if (value === undefined || value.trim() === "") return undefined;
      const n = Number(value);
      return Number.isFinite(n) ? n / msFactor : undefined;
    };
    const start = isSrv3 ? toSeconds(attrs.t, 1000) : toSeconds(attrs.start, 1);
    if (start === undefined) continue;
    const duration = (isSrv3 ? toSeconds(attrs.d, 1000) : toSeconds(attrs.dur, 1)) ?? 0;

    const text = toPlainText(inner);
    if (!text) continue;
    segments.push({ start, end: start + duration, text });
  }
  return segments;
};

/** `HH:MM:SS.mmm`, `MM:SS.mmm`, with `.` or `,` as decimal separator. */
const TIMESTAMP = "(?:\\d+:)?\\d{1,2}:\\d{2}[.,]\\d{1,3}";
const CUE_TIMING = new RegExp(`(${TIMESTAMP})\\s*-->\\s*(${TIMESTAMP})`);

const parseTimestamp = (value: string): number => {
  const parts = value.replace(",", ".").split(":").map(Number);
  let seconds = 0;
  for (const part of parts) seconds = seconds * 60 + part;
  return seconds;
};

/**
 * Parse WebVTT (as written by yt-dlp). Cue settings and inline tags such as `<c>` or
 * `<00:00:01.000>` are dropped. YouTube auto-caption "rolling" repeats are removed.
 */
export const parseVtt = (vtt: string): TranscriptSegment[] => {
  const lines = vtt.split(/\r?\n/);
  const cues: TranscriptSegment[] = [];

  for (let i = 0; i < lines.length; i++) {
    const timing = CUE_TIMING.exec(lines[i] ?? "");
    if (!timing) continue;

    const textLines: string[] = [];
    let j = i + 1;
    // A cue ends at a truly empty line. YouTube auto-captions put a single-space line
    // (" ") before the text line, which must not terminate the cue.
    while (j < lines.length && (lines[j] ?? "") !== "") {
      textLines.push(lines[j] ?? "");
      j++;
    }
    i = j;

    const text = toPlainText(textLines.join(" "));
    if (!text) continue;
    cues.push({
      start: parseTimestamp(timing[1] ?? "0"),
      end: parseTimestamp(timing[2] ?? "0"),
      text,
    });
  }
  return dedupeRollingCaptions(cues);
};

/**
 * YouTube auto-captions repeat the previous line at the start of the next cue
 * ("rolling" captions). For each segment, drop the leading words that are the
 * suffix of the previous cue, and drop segments that end up empty.
 * Matching is word-based and case-sensitive. A single overlapping word is enough,
 * which can (rarely) remove a genuine repeated word at a cue boundary.
 */
export const dedupeRollingCaptions = (
  segments: readonly TranscriptSegment[],
): TranscriptSegment[] => {
  const result: TranscriptSegment[] = [];
  let previous: string[] = [];

  for (const segment of segments) {
    const current = cleanText(segment.text)
      .split(" ")
      .filter((w) => w.length > 0);
    if (current.length === 0) continue;

    let overlap = 0;
    for (let k = Math.min(previous.length, current.length); k >= 1; k--) {
      let matches = true;
      for (let x = 0; x < k; x++) {
        if (previous[previous.length - k + x] !== current[x]) {
          matches = false;
          break;
        }
      }
      if (matches) {
        overlap = k;
        break;
      }
    }

    previous = current;
    const fresh = current.slice(overlap).join(" ");
    if (fresh) result.push({ start: segment.start, end: segment.end, text: fresh });
  }
  return result;
};
