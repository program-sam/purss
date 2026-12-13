# Acceptance journey

`npm run test:e2e` builds the web app and the extension and runs `tests/acceptance/all.ts`: every journey in this folder, one after
the other, each in a process of its own, in this order: `run` (the core journey), `offline`, `home`, `rtl`, `connect`, `oauth`,
`media`, `eink`, `email`, `send`, `google`, `extension`, `published`. It goes on after a journey fails, lists how each ended, and exits non-zero if
any did not pass; a journey that hangs is stopped at its limit (5 to 30 minutes). `--hermetic` leaves out the core journey, which
needs podman and network, and `--only offline,home` runs just those; CI runs `--hermetic` before it deploys. `support.ts` holds what
the journeys share: free ports, a throwaway directory, the API as a child process, waits for a condition, signing in on the sign-in
page and the failure screenshot.

The core journey, `run.ts`, runs against the real stack, not mocks:
a separate FreshRSS container (`purss-freshrss-acceptance-<port>`, named after the API's port so that two runs on one machine do
not stop each other's engine), the egress proxy, API and worker on free ports and a throwaway data directory, driven in Chromium.

Set up with the one-time code, an email address and a password → add a passkey (virtual
authenticator) → paste and follow two real public sources → items arrive through
FreshRSS, egress and the worker → browse a collection in every view → open an item
with the keyboard → To read → keep a selection in a first basket → keep in a text basket and wait for the readable-text
capture → search finds it → restart API and worker → sign out and back in with the
passkey → the kept item is in its basket → storage counts it → an invited second account (its invitation link names the
email address; password, passkey skipped) asks to be deleted, is signed out, and keeps its account by signing in
again with its password.

Needs Node 26, podman with the pinned FreshRSS image, network access to the public
feeds, and Playwright's Chromium (`npx playwright install chromium`). It takes a few
minutes; run it under the host's work lock. On failure it prints the job and capture
state and saves a screenshot to `PURSS_FAILURE_DIR`, or to the system temp directory when that is not set (every journey does the
same); the containers and data are always removed.

What these journeys leave to other checks: engine outage recovery, the storage pause when the storage allowance or the disk is full,
multi-basket and deletion paths (API integration tests and `npm run test:engine`), publishing, export and import and
administration (API route tests), and the interface inside the mobile and desktop apps. Screen readers, themes and
layouts at other sizes than the journeys' phone and desktop windows, and the apps on a device, are checked by hand;
[testing and acceptance](../../docs/development.md#testing-and-acceptance) lists which check covers which area and
what to verify by hand.

## Install and offline reading

`tests/acceptance/offline.ts` is a second, hermetic journey for the installable app; `node tests/acceptance/offline.ts`
(after `npm run build`) runs it alone. It needs only Node 26 and Playwright's Chromium: no podman, FreshRSS or network. It
starts the API on free ports with a throwaway data directory and the web build copied beside it,
and seeds a small library from the API's own test fixtures, posted through the same sync path the
worker uses. The hermetic journeys make their account in-process with an email address and the shared test
password (`testPassword` and `TEST_PASSWORD` in `apps/api/src/testing.ts`) and sign in with them on the
sign-in page.

It checks that the manifest, icons, `/sw.js` and the page's install tags are served with the right
types and caching; signs in with an email address and password; marks an item To read; highlights a passage with the
selection bar and comments on another with the keyboard, reopens both and finds the item by its
comment; turns offline reading on
and waits for the pack to save; goes offline, reloads and reads the item's text with its highlights; writes a note offline that
shows *Waiting to sync*, survives a reload and is synced when the connection returns; sees changes fail
with the usual message; comes back online; switches to a new service worker build through the "A new version
is ready" toast; checks that turning the setting off or removing the offline copies wipes them; leaves a note the
server can't take yet, sees the sign-out warning and that sign-out deletes it; signs out and
checks that no offline copy or record stays while the app shell does; and, in a context that reports
itself as an installed app, that offline reading starts on by itself.

## Home, reading progress, focus and plan limits

`tests/acceptance/home.ts` is a hermetic journey (Node 26 and Chromium only, a seeded library, run as a hosted installation with a second
account on the Free plan; alone: `node tests/acceptance/home.ts` after `npm run build`). It checks in the real page that
reading progress counts only a person's own scrolling and reopening goes back to where an item was left; that Home's
rows above the boxes start closed and stay open once opened, To read lists what was put aside and the boxes below list
only Undecided items, open row or closed, and a video put aside is in To watch, not To read; that the filter menu narrows a list; that a Basic filter is made, tried, turned on and removed; that a source followed
from now has its backlog Ignored, off Home, said so on its own page and found by search; that an article In
progress is in Home's To read row, first and marked; that a row action's tip shows on mouse hover and keyboard focus but
not after a tap on a phone; and that keyboard focus never falls to the page when a row leaves its list, a dialog or
the phone drawer opens or closes, and that the account button, Sign out and the bell never sit on another control; that nothing in an open collection's source rows in the sidebar is drawn outside its row; and that on a touch screen drawing Home or a collection down from its top refreshes it, while a short,
sideways or scrolled drag does not, and a refresh that fails says so. The Free plan account has 4 of its 5 collections: when the server
refuses a new collection after all, the reason shows and has focus; once the fifth exists, *New collection* says the plan's limit instead
of asking for a name, with a link to the plan, and Add source's *New collection…* choice is unavailable with the same words under it.

## Right-to-left text

`tests/acceptance/rtl.ts` is a hermetic journey like Home's (Node 26 and Chromium only; alone: `node tests/acceptance/rtl.ts` after
`npm run build`). A person whose display name starts in Arabic follows Arabic and
mixed-script sources in one collection, and the journey checks in the real page that the box's source names keep their order with each separator right
after the name before it, that the Front page lays a New Arabic headline out right to left from the column's right edge, that a podcast's
notes whose publisher joined every word with a no-break space wrap at spaces with no word cut in half, and that the phone's top
bar reads a name that starts in Arabic in its own direction, so its start is what stays when it doesn't fit.

## Connected apps

`tests/acceptance/connect.ts` is a hermetic journey for connecting the mobile app and the browser
extension (see [connected apps](../../docs/architecture.md)); `node tests/acceptance/connect.ts` (after
`npm run build`) runs it alone. Like the offline journey it needs only Node 26 and Playwright's
Chromium, and starts the API on free ports with a throwaway data directory. A browser
extension's request sends a signed-out person through sign-in and back to the approval page; the
typed code and PKCE verifier give it a token that looks up a kept page, keeps a link once and is
refused elsewhere; the mobile app's code arrives at `purss://connect` (seen through the browser's
navigation events) and a decline sends `access_denied`; a foreign return address is refused on the
page; Settings → Connected apps lists both and disconnecting stops a token at once. Once the session's
sign-in is older than the ten-minute step-up window (the journey ages it in the database), Settings →
Security → *Change password* asks to confirm it's you: a wrong password is refused, the right
one opens the password form.

## Assistants signing in with OAuth

`tests/acceptance/oauth.ts` is a hermetic journey for assistants that connect with OAuth ([assistants](../../docs/assistants.md));
`node tests/acceptance/oauth.ts` (after `npm run build`) runs it alone. It needs Node 26, Playwright's Chromium and `openssl`, and
runs the API in the journey's own process on free ports with OAuth turned on, so the client metadata document
can come from a local HTTPS server through the safe fetcher's in-process test hooks. The script acts
as the assistant: `/mcp`'s 401 leads it to the protected resource and authorization server
metadata; the browser opens the consent page signed out, signs in with the email address and password and comes
back; the person turns assistant access on from the page, unticks organising and allows; the browser
arrives at the assistant's callback with the code, `state` and `iss`; the code and PKCE verifier give
a read-only token that lists only reading tools and finds an item; refreshing rotates the tokens;
Settings → Assistants lists the assistant; revoking ends it; declining sends `access_denied`; and a
foreign return address is stopped on the page.

## The player and playback positions

`tests/acceptance/media.ts` is a hermetic journey like the offline one (Node 26 and Chromium only; alone: `node tests/acceptance/media.ts`
after `npm run build`). The server keeps no audio or video files, so the journey checks that the page's `media-src` policy allows
publishers' https files only. It seeds three podcast sources (one private) with six episodes and plays one from the publisher's own
address (the browser answers that address with a generated WAV, as the page may only play https files), keeps it playing across
pages, pauses and checks the position on the server, changes speed, sets the sleep timer, makes the player smaller, resumes after a
reload, sees a plain failure for a publisher file that can't be reached, and checks that nothing offers to save or download the file
(in a browser there are no device downloads). Playing moves an episode to In progress and finishing it to Finished, and jumping to the
end changes nothing. An episode with no picture of its own plays with the show's art; a podcast's episode has no *Open original* and
no link to its audio file, with or without a page of its own, and offers the show's website; and the reader, the list and the menu end
above the player on a laptop and on a phone.

## E-ink display

`tests/acceptance/eink.ts` is a hermetic check (alone: `node tests/acceptance/eink.ts` after `npm run build`). It seeds a 40-item
library, records the standard look, turns on *E-ink display* in Settings, and checks that the page is marked as e-ink, light, and has
the Page buttons. It pages the list and an article with them (exactly one screen less one line, at once), reloads (still e-ink, still
light over a dark account theme), turns it off and checks the standard look is exactly what it was, and repeats the paging on a
phone-sized screen. Screenshots of each look go to the system temp directory (`purss-eink-*.png`).

## Account email

`tests/acceptance/email.ts` (alone: `node tests/acceptance/email.ts`
after `npm run build`) starts a local SMTP server (`apps/api/src/mail/testing.ts`)
and a hosted installation with open sign-up, waits for sign-up to open once the mail check passes,
asks a new person for just an address and finishes their account from the emailed link with a password (the link
confirms the address; the passkey offer is skipped), changes the address (the new one takes over only once its link is
used, and the old one is told), opens the spent sign-up link and signs up again with an address that has an account
(the same page, and an email saying so), follows *Reset your password by email* from the sign-in page and asks for a
reset with an unknown address (same answer, no message) and with the address, sets a new password from the emailed
link, checks the notice, that the first browser was signed out, and that only the new password works.

## Send

`tests/acceptance/send.ts` (alone: `node tests/acceptance/send.ts` after `npm run build`; with
`PURSS_SHOTS=<directory>` it also saves a screenshot of every screen in light, dark and phone width, the text each screen shows (`text-*.txt`) and the emails' HTML there). It starts a local SMTP
server and an installation with email, two people with confirmed addresses, one with a library, a published basket, a private source and an item in Arabic,
and an administrator. Each screen's text is compared with the exact words it may show, so a hint or a sentence that slips in fails the run. The sender opens **Share** from an item's row
menu (Send to email/PURSS and Copy original link, a title and a button each, no Publish), sends the item (the Send dialog is To, Note, one line and two buttons; the counter is a bare number in the last 20 characters; a note with a web address
gets the server's answer), sends an Arabic item, a second item with a double tap (one request) and an item to an address with no account; a source's Share is only Copy original link (its website) and a source is not a kind that can be sent; a published basket's Share is only Manage and Copy published link. The address box shows
nothing on focus, then matching addresses as rows with a Remove button (a combobox with a grid popup) that work from the keyboard (arrows, Right reaches Remove, Enter chooses and never sends, Esc closes the rows and not the dialog, Shift+Delete removes); offline
or paused, the Send button is unavailable with the reason as its tooltip and no sentence in the chooser. The emails have a fixed subject, the sender's name and address, Reply-To and the note, end with
"Sent with PURSS · Stop these emails · Report" and explain nothing. The receiver finds the three cards pinned in the bell, each titled "Ann Archer sent you an article" with the full title as its body
(*Mark all as seen* leaves them), keeps one in a basket, follows an item's source through the ordinary lookup from the source's name on its card and reports it (five reasons, none about copyright), and blocks the sender from the third; Settings
lists the blocked sender with Unblock beside two switches and no sentence, and turns cards off and on. The link in an email, opened signed out, shows its card at once and loses its fragment, sends one POST
with no referrer, stores nothing in any storage, keeps the token in memory only (never in the history entry's state or the address), so a reload, or Back between two links opened in one tab, says to open the link in the email again; signed out, its Keep and Follow lead to plain sign-in with nothing of the card in the address, and say to open the link again afterwards; a bare address
and a made-up link each say one sentence. Signed in, Keep opens the ordinary Keep dialog. The administrator finds the report among the reports (marked Send), reads the card as reported, pauses the sender with a reason, sees the
counts, and the sender's Send button says why; resuming brings Send back. A hold (Send's key was lost) shows its warning, needs a tick to clear, and clearing brings Send back.
Then a set of scenarios, each recorded when it fails and the rest still run, so one run says which hold: signed in, Keep on the page a link opens is the ordinary Keep dialog, made from the card in memory, with nothing of the card in the address; a cold load and a second link in the same
tab register no listener and run none that could read the fragment but the scrubbing (spies on `addEventListener`); each matching address has a Remove button of its own, by pointer or by key, a refused request shows its message and is not announced as removed, and a slow one is
announced only once answered; a removal is announced when the server answers, never waiting for the list to be fetched again, which is the only Send query asked for again; a browser alert (a stand-in `Notification`) for a card says only that something was sent while previews are off, who sent what with them on, and opens its card; Back between two links opened in one tab (both are `/app/sent`) shows only the no-link text and asks for no preview, and so does Forward, and so does a page restored from the browser's back-forward cache (the full headless browser with the cache on, to another site and Back); and with Send turned off, and again with no email set up, Settings still lists the addresses (in a box that scrolls, each with ×, and Forget all) and the blocked
senders to unblock. `PURSS_WEB_DIST=<directory>` runs it against another build of the web app.

## Browser extension and bookmarklets

`tests/acceptance/extension.ts` (alone: `node tests/acceptance/extension.ts`
after `npm run build` and `npm run build:extension`). Like the other hermetic journeys it needs only Node
26 and Playwright's Chromium; it starts the API on free ports and a small local "publisher" site. It loads
the built Chromium extension unpacked into Chromium's new headless mode (the headless shell can't run
extensions), with access to the publisher's site added to its manifest in place of the `activeTab` grant
a real click on the toolbar button gives. The toolbar popup is opened with `action.openPopup()` and
driven through the extension's options page, which can reach the popup's document.

A "Keep this page" deep link opened while signed out comes back after sign-in and keeps after a basket
is picked; the extension connects through `launchWebAuthFlow`, the approval page and PKCE; the popup on a
blog post offers its feed, keeps the page with its text as the browser shows it, and on reopening shows
it as kept (and ✓ on the toolbar button); PURSS shows the text as "Kept from your browser" with
its date and without the page's furniture; "Add as a source" opens Add source with the feed filled in and
no link lookup request; *Settings → Connected apps* lists the extension and offers the bookmarklets, and
running one opens Add source; disconnecting revokes the token. The right-click menu and the address-bar
keyword can't be driven from Playwright; their logic has unit tests.

## Signing in with Google

`tests/acceptance/google.ts` is a hermetic journey for signing in with an external OpenID Connect sign-in provider
([self-hosting](../../docs/self-hosting.md#signing-in-with-google-or-another-sign-in-provider)); `node tests/acceptance/google.ts` (after `npm run build`) runs it alone. It needs only Node 26 and Playwright's
Chromium: a hosted API with open sign-up, a local SMTP server (open sign-up needs working email) and a local fake issuer
(`oauth2-mock-server`) configured as Google. A stranger makes an account with *Continue with Google* (no password) and
reaches Home; Settings → Security lists Google and refuses to remove the last way in; signing out and in
again with Google uses the same account; with the sign-in older than ten minutes, *Add a password* asks to confirm
it's you, *Confirm with Google* does, and the password is added. Someone whose Google email already belongs to an
account, or whom Google doesn't vouch for, is refused with nothing made or linked. The mobile app's browser path
(`providerStartUrl`) signs a third person up through the sign-in provider in the system browser, lands on the approval page,
hands the code to `purss://connect` and gets a device token; the app then confirms it's it through a single-use
ticket and the system browser, whose page changes nothing: only the code it sends back, redeemed with the app's own
verifier, does (a wrong verifier or a second try fails). The app also links a second sign-in provider account that way, and
a refusal in the app's browser is a plain page that leads back to the app. It checks Google's button (white, its inline G, no remote image) and that nothing loads
from outside PURSS and the issuer, and saves screenshots to `.output/google-signin/`.

## Published page custom CSS

`node tests/acceptance/published.ts` (no build needed) renders a published page in-process with its scoped custom CSS and locked rules and, in Chromium,
gives it custom CSS that the check accepts but that tries to hide, move, cover, shrink or repaint the PURSS bar (`display`, `scale`,
`translate`, positioning, margins, zero heights, `zoom`, overlays from `body::after`, `.wrap` and `main::after`, the mark's shapes,
colours matching the page, ways out of the page's `@scope` or its box). Each time the bar ends the page in reach, nothing covers its
report link, and its size, colours and mark are those of the page without custom CSS; the page above the bar takes the curator's CSS,
its background filling the screen on a short page, and the page's root boxes don't.
