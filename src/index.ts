/**
 * Library entry point. The MCP server is started by the CLI (`dist/cli.js`);
 * importing this module has no side effects.
 */

export { TranscribeVideo, type TranscribeVideoInput } from "./application/transcribe-video.js";
export {
  type ProviderDescriptor,
  type ProviderSummary,
  TranscriberRegistry,
} from "./application/transcriber-registry.js";
export { type AppConfig, ENV_DOCS, loadConfig } from "./config/env.js";
export { type Container, createContainer } from "./container.js";
export { type ErrorCode, TranscriptError } from "./domain/errors.js";
export * from "./domain/text.js";
export type * from "./domain/types.js";
export { OUTPUT_FORMATS, type OutputFormat, renderTranscript } from "./mcp/format.js";
export { createMcpServer, startStdioServer } from "./mcp/server.js";
export type * from "./ports/index.js";
export { VERSION } from "./version.js";
