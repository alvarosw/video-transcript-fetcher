/**
 * Offline URL parsing for the supported platforms. Never throws and never does I/O.
 */

const YOUTUBE_ID = /^[A-Za-z0-9_-]{11}$/;
const INSTAGRAM_CODE = /^[A-Za-z0-9_-]+$/;

/** Parse a string into a URL, accepting scheme-less input such as `youtu.be/ID`. */
const toUrl = (raw: string): URL | null => {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    const url = new URL(withScheme);
    return url.protocol === "http:" || url.protocol === "https:" ? url : null;
  } catch {
    return null;
  }
};

/** True when `hostname` is `domain` or one of its subdomains (www., m., music., ...). */
const isHost = (hostname: string, domain: string): boolean =>
  hostname === domain || hostname.endsWith(`.${domain}`);

const pathSegments = (url: URL): string[] => url.pathname.split("/").filter(Boolean);

const validYouTubeId = (id: string | undefined | null): string | null =>
  id && YOUTUBE_ID.test(id) ? id : null;

/** Extract the 11-character video id from any supported YouTube URL shape. */
export const parseYouTubeUrl = (url: string): string | null => {
  const parsed = toUrl(url);
  if (!parsed) return null;
  const host = parsed.hostname.toLowerCase();
  const segments = pathSegments(parsed);

  if (host === "youtu.be" || host === "www.youtu.be") {
    return validYouTubeId(segments[0]);
  }

  if (isHost(host, "youtube.com")) {
    const [first, second] = segments;
    if (first === "watch") return validYouTubeId(parsed.searchParams.get("v"));
    if (first === "shorts" || first === "live" || first === "embed" || first === "v") {
      return validYouTubeId(second);
    }
    return null;
  }

  if (isHost(host, "youtube-nocookie.com")) {
    const [first, second] = segments;
    return first === "embed" ? validYouTubeId(second) : null;
  }

  return null;
};

const INSTAGRAM_KINDS = new Set(["reel", "reels", "p", "tv"]);

/** Extract the shortcode from an Instagram post / reel / IGTV URL. */
export const parseInstagramUrl = (url: string): string | null => {
  const parsed = toUrl(url);
  if (!parsed) return null;
  const host = parsed.hostname.toLowerCase();
  if (!isHost(host, "instagram.com")) return null;

  const segments = pathSegments(parsed);
  const isValid = (code: string | undefined): code is string =>
    code !== undefined && INSTAGRAM_CODE.test(code);

  // /reel/CODE, /reels/CODE, /p/CODE, /tv/CODE
  if (segments.length >= 2 && INSTAGRAM_KINDS.has(segments[0] ?? "")) {
    const code = segments[1];
    return isValid(code) ? code : null;
  }

  // /USERNAME/reel/CODE, /USERNAME/p/CODE
  if (segments.length >= 3 && (segments[1] === "reel" || segments[1] === "p")) {
    const code = segments[2];
    return isValid(code) ? code : null;
  }

  return null;
};

export const youtubeWatchUrl = (id: string) => `https://www.youtube.com/watch?v=${id}`;

export const instagramReelUrl = (code: string) => `https://www.instagram.com/reel/${code}/`;
