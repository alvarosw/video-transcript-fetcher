import type { VideoMetadata } from "../../domain/types.js";
import type { DownloadedAudio } from "../../ports/index.js";
import type { YtDlpDownloadResult } from "./ytdlp-types.js";

/** Merge what yt-dlp learned about a video into our VideoMetadata. */
export const toDownloadedAudio = (
  video: VideoMetadata,
  { path, info }: YtDlpDownloadResult,
): DownloadedAudio => ({
  audio: { path, durationSeconds: info.duration },
  video: {
    ...video,
    title: info.title ?? video.title,
    author: info.uploader ?? info.channel ?? video.author,
    durationSeconds: info.duration ?? video.durationSeconds,
    language: info.language ?? video.language,
  },
});
