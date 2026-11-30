/**
 * Minimal Riva ASR client over gRPC (NVIDIA hosted NVCF endpoint).
 * Only the unary offline `Recognize` RPC is used (required for Whisper).
 */
import { fileURLToPath } from "node:url";
import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";
import { TranscriptError } from "../../../domain/errors.js";

export interface RivaRecognizeParams {
  /** gRPC endpoint, e.g. grpc.nvcf.nvidia.com:443 (TLS). */
  server: string;
  apiKey: string;
  /** NVCF function id, sent as gRPC metadata `function-id`. */
  functionId: string;
  /** Raw PCM s16le mono audio. */
  audio: Buffer;
  sampleRate: number;
  /** BCP-47 tag, or "multi" for Whisper auto-detect. */
  languageCode: string;
  enableWordTimeOffsets: boolean;
  signal?: AbortSignal;
  /** Call deadline. Default 10 minutes. */
  timeoutMs?: number;
  /** Channel credentials. Default: TLS (`grpc.credentials.createSsl()`). Overridable for tests. */
  credentials?: grpc.ChannelCredentials;
}

export interface RivaWord {
  word: string;
  startMs: number;
  endMs: number;
}

export interface RivaResult {
  transcript: string;
  words: RivaWord[];
  languageCode?: string;
}

/** Attached as `cause` to TRANSCRIPTION_FAILED errors coming from gRPC status codes. */
export interface RivaErrorCause {
  grpcCode: number;
  details: string;
  retryable: boolean;
}

export const isRetryableRivaError = (err: unknown): boolean =>
  err instanceof TranscriptError &&
  typeof err.cause === "object" &&
  err.cause !== null &&
  (err.cause as Partial<RivaErrorCause>).retryable === true;

const MAX_MESSAGE_BYTES = 64 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;
const PROTO_FILE = "riva/proto/riva_asr.proto";
const PROTO_DIR = fileURLToPath(new URL("./proto", import.meta.url));
const SERVICE_PATH = "nvidia.riva.asr.RivaSpeechRecognition";

/* Wire shapes (camelCase, as produced by proto-loader with keepCase: false). */
interface RecognizeRequestMsg {
  config: {
    encoding: "LINEAR_PCM";
    sampleRateHertz: number;
    languageCode: string;
    maxAlternatives: number;
    audioChannelCount: number;
    enableAutomaticPunctuation: boolean;
    enableWordTimeOffsets: boolean;
    verbatimTranscripts: boolean;
  };
  audio: Buffer;
}

interface WordInfoMsg {
  word: string;
  startTime: number;
  endTime: number;
}

interface RecognizeResponseMsg {
  results?: Array<{
    alternatives?: Array<{
      transcript?: string;
      words?: WordInfoMsg[];
      languageCode?: string[];
    }>;
  }>;
}

type RecognizeCallback = (err: grpc.ServiceError | null, response: RecognizeResponseMsg) => void;

interface RivaClient extends grpc.Client {
  Recognize(
    request: RecognizeRequestMsg,
    metadata: grpc.Metadata,
    options: grpc.CallOptions,
    callback: RecognizeCallback,
  ): grpc.ClientUnaryCall;
}

let serviceCtorPromise: Promise<grpc.ServiceClientConstructor> | undefined;

/** Load the protos once and return the RivaSpeechRecognition client constructor. */
const loadServiceConstructor = (): Promise<grpc.ServiceClientConstructor> => {
  serviceCtorPromise ??= protoLoader
    .load(PROTO_FILE, {
      includeDirs: [PROTO_DIR],
      keepCase: false,
      longs: Number,
      enums: String,
      defaults: true,
      oneofs: true,
    })
    .then((definition) => {
      const pkg: unknown = grpc.loadPackageDefinition(definition);
      const ctor = SERVICE_PATH.split(".").reduce<unknown>(
        (node, key) => (node as Record<string, unknown> | undefined)?.[key],
        pkg,
      );
      if (typeof ctor !== "function") {
        throw new Error(`service ${SERVICE_PATH} not found in ${PROTO_FILE}`);
      }
      return ctor as grpc.ServiceClientConstructor;
    })
    .catch((err: unknown) => {
      serviceCtorPromise = undefined;
      throw new TranscriptError(
        "DEPENDENCY_MISSING",
        `Could not load the Riva protobuf definitions from ${PROTO_DIR}: ${String(err)}`,
        { cause: err },
      );
    });
  return serviceCtorPromise;
};

const toTranscriptError = (err: grpc.ServiceError, functionId: string): TranscriptError => {
  const details = err.details || err.message;
  // "message larger than max" is also RESOURCE_EXHAUSTED, but retrying it can never succeed.
  const tooLarge = /larger than max|message too large/i.test(details);
  const retryable =
    (err.code === grpc.status.RESOURCE_EXHAUSTED && !tooLarge) ||
    err.code === grpc.status.UNAVAILABLE;
  let summary: string;
  switch (err.code) {
    case grpc.status.UNAUTHENTICATED:
    case grpc.status.PERMISSION_DENIED:
      summary = "invalid VTF_NVIDIA_API_KEY (or no access to this model)";
      break;
    case grpc.status.NOT_FOUND:
      summary = `NVIDIA model or function id not found (${functionId}); check VTF_NVIDIA_MODEL / VTF_NVIDIA_FUNCTION_ID`;
      break;
    case grpc.status.RESOURCE_EXHAUSTED:
      summary = "NVIDIA rate limit reached, or the audio message is too large";
      break;
    case grpc.status.UNAVAILABLE:
      summary = "NVIDIA service unavailable";
      break;
    case grpc.status.DEADLINE_EXCEEDED:
      summary = "NVIDIA request timed out";
      break;
    default:
      summary = `NVIDIA Riva request failed (gRPC status ${err.code})`;
  }
  const cause: RivaErrorCause = { grpcCode: err.code, details, retryable };
  return new TranscriptError("TRANSCRIPTION_FAILED", `${summary}: ${details}`, { cause });
};

const abortedError = (): TranscriptError =>
  new TranscriptError("ABORTED", "NVIDIA transcription was aborted");

/** Run one offline Recognize call and map the first alternative of each result. */
export const rivaRecognize = async (p: RivaRecognizeParams): Promise<RivaResult[]> => {
  if (p.signal?.aborted) throw abortedError();

  const ctor = await loadServiceConstructor();
  const client = new ctor(p.server, p.credentials ?? grpc.credentials.createSsl(), {
    "grpc.max_send_message_length": MAX_MESSAGE_BYTES,
    "grpc.max_receive_message_length": MAX_MESSAGE_BYTES,
  }) as unknown as RivaClient;

  const metadata = new grpc.Metadata();
  metadata.set("function-id", p.functionId);
  metadata.set("authorization", `Bearer ${p.apiKey}`);

  const request: RecognizeRequestMsg = {
    config: {
      encoding: "LINEAR_PCM",
      sampleRateHertz: p.sampleRate,
      languageCode: p.languageCode,
      maxAlternatives: 1,
      audioChannelCount: 1,
      enableAutomaticPunctuation: true,
      enableWordTimeOffsets: p.enableWordTimeOffsets,
      verbatimTranscripts: false,
    },
    audio: p.audio,
  };

  try {
    const response = await new Promise<RecognizeResponseMsg>((resolve, reject) => {
      const onAbort = (): void => {
        call.cancel();
        reject(abortedError());
      };
      const call = client.Recognize(
        request,
        metadata,
        { deadline: Date.now() + (p.timeoutMs ?? DEFAULT_TIMEOUT_MS) },
        (err, res) => {
          p.signal?.removeEventListener("abort", onAbort);
          if (err) {
            // A cancellation caused by onAbort has already rejected the promise.
            reject(toTranscriptError(err, p.functionId));
            return;
          }
          resolve(res);
        },
      );
      p.signal?.addEventListener("abort", onAbort, { once: true });
    });

    return (response.results ?? []).flatMap((result) => {
      const alt = result.alternatives?.[0];
      if (!alt) return [];
      const languageCode = alt.languageCode?.[0];
      return [
        {
          transcript: alt.transcript ?? "",
          words: (alt.words ?? []).map((w) => ({
            word: w.word,
            startMs: w.startTime,
            endMs: w.endTime,
          })),
          ...(languageCode ? { languageCode } : {}),
        },
      ];
    });
  } finally {
    client.close();
  }
};
