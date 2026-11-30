import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createGroqTranscriber,
  createOpenAITranscriber,
  normalizeLanguageName,
  toIso639_1,
} from "../../../src/adapters/transcribers/openai-compatible.js";
import type { AudioChunk, AudioFormat } from "../../../src/domain/types.js";
import { silentLogger } from "../helpers.js";
import { makeTempDir } from "../temp.js";

interface Call {
  url: string;
  init: RequestInit;
  form: FormData;
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });

const makeFetch = (...responses: Array<Response | Error | (() => Response)>) => {
  const calls: Call[] = [];
  const queue = [...responses];
  const fn = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), init: init ?? {}, form: init?.body as FormData });
    const next = queue.shift() ?? json({ text: "" });
    if (next instanceof Error) throw next;
    return typeof next === "function" ? next() : next;
  });
  return { fn: fn as unknown as typeof fetch, calls };
};

const makeChunk = async (format: AudioFormat = "flac"): Promise<AudioChunk> => {
  const dir = await makeTempDir();
  const path = join(dir, `c.${format}`);
  await writeFile(path, Buffer.from("FAKE-AUDIO-BYTES"));
  return { path, format, sampleRate: 16000, offsetSeconds: 60, durationSeconds: 42 };
};

const cfg = { apiKey: "sk-test", baseUrl: "https://api.example.com/v1/" };

describe("helpers", () => {
  it("toIso639_1", () => {
    expect(toIso639_1("pt-BR")).toBe("pt");
    expect(toIso639_1("EN_us")).toBe("en");
    expect(toIso639_1(" fr ")).toBe("fr");
  });
  it("normalizeLanguageName maps names, keeps unknowns", () => {
    expect(normalizeLanguageName("Portuguese")).toBe("pt");
    expect(normalizeLanguageName(" english ")).toBe("en");
    expect(normalizeLanguageName("klingon")).toBe("klingon");
    expect(normalizeLanguageName("pt")).toBe("pt");
  });
});

describe("OpenAICompatibleTranscriber", () => {
  it("exposes provider metadata", () => {
    const o = createOpenAITranscriber(cfg, silentLogger());
    expect(o).toMatchObject({ id: "openai", defaultModel: "gpt-4o-mini-transcribe" });
    expect(o.requirements.format).toBe("flac");
    const g = createGroqTranscriber({ ...cfg, model: "whisper-large-v3" }, silentLogger());
    expect(g).toMatchObject({ id: "groq", defaultModel: "whisper-large-v3" });
    expect(g.models).toContain("whisper-large-v3-turbo");
  });

  describe("request shape", () => {
    it("POSTs multipart with bearer auth to baseUrl/audio/transcriptions (trailing slash trimmed)", async () => {
      const { fn, calls } = makeFetch(json({ text: "hi" }));
      const t = createOpenAITranscriber(cfg, silentLogger(), fn);
      await t.transcribe(await makeChunk("flac"), {});
      const c = calls[0];
      expect(c?.url).toBe("https://api.example.com/v1/audio/transcriptions");
      expect(c?.init.method).toBe("POST");
      expect(((c?.init.headers ?? {}) as Record<string, string>).Authorization).toBe(
        "Bearer sk-test",
      );
      const file = c?.form.get("file") as File;
      expect(file.name).toBe("chunk.flac");
      expect(file.type).toBe("audio/flac");
      expect(Buffer.from(await file.arrayBuffer()).toString()).toBe("FAKE-AUDIO-BYTES");
      expect(c?.form.get("temperature")).toBe("0");
      expect(c?.form.get("language")).toBeNull();
    });

    it.each([
      ["wav", "audio/wav"],
      ["mp3", "audio/mpeg"],
      ["flac", "audio/flac"],
    ] as const)("uses the %s mime type", async (format, mime) => {
      const { fn, calls } = makeFetch(json({ text: "x" }));
      const t = createOpenAITranscriber(cfg, silentLogger(), fn);
      await t.transcribe(await makeChunk(format), {});
      const file = calls[0]?.form.get("file") as File;
      expect(file.type).toBe(mime);
      expect(file.name).toBe(`chunk.${format}`);
    });

    it("whisper models use verbose_json + segment granularity", async () => {
      const { fn, calls } = makeFetch(json({ text: "x" }));
      const t = createGroqTranscriber(cfg, silentLogger(), fn);
      await t.transcribe(await makeChunk(), {});
      const form = calls[0]?.form;
      expect(form?.get("model")).toBe("whisper-large-v3-turbo");
      expect(form?.get("response_format")).toBe("verbose_json");
      expect(form?.getAll("timestamp_granularities[]")).toEqual(["segment"]);
    });

    it("gpt-4o models use plain json with no granularities", async () => {
      const { fn, calls } = makeFetch(json({ text: "x" }));
      const t = createOpenAITranscriber(cfg, silentLogger(), fn);
      await t.transcribe(await makeChunk(), {});
      const form = calls[0]?.form;
      expect(form?.get("model")).toBe("gpt-4o-mini-transcribe");
      expect(form?.get("response_format")).toBe("json");
      expect(form?.has("timestamp_granularities[]")).toBe(false);
    });

    it("model option overrides the default and flips the response format", async () => {
      const { fn, calls } = makeFetch(json({ text: "x" }));
      const t = createOpenAITranscriber(cfg, silentLogger(), fn);
      await t.transcribe(await makeChunk(), { model: "whisper-1" });
      expect(calls[0]?.form.get("model")).toBe("whisper-1");
      expect(calls[0]?.form.get("response_format")).toBe("verbose_json");
    });

    it("normalises the language hint to ISO-639-1", async () => {
      const { fn, calls } = makeFetch(json({ text: "x" }), json({ text: "x" }));
      const t = createOpenAITranscriber(cfg, silentLogger(), fn);
      await t.transcribe(await makeChunk(), { language: "pt-BR" });
      await t.transcribe(await makeChunk(), { language: "EN_us" });
      expect(calls[0]?.form.get("language")).toBe("pt");
      expect(calls[1]?.form.get("language")).toBe("en");
    });

    it("forwards the signal", async () => {
      const { fn, calls } = makeFetch(json({ text: "x" }));
      const t = createOpenAITranscriber(cfg, silentLogger(), fn);
      const signal = new AbortController().signal;
      await t.transcribe(await makeChunk(), { signal });
      expect(calls[0]?.init.signal).toBe(signal);
    });
  });

  describe("response parsing", () => {
    it("verbose_json: segments trimmed, empties dropped, language name -> code", async () => {
      const { fn } = makeFetch(
        json({
          text: " Hello there. Bye. ",
          language: "english",
          segments: [
            { start: 0, end: 1.5, text: " Hello there." },
            { start: 1.5, end: 2, text: "   " },
            { start: 2, text: " Bye." },
            { end: 5, text: "no start" },
          ],
        }),
      );
      const t = createGroqTranscriber(cfg, silentLogger(), fn);
      const r = await t.transcribe(await makeChunk(), {});
      expect(r.text).toBe("Hello there. Bye.");
      expect(r.language).toBe("en");
      expect(r.segments).toEqual([
        { start: 0, end: 1.5, text: "Hello there." },
        { start: 2, end: 42, text: "Bye." },
        { start: 0, end: 5, text: "no start" },
      ]);
    });

    it("verbose_json without segments falls back to one chunk-wide segment", async () => {
      const { fn } = makeFetch(json({ text: "only text", language: "Portuguese" }));
      const t = createGroqTranscriber(cfg, silentLogger(), fn);
      const r = await t.transcribe(await makeChunk(), {});
      expect(r.segments).toEqual([{ start: 0, end: 42, text: "only text" }]);
      expect(r.language).toBe("pt");
    });

    it("verbose_json builds text from segments when text is absent", async () => {
      const { fn } = makeFetch(
        json({
          segments: [
            { start: 0, end: 1, text: "a" },
            { start: 1, end: 2, text: "b" },
          ],
        }),
      );
      const t = createGroqTranscriber(cfg, silentLogger(), fn);
      expect((await t.transcribe(await makeChunk(), {})).text).toBe("a b");
    });

    it("keeps an unknown language name as reported; omits language when absent", async () => {
      const { fn } = makeFetch(json({ text: "x", language: "klingon" }), json({ text: "x" }));
      const t = createGroqTranscriber(cfg, silentLogger(), fn);
      expect((await t.transcribe(await makeChunk(), {})).language).toBe("klingon");
      expect("language" in (await t.transcribe(await makeChunk(), {}))).toBe(false);
    });

    it("plain json models yield one segment spanning the chunk", async () => {
      const { fn } = makeFetch(json({ text: "  plain  " }), json({ text: "   " }));
      const t = createOpenAITranscriber(cfg, silentLogger(), fn);
      expect(await t.transcribe(await makeChunk(), {})).toEqual({
        text: "plain",
        segments: [{ start: 0, end: 42, text: "plain" }],
      });
      expect(await t.transcribe(await makeChunk(), {})).toEqual({ text: "", segments: [] });
    });

    it("invalid JSON body -> TRANSCRIPTION_FAILED", async () => {
      const { fn } = makeFetch(new Response("<html>", { status: 200 }));
      const t = createOpenAITranscriber(cfg, silentLogger(), fn);
      await expect(t.transcribe(await makeChunk(), {})).rejects.toMatchObject({
        code: "TRANSCRIPTION_FAILED",
      });
    });
  });

  describe("errors", () => {
    it("401 on groq names VTF_GROQ_API_KEY and includes the API message", async () => {
      const { fn } = makeFetch(json({ error: { message: "Invalid API Key" } }, 401));
      const t = createGroqTranscriber(cfg, silentLogger(), fn);
      const err = await t.transcribe(await makeChunk(), {}).catch((e: Error) => e);
      expect(err).toMatchObject({ code: "TRANSCRIPTION_FAILED" });
      expect((err as Error).message).toContain("VTF_GROQ_API_KEY");
      expect((err as Error).message).toContain("Invalid API Key");
      expect((err as Error).message).toContain("HTTP 401");
      expect(fn).toHaveBeenCalledTimes(1);
    });

    it("401 on openai names VTF_OPENAI_API_KEY", async () => {
      const { fn } = makeFetch(json({ error: "nope" }, 401));
      const t = createOpenAITranscriber(cfg, silentLogger(), fn);
      await expect(t.transcribe(await makeChunk(), {})).rejects.toThrow(/VTF_OPENAI_API_KEY/);
    });

    it("non-JSON error bodies are included (truncated); empty bodies are fine", async () => {
      const { fn } = makeFetch(
        new Response("x".repeat(1000), { status: 400 }),
        new Response("", { status: 413 }),
      );
      const t = createOpenAITranscriber(cfg, silentLogger(), fn);
      const e1 = await t.transcribe(await makeChunk(), {}).catch((e: Error) => e);
      expect((e1 as Error).message.length).toBeLessThan(400);
      expect((e1 as Error).message).toContain("HTTP 400");
      const e2 = await t.transcribe(await makeChunk(), {}).catch((e: Error) => e);
      expect((e2 as Error).message).toMatch(/HTTP 413\)$/);
    });

    it("network errors -> TRANSCRIPTION_FAILED (not retried)", async () => {
      const { fn } = makeFetch(new Error("ECONNRESET"));
      const t = createOpenAITranscriber(cfg, silentLogger(), fn);
      await expect(t.transcribe(await makeChunk(), {})).rejects.toMatchObject({
        code: "TRANSCRIPTION_FAILED",
        message: expect.stringContaining("ECONNRESET"),
      });
      expect(fn).toHaveBeenCalledTimes(1);
    });
  });

  describe("abort", () => {
    it("already aborted -> ABORTED, no request", async () => {
      const { fn } = makeFetch(json({ text: "x" }));
      const t = createOpenAITranscriber(cfg, silentLogger(), fn);
      const ctrl = new AbortController();
      ctrl.abort();
      await expect(t.transcribe(await makeChunk(), { signal: ctrl.signal })).rejects.toMatchObject({
        code: "ABORTED",
      });
      expect(fn).not.toHaveBeenCalled();
    });

    it("an AbortError from fetch -> ABORTED", async () => {
      const { fn } = makeFetch(new DOMException("aborted", "AbortError"));
      const t = createOpenAITranscriber(cfg, silentLogger(), fn);
      await expect(t.transcribe(await makeChunk(), {})).rejects.toMatchObject({ code: "ABORTED" });
    });

    it("a TimeoutError from fetch -> ABORTED", async () => {
      const { fn } = makeFetch(new DOMException("timeout", "TimeoutError"));
      const t = createOpenAITranscriber(cfg, silentLogger(), fn);
      await expect(t.transcribe(await makeChunk(), {})).rejects.toMatchObject({ code: "ABORTED" });
    });
  });

  describe("retries (fake timers)", () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    const until = async (cond: () => boolean): Promise<void> => {
      // Bounded by real elapsed time (Date is not faked), not by iteration count:
      // slow CI runners need many more turns of the event loop for file I/O.
      const deadline = Date.now() + 10_000;
      while (!cond() && Date.now() < deadline) await new Promise((r) => setImmediate(r));
      if (!cond()) throw new Error("condition not reached");
    };

    it("retries 429 honouring retry-after seconds, then succeeds", async () => {
      const { fn, calls } = makeFetch(
        json({ error: { message: "slow" } }, 429, { "retry-after": "3" }),
        json({ text: "done" }),
      );
      const t = createOpenAITranscriber(cfg, silentLogger(), fn);
      const pending = t.transcribe(await makeChunk(), {});
      await until(() => calls.length === 1);
      await vi.advanceTimersByTimeAsync(2900);
      expect(calls).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(200);
      expect((await pending).text).toBe("done");
      expect(calls).toHaveLength(2);
    });

    it("uses exponential backoff (1s, 2s) for 5xx, then fails after 3 attempts", async () => {
      const { fn, calls } = makeFetch(
        json({ error: "a" }, 503),
        json({ error: "b" }, 500),
        json({ error: { message: "still down" } }, 502),
      );
      const t = createOpenAITranscriber(cfg, silentLogger(), fn);
      const pending = t.transcribe(await makeChunk(), {});
      const assertion = expect(pending).rejects.toThrow(/HTTP 502.*still down/);
      await until(() => calls.length === 1);
      await vi.advanceTimersByTimeAsync(999);
      expect(calls).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(2);
      await until(() => calls.length === 2);
      await vi.advanceTimersByTimeAsync(1900);
      expect(calls).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(200);
      await assertion;
      expect(calls).toHaveLength(3);
    });

    it("caps retry-after at 30s and ignores non-numeric values", async () => {
      const { fn, calls } = makeFetch(
        json({}, 429, { "retry-after": "9999" }),
        json({}, 429, { "retry-after": "Wed, 21 Oct 2026 07:28:00 GMT" }),
        json({ text: "ok" }),
      );
      const t = createOpenAITranscriber(cfg, silentLogger(), fn);
      const pending = t.transcribe(await makeChunk(), {});
      await until(() => calls.length === 1);
      await vi.advanceTimersByTimeAsync(29_000);
      expect(calls).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1_100);
      await until(() => calls.length === 2);
      // second delay: backoff for attempt 1 = 2s
      await vi.advanceTimersByTimeAsync(2_100);
      expect((await pending).text).toBe("ok");
    });

    it("does not retry other 4xx", async () => {
      const { fn, calls } = makeFetch(json({ error: "bad" }, 400));
      const t = createOpenAITranscriber(cfg, silentLogger(), fn);
      await expect(t.transcribe(await makeChunk(), {})).rejects.toThrow(/HTTP 400/);
      expect(calls).toHaveLength(1);
    });

    it("aborting during the retry delay -> ABORTED", async () => {
      const { fn, calls } = makeFetch(json({}, 429, { "retry-after": "10" }));
      const t = createOpenAITranscriber(cfg, silentLogger(), fn);
      const ctrl = new AbortController();
      const pending = t.transcribe(await makeChunk(), { signal: ctrl.signal });
      const assertion = expect(pending).rejects.toMatchObject({ code: "ABORTED" });
      await until(() => calls.length === 1);
      await vi.advanceTimersByTimeAsync(1000);
      ctrl.abort();
      await assertion;
      expect(calls).toHaveLength(1);
    });
  });
});
