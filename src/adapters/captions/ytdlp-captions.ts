/**
 * Caption provider backed by yt-dlp: lists the subtitle tracks from `yt-dlp -J`
 * and downloads the chosen one (json3 or vtt). Used as the second caption source.
 */
import { readFile } from "node:fs/promises";
import { extname } from "node:path";
import type {
  CaptionTrack,
  Platform,
  TranscriptSegment,
  VideoMetadata,
} from "../../domain/types.js";
import type {
  CaptionFetchOptions,
  CaptionProviderPort,
  LoggerPort,
  WorkspacePort,
} from "../../ports/index.js";
import type { YtDlpClient, YtDlpInfo } from "../media/ytdlp-types.js";
import { parseJson3, parseVtt } from "./parsers.js";
import { type CaptionTrackRef, selectTrack } from "./track-selection.js";

export interface YtDlpCaptionsOptions {
  ytdlp: YtDlpClient;
  workspace: WorkspacePort;
  logger: LoggerPort;
}

const ORIG_SUFFIX = "-orig";

/** Build the track list from yt-dlp metadata. */
const listTracks = (info: YtDlpInfo): { refs: CaptionTrackRef[]; originalLanguage?: string } => {
  const autoKeys = Object.keys(info.automatic_captions ?? {});
  // yt-dlp lists ~100 machine-translated languages under automatic_captions. Only keep
  // the original-language track ("<lang>" or "<lang>-orig"), which is the real speech.
  const origKey = autoKeys.find((key) => key.endsWith(ORIG_SUFFIX));
  const originalLanguage = info.language ?? origKey?.slice(0, -ORIG_SUFFIX.length);

  const refs: CaptionTrackRef[] = [];
  for (const languageCode of Object.keys(info.subtitles ?? {})) {
    if (languageCode === "live_chat") continue;
    refs.push({ languageCode, kind: "manual" });
  }
  for (const languageCode of autoKeys) {
    const isOriginal = languageCode === originalLanguage || languageCode === origKey;
    if (isOriginal) refs.push({ languageCode, kind: "auto" });
  }
  return { refs, originalLanguage };
};

export class YtDlpCaptions implements CaptionProviderPort {
  readonly id = "youtube-captions-ytdlp";

  private readonly ytdlp: YtDlpClient;
  private readonly workspace: WorkspacePort;
  private readonly logger: LoggerPort;

  constructor(opts: YtDlpCaptionsOptions) {
    this.ytdlp = opts.ytdlp;
    this.workspace = opts.workspace;
    this.logger = opts.logger;
  }

  supports(platform: Platform): boolean {
    return platform === "youtube";
  }

  async fetchCaptions(
    video: VideoMetadata,
    options: CaptionFetchOptions,
  ): Promise<CaptionTrack | null> {
    const { signal } = options;
    const info = await this.ytdlp.fetchInfo(video.url, signal);

    const { refs, originalLanguage } = listTracks(info);
    const chosen = selectTrack(refs, options.languages, originalLanguage);
    if (!chosen) {
      this.logger.debug("yt-dlp: no caption tracks", { videoId: video.id });
      return null;
    }

    const ws = await this.workspace.create();
    try {
      const path = await this.ytdlp.downloadSubtitle(
        video.url,
        ws.dir,
        chosen.languageCode,
        chosen.kind,
        signal,
      );
      if (!path) return null;

      const content = await readFile(path, "utf8");
      const extension = extname(path).toLowerCase();
      let segments: TranscriptSegment[];
      if (extension === ".json3") {
        segments = parseJson3(content);
      } else if (extension === ".vtt") {
        segments = parseVtt(content);
      } else {
        this.logger.warn("yt-dlp: unexpected subtitle format", { path });
        return null;
      }
      if (segments.length === 0) return null;

      return {
        language: chosen.languageCode.replace(/-orig$/, ""),
        kind: chosen.kind,
        segments,
        video: {
          title: info.title,
          author: info.uploader ?? info.channel,
          durationSeconds: info.duration,
        },
      };
    } finally {
      await ws.dispose().catch((err: unknown) => {
        this.logger.warn("yt-dlp: failed to remove caption workspace", {
          error: err instanceof Error ? err.message : String(err),
        });
      });
    }
  }
}
