import { describe, expect, it, vi } from "vitest";
import {
  type ProviderDescriptor,
  TranscriberRegistry,
} from "../../src/application/transcriber-registry.js";
import type { TranscriptError } from "../../src/domain/errors.js";
import { FakeTranscriber } from "../helpers/fakes.js";

const desc = (id: string, available = true, extra: Partial<ProviderDescriptor> = {}) => {
  const create = vi.fn(() => new FakeTranscriber(id));
  const d: ProviderDescriptor = {
    id,
    displayName: id.toUpperCase(),
    available,
    reason: available ? undefined : `set VTF_${id.toUpperCase()}_API_KEY`,
    free: true,
    defaultModel: "m",
    models: ["m"],
    create,
    ...extra,
  };
  return { d, create };
};

const codeOf = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    return e as TranscriptError;
  }
  throw new Error("did not throw");
};

describe("TranscriberRegistry", () => {
  it("defaults to the first available provider in order", () => {
    const r = new TranscriberRegistry([desc("a", false).d, desc("b").d, desc("c").d]);
    expect(r.defaultId()).toBe("b");
    expect(r.availableIds()).toEqual(["b", "c"]);
  });

  it("honours the preferred default only when available", () => {
    const ds = [desc("a").d, desc("b").d, desc("c", false).d];
    expect(new TranscriberRegistry(ds, "b").defaultId()).toBe("b");
    expect(new TranscriberRegistry(ds, "c").defaultId()).toBe("a");
    expect(new TranscriberRegistry(ds, "nope").defaultId()).toBe("a");
  });

  it("has no default when nothing is available", () => {
    expect(new TranscriberRegistry([desc("a", false).d]).defaultId()).toBeUndefined();
  });

  it("resolve() without providers throws NO_PROVIDER_AVAILABLE", async () => {
    const err = await codeOf(new TranscriberRegistry([desc("a", false).d]).resolve());
    expect(err.code).toBe("NO_PROVIDER_AVAILABLE");
  });

  it("resolve() unknown id -> PROVIDER_NOT_AVAILABLE listing known ids", async () => {
    const err = await codeOf(new TranscriberRegistry([desc("a").d]).resolve("zzz"));
    expect(err.code).toBe("PROVIDER_NOT_AVAILABLE");
    expect(err.message).toContain("Unknown provider");
    expect(err.message).toContain("a");
  });

  it("resolve() unavailable id includes the reason", async () => {
    const r = new TranscriberRegistry([desc("a").d, desc("b", false).d]);
    const err = await codeOf(r.resolve("b"));
    expect(err.code).toBe("PROVIDER_NOT_AVAILABLE");
    expect(err.message).toContain("set VTF_B_API_KEY");
    expect(err.message).toContain("Available: a");
  });

  it("resolves ids case-insensitively", async () => {
    const r = new TranscriberRegistry([desc("groq").d]);
    expect((await r.resolve("GROQ")).id).toBe("groq");
  });

  it("creates lazily and memoizes", async () => {
    const a = desc("a");
    const r = new TranscriberRegistry([a.d]);
    expect(a.create).not.toHaveBeenCalled();
    const [x, y] = await Promise.all([r.resolve("a"), r.resolve()]);
    const z = await r.resolve("a");
    expect(x).toBe(y);
    expect(x).toBe(z);
    expect(a.create).toHaveBeenCalledTimes(1);
  });

  it("supports async create()", async () => {
    const a = desc("a", true, { create: async () => new FakeTranscriber("a") });
    expect((await new TranscriberRegistry([a.d]).resolve()).id).toBe("a");
  });

  it("does not cache failed (async) creation", async () => {
    let n = 0;
    const a = desc("a", true, {
      create: async () => {
        n += 1;
        if (n === 1) throw new Error("download failed");
        return new FakeTranscriber("a");
      },
    });
    const r = new TranscriberRegistry([a.d]);
    await expect(r.resolve("a")).rejects.toThrow("download failed");
    await new Promise((res) => setTimeout(res, 0));
    expect((await r.resolve("a")).id).toBe("a");
    expect(n).toBe(2);
  });

  it("does not cache failed (sync) creation", async () => {
    let n = 0;
    const a = desc("a", true, {
      create: () => {
        n += 1;
        if (n === 1) throw new Error("boom");
        return new FakeTranscriber("a");
      },
    });
    const r = new TranscriberRegistry([a.d]);
    await expect(r.resolve("a")).rejects.toThrow("boom");
    expect((await r.resolve("a")).id).toBe("a");
  });

  it("list() reports shape and isDefault", () => {
    const r = new TranscriberRegistry([desc("a", false).d, desc("b").d, desc("c").d], "c");
    expect(r.list()).toEqual([
      {
        id: "a",
        displayName: "A",
        available: false,
        isDefault: false,
        free: true,
        reason: "set VTF_A_API_KEY",
        defaultModel: "m",
        models: ["m"],
      },
      expect.objectContaining({ id: "b", available: true, isDefault: false, reason: undefined }),
      expect.objectContaining({ id: "c", available: true, isDefault: true }),
    ]);
  });
});
