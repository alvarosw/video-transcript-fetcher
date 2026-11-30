/**
 * Contract of the yt-dlp wrapper. Implemented by `YtDlp` (ytdlp.ts) and consumed by
 * the media sources and by the yt-dlp caption provider. Kept separate so consumers
 * can be unit-tested with a fake.
 */

/** Subset of `yt-dlp -J` output we rely on. */
export interface YtDlpInfo {
  id: string;
  title?: string;
  uploader?: string;
  channel?: string;
  duration?: number;
  webpage_url?: string;
  /** Original language of the video when known (YouTube). */
  language?: string;
  /** Manual subtitles: lang -> list of formats. */
  subtitles?: Record<string, Array<{ ext: string; url: string; name?: string }>>;
  /** Auto-generated captions: lang -> list of formats. */
  automatic_captions?: Record<string, Array<{ ext: string; url: string; name?: string }>>;
}

export interface YtDlpDownloadResult {
  /** Absolute path of the downloaded audio file. */
  path: string;
  info: YtDlpInfo;
}

export interface YtDlpClient {
  /** Resolve (and download into the cache if needed) the yt-dlp executable path. */
  ensureBinary(signal?: AbortSignal): Promise<string>;
  /** Fetch metadata (`yt-dlp -J --skip-download`). */
  fetchInfo(url: string, signal?: AbortSignal): Promise<YtDlpInfo>;
  /** Download the best audio-only stream (no re-encoding) into `workDir`. */
  downloadAudio(url: string, workDir: string, signal?: AbortSignal): Promise<YtDlpDownloadResult>;
  /**
   * Download one subtitle track as json3 (preferred) or vtt into `workDir`.
   * Returns the absolute file path, or null if yt-dlp produced nothing.
   */
  downloadSubtitle(
    url: string,
    workDir: string,
    lang: string,
    kind: "manual" | "auto",
    signal?: AbortSignal,
  ): Promise<string | null>;
}
