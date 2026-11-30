import { TranscriptError } from "../../domain/errors.js";
import type { VideoMetadata } from "../../domain/types.js";
import type { DownloadedAudio, MediaSourcePort } from "../../ports/index.js";
import { instagramReelUrl, parseInstagramUrl } from "./url.js";
import { toDownloadedAudio } from "./ytdlp-mapping.js";
import type { YtDlpClient } from "./ytdlp-types.js";

export class InstagramSource implements MediaSourcePort {
  readonly platform = "instagram" as const;

  constructor(private readonly ytdlp: YtDlpClient) {}

  canHandle(url: string): boolean {
    return parseInstagramUrl(url) !== null;
  }

  parse(url: string): VideoMetadata {
    const id = parseInstagramUrl(url);
    if (!id) {
      throw new TranscriptError(
        "UNSUPPORTED_URL",
        `Not a recognised Instagram post/reel URL: ${url}`,
      );
    }
    return { platform: this.platform, id, url: instagramReelUrl(id) };
  }

  async downloadAudio(
    video: VideoMetadata,
    workDir: string,
    signal?: AbortSignal,
  ): Promise<DownloadedAudio> {
    return toDownloadedAudio(video, await this.ytdlp.downloadAudio(video.url, workDir, signal));
  }
}
