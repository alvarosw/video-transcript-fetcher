import { describe, expect, it } from "vitest";
import {
  cleanText,
  formatTimestamp,
  offsetSegments,
  segmentsToSrt,
  segmentsToText,
  segmentsToTimestampedText,
} from "../../src/domain/text.js";

describe("formatTimestamp", () => {
  it.each([
    [0, "00:00"],
    [5, "00:05"],
    [59.9, "00:59"],
    [65, "01:05"],
    [3599, "59:59"],
    [3600, "01:00:00"],
    [3725, "01:02:05"],
    [36000, "10:00:00"],
    [-5, "00:00"],
    [1.999, "00:01"],
  ])("%s -> %s", (input, expected) => {
    expect(formatTimestamp(input)).toBe(expected);
  });
});

describe("segmentsToText / cleanText", () => {
  it("collapses whitespace and drops empty segments", () => {
    expect(
      segmentsToText([
        { start: 0, end: 1, text: "  hello \n world " },
        { start: 1, end: 2, text: "   " },
        { start: 2, end: 3, text: "again" },
      ]),
    ).toBe("hello world again");
  });
  it("returns empty string for no segments", () => {
    expect(segmentsToText([])).toBe("");
    expect(cleanText("\t a  b \n")).toBe("a b");
  });
});

describe("offsetSegments", () => {
  it("shifts without mutating the input", () => {
    const input = [{ start: 1, end: 2, text: "a" }];
    const out = offsetSegments(input, 10.5);
    expect(out).toEqual([{ start: 11.5, end: 12.5, text: "a" }]);
    expect(input[0]?.start).toBe(1);
  });
});

describe("segmentsToTimestampedText", () => {
  it("renders one line per segment", () => {
    expect(
      segmentsToTimestampedText([
        { start: 0, end: 1, text: "one" },
        { start: 3725, end: 3727, text: "  two  words " },
      ]),
    ).toBe("[00:00] one\n[01:02:05] two words");
  });
});

describe("segmentsToSrt", () => {
  it("produces exact SRT with ms rounding", () => {
    const srt = segmentsToSrt([
      { start: 0, end: 1.5, text: "Hello" },
      { start: 3661.2345, end: 3662.9996, text: "World\nline" },
    ]);
    expect(srt).toBe(
      "1\n00:00:00,000 --> 00:00:01,500\nHello\n\n2\n01:01:01,235 --> 01:01:03,000\nWorld line\n",
    );
  });
  it("clamps negatives to zero and handles empty input", () => {
    expect(segmentsToSrt([{ start: -1, end: 0.0004, text: "x" }])).toBe(
      "1\n00:00:00,000 --> 00:00:00,000\nx\n",
    );
    expect(segmentsToSrt([])).toBe("");
  });
});
