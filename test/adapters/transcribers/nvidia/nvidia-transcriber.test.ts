import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NvidiaTranscriber } from "../../../../src/adapters/transcribers/nvidia/nvidia-transcriber.js";
import type {
  RivaRecognizeParams,
  RivaResult,
} from "../../../../src/adapters/transcribers/nvidia/riva-client.js";
import { TranscriptError } from "../../../../src/domain/errors.js";
import type { AudioChunk } from "../../../../src/domain/types.js";
import { silentLogger } from "../../helpers.js";
import { makeTempDir } from "../../temp.js";
import { chunk, fmtChunk, riff } from "./wav-builder.js";

const word = (w: string, startMs: number, endMs: number) => ({ word: w, startMs, endMs });

const retryable = (): TranscriptError =>
  new TranscriptError("TRANSCRIPTION_FAILED", "rate limited", {
    cause: { grpcCode: 8, details: "x", retryable: true },
  });
const fatal = (): TranscriptError =>
  new TranscriptError("TRANSCRIPTION_FAILED", "bad key", {
    cause: { grpcCode: 16, details: "x", retryable: false },
  });

const makeChunk = async (
  opts: { bits?: number; channels?: number; sampleRate?: number; bytes?: number } = {},
): Promise<AudioChunk> => {
  const dir = await makeTempDir();
  const path = join(dir, "c.wav");
  const pcm = Buffer.alloc(opts.bytes ?? 3200, 1);
  await writeFile(
    path,
    riff(
      fmtChunk({ bits: opts.bits, channels: opts.channels, sampleRate: opts.sampleRate }),
      chunk("data", pcm),
    ),
  );
  return {
    path,
    format: "wav",
    sampleRate: opts.sampleRate ?? 16000,
    offsetSeconds: 0,
    durationSeconds: 7,
  };
};

const config = (extra: Record<string, unknown> = {}) => ({
  apiKey: "nvapi-key",
  server: "grpc.example:443",
  ...extra,
});

const make = (
  recognize: (p: RivaRecognizeParams) => Promise<RivaResult[]>,
  cfg: Record<string, unknown> = {},
) => {
  const fn = vi.fn(recognize);
  return { t: new NvidiaTranscriber(config(cfg), silentLogger(), fn), fn };
};

/** Yield to real I/O until `cond` holds (setImmediate is not faked). */
const until = async (cond: () => boolean): Promise<void> => {
  // Bounded by real elapsed time (Date is not faked), not by iteration count:
  // slow CI runners need many more turns of the event loop for file I/O.
  const deadline = Date.now() + 10_000;
  while (!cond() && Date.now() < deadline) await new Promise((r) => setImmediate(r));
  if (!cond()) throw new Error("condition not reached");
};

describe("NvidiaTranscriber", () => {
  it("exposes port metadata", () => {
    const { t } = make(async () => []);
    expect(t.id).toBe("nvidia");
    expect(t.defaultModel).toBe("whisper-large-v3");
    expect(t.models).toContain("parakeet-ctc-1.1b-asr");
    expect(t.requirements).toEqual({ format: "wav", sampleRate: 16000, maxChunkSeconds: 60 });
    expect(make(async () => [], { model: "parakeet-ctc-1.1b-asr" }).t.defaultModel).toBe(
      "parakeet-ctc-1.1b-asr",
    );
  });

  it("sends the right params to recognize", async () => {
    const c = await makeChunk({ bytes: 6400 });
    const { t, fn } = make(async () => [{ transcript: "hi", words: [] }]);
    const signal = new AbortController().signal;
    await t.transcribe(c, { signal });
    const p = fn.mock.calls[0]?.[0];
    expect(p).toMatchObject({
      server: "grpc.example:443",
      apiKey: "nvapi-key",
      functionId: "b702f636-f60c-4a3d-a6f4-f3568c13bd7d",
      sampleRate: 16000,
      languageCode: "multi",
      enableWordTimeOffsets: true,
      signal,
    });
    expect(p?.audio.length).toBe(6400);
  });

  it("segments words at sentence-final punctuation", async () => {
    const c = await makeChunk();
    const { t } = make(async () => [
      {
        transcript: "Hello world. How are you?",
        words: [
          word("Hello", 0, 400),
          word("world.", 400, 900),
          word("How", 1500, 1700),
          word("are", 1700, 1900),
          word("you?", 1900, 2500),
        ],
        languageCode: "en",
      },
    ]);
    const r = await t.transcribe(c, {});
    expect(r.segments).toEqual([
      { start: 0, end: 0.9, text: "Hello world." },
      { start: 1.5, end: 2.5, text: "How are you?" },
    ]);
    expect(r.text).toBe("Hello world. How are you?");
  });

  it("treats quotes/brackets after punctuation as sentence end", async () => {
    const c = await makeChunk();
    const { t } = make(async () => [
      { transcript: "x", words: [word('"Yes!"', 0, 500), word("next", 600, 900)] },
    ]);
    const r = await t.transcribe(c, {});
    expect(r.segments.map((s) => s.text)).toEqual(['"Yes!"', "next"]);
  });

  it("breaks segments at 12 seconds without punctuation", async () => {
    const c = await makeChunk();
    const words = Array.from({ length: 30 }, (_, i) => word(`w${i}`, i * 1000, i * 1000 + 900));
    const { t } = make(async () => [{ transcript: "t", words }]);
    const r = await t.transcribe(c, {});
    expect(r.segments.length).toBeGreaterThan(1);
    for (const s of r.segments) expect(s.end - s.start).toBeLessThan(13);
    expect(r.segments.map((s) => s.text).join(" ")).toBe(words.map((w) => w.word).join(" "));
    expect(r.segments[0]?.start).toBe(0);
  });

  it("falls back to one segment spanning the chunk when there are no word timings", async () => {
    const c = await makeChunk();
    const { t } = make(async () => [
      { transcript: " first ", words: [] },
      { transcript: "", words: [] },
      { transcript: "second", words: [] },
    ]);
    const r = await t.transcribe(c, {});
    expect(r.text).toBe("first second");
    expect(r.segments).toEqual([{ start: 0, end: 7, text: "first second" }]);
  });

  it("returns empty text/segments for an empty result", async () => {
    const c = await makeChunk();
    const { t } = make(async () => []);
    expect(await t.transcribe(c, {})).toEqual({ text: "", segments: [] });
  });

  describe("language reporting", () => {
    it("uses the language detected by the server", async () => {
      const c = await makeChunk();
      const { t } = make(async () => [{ transcript: "oi", words: [], languageCode: "pt" }]);
      expect((await t.transcribe(c, {})).language).toBe("pt");
    });

    it("falls back to the hint (normalised to the Riva code) when the server reports none", async () => {
      const c = await makeChunk();
      const { t, fn } = make(async () => [{ transcript: "oi", words: [] }]);
      const r = await t.transcribe(c, { language: "pt-BR" });
      expect(fn.mock.calls[0]?.[0].languageCode).toBe("pt");
      expect(r.language).toBe("pt");
    });

    it('never reports "multi" as the language', async () => {
      const c = await makeChunk();
      const { t } = make(async () => [{ transcript: "oi", words: [] }]);
      const r = await t.transcribe(c, {});
      expect(r.language).toBeUndefined();
      expect("language" in r).toBe(false);
    });

    it("English-only model reports en-US", async () => {
      const c = await makeChunk();
      const { t, fn } = make(async () => [{ transcript: "hi", words: [] }]);
      const r = await t.transcribe(c, { model: "parakeet-ctc-1.1b-asr", language: "pt" });
      expect(fn.mock.calls[0]?.[0].languageCode).toBe("en-US");
      expect(r.language).toBe("en-US");
    });
  });

  describe("functionId override", () => {
    it("applies to the default model", async () => {
      const c = await makeChunk();
      const { t, fn } = make(async () => [], { functionId: "custom-fn" });
      await t.transcribe(c, {});
      expect(fn.mock.calls[0]?.[0].functionId).toBe("custom-fn");
    });

    it("does not apply to an explicitly requested different model", async () => {
      const c = await makeChunk();
      const { t, fn } = make(async () => [], { functionId: "custom-fn" });
      await t.transcribe(c, { model: "parakeet-ctc-1.1b-asr" });
      expect(fn.mock.calls[0]?.[0].functionId).toBe("1598d209-5e27-4d3c-8079-4751568b1081");
    });

    it("lets an unknown configured default model work through the override", async () => {
      const c = await makeChunk();
      const { t, fn } = make(async () => [], { model: "custom", functionId: "custom-fn" });
      await t.transcribe(c, {});
      expect(fn.mock.calls[0]?.[0].functionId).toBe("custom-fn");
    });

    it("an unknown model without override -> PROVIDER_NOT_AVAILABLE", async () => {
      const c = await makeChunk();
      const { t, fn } = make(async () => []);
      await expect(t.transcribe(c, { model: "mystery" })).rejects.toMatchObject({
        code: "PROVIDER_NOT_AVAILABLE",
      });
      expect(fn).not.toHaveBeenCalled();
    });
  });

  describe("input validation", () => {
    it("rejects stereo and non-16-bit audio", async () => {
      const { t, fn } = make(async () => []);
      await expect(t.transcribe(await makeChunk({ channels: 2 }), {})).rejects.toMatchObject({
        code: "AUDIO_PROCESSING_FAILED",
      });
      await expect(t.transcribe(await makeChunk({ bits: 24 }), {})).rejects.toMatchObject({
        code: "AUDIO_PROCESSING_FAILED",
      });
      expect(fn).not.toHaveBeenCalled();
    });

    it("rejects a missing file and a non-WAV file", async () => {
      const { t } = make(async () => []);
      const c = await makeChunk();
      await expect(t.transcribe({ ...c, path: `${c.path}.missing` }, {})).rejects.toMatchObject({
        code: "AUDIO_PROCESSING_FAILED",
      });
      await writeFile(c.path, "not a wav");
      await expect(t.transcribe(c, {})).rejects.toMatchObject({ code: "AUDIO_PROCESSING_FAILED" });
    });

    it("rejects with ABORTED when already aborted", async () => {
      const { t, fn } = make(async () => []);
      const ctrl = new AbortController();
      ctrl.abort();
      await expect(t.transcribe(await makeChunk(), { signal: ctrl.signal })).rejects.toMatchObject({
        code: "ABORTED",
      });
      expect(fn).not.toHaveBeenCalled();
    });
  });

  describe("retries", () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it("retries once on a retryable error, then succeeds", async () => {
      const c = await makeChunk();
      let n = 0;
      const { t, fn } = make(async () => {
        if (++n === 1) throw retryable();
        return [{ transcript: "ok", words: [] }];
      });
      const pending = t.transcribe(c, {});
      await until(() => fn.mock.calls.length === 1);
      await vi.advanceTimersByTimeAsync(2500);
      expect((await pending).text).toBe("ok");
      expect(fn).toHaveBeenCalledTimes(2);
    });

    it("gives up after a single retry", async () => {
      const c = await makeChunk();
      const { t, fn } = make(async () => {
        throw retryable();
      });
      const pending = t.transcribe(c, {});
      const assertion = expect(pending).rejects.toMatchObject({ code: "TRANSCRIPTION_FAILED" });
      await until(() => fn.mock.calls.length === 1);
      await vi.advanceTimersByTimeAsync(5000);
      await assertion;
      expect(fn).toHaveBeenCalledTimes(2);
    });

    it("does not retry non-retryable errors", async () => {
      const c = await makeChunk();
      const { t, fn } = make(async () => {
        throw fatal();
      });
      await expect(t.transcribe(c, {})).rejects.toThrow("bad key");
      expect(fn).toHaveBeenCalledTimes(1);
    });

    it("does not retry unknown (non-TranscriptError) errors", async () => {
      const c = await makeChunk();
      const { t, fn } = make(async () => {
        throw new Error("weird");
      });
      await expect(t.transcribe(c, {})).rejects.toThrow("weird");
      expect(fn).toHaveBeenCalledTimes(1);
    });

    it("aborting during the retry delay rejects with ABORTED", async () => {
      const c = await makeChunk();
      const ctrl = new AbortController();
      const { t, fn } = make(async () => {
        throw retryable();
      });
      const pending = t.transcribe(c, { signal: ctrl.signal });
      const assertion = expect(pending).rejects.toMatchObject({ code: "ABORTED" });
      await until(() => fn.mock.calls.length === 1);
      await vi.advanceTimersByTimeAsync(500);
      ctrl.abort();
      await assertion;
      expect(fn).toHaveBeenCalledTimes(1);
    });
  });
});
