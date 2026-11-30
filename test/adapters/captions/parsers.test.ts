import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  dedupeRollingCaptions,
  parseJson3,
  parseTimedTextXml,
  parseVtt,
} from "../../../src/adapters/captions/parsers.js";

const fixture = (name: string): string =>
  readFileSync(new URL(`../../fixtures/${name}`, import.meta.url), "utf8");

describe("parseJson3", () => {
  it("parses the fixture: skips events without segs/start, handles newline segs", () => {
    expect(parseJson3(fixture("captions.json3"))).toEqual([
      { start: 0.5, end: 3, text: "Hello world" },
      { start: 3.5, end: 5.5, text: "line one line two" },
      { start: 6, end: 6, text: "no duration" },
      { start: 7, end: 8, text: "spaced out" },
    ]);
  });

  it("accepts an already-decoded object", () => {
    expect(
      parseJson3({ events: [{ tStartMs: 1000, dDurationMs: 500, segs: [{ utf8: "hi" }] }] }),
    ).toEqual([{ start: 1, end: 1.5, text: "hi" }]);
  });

  it("drops events whose text is only whitespace", () => {
    expect(
      parseJson3({
        events: [{ tStartMs: 0, dDurationMs: 5, segs: [{ utf8: "\n" }, { utf8: " " }] }],
      }),
    ).toEqual([]);
  });

  it("tolerates malformed segs", () => {
    expect(
      parseJson3({
        events: [{ tStartMs: 0, dDurationMs: 1000, segs: [null, { utf8: 5 }, { utf8: "ok" }] }],
      }),
    ).toEqual([{ start: 0, end: 1, text: "ok" }]);
  });

  it.each([
    ["empty string", ""],
    ["invalid JSON", "{nope"],
    ["null", "null"],
    ["array", "[]"],
    ["no events", "{}"],
    ["events not an array", '{"events": 3}'],
    ["number", 42],
    ["undefined", undefined],
  ])("returns [] for %s", (_n, input) => {
    expect(parseJson3(input as string)).toEqual([]);
  });
});

describe("parseTimedTextXml", () => {
  it("parses srv1 with double-encoded entities", () => {
    expect(parseTimedTextXml(fixture("captions-srv1.xml"))).toEqual([
      { start: 0.5, end: 2.75, text: "It's a test & more" },
      { start: 3, end: 4.5, text: 'Single "quoted" <i>kept</i>' },
      { start: 5, end: 5, text: "No duration" },
    ]);
  });

  it("parses srv3 <s> tags and millisecond times", () => {
    expect(parseTimedTextXml(fixture("captions-srv3.xml"))).toEqual([
      { start: 1.2, end: 4.6, text: "Hello brave new world" },
      { start: 5, end: 6, text: "It's fine" },
      { start: 8, end: 10, text: "Plain & simple" },
    ]);
  });

  it("decodes numeric entities (decimal and hex) and ignores unknown ones", () => {
    const xml =
      '<transcript><text start="0" dur="1">&#65;&#x42; &unknown; &#0;</text></transcript>';
    expect(parseTimedTextXml(xml)).toEqual([{ start: 0, end: 1, text: "AB &unknown; &#0;" }]);
  });

  it.each([
    ["empty", ""],
    ["plain text", "hello"],
    ["unrelated xml", "<root><a/></root>"],
    ["html error page", "<html><body>Not found</body></html>"],
  ])("returns [] for %s", (_n, input) => {
    expect(parseTimedTextXml(input)).toEqual([]);
  });
});

describe("parseVtt", () => {
  it("strips cue settings, inline tags, entities; handles comma and hour timestamps", () => {
    expect(parseVtt(fixture("captions.vtt"))).toEqual([
      { start: 1, end: 3.5, text: "Hello world" },
      { start: 3.5, end: 5, text: ">> Second & third" },
      { start: 65.25, end: 66, text: "Comma separator" },
      { start: 3600, end: 3602, text: "Hour mark" },
    ]);
  });

  it("does not end a cue at a whitespace-only line (YouTube auto-caption layout)", () => {
    const vtt =
      "WEBVTT\n\n00:00:01.000 --> 00:00:02.000 align:start position:0%\n \nhello there\n\n";
    expect(parseVtt(vtt)).toEqual([{ start: 1, end: 2, text: "hello there" }]);
  });

  it("handles CRLF line endings", () => {
    const vtt = "WEBVTT\r\n\r\n00:00:01.000 --> 00:00:02.000\r\nHi there\r\n\r\n";
    expect(parseVtt(vtt)).toEqual([{ start: 1, end: 2, text: "Hi there" }]);
  });

  it("joins multi-line cues", () => {
    const vtt = "WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nline A\nline B\n";
    expect(parseVtt(vtt)).toEqual([{ start: 1, end: 2, text: "line A line B" }]);
  });

  it("dedupes YouTube rolling auto-captions", () => {
    expect(parseVtt(fixture("captions-rolling.vtt"))).toEqual([
      { start: 0, end: 2, text: "this is the first" },
      { start: 2.01, end: 4, text: "line of text" },
      { start: 4.01, end: 6, text: "and a new one" },
    ]);
  });

  it.each([
    ["empty", ""],
    ["header only", "WEBVTT\n\n"],
    ["invalid", "this is not vtt"],
    ["cue with no text", "WEBVTT\n\n00:00:01.000 --> 00:00:02.000\n\n"],
  ])("returns [] for %s", (_n, input) => {
    expect(parseVtt(input)).toEqual([]);
  });
});

describe("dedupeRollingCaptions", () => {
  const seg = (start: number, text: string) => ({ start, end: start + 1, text });

  it("removes the overlapping prefix and fully repeated cues", () => {
    expect(
      dedupeRollingCaptions([seg(0, "a b c"), seg(1, "b c d e"), seg(2, "b c d e"), seg(3, "f")]),
    ).toEqual([seg(0, "a b c"), seg(1, "d e"), seg(3, "f")]);
  });

  it("keeps unrelated cues and skips empty ones", () => {
    expect(dedupeRollingCaptions([seg(0, "one"), seg(1, "  "), seg(2, "two")])).toEqual([
      seg(0, "one"),
      seg(2, "two"),
    ]);
  });

  it("is case-sensitive", () => {
    expect(dedupeRollingCaptions([seg(0, "Hello"), seg(1, "hello again")])).toEqual([
      seg(0, "Hello"),
      seg(1, "hello again"),
    ]);
  });

  it("returns [] for no input", () => {
    expect(dedupeRollingCaptions([])).toEqual([]);
  });
});
