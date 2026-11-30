import { TranscriptError } from "../../src/domain/errors.js";
import type {
  AudioChunk,
  AudioFile,
  CaptionTrack,
  ChunkTranscription,
  Platform,
  VideoMetadata,
} from "../../src/domain/types.js";
import type {
  AudioProcessorPort,
  CaptionFetchOptions,
  CaptionProviderPort,
  DownloadedAudio,
  LoggerPort,
  MediaSourcePort,
  PrepareAudioOptions,
  TranscribeOptions,
  TranscriberPort,
  Workspace,
  WorkspacePort,
} from "../../src/ports/index.js";

export const silentLogger = (): LoggerPort & { warnings: string[] } => {
  const warnings: string[] = [];
  return {
    warnings,
    debug: () => {},
    info: () => {},
    warn: (m) => {
      warnings.push(m);
    },
    error: () => {},
  };
};

export class FakeMediaSource implements MediaSourcePort {
  readonly platform: Platform = "youtube";
  downloads: Array<{ video: VideoMetadata; workDir: string }> = [];
  downloadResult: Partial<DownloadedAudio> & { audio?: AudioFile; video?: VideoMetadata } = {};
  downloadError?: Error;

  canHandle(url: string): boolean {
    return url.startsWith("https://fake.test/");
  }

  parse(url: string): VideoMetadata {
    if (!this.canHandle(url)) throw new TranscriptError("UNSUPPORTED_URL", `bad ${url}`);
    return { platform: "youtube", id: url.split("/").pop() ?? "id", url };
  }

  async downloadAudio(video: VideoMetadata, workDir: string): Promise<DownloadedAudio> {
    this.downloads.push({ video, workDir });
    if (this.downloadError) throw this.downloadError;
    return {
      audio: this.downloadResult.audio ?? { path: `${workDir}/audio.m4a`, durationSeconds: 30 },
      video: this.downloadResult.video ?? { ...video, title: "Fake title" },
    };
  }
}

export class FakeCaptionProvider implements CaptionProviderPort {
  calls: Array<{ video: VideoMetadata; options: CaptionFetchOptions }> = [];
  constructor(
    readonly id: string,
    public behaviour: CaptionTrack | null | Error = null,
    private readonly platforms: Platform[] = ["youtube"],
  ) {}

  supports(platform: Platform): boolean {
    return this.platforms.includes(platform);
  }

  async fetchCaptions(video: VideoMetadata, options: CaptionFetchOptions) {
    this.calls.push({ video, options });
    if (this.behaviour instanceof Error) throw this.behaviour;
    return this.behaviour;
  }
}

export class FakeAudioProcessor implements AudioProcessorPort {
  probed: string[] = [];
  probeResult = 10;
  prepareCalls: Array<{ input: AudioFile; workDir: string; options: PrepareAudioOptions }> = [];
  /** Chunk durations/offsets to return from prepare(). */
  chunkPlan: Array<{ offsetSeconds: number; durationSeconds: number }> = [
    { offsetSeconds: 0, durationSeconds: 30 },
  ];

  async probeDuration(path: string): Promise<number> {
    this.probed.push(path);
    return this.probeResult;
  }

  async prepare(
    input: AudioFile,
    workDir: string,
    options: PrepareAudioOptions,
  ): Promise<AudioChunk[]> {
    this.prepareCalls.push({ input, workDir, options });
    return this.chunkPlan.map((c, i) => ({
      path: `${workDir}/chunk-${i}.${options.format}`,
      format: options.format,
      sampleRate: options.sampleRate,
      ...c,
    }));
  }

  async decodeToFloat32(): Promise<Float32Array> {
    return new Float32Array(0);
  }
}

export class FakeTranscriber implements TranscriberPort {
  readonly displayName: string;
  readonly defaultModel = "fake-model";
  readonly models = ["fake-model"] as const;
  readonly requirements = { format: "flac" as const, sampleRate: 16000, maxChunkSeconds: 600 };
  calls: Array<{ chunk: AudioChunk; options: TranscribeOptions }> = [];
  /** One entry per call (by index); function results/throws allowed. */
  results: Array<ChunkTranscription | Error | ((c: AudioChunk) => ChunkTranscription)> = [];

  constructor(readonly id = "fake") {
    this.displayName = `Fake ${id}`;
  }

  async transcribe(chunk: AudioChunk, options: TranscribeOptions): Promise<ChunkTranscription> {
    const index = this.calls.length;
    this.calls.push({ chunk, options });
    const r = this.results[index] ?? { text: "", segments: [] };
    if (r instanceof Error) throw r;
    return typeof r === "function" ? r(chunk) : r;
  }
}

export class FakeWorkspace implements WorkspacePort {
  created: FakeWs[] = [];
  async create(): Promise<Workspace> {
    const ws = new FakeWs(`/fake/ws-${this.created.length}`);
    this.created.push(ws);
    return ws;
  }
}

export class FakeWs implements Workspace {
  disposed = 0;
  constructor(readonly dir: string) {}
  async dispose(): Promise<void> {
    this.disposed += 1;
  }
}

export const track = (texts: string[], extra: Partial<CaptionTrack> = {}): CaptionTrack => ({
  language: "en",
  kind: "manual",
  segments: texts.map((text, i) => ({ start: i * 2, end: i * 2 + 2, text })),
  ...extra,
});
