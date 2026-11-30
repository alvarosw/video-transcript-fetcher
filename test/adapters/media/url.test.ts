import { describe, expect, it } from "vitest";
import {
  instagramReelUrl,
  parseInstagramUrl,
  parseYouTubeUrl,
  youtubeWatchUrl,
} from "../../../src/adapters/media/url.js";

const ID = "dQw4w9WgXcQ";

describe("parseYouTubeUrl", () => {
  it.each([
    [`https://www.youtube.com/watch?v=${ID}`],
    [`https://www.youtube.com/watch?feature=share&v=${ID}&t=42s&list=PLabc`],
    [`https://youtube.com/watch?v=${ID}`],
    [`https://m.youtube.com/watch?v=${ID}`],
    [`https://music.youtube.com/watch?v=${ID}&si=xyz`],
    [`http://www.youtube.com/watch?v=${ID}`],
    [`https://youtu.be/${ID}`],
    [`https://youtu.be/${ID}?t=30`],
    [`https://www.youtu.be/${ID}`],
    [`https://www.youtube.com/shorts/${ID}`],
    [`https://www.youtube.com/shorts/${ID}?feature=share`],
    [`https://www.youtube.com/live/${ID}`],
    [`https://www.youtube.com/live/${ID}?si=abc`],
    [`https://www.youtube.com/embed/${ID}`],
    [`https://www.youtube-nocookie.com/embed/${ID}`],
    [`https://www.youtube.com/v/${ID}`],
    [`www.youtube.com/watch?v=${ID}`],
    [`youtube.com/watch?v=${ID}`],
    [`youtu.be/${ID}`],
    [`  https://youtu.be/${ID}  `],
    [`HTTPS://WWW.YOUTUBE.COM/watch?v=${ID}`],
  ])("accepts %s", (url) => {
    expect(parseYouTubeUrl(url)).toBe(ID);
  });

  it("keeps ids with - and _", () => {
    expect(parseYouTubeUrl("https://youtu.be/a-b_c-d_e-f")).toBe("a-b_c-d_e-f");
  });

  it.each([
    ["too short id", "https://www.youtube.com/watch?v=short"],
    ["too long id", `https://www.youtube.com/watch?v=${ID}X`],
    ["invalid chars", "https://www.youtube.com/watch?v=dQw4w9WgX!Q"],
    ["empty v", "https://www.youtube.com/watch?v="],
    ["playlist without v", "https://www.youtube.com/playlist?list=PL1234567890A"],
    ["watch with only list", "https://www.youtube.com/watch?list=PL1234567890A"],
    ["channel @handle", "https://www.youtube.com/@somechannel"],
    ["channel id", "https://www.youtube.com/channel/UCuAXFkgsw1L7xaCfnd5JJOw"],
    ["user url", "https://www.youtube.com/user/somebody"],
    ["root", "https://www.youtube.com/"],
    ["youtu.be root", "https://youtu.be/"],
    ["embed without id", "https://www.youtube.com/embed/"],
    ["notyoutube.com", `https://notyoutube.com/watch?v=${ID}`],
    ["youtube.com.evil.com", `https://youtube.com.evil.com/watch?v=${ID}`],
    ["www.youtube.com.evil.com", `https://www.youtube.com.evil.com/watch?v=${ID}`],
    ["evil.com/youtube.com", `https://evil.com/youtube.com/watch?v=${ID}`],
    ["xyoutu.be", `https://xyoutu.be/${ID}`],
    ["youtu.be.evil.com", `https://youtu.be.evil.com/${ID}`],
    ["userinfo trick", `https://youtube.com@evil.com/watch?v=${ID}`],
    ["nocookie non-embed", `https://www.youtube-nocookie.com/watch?v=${ID}`],
    ["ftp scheme", `ftp://youtube.com/watch?v=${ID}`],
    ["empty", ""],
    ["whitespace", "   "],
    ["garbage", "not a url at all"],
    ["instagram", "https://www.instagram.com/reel/ABC123/"],
  ])("rejects %s", (_name, url) => {
    expect(parseYouTubeUrl(url)).toBeNull();
  });
});

describe("parseInstagramUrl", () => {
  it.each([
    ["https://www.instagram.com/reel/C1a_B-2/", "C1a_B-2"],
    ["https://www.instagram.com/reel/C1a_B-2", "C1a_B-2"],
    ["https://www.instagram.com/reel/C1a_B-2/?igsh=abc", "C1a_B-2"],
    ["https://www.instagram.com/reels/Cabc123/", "Cabc123"],
    ["https://www.instagram.com/p/Cabc123/", "Cabc123"],
    ["https://www.instagram.com/tv/Cabc123/", "Cabc123"],
    ["https://instagram.com/p/Cabc123/", "Cabc123"],
    ["https://m.instagram.com/reel/Cabc123/", "Cabc123"],
    ["instagram.com/reel/Cabc123", "Cabc123"],
    ["https://www.instagram.com/someuser/reel/Cabc123/", "Cabc123"],
    ["https://www.instagram.com/someuser/p/Cabc123/", "Cabc123"],
  ])("accepts %s", (url, code) => {
    expect(parseInstagramUrl(url)).toBe(code);
  });

  it.each([
    ["stories", "https://www.instagram.com/stories/someuser/1234567890/"],
    ["profile", "https://www.instagram.com/someuser/"],
    ["profile without slash", "https://www.instagram.com/someuser"],
    ["root", "https://www.instagram.com/"],
    ["reel without code", "https://www.instagram.com/reel/"],
    ["explore", "https://www.instagram.com/explore/tags/cats/"],
    ["user/tagged", "https://www.instagram.com/someuser/tagged/Cabc123/"],
    ["invalid code chars", "https://www.instagram.com/reel/abc$def/"],
    ["notinstagram.com", "https://notinstagram.com/reel/Cabc123/"],
    ["instagram.com.evil.com", "https://instagram.com.evil.com/reel/Cabc123/"],
    ["youtube", "https://youtu.be/dQw4w9WgXcQ"],
    ["empty", ""],
  ])("rejects %s", (_name, url) => {
    expect(parseInstagramUrl(url)).toBeNull();
  });
});

describe("canonical URL builders", () => {
  it("builds YouTube and Instagram canonical urls", () => {
    expect(youtubeWatchUrl(ID)).toBe(`https://www.youtube.com/watch?v=${ID}`);
    expect(instagramReelUrl("Cabc")).toBe("https://www.instagram.com/reel/Cabc/");
  });
});
