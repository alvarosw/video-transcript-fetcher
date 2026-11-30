import { describe, expect, it } from "vitest";
import {
  DEFAULT_NVIDIA_MODEL,
  NVIDIA_MODELS,
  resolveNvidiaModel,
  toRivaLanguage,
} from "../../../../src/adapters/transcribers/nvidia/models.js";

describe("resolveNvidiaModel", () => {
  it("defaults to whisper-large-v3 for undefined / blank", () => {
    expect(resolveNvidiaModel(undefined).id).toBe(DEFAULT_NVIDIA_MODEL);
    expect(resolveNvidiaModel("  ").id).toBe(DEFAULT_NVIDIA_MODEL);
  });

  it("resolves known aliases", () => {
    const m = resolveNvidiaModel("parakeet-ctc-1.1b-asr");
    expect(m.multilingual).toBe(false);
    expect(m).toBe(NVIDIA_MODELS.find((x) => x.id === "parakeet-ctc-1.1b-asr"));
  });

  it("replaces the function id for a known model when overridden (without mutating the catalog)", () => {
    const before = NVIDIA_MODELS.map((m) => m.functionId);
    const m = resolveNvidiaModel("whisper-large-v3", "fn-override");
    expect(m.functionId).toBe("fn-override");
    expect(m.multilingual).toBe(true);
    expect(NVIDIA_MODELS.map((x) => x.functionId)).toEqual(before);
  });

  it("builds a custom multilingual model for an unknown alias + override", () => {
    expect(resolveNvidiaModel("my-model", "fn-1")).toMatchObject({
      id: "my-model",
      functionId: "fn-1",
      multilingual: true,
      defaultLanguage: "multi",
    });
  });

  it("throws PROVIDER_NOT_AVAILABLE for an unknown alias without override, listing known ids", () => {
    const err = (() => {
      try {
        resolveNvidiaModel("nope");
      } catch (e) {
        return e as Error & { code: string };
      }
      throw new Error("did not throw");
    })();
    expect(err.code).toBe("PROVIDER_NOT_AVAILABLE");
    expect(err.message).toContain("nope");
    expect(err.message).toContain("whisper-large-v3");
    expect(err.message).toContain("VTF_NVIDIA_FUNCTION_ID");
  });

  it("catalog entries have unique ids and non-empty function ids", () => {
    expect(new Set(NVIDIA_MODELS.map((m) => m.id)).size).toBe(NVIDIA_MODELS.length);
    for (const m of NVIDIA_MODELS) expect(m.functionId).toMatch(/^[0-9a-f-]{36}$/);
  });
});

describe("toRivaLanguage", () => {
  const whisper = resolveNvidiaModel("whisper-large-v3");
  const parakeet = resolveNvidiaModel("parakeet-ctc-1.1b-asr");

  it.each([
    [undefined, "multi"],
    ["", "multi"],
    ["  ", "multi"],
    ["multi", "multi"],
    ["MULTI", "multi"],
    ["pt", "pt"],
    ["pt-BR", "pt"],
    ["en_US", "en"],
    ["ZH-hans", "zh"],
    ["-", "multi"],
  ])("whisper %j -> %j", (hint, expected) => {
    expect(toRivaLanguage(whisper, hint)).toBe(expected);
  });

  it("English-only models always use en-US", () => {
    expect(toRivaLanguage(parakeet, "pt")).toBe("en-US");
    expect(toRivaLanguage(parakeet, undefined)).toBe("en-US");
  });
});
