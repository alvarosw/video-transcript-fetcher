/**
 * Pick the caption track to use from the tracks a platform publishes.
 */

export interface CaptionTrackRef {
  languageCode: string;
  kind: "manual" | "auto";
  url?: string;
  name?: string;
}

type LanguagePredicate = (languageCode: string) => boolean;

/**
 * Prefix-based, case-insensitive matching, tried from most to least specific:
 * - "pt"    matches "pt", "pt-BR", "pt-PT" (exact first)
 * - "pt-BR" matches "pt-br" exactly, then "pt", then any "pt-*"
 */
const languageTiers = (preferred: string): LanguagePredicate[] => {
  const exact = preferred.toLowerCase();
  const base = exact.split("-")[0] ?? exact;
  const tiers: LanguagePredicate[] = [(lang) => lang === exact];
  if (base !== exact) tiers.push((lang) => lang === base);
  tiers.push((lang) => lang === base || lang.startsWith(`${base}-`));
  return tiers;
};

const findByLanguage = (
  tracks: readonly CaptionTrackRef[],
  kind: CaptionTrackRef["kind"],
  preferred: string,
): CaptionTrackRef | undefined => {
  const candidates = tracks.filter((t) => t.kind === kind);
  for (const matches of languageTiers(preferred)) {
    const found = candidates.find((t) => matches(t.languageCode.toLowerCase()));
    if (found) return found;
  }
  return undefined;
};

/**
 * Choose one track:
 * 1. For each preferred language in order: a manual track, then an auto track.
 * 2. Fallback (also used when preferred languages are given but none match, so the
 *    user still gets some transcript rather than none): the manual track in
 *    `originalLanguage`, then any auto track (auto tracks are in the spoken language),
 *    then the first manual track.
 * Returns null when there are no tracks.
 */
export const selectTrack = (
  tracks: CaptionTrackRef[],
  preferred: string[],
  originalLanguage?: string,
): CaptionTrackRef | null => {
  for (const language of preferred) {
    const manual = findByLanguage(tracks, "manual", language);
    if (manual) return manual;
    const auto = findByLanguage(tracks, "auto", language);
    if (auto) return auto;
  }

  if (originalLanguage) {
    const original = findByLanguage(tracks, "manual", originalLanguage);
    if (original) return original;
  }

  const anyAuto = tracks.find((t) => t.kind === "auto");
  if (anyAuto) return anyAuto;

  return tracks.find((t) => t.kind === "manual") ?? null;
};
