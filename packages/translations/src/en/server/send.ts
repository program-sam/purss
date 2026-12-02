/** What Send says: its errors, the email a recipient gets, the notification and the pages an email's links open. */
export const send = {
  errors: {
    off: "Sending is turned off on this installation.",
    noMail: "This installation can't send email, so there is nothing to send with. Copy the link instead.",
    hold: "Sending is paused while an administrator checks this installation. Try again later.",
    unconfirmed: "Confirm your email address before you send something. The person you send to sees who it came from.",
    paused: "Sending is paused on your account.",
    /** The one sentence shown at any limit of the sender's own. */
    limit: "You've sent a lot today. You can send again tomorrow.",
    invalidAddress: "That doesn't look like an email address.",
    noteHasAddress: "A note can't hold a web address. Say it in words, or leave the note out.",
    requestChanged: "That send was already started with other details. Start it again.",
    gone: "That isn't here any more.",
    private: "This comes from a private source, so it can't be sent. Private sources stay in your PURSS.",
    noPublicLink: "This has no public address to send.",
    notPublished: "Only a page that is published can be sent. Publish it first.",
    cardGone: "That card isn't here any more.",
    previewGone: "This link doesn't work any more. It may have expired, or the person who sent it may have taken it back.",
    noSender: "The person who sent this has left, so they can't be blocked or reported.",
    notYourBasket: "That basket isn't yours.",
    notPaused: "Sending isn't paused for that account.",
    noAccount: "That account isn't here.",
    noHold: "Nothing is holding sending.",
    busy: "Sending is busy right now. Try again in a few minutes.",
    keyLost: "The key that remembers who asked not to get these emails is missing, so Send is off.",
  },

  /** The email. `name` and `title` and the like are cleaned before they get here. */
  mail: {
    /** Fixed: no word of it comes from the sender or from the publisher. */
    subject: "Something was sent to you with PURSS",
    eyebrow: "Sent to you",
    from: "From",
    fromLine: (name: string, address: string) => `${name} (${address})`,
    noteLabel: "Their note",
    sourceLabel: "From",
    itemKinds: { article: "Article", video: "Video", paper: "Paper", post: "Post", podcast: "Podcast", link: "Link" } as Record<string, string>,
    sourceKind: "Source",
    publicationKind: "Published page",
    byCurator: (name: string) => `by ${name}`,
    follow: "Follow",
    opens: (host: string) => `Opens ${host}`,
    openInApp: (name: string) => `Open in ${name}`,
    openOriginal: "Open original",
    reply: (address: string) => `Reply to this email to write to ${address}.`,
    why: (name: string, address: string, product: string) => `${name} (${address}) chose to send you this with ${product}. You got this email because of that, not because of a mailing list.`,
    unchecked: (product: string) => `${product} didn't check it. Anyone who has the link can open it, so think before you forward this email.`,
    stop: "Don't want emails like this?",
    stopLink: "Stop them",
    report: "Something wrong with it?",
    reportLink: "Report it",
    previewText: (name: string) => `${name} sent you something.`,
  },

  /**
   * The bell, a browser alert and a phone's notification with previews on: "<name> sent you <a|an> <type>", the body the full title. A phone's
   * notification without previews (and a browser alert without them) says only `anonymous`, with no body.
   */
  notification: {
    /** The words that name what was sent: an item by its kind, a source, a published basket or collection. */
    types: { article: "article", video: "video", paper: "paper", post: "post", podcast: "podcast episode", link: "link", source: "source", basket: "basket", collection: "collection" } as Record<string, string>,
    title: (sender: string, type: string) => `${sender} sent you ${/^[aeiou]/i.test(type) ? "an" : "a"} ${type}`,
    anonymous: "Someone sent you something",
  },

  /** The pages the email's links open, and what they answer. */
  pages: {
    optOutTitle: "Stop emails like this",
    optOutBody: (action: string, sender: string) => `<header><h1>Stop emails like this?</h1><p class="about">People can send things to an email address with PURSS. If you don't want to get these emails, say so here.</p></header>
<form class="card" method="post" action="${action}">
<p><button class="btn primary" type="submit" name="scope" value="all">Stop all emails like this</button></p>
${sender}
</form>`,
    optOutSender: (name: string) => `<p><button class="btn" type="submit" name="scope" value="sender">Only stop emails from ${name}</button></p>`,
    optOutDoneTitle: "Done",
    optOutDoneBody: `<header><h1>Done</h1><p class="about">You won't get any more emails like this at this address.</p></header>`,
    reportTitle: "Report an email",
    reportBody: (action: string, reasons: string) => `<header><h1>Report this email</h1><p class="about">Tell the people who run this site what is wrong with it. They look at what was sent, not at who you are.</p></header>
<form class="card" method="post" action="${action}">
<fieldset><legend>What is wrong?</legend>
${reasons}
</fieldset>
<p><label class="l" for="details">Anything else (optional)</label><textarea id="details" name="details" rows="4" maxlength="1000"></textarea></p>
<p><button class="btn primary" type="submit">Send the report</button></p>
</form>`,
    reportDoneTitle: "Thank you",
    reportDoneBody: `<header><h1>Thank you</h1><p class="about">Your report was sent. The people who run this site will look at it.</p></header>`,
  },
};
