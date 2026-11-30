import { execFile } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import ffmpegStatic from "ffmpeg-static";
import { beforeAll, describe, expect, it } from "vitest";
import { FfmpegAudioProcessor, parseFfmpegDuration } from "../../../src/adapters/audio/ffmpeg.js";
import { resolveFfmpegPath } from "../../../src/infrastructure/binaries.js";
import { silentLogger } from "../helpers.js";
import { makeTempDir } from "../temp.js";

const execFileP = promisify(execFile);

describe("parseFfmpegDuration", () => {
  it.each([
    ["  Duration: 00:02:10.05, start: 0.000000, bitrate: 66 kb/s", 130.05],
    ["Duration: 01:00:00.00, start", 3600],
    ["Duration: 10:00:01, start", 36001],
    ["Duration: 00:00:00.50", 0.5],
  ])("parses %s", (stderr, expected) => {
    expect(parseFfmpegDuration(stderr)).toBeCloseTo(expected, 5);
  });

  it.each([["Duration: N/A, bitrate: N/A"], [""], ["no banner here"]])(
    "returns null for %j",
    (stderr) => {
      expect(parseFfmpegDuration(stderr)).toBeNull();
    },
  );
});

describe("resolveFfmpegPath", () => {
  it("rejects a configured path that does not exist with DEPENDENCY_MISSING", async () => {
    await expect(resolveFfmpegPath("/definitely/not/here/ffmpeg")).rejects.toMatchObject({
      code: "DEPENDENCY_MISSING",
    });
    // failures are not memoized
    await expect(resolveFfmpegPath("/definitely/not/here/ffmpeg")).rejects.toMatchObject({
      code: "DEPENDENCY_MISSING",
    });
  });

  it("returns a configured, executable path as-is", async () => {
    expect(await resolveFfmpegPath(String(ffmpegStatic))).toBe(ffmpegStatic);
    expect(await resolveFfmpegPath(`  ${String(ffmpegStatic)}  `)).toBe(ffmpegStatic);
  });

  it("defaults to the bundled ffmpeg-static binary", async () => {
    expect(typeof ffmpegStatic).toBe("string");
    expect(await resolveFfmpegPath()).toBe(ffmpegStatic);
    expect(await resolveFfmpegPath("")).toBe(ffmpegStatic);
  });
});

describe("FfmpegAudioProcessor (real ffmpeg-static)", () => {
  let dir: string;
  let tone: string;
  const proc = new FfmpegAudioProcessor({ logger: silentLogger() });

  beforeAll(async () => {
    dir = await makeTempDir();
    tone = join(dir, "tone.m4a");
    await execFileP(String(ffmpegStatic), [
      "-hide_banner",
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:duration=130",
      tone,
    ]);
  }, 60_000);

  it("probeDuration reads the container duration", async () => {
    expect(await proc.probeDuration(tone)).toBeCloseTo(130, 0);
  });

  it("probeDuration rejects for a file that is not media", async () => {
    const bad = join(dir, "bad.bin");
    await writeFile(bad, "this is not audio");
    await expect(proc.probeDuration(bad)).rejects.toMatchObject({
      code: "AUDIO_PROCESSING_FAILED",
    });
  });

  it.each([
    ["wav", 16000],
    ["flac", 16000],
    ["mp3", 22050],
  ] as const)("prepare(%s, %i Hz) splits 130s into 3 chunks of 60s", async (format, sampleRate) => {
    const work = join(dir, `work-${format}`);
    await mkdir(work);
    const chunks = await proc.prepare({ path: tone }, work, {
      format,
      sampleRate,
      chunkSeconds: 60,
    });
    expect(chunks).toHaveLength(3);
    expect(chunks.map((c) => c.offsetSeconds)).toEqual([0, 60, 120]);
    for (const c of chunks) {
      expect(c.format).toBe(format);
      expect(c.sampleRate).toBe(sampleRate);
      expect(c.path.endsWith(`.${format}`)).toBe(true);
      expect(c.path.startsWith(work)).toBe(true);
    }
    // mp3 frames add padding, so allow a small tolerance.
    expect(chunks[0]?.durationSeconds).toBeCloseTo(60, 0);
    expect(chunks[1]?.durationSeconds).toBeCloseTo(60, 0);
    expect(chunks[2]?.durationSeconds).toBeCloseTo(10, 0);
    // The prepared audio is mono at the requested rate.
    const probe = await execFileP(String(ffmpegStatic), [
      "-hide_banner",
      "-i",
      chunks[0]?.path ?? "",
    ]).catch((e: { stderr: string }) => e);
    const stderr = (probe as { stderr: string }).stderr;
    expect(stderr).toContain(`${sampleRate} Hz`);
    expect(stderr).toContain("mono");
  });

  it("prepare with a chunk size larger than the audio yields a single chunk", async () => {
    const work = join(dir, "work-single");
    await mkdir(work);
    const chunks = await proc.prepare({ path: tone }, work, {
      format: "wav",
      sampleRate: 16000,
      chunkSeconds: 600,
    });
    expect(chunks).toHaveLength(1);
    expect(chunks[0]?.offsetSeconds).toBe(0);
    expect(chunks[0]?.durationSeconds).toBeCloseTo(130, 0);
  });

  it("prepare is repeatable in the same workDir (stale chunks are removed)", async () => {
    const work = join(dir, "work-repeat");
    await mkdir(work);
    await proc.prepare({ path: tone }, work, {
      format: "wav",
      sampleRate: 16000,
      chunkSeconds: 30,
    });
    const again = await proc.prepare({ path: tone }, work, {
      format: "wav",
      sampleRate: 16000,
      chunkSeconds: 60,
    });
    expect(again).toHaveLength(3);
  });

  it("prepare rejects invalid chunkSeconds", async () => {
    for (const chunkSeconds of [0, -5, Number.NaN]) {
      await expect(
        proc.prepare({ path: tone }, dir, { format: "wav", sampleRate: 16000, chunkSeconds }),
      ).rejects.toMatchObject({ code: "AUDIO_PROCESSING_FAILED" });
    }
  });

  it("prepare with invalid input -> AUDIO_PROCESSING_FAILED", async () => {
    const bad = join(dir, "garbage.m4a");
    await writeFile(bad, "garbage garbage garbage");
    const work = join(dir, "work-bad");
    await mkdir(work);
    await expect(
      proc.prepare({ path: bad }, work, { format: "wav", sampleRate: 16000, chunkSeconds: 60 }),
    ).rejects.toMatchObject({ code: "AUDIO_PROCESSING_FAILED" });
    await expect(
      proc.prepare({ path: join(dir, "missing.m4a") }, work, {
        format: "wav",
        sampleRate: 16000,
        chunkSeconds: 60,
      }),
    ).rejects.toMatchObject({ code: "AUDIO_PROCESSING_FAILED" });
  });

  it("decodeToFloat32 returns ~130 * 16000 samples within [-1, 1]", async () => {
    const samples = await proc.decodeToFloat32(tone, 16000);
    expect(samples).toBeInstanceOf(Float32Array);
    expect(Math.abs(samples.length - 130 * 16000)).toBeLessThan(16000 * 0.2);
    let max = 0;
    for (const v of samples) max = Math.max(max, Math.abs(v));
    expect(max).toBeGreaterThan(0.1);
    expect(max).toBeLessThanOrEqual(1.0001);
  });

  it("decodeToFloat32 honours the requested sample rate", async () => {
    const samples = await proc.decodeToFloat32(tone, 8000);
    expect(Math.abs(samples.length - 130 * 8000)).toBeLessThan(8000 * 0.2);
  });

  it("decodeToFloat32 invalid input -> AUDIO_PROCESSING_FAILED", async () => {
    const bad = join(dir, "bad2.bin");
    await writeFile(bad, "nope");
    await expect(proc.decodeToFloat32(bad, 16000)).rejects.toMatchObject({
      code: "AUDIO_PROCESSING_FAILED",
    });
  });

  it("aborted signal -> ABORTED", async () => {
    const ctrl = new AbortController();
    ctrl.abort();
    await expect(proc.probeDuration(tone, ctrl.signal)).rejects.toMatchObject({ code: "ABORTED" });
    await expect(proc.decodeToFloat32(tone, 16000, ctrl.signal)).rejects.toMatchObject({
      code: "ABORTED",
    });
  });

  it("a processor with a bad configured ffmpeg path fails with DEPENDENCY_MISSING", async () => {
    const broken = new FfmpegAudioProcessor({
      ffmpegPath: "/no/such/ffmpeg",
      logger: silentLogger(),
    });
    await expect(broken.probeDuration(tone)).rejects.toMatchObject({ code: "DEPENDENCY_MISSING" });
  });
});
