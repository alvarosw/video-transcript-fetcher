import { describe, expect, it } from "vitest";
import {
  type CaptionTrackRef,
  selectTrack,
} from "../../../src/adapters/captions/track-selection.js";

const m = (languageCode: string): CaptionTrackRef => ({ languageCode, kind: "manual" });
const a = (languageCode: string): CaptionTrackRef => ({ languageCode, kind: "auto" });

describe("selectTrack", () => {
  it("returns null with no tracks", () => {
    expect(selectTrack([], ["en"])).toBeNull();
    expect(selectTrack([], [], "en")).toBeNull();
  });

  it("prefers manual over auto for the same preferred language", () => {
    expect(selectTrack([a("en"), m("en")], ["en"])).toEqual(m("en"));
  });

  it("walks preferred languages in order, manual then auto, before moving on", () => {
    // auto "pt" beats manual "en" because pt is preferred first
    expect(selectTrack([m("en"), a("pt")], ["pt", "en"])).toEqual(a("pt"));
    expect(selectTrack([m("en"), m("pt")], ["pt", "en"])).toEqual(m("pt"));
    expect(selectTrack([m("en"), a("en")], ["pt", "en"])).toEqual(m("en"));
  });

  it("matches by prefix in both directions (pt <-> pt-BR)", () => {
    expect(selectTrack([m("pt-BR")], ["pt"])).toEqual(m("pt-BR"));
    expect(selectTrack([m("pt")], ["pt-BR"])).toEqual(m("pt"));
    expect(selectTrack([m("pt-PT")], ["pt-BR"])).toEqual(m("pt-PT"));
  });

  it("prefers exact matches over base and prefix matches", () => {
    expect(selectTrack([m("pt-PT"), m("pt-BR"), m("pt")], ["pt-BR"])).toEqual(m("pt-BR"));
    expect(selectTrack([m("pt-PT"), m("pt")], ["pt-BR"])).toEqual(m("pt"));
    expect(selectTrack([m("pt-PT"), m("pt-BR"), m("pt")], ["pt"])).toEqual(m("pt"));
  });

  it("is case-insensitive", () => {
    expect(selectTrack([m("PT-br")], ["pt-BR"])).toEqual(m("PT-br"));
  });

  it("does not match unrelated languages that merely share letters", () => {
    expect(selectTrack([m("pta")], ["pt"], undefined)).toEqual(m("pta")); // via fallback only
    expect(selectTrack([m("en")], ["p"])).toEqual(m("en")); // fallback, not a match
  });

  it("falls back to the manual original-language track when no preferred match", () => {
    expect(selectTrack([m("fr"), m("de"), a("en")], ["pt"], "de")).toEqual(m("de"));
  });

  it("falls back to any auto track before the first arbitrary manual track", () => {
    expect(selectTrack([m("fr"), a("en")], ["pt"])).toEqual(a("en"));
    expect(selectTrack([m("fr"), m("de")], ["pt"])).toEqual(m("fr"));
  });

  it("with no preferences uses the original language, then auto, then manual", () => {
    expect(selectTrack([m("es"), m("en"), a("es")], [], "en")).toEqual(m("en"));
    expect(selectTrack([m("es"), a("de")], [], "en")).toEqual(a("de"));
    expect(selectTrack([m("es")], [])).toEqual(m("es"));
  });

  it("original-language fallback also uses prefix matching", () => {
    expect(selectTrack([m("en-GB"), a("fr")], [], "en")).toEqual(m("en-GB"));
  });

  it("original language only considers manual tracks", () => {
    expect(selectTrack([a("en"), m("fr")], [], "en")).toEqual(a("en"));
  });
});
