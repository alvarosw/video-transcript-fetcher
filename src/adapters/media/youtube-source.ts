import { TranscriptError } from "../../domain/errors.js";
import type { VideoMetadata } from "../../domain/types.js";
import type { DownloadedAudio, MediaSourcePort } from "../../ports/index.js";
import { parseYouTubeUrl, youtubeWatchUrl } from "./url.js";
import { toDownloadedAudio } from "./ytdlp-mapping.js";
import type { YtDlpClient } from "./ytdlp-types.js";

export class YouTubeSource implements MediaSourcePort {
  readonly platform = "youtube" as const;

  constructor(private readonly ytdlp: YtDlpClient) {}

  canHandle(url: string): boolean {
    return parseYouTubeUrl(url) !== null;
  }

  parse(url: string): VideoMetadata {
    const id = parseYouTubeUrl(url);
    if (!id) {
      throw new TranscriptError("UNSUPPORTED_URL", `Not a recognised YouTube video URL: ${url}`);
    }
    return { platform: this.platform, id, url: youtubeWatchUrl(id) };
  }

  async downloadAudio(
    video: VideoMetadata,
    workDir: string,
    signal?: AbortSignal,
  ): Promise<DownloadedAudio> {
    return toDownloadedAudio(video, await this.ytdlp.downloadAudio(video.url, workDir, signal));
  }
}
