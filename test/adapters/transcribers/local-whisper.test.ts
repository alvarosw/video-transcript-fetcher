import { describe, expect, it, vi } from "vitest";
import {
  type LoadModule,
  LocalWhisperTranscriber,
  preloadLocalModel,
} from "../../../src/adapters/transcribers/local-whisper.js";
import type { AudioChunk } from "../../../src/domain/types.js";
import type { AudioProcessorPort } from "../../../src/ports/index.js";
import { silentLogger } from "../helpers.js";

const chunk: AudioChunk = {
  path: "/x/c.wav",
  format: "wav",
  sampleRate: 16000,
  offsetSeconds: 0,
  durationSeconds: 30,
};

const samples = new Float32Array([0, 0.1, -0.1]);

const fakeAudio = (): AudioProcessorPort & { decode: ReturnType<typeof vi.fn> } => {
  const decode = vi.fn(async () => samples);
  return {
    probeDuration: vi.fn(async () => 30),
    prepare: vi.fn(async () => []),
    decodeToFloat32: decode,
    decode,
  };
};

type Out = { text: string; chunks?: Array<{ timestamp: [number, number | null]; text: string }> };

const fakeModule = (output: Out | Out[] = { text: "" }, opts: { failQ8?: boolean } = {}) => {
  const asr = vi.fn(async (_audio: Float32Array, _opts: Record<string, unknown>) => output);
  const pipeline = vi.fn(async (_task: string, _model: string, o?: Record<string, unknown>) => {
    if (opts.failQ8 && o?.dtype === "q8") throw new Error("no q8 weights");
    return asr;
  });
  const env: { cacheDir?: string } = {};
  const loadModule = vi.fn(async () => ({ pipeline, env })) as unknown as LoadModule;
  return { asr, pipeline, env, loadModule };
};

const make = (
  mod: ReturnType<typeof fakeModule>,
  cacheDir?: string,
  model = "onnx-community/whisper-tiny",
) => {
  const audio = fakeAudio();
  const t = new LocalWhisperTranscriber({
    config: { enabled: true, model, cacheDir },
    audio,
    logger: silentLogger(),
    loadModule: mod.loadModule,
  });
  return { t, audio };
};

describe("LocalWhisperTranscriber", () => {
  it("exposes metadata", () => {
    const { t } = make(fakeModule());
    expect(t.id).toBe("local");
    expect(t.defaultModel).toBe("onnx-community/whisper-tiny");
    expect(t.requirements).toEqual({ format: "wav", sampleRate: 16000, maxChunkSeconds: 600 });
  });

  it("sets env.cacheDir, tries q8 first, and decodes audio at 16 kHz", async () => {
    const mod = fakeModule({ text: " hi " });
    const { t, audio } = make(mod, "/cache/models");
    const signal = new AbortController().signal;
    const r = await t.transcribe(chunk, { signal });
    expect(mod.env.cacheDir).toBe("/cache/models");
    expect(mod.pipeline).toHaveBeenCalledTimes(1);
    expect(mod.pipeline.mock.calls[0]?.slice(0, 2)).toEqual([
      "automatic-speech-recognition",
      "onnx-community/whisper-tiny",
    ]);
    expect(mod.pipeline.mock.calls[0]?.[2]).toMatchObject({ dtype: "q8" });
    expect(audio.decode).toHaveBeenCalledWith("/x/c.wav", 16000, signal);
    expect(mod.asr.mock.calls[0]?.[0]).toBe(samples);
    expect(r.text).toBe("hi");
  });

  it("leaves env.cacheDir alone when not configured", async () => {
    const mod = fakeModule();
    await make(mod).t.transcribe(chunk, {});
    expect(mod.env.cacheDir).toBeUndefined();
  });

  it("falls back to default dtype when q8 fails", async () => {
    const mod = fakeModule({ text: "ok" }, { failQ8: true });
    const { t } = make(mod);
    expect((await t.transcribe(chunk, {})).text).toBe("ok");
    expect(mod.pipeline).toHaveBeenCalledTimes(2);
    expect(mod.pipeline.mock.calls[1]?.[2]).not.toHaveProperty("dtype");
  });

  it("TRANSCRIPTION_FAILED when both loads fail, and the failure is not memoized", async () => {
    const pipeline = vi
      .fn()
      .mockRejectedValueOnce(new Error("q8 bad"))
      .mockRejectedValueOnce(new Error("default bad"))
      .mockResolvedValue(vi.fn(async () => ({ text: "later" })));
    const loadModule = (async () => ({ pipeline, env: {} })) as unknown as LoadModule;
    const t = new LocalWhisperTranscriber({
      config: { enabled: true, model: "m" },
      audio: fakeAudio(),
      logger: silentLogger(),
      loadModule,
    });
    await expect(t.transcribe(chunk, {})).rejects.toMatchObject({
      code: "TRANSCRIPTION_FAILED",
      message: expect.stringContaining("default bad"),
    });
    expect((await t.transcribe(chunk, {})).text).toBe("later");
  });

  it("maps chunks to segments, handling null end and dropping empty text", async () => {
    const mod = fakeModule({
      text: "a b c",
      chunks: [
        { timestamp: [0, 2.5], text: " a " },
        { timestamp: [2.5, null], text: " b" },
        { timestamp: [4, 5], text: "   " },
        { timestamp: [Number.NaN, 6], text: "c" },
      ],
    });
    const r = await make(mod).t.transcribe(chunk, {});
    expect(r.segments).toEqual([
      { start: 0, end: 2.5, text: "a" },
      { start: 2.5, end: 30, text: "b" },
      { start: 0, end: 6, text: "c" },
    ]);
  });

  it("null end falls back to the segment start when the chunk duration is 0", async () => {
    const mod = fakeModule({ text: "x", chunks: [{ timestamp: [3, null], text: "x" }] });
    const r = await make(mod).t.transcribe({ ...chunk, durationSeconds: 0 }, {});
    expect(r.segments).toEqual([{ start: 3, end: 3, text: "x" }]);
  });

  it("without chunks falls back to one segment; empty output gives none", async () => {
    expect((await make(fakeModule({ text: " hello " })).t.transcribe(chunk, {})).segments).toEqual([
      { start: 0, end: 30, text: "hello" },
    ]);
    expect(await make(fakeModule({ text: "" })).t.transcribe(chunk, {})).toEqual({
      text: "",
      segments: [],
    });
  });

  it("uses the first element when the pipeline returns an array", async () => {
    const mod = fakeModule([{ text: "first" }, { text: "second" }]);
    expect((await make(mod).t.transcribe(chunk, {})).text).toBe("first");
  });

  it("passes the language as ISO-639-1 and omits it when unset", async () => {
    const mod = fakeModule();
    const { t } = make(mod);
    await t.transcribe(chunk, { language: "pt-BR" });
    await t.transcribe(chunk, {});
    expect(mod.asr.mock.calls[0]?.[1]).toMatchObject({
      language: "pt",
      task: "transcribe",
      return_timestamps: true,
      chunk_length_s: 30,
      stride_length_s: 5,
    });
    expect(mod.asr.mock.calls[1]?.[1]).not.toHaveProperty("language");
  });

  it("memoizes the pipeline per model", async () => {
    const mod = fakeModule();
    const { t } = make(mod);
    await Promise.all([t.transcribe(chunk, {}), t.transcribe(chunk, {})]);
    await t.transcribe(chunk, {});
    expect(mod.loadModule).toHaveBeenCalledTimes(1);
    expect(mod.pipeline).toHaveBeenCalledTimes(1);
    await t.transcribe(chunk, { model: "onnx-community/whisper-base" });
    await t.transcribe(chunk, { model: "onnx-community/whisper-base" });
    expect(mod.pipeline).toHaveBeenCalledTimes(2);
    expect(mod.pipeline.mock.calls[1]?.[1]).toBe("onnx-community/whisper-base");
  });

  it("DEPENDENCY_MISSING when the module cannot be loaded (and retried next time)", async () => {
    let fail = true;
    const mod = fakeModule({ text: "ok" });
    const loadModule = vi.fn(async () => {
      if (fail) throw new Error("Cannot find package");
      return { pipeline: mod.pipeline, env: mod.env };
    }) as unknown as LoadModule;
    const t = new LocalWhisperTranscriber({
      config: { enabled: true, model: "m" },
      audio: fakeAudio(),
      logger: silentLogger(),
      loadModule,
    });
    const err = await t.transcribe(chunk, {}).catch((e: Error) => e);
    expect(err).toMatchObject({ code: "DEPENDENCY_MISSING" });
    expect((err as Error).message).toContain("@huggingface/transformers");
    fail = false;
    expect((await t.transcribe(chunk, {})).text).toBe("ok");
  });

  it("inference errors -> TRANSCRIPTION_FAILED", async () => {
    const mod = fakeModule();
    mod.asr.mockRejectedValueOnce(new Error("onnx exploded"));
    await expect(make(mod).t.transcribe(chunk, {})).rejects.toMatchObject({
      code: "TRANSCRIPTION_FAILED",
      message: expect.stringContaining("onnx exploded"),
    });
  });

  it("ABORTED when aborted before start or during decode", async () => {
    const mod = fakeModule();
    const ctrl = new AbortController();
    ctrl.abort();
    await expect(make(mod).t.transcribe(chunk, { signal: ctrl.signal })).rejects.toMatchObject({
      code: "ABORTED",
    });
    expect(mod.loadModule).not.toHaveBeenCalled();

    const ctrl2 = new AbortController();
    const { t, audio } = make(fakeModule());
    audio.decode.mockImplementationOnce(async () => {
      ctrl2.abort();
      return samples;
    });
    await expect(t.transcribe(chunk, { signal: ctrl2.signal })).rejects.toMatchObject({
      code: "ABORTED",
    });
  });
});

describe("preloadLocalModel", () => {
  it("loads the configured model with cacheDir applied", async () => {
    const mod = fakeModule();
    await preloadLocalModel(
      { enabled: true, model: "onnx-community/whisper-small", cacheDir: "/c" },
      silentLogger(),
      mod.loadModule,
    );
    expect(mod.env.cacheDir).toBe("/c");
    expect(mod.pipeline).toHaveBeenCalledWith(
      "automatic-speech-recognition",
      "onnx-community/whisper-small",
      expect.objectContaining({ dtype: "q8" }),
    );
  });

  it("falls back from q8 to defaults", async () => {
    const mod = fakeModule({ text: "" }, { failQ8: true });
    await preloadLocalModel({ enabled: true, model: "m" }, silentLogger(), mod.loadModule);
    expect(mod.pipeline).toHaveBeenCalledTimes(2);
  });

  it("DEPENDENCY_MISSING when the module is not installed", async () => {
    const loadModule = (async () => {
      throw new Error("nope");
    }) as LoadModule;
    await expect(
      preloadLocalModel({ enabled: true, model: "m" }, silentLogger(), loadModule),
    ).rejects.toMatchObject({ code: "DEPENDENCY_MISSING" });
  });

  it("TRANSCRIPTION_FAILED when the model cannot be loaded", async () => {
    const pipeline = vi.fn().mockRejectedValue(new Error("404 model"));
    const loadModule = (async () => ({ pipeline })) as unknown as LoadModule;
    await expect(
      preloadLocalModel({ enabled: true, model: "m" }, silentLogger(), loadModule),
    ).rejects.toMatchObject({ code: "TRANSCRIPTION_FAILED" });
  });
});
