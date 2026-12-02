import test from "node:test";
import assert from "node:assert/strict";
import { server } from "@purss/translations/server";
import { OTHER_BOX_ID } from "@purss/domain";
import type { Preferences } from "@purss/domain";
import { makeSource } from "../testing.ts";
import { nowIso } from "../http.ts";
import { settleMail, useTransport } from "../mail/mailer.ts";
import type { Message } from "../mail/mailer.ts";
import { createCollection } from "./collections.ts";
import { getPreferences, preferencesPatchSchema, setPreferences } from "./preferences.ts";
import { digestFor, lastScheduled, listNotifications, notifyArrivals, pruneNotifications, runDigest, unseenCount } from "./notifications.ts";
import { DAY, ago, addItem, notes, setup } from "./returning-testing.ts";
import type { NewItem } from "./item-store.ts";

const { notifications, mailTemplates, shared } = server.api;

test("with a daily digest, arrivals wait and one digest counts what is still New, by collection", (t) => {
  const { app, p, cleanup } = setup();
  t.after(cleanup);
  const essays = makeSource(app, p, "Essays", "feed/1");
  const news = makeSource(app, p, "News", "feed/2");
  const lone = makeSource(app, p, "Lone", "feed/3");
  const muted = makeSource(app, p, "Muted", "feed/4");
  const shelved = makeSource(app, p, "Shelved", "feed/5");
  app.db.run("UPDATE sources SET notify = 'muted' WHERE id = ?", muted);
  createCollection(app, p, { name: "Reading", emoji: null, mode: "sources", sourceIds: [essays, news, muted], query: null, view: "list" });
  const hid = createCollection(app, p, { name: "Shelf", emoji: null, mode: "sources", sourceIds: [shelved], query: null, view: "list" });
  app.db.run("UPDATE collections SET show_on_home = 0 WHERE id = ?", hid.id);
  setPreferences(app, p.accountId, { timezone: "UTC", notifications: { frequency: "daily", digestTime: "08:00", previews: false } });
  app.db.run("INSERT INTO notification_state (account_id, window_end) VALUES (?, ?) ON CONFLICT(account_id) DO UPDATE SET window_end = excluded.window_end", p.accountId, "2026-11-03T08:00:00.000Z");

  const mk = (src: string, at: string, over: Partial<NewItem> = {}) => addItem(app, p, src, { discoveredAt: at, ...over });
  mk(essays, "2026-11-04T10:00:00.000Z", { title: "Essay one" });
  mk(essays, "2026-11-04T11:00:00.000Z", { title: "Essay two" });
  mk(news, "2026-11-04T12:00:00.000Z");
  mk(lone, "2026-11-04T12:00:00.000Z");
  mk(muted, "2026-11-04T12:00:00.000Z");
  mk(shelved, "2026-11-04T12:00:00.000Z");
  mk(essays, "2026-11-04T13:00:00.000Z", { isNew: false });
  mk(essays, "2026-11-02T13:00:00.000Z");
  notifyArrivals(app, p.accountId, [[essays, 2]]);
  assert.equal(notes(app).length, 0, "digest mode: nothing at once");

  assert.equal(runDigest(app, p.accountId, new Date("2026-11-04T07:00:00.000Z")), false, "before 08:00 nothing is due");
  assert.equal(runDigest(app, p.accountId, new Date("2026-11-05T08:05:00.000Z")), true);
  const [digest] = notes(app);
  assert.equal(digest!.title, notifications.digestTitle("daily", 4, notifications.collections(2)));
  assert.equal(digest!.body, [notifications.digestLine("Reading", 3, ""), notifications.digestLine(shared.otherSources, 1, "")].join("\n"), "no titles while previews are off; hidden and muted left out");
  assert.equal(runDigest(app, p.accountId, new Date("2026-11-05T09:00:00.000Z")), false, "one per day");
  assert.equal(notes(app).length, 1);

  // Chosen collections only.
  setPreferences(app, p.accountId, { notifications: { include: { newItems: [hid.id] } } });
  const d = digestFor(app, p.accountId, { from: "2026-11-03T08:00:00.000Z", to: "2026-11-05T09:00:00.000Z" });
  assert.deepEqual(d.boxes.map((b) => [b.name, b.count]), [["Shelf", 1]], "a hidden collection counts when chosen");
});

test("a digest shows a private source's titles here like any other's, and never emails them", (t) => {
  const { app, p, cleanup } = setup();
  t.after(cleanup);
  const open = makeSource(app, p, "Open", "feed/1");
  const secret = makeSource(app, p, "Secret", "feed/2", { isPrivate: true });
  const second = makeSource(app, p, "Second open", "feed/3");
  createCollection(app, p, { name: "Mixed", emoji: null, mode: "sources", sourceIds: [open, secret], query: null, view: "list" });
  const hidden = createCollection(app, p, { name: "Only private", emoji: null, mode: "sources", sourceIds: [], query: null, view: "list" });
  const privateOnly = makeSource(app, p, "Private too", "feed/4", { isPrivate: true });
  app.db.run("INSERT INTO collection_sources (collection_id, source_id) VALUES (?, ?)", hidden.id, privateOnly);
  addItem(app, p, open, { title: "Visible title", discoveredAt: "2026-11-04T10:00:00.000Z" });
  addItem(app, p, secret, { title: "Patron only", discoveredAt: "2026-11-04T11:00:00.000Z" });
  addItem(app, p, privateOnly, { title: "Another private title", discoveredAt: "2026-11-04T12:00:00.000Z" });
  addItem(app, p, second, { title: "Second visible", discoveredAt: "2026-11-04T13:00:00.000Z" });
  const window = { from: "2026-11-04T00:00:00.000Z", to: "2026-11-05T00:00:00.000Z" };
  const everyTitle = (d: ReturnType<typeof digestFor>) => d.boxes.flatMap((b) => b.titles);

  assert.deepEqual(everyTitle(digestFor(app, p.accountId, window)), [], "titles are off until the person turns them on");
  setPreferences(app, p.accountId, { timezone: "UTC", notifications: { previews: true, frequency: "daily", digestTime: "08:00" } });
  const on = digestFor(app, p.accountId, window);
  assert.deepEqual(everyTitle(on).sort(), ["Another private title", "Patron only", "Second visible", "Visible title"], "public and private titles");
  assert.equal(on.total, 4);
  assert.deepEqual(on.boxes.flatMap((b) => b.teasers.map((t) => t.title)).sort(), ["Second visible", "Visible title"], "what the email shows holds public titles only");

  // The notification made from it carries the same.
  app.db.run("INSERT INTO notification_state (account_id, window_end) VALUES (?, ?) ON CONFLICT(account_id) DO UPDATE SET window_end = excluded.window_end", p.accountId, window.from);
  assert.equal(runDigest(app, p.accountId, new Date("2026-11-05T09:00:00.000Z")), true);
  const text = notes(app).map((n) => `${n.title}\n${n.body}`).join("\n");
  assert.match(text, /Visible title/);
  for (const title of ["Patron only", "Another private title"]) assert.ok(text.includes(title), title);
});

test("choosing \"Other sources\" tells about the sources that are in no collection, whether or not that box shows on Home", (t) => {
  const { app, p, cleanup } = setup();
  t.after(cleanup);
  const inBox = makeSource(app, p, "In a collection", "feed/1");
  const loose = makeSource(app, p, "Loose one", "feed/2");
  const col = createCollection(app, p, { name: "Reading", emoji: null, mode: "sources", sourceIds: [inBox], query: null, view: "list" });
  const window = { from: "2026-11-04T00:00:00.000Z", to: "2026-11-05T00:00:00.000Z" };
  for (let i = 0; i < 8; i++) addItem(app, p, loose, { discoveredAt: "2026-11-04T10:00:00.000Z" });
  addItem(app, p, inBox, { discoveredAt: "2026-11-04T10:00:00.000Z" });
  const boxes = () => digestFor(app, p.accountId, window).boxes.map((b) => [b.id, b.count]);

  for (const homeOther of [true, false]) {
    setPreferences(app, p.accountId, { homeOther, notifications: { include: { newItems: [OTHER_BOX_ID] } } });
    assert.deepEqual(boxes(), [[OTHER_BOX_ID, 8]], `only Other sources was chosen (shown on Home: ${homeOther})`);
  }
  setPreferences(app, p.accountId, { homeOther: false, notifications: { include: { newItems: [col.id] } } });
  assert.deepEqual(boxes(), [[col.id, 1]], "not chosen: left out");
  setPreferences(app, p.accountId, { homeOther: false, notifications: { include: { newItems: "all" } } });
  assert.deepEqual(boxes(), [[col.id, 1]], "all of Home, and Other sources is hidden from Home");
  setPreferences(app, p.accountId, { homeOther: true, notifications: { include: { newItems: "all" } } });
  assert.deepEqual(boxes(), [[OTHER_BOX_ID, 8], [col.id, 1]]);
});

test("a weekly digest comes on its day, in the person's time zone", () => {
  // 2026-11-05 is a Thursday. Monday 08:00 in Tokyo is Sunday 23:00 UTC.
  const now = Date.parse("2026-11-05T12:00:00.000Z");
  assert.equal(new Date(lastScheduled(now, "Asia/Tokyo", "08:00", 1)).toISOString(), "2026-11-01T23:00:00.000Z");
  assert.equal(new Date(lastScheduled(now, "UTC", "08:00", 1)).toISOString(), "2026-11-02T08:00:00.000Z");
  assert.equal(new Date(lastScheduled(now, "UTC", "08:00", null)).toISOString(), "2026-11-05T08:00:00.000Z");
  assert.equal(new Date(lastScheduled(Date.parse("2026-11-05T07:00:00.000Z"), "UTC", "08:00", null)).toISOString(), "2026-11-04T08:00:00.000Z");
  // Across the end of daylight saving in Brussels (clocks went back on 2026-10-25): 08:00 local is 07:00 UTC after, 06:00 UTC before.
  assert.equal(new Date(lastScheduled(Date.parse("2026-10-26T12:00:00.000Z"), "Europe/Brussels", "08:00", null)).toISOString(), "2026-10-26T07:00:00.000Z");
  assert.equal(new Date(lastScheduled(Date.parse("2026-10-24T12:00:00.000Z"), "Europe/Brussels", "08:00", null)).toISOString(), "2026-10-24T06:00:00.000Z");
});

test("a digest time the clocks skip lands after the gap, never before it; one that happens twice takes the first", () => {
  const at = (iso: string, tz: string, time: string) => new Date(lastScheduled(Date.parse(iso), tz, time, null)).toISOString();
  // New York, 14 March 2027: 02:00 became 03:00, so 02:30 does not exist. It is 03:30 (07:30 UTC), not 01:30.
  assert.equal(at("2027-03-14T12:00:00.000Z", "America/New_York", "02:30"), "2027-03-14T07:30:00.000Z");
  assert.equal(at("2027-03-14T07:00:00.000Z", "America/New_York", "02:30"), "2027-03-13T07:30:00.000Z", "before it comes the day before's 02:30 (EST)");
  // Brussels, 28 March 2027 (clocks go forward at 01:00 UTC): 02:30 becomes 03:30 (01:30 UTC).
  assert.equal(at("2027-03-28T12:00:00.000Z", "Europe/Brussels", "02:30"), "2027-03-28T01:30:00.000Z");
  // Times either side of the gap are what they say.
  assert.equal(at("2027-03-14T12:00:00.000Z", "America/New_York", "03:30"), "2027-03-14T07:30:00.000Z");
  assert.equal(at("2027-03-14T12:00:00.000Z", "America/New_York", "01:30"), "2027-03-14T06:30:00.000Z");
  // New York, 1 November 2026: 01:30 happens twice (05:30 and 06:30 UTC); the first is used.
  assert.equal(at("2026-11-01T12:00:00.000Z", "America/New_York", "01:30"), "2026-11-01T05:30:00.000Z");
  // An ordinary day, and a zone without daylight saving.
  assert.equal(at("2026-07-10T12:00:00.000Z", "America/New_York", "08:00"), "2026-07-10T12:00:00.000Z");
  assert.equal(at("2026-07-10T12:00:00.000Z", "Asia/Kolkata", "08:00"), "2026-07-10T02:30:00.000Z");
});

test("a weekly digest is made once, on or after its day", (t) => {
  const { app, p, cleanup } = setup();
  t.after(cleanup);
  const src = makeSource(app, p, "S", "feed/1");
  setPreferences(app, p.accountId, { timezone: "UTC", notifications: { frequency: "weekly", digestDay: 1, digestTime: "08:00" } });
  app.db.run("INSERT INTO notification_state (account_id, window_end) VALUES (?, ?) ON CONFLICT(account_id) DO UPDATE SET window_end = excluded.window_end", p.accountId, "2026-10-29T00:00:00.000Z");
  addItem(app, p, src, { discoveredAt: "2026-11-01T10:00:00.000Z" });
  assert.equal(runDigest(app, p.accountId, new Date("2026-11-01T12:00:00.000Z")), false, "Sunday: Monday has not come");
  assert.equal(runDigest(app, p.accountId, new Date("2026-11-05T12:00:00.000Z")), true, "Thursday: Monday's digest, late, still comes");
  assert.equal(notes(app)[0]!.title, notifications.digestTitle("weekly", 1, notifications.yourOtherSources));
  assert.equal(runDigest(app, p.accountId, new Date("2026-11-06T12:00:00.000Z")), false);
});

test("a digest goes by email too, to a confirmed address, unless the person turns that off; it teases new titles, never a private source's", async (t) => {
  const { app, p, cleanup } = setup({ PURSS_SMTP_HOST: "smtp.example.org", PURSS_MAIL_FROM: "PURSS <ws@example.org>", PURSS_PUBLIC_ORIGIN: "https://ws.example.org" });
  t.after(async () => { await settleMail(app); cleanup(); });
  const sent: Message[] = [];
  useTransport(app, { send: async (m) => { sent.push(m); }, verify: async () => undefined });
  const open = makeSource(app, p, "Open", "feed/1");
  const secret = makeSource(app, p, "Secret", "feed/2", { isPrivate: true });
  createCollection(app, p, { name: "Reading", emoji: null, mode: "sources", sourceIds: [open, secret], query: null, view: "list" });
  setPreferences(app, p.accountId, { timezone: "UTC", notifications: { digestDay: 1, digestTime: "08:00" } });
  assert.equal(getPreferences(app, p.accountId).notifications.frequency, "weekly", "weekly is the default");
  const week = async (n: number, monday: string) => {
    addItem(app, p, open, { title: `Open post ${n}`, discoveredAt: `${monday}T06:00:00.000Z` });
    addItem(app, p, secret, { title: `Patron post ${n}`, discoveredAt: `${monday}T06:00:00.000Z` });
    app.db.run("INSERT INTO notification_state (account_id, window_end) VALUES (?, ?) ON CONFLICT(account_id) DO UPDATE SET window_end = excluded.window_end", p.accountId, `${monday}T00:00:00.000Z`);
    assert.equal(runDigest(app, p.accountId, new Date(`${monday}T08:05:00.000Z`)), true);
    await settleMail(app);
  };

  // No address, then an unconfirmed one: the bell only.
  await week(1, "2026-10-12");
  app.db.run("UPDATE accounts SET email = 'me@example.org', email_verified_at = NULL WHERE id = ?", p.accountId);
  await week(2, "2026-10-19");
  assert.equal(sent.length, 0, "no confirmed address, no email");

  // Confirmed: on by default. The email teases the newest titles with links to them, even with titles off in notifications
  // (the bell's copy still leaves them out); a private source's never.
  app.db.run("UPDATE accounts SET email_verified_at = ? WHERE id = ?", nowIso(), p.accountId);
  await week(3, "2026-10-26");
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.to, "me@example.org");
  assert.equal(sent[0]!.subject, notifications.digestTitle("weekly", 2, notifications.collections(1)));
  assert.match(sent[0]!.text, /^Reading: 2 new$/m);
  assert.ok(sent[0]!.text.split("\n").includes("https://ws.example.org/app/"), "the link to Home is a line of its own");
  assert.ok(sent[0]!.text.split("\n").includes("https://ws.example.org/app/?dialog=notifications"), "and so is the link to the setting that stops them");
  const openId = app.db.get<{ id: string }>("SELECT id FROM items WHERE title = 'Open post 3'")!.id;
  assert.ok(sent[0]!.text.split("\n").includes(`- Open post 3 (Open · ${notifications.hoursAgo(2)})`));
  assert.ok(sent[0]!.text.split("\n").includes(`  https://ws.example.org/app/i/${app.db.get<{ number: number }>("SELECT number FROM items WHERE id = ?", openId)!.number}`), "each teaser links to its item");
  assert.match(sent[0]!.html, /Open post 3/);
  assert.ok(sent[0]!.html.includes(mailTemplates.digestMoreIn(1, "Reading")), "the private item is counted, not shown");
  assert.ok(!/Patron/.test(sent[0]!.text) && !/Patron/.test(sent[0]!.html), "a private source's titles never go by email");
  assert.ok(!/post/.test(notes(app).at(-1)!.body ?? ""), "the bell's digest has no titles while titles are off");

  // Titles on: the bell gets titles too, a private source's as well; the email is the same.
  setPreferences(app, p.accountId, { notifications: { previews: true } });
  await week(4, "2026-11-02");
  assert.equal(sent.length, 2);
  assert.match(sent[1]!.text, /Open post 4/);
  assert.match(notes(app).at(-1)!.body ?? "", /Open post 4/);
  assert.ok(!/Patron/.test(sent[1]!.text) && !/Patron/.test(sent[1]!.html), "a private source's titles still never go by email");
  assert.match(notes(app).at(-1)!.body ?? "", /Patron post 4/, "the bell shows them");

  // Turned off: the bell keeps getting it, email stops.
  setPreferences(app, p.accountId, { notifications: { emailDigest: false } });
  await week(5, "2026-11-09");
  assert.equal(sent.length, 2);
  assert.equal(notes(app).length, 5, "every digest is in the bell");
  assert.equal(app.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM mail_log WHERE kind = 'digest'")!.n, 2);
});

test("switching digest frequency starts from now; Never doesn't hide other unseen notices", (t) => {
  const { app, p, cleanup } = setup();
  t.after(cleanup);
  const src = makeSource(app, p, "S", "feed/1");
  addItem(app, p, src, { discoveredAt: ago(2 * DAY) });
  setPreferences(app, p.accountId, { notifications: { frequency: "daily" } });
  const end = app.db.get<{ w: string }>("SELECT window_end AS w FROM notification_state")!.w;
  assert.ok(Date.now() - Date.parse(end) < 5000, "nothing from before the switch is sent");
  app.db.run("INSERT INTO notifications (id, account_id, kind, title, dedup_key, created_at) VALUES ('n1', ?, 'arrivals', 'x', 'k', ?)", p.accountId, nowIso());
  assert.equal(unseenCount(app, p.accountId), 1);
  setPreferences(app, p.accountId, { notifications: { frequency: "off" } });
  assert.equal(unseenCount(app, p.accountId), 1, "a frequency choice doesn't hide an existing notification");
  assert.equal(listNotifications(app, p).length, 1, "what is already there can still be read");
});

test("notification preferences are validated, and changing one include switch keeps the others", (t) => {
  assert.equal(preferencesPatchSchema.safeParse({ newDays: 366 }).success, false);
  assert.equal(preferencesPatchSchema.safeParse({ notifications: { digestTime: "25:00" } }).success, false);
  assert.equal(preferencesPatchSchema.safeParse({ notifications: { digestDay: 7 } }).success, false);
  assert.equal(preferencesPatchSchema.safeParse({ notifications: { include: { newItems: ["col_a"] } } }).success, true);
  const { app, p, cleanup } = setup();
  t.after(cleanup);
  setPreferences(app, p.accountId, { notifications: { frequency: "daily", include: { problems: false } } });
  const after: Preferences["notifications"] = getPreferences(app, p.accountId).notifications;
  assert.deepEqual(after.include, { newItems: "all", problems: false, reminders: true, onThisDay: false, captures: true, sent: true });
});

test("a digest is made once: its window moves with it in one transaction, and pruning cannot make it come again", (t) => {
  const { app, p, cleanup } = setup();
  t.after(cleanup);
  const src = makeSource(app, p, "S", "feed/1");
  createCollection(app, p, { name: "All", emoji: null, mode: "sources", sourceIds: [src], query: null, view: "list" });
  setPreferences(app, p.accountId, { timezone: "UTC", notifications: { frequency: "daily", digestTime: "08:00" } });
  app.db.run("INSERT INTO notification_state (account_id, window_end) VALUES (?, ?) ON CONFLICT(account_id) DO UPDATE SET window_end = excluded.window_end", p.accountId, "2026-11-03T08:00:00.000Z");
  addItem(app, p, src, { discoveredAt: "2026-11-04T10:00:00.000Z" });
  const windowEnd = () => app.db.get<{ w: string }>("SELECT window_end AS w FROM notification_state")!.w;
  const due = new Date("2026-11-05T08:05:00.000Z");

  // If recording the notification fails, the window has not moved and nothing was made.
  app.db.exec("CREATE TRIGGER digest_fails BEFORE INSERT ON notifications WHEN NEW.dedup_key LIKE 'digest:%' BEGIN SELECT RAISE(ABORT, 'disk full'); END");
  assert.throws(() => runDigest(app, p.accountId, due), /disk full/);
  assert.equal(windowEnd(), "2026-11-03T08:00:00.000Z", "the window did not move");
  assert.equal(notes(app).length, 0);
  app.db.exec("DROP TRIGGER digest_fails");

  assert.equal(runDigest(app, p.accountId, due), true);
  assert.equal(windowEnd(), due.toISOString());
  assert.equal(notes(app).length, 1);

  // Pruned, deleted or restored without it: the window still says it was covered.
  app.db.run("DELETE FROM notifications");
  assert.equal(pruneNotifications(app, p.accountId), 0);
  for (const minutes of [1, 30, 600]) assert.equal(runDigest(app, p.accountId, new Date(due.getTime() + minutes * 60_000)), false);
  assert.equal(notes(app).length, 0, "nothing comes again");
  // Another day's window makes another digest, named for its own window.
  addItem(app, p, src, { discoveredAt: "2026-11-05T12:00:00.000Z" });
  assert.equal(runDigest(app, p.accountId, new Date("2026-11-06T08:05:00.000Z")), true);
  assert.equal(app.db.get<{ k: string }>("SELECT dedup_key AS k FROM notifications")!.k, `digest:daily:${due.toISOString()}`);

  // A digest with nothing New still closes its window, without a notification.
  assert.equal(runDigest(app, p.accountId, new Date("2026-11-07T08:05:00.000Z")), false);
  assert.equal(windowEnd(), "2026-11-07T08:05:00.000Z");
  assert.equal(notes(app).length, 1);
});
