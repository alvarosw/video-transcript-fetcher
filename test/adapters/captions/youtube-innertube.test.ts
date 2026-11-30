import { describe, expect, it, vi } from "vitest";
import { YouTubeInnertubeCaptions } from "../../../src/adapters/captions/youtube-innertube.js";
import type { VideoMetadata } from "../../../src/domain/types.js";
import { silentLogger } from "../helpers.js";

const video: VideoMetadata = {
  platform: "youtube",
  id: "dQw4w9WgXcQ",
  url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
};

const WATCH_HTML = 'var ytcfg = {"INNERTUBE_API_KEY": "AIzaFakeKey-123_x", "OTHER": 1};';
const CONSENT_HTML = '<form action="https://consent.youtube.com/s" method="POST"></form>';

const XML = `<?xml version="1.0"?><transcript><text start="1" dur="2">Hello &amp;amp; bye</text></transcript>`;
const JSON3 = JSON.stringify({
  events: [{ tStartMs: 2000, dDurationMs: 1000, segs: [{ utf8: "json three" }] }],
});

const playerJson = (overrides: Record<string, unknown> = {}) => ({
  playabilityStatus: { status: "OK" },
  videoDetails: { title: "A Title", author: "An Author", lengthSeconds: "212" },
  captions: {
    playerCaptionsTracklistRenderer: {
      captionTracks: [
        {
          baseUrl: "https://www.youtube.com/api/timedtext?v=x&lang=en&fmt=srv3",
          languageCode: "en",
          name: { simpleText: "English" },
        },
        {
          baseUrl: "https://www.youtube.com/api/timedtext?v=x&lang=pt&kind=asr&fmt=srv3",
          languageCode: "pt",
          kind: "asr",
          name: { runs: [{ text: "Portuguese (auto-generated)" }] },
        },
      ],
    },
  },
  ...overrides,
});

interface Call {
  url: string;
  init: RequestInit;
}

interface Routes {
  watch?: Array<string | Response>;
  player?: unknown | Response;
  timedtext?: Array<string | Response>;
}

const text = (body: string, status = 200) => new Response(body, { status });

const makeFetch = (routes: Routes) => {
  const calls: Call[] = [];
  const watch = [...(routes.watch ?? [WATCH_HTML])];
  const timed = [...(routes.timedtext ?? [XML])];
  const fn = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init: init ?? {} });
    if (url.startsWith("https://www.youtube.com/watch?")) {
      const next = watch.shift() ?? WATCH_HTML;
      return typeof next === "string" ? text(next) : next;
    }
    if (url.startsWith("https://www.youtube.com/youtubei/v1/player")) {
      const p = routes.player ?? playerJson();
      return p instanceof Response ? p : Response.json(p);
    }
    const next = timed.shift() ?? "";
    return typeof next === "string" ? text(next) : next;
  });
  return { fn: fn as unknown as typeof fetch, calls };
};

const provider = (f: typeof fetch) =>
  new YouTubeInnertubeCaptions({ logger: silentLogger(), fetch: f });

describe("YouTubeInnertubeCaptions", () => {
  it("supports only youtube", () => {
    const p = provider(makeFetch({}).fn);
    expect(p.supports("youtube")).toBe(true);
    expect(p.supports("instagram")).toBe(false);
  });

  it("happy path: maps metadata and segments; with no preference uses the spoken-language auto track", async () => {
    const { fn, calls } = makeFetch({});
    const track = await provider(fn).fetchCaptions(video, { languages: [] });
    expect(track).toEqual({
      language: "pt",
      kind: "auto",
      segments: [{ start: 1, end: 3, text: "Hello & bye" }],
      video: { title: "A Title", author: "An Author", durationSeconds: 212 },
    });
    expect(calls).toHaveLength(3);
  });

  it("prefers a manual track in the requested language", async () => {
    const track = await provider(makeFetch({}).fn).fetchCaptions(video, { languages: ["en"] });
    expect(track).toMatchObject({ language: "en", kind: "manual" });
  });

  it("POSTs the player request as the ANDROID client with the scraped key", async () => {
    const { fn, calls } = makeFetch({});
    await provider(fn).fetchCaptions(video, { languages: ["en"] });
    const player = calls.find((c) => c.url.includes("/youtubei/v1/player"));
    expect(player?.url).toBe("https://www.youtube.com/youtubei/v1/player?key=AIzaFakeKey-123_x");
    expect(player?.init.method).toBe("POST");
    expect(JSON.parse(String(player?.init.body))).toEqual({
      context: { client: { clientName: "ANDROID", clientVersion: "20.10.38" } },
      videoId: "dQw4w9WgXcQ",
    });
    expect(((player?.init.headers ?? {}) as Record<string, string>)["Content-Type"]).toBe(
      "application/json",
    );
    expect(calls[0]?.url).toBe("https://www.youtube.com/watch?v=dQw4w9WgXcQ");
  });

  it("selects by preferred language (auto pt) and returns kind auto", async () => {
    const { fn, calls } = makeFetch({});
    const track = await provider(fn).fetchCaptions(video, { languages: ["pt-BR"] });
    expect(track?.language).toBe("pt");
    expect(track?.kind).toBe("auto");
    expect(calls.at(-1)?.url).toContain("lang=pt");
  });

  it("removes &fmt=srv3 from the timed-text URL", async () => {
    const { fn, calls } = makeFetch({});
    await provider(fn).fetchCaptions(video, { languages: ["en"] });
    const last = calls.at(-1)?.url ?? "";
    expect(last).toBe("https://www.youtube.com/api/timedtext?v=x&lang=en");
    expect(last).not.toContain("srv3");
  });

  it("falls back to json3 when the XML body is empty", async () => {
    const { fn, calls } = makeFetch({ timedtext: ["  ", JSON3] });
    const track = await provider(fn).fetchCaptions(video, { languages: ["en"] });
    expect(track?.segments).toEqual([{ start: 2, end: 3, text: "json three" }]);
    expect(calls.at(-1)?.url).toBe("https://www.youtube.com/api/timedtext?v=x&lang=en&fmt=json3");
  });

  it("returns null when the track body parses to no segments", async () => {
    const { fn } = makeFetch({ timedtext: ["<transcript></transcript>"] });
    expect(await provider(fn).fetchCaptions(video, { languages: ["en"] })).toBeNull();
  });

  it("retries the watch page once with consent cookies", async () => {
    const { fn, calls } = makeFetch({ watch: [CONSENT_HTML, WATCH_HTML] });
    const track = await provider(fn).fetchCaptions(video, { languages: ["en"] });
    expect(track).not.toBeNull();
    const watches = calls.filter((c) => c.url.startsWith("https://www.youtube.com/watch?"));
    expect(watches).toHaveLength(2);
    expect(((watches[0]?.init.headers ?? {}) as Record<string, string>).Cookie).toBeUndefined();
    expect(((watches[1]?.init.headers ?? {}) as Record<string, string>).Cookie).toContain(
      "CONSENT=",
    );
  });

  it("returns null when the watch page has no INNERTUBE_API_KEY", async () => {
    const { fn, calls } = makeFetch({ watch: ["<html>nothing</html>"] });
    expect(await provider(fn).fetchCaptions(video, { languages: ["en"] })).toBeNull();
    expect(calls).toHaveLength(1);
  });

  it("returns null when there are no caption tracks", async () => {
    const { fn } = makeFetch({
      player: playerJson({
        captions: undefined,
        playabilityStatus: {
          status: "LOGIN_REQUIRED",
          reason: "Sign in to confirm you're not a bot",
        },
      }),
    });
    expect(await provider(fn).fetchCaptions(video, { languages: ["en"] })).toBeNull();
  });

  it("returns null when tracks are malformed / the player body is not an object", async () => {
    const bad = playerJson({
      captions: {
        playerCaptionsTracklistRenderer: { captionTracks: [{ languageCode: "en" }, null] },
      },
    });
    expect(
      await provider(makeFetch({ player: bad }).fn).fetchCaptions(video, { languages: [] }),
    ).toBeNull();
    expect(
      await provider(makeFetch({ player: "str" }).fn).fetchCaptions(video, { languages: [] }),
    ).toBeNull();
  });

  it("ignores a non-numeric lengthSeconds", async () => {
    const { fn } = makeFetch({
      player: playerJson({ videoDetails: { title: "t", lengthSeconds: "abc" } }),
    });
    const track = await provider(fn).fetchCaptions(video, { languages: ["en"] });
    expect(track?.video).toEqual({ title: "t", author: undefined, durationSeconds: undefined });
  });

  it("throws on HTTP 500 from the player endpoint", async () => {
    const { fn } = makeFetch({ player: new Response("err", { status: 500 }) });
    await expect(provider(fn).fetchCaptions(video, { languages: ["en"] })).rejects.toThrow(
      /HTTP 500/,
    );
  });

  it("throws on HTTP 500 from the watch page and from the timed-text endpoint", async () => {
    await expect(
      provider(makeFetch({ watch: [text("x", 500)] }).fn).fetchCaptions(video, { languages: [] }),
    ).rejects.toThrow(/HTTP 500/);
    await expect(
      provider(makeFetch({ timedtext: [text("x", 500)] }).fn).fetchCaptions(video, {
        languages: [],
      }),
    ).rejects.toThrow(/HTTP 500/);
  });

  it("wraps network failures", async () => {
    const fn = vi.fn().mockRejectedValue(new Error("socket hang up")) as unknown as typeof fetch;
    await expect(provider(fn).fetchCaptions(video, { languages: [] })).rejects.toThrow(
      /socket hang up/,
    );
  });

  it("passes the AbortSignal to every request", async () => {
    const { fn, calls } = makeFetch({});
    const signal = new AbortController().signal;
    await provider(fn).fetchCaptions(video, { languages: ["en"], signal });
    expect(calls).toHaveLength(3);
    for (const c of calls) expect(c.init.signal).toBe(signal);
  });

  it("rejects with ABORTED when already aborted (no requests made)", async () => {
    const { fn, calls } = makeFetch({});
    const ctrl = new AbortController();
    ctrl.abort();
    await expect(
      provider(fn).fetchCaptions(video, { languages: [], signal: ctrl.signal }),
    ).rejects.toMatchObject({ code: "ABORTED" });
    expect(calls).toHaveLength(0);
  });

  it("maps a fetch failure caused by abort to ABORTED", async () => {
    const ctrl = new AbortController();
    const fn = vi.fn(async () => {
      ctrl.abort();
      throw new DOMException("aborted", "AbortError");
    }) as unknown as typeof fetch;
    await expect(
      provider(fn).fetchCaptions(video, { languages: [], signal: ctrl.signal }),
    ).rejects.toMatchObject({ code: "ABORTED" });
  });
});
