import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import type { Container } from "../container.js";
import { isTranscriptError } from "../domain/errors.js";
import { VERSION } from "../version.js";
import { OUTPUT_FORMATS, renderTranscript } from "./format.js";

const errorResult = (err: unknown) => ({
  isError: true,
  content: [
    {
      type: "text" as const,
      text: isTranscriptError(err)
        ? `[${err.code}] ${err.message}`
        : `Unexpected error: ${err instanceof Error ? err.message : String(err)}`,
    },
  ],
});

export const createMcpServer = (container: Container): McpServer => {
  const { registry, transcribeVideo, logger } = container;
  const server = new McpServer({ name: "video-transcript-fetcher", version: VERSION });

  const available = registry.availableIds();
  const providerHint =
    available.length > 0
      ? `Speech-to-text providers available: ${available.join(", ")} (default: ${registry.defaultId()}).`
      : "No speech-to-text provider is configured, so only published captions can be fetched.";

  server.registerTool(
    "transcribe_video",
    {
      title: "Transcribe a video",
      description:
        "Get the transcript of a YouTube or Instagram video from its URL. By default " +
        "(mode=auto) it first uses the captions already published on YouTube (free, instant) " +
        `and falls back to downloading the audio and running speech-to-text. ${providerHint}`,
      inputSchema: {
        url: z
          .string()
          .describe("Video URL (youtube.com, youtu.be, shorts, instagram.com/reel/...)"),
        mode: z
          .enum(["auto", "captions", "transcribe"])
          .optional()
          .describe(
            "auto (default): captions first, speech-to-text fallback. captions: only published captions. transcribe: always speech-to-text.",
          ),
        language: z
          .string()
          .optional()
          .describe("Language hint / preferred caption language, e.g. 'pt' or 'en'."),
        provider: z
          .string()
          .optional()
          .describe(`Speech-to-text provider id. Available: ${available.join(", ") || "none"}.`),
        model: z.string().optional().describe("Provider-specific model id (optional)."),
        format: z
          .enum(OUTPUT_FORMATS)
          .optional()
          .describe(
            "text (default): plain transcript. timestamped: one line per segment with [MM:SS]. srt: subtitles. json: full structured result.",
          ),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args, extra) => {
      const progressToken = extra._meta?.progressToken;
      let step = 0;
      try {
        const transcript = await transcribeVideo.execute({
          url: args.url,
          mode: args.mode,
          language: args.language,
          provider: args.provider,
          model: args.model,
          signal: extra.signal,
          onProgress: ({ message, ratio }) => {
            logger.debug(message);
            if (progressToken === undefined) return;
            step += 1;
            void extra
              .sendNotification({
                method: "notifications/progress",
                params: {
                  progressToken,
                  progress: ratio !== undefined ? Math.round(ratio * 100) : step,
                  ...(ratio !== undefined ? { total: 100 } : {}),
                  message,
                },
              })
              .catch(() => {});
          },
        });
        return {
          content: [{ type: "text", text: renderTranscript(transcript, args.format ?? "text") }],
        };
      } catch (err) {
        logger.warn("transcribe_video failed", { url: args.url, error: String(err) });
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    "list_transcription_providers",
    {
      title: "List transcription providers",
      description:
        "List the speech-to-text providers this server knows, which ones are configured, " +
        "the default one and their models. Published YouTube captions are always available and free.",
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => ({
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              captions: { youtube: true, instagram: false, note: "free, used first in mode=auto" },
              providers: registry.list(),
            },
            null,
            2,
          ),
        },
      ],
    }),
  );

  return server;
};

export const startStdioServer = async (container: Container): Promise<void> => {
  const server = createMcpServer(container);
  await server.connect(new StdioServerTransport());
  container.logger.info(`MCP server ready (v${VERSION})`, {
    providers: container.registry.availableIds(),
  });
};
