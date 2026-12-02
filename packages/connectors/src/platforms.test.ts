import assert from "node:assert/strict";
import { test } from "node:test";
import { noFeedPlatform } from "./platforms.ts";

const U = (s: string) => new URL(s);

test("look-alike hosts, a platform's own blog and feed addresses are not refused by name", () => {
  for (const url of [
    "https://notinstagram.com/x",
    "https://instagram.com.evil.example/x",
    "https://example.org/instagram.com",
    "https://blog.twitch.tv/",
    "https://daily.bandcamp.com/",
    "https://podcasters.spotify.com/pod/show/x",
    "https://engineering.fb.com/",
    "https://signal.org/blog/",
    "https://www.example.com/feed",
    "https://twitter.com/i/rss/feed.xml",
    "https://notreddit.com/r/x",
  ]) {
    assert.equal(noFeedPlatform(U(url)), null, url);
  }
});
