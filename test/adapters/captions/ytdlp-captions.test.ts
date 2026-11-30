import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { YtDlpCaptions } from "../../../src/adapters/captions/ytdlp-captions.js";
import type { YtDlpInfo } from "../../../src/adapters/media/ytdlp-types.js";
import type { VideoMetadata } from "../../../src/domain/types.js";
import type { WorkspacePort } from "../../../src/ports/index.js";
import { fakeYtDlp, silentLogger } from "../helpers.js";
import { makeTempDir } from "../temp.js";

const video: VideoMetadata = { platform: "youtube", id: "abcdefghijk", url: "https://y/watch" };
const entry = (ext: string) => [{ ext, url: "https://x" }];

const JSON3 = JSON.stringify({
  events: [{ tStartMs: 1000, dDurationMs: 1000, segs: [{ utf8: "from json3" }] }],
});
const VTT = "WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nfrom vtt\n";

const setup = async (
  info: YtDlpInfo,
  produce?: (dir: string) => Promise<string | null>,
  options: { disposeFails?: boolean } = {},
) => {
  const dir = await makeTempDir();
  const dispose = vi.fn(async () => {
    if (options.disposeFails) throw new Error("rm failed");
  });
  const workspace: WorkspacePort = { create: async () => ({ dir, dispose }) };
  const downloadSubtitle = vi.fn(
    async (_url: string, d: string, _lang: string, _kind: "manual" | "auto") =>
      produce ? produce(d) : null,
  );
  const ytdlp = fakeYtDlp({ fetchInfo: async () => info, downloadSubtitle });
  const logger = silentLogger();
  const provider = new YtDlpCaptions({ ytdlp, workspace, logger });
  return { provider, dispose, downloadSubtitle, logger };
};

describe("YtDlpCaptions", () => {
  it("supports only youtube", () => {
    const { provider } = {
      provider: new YtDlpCaptions({
        ytdlp: fakeYtDlp(),
        workspace: { create: async () => ({ dir: "", dispose: async () => {} }) },
        logger: silentLogger(),
      }),
    };
    expect(provider.supports("youtube")).toBe(true);
    expect(provider.supports("instagram")).toBe(false);
  });

  it("returns null (without creating a download) when there are no tracks", async () => {
    const { provider, downloadSubtitle } = await setup({
      id: "x",
      automatic_captions: {},
      subtitles: {},
    });
    expect(await provider.fetchCaptions(video, { languages: ["en"] })).toBeNull();
    expect(downloadSubtitle).not.toHaveBeenCalled();
  });

  it("filters machine-translated auto captions: only the original language is selectable", async () => {
    const info: YtDlpInfo = {
      id: "x",
      language: "en",
      automatic_captions: {
        en: entry("vtt"),
        "en-orig": entry("vtt"),
        pt: entry("vtt"),
        fr: entry("vtt"),
      },
    };
    const { provider, downloadSubtitle } = await setup(info, async (d) => {
      const p = join(d, "subs.en.vtt");
      await writeFile(p, VTT);
      return p;
    });
    // Asking for Portuguese must NOT select the machine translation "pt".
    const track = await provider.fetchCaptions(video, { languages: ["pt"] });
    expect(track?.kind).toBe("auto");
    const lang = downloadSubtitle.mock.calls[0]?.[2];
    expect(["en", "en-orig"]).toContain(lang);
    expect(lang).not.toBe("pt");
  });

  it("derives the original language from a -orig key when info.language is missing, and strips -orig", async () => {
    const info: YtDlpInfo = {
      id: "x",
      title: "T",
      channel: "Chan",
      duration: 99,
      automatic_captions: { "es-orig": entry("json3"), en: entry("json3") },
    };
    const { provider, downloadSubtitle } = await setup(info, async (d) => {
      const p = join(d, "subs.es-orig.json3");
      await writeFile(p, JSON3);
      return p;
    });
    const track = await provider.fetchCaptions(video, { languages: [] });
    expect(downloadSubtitle.mock.calls[0]?.[2]).toBe("es-orig");
    expect(downloadSubtitle.mock.calls[0]?.[3]).toBe("auto");
    expect(track).toEqual({
      language: "es",
      kind: "auto",
      segments: [{ start: 1, end: 2, text: "from json3" }],
      video: { title: "T", author: "Chan", durationSeconds: 99 },
    });
  });

  it("skips live_chat and prefers manual subtitles in the preferred language", async () => {
    const info: YtDlpInfo = {
      id: "x",
      uploader: "Up",
      language: "en",
      subtitles: { live_chat: entry("json"), "pt-BR": entry("vtt") },
      automatic_captions: { "en-orig": entry("vtt") },
    };
    const { provider, downloadSubtitle } = await setup(info, async (d) => {
      const p = join(d, "subs.pt-BR.vtt");
      await writeFile(p, VTT);
      return p;
    });
    const track = await provider.fetchCaptions(video, { languages: ["pt"] });
    expect(downloadSubtitle.mock.calls[0]?.slice(2, 4)).toEqual(["pt-BR", "manual"]);
    expect(track).toMatchObject({
      language: "pt-BR",
      kind: "manual",
      segments: [{ start: 1, end: 2, text: "from vtt" }],
      video: { author: "Up" },
    });
  });

  it("returns null when only live_chat exists", async () => {
    const { provider } = await setup({ id: "x", subtitles: { live_chat: entry("json") } });
    expect(await provider.fetchCaptions(video, { languages: ["en"] })).toBeNull();
  });

  it("picks the json3 parser vs the vtt parser by file extension", async () => {
    const info: YtDlpInfo = { id: "x", language: "en", subtitles: { en: entry("json3") } };
    const j = await setup(info, async (d) => {
      const p = join(d, "subs.en.json3");
      await writeFile(p, JSON3);
      return p;
    });
    expect((await j.provider.fetchCaptions(video, { languages: ["en"] }))?.segments[0]?.text).toBe(
      "from json3",
    );
    const v = await setup(info, async (d) => {
      const p = join(d, "subs.en.VTT");
      await writeFile(p, VTT);
      return p;
    });
    expect((await v.provider.fetchCaptions(video, { languages: ["en"] }))?.segments[0]?.text).toBe(
      "from vtt",
    );
  });

  it("returns null for unexpected extensions, empty parses and missing downloads", async () => {
    const info: YtDlpInfo = { id: "x", subtitles: { en: entry("srt") } };
    const odd = await setup(info, async (d) => {
      const p = join(d, "subs.en.srt");
      await writeFile(p, "1\n");
      return p;
    });
    expect(await odd.provider.fetchCaptions(video, { languages: ["en"] })).toBeNull();
    expect(odd.logger.warn).toHaveBeenCalled();

    const empty = await setup(info, async (d) => {
      const p = join(d, "subs.en.vtt");
      await writeFile(p, "WEBVTT\n");
      return p;
    });
    expect(await empty.provider.fetchCaptions(video, { languages: ["en"] })).toBeNull();

    const none = await setup(info, async () => null);
    expect(await none.provider.fetchCaptions(video, { languages: ["en"] })).toBeNull();
    expect(none.dispose).toHaveBeenCalledTimes(1);
  });

  it("disposes the workspace even when the download fails", async () => {
    const info: YtDlpInfo = { id: "x", subtitles: { en: entry("vtt") } };
    const { provider, dispose } = await setup(info, async () => {
      throw new Error("download blew up");
    });
    await expect(provider.fetchCaptions(video, { languages: ["en"] })).rejects.toThrow(
      "download blew up",
    );
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it("a failing dispose is logged and does not mask the result", async () => {
    const info: YtDlpInfo = { id: "x", subtitles: { en: entry("vtt") } };
    const { provider, logger } = await setup(
      info,
      async (d) => {
        const p = join(d, "subs.en.vtt");
        await writeFile(p, VTT);
        return p;
      },
      { disposeFails: true },
    );
    expect(await provider.fetchCaptions(video, { languages: ["en"] })).not.toBeNull();
    expect(logger.warn).toHaveBeenCalled();
  });

  it("forwards the signal to fetchInfo and downloadSubtitle", async () => {
    const info: YtDlpInfo = { id: "x", subtitles: { en: entry("vtt") } };
    const signal = new AbortController().signal;
    const fetchInfo = vi.fn(async () => info);
    const downloadSubtitle = vi.fn(async () => null);
    const dir = await makeTempDir();
    const provider = new YtDlpCaptions({
      ytdlp: fakeYtDlp({ fetchInfo, downloadSubtitle }),
      workspace: { create: async () => ({ dir, dispose: async () => {} }) },
      logger: silentLogger(),
    });
    await provider.fetchCaptions(video, { languages: ["en"], signal });
    expect(fetchInfo).toHaveBeenCalledWith(video.url, signal);
    expect(downloadSubtitle).toHaveBeenCalledWith(video.url, dir, "en", "manual", signal);
  });
});
