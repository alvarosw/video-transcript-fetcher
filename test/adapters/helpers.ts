import { vi } from "vitest";
import type { YtDlpClient } from "../../src/adapters/media/ytdlp-types.js";
import type { LoggerPort } from "../../src/ports/index.js";

export const silentLogger = (): LoggerPort => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
});

export const fakeYtDlp = (overrides: Partial<YtDlpClient> = {}): YtDlpClient => ({
  ensureBinary: vi.fn(async () => "/bin/yt-dlp"),
  fetchInfo: vi.fn(async () => ({ id: "x" })),
  downloadAudio: vi.fn(async () => ({ path: "/tmp/audio.m4a", info: { id: "x" } })),
  downloadSubtitle: vi.fn(async () => null),
  ...overrides,
});
