import assert from "node:assert/strict";
import { test } from "node:test";
import { bridgeTargetForPage, polarstepsStepPage, bridgeService } from "./bridges.ts";
import { parseFeed } from "./feed.ts";
import { polarstepsProfileToRss, polarstepsProfileUrl } from "./polarsteps.ts";

/** A made-up traveller, shaped like the live `users/byusername` answer (checked 2026-12-21): trips with step summaries, no step text. */
const PROFILE = {
  id: 1001,
  username: "SailingSam",
  first_name: "Sam",
  last_name: "Sails",
  trips: [
    {
      id: 24000001,
      name: "Around the islands",
      display_name: "Around the islands",
      slug: "around-the-islands",
      display_slug: "around-the-islands",
      start_date: "2026-03-15T05:00:00+00:00",
      steps: [
        {
          id: 251000002,
          name: "Day 2 - Into the wind",
          start_time: "2026-03-17T09:30:00+00:00",
          has_text: true,
          location: { locality: "Lake Frederick", full_detail: "Virginia, USA", country: "USA" },
          first_media_item: { id: 1, type: 0, large_thumbnail_path: "https://media.prod.polarsteps.com/user_images/steps/large_thumb/u_1001/a_b.jpg" },
        },
        {
          id: 251000001,
          name: "",
          start_time: "2026-03-15T08:00:00+00:00",
          has_text: false,
          location: { locality: "Front Royal", full_detail: "Virginia, USA" },
          first_media_item: null,
        },
        { id: "not-a-number", name: "Broken", start_time: "2026-03-16T08:00:00+00:00" },
        { id: 251000003, name: "No time" },
      ],
    },
    {
      id: 15000001,
      name: "Seven months in India",
      slug: "7-mois-en-inde",
      steps: [
        {
          id: 9000001,
          name: "Fish & chips",
          start_time: "2015-01-07T12:00:00+00:00",
          location: { locality: "Delhi", full_detail: "Delhi, India" },
          // A video's still is its thumbnail; anything off Polarsteps' own servers is left out.
          first_media_item: { id: 2, type: 1, large_thumbnail_path: "https://evil.example/still.jpg" },
        },
      ],
    },
  ],
};

test("a traveller's profile is asked for by name at Polarsteps' API", () => {
  assert.equal(polarstepsProfileUrl("sailingsam"), "https://api.polarsteps.com/users/byusername/sailingsam");
});

test("each step is an entry with its title, first photo and place, linked to the step on Polarsteps, without the story", () => {
  const feed = parseFeed(Buffer.from(polarstepsProfileToRss(PROFILE, "sailingsam")), "application/rss+xml");
  assert.equal(feed.title, "Sam Sails");
  assert.equal(feed.siteUrl, "https://www.polarsteps.com/SailingSam");
  assert.deepEqual(feed.items.map((i) => i.guid), ["polarsteps:step/251000002", "polarsteps:step/251000001", "polarsteps:step/9000001"], "newest first across trips; steps without an id or a time are left out");
  const [first, second, old] = feed.items;
  assert.equal(first!.title, "Day 2 - Into the wind");
  assert.equal(first!.url, "https://www.polarsteps.com/SailingSam/24000001-around-the-islands/251000002");
  assert.equal(first!.publishedAt, "2026-03-17T09:30:00.000Z");
  assert.equal(first!.imageUrl, "https://media.prod.polarsteps.com/user_images/steps/large_thumb/u_1001/a_b.jpg");
  assert.equal(first!.summaryHtml, '<p><img src="https://media.prod.polarsteps.com/user_images/steps/large_thumb/u_1001/a_b.jpg" alt=""></p><p>Lake Frederick, Virginia, USA</p>');
  assert.equal(second!.title, "Front Royal, Virginia, USA", "a step without a name is called by its place");
  assert.equal(second!.summaryHtml, "<p>Front Royal, Virginia, USA</p>");
  assert.equal(old!.title, "Fish & chips");
  assert.equal(old!.url, "https://www.polarsteps.com/SailingSam/15000001-7-mois-en-inde/9000001");
  assert.equal(old!.summaryHtml, "<p>Delhi, Delhi, India</p>", "a picture from anywhere but Polarsteps is left out");
});

test("at most 50 steps, the newest", () => {
  const steps = Array.from({ length: 80 }, (_, n) => ({ id: n + 1, name: `Step ${n + 1}`, start_time: new Date(Date.UTC(2026, 0, 1) + n * 3_600_000).toISOString() }));
  const feed = parseFeed(Buffer.from(polarstepsProfileToRss({ username: "a", trips: [{ id: 1, slug: "t", steps }] }, "a")), "application/rss+xml");
  assert.equal(feed.items.length, 50);
  assert.equal(feed.items[0]!.title, "Step 80");
  assert.equal(feed.items.at(-1)!.title, "Step 31");
});

test("a traveller without public trips is an empty feed named after their username; an answer that isn't a profile is an error", () => {
  const feed = parseFeed(Buffer.from(polarstepsProfileToRss({ username: "quiet", trips: [] }, "quiet")), "application/rss+xml");
  assert.equal(feed.title, "quiet");
  assert.equal(feed.items.length, 0);
  assert.throws(() => polarstepsProfileToRss({ detail: "Not found" }, "quiet"));
  assert.throws(() => polarstepsProfileToRss(null, "quiet"));
});

test("a traveller's page, a trip and a step all name the traveller; the site's own pages don't", () => {
  const key = (url: string) => {
    const t = bridgeTargetForPage(new URL(url));
    return t ? `${t.service.id}/${t.key}` : null;
  };
  assert.equal(key("https://www.polarsteps.com/SailingSam"), "polarsteps/sailingsam");
  assert.equal(key("https://polarsteps.com/SailingSam/24000001-around-the-islands"), "polarsteps/sailingsam");
  assert.equal(key("https://www.polarsteps.com/SailingSam/24000001-around-the-islands/251000002-into-the-wind?s=abc"), "polarsteps/sailingsam");
  for (const url of ["https://www.polarsteps.com/", "https://www.polarsteps.com/travel-tracker", "https://www.polarsteps.com/stories", "https://www.polarsteps.com/legal/terms",
    "https://www.polarsteps.com/SailingSam/24000001-around-the-islands/share", "https://www.polarsteps.com/destination/123", "https://stories.polarsteps.com/sailingsam"]) {
    assert.equal(key(url), null, url);
  }
});

test("a step's id comes from its address on the traveller's own page", () => {
  const service = bridgeService("polarsteps")!;
  const id = (url: string) => service.postId("sailingsam", new URL(url));
  assert.equal(id("https://www.polarsteps.com/SailingSam/24000001-around-the-islands/251000002"), "polarsteps:step/251000002");
  assert.equal(id("https://www.polarsteps.com/sailingsam/24000001/251000002-into-the-wind"), "polarsteps:step/251000002");
  assert.equal(id("https://www.polarsteps.com/someoneelse/24000001-x/251000002"), null);
  assert.equal(id("https://www.polarsteps.com/SailingSam/24000001-around-the-islands"), null);
  assert.equal(id("https://example.com/SailingSam/24000001-x/251000002"), null);
});

test("a step's page is one PURSS makes no readable copy of", () => {
  assert.equal(polarstepsStepPage("https://www.polarsteps.com/SailingSam/24000001-around-the-islands/251000002"), true);
  assert.equal(polarstepsStepPage("https://www.polarsteps.com/SailingSam/24000001-around-the-islands"), false);
  assert.equal(polarstepsStepPage("https://example.com/SailingSam/24000001-x/251000002"), false);
  assert.equal(polarstepsStepPage(null), false);
});
