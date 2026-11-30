import { describe, expect, it } from "vitest";
import { extractPcmFromWav } from "../../../../src/adapters/transcribers/nvidia/wav.js";
import { chunk, fmtChunk, riff } from "./wav-builder.js";

const samples = (n: number): Buffer => {
  const b = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) b.writeInt16LE(i - 50, i * 2);
  return b;
};

describe("extractPcmFromWav", () => {
  it("parses a standard 44-byte header file", () => {
    const pcm = samples(100);
    const wav = riff(fmtChunk({}), chunk("data", pcm));
    expect(wav.length).toBe(44 + pcm.length);
    const out = extractPcmFromWav(wav);
    expect(out).toMatchObject({ sampleRate: 16000, channels: 1, bitsPerSample: 16 });
    expect(out.pcm.equals(pcm)).toBe(true);
  });

  it("skips an extra LIST chunk before data", () => {
    const pcm = samples(10);
    const list = chunk("LIST", Buffer.from("INFOISFT\x0e\0\0\0Lavf60.16.100\0", "binary"));
    const out = extractPcmFromWav(riff(fmtChunk({ sampleRate: 22050 }), list, chunk("data", pcm)));
    expect(out.sampleRate).toBe(22050);
    expect(out.pcm.equals(pcm)).toBe(true);
  });

  it("handles odd-sized chunks (padding byte) before data", () => {
    const pcm = samples(8);
    const odd = chunk("junk", Buffer.from([1, 2, 3, 4, 5])); // odd size -> padded
    const out = extractPcmFromWav(riff(odd, fmtChunk({}), odd, chunk("data", pcm)));
    expect(out.pcm.equals(pcm)).toBe(true);
  });

  it("treats data size 0xFFFFFFFF (streamed output) as 'rest of file'", () => {
    const pcm = samples(20);
    const out = extractPcmFromWav(riff(fmtChunk({}), chunk("data", pcm, 0xffffffff)));
    expect(out.pcm.equals(pcm)).toBe(true);
  });

  it("treats data size 0 as 'rest of file' too", () => {
    const pcm = samples(5);
    const out = extractPcmFromWav(riff(fmtChunk({}), chunk("data", pcm, 0)));
    expect(out.pcm.equals(pcm)).toBe(true);
  });

  it("clamps a data size larger than the file", () => {
    const pcm = samples(5);
    const out = extractPcmFromWav(riff(fmtChunk({}), chunk("data", pcm, 99999)));
    expect(out.pcm.equals(pcm)).toBe(true);
  });

  it("works when data comes before fmt", () => {
    const pcm = samples(5);
    const out = extractPcmFromWav(riff(chunk("data", pcm), fmtChunk({ sampleRate: 8000 })));
    expect(out.sampleRate).toBe(8000);
    expect(out.pcm.equals(pcm)).toBe(true);
  });

  it("drops a trailing partial frame", () => {
    const pcm = Buffer.concat([samples(4), Buffer.from([9])]);
    const out = extractPcmFromWav(riff(fmtChunk({}), chunk("data", pcm)));
    expect(out.pcm.length).toBe(8);
  });

  it("drops partial frames for stereo (frame = 4 bytes)", () => {
    const pcm = Buffer.alloc(10);
    const out = extractPcmFromWav(riff(fmtChunk({ channels: 2 }), chunk("data", pcm)));
    expect(out.channels).toBe(2);
    expect(out.pcm.length).toBe(8);
  });

  it("accepts WAVE_FORMAT_EXTENSIBLE with a PCM sub-format", () => {
    const pcm = samples(4);
    const out = extractPcmFromWav(riff(fmtChunk({ extensibleTag: 1 }), chunk("data", pcm)));
    expect(out.pcm.equals(pcm)).toBe(true);
  });

  it("rejects WAVE_FORMAT_EXTENSIBLE with a float sub-format", () => {
    expect(() =>
      extractPcmFromWav(riff(fmtChunk({ extensibleTag: 3 }), chunk("data", samples(4)))),
    ).toThrow(/not PCM/);
  });

  it.each([
    ["IEEE float", 3],
    ["A-law", 6],
    ["mu-law", 7],
    ["ADPCM", 2],
  ])("rejects non-PCM format: %s", (_n, tag) => {
    const wav = riff(fmtChunk({ tag }), chunk("data", samples(4)));
    expect(() => extractPcmFromWav(wav)).toThrow(/not PCM/);
    try {
      extractPcmFromWav(wav);
    } catch (e) {
      expect((e as { code: string }).code).toBe("AUDIO_PROCESSING_FAILED");
    }
  });

  it.each([
    ["empty buffer", Buffer.alloc(0)],
    ["too short", Buffer.from("RIFF")],
    ["not RIFF", Buffer.from("RIFX\0\0\0\0WAVEfmt ")],
    ["not WAVE", Buffer.from("RIFF\0\0\0\0AVI fmt ")],
    ["missing fmt", riff(chunk("data", samples(2)))],
    ["missing data", riff(fmtChunk({}))],
    [
      "truncated fmt",
      Buffer.concat([riff().subarray(0, 12), Buffer.from("fmt \x10\0\0\0\x01\0", "binary")]),
    ],
    ["zero channels", riff(fmtChunk({ channels: 0 }), chunk("data", samples(2)))],
    ["zero sample rate", riff(fmtChunk({ sampleRate: 0 }), chunk("data", samples(2)))],
  ])("rejects %s", (_n, buf) => {
    expect(() => extractPcmFromWav(buf)).toThrow(/Invalid WAV audio/);
  });
});
