#!/usr/bin/env node
import { join } from "node:path";
import { stdin, stdout } from "node:process";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { preloadLocalModel } from "./adapters/transcribers/local-whisper.js";
import { ENV_DOCS, loadConfig } from "./config/env.js";
import { type Container, createContainer } from "./container.js";
import { isTranscriptError } from "./domain/errors.js";
import type { TranscriptionMode } from "./domain/types.js";
import { resolveFfmpegPath } from "./infrastructure/binaries.js";
import {
  installLocalRuntime,
  isLocalRuntimeInstalled,
  loadTransformers,
} from "./infrastructure/local-runtime.js";
import { OUTPUT_FORMATS, type OutputFormat, renderTranscript } from "./mcp/format.js";
import { startStdioServer } from "./mcp/server.js";
import { VERSION } from "./version.js";

const HELP = `video-transcript-fetcher v${VERSION}

Usage:
  video-transcript-fetcher [serve]           Start the MCP server on stdio (default)
  video-transcript-fetcher transcribe <url>  Print a transcript
      --mode auto|captions|transcribe  --provider <id>  --model <id>
      --language <code>  --format ${OUTPUT_FORMATS.join("|")}
  video-transcript-fetcher doctor            Show configuration and dependency status
  video-transcript-fetcher setup             Interactive setup (local model, yt-dlp, MCP config)
  video-transcript-fetcher --help | --version

Configuration is read from VTF_* environment variables, e.g.:
${ENV_DOCS.slice(0, 7)
  .map((d) => `  ${d.name.padEnd(26)} ${d.description}`)
  .join("\n")}
  (run "doctor" for the full list)
`;

const print = (text = ""): void => {
  stdout.write(`${text}\n`);
};

const runTranscribe = async (container: Container, argv: string[]): Promise<number> => {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      mode: { type: "string" },
      provider: { type: "string" },
      model: { type: "string" },
      language: { type: "string" },
      format: { type: "string" },
    },
  });
  const url = positionals[0];
  if (!url) {
    process.stderr.write("Missing <url>.\n");
    return 2;
  }
  const format = (values.format ?? "text") as OutputFormat;
  if (!OUTPUT_FORMATS.includes(format)) {
    process.stderr.write(`Invalid --format. Use one of: ${OUTPUT_FORMATS.join(", ")}\n`);
    return 2;
  }
  const controller = new AbortController();
  process.once("SIGINT", () => controller.abort());
  const transcript = await container.transcribeVideo.execute({
    url,
    mode: values.mode as TranscriptionMode | undefined,
    provider: values.provider,
    model: values.model,
    language: values.language,
    signal: controller.signal,
    onProgress: ({ message }) => process.stderr.write(`… ${message}\n`),
  });
  print(renderTranscript(transcript, format));
  return 0;
};

const runDoctor = async (container: Container): Promise<number> => {
  const { config, registry, ytdlp } = container;
  print(`video-transcript-fetcher v${VERSION} (node ${process.version}, ${process.platform})\n`);
  print("Speech-to-text providers:");
  for (const p of registry.list()) {
    const status = p.available ? (p.isDefault ? "✔ default" : "✔") : "✘";
    print(
      `  ${status.padEnd(10)} ${p.id.padEnd(8)} ${p.displayName}${p.available ? ` — model ${p.defaultModel}` : ` — ${p.reason}`}`,
    );
  }
  print("\nCaptions: YouTube published captions are always tried first (free).");

  print("\nDependencies:");
  try {
    print(`  ffmpeg : ${await resolveFfmpegPath(config.binaries.ffmpegPath)}`);
  } catch (err) {
    print(`  ffmpeg : ✘ ${err instanceof Error ? err.message : String(err)}`);
  }
  try {
    print(`  yt-dlp : ${await ytdlp.ensureBinary()}`);
  } catch (err) {
    print(`  yt-dlp : ✘ ${err instanceof Error ? err.message : String(err)}`);
  }
  print(
    `  local  : ${isLocalRuntimeInstalled(config.cacheDir) ? "installed" : "not installed (run setup)"}`,
  );
  print(`  cache  : ${config.cacheDir}`);

  print("\nEnvironment variables:");
  for (const d of ENV_DOCS) {
    const set = process.env[d.name] ? "set" : "-";
    print(`  ${d.name.padEnd(26)} ${set.padEnd(4)} ${d.description}`);
  }
  return 0;
};

const LOCAL_MODEL_CHOICES = [
  { id: "onnx-community/whisper-tiny", note: "~40 MB, fastest, lowest quality" },
  { id: "onnx-community/whisper-base", note: "~80 MB, good balance (default)" },
  { id: "onnx-community/whisper-small", note: "~250 MB, better quality, slower" },
  { id: "onnx-community/whisper-large-v3-turbo", note: "~800 MB, best quality, needs a fast CPU" },
];

const runSetup = async (container: Container): Promise<number> => {
  const { config, logger, registry, ytdlp } = container;
  const rl = createInterface({ input: stdin, output: stdout });
  const ask = async (q: string, def: string): Promise<string> =>
    (await rl.question(`${q} [${def}] `)).trim() || def;

  try {
    print(`video-transcript-fetcher setup (v${VERSION})\n`);
    const configured = registry.list().filter((p) => p.available && p.id !== "local");
    print(
      configured.length > 0
        ? `API providers detected from env: ${configured.map((p) => p.id).join(", ")}`
        : "No API provider keys detected (VTF_NVIDIA_API_KEY, VTF_GROQ_API_KEY, VTF_OPENAI_API_KEY).",
    );

    print("\n1) yt-dlp (needed to download audio and for some captions)");
    try {
      print(`   ✔ ${await ytdlp.ensureBinary()}`);
    } catch (err) {
      print(`   ✘ ${err instanceof Error ? err.message : String(err)}`);
    }

    print("\n2) Local speech-to-text (runs offline on your CPU, no API key needed)");
    const wantLocal = (
      await ask("   Enable the local Whisper model? (y/n)", configured.length > 0 ? "n" : "y")
    )
      .toLowerCase()
      .startsWith("y");
    let localModel: string | undefined;
    if (wantLocal) {
      LOCAL_MODEL_CHOICES.forEach((m, i) => {
        print(`   ${i + 1}. ${m.id.padEnd(40)} ${m.note}`);
      });
      const choice = Number.parseInt(await ask("   Model", "2"), 10);
      localModel = (LOCAL_MODEL_CHOICES[choice - 1] ?? LOCAL_MODEL_CHOICES[1])?.id;
      if (!isLocalRuntimeInstalled(config.cacheDir)) {
        await installLocalRuntime(config.cacheDir, logger);
      }
      print(`   Downloading ${localModel} (one-time)…`);
      await preloadLocalModel(
        {
          ...config.providers.local,
          model: localModel ?? config.providers.local.model,
          cacheDir: config.providers.local.cacheDir ?? join(config.cacheDir, "models"),
        },
        logger,
        () => loadTransformers(config.cacheDir),
      );
      print("   ✔ Local model ready");
    }

    print("\n3) Add this to your MCP client configuration (e.g. Claude Desktop / Claude Code):\n");
    const env: Record<string, string> = {};
    if (!configured.length)
      env.VTF_NVIDIA_API_KEY = "nvapi-... (optional, free at build.nvidia.com)";
    for (const p of configured) env[`VTF_${p.id.toUpperCase()}_API_KEY`] = "<your key>";
    if (localModel && localModel !== "onnx-community/whisper-base")
      env.VTF_LOCAL_MODEL = localModel;
    print(
      JSON.stringify(
        {
          mcpServers: {
            "video-transcript": {
              command: "npx",
              args: ["-y", "video-transcript-fetcher"],
              env,
            },
          },
        },
        null,
        2,
      ),
    );
    print("\nClaude Code one-liner:");
    print("  claude mcp add video-transcript -- npx -y video-transcript-fetcher");
    return 0;
  } finally {
    rl.close();
  }
};

const main = async (): Promise<number> => {
  const [command = "serve", ...rest] = process.argv.slice(2);
  if (command === "--help" || command === "-h" || command === "help") {
    print(HELP);
    return 0;
  }
  if (command === "--version" || command === "-v") {
    print(VERSION);
    return 0;
  }
  const container = createContainer(loadConfig());
  switch (command) {
    case "serve":
      // stdout is the MCP channel: make sure no dependency can write to it via console.*
      console.log = console.error;
      console.info = console.error;
      console.debug = console.error;
      await startStdioServer(container);
      return -1; // keep running
    case "transcribe":
      return runTranscribe(container, rest);
    case "doctor":
      return runDoctor(container);
    case "setup":
      return runSetup(container);
    default:
      process.stderr.write(`Unknown command "${command}".\n\n${HELP}`);
      return 2;
  }
};

main().then(
  (code) => {
    if (code >= 0) process.exit(code);
  },
  (err: unknown) => {
    process.stderr.write(
      `${isTranscriptError(err) ? `[${err.code}] ${err.message}` : err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`,
    );
    process.exit(1);
  },
);
