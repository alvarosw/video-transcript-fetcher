# Architecture

`video-transcript-fetcher` is an MCP server (stdio) that turns a video URL into a transcript.
It follows a **ports & adapters (hexagonal)** layout: the use case knows only interfaces; every
platform, caption source, audio tool and speech-to-text API is a swappable adapter.

```
                 ┌──────────────── MCP server / CLI (src/mcp, src/cli.ts) ───────────────┐
                 │                                                                       │
                 ▼                                                                       │
        TranscribeVideo (src/application) ── TranscriberRegistry ── ProviderDescriptor[] │
          │        │          │        │                                                 │
   MediaSourcePort │  AudioProcessorPort  TranscriberPort          ◄── container.ts wires│
          │  CaptionProviderPort │        │                             adapters from env │
          ▼        ▼          ▼           ▼
  youtube-source  innertube   ffmpeg   nvidia (gRPC Riva) · groq · openai · local whisper
  instagram-source ytdlp-captions        (openai-compatible)            (transformers.js)
          └── yt-dlp ──┘
```

## Flow

1. `MediaSourcePort.parse(url)` — offline URL → `{platform, id, url}`.
2. `mode = auto | captions` → each `CaptionProviderPort` that supports the platform is tried
   in order (YouTube: Innertube HTTP first, yt-dlp second). Captions are free and instant.
3. Otherwise (`auto` fallback or `mode = transcribe`):
   resolve provider → create temp workspace → `downloadAudio` → duration check →
   `AudioProcessorPort.prepare` (mono, provider sample rate/format, ≤ `maxChunkSeconds` chunks) →
   `TranscriberPort.transcribe` per chunk → offsets merged → workspace removed (always).

## Layout

| Path | Responsibility |
|---|---|
| `src/domain` | Types, errors (`TranscriptError` + `code`), text helpers. No I/O. |
| `src/ports` | Interfaces: `MediaSourcePort`, `CaptionProviderPort`, `AudioProcessorPort`, `TranscriberPort`, `WorkspacePort`, `LoggerPort`. |
| `src/application` | `TranscribeVideo` use case, `TranscriberRegistry`. |
| `src/config/env.ts` | `VTF_*` environment parsing → `AppConfig`. |
| `src/infrastructure` | `runCommand` (spawn, no shell), stderr logger, temp workspace, binary resolution. |
| `src/adapters/media` | URL parsing, `YtDlp` wrapper (`YtDlpClient`), YouTube/Instagram sources. |
| `src/adapters/captions` | Caption parsers, track selection, Innertube + yt-dlp caption providers. |
| `src/adapters/audio` | `FfmpegAudioProcessor`. |
| `src/adapters/transcribers` | `nvidia/` (Riva gRPC), `openai-compatible.ts` (OpenAI, Groq), `local-whisper.ts`. |
| `src/container.ts` | Composition root: builds everything from `AppConfig`. |
| `src/mcp` | MCP server + tool definitions. |
| `src/cli.ts` | `serve` (default), `setup`, `doctor`, `transcribe <url>`. |

## Rules for contributors (and agents)

- ESM + TypeScript strict, NodeNext: **relative imports end in `.js`**. Use `import type` for types.
- **Never write to stdout** outside the MCP transport / CLI command output. Log via `LoggerPort` (stderr).
- Spawn processes only through `src/infrastructure/process.ts` (`runCommand`/`runOrThrow`): no shell.
- Throw `TranscriptError` with a meaningful `code` for anything user-actionable.
- Respect `AbortSignal` everywhere it is offered.
- Adapters receive dependencies through constructors (fetch, logger, YtDlpClient…) so tests can inject fakes.
- No adapter imports another adapter's concrete class except through the documented contracts
  (`YtDlpClient` in `adapters/media/ytdlp-types.ts`).

## Adding a provider

1. Implement `TranscriberPort` in `src/adapters/transcribers/<name>.ts`.
2. Add its config to `AppConfig` (`VTF_<NAME>_API_KEY` …) in `src/config/env.ts` + `ENV_DOCS`.
3. Add a `ProviderDescriptor` in `src/container.ts`.

## Adding a platform

Implement `MediaSourcePort` (most platforms: reuse `YtDlpClient`), optionally a
`CaptionProviderPort`, register both in `src/container.ts`.
