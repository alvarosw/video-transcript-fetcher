/**
 * Opt-in live tests (real network). Run with `npm run test:e2e`.
 *
 *   VTF_E2E_INSTAGRAM_URL   a public Instagram reel URL (enables the Instagram test)
 *   VTF_E2E_STT_URL         a short YouTube URL for STT tests (default: "Me at the zoo")
 *   VTF_NVIDIA_API_KEY / VTF_GROQ_API_KEY / VTF_OPENAI_API_KEY   enable provider tests
 */
import { describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config/env.js";
import { createContainer } from "../../src/container.js";
import { isLocalRuntimeInstalled } from "../../src/infrastructure/local-runtime.js";

const YOUTUBE_URL = "https://www.youtube.com/watch?v=jNQXAC9IVRw";
const STT_URL = process.env.VTF_E2E_STT_URL ?? YOUTUBE_URL;
const INSTAGRAM_URL = process.env.VTF_E2E_INSTAGRAM_URL;

const config = loadConfig();
const hasKey = (name: string) => Boolean(process.env[name]?.trim());

const transcribeWith = async (provider: string) => {
  const { transcribeVideo } = createContainer(loadConfig());
  const t = await transcribeVideo.execute({ url: STT_URL, mode: "transcribe", provider });
  expect(t.origin).toBe("speech-to-text");
  expect(t.provider).toBe(provider);
  expect(t.text.trim().length).toBeGreaterThan(10);
  expect(t.segments.length).toBeGreaterThan(0);
  return t;
};

describe("live: YouTube captions", () => {
  it("fetches published captions for 'Me at the zoo'", async () => {
    const { transcribeVideo } = createContainer(loadConfig());
    const t = await transcribeVideo.execute({ url: YOUTUBE_URL, mode: "captions" });
    expect(t.origin).toBe("captions");
    expect(t.video.id).toBe("jNQXAC9IVRw");
    expect(t.text.toLowerCase()).toContain("elephant");
    expect(t.segments.length).toBeGreaterThan(1);
  });
});

describe("live: Instagram", () => {
  it.skipIf(!INSTAGRAM_URL)("transcribes an Instagram reel (needs a provider)", async () => {
    const { transcribeVideo, registry } = createContainer(loadConfig());
    if (!registry.defaultId()) return; // no STT provider configured: nothing to assert
    const t = await transcribeVideo.execute({ url: INSTAGRAM_URL as string });
    expect(t.video.platform).toBe("instagram");
    expect(t.text.length).toBeGreaterThan(0);
  });
});

describe("live: speech-to-text providers", () => {
  it.skipIf(!hasKey("VTF_NVIDIA_API_KEY"))("nvidia", async () => {
    await transcribeWith("nvidia");
  });
  it.skipIf(!hasKey("VTF_GROQ_API_KEY"))("groq", async () => {
    await transcribeWith("groq");
  });
  it.skipIf(!hasKey("VTF_OPENAI_API_KEY"))("openai", async () => {
    await transcribeWith("openai");
  });
  it.skipIf(!isLocalRuntimeInstalled(config.cacheDir) || config.providers.local.enabled === false)(
    "local whisper",
    async () => {
      await transcribeWith("local");
    },
  );
});
