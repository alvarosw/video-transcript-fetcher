import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import { createMcpServer } from "../../src/mcp/server.js";
import { type FakeContainerOptions, makeFakeContainer } from "../helpers/container.js";
import { track } from "../helpers/fakes.js";

const URL = "https://fake.test/vid";
const open: Array<() => Promise<void>> = [];

const connect = async (opts: FakeContainerOptions = {}) => {
  const fake = makeFakeContainer(opts);
  const server = createMcpServer(fake.container);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  open.push(async () => {
    await client.close();
    await server.close();
  });
  return { client, ...fake };
};

const textOf = (r: unknown): string =>
  (r as { content: Array<{ type: string; text: string }> }).content[0]?.text ?? "";

afterEach(async () => {
  await Promise.all(open.splice(0).map((f) => f()));
});

describe("MCP server", () => {
  it("lists both tools with input schemas", async () => {
    const { client } = await connect();
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      "list_transcription_providers",
      "transcribe_video",
    ]);
    const tv = tools.find((t) => t.name === "transcribe_video");
    expect(tv?.inputSchema.type).toBe("object");
    expect(Object.keys(tv?.inputSchema.properties ?? {}).sort()).toEqual([
      "format",
      "language",
      "mode",
      "model",
      "provider",
      "url",
    ]);
    expect(tv?.inputSchema.required).toEqual(["url"]);
    expect(tv?.description).toContain("available: fake");
    const lp = tools.find((t) => t.name === "list_transcription_providers");
    expect(lp?.inputSchema.type).toBe("object");
  });

  it("describes the no-provider situation", async () => {
    const { client } = await connect({ providerAvailable: false });
    const { tools } = await client.listTools();
    expect(tools.find((t) => t.name === "transcribe_video")?.description).toContain(
      "No speech-to-text provider is configured",
    );
  });

  describe("transcribe_video formats", () => {
    const captions = track(["hello", "world"], { video: { title: "Title" } });

    it("text (default)", async () => {
      const { client } = await connect({ captions });
      const r = await client.callTool({ name: "transcribe_video", arguments: { url: URL } });
      expect(r.isError).toBeFalsy();
      const t = textOf(r);
      expect(t).toContain("Title: Title");
      expect(t).toContain("Source: published captions (fake-captions)");
      expect(t.endsWith("\n\nhello world")).toBe(true);
    });

    it("timestamped", async () => {
      const { client } = await connect({ captions });
      const r = await client.callTool({
        name: "transcribe_video",
        arguments: { url: URL, format: "timestamped" },
      });
      expect(textOf(r)).toContain("[00:00] hello\n[00:02] world");
    });

    it("srt", async () => {
      const { client } = await connect({ captions });
      const r = await client.callTool({
        name: "transcribe_video",
        arguments: { url: URL, format: "srt" },
      });
      expect(textOf(r)).toBe(
        "1\n00:00:00,000 --> 00:00:02,000\nhello\n\n2\n00:00:02,000 --> 00:00:04,000\nworld\n",
      );
    });

    it("json", async () => {
      const { client } = await connect({ captions });
      const r = await client.callTool({
        name: "transcribe_video",
        arguments: { url: URL, format: "json" },
      });
      const parsed = JSON.parse(textOf(r));
      expect(parsed).toMatchObject({
        origin: "captions",
        text: "hello world",
        provider: "fake-captions",
      });
      expect(parsed.segments).toHaveLength(2);
    });
  });

  describe("errors", () => {
    it("TranscriptError -> isError with [CODE] message", async () => {
      const { client } = await connect();
      const r = await client.callTool({
        name: "transcribe_video",
        arguments: { url: "https://nope.test/x" },
      });
      expect(r.isError).toBe(true);
      expect(textOf(r)).toMatch(/^\[UNSUPPORTED_URL\] Unsupported URL/);
    });

    it("CAPTIONS_NOT_FOUND", async () => {
      const { client } = await connect();
      const r = await client.callTool({
        name: "transcribe_video",
        arguments: { url: URL, mode: "captions" },
      });
      expect(r.isError).toBe(true);
      expect(textOf(r)).toMatch(/^\[CAPTIONS_NOT_FOUND\]/);
    });

    it("unknown provider", async () => {
      const { client } = await connect();
      const r = await client.callTool({
        name: "transcribe_video",
        arguments: { url: URL, mode: "transcribe", provider: "other" },
      });
      expect(r.isError).toBe(true);
      expect(textOf(r)).toMatch(/^\[PROVIDER_NOT_AVAILABLE\].*VTF_OTHER_API_KEY/);
    });

    it("unexpected errors are reported as such", async () => {
      const f = await connect({ captions: new Error("x") });
      // caption errors fall back to STT; make STT blow up with a plain error
      f.audio.prepare = async () => {
        throw new Error("disk exploded");
      };
      const r = await f.client.callTool({ name: "transcribe_video", arguments: { url: URL } });
      expect(r.isError).toBe(true);
      expect(textOf(r)).toBe("Unexpected error: disk exploded");
    });

    it("rejects invalid arguments", async () => {
      const { client } = await connect();
      const r = await client
        .callTool({ name: "transcribe_video", arguments: { url: URL, format: "pdf" } })
        .catch((e) => e);
      expect(r instanceof Error || r.isError === true).toBe(true);
    });
  });

  it("list_transcription_providers returns JSON", async () => {
    const { client } = await connect();
    const r = await client.callTool({ name: "list_transcription_providers", arguments: {} });
    const data = JSON.parse(textOf(r));
    expect(data.captions.youtube).toBe(true);
    expect(data.providers).toHaveLength(2);
    expect(data.providers[0]).toMatchObject({ id: "fake", available: true, isDefault: true });
    expect(data.providers[1]).toMatchObject({
      id: "other",
      available: false,
      isDefault: false,
      reason: "set VTF_OTHER_API_KEY",
    });
  });

  it("sends progress notifications when a progressToken is supplied", async () => {
    const { client, transcriber } = await connect();
    transcriber.results = [{ text: "spoken", segments: [] }];
    const events: Array<{ progress: number; total?: number; message?: string }> = [];
    const r = await client.callTool(
      { name: "transcribe_video", arguments: { url: URL, mode: "transcribe" } },
      undefined,
      { onprogress: (p) => events.push(p) },
    );
    expect(r.isError).toBeFalsy();
    expect(events.length).toBeGreaterThanOrEqual(3);
    expect(events.map((e) => e.message)).toContain("Downloading audio");
    expect(events.at(-1)).toMatchObject({ progress: 100, total: 100, message: "Done" });
  });

  it("works without a progress token", async () => {
    const { client, transcriber } = await connect();
    transcriber.results = [{ text: "spoken", segments: [] }];
    const r = await client.callTool({
      name: "transcribe_video",
      arguments: { url: URL, mode: "transcribe", format: "text" },
    });
    expect(textOf(r)).toContain("spoken");
  });
});
