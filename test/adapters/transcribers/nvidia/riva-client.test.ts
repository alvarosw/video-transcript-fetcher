import { fileURLToPath } from "node:url";
import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  isRetryableRivaError,
  type RivaRecognizeParams,
  rivaRecognize,
} from "../../../../src/adapters/transcribers/nvidia/riva-client.js";
import { TranscriptError } from "../../../../src/domain/errors.js";

const PROTO_DIR = fileURLToPath(
  new URL("../../../../src/adapters/transcribers/nvidia/proto", import.meta.url),
);

interface Captured {
  metadata: Record<string, string>;
  request: {
    config: {
      encoding: string;
      sampleRateHertz: number;
      languageCode: string;
      maxAlternatives: number;
      audioChannelCount: number;
      enableAutomaticPunctuation: boolean;
      enableWordTimeOffsets: boolean;
      verbatimTranscripts: boolean;
    };
    audio: Buffer;
  };
}

type Handler = (
  call: grpc.ServerUnaryCall<unknown, unknown>,
  cb: grpc.sendUnaryData<unknown>,
) => void;

let server: grpc.Server;
let address: string;
let captured: Captured[] = [];
let handler: Handler;

const respondWith =
  (response: unknown): Handler =>
  (_call, cb) =>
    cb(null, response);

const failWith =
  (code: grpc.status, details: string): Handler =>
  (_call, cb) =>
    cb({ code, details });

beforeAll(async () => {
  const def = await protoLoader.load("riva/proto/riva_asr.proto", {
    includeDirs: [PROTO_DIR],
    keepCase: false,
    longs: Number,
    enums: String,
    defaults: true,
    oneofs: true,
  });
  const pkg = grpc.loadPackageDefinition(def) as unknown as {
    nvidia: { riva: { asr: { RivaSpeechRecognition: grpc.ServiceClientConstructor } } };
  };
  server = new grpc.Server({ "grpc.max_receive_message_length": 64 * 1024 * 1024 });
  server.addService(pkg.nvidia.riva.asr.RivaSpeechRecognition.service, {
    Recognize: (call: grpc.ServerUnaryCall<unknown, unknown>, cb: grpc.sendUnaryData<unknown>) => {
      const md: Record<string, string> = {};
      for (const [k, v] of Object.entries(call.metadata.getMap())) md[k] = String(v);
      captured.push({ metadata: md, request: call.request as Captured["request"] });
      handler(call, cb);
    },
  });
  const port = await new Promise<number>((resolve, reject) => {
    server.bindAsync("127.0.0.1:0", grpc.ServerCredentials.createInsecure(), (err, p) =>
      err ? reject(err) : resolve(p),
    );
  });
  address = `127.0.0.1:${port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.tryShutdown(() => resolve()));
});

beforeEach(() => {
  captured = [];
  handler = respondWith({ results: [] });
});

const params = (extra: Partial<RivaRecognizeParams> = {}): RivaRecognizeParams => ({
  server: address,
  apiKey: "nvapi-secret",
  functionId: "fn-123",
  audio: Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]),
  sampleRate: 16000,
  languageCode: "multi",
  enableWordTimeOffsets: true,
  credentials: grpc.credentials.createInsecure(),
  ...extra,
});

describe("rivaRecognize against a local gRPC server", () => {
  it("sends function-id and bearer authorization metadata", async () => {
    await rivaRecognize(params());
    expect(captured).toHaveLength(1);
    expect(captured[0]?.metadata["function-id"]).toBe("fn-123");
    expect(captured[0]?.metadata.authorization).toBe("Bearer nvapi-secret");
  });

  it("sends a LINEAR_PCM config and the exact audio bytes", async () => {
    await rivaRecognize(
      params({ sampleRate: 22050, languageCode: "pt", enableWordTimeOffsets: false }),
    );
    const { request } = captured[0] ?? ({} as Captured);
    expect(request.config).toMatchObject({
      encoding: "LINEAR_PCM",
      sampleRateHertz: 22050,
      languageCode: "pt",
      maxAlternatives: 1,
      audioChannelCount: 1,
      enableAutomaticPunctuation: true,
      enableWordTimeOffsets: false,
      verbatimTranscripts: false,
    });
    expect(Buffer.from(request.audio).equals(Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]))).toBe(true);
  });

  it("maps results: first alternative, words and language", async () => {
    handler = respondWith({
      results: [
        {
          alternatives: [
            {
              transcript: "hello world",
              words: [
                { word: "hello", startTime: 100, endTime: 500 },
                { word: "world", startTime: 600, endTime: 1200 },
              ],
              languageCode: ["en", "ignored"],
            },
            { transcript: "second alternative", words: [] },
          ],
        },
        { alternatives: [{ transcript: "no words" }] },
        { alternatives: [] },
      ],
    });
    const res = await rivaRecognize(params());
    expect(res).toEqual([
      {
        transcript: "hello world",
        words: [
          { word: "hello", startMs: 100, endMs: 500 },
          { word: "world", startMs: 600, endMs: 1200 },
        ],
        languageCode: "en",
      },
      { transcript: "no words", words: [] },
    ]);
  });

  it("returns [] for an empty response", async () => {
    expect(await rivaRecognize(params())).toEqual([]);
  });

  it("sends messages bigger than the 4 MB gRPC default (client raises the limit)", async () => {
    await rivaRecognize(params({ audio: Buffer.alloc(5 * 1024 * 1024, 7) }));
    expect(captured[0]?.request.audio.length).toBe(5 * 1024 * 1024);
  });

  const failure = async (code: grpc.status, details = "server said no") => {
    handler = failWith(code, details);
    return rivaRecognize(params()).then(
      () => {
        throw new Error("expected rejection");
      },
      (e: unknown) => e as TranscriptError,
    );
  };

  it("UNAUTHENTICATED -> TRANSCRIPTION_FAILED mentioning VTF_NVIDIA_API_KEY, not retryable", async () => {
    const err = await failure(grpc.status.UNAUTHENTICATED, "bad token");
    expect(err).toBeInstanceOf(TranscriptError);
    expect(err.code).toBe("TRANSCRIPTION_FAILED");
    expect(err.message).toContain("VTF_NVIDIA_API_KEY");
    expect(err.message).toContain("bad token");
    expect(isRetryableRivaError(err)).toBe(false);
    expect(err.cause).toMatchObject({ grpcCode: grpc.status.UNAUTHENTICATED, retryable: false });
  });

  it("PERMISSION_DENIED also points at the API key", async () => {
    const err = await failure(grpc.status.PERMISSION_DENIED);
    expect(err.message).toContain("VTF_NVIDIA_API_KEY");
    expect(isRetryableRivaError(err)).toBe(false);
  });

  it("RESOURCE_EXHAUSTED -> retryable", async () => {
    const err = await failure(grpc.status.RESOURCE_EXHAUSTED, "slow down");
    expect(err.code).toBe("TRANSCRIPTION_FAILED");
    expect(err.message).toContain("rate limit");
    expect(isRetryableRivaError(err)).toBe(true);
  });

  it("UNAVAILABLE -> retryable", async () => {
    const err = await failure(grpc.status.UNAVAILABLE, "down");
    expect(isRetryableRivaError(err)).toBe(true);
  });

  it("NOT_FOUND mentions the function id; other codes are not retryable", async () => {
    const nf = await failure(grpc.status.NOT_FOUND, "no such fn");
    expect(nf.message).toContain("fn-123");
    expect(nf.message).toContain("VTF_NVIDIA_FUNCTION_ID");
    expect(isRetryableRivaError(nf)).toBe(false);
    const other = await failure(grpc.status.INTERNAL, "oops");
    expect(other.code).toBe("TRANSCRIPTION_FAILED");
    expect(isRetryableRivaError(other)).toBe(false);
  });

  it("DEADLINE_EXCEEDED when the server is slower than timeoutMs", async () => {
    handler = () => {
      /* never answers */
    };
    const err = (await rivaRecognize(params({ timeoutMs: 150 })).catch(
      (e: unknown) => e,
    )) as TranscriptError;
    expect(err.code).toBe("TRANSCRIPTION_FAILED");
    expect(err.message).toContain("timed out");
  });

  it("rejects with ABORTED when the signal is already aborted (no call made)", async () => {
    const ctrl = new AbortController();
    ctrl.abort();
    await expect(rivaRecognize(params({ signal: ctrl.signal }))).rejects.toMatchObject({
      code: "ABORTED",
    });
    expect(captured).toHaveLength(0);
  });

  it("aborting mid-flight rejects with ABORTED", async () => {
    handler = () => {
      /* hangs */
    };
    const ctrl = new AbortController();
    const pending = rivaRecognize(params({ signal: ctrl.signal }));
    for (let i = 0; i < 500 && captured.length === 0; i++)
      await new Promise((r) => setTimeout(r, 10));
    expect(captured).toHaveLength(1);
    ctrl.abort();
    await expect(pending).rejects.toMatchObject({ code: "ABORTED" });
  });
});

describe("isRetryableRivaError", () => {
  it("is false for non-TranscriptErrors and errors without cause", () => {
    expect(isRetryableRivaError(new Error("x"))).toBe(false);
    expect(isRetryableRivaError(new TranscriptError("TRANSCRIPTION_FAILED", "x"))).toBe(false);
    expect(isRetryableRivaError("string")).toBe(false);
  });
});
