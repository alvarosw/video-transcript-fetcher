/**
 * YouTube captions via the Innertube HTTP API, without API keys or yt-dlp.
 * Same approach as the python `youtube-transcript-api` package:
 * 1. Read the watch page to get the public INNERTUBE_API_KEY.
 * 2. Ask the player endpoint for the caption track list (as the ANDROID client).
 * 3. Download the chosen track as timed-text XML (or json3) and parse it.
 */
import { TranscriptError } from "../../domain/errors.js";
import type {
  CaptionTrack,
  Platform,
  TranscriptSegment,
  VideoMetadata,
} from "../../domain/types.js";
import type { CaptionFetchOptions, CaptionProviderPort, LoggerPort } from "../../ports/index.js";
import { parseJson3, parseTimedTextXml } from "./parsers.js";
import { type CaptionTrackRef, selectTrack } from "./track-selection.js";

const WATCH_URL = "https://www.youtube.com/watch";
const PLAYER_URL = "https://www.youtube.com/youtubei/v1/player";
const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const ANDROID_CLIENT = { clientName: "ANDROID", clientVersion: "20.10.38" };

export interface YouTubeInnertubeOptions {
  logger: LoggerPort;
  fetch?: typeof fetch;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const throwIfAborted = (signal?: AbortSignal): void => {
  if (signal?.aborted) throw new TranscriptError("ABORTED", "Operation aborted");
};

/** Caption track names come as `{ runs: [{ text }] }` or `{ simpleText }`. */
const readTrackName = (name: unknown): string | undefined => {
  if (!isRecord(name)) return undefined;
  if (typeof name.simpleText === "string") return name.simpleText;
  if (Array.isArray(name.runs)) {
    const first = name.runs[0];
    if (isRecord(first) && typeof first.text === "string") return first.text;
  }
  return undefined;
};

export class YouTubeInnertubeCaptions implements CaptionProviderPort {
  readonly id = "youtube-captions";

  private readonly logger: LoggerPort;
  private readonly fetchFn: typeof fetch;

  constructor(opts: YouTubeInnertubeOptions) {
    this.logger = opts.logger;
    this.fetchFn = opts.fetch ?? globalThis.fetch;
  }

  supports(platform: Platform): boolean {
    return platform === "youtube";
  }

  async fetchCaptions(
    video: VideoMetadata,
    options: CaptionFetchOptions,
  ): Promise<CaptionTrack | null> {
    const { signal } = options;

    const apiKey = await this.fetchApiKey(video.id, signal);
    if (!apiKey) {
      this.logger.debug("innertube: no INNERTUBE_API_KEY on watch page", { videoId: video.id });
      return null;
    }

    const player = await this.fetchPlayer(apiKey, video.id, signal);
    const tracks = this.readTracks(player, video.id);
    if (!tracks) return null;

    const chosen = selectTrack(tracks.refs, options.languages, tracks.originalLanguage);
    if (!chosen?.url) return null;

    const segments = await this.fetchSegments(chosen.url, signal);
    if (segments.length === 0) {
      this.logger.warn("innertube: caption track returned no segments", {
        videoId: video.id,
        language: chosen.languageCode,
      });
      return null;
    }

    return {
      language: chosen.languageCode,
      kind: chosen.kind,
      segments,
      video: tracks.video,
    };
  }

  /** GET the watch page and extract INNERTUBE_API_KEY (retrying once past the EU consent wall). */
  private async fetchApiKey(videoId: string, signal?: AbortSignal): Promise<string | undefined> {
    const url = `${WATCH_URL}?v=${encodeURIComponent(videoId)}`;
    let html = await this.getText(url, { headers: this.baseHeaders(), signal }, "watch page");

    if (html.includes('action="https://consent.youtube.com/s"')) {
      this.logger.debug("innertube: consent page detected, retrying with consent cookies");
      html = await this.getText(
        url,
        { headers: { ...this.baseHeaders(), Cookie: "CONSENT=YES+cb; SOCS=CAI" }, signal },
        "watch page (consent)",
      );
    }

    return /"INNERTUBE_API_KEY":\s*"([a-zA-Z0-9_-]+)"/.exec(html)?.[1];
  }

  /** POST the player endpoint and return the parsed JSON body. */
  private async fetchPlayer(
    apiKey: string,
    videoId: string,
    signal?: AbortSignal,
  ): Promise<unknown> {
    throwIfAborted(signal);
    let response: Response;
    try {
      response = await this.fetchFn(`${PLAYER_URL}?key=${apiKey}`, {
        method: "POST",
        headers: { ...this.baseHeaders(), "Content-Type": "application/json" },
        body: JSON.stringify({
          context: { client: ANDROID_CLIENT },
          videoId,
        }),
        signal,
      });
    } catch (err) {
      throw this.wrapNetworkError("innertube player request", err, signal);
    }
    if (!response.ok) {
      throw new Error(`YouTube player request failed: HTTP ${response.status}`);
    }
    return response.json();
  }

  /** Extract caption tracks and video metadata from the player response. */
  private readTracks(
    player: unknown,
    videoId: string,
  ): { refs: CaptionTrackRef[]; originalLanguage?: string; video: Partial<VideoMetadata> } | null {
    if (!isRecord(player)) return null;

    const playability = isRecord(player.playabilityStatus) ? player.playabilityStatus : {};
    const status = typeof playability.status === "string" ? playability.status : "UNKNOWN";
    const reason = typeof playability.reason === "string" ? playability.reason : "";

    const details = isRecord(player.videoDetails) ? player.videoDetails : {};
    const video: Partial<VideoMetadata> = {
      title: typeof details.title === "string" ? details.title : undefined,
      author: typeof details.author === "string" ? details.author : undefined,
      durationSeconds:
        typeof details.lengthSeconds === "string" && Number.isFinite(Number(details.lengthSeconds))
          ? Number(details.lengthSeconds)
          : undefined,
    };

    const captions = isRecord(player.captions) ? player.captions : {};
    const renderer = isRecord(captions.playerCaptionsTracklistRenderer)
      ? captions.playerCaptionsTracklistRenderer
      : {};
    const rawTracks = Array.isArray(renderer.captionTracks) ? renderer.captionTracks : [];

    if (rawTracks.length === 0) {
      if (status === "LOGIN_REQUIRED" && /bot/i.test(reason)) {
        this.logger.warn("innertube: YouTube asked for sign-in (bot check)", { videoId, reason });
      } else {
        this.logger.debug("innertube: no caption tracks", { videoId, status, reason });
      }
      return null;
    }

    const refs: CaptionTrackRef[] = [];
    let originalLanguage: string | undefined;
    for (const raw of rawTracks) {
      if (
        !isRecord(raw) ||
        typeof raw.languageCode !== "string" ||
        typeof raw.baseUrl !== "string"
      ) {
        continue;
      }
      const isAuto = raw.kind === "asr";
      const ref: CaptionTrackRef = {
        languageCode: raw.languageCode,
        kind: isAuto ? "auto" : "manual",
        url: raw.baseUrl,
        name: readTrackName(raw.name),
      };
      refs.push(ref);
      // Auto-generated tracks are in the spoken (original) language.
      if (isAuto) originalLanguage ??= raw.languageCode;
    }

    if (refs.length === 0) return null;
    return { refs, originalLanguage, video };
  }

  /** Download a caption track. srv3 is removed (it has a different layout), json3 is the fallback. */
  private async fetchSegments(baseUrl: string, signal?: AbortSignal): Promise<TranscriptSegment[]> {
    const xmlUrl = baseUrl.replace("&fmt=srv3", "");
    const body = await this.getText(
      xmlUrl,
      { headers: this.baseHeaders(), signal },
      "caption track",
    );
    if (body.trim() !== "") return parseTimedTextXml(body);

    this.logger.debug("innertube: empty timed-text body, retrying as json3");
    const json = await this.getText(
      `${xmlUrl}&fmt=json3`,
      { headers: this.baseHeaders(), signal },
      "caption track (json3)",
    );
    return parseJson3(json);
  }

  private async getText(
    url: string,
    init: { headers: Record<string, string>; signal?: AbortSignal },
    what: string,
  ): Promise<string> {
    throwIfAborted(init.signal);
    let response: Response;
    try {
      response = await this.fetchFn(url, { headers: init.headers, signal: init.signal });
    } catch (err) {
      throw this.wrapNetworkError(`YouTube ${what} request`, err, init.signal);
    }
    if (!response.ok) {
      throw new Error(`YouTube ${what} request failed: HTTP ${response.status}`);
    }
    return response.text();
  }

  private baseHeaders(): Record<string, string> {
    return {
      "Accept-Language": "en-US,en;q=0.9",
      "User-Agent": USER_AGENT,
    };
  }

  private wrapNetworkError(what: string, err: unknown, signal?: AbortSignal): Error {
    if (signal?.aborted) return new TranscriptError("ABORTED", "Operation aborted", { cause: err });
    const message = err instanceof Error ? err.message : String(err);
    return new Error(`${what} failed: ${message}`, { cause: err });
  }
}
