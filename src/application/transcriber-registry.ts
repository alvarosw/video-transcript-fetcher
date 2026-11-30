import { TranscriptError } from "../domain/errors.js";
import type { TranscriberPort } from "../ports/index.js";

/**
 * Describes one speech-to-text provider and whether it can be used right now.
 * Providers are constructed lazily so that unavailable ones (missing key,
 * missing optional dependency) cost nothing.
 */
export interface ProviderDescriptor {
  id: string;
  displayName: string;
  /** True when credentials / dependencies are present. */
  available: boolean;
  /** Human explanation when unavailable, e.g. "Set VTF_GROQ_API_KEY". */
  reason?: string;
  /** Is the provider free to use (possibly with rate limits)? */
  free: boolean;
  defaultModel: string;
  models: readonly string[];
  create: () => TranscriberPort | Promise<TranscriberPort>;
}

export interface ProviderSummary {
  id: string;
  displayName: string;
  available: boolean;
  isDefault: boolean;
  free: boolean;
  reason?: string;
  defaultModel: string;
  models: readonly string[];
}

export class TranscriberRegistry {
  private readonly instances = new Map<string, Promise<TranscriberPort>>();

  /** `descriptors` order = priority used when no default provider is configured. */
  constructor(
    private readonly descriptors: readonly ProviderDescriptor[],
    private readonly preferredDefault?: string,
  ) {}

  /** Id of the provider used when the caller does not specify one, if any. */
  defaultId(): string | undefined {
    const available = this.descriptors.filter((d) => d.available);
    if (this.preferredDefault && available.some((d) => d.id === this.preferredDefault)) {
      return this.preferredDefault;
    }
    return available[0]?.id;
  }

  list(): ProviderSummary[] {
    const def = this.defaultId();
    return this.descriptors.map((d) => ({
      id: d.id,
      displayName: d.displayName,
      available: d.available,
      isDefault: d.id === def,
      free: d.free,
      reason: d.reason,
      defaultModel: d.defaultModel,
      models: d.models,
    }));
  }

  availableIds(): string[] {
    return this.descriptors.filter((d) => d.available).map((d) => d.id);
  }

  /** Get a provider instance by id, or the default one. Throws a TranscriptError otherwise. */
  async resolve(id?: string): Promise<TranscriberPort> {
    const targetId = id?.toLowerCase() ?? this.defaultId();
    if (!targetId) {
      throw new TranscriptError(
        "NO_PROVIDER_AVAILABLE",
        "No speech-to-text provider is configured. Set one of VTF_NVIDIA_API_KEY, " +
          "VTF_GROQ_API_KEY or VTF_OPENAI_API_KEY, or install the local model " +
          "(npx video-transcript-fetcher setup).",
      );
    }
    const descriptor = this.descriptors.find((d) => d.id === targetId);
    if (!descriptor) {
      throw new TranscriptError(
        "PROVIDER_NOT_AVAILABLE",
        `Unknown provider "${targetId}". Known providers: ${this.descriptors.map((d) => d.id).join(", ")}.`,
      );
    }
    if (!descriptor.available) {
      throw new TranscriptError(
        "PROVIDER_NOT_AVAILABLE",
        `Provider "${targetId}" is not available: ${descriptor.reason ?? "not configured"}. ` +
          `Available: ${this.availableIds().join(", ") || "none"}.`,
      );
    }
    let instance = this.instances.get(targetId);
    if (!instance) {
      instance = Promise.resolve(descriptor.create());
      // Do not cache failures: allow a retry after e.g. a transient model download error.
      instance.catch(() => this.instances.delete(targetId));
      this.instances.set(targetId, instance);
    }
    return instance;
  }
}
