/**
 * Speech models hosted on NVIDIA's free build.nvidia.com API (NVCF, Riva gRPC).
 * `functionId` is the NVCF function id sent as gRPC metadata `function-id`.
 */
import { TranscriptError } from "../../../domain/errors.js";

export interface NvidiaModel {
  id: string;
  functionId: string;
  multilingual: boolean;
  defaultLanguage: string;
  description: string;
}

export const NVIDIA_MODELS: readonly NvidiaModel[] = [
  {
    id: "whisper-large-v3",
    functionId: "b702f636-f60c-4a3d-a6f4-f3568c13bd7d",
    multilingual: true,
    defaultLanguage: "multi",
    description: "OpenAI Whisper large-v3, multilingual with automatic language detection.",
  },
  {
    id: "parakeet-ctc-1.1b-asr",
    functionId: "1598d209-5e27-4d3c-8079-4751568b1081",
    multilingual: false,
    defaultLanguage: "en-US",
    description: "NVIDIA Parakeet CTC 1.1B, English only.",
  },
];

export const DEFAULT_NVIDIA_MODEL = "whisper-large-v3";

/**
 * Resolve a model alias to a catalog entry.
 * - known alias: its entry (with `functionId` replaced by the override, if given)
 * - unknown alias + override: custom multilingual entry using the override function id
 * - unknown alias without override: PROVIDER_NOT_AVAILABLE
 */
export const resolveNvidiaModel = (
  model: string | undefined,
  functionIdOverride?: string,
): NvidiaModel => {
  const id = model?.trim() || DEFAULT_NVIDIA_MODEL;
  const known = NVIDIA_MODELS.find((m) => m.id === id);
  if (known) {
    return functionIdOverride ? { ...known, functionId: functionIdOverride } : known;
  }
  if (functionIdOverride) {
    return {
      id,
      functionId: functionIdOverride,
      multilingual: true,
      defaultLanguage: "multi",
      description: "Custom NVCF function (VTF_NVIDIA_FUNCTION_ID).",
    };
  }
  const knownIds = NVIDIA_MODELS.map((m) => m.id).join(", ");
  throw new TranscriptError(
    "PROVIDER_NOT_AVAILABLE",
    `Unknown NVIDIA model "${id}". Known models: ${knownIds}. ` +
      "To use another NVCF function, set VTF_NVIDIA_FUNCTION_ID to its function id.",
  );
};

/**
 * Map a BCP-47-ish language hint to the Riva language_code for a model.
 * Multilingual (Whisper): undefined -> "multi" (auto-detect), "pt-BR" -> "pt".
 * English-only: always "en-US".
 */
export const toRivaLanguage = (model: NvidiaModel, language?: string): string => {
  if (!model.multilingual) return "en-US";
  const hint = language?.trim();
  if (!hint || hint.toLowerCase() === "multi") return "multi";
  const primary = hint.split(/[-_]/)[0]?.toLowerCase();
  return primary && primary.length > 0 ? primary : "multi";
};
