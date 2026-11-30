import { describe, expect, it } from "vitest";
import type { Transcript } from "../../src/domain/types.js";
import { renderTranscript, transcriptHeader } from "../../src/mcp/format.js";

const base: Transcript = {
  video: {
    platform: "youtube",
    id: "x",
    url: "https://youtu.be/x",
    title: "My Video",
    author: "Me",
    durationSeconds: 3725,
  },
  origin: "captions",
  provider: "innertube",
  language: "en",
  captionKind: "auto",
  text: "hello world",
  segments: [
    { start: 0, end: 1, text: "hello" },
    { start: 65, end: 66.5, text: "world" },
  ],
};

describe("transcriptHeader", () => {
  it("renders full metadata for captions", () => {
    expect(transcriptHeader(base)).toBe(
      [
        "Title: My Video",
        "Author: Me",
        "URL: https://youtu.be/x",
        "Duration: 01:02:05",
        "Source: auto-generated captions (innertube)",
        "Language: en",
      ].join("\n"),
    );
  });
  it("says published for manual captions and omits missing fields", () => {
    const h = transcriptHeader({
      ...base,
      video: { platform: "youtube", id: "x", url: "u" },
      captionKind: "manual",
      language: undefined,
    });
    expect(h).toBe("URL: u\nSource: published captions (innertube)");
  });
  it("describes speech-to-text with model", () => {
    const h = transcriptHeader({ ...base, origin: "speech-to-text", provider: "groq", model: "w" });
    expect(h).toContain("Source: speech-to-text via groq (w)");
  });
});

describe("renderTranscript", () => {
  it("text", () => {
    expect(renderTranscript(base, "text")).toBe(`${transcriptHeader(base)}\n\nhello world`);
  });
  it("timestamped", () => {
    expect(renderTranscript(base, "timestamped")).toBe(
      `${transcriptHeader(base)}\n\n[00:00] hello\n[01:05] world`,
    );
  });
  it("srt has no header", () => {
    expect(renderTranscript(base, "srt")).toBe(
      "1\n00:00:00,000 --> 00:00:01,000\nhello\n\n2\n00:01:05,000 --> 00:01:06,500\nworld\n",
    );
  });
  it("json round-trips", () => {
    expect(JSON.parse(renderTranscript(base, "json"))).toEqual(base);
  });
});
