import { describe, expect, it, vi } from "vitest";
import { InstagramSource } from "../../../src/adapters/media/instagram-source.js";
import { YouTubeSource } from "../../../src/adapters/media/youtube-source.js";
import { toDownloadedAudio } from "../../../src/adapters/media/ytdlp-mapping.js";
import { TranscriptError } from "../../../src/domain/errors.js";
import { fakeYtDlp } from "../helpers.js";

const expectUnsupported = (fn: () => unknown) => {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(TranscriptError);
    expect((err as TranscriptError).code).toBe("UNSUPPORTED_URL");
    return;
  }
  throw new Error("expected UNSUPPORTED_URL");
};

describe("YouTubeSource", () => {
  const source = new YouTubeSource(fakeYtDlp());

  it("canHandle / parse produce canonical metadata", () => {
    expect(source.platform).toBe("youtube");
    expect(source.canHandle("https://youtu.be/dQw4w9WgXcQ?t=3")).toBe(true);
    expect(source.canHandle("https://notyoutube.com/watch?v=dQw4w9WgXcQ")).toBe(false);
    expect(source.parse("youtu.be/dQw4w9WgXcQ")).toEqual({
      platform: "youtube",
      id: "dQw4w9WgXcQ",
      url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
    });
  });

  it("parse throws UNSUPPORTED_URL for foreign urls", () => {
    expectUnsupported(() => source.parse("https://example.com/x"));
    expectUnsupported(() => source.parse("https://www.youtube.com/@chan"));
  });

  it("downloadAudio maps title/author/duration/language from yt-dlp", async () => {
    const download = vi.fn(async () => ({
      path: "/w/audio.webm",
      info: {
        id: "dQw4w9WgXcQ",
        title: "Song",
        uploader: "Rick",
        channel: "Chan",
        duration: 213,
        language: "en",
      },
    }));
    const s = new YouTubeSource(fakeYtDlp({ downloadAudio: download }));
    const signal = new AbortController().signal;
    const video = s.parse("https://youtu.be/dQw4w9WgXcQ");
    const result = await s.downloadAudio(video, "/w", signal);
    expect(download).toHaveBeenCalledWith(video.url, "/w", signal);
    expect(result.audio).toEqual({ path: "/w/audio.webm", durationSeconds: 213 });
    expect(result.video).toEqual({
      ...video,
      title: "Song",
      author: "Rick",
      durationSeconds: 213,
      language: "en",
    });
  });
});

describe("InstagramSource", () => {
  const source = new InstagramSource(fakeYtDlp());

  it("canHandle / parse normalise to the reel url", () => {
    expect(source.platform).toBe("instagram");
    expect(source.canHandle("https://www.instagram.com/p/Cabc123/")).toBe(true);
    expect(source.canHandle("https://www.instagram.com/someuser/")).toBe(false);
    expect(source.parse("https://www.instagram.com/tv/Cabc123/?igsh=1")).toEqual({
      platform: "instagram",
      id: "Cabc123",
      url: "https://www.instagram.com/reel/Cabc123/",
    });
  });

  it("parse throws UNSUPPORTED_URL for stories and profiles", () => {
    expectUnsupported(() => source.parse("https://www.instagram.com/stories/u/123/"));
    expectUnsupported(() => source.parse("https://www.instagram.com/u/"));
  });

  it("downloadAudio maps yt-dlp info (channel fallback for author)", async () => {
    const s = new InstagramSource(
      fakeYtDlp({
        downloadAudio: async () => ({
          path: "/w/audio.m4a",
          info: { id: "Cabc123", title: "Reel", channel: "someone", duration: 12.5 },
        }),
      }),
    );
    const video = s.parse("https://www.instagram.com/reel/Cabc123/");
    const result = await s.downloadAudio(video, "/w");
    expect(result.video.author).toBe("someone");
    expect(result.video.durationSeconds).toBe(12.5);
    expect(result.video.language).toBeUndefined();
  });

  it("propagates download errors", async () => {
    const s = new InstagramSource(
      fakeYtDlp({
        downloadAudio: async () => {
          throw new TranscriptError("DOWNLOAD_FAILED", "boom");
        },
      }),
    );
    await expect(
      s.downloadAudio({ platform: "instagram", id: "a", url: "u" }, "/w"),
    ).rejects.toMatchObject({ code: "DOWNLOAD_FAILED" });
  });
});

describe("toDownloadedAudio", () => {
  const base = {
    platform: "youtube" as const,
    id: "i",
    url: "u",
    title: "old",
    author: "oldA",
    durationSeconds: 5,
    language: "pt",
  };

  it("keeps existing metadata when yt-dlp has none", () => {
    const r = toDownloadedAudio(base, { path: "/p", info: { id: "i" } });
    expect(r.video).toEqual(base);
    expect(r.audio).toEqual({ path: "/p", durationSeconds: undefined });
  });

  it("prefers uploader over channel and overrides old values", () => {
    const r = toDownloadedAudio(base, {
      path: "/p",
      info: { id: "i", title: "new", uploader: "U", channel: "C", duration: 9, language: "en" },
    });
    expect(r.video).toMatchObject({
      title: "new",
      author: "U",
      durationSeconds: 9,
      language: "en",
    });
  });
});
