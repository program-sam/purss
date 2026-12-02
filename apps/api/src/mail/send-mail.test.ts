import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parseDocument } from "htmlparser2";
import { server } from "@purss/translations/server";
import type { SendCardContent } from "@purss/domain";
import { loadConfig } from "../config.ts";
import { htmlOf, startSmtpSink, textOf } from "./testing.ts";
import { bootSend, library, person } from "../send-testing.ts";
import { sentCardMail } from "./templates.ts";
import { sendableLink } from "../services/send-targets.ts";
import { breakLinks, cleanText, containsWebAddress, parseAddress } from "../services/send-text.ts";
import { nowIso } from "../http.ts";

const t = server.send.mail;
/** The app icon, as the email carries it: the PNG that ships with the API. */
const BRAND_PNG = readFileSync(new URL("../services/news-icon.png", import.meta.url)).toString("base64");
/** The Content-IDs of one send's pictures: made from its own id and the installation's host, so no two messages share one. */
const cidsOf = (sendId: string, host = "purss.example.org") => ({ brand: `brand.${sendId}@${host}`, source: `source.${sendId}@${host}` });
/** What a Content-ID must be to be a valid message identifier: dot-atom id-left, @, dot-atom id-right. */
const cidsOfSent = (m: { messageId?: string }) => {
  const id = /^<send-(snd_[0-9a-z]{26})@(.+)>$/.exec(m.messageId!)!;
  return cidsOf(id[1]!, id[2]!);
};
const MSG_ID = /^<[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+)*@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*>$/;
const TEXTY = "\u202E\u202D\u2066\u200B\u200E\u0007\u0000\u2028";
const BIDI = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/;

/** Every attribute value and tag of an HTML document. */
function walk(html: string): { tags: Map<string, number>; attrs: { tag: string; name: string; value: string }[]; text: string } {
  const tags = new Map<string, number>();
  const attrs: { tag: string; name: string; value: string }[] = [];
  let text = "";
  const visit = (n: any) => {
    if (n.type === "tag" || n.type === "script" || n.type === "style") {
      tags.set(n.name, (tags.get(n.name) ?? 0) + 1);
      for (const [name, value] of Object.entries<string>(n.attribs ?? {})) attrs.push({ tag: n.name, name, value });
    } else if (n.type === "text") text += n.data;
    for (const c of n.children ?? []) visit(c);
  };
  visit(parseDocument(html));
  return { tags, attrs, text };
}

const card = (over: Partial<SendCardContent> = {}): SendCardContent => ({
  kind: "item", title: "Tidal flats", summary: "How sediment moves.", itemKind: "article", url: "https://example.org/post/1", host: "example.org",
  source: { title: "Sediment Letters", hue: 210, initials: "SL" }, followAddress: "https://example.org/feed.xml", publishedAt: null, ...over,
});
const base = { sendId: "snd_x", home: null, origin: "https://purss.example.org", token: "T".repeat(43), optOutToken: "OPTOUT.token", reportToken: "REPORT.token", sender: { name: "Ada", address: "ada@example.org" }, note: null, iconPngBase64: null, oneClick: false, messageId: "<send-snd_x@purss.example.org>" };

test("third-party text is cleaned, escaped and broken so it can't be a link, in both parts of the email", () => {
  const evil = `<script>alert(1)</script> ${TEXTY} gnp.exe https://evil.example/login www.evil.example evil.example mailto:x@evil.example javascript:alert(1)`;
  const clean = (text: string, max = 300) => cleanText(text, max);
  const m = sentCardMail("ben@example.org", {
    ...base, card: card({ title: clean(evil, 200), summary: clean(evil, 280), source: { title: clean(evil, 120), hue: 10, initials: "EV" }, host: "evil.example" }),
    sender: { name: clean(evil, 80), address: "ada@example.org" }, note: clean(evil, 280),
  });
  assert.equal(m.subject, t.subject);
  for (const [name, part] of [["text", m.text], ["html", m.html]] as const) {
    assert.ok(!BIDI.test(part), `${name}: no direction characters`);
    assert.ok(!/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(part.replace(/\r/g, "")), `${name}: no control characters`);
    for (const forbidden of ["https://evil.example", "http://evil.example", "www.evil.example", "evil.example", "mailto:x@evil.example", "javascript:alert"]) {
      assert.ok(!part.replace(/\u200B/g, "\u0001").includes(forbidden), `${name}: ${forbidden} can't be read as an address`);
    }
    assert.ok(part.replace(/\u200B/g, "").includes("evil.example"), `${name}: the words are still there`);
  }
  assert.ok(!m.html.includes("<script>"), "markup is escaped");
  assert.ok(m.html.includes("&lt;script&gt;"));
  // The only links are the two buttons, the source's follow page, and the opt-out and report pages.
  const { attrs, tags } = walk(m.html);
  const hrefs = attrs.filter((a) => a.name === "href").map((a) => a.value).sort();
  assert.deepEqual(hrefs, [
    "https://example.org/post/1", "https://purss.example.org/app/sent#" + "T".repeat(43), "https://purss.example.org/follow?url=" + encodeURIComponent("https://example.org/feed.xml"),
    "https://purss.example.org/send/optout/OPTOUT.token", "https://purss.example.org/send/report/REPORT.token",
  ].sort());
  assert.ok(![...tags.keys()].some((n) => ["script", "iframe", "form", "object", "embed", "link", "style", "video"].includes(n)));
  assert.deepEqual(attrs.filter((a) => /^(src|srcset|background|poster)$/.test(a.name)).map((a) => a.value), [`cid:${cidsOf("snd_x").brand}`], "no picture or resource is loaded from anywhere: the only picture is the app icon the message carries");
  // The text part is complete and its links stand alone.
  for (const need of [t.from, "ada@example.org", base.token, "https://example.org/post/1", "https://purss.example.org/send/optout/OPTOUT.token", "https://purss.example.org/send/report/REPORT.token"]) assert.ok(m.text.includes(need), `the text part holds ${need}`);
  for (const line of m.text.split("\n").filter((l) => /^https:\/\//.test(l))) assert.ok(!/\s/.test(line), "a link stands alone on its line");
});

test("the footer is one line, \"Sent with PURSS · Stop these emails · Report\", the last two being the opt-out and report links; no sentence about replying, why it came or that it is unchecked", () => {
  const m = sentCardMail("ben@example.org", { ...base, card: card(), note: "You will like this" });
  const { text } = walk(m.html);
  const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
  assert.equal(lines.at(-1), "Sent with PURSS · Stop these emails · Report", "the HTML ends with exactly the footer");
  const links = walk(m.html).attrs.filter((a) => a.tag === "a" && a.value.includes("/send/"));
  assert.deepEqual(links.map((a) => a.value), ["https://purss.example.org/send/optout/OPTOUT.token", "https://purss.example.org/send/report/REPORT.token"]);
  const foot = parseDocument(m.html);
  const anchors: string[] = [];
  const visit = (n: any) => { if (n.name === "a" && /\/send\//.test(n.attribs?.href ?? "")) anchors.push(n.children.map((c: any) => c.data).join("")); for (const c of n.children ?? []) visit(c); };
  visit(foot);
  assert.deepEqual(anchors, ["Stop these emails", "Report"], "only these two words are the links");
  for (const [name, part] of [["text", m.text], ["html", text]] as const) {
    for (const gone of ["Reply to this email", "chose to send you this", "mailing list", "didn't check it", "think before you forward", "Don't want emails like this", "Something wrong with it"]) assert.ok(!part.includes(gone), `${name}: no "${gone}"`);
  }
  assert.ok(m.text.includes("Sent with PURSS") && m.text.includes("Stop these emails:\nhttps://purss.example.org/send/optout/OPTOUT.token") && m.text.includes("Report:\nhttps://purss.example.org/send/report/REPORT.token"));
  assert.ok(!m.text.includes("Their note") && m.text.includes(t.from) && m.text.includes("You will like this"), "the From line and the note stay");
  assert.equal(m.html.match(/padding:12px 8px/g)?.length, 2, "the two buttons stay");
});

test("the email: a fixed subject, two equal buttons, the host beside Open original, Reply-To the sender, nothing remote", async (t0) => {
  const b = await bootSend();
  t0.after(b.close);
  const ada = person(b.app, { name: "Ada" });
  const lib = library(b.app, ada, { title: "Sediment Letters", feed: "https://example.org/letters.xml" });
  await b.send(ada, { targetId: lib.itemIds[0]!, address: "ben@example.org", note: "You will like this" });
  await b.flush();
  const m = b.box.sent[0]!;
  assert.equal(m.subject, t.subject);
  for (const word of ["Ada", "Tidal", "Sediment"]) assert.ok(!m.subject.includes(word), "no word of the subject comes from the sender or the publisher");
  assert.equal(m.from, "PURSS <purss@example.org>");
  assert.equal(m.replyTo, ada.email, "replies go to the sender's confirmed address");
  assert.match(m.messageId!, /^<send-snd_[0-9a-z]{26}@purss\.example\.org>$/);
  assert.deepEqual(m.headers, {}, "no List-Unsubscribe headers unless the administrator turned them on");
  assert.ok(m.text.includes(t.opens(breakLinks("example.org"))) && m.html.includes(t.opens(breakLinks("example.org"))), "the host the original opens is shown beside it (broken, so it is no link)");
  assert.ok(m.text.includes("You will like this") && m.text.includes("Ada") && m.text.includes(ada.email));
  const { attrs } = walk(m.html);
  const buttons = attrs.filter((a) => a.tag === "a" && a.name === "style" && /padding:12px 8px/.test(a.value));
  assert.equal(buttons.length, 2, "two buttons");
  assert.deepEqual(buttons.map((a) => /display:block;box-sizing:border-box;padding:12px 8px;border-radius:8px;border:2px solid/.test(a.value)), [true, true], "the same size and shape");
  assert.ok(m.html.includes(t.openInApp("PURSS")) && m.html.includes(t.openOriginal));
  assert.deepEqual(attrs.filter((a) => a.name === "src" || a.name === "srcset").map((a) => a.value), [`cid:${cidsOfSent(m).brand}`], "no image is fetched from anywhere: only the app icon, carried by the message");
  assert.ok(!/https?:\/\/[^"' <]*\.(png|jpe?g|gif|webp|svg)/i.test(m.html));
  assert.deepEqual(m.attachments, [{ cid: cidsOfSent(m).brand, contentType: "image/png", contentBase64: BRAND_PNG }], "no source icon was stored: coloured initials, and the app icon is the only attachment");
  assert.ok(m.html.includes(">SL<"));
});

test("PURSS_SEND_FROM sets the sender; List-Unsubscribe is sent only when the administrator says DKIM covers it and the address is https", async (t0) => {
  const on = await bootSend({ PURSS_SEND_FROM: "PURSS Send <send@example.org>", PURSS_SEND_ONE_CLICK: "1" });
  t0.after(on.close);
  const ada = person(on.app, { name: "Ada" });
  await on.send(ada, { targetId: library(on.app, ada).itemIds[0]!, address: "ben@example.org" });
  await on.flush();
  const m = on.box.sent[0]!;
  assert.equal(m.from, "PURSS Send <send@example.org>");
  assert.match(m.headers!["List-Unsubscribe"]!, /^<https:\/\/purss\.example\.org\/send\/optout\/[\w.-]+>$/);
  assert.equal(m.headers!["List-Unsubscribe-Post"], "List-Unsubscribe=One-Click");

  const plain = await bootSend({ PURSS_SEND_ONE_CLICK: "1", PURSS_PUBLIC_ORIGIN: "http://purss.example.org" });
  t0.after(plain.close);
  const bo = person(plain.app);
  await plain.send(bo, { targetId: library(plain.app, bo).itemIds[0]!, address: "ben@example.org" });
  await plain.flush();
  assert.deepEqual(plain.box.sent[0]!.headers, {}, "an address that isn't https gets none");
  const load = (env: Record<string, string>) => loadConfig({ PURSS_DATA_DIR: "/tmp/x", ...env });
  assert.throws(() => load({ PURSS_SEND_ONE_CLICK: "yes" }), /PURSS_SEND_ONE_CLICK/);
  assert.throws(() => load({ PURSS_SEND: "maybe" }), /PURSS_SEND/);
  assert.throws(() => load({ PURSS_SEND_CEILING: "-1" }), /PURSS_SEND_CEILING/);
  assert.deepEqual(load({}).send, { enabled: true, originProblem: false, from: null, oneClick: false, dailyLimit: 100, newAddressLimit: 25, perAddressLimit: 3, ceiling: 1000 });
  assert.equal(load({ PURSS_SEND: "off" }).send.enabled, false);
  assert.equal(load({ PURSS_SEND: "", PURSS_SEND_FROM: "", PURSS_SEND_ONE_CLICK: "", PURSS_SEND_CEILING: "" }).send.enabled, true, "Compose passes unset variables as empty strings");
});

test("a source's icon, when it has a PNG stored, travels inside the message by CID; without one the message shows coloured initials", async (t0) => {
  const b = await bootSend();
  t0.after(b.close);
  const hasPng = b.app.db.all<{ name: string }>("SELECT name FROM pragma_table_info('source_icons')").some((c) => c.name === "png");
  const ada = person(b.app, { name: "Ada" });
  const lib = library(b.app, ada);
  if (!hasPng) {
    await b.send(ada, { targetId: lib.itemIds[0]!, address: "ben@example.org" });
    await b.flush();
    assert.deepEqual(b.box.sent[0]!.attachments!.map((a) => a.cid), [cidsOfSent(b.box.sent[0]!).brand], "no PNG column: no source image, and nothing breaks");
    return;
  }
  const png = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
  b.app.db.run("INSERT INTO source_icons (source_id, account_id, bytes, digest, found_url, png, updated_at) VALUES (?, ?, x'52494646', 'd', 'https://example.org/i.png', ?, ?)", lib.sourceId, ada.accountId, png, nowIso());
  await b.send(ada, { targetId: lib.itemIds[0]!, address: "ben@example.org" });
  await b.flush();
  const m = b.box.sent[0]!;
  const cids = cidsOfSent(m);
  assert.deepEqual(m.attachments, [{ cid: cids.brand, contentType: "image/png", contentBase64: BRAND_PNG }, { cid: cids.source, contentType: "image/png", contentBase64: png.toString("base64") }]);
  const { attrs } = walk(m.html);
  assert.deepEqual(attrs.filter((a) => a.tag === "img").map((a) => a.value).filter((v) => v.startsWith("cid:") || v.startsWith("http")), [`cid:${cids.brand}`, `cid:${cids.source}`], "the only pictures are the message's own");
  // Another account's icon is never read.
  const other = person(b.app, { name: "Other" });
  const theirs = library(b.app, other);
  b.app.db.run("UPDATE source_icons SET account_id = ? WHERE source_id = ?", other.accountId, lib.sourceId);
  await b.send(ada, { targetId: lib.itemIds[1]!, address: "cy@example.org" });
  await b.flush();
  assert.deepEqual(b.box.sent.at(-1)!.attachments!.map((a) => a.cid), [cidsOfSent(b.box.sent.at(-1)!).brand], "another account's icon is not in it");
  void theirs;
});

test("what is neutralised: web addresses in free text are refused in notes and broken in every other string", () => {
  assert.equal(containsWebAddress("see https://example.org/x"), true);
  assert.equal(containsWebAddress("example.org"), true);
  assert.equal(containsWebAddress("ｗｗｗ．ｅｘａｍｐｌｅ．ｃｏｍ"), true);
  assert.equal(containsWebAddress("Lovely read, thanks! Part 2."), false);
  assert.equal(breakLinks("Notes on example.com's design").replace(/\u200B/g, ""), "Notes on example.com's design");
  assert.notEqual(breakLinks("Notes on example.com's design"), "Notes on example.com's design");
  assert.equal(breakLinks("Tidal flats and sediment"), "Tidal flats and sediment");
  assert.equal(cleanText(`  a\u202Eb\r\nc\u0000d  `, 20), "ab c d");
  assert.equal(cleanText("x".repeat(50), 10).length, 10);
  assert.equal(cleanText("به\u200Cنام", 10), "به\u200Cنام", "the zero-width non-joiner Persian needs stays");
  assert.equal(parseAddress(" Ben@Example.org "), "Ben@Example.org");
  for (const bad of ["a@b", "@example.org", "a b@example.org", "a@@example.org", "a..b@example.org", "a@example.org.", "a@-example.org", "a@exa\nmple.org", "a@exa mple.org"]) assert.equal(parseAddress(bad), null, bad);
  assert.equal(sendableLink("https://example.org/a#key=1"), "https://example.org/a");
  assert.equal(sendableLink("https://example.org:8443/a"), "https://example.org:8443/a");
  assert.equal(sendableLink("https://example.org:6379/a"), null);
});

test("through a real mail exchange: the headers, both parts and the inline icon as the mail server receives them", async (t0) => {
  const sink = await startSmtpSink();
  t0.after(sink.close);
  const b = await bootSend({ PURSS_SMTP_HOST: "127.0.0.1", PURSS_SMTP_PORT: String(sink.port), PURSS_SMTP_SECURITY: "none", PURSS_SEND_ONE_CLICK: "1", PURSS_SEND_FROM: "PURSS Send <send@example.org>" }, { transport: "none" });
  t0.after(b.close);
  const ada = person(b.app, { name: "Ada \u202Egnp.exe" });
  const lib = library(b.app, ada, { title: "Evil www.evil.example" });
  b.app.db.run("UPDATE items SET title = ? WHERE id = ?", "<b>Bold</b> https://evil.example/login \u202E", lib.itemIds[0]!);
  const hasPng = b.app.db.all<{ name: string }>("SELECT name FROM pragma_table_info('source_icons')").some((c) => c.name === "png");
  if (hasPng) b.app.db.run("INSERT INTO source_icons (source_id, account_id, bytes, digest, found_url, png, updated_at) VALUES (?, ?, x'52494646', 'd', 'https://example.org/i.png', ?, ?)", lib.sourceId, ada.accountId, Buffer.from("89504e470d0a1a0a0000000d49484452", "hex"), nowIso());
  await b.send(ada, { targetId: lib.itemIds[0]!, address: "ben@example.org", note: "Hi \u202E there" });
  await b.flush();
  assert.equal(sink.received.length, 1);
  const raw = sink.received[0]!;
  const head = raw.data.split("\r\n\r\n")[0]!.replace(/\r\n[ \t]+/g, " ");
  assert.match(head, /^From: "?PURSS Send"? <send@example\.org>$/m);
  assert.match(head, new RegExp(`^Reply-To: ${ada.email.replace(".", "\\.")}$`, "m"));
  assert.match(head, /^Message-ID: <send-snd_[0-9a-z]{26}@purss\.example\.org>$/m);
  assert.match(head, /^Subject: Something was sent to you with PURSS$/m);
  assert.match(head, /^List-Unsubscribe: <https:\/\/purss\.example\.org\/send\/optout\/[\w.-]+>$/m);
  assert.match(head, /^List-Unsubscribe-Post: List-Unsubscribe=One-Click$/m);
  assert.ok(!/^Bcc:|^Cc:/mi.test(head));
  const text = textOf(raw);
  const html = htmlOf(raw);
  for (const [name, part] of [["text", text], ["html", html]] as const) {
    assert.ok(!BIDI.test(part), `${name}: no direction characters`);
    assert.ok(!part.includes("https://evil.example"), `${name}: the title's address is no address`);
  }
  assert.ok(!html.includes("<b>Bold</b>") && html.includes("&lt;b&gt;Bold&lt;/b&gt;"), "markup in a title is escaped in the HTML part");
  assert.ok(text.includes("https://purss.example.org/app/sent#") && html.includes("https://purss.example.org/app/sent#"));
  if (hasPng) {
    assert.match(raw.data, new RegExp(`Content-ID: <${cidsOfSent({ messageId: /^Message-ID: (.*)$/m.exec(head)![1] }).source.replace(/[.]/g, "\\.")}>`, "i"), "the icon is part of the message, under its own Content-ID");
    assert.match(raw.data, /multipart\/related/i);
  } else assert.ok(!/Content-ID:/i.test(raw.data));
});

test("the header carries the app icon, about 28 px, left of PURSS, as an inline picture of the message's own; the text part has no picture", () => {
  const m = sentCardMail("ben@example.org", { ...base, card: card() });
  const { brand } = cidsOf("snd_x");
  assert.deepEqual(m.attachments, [{ cid: brand, contentType: "image/png", contentBase64: BRAND_PNG }], "the app icon travels in the message");
  const { attrs } = walk(m.html);
  const img = attrs.filter((a) => a.tag === "img" && a.name === "src" && a.value === `cid:${brand}`);
  assert.equal(img.length, 1);
  assert.ok(m.html.includes(`<img src="cid:${brand}" width="28" height="28"`) && /<img [^>]*>\s*<span[^>]*>PURSS<\/span>/.test(m.html), "28 px, directly left of the word PURSS in the header bar");
  assert.ok(m.html.indexOf(`cid:${brand}`) < m.html.indexOf(">PURSS</span>"));
  assert.ok(!m.text.includes("cid:") && !m.text.includes("brand."), "the text part is unchanged by it");
});

test("on a hosted installation PURSS in the footer links to the product website, and the text part gives the website on its own line; self-hosted, both are plain", () => {
  const hosted = sentCardMail("ben@example.org", { ...base, card: card(), home: "https://purss.app/" });
  const { attrs, text } = walk(hosted.html);
  assert.ok(attrs.some((a) => a.tag === "a" && a.name === "href" && a.value === "https://purss.app/"), "PURSS links to the website");
  assert.match(hosted.html, /Sent with <a href="https:\/\/purss\.app\/"[^>]*>PURSS<\/a> · <a href="[^"]*\/send\/optout\/[^"]*"[^>]*>Stop these emails<\/a> · <a [^>]*>Report<\/a>/);
  assert.equal(text.split("\n").map((l) => l.trim()).filter(Boolean).at(-1), "Sent with PURSS · Stop these emails · Report", "the footer reads the same");
  assert.ok(hosted.text.replace(/\r\n/g, "\n").includes("Sent with PURSS\nhttps://purss.app/\n\nStop these emails:\n"), "the website on its own line after Sent with PURSS");
  assert.equal(hosted.text.split("\n").filter((l) => l.trim() === "https://purss.app/").length, 1);

  const self = sentCardMail("ben@example.org", { ...base, card: card(), home: null });
  assert.ok(!walk(self.html).attrs.some((a) => a.tag === "a" && a.value.includes("purss.app")), "no website link where there is none");
  assert.match(self.html, /Sent with PURSS · <a /, "PURSS is plain text");
  assert.ok(self.text.replace(/\r\n/g, "\n").includes("Sent with PURSS\n\nStop these emails:\n"), "and the text part has no extra line");
});

test("a send made on a hosted installation links PURSS in the footer to its website; self-hosted, the footer has no website", async (t0) => {
  for (const [mode, linked] of [["hosted", true], ["self", false]] as const) {
    const b = await bootSend({ PURSS_MODE: mode });
    t0.after(b.close);
    const ada = person(b.app, { name: "Ada" });
    await b.send(ada, { targetId: library(b.app, ada).itemIds[0]!, address: "ben@example.org" });
    await b.flush();
    const m = b.box.sent[0]!;
    assert.equal(m.html.includes('<a href="https://purss.example.org/"'), linked, mode);
    assert.equal(m.text.replace(/\r\n/g, "\n").includes("Sent with PURSS\nhttps://purss.example.org/\n"), linked, mode);
  }
});

/** The leaf parts of a MIME message as a mail server receives it: each part's headers (unfolded, names lower-cased) and its body, multiparts opened recursively. */
function mimeParts(raw: string): { headers: Record<string, string>; body: string }[] {
  const cut = raw.indexOf("\r\n\r\n");
  const headers: Record<string, string> = {};
  for (const line of raw.slice(0, cut).replace(/\r\n[ \t]+/g, " ").split("\r\n")) { const i = line.indexOf(":"); if (i > 0) headers[line.slice(0, i).toLowerCase()] = line.slice(i + 1).trim(); }
  const body = raw.slice(cut + 4);
  const boundary = /^multipart\/[^;]+;[^]*boundary="?([^";]+)"?/i.exec(headers["content-type"] ?? "")?.[1];
  if (!boundary) return [{ headers, body }];
  return body.split(`--${boundary}`).slice(1).filter((p) => !p.startsWith("--")).flatMap((p) => mimeParts(p.replace(/^\r\n/, "").replace(/\r\n$/, "")));
}

test("on the wire, each inline picture has its own Content-ID, a valid message identifier of the message's own, and the HTML points at exactly those with cid:", async (t0) => {
  const sink = await startSmtpSink();
  t0.after(sink.close);
  const b = await bootSend({ PURSS_SMTP_HOST: "127.0.0.1", PURSS_SMTP_PORT: String(sink.port), PURSS_SMTP_SECURITY: "none" }, { transport: "none" });
  t0.after(b.close);
  const ada = person(b.app, { name: "Ada" });
  const lib = library(b.app, ada);
  const hasPng = b.app.db.all<{ name: string }>("SELECT name FROM pragma_table_info('source_icons')").some((c) => c.name === "png");
  assert.ok(hasPng, "the installation stores source icons as PNG");
  b.app.db.run("INSERT INTO source_icons (source_id, account_id, bytes, digest, found_url, png, updated_at) VALUES (?, ?, x'52494646', 'd', 'https://example.org/i.png', ?, ?)", lib.sourceId, ada.accountId, Buffer.from("89504e470d0a1a0a0000000d49484452", "hex"), nowIso());
  await b.send(ada, { targetId: lib.itemIds[0]!, address: "ben@example.org" });
  await b.send(ada, { targetId: lib.itemIds[1]!, address: "cy@example.org" });
  await b.flush();
  assert.equal(sink.received.length, 2);
  const seen = new Set<string>();
  for (const raw of sink.received) {
    const parts = mimeParts(raw.data);
    const images = parts.filter((p) => /^image\/png/i.test(p.headers["content-type"] ?? ""));
    assert.equal(images.length, 2, "the app icon and the source's icon");
    const ids = images.map((p) => p.headers["content-id"]!);
    for (const id of ids) assert.match(id, MSG_ID, `${id} is a message identifier: a left side, @, a right side`);
    const sendId = /^<send-(snd_[0-9a-z]{26})@/.exec(parts[0]!.headers["message-id"] ?? raw.data.match(/^Message-ID: (.*)$/m)![1]!)![1]!;
    assert.deepEqual([...ids].sort(), [`<${cidsOf(sendId).brand}>`, `<${cidsOf(sendId).source}>`].sort(), "made from this send's own id and the installation's host");
    const html = htmlOf(raw);
    const referenced = [...html.matchAll(/src="cid:([^"]+)"/g)].map((m) => `<${m[1]}>`);
    assert.deepEqual(referenced.sort(), [...ids].sort(), "every picture the HTML refers to is carried, and every picture carried is referred to, by the same identifier");
    for (const id of ids) { assert.ok(!seen.has(id), `${id} was used by no other message or part`); seen.add(id); }
    for (const p of images) assert.match(p.headers["content-disposition"] ?? "", /^inline/i);
  }
  assert.equal(seen.size, 4, "two messages, two pictures each, four identifiers");
});
