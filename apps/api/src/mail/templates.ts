import { readFileSync } from "node:fs";
import type { SendCardContent } from "@purss/domain";
import type { Message } from "./mailer.ts";
import { breakLinks } from "../services/send-text.ts";
import { server } from "@purss/translations/server";

/*
 * The messages, in the product's plain language: plain text plus a simple HTML version with the
 * same words. Account mail holds nothing a person typed except the recipient's own address, for a reminder the
 * person asked for, what they wrote on it, and in a digest, their collections' names and the titles of new items. Every link stands alone on
 * its own line, so no full stop or word can end up glued to its address.
 *
 * `sentCardMail` (Send) is the exception, and says so: it carries words that neither the recipient nor PURSS chose. They are the
 * sender's name, the sender's confirmed address, the sender's optional note, and the public title, summary, source name and
 * address of what was sent. Every one of them is cleaned when it is stored (control and direction characters removed, length
 * bounded: services/send-text.ts), escaped here, and, in both parts, broken wherever it reads as a web address, so no mail
 * program makes a link of it. The only links are the two buttons, the source's follow link and the opt-out and report links, all
 * built here from addresses PURSS or the public-address check produced. The subject is fixed.
 */

const NAME = "PURSS";

function escape(text: string): string {
  return text.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

/** A paragraph of words, or a link that stands alone (`label` is what the HTML version shows on its button). */
type Part = string | { href: string; label: string };

/*
 * The HTML version is a table layout with inline styles, the form mail programs render alike
 * (Gmail, Outlook and Apple Mail drop <style> blocks and most modern CSS). It loads nothing remote, so it tells
 * no one it was opened. Send's email carries two pictures, both parts of the message itself (`cid:` images, each under a Content-ID of its own):
 * the app icon in the header, always, and the item's source's icon beside the title, when this PURSS has stored one. Without the source icon
 * the card shows coloured initials, and the message looks the same with images blocked.
 */
const BRAND = "#1260ba";
const INK = "#1d2733";
const MUTED = "#5b6878";
const FONT = "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";

function paragraph(text: string): string {
  return `<p style="margin:0 0 16px;font-size:16px;line-height:1.55;color:${INK}">${escape(text)}</p>`;
}

function button(href: string, label: string): string {
  const url = escape(href);
  return `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:4px 0 8px"><tr>`
    + `<td style="border-radius:8px;background:${BRAND}"><a href="${url}" style="display:inline-block;padding:12px 24px;border-radius:8px;font-family:${FONT};font-size:16px;font-weight:600;line-height:1.2;color:#ffffff;text-decoration:none">${escape(label)}</a></td>`
    + `</tr></table>\n<p style="margin:0 0 20px;font-size:13px;line-height:1.5;color:${MUTED};word-break:break-all">${url}</p>`;
}

function compose(to: string, subject: string, parts: Part[]): Message {
  const text = parts.map((p) => (typeof p === "string" ? p : p.href)).join("\n\n") + `\n\n-- \n${NAME}\n`;
  const body = parts.map((p) => (typeof p === "string" ? paragraph(p) : button(p.href, p.label))).join("\n");
  const preview = typeof parts[0] === "string" ? escape(parts[0]) : "";
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"><meta name="supported-color-schemes" content="light"><title>${escape(subject)}</title></head>
<body style="margin:0;padding:0;background:#eaf1fa;font-family:${FONT}">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent">${preview}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#eaf1fa"><tr><td align="center" style="padding:32px 16px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:560px;background:#ffffff;border-radius:14px;border:1px solid #d5e1ef;font-family:${FONT}">
<tr><td style="padding:20px 32px;background:${BRAND};border-radius:13px 13px 0 0"><span style="font-size:20px;font-weight:700;letter-spacing:2px;color:#ffffff">${NAME}</span></td></tr>
<tr><td style="padding:32px 32px 16px">
<h1 style="margin:0 0 20px;font-size:22px;line-height:1.3;font-weight:700;color:${INK}">${escape(subject)}</h1>
${body}
</td></tr>
</table>
<p style="margin:20px 0 0;font-size:12px;line-height:1.5;color:${MUTED};font-family:${FONT}">${server.api.mailTemplates.tagline(NAME)}</p>
</td></tr></table>
</body></html>
`;
  return { to, subject, text, html };
}

function host(origin: string): string {
  try { return new URL(origin).host; } catch { return origin; }
}

export function invitationMail(to: string, opts: { link: string; days: number; origin: string }): Message {
  return compose(to, server.api.mailTemplates.invitationSubject(NAME), [
    server.api.mailTemplates.invitationIntro(NAME, host(opts.origin)),
    server.api.mailTemplates.invitationLead,
    { href: opts.link, label: server.api.mailTemplates.invitationButton },
    server.api.mailTemplates.invitationFooter(opts.days),
  ]);
}

export function signupMail(to: string, opts: { link: string; hours: number; origin: string }): Message {
  return compose(to, server.api.mailTemplates.signupSubject(NAME), [
    server.api.mailTemplates.signupIntro(NAME, host(opts.origin)),
    { href: opts.link, label: server.api.mailTemplates.signupButton },
    server.api.mailTemplates.signupFooter(opts.hours),
  ]);
}

export function accountExistsMail(to: string, opts: { signIn: string; reset: string; origin: string }): Message {
  return compose(to, server.api.mailTemplates.existsSubject(NAME), [
    server.api.mailTemplates.existsIntro(NAME, host(opts.origin)),
    { href: opts.signIn, label: server.api.mailTemplates.existsSignIn },
    server.api.mailTemplates.existsForgot,
    { href: opts.reset, label: server.words.resetYourPassword },
    server.api.mailTemplates.existsIgnore,
  ]);
}

export function verifyMail(to: string, opts: { link: string; hours: number }): Message {
  return compose(to, server.api.mailTemplates.confirmSubject, [
    server.api.mailTemplates.confirmIntro(NAME),
    { href: opts.link, label: server.api.mailTemplates.confirmButton },
    server.api.mailTemplates.confirmFooter(opts.hours),
    server.api.mailTemplates.confirmIgnore,
  ]);
}

export function resetMail(to: string, opts: { link: string; minutes: number }): Message {
  return compose(to, server.words.resetYourPassword, [
    server.api.mailTemplates.resetIntro(NAME),
    { href: opts.link, label: server.api.mailTemplates.resetButton },
    server.api.mailTemplates.resetFooter(opts.minutes),
    server.api.mailTemplates.resetIgnore,
  ]);
}

export function passwordChangedMail(to: string, mode: "self" | "hosted" = "self"): Message {
  return compose(to, server.api.mailTemplates.changedSubject, [
    server.api.mailTemplates.changedIntro(NAME),
    mode === "hosted"
      ? server.api.mailTemplates.changedContactOwner
      : server.api.mailTemplates.changedContactAdministrator,
  ]);
}

export function emailChangedMail(to: string, opts: { masked: string; mode?: "self" | "hosted" }): Message {
  return compose(to, server.api.mailTemplates.emailChangedSubject, [
    server.api.mailTemplates.emailChangedIntro(NAME, opts.masked),
    opts.mode === "hosted"
      ? server.api.mailTemplates.emailChangedContactOwner
      : server.api.mailTemplates.emailChangedContactAdministrator,
  ]);
}

/**
 * The reminders whose day has come. `title` and `note` are null unless the person turned on titles in notifications
 * (the same rule as every notification); the link opens the item in PURSS.
 */
export function reminderMail(to: string, opts: { items: { title: string | null; note: string | null; link: string }[] }): Message {
  const one = opts.items.length === 1;
  const parts: Part[] = [one ? server.api.mailTemplates.reminderIntroOne : server.api.mailTemplates.reminderIntroMany(opts.items.length)];
  for (const item of opts.items) {
    parts.push(item.title ? `${item.title}${item.note ? `: ${item.note}` : ""}` : server.api.mailTemplates.reminderItemFallback);
    parts.push({ href: item.link, label: item.title ? server.api.mailTemplates.reminderOpenWithTitle : server.api.mailTemplates.reminderOpenWithoutTitle });
  }
  parts.push(server.api.mailTemplates.reminderSettingsNote);
  return compose(to, one ? server.api.shared.reminderSubjectOne : server.api.shared.reminderSubjectMany(opts.items.length), parts);
}

/** A digest email: counts per collection and the newest items of each, with links into the app. */
export type DigestMail = {
  subject: string;
  intro: string;
  boxes: { name: string; count: number; link: string; teasers: { title: string; meta: string; link: string }[] }[];
  /** Collections with new items that are not listed. */
  more: number;
  home: string;
  /** Opens Settings → Notifications and New, where the email is turned off. */
  settings: string;
};

/*
 * The digest looks like Home: a sky-tinted page, and per collection a white box with Home's tinted header, its count of new
 * items, and its newest items marked with Home's blue dot. Colours are Home's sky skin in hex (mail programs don't all read
 * hsl()), the font stack is Home's without the web font (nothing remote is loaded), and every box is a table.
 */
const SKY = { top: "#a4ccf9", mid: "#d3e7fd", bg: "#fcfcfd", modTop: "#f7fbff", modBot: "#e5f0fd", modBd: "#d3dfee", line: "#dce3ea", ink: "#131e2a", ink3: "#566371", accent: "#1260ba", accentInk: "#15467f" };
const ROUNDED = "ui-rounded,'SF Pro Rounded','Nunito','Segoe UI',system-ui,-apple-system,Roboto,Helvetica,Arial,sans-serif";

function digestBox(b: DigestMail["boxes"][number]): string {
  const rows = b.teasers.map((t, i) => `<tr><td style="padding:12px 16px;${i ? `border-top:1px solid ${SKY.line};` : ""}">`
    + `<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%"><tr>`
    + `<td width="16" valign="top" style="padding-top:7px"><div style="width:7px;height:7px;border-radius:50%;background:${SKY.accent};font-size:0;line-height:0">&nbsp;</div></td>`
    + `<td><a href="${escape(t.link)}" style="font-size:15px;line-height:1.4;font-weight:700;color:${SKY.ink};text-decoration:none">${escape(t.title)}</a>`
    + `<div style="margin-top:3px;font-size:13px;line-height:1.4;color:${SKY.ink3}">${escape(t.meta)}</div></td>`
    + `</tr></table></td></tr>`).join("");
  const rest = b.count - b.teasers.length;
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 16px;background:#ffffff;border:1px solid ${SKY.modBd};border-radius:12px;border-collapse:separate;overflow:hidden">`
    + `<tr><td style="padding:12px 16px;background:${SKY.modBot};background-image:linear-gradient(${SKY.modTop},${SKY.modBot});border-bottom:1px solid ${SKY.modBd};border-radius:11px 11px 0 0">`
    + `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>`
    + `<td><a href="${escape(b.link)}" style="font-size:16px;font-weight:800;color:${SKY.ink};text-decoration:none">${escape(b.name)}</a></td>`
    + `<td align="right" style="font-size:13px;font-weight:800;color:${SKY.accentInk};white-space:nowrap"><span style="display:inline-block;width:7px;height:7px;border-radius:50%;background:${SKY.accent};margin-right:6px;vertical-align:1px"></span>${server.api.mailTemplates.digestCount(b.count)}</td>`
    + `</tr></table></td></tr>`
    + rows
    + `<tr><td style="padding:10px 16px;border-top:1px solid ${SKY.line}"><a href="${escape(b.link)}" style="font-size:13px;font-weight:700;color:${SKY.accentInk};text-decoration:none">${rest > 0 ? server.api.mailTemplates.digestMoreIn(rest, escape(b.name)) : server.api.mailTemplates.digestOpenBox(escape(b.name))} &rsaquo;</a></td></tr>`
    + `</table>`;
}

/** The daily or weekly digest, built by `digestEmail` in services/notifications.ts. */
export function digestMail(to: string, m: DigestMail): Message {
  const stop = server.api.mailTemplates.digestStop(NAME);
  const text = [
    m.intro,
    ...m.boxes.map((b) => [`${b.name}: ${b.count} new`, ...b.teasers.map((t) => `- ${t.title} (${t.meta})\n  ${t.link}`)].join("\n")),
    ...(m.more > 0 ? [server.api.mailTemplates.digestMoreCollections(m.more)] : []),
    server.api.mailTemplates.digestOpen(NAME, m.home),
    `${stop}\n${m.settings}`,
  ].join("\n\n") + `\n\n-- \n${NAME}\n`;
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"><meta name="supported-color-schemes" content="light"><title>${escape(m.subject)}</title></head>
<body style="margin:0;padding:0;background:${SKY.bg};font-family:${ROUNDED}">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent">${escape(m.intro)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:${SKY.mid};background-image:linear-gradient(${SKY.top},${SKY.mid} 180px,${SKY.bg} 420px)"><tr><td align="center" style="padding:28px 14px 32px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:600px;font-family:${ROUNDED}">
<tr><td style="padding:0 4px 18px"><span style="font-size:18px;font-weight:800;letter-spacing:2px;color:${SKY.accentInk}">${NAME}</span></td></tr>
<tr><td style="padding:0 4px 20px"><h1 style="margin:0 0 6px;font-size:24px;line-height:1.25;font-weight:800;color:${SKY.ink}">${escape(m.subject.replace(/:.*$/, ""))}</h1>
<p style="margin:0;font-size:15px;line-height:1.5;color:${SKY.ink3}">${escape(m.intro)}</p></td></tr>
<tr><td>${m.boxes.map(digestBox).join("\n")}</td></tr>
${m.more > 0 ? `<tr><td style="padding:0 4px 16px;font-size:14px;color:${SKY.ink3}">${server.api.mailTemplates.digestAndMoreHtml(m.more)}</td></tr>` : ""}
<tr><td align="center" style="padding:8px 0 24px"><table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr><td style="border-radius:8px;background:${SKY.accent}"><a href="${escape(m.home)}" style="display:inline-block;padding:12px 26px;border-radius:8px;font-size:16px;font-weight:700;line-height:1.2;color:#ffffff;text-decoration:none">${server.api.mailTemplates.digestOpenButton(NAME)}</a></td></tr></table></td></tr>
<tr><td style="padding:0 4px;font-size:12px;line-height:1.55;color:${SKY.ink3}">${escape(stop)} <a href="${escape(m.settings)}" style="color:${SKY.accentInk};font-weight:700">${server.api.mailTemplates.digestChange}</a></td></tr>
</table>
</td></tr></table>
</body></html>
`;
  return { to, subject: m.subject, text, html };
}

/** What an administrator needs to look into a bridged service that stopped working. Times are UTC ("2026-12-21 14:05 UTC"). */
export type ServiceBrokenMail = {
  service: string;
  /** Which server: its host. */
  host: string;
  since: string;
  checkedAt: string;
  /** What fetches it, in words ("RSS-Bridge (InstagramBridge)"). */
  backend: string;
  stats: { days: number; attempts: number; ok: number; empty: number; failed: number; successPercent: number | null };
  /** The failing sources, longest failing first, at most a few; `more` counts the rest. `page` is the source's public page, when known. */
  sources: { key: string; what: string; outcome: string; since: string; tries: number; lastWorked: string | null; page: string | null }[];
  more: number;
  /** Administration, on Service health. */
  link: string;
};

/** To an administrator: a bridged service stopped working, with what was seen, so the cause can be looked for from the email alone. */
export function serviceBrokenMail(to: string, m: ServiceBrokenMail): Message {
  const w = server.api.mailTemplates;
  const total = m.sources.length + m.more;
  const parts: Part[] = [
    w.serviceBrokenBody(m.service, m.host, m.since),
    w.serviceBrokenBackend(m.backend),
    w.serviceBrokenStats(m.stats.days, m.stats.attempts, m.stats.ok, m.stats.empty, m.stats.failed, m.stats.successPercent === null ? "–" : `${m.stats.successPercent}%`),
  ];
  if (total) parts.push(w.serviceBrokenSources(total));
  for (const s of m.sources) {
    parts.push(w.serviceBrokenSource(s.key, s.what, s.outcome, s.since, s.tries, s.lastWorked ?? w.serviceBrokenNotLately));
    if (s.page) parts.push(s.page);
  }
  if (m.more) parts.push(w.serviceBrokenMore(m.more));
  parts.push(w.serviceBrokenChecked(m.checkedAt));
  parts.push({ href: m.link, label: w.serviceBrokenButton });
  return compose(to, server.api.notifications.serviceBroken(m.service), parts);
}

export function testMail(to: string, opts: { origin: string }): Message {
  return compose(to, server.api.mailTemplates.testSubject(NAME), [
    server.api.mailTemplates.testBody(NAME, host(opts.origin)),
  ]);
}

// ---------- Send

export type SentCardMail = {
  origin: string;
  /** The send's own id: its pictures' Content-IDs are made from it. */
  sendId: string;
  /** The product's website, on a hosted installation: PURSS in the footer links to it. Null where there is none (self-hosted). */
  home: string | null;
  /** The link's token (in the address's fragment), and the scoped tokens of the opt-out and report pages. */
  token: string;
  optOutToken: string;
  reportToken: string;
  card: SendCardContent;
  sender: { name: string; address: string };
  note: string | null;
  /** The source's icon as a PNG, embedded by CID; null: coloured initials. */
  iconPngBase64: string | null;
  /** List-Unsubscribe and its one-click form are sent (PURSS_SEND_ONE_CLICK and an https address). */
  oneClick: boolean;
  messageId: string;
};

/** Hex of an HSL colour; mail programs don't all read hsl(). */
function hslHex(h: number, s: number, l: number): string {
  const a = (s / 100) * Math.min(l / 100, 1 - l / 100);
  const f = (n: number) => {
    const k = (n + h / 30) % 12;
    return Math.round(255 * (l / 100 - a * Math.max(-1, Math.min(k - 3, 9 - k, 1)))).toString(16).padStart(2, "0");
  };
  return `#${f(0)}${f(8)}${f(4)}`;
}

/**
 * The Content-IDs of a send's two pictures: message identifiers (a left side, `@`, a right side: the installation's host) made from the send's own
 * id, so they are valid on the wire and no two messages or parts share one. The HTML refers to them as `cid:<id>`; the transport writes `<id>`.
 */
const cidsOf = (sendId: string, origin: string) => { const host = new URL(origin).hostname; return { brand: `brand.${sendId}@${host}`, source: `source.${sendId}@${host}` }; };
/** The app icon in the header: a picture the message carries, shown by its `cid`, never loaded from anywhere. */
const BRAND_ICON = readFileSync(new URL("../services/news-icon.png", import.meta.url)).toString("base64");

/** The email of a send: the card, the sender's note, two equal buttons, and how to stop or report. Identical whoever the address belongs to. */
export function sentCardMail(to: string, m: SentCardMail): Message {
  const t = server.send.mail;
  const origin = m.origin.replace(/\/$/, "");
  const cid = cidsOf(m.sendId, origin);
  const link = `${origin}/app/sent#${m.token}`;
  const optOut = `${origin}/send/optout/${m.optOutToken}`;
  const report = `${origin}/send/report/${m.reportToken}`;
  const follow = m.card.followAddress ? `${origin}/follow?url=${encodeURIComponent(m.card.followAddress)}` : null;
  const original = m.card.url;
  // Third-party text: broken wherever it reads as an address. The sender's own address is shown whole (it is who replies go to).
  const name = breakLinks(m.sender.name);
  const title = breakLinks(m.card.title);
  const summary = m.card.summary ? breakLinks(m.card.summary) : null;
  const note = m.note ? breakLinks(m.note) : null;
  const source = m.card.source ? breakLinks(m.card.source.title) : null;
  const host = m.card.host ? breakLinks(m.card.host) : null;
  const kindLabel = (m.card.itemKind && t.itemKinds[m.card.itemKind]) || t.itemKinds.link!;

  const text = [
    `${t.from}: ${t.fromLine(name, m.sender.address)}`,
    ...(note ? [`“${note}”`] : []),
    [title, ...(source ? [`${t.sourceLabel} ${source}`] : []), kindLabel, ...(summary ? [summary] : []), ...(host ? [t.opens(host)] : [])].join("\n"),
    `${t.openInApp(NAME)}:\n${link}`,
    ...(original ? [`${t.openOriginal}:\n${original}`] : []),
    ...(follow ? [`${t.follow}${source ? ` ${source}` : ""}:\n${follow}`] : []),
    `${t.footer.sentWith} ${NAME}${m.home ? `\n${m.home}` : ""}`,
    `${t.footer.stop}:\n${optOut}`,
    `${t.footer.report}:\n${report}`,
  ].join("\n\n") + "\n";

  const tile = m.iconPngBase64
    ? `<img src="cid:${cid.source}" width="48" height="48" alt="" style="display:block;width:48px;height:48px;border-radius:10px;border:0">`
    : `<table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr><td width="48" height="48" align="center" valign="middle" style="width:48px;height:48px;border-radius:10px;background:${hslHex(m.card.source?.hue ?? 210, 55, 38)};font-family:${FONT};font-size:17px;font-weight:700;color:#ffffff">${escape(m.card.source?.initials ?? initialsOf(m.card.title))}</td></tr></table>`;
  const sourceLine = source
    ? (follow ? `<a href="${escape(follow)}" style="color:${BRAND};font-weight:700;text-decoration:none">${escape(source)}</a>` : `<span style="font-weight:700;color:${INK}">${escape(source)}</span>`)
    : `<span style="font-weight:700;color:${INK}">${escape(kindLabel)}</span>`;
  const btn = (href: string, label: string, filled: boolean) =>
    `<td width="50%" style="padding:0 4px"><a href="${escape(href)}" style="display:block;box-sizing:border-box;padding:12px 8px;border-radius:8px;border:2px solid ${BRAND};background:${filled ? BRAND : "#ffffff"};font-family:${FONT};font-size:15px;font-weight:600;line-height:1.2;text-align:center;color:${filled ? "#ffffff" : BRAND};text-decoration:none">${escape(label)}</a></td>`;
  const buttons = `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:20px 0 8px"><tr>${btn(link, t.openInApp(NAME), true)}${original ? btn(original, t.openOriginal, false) : ""}</tr></table>`;
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"><meta name="supported-color-schemes" content="light"><title>${escape(t.subject)}</title></head>
<body style="margin:0;padding:0;background:#eaf1fa;font-family:${FONT}">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent">${escape(t.previewText(name))}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#eaf1fa"><tr><td align="center" style="padding:32px 16px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:560px;background:#ffffff;border-radius:14px;border:1px solid #d5e1ef;font-family:${FONT}">
<tr><td style="padding:20px 32px;background:${BRAND};border-radius:13px 13px 0 0"><img src="cid:${cid.brand}" width="28" height="28" alt="" style="vertical-align:middle;width:28px;height:28px;border:0;margin-right:8px"><span style="font-size:20px;font-weight:700;letter-spacing:2px;color:#ffffff;vertical-align:middle">${NAME}</span> <span style="font-size:14px;color:#d6e6f8;vertical-align:middle">${escape(t.eyebrow)}</span></td></tr>
<tr><td style="padding:28px 32px 8px">
<p style="margin:0 0 ${note ? "16" : "24"}px;font-size:16px;line-height:1.5;color:${INK}"><b>${escape(name)}</b> <span style="color:${MUTED}">${escape(m.sender.address)}</span></p>
${note ? `<p style="margin:0 0 24px;padding:2px 0 2px 12px;border-left:3px solid ${BRAND};font-size:16px;line-height:1.55;color:${INK}">${escape(note)}</p>` : ""}
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border:1px solid #d5e1ef;border-radius:12px"><tr><td style="padding:16px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr><td width="60" valign="top">${tile}</td><td valign="middle" style="font-size:14px;line-height:1.4;color:${MUTED}">${sourceLine}<br>${escape(kindLabel)}</td></tr></table>
<h1 style="margin:14px 0 8px;font-size:20px;line-height:1.3;font-weight:700;color:${INK}">${escape(title)}</h1>
${summary ? `<p style="margin:0 0 8px;font-size:15px;line-height:1.55;color:${INK}">${escape(summary)}</p>` : ""}
${host ? `<p style="margin:0;font-size:13px;line-height:1.5;color:${MUTED}">${escape(t.opens(host))}</p>` : ""}
</td></tr></table>
${buttons}
</td></tr>
<tr><td style="padding:8px 32px 24px"><p style="margin:0;font-size:12px;line-height:1.55;color:${MUTED}">${escape(t.footer.sentWith)} ${m.home ? `<a href="${escape(m.home)}" style="color:${BRAND}">${NAME}</a>` : NAME} · <a href="${escape(optOut)}" style="color:${BRAND}">${escape(t.footer.stop)}</a> · <a href="${escape(report)}" style="color:${BRAND}">${escape(t.footer.report)}</a></p></td></tr>
</table>
</td></tr></table>
</body></html>
`;
  const unsubscribe: Record<string, string> = m.oneClick ? { "List-Unsubscribe": `<${optOut}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" } : {};
  return {
    to, subject: t.subject, text, html, replyTo: m.sender.address, messageId: m.messageId, headers: unsubscribe,
    attachments: [
      { cid: cid.brand, contentType: "image/png", contentBase64: BRAND_ICON },
      ...(m.iconPngBase64 ? [{ cid: cid.source, contentType: "image/png", contentBase64: m.iconPngBase64 }] : []),
    ],
  };
}

function initialsOf(title: string): string {
  const letters = [...title.replace(/[^\p{L}\p{N}\s]/gu, " ").trim()].slice(0, 2).join("");
  return (letters || "?").toUpperCase();
}
