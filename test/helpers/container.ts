import { TranscribeVideo } from "../../src/application/transcribe-video.js";
import {
  type ProviderDescriptor,
  TranscriberRegistry,
} from "../../src/application/transcriber-registry.js";
import type { Container } from "../../src/container.js";
import type { CaptionTrack } from "../../src/domain/types.js";
import {
  FakeAudioProcessor,
  FakeCaptionProvider,
  FakeMediaSource,
  FakeTranscriber,
  FakeWorkspace,
  silentLogger,
} from "./fakes.js";

export interface FakeContainerOptions {
  captions?: CaptionTrack | null | Error;
  providerAvailable?: boolean;
}

/** A Container-shaped object backed entirely by in-memory fakes. */
export const makeFakeContainer = (opts: FakeContainerOptions = {}) => {
  const transcriber = new FakeTranscriber("fake");
  const descriptors: ProviderDescriptor[] = [
    {
      id: "fake",
      displayName: "Fake STT",
      available: opts.providerAvailable ?? true,
      reason: "set VTF_FAKE_API_KEY",
      free: true,
      defaultModel: "fake-model",
      models: ["fake-model"],
      create: () => transcriber,
    },
    {
      id: "other",
      displayName: "Other",
      available: false,
      reason: "set VTF_OTHER_API_KEY",
      free: false,
      defaultModel: "o",
      models: ["o"],
      create: () => transcriber,
    },
  ];
  const registry = new TranscriberRegistry(descriptors);
  const logger = silentLogger();
  const source = new FakeMediaSource();
  const audio = new FakeAudioProcessor();
  const transcribeVideo = new TranscribeVideo({
    sources: [source],
    captionProviders: [new FakeCaptionProvider("fake-captions", opts.captions ?? null)],
    audio,
    registry,
    workspace: new FakeWorkspace(),
    logger,
  });
  const container = { logger, registry, transcribeVideo } as unknown as Container;
  return { container, transcriber, source, audio, registry };
};
