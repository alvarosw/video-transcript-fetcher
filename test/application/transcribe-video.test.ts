import { beforeEach, describe, expect, it, vi } from "vitest";
import { TranscribeVideo } from "../../src/application/transcribe-video.js";
import { TranscriberRegistry } from "../../src/application/transcriber-registry.js";
import { TranscriptError } from "../../src/domain/errors.js";
import {
  FakeAudioProcessor,
  FakeCaptionProvider,
  FakeMediaSource,
  FakeTranscriber,
  FakeWorkspace,
  silentLogger,
  track,
} from "../helpers/fakes.js";

const URL = "https://fake.test/abc";

const setup = (
  opts: {
    available?: boolean;
    maxDurationSeconds?: number;
    langs?: string[];
    captions?: FakeCaptionProvider[];
  } = {},
) => {
  const source = new FakeMediaSource();
  const audio = new FakeAudioProcessor();
  const workspace = new FakeWorkspace();
  const transcriber = new FakeTranscriber("fake");
  const create = vi.fn(() => transcriber);
  const registry = new TranscriberRegistry([
    {
      id: "fake",
      displayName: "Fake",
      available: opts.available ?? true,
      reason: "nope",
      free: true,
      defaultModel: "fake-model",
      models: [],
      create,
    },
  ]);
  const resolveSpy = vi.spyOn(registry, "resolve");
  const captions = opts.captions ?? [];
  const logger = silentLogger();
  const uc = new TranscribeVideo({
    sources: [source],
    captionProviders: captions,
    audio,
    registry,
    workspace,
    logger,
    defaultCaptionLanguages: opts.langs,
    maxDurationSeconds: opts.maxDurationSeconds,
  });
  return { uc, source, audio, workspace, transcriber, create, resolveSpy, captions, logger };
};

const codeOf = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(TranscriptError);
    return (e as TranscriptError).code;
  }
  throw new Error("did not throw");
};

describe("TranscribeVideo: captions", () => {
  it("rejects unsupported URLs", async () => {
    const { uc } = setup();
    expect(await codeOf(uc.execute({ url: "https://other.test/x" }))).toBe("UNSUPPORTED_URL");
  });

  it("mode=auto returns captions without touching registry, audio or workspace", async () => {
    const cap = new FakeCaptionProvider(
      "cap",
      track(["hello", "world"], { video: { title: "T" } }),
    );
    const { uc, resolveSpy, workspace, source, audio } = setup({ captions: [cap] });
    const t = await uc.execute({ url: URL });
    expect(t.origin).toBe("captions");
    expect(t.provider).toBe("cap");
    expect(t.text).toBe("hello world");
    expect(t.captionKind).toBe("manual");
    expect(t.video.title).toBe("T");
    expect(resolveSpy).not.toHaveBeenCalled();
    expect(workspace.created).toHaveLength(0);
    expect(source.downloads).toHaveLength(0);
    expect(audio.prepareCalls).toHaveLength(0);
  });

  it("falls through providers: throwing, empty, then success", async () => {
    const bad = new FakeCaptionProvider("bad", new Error("http 500"));
    const empty = new FakeCaptionProvider("empty", track([]));
    const good = new FakeCaptionProvider("good", track(["ok"]));
    const { uc, logger } = setup({ captions: [bad, empty, good] });
    const t = await uc.execute({ url: URL });
    expect(t.provider).toBe("good");
    expect(logger.warnings).toContain("Caption provider failed");
  });

  it("skips caption providers that do not support the platform", async () => {
    const ig = new FakeCaptionProvider("ig", track(["x"]), ["instagram"]);
    const { uc } = setup({ captions: [ig], available: false });
    expect(ig.calls).toHaveLength(0);
    expect(await codeOf(uc.execute({ url: URL, mode: "captions" }))).toBe("CAPTIONS_NOT_FOUND");
  });

  it("falls back to STT when all caption providers fail (auto)", async () => {
    const bad = new FakeCaptionProvider("bad", new Error("x"));
    const none = new FakeCaptionProvider("none", null);
    const ctx = setup({ captions: [bad, none] });
    ctx.transcriber.results = [{ text: "spoken", segments: [] }];
    const t = await ctx.uc.execute({ url: URL });
    expect(t.origin).toBe("speech-to-text");
    expect(t.text).toBe("spoken");
  });

  it("mode=captions without captions -> CAPTIONS_NOT_FOUND and no STT", async () => {
    const ctx = setup({ captions: [new FakeCaptionProvider("n", null)] });
    expect(await codeOf(ctx.uc.execute({ url: URL, mode: "captions" }))).toBe("CAPTIONS_NOT_FOUND");
    expect(ctx.resolveSpy).not.toHaveBeenCalled();
  });

  it("mode=transcribe skips captions", async () => {
    const cap = new FakeCaptionProvider("cap", track(["hi"]));
    const ctx = setup({ captions: [cap] });
    ctx.transcriber.results = [{ text: "stt", segments: [] }];
    const t = await ctx.uc.execute({ url: URL, mode: "transcribe" });
    expect(cap.calls).toHaveLength(0);
    expect(t.origin).toBe("speech-to-text");
  });

  it("uses input.language, else defaultCaptionLanguages, else empty", async () => {
    const cap = new FakeCaptionProvider("cap", track(["hi"]));
    const { uc } = setup({ captions: [cap], langs: ["pt", "en"] });
    await uc.execute({ url: URL });
    await uc.execute({ url: URL, language: "fr" });
    expect(cap.calls[0]?.options.languages).toEqual(["pt", "en"]);
    expect(cap.calls[1]?.options.languages).toEqual(["fr"]);
    const cap2 = new FakeCaptionProvider("cap2", track(["hi"]));
    await setup({ captions: [cap2] }).uc.execute({ url: URL });
    expect(cap2.calls[0]?.options.languages).toEqual([]);
  });

  it("rethrows caption errors when aborted", async () => {
    const ac = new AbortController();
    const cap = new FakeCaptionProvider("cap", new Error("aborted fetch"));
    const { uc } = setup({ captions: [cap] });
    ac.abort();
    await expect(uc.execute({ url: URL, signal: ac.signal })).rejects.toThrow("aborted fetch");
  });
});

describe("TranscribeVideo: speech-to-text", () => {
  let ctx: ReturnType<typeof setup>;
  beforeEach(() => {
    ctx = setup({ maxDurationSeconds: 100 });
  });

  it("merges chunk offsets over 3 chunks", async () => {
    ctx.audio.chunkPlan = [
      { offsetSeconds: 0, durationSeconds: 10 },
      { offsetSeconds: 10, durationSeconds: 10 },
      { offsetSeconds: 20, durationSeconds: 5 },
    ];
    ctx.transcriber.results = [
      {
        text: "a b",
        segments: [
          { start: 0, end: 1, text: "a" },
          { start: 1, end: 2, text: "b" },
        ],
        language: "en",
      },
      { text: "c", segments: [{ start: 0.5, end: 3, text: "c" }], language: "xx" },
      { text: "d", segments: [{ start: 1, end: 2, text: "d" }] },
    ];
    const t = await ctx.uc.execute({ url: URL, mode: "transcribe" });
    expect(t.segments).toEqual([
      { start: 0, end: 1, text: "a" },
      { start: 1, end: 2, text: "b" },
      { start: 10.5, end: 13, text: "c" },
      { start: 21, end: 22, text: "d" },
    ]);
    expect(t.text).toBe("a b c d");
    expect(t.language).toBe("en");
    expect(t.provider).toBe("fake");
    expect(t.model).toBe("fake-model");
    expect(t.origin).toBe("speech-to-text");
  });

  it("segment-less chunk with text becomes one segment spanning the chunk; empty skipped", async () => {
    ctx.audio.chunkPlan = [
      { offsetSeconds: 0, durationSeconds: 10 },
      { offsetSeconds: 10, durationSeconds: 10 },
      { offsetSeconds: 20, durationSeconds: 7 },
    ];
    ctx.transcriber.results = [
      { text: "whole chunk", segments: [] },
      { text: "   ", segments: [] },
      { text: "tail", segments: [] },
    ];
    const t = await ctx.uc.execute({ url: URL, mode: "transcribe" });
    expect(t.segments).toEqual([
      { start: 0, end: 10, text: "whole chunk" },
      { start: 20, end: 27, text: "tail" },
    ]);
  });

  it("passes transcriber requirements to prepare() and the model to transcribe()", async () => {
    ctx.transcriber.results = [{ text: "x", segments: [] }];
    const t = await ctx.uc.execute({ url: URL, mode: "transcribe", model: "custom" });
    const call = ctx.audio.prepareCalls[0];
    expect(call?.options).toMatchObject({ format: "flac", sampleRate: 16000, chunkSeconds: 600 });
    expect(call?.workDir).toBe(ctx.workspace.created[0]?.dir);
    expect(ctx.transcriber.calls[0]?.options.model).toBe("custom");
    expect(t.model).toBe("custom");
  });

  it("language precedence: input > video.language > undefined", async () => {
    ctx.transcriber.results = [
      { text: "x", segments: [] },
      { text: "x", segments: [] },
      { text: "x", segments: [] },
    ];
    ctx.source.downloadResult = {
      video: { platform: "youtube", id: "abc", url: URL, language: "pt" },
    };
    const a = await ctx.uc.execute({ url: URL, mode: "transcribe", language: "es" });
    const b = await ctx.uc.execute({ url: URL, mode: "transcribe" });
    ctx.source.downloadResult = {};
    const c = await ctx.uc.execute({ url: URL, mode: "transcribe" });
    expect(ctx.transcriber.calls.map((x) => x.options.language)).toEqual(["es", "pt", undefined]);
    expect([a.language, b.language, c.language]).toEqual(["es", "pt", undefined]);
  });

  it("VIDEO_TOO_LONG when duration exceeds max, and workspace still disposed", async () => {
    ctx.source.downloadResult = { audio: { path: "/a", durationSeconds: 101 } };
    expect(await codeOf(ctx.uc.execute({ url: URL, mode: "transcribe" }))).toBe("VIDEO_TOO_LONG");
    expect(ctx.audio.prepareCalls).toHaveLength(0);
    expect(ctx.workspace.created[0]?.disposed).toBe(1);
  });

  it("uses video.durationSeconds then probeDuration when unknown", async () => {
    ctx.source.downloadResult = {
      audio: { path: "/a" },
      video: { platform: "youtube", id: "abc", url: URL, durationSeconds: 500 },
    };
    expect(await codeOf(ctx.uc.execute({ url: URL, mode: "transcribe" }))).toBe("VIDEO_TOO_LONG");
    expect(ctx.audio.probed).toHaveLength(0);

    ctx.source.downloadResult = { audio: { path: "/probe-me" } };
    ctx.audio.probeResult = 999;
    expect(await codeOf(ctx.uc.execute({ url: URL, mode: "transcribe" }))).toBe("VIDEO_TOO_LONG");
    expect(ctx.audio.probed).toEqual(["/probe-me"]);
  });

  it("probed duration is reported in result and max=0 means unlimited", async () => {
    const c = setup({ maxDurationSeconds: 0 });
    c.source.downloadResult = { audio: { path: "/p" } };
    c.audio.probeResult = 99999;
    c.transcriber.results = [{ text: "x", segments: [] }];
    const t = await c.uc.execute({ url: URL, mode: "transcribe" });
    expect(t.video.durationSeconds).toBe(99999);
  });

  it("resolves provider BEFORE creating a workspace or downloading", async () => {
    const c = setup({ available: false });
    expect(await codeOf(c.uc.execute({ url: URL, mode: "transcribe", provider: "fake" }))).toBe(
      "PROVIDER_NOT_AVAILABLE",
    );
    expect(c.workspace.created).toHaveLength(0);
    expect(c.source.downloads).toHaveLength(0);
    const d = setup({ available: false });
    expect(await codeOf(d.uc.execute({ url: URL }))).toBe("NO_PROVIDER_AVAILABLE");
    expect(d.workspace.created).toHaveLength(0);
  });

  it("disposes the workspace on success", async () => {
    ctx.transcriber.results = [{ text: "x", segments: [] }];
    await ctx.uc.execute({ url: URL, mode: "transcribe" });
    expect(ctx.workspace.created).toHaveLength(1);
    expect(ctx.workspace.created[0]?.disposed).toBe(1);
  });

  it("disposes the workspace on transcriber error and download error", async () => {
    ctx.transcriber.results = [new Error("kaput")];
    await expect(ctx.uc.execute({ url: URL, mode: "transcribe" })).rejects.toThrow();
    expect(ctx.workspace.created[0]?.disposed).toBe(1);
    ctx.source.downloadError = new TranscriptError("DOWNLOAD_FAILED", "dl");
    expect(await codeOf(ctx.uc.execute({ url: URL, mode: "transcribe" }))).toBe("DOWNLOAD_FAILED");
    expect(ctx.workspace.created[1]?.disposed).toBe(1);
  });

  it("disposes the workspace on abort and reports ABORTED", async () => {
    const ac = new AbortController();
    ctx.source.downloadResult = {};
    ac.abort();
    expect(await codeOf(ctx.uc.execute({ url: URL, mode: "transcribe", signal: ac.signal }))).toBe(
      "ABORTED",
    );
    expect(ctx.workspace.created[0]?.disposed).toBe(1);
    expect(ctx.transcriber.calls).toHaveLength(0);
  });

  it("aborting between chunks stops further transcription", async () => {
    const ac = new AbortController();
    ctx.audio.chunkPlan = [
      { offsetSeconds: 0, durationSeconds: 10 },
      { offsetSeconds: 10, durationSeconds: 10 },
    ];
    ctx.transcriber.results = [
      () => {
        ac.abort();
        return { text: "one", segments: [] };
      },
      { text: "two", segments: [] },
    ];
    expect(await codeOf(ctx.uc.execute({ url: URL, mode: "transcribe", signal: ac.signal }))).toBe(
      "ABORTED",
    );
    expect(ctx.transcriber.calls).toHaveLength(1);
    expect(ctx.workspace.created[0]?.disposed).toBe(1);
  });

  it("wraps non-TranscriptError as TRANSCRIPTION_FAILED with chunk index and cause", async () => {
    ctx.audio.chunkPlan = [
      { offsetSeconds: 0, durationSeconds: 10 },
      { offsetSeconds: 10, durationSeconds: 10 },
    ];
    const boom = new Error("socket hang up");
    ctx.transcriber.results = [{ text: "ok", segments: [] }, boom];
    const err = await ctx.uc.execute({ url: URL, mode: "transcribe" }).catch((e) => e);
    expect(err).toBeInstanceOf(TranscriptError);
    expect(err.code).toBe("TRANSCRIPTION_FAILED");
    expect(err.message).toContain("chunk 2/2");
    expect(err.message).toContain("socket hang up");
    expect(err.cause).toBe(boom);
  });

  it("passes TranscriptError from the transcriber through unchanged", async () => {
    const original = new TranscriptError("DEPENDENCY_MISSING", "no model");
    ctx.transcriber.results = [original];
    await expect(ctx.uc.execute({ url: URL, mode: "transcribe" })).rejects.toBe(original);
  });

  it("emits progress with ratios", async () => {
    ctx.audio.chunkPlan = [
      { offsetSeconds: 0, durationSeconds: 10 },
      { offsetSeconds: 10, durationSeconds: 10 },
    ];
    ctx.transcriber.results = [
      { text: "a", segments: [] },
      { text: "b", segments: [] },
    ];
    const events: Array<{ message: string; ratio?: number }> = [];
    await ctx.uc.execute({ url: URL, mode: "transcribe", onProgress: (p) => events.push(p) });
    const ratios = events.filter((e) => e.ratio !== undefined).map((e) => e.ratio);
    expect(ratios).toEqual([0, 0.5, 1]);
    expect(events[0]?.message).toBe("Downloading audio");
    expect(events.at(-1)).toEqual({ message: "Done", ratio: 1 });
  });

  it("reports caption lookup progress in auto mode", async () => {
    const events: string[] = [];
    const c = setup({ captions: [new FakeCaptionProvider("c", null)] });
    c.transcriber.results = [{ text: "x", segments: [] }];
    await c.uc.execute({ url: URL, onProgress: (p) => events.push(p.message) });
    expect(events[0]).toBe("Looking for published captions");
  });
});
