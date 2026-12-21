# Security and privacy

How PURSS protects accounts, content and the network around it, as the code does today, and what
the people who run it can see. [Self-hosting](self-hosting.md#security-notes) lists the settings an
administrator chooses and the deployment notes; [Architecture](architecture.md) describes the
components; the [user guide](user-guide.md) describes the same controls from the person's side. This
page describes controls. It is not an independent security review.

PURSS is not end-to-end encrypted. The server reads the text it stores, and so does anyone who
controls the machine it runs on. The controls below limit what people, apps and assistants can do
through PURSS; none of them limits someone with access to the host ([What the administrator
can see](#what-the-administrator-can-see)).

To report a vulnerability, see [Reporting a vulnerability](#reporting-a-vulnerability).

## Threat model

**Assets.** Each account's PURSS (items, readable copies, notes, highlights, baskets), the credentials
that reach it, the installation's secrets, and the server's position on the network.

**Untrusted input.** Everything that arrives from outside: pasted addresses, feeds and the pages they
link to, redirects, article HTML, import archives, images and media metadata, connector output, and
the text of publishers that an assistant or a Smart filter reads.

**Attackers the controls are built against.**

- A source or site that tries to make the server reach internal addresses, or to exhaust it with
  large, slow, deeply nested or compressed responses.
- A web page that sends cross-site requests to someone's PURSS.
- Another account on the same installation.
- Someone who steals a session cookie, a device token, an assistant token or a backup.
- Someone who sees a private feed link, a sign-in link or a one-time code.
- A publisher whose text reaches an assistant or a Smart filter.
- A hostile installation that the mobile or desktop app is connected to.

**Not defended against.** Someone who controls the host; malware on a person's own device; and,
beyond the isolation described below, a compromised FreshRSS, which holds the subscriptions and
entries of every account.

## Components and trust boundaries

| Component | Holds | Boundary |
| --- | --- | --- |
| Browser, mobile and desktop apps, extension | A session cookie or a device token | Untrusted. Every request is authenticated and scoped to the account by the API |
| API (`apps/api`) | The product database (its only writer) and the secrets folder | A public listener for people, apps and assistants, and an internal listener that accepts only the service token and serves only the worker's routes |
| Worker (`apps/worker`) | The secrets folder, read and write | Leases jobs from the internal listener and never opens the database. It fetches and parses untrusted pages for readable text, so it is not a sandbox |
| Egress (`apps/egress`) | The service token, the bridge key and the feed-trim key | Forward proxy that is the only way out for FreshRSS and RSS-Bridge; feed gateway and bridge router that answer only signed addresses; a control listener that accepts only the service token |
| FreshRSS | Every account's subscriptions and entries, the engine administrator's credentials and the admin helper's token | Parses hostile feeds in PHP. Internal network only, no published port, no route out except egress, administered only through a fixed helper |
| RSS-Bridge | Nothing of the product's | Its own network, with egress as its only peer. Pinned by digest, only the listed bridges enabled. Its XPathBridge runs only the recipes the router passes it ([Page lists](sources.md#page-lists)) |
| Push relay (`apps/push-relay`) | The project's FCM and APNs credentials and each phone's push address | Run by the project, apart from any installation. Wakes a phone by handle and carries no content |

Under Compose the containers sit on four networks. All but `outside` have no route to the internet.

| Network | Members | What it is for |
| --- | --- | --- |
| `internal` | API, worker, egress, FreshRSS | FreshRSS reaches egress and answers the worker's helper calls |
| `services` | API's internal listener, worker, egress control | Worker jobs and egress status. FreshRSS is not on it, so code running there can't reach them even with a stolen token |
| `bridge-net` | RSS-Bridge, egress | RSS-Bridge's requests go to egress's proxy and its name lookups to egress's resolver, which answers only public addresses |
| `outside` | API, worker, egress | The only members that reach the internet |

The API, worker and egress run as the same unprivileged user and mount the same data volume (which
holds `product.db`) and secrets volume, so what limits each one's access is what its code reads, not
file permission. FreshRSS is the exception: it can read only two secret files. It is administered only
through `/purss/admin.php`, which accepts a bearer token of its own (`engine-helper-token`, never the
service token) and runs a closed set of five FreshRSS scripts and three snippets matched by SHA-256,
with arguments restricted to a safe character set. [`infra/README.md`](../infra/README.md) and
[engine operation](../infra/engine/README.md) have the packaging; a local run without Compose
confines FreshRSS less ([self-hosting](self-hosting.md#security-notes)).

Each account's data is its own, and each account has its own FreshRSS user. Product queries start from the
principal resolved from the session or token and enforce its ownership (`account_id`,
directly or through an owned parent row). Tests cover the boundary feature by feature
(listing, reading, keeping, annotations, sync and imports). FreshRSS
shares its fetch cache across its engine users, keyed by feed address, so accounts that follow one public
feed cost one request per refresh while each stores its own entries.

## Fetching addresses on behalf of people

Every request the server makes to an address that a person, a feed or a page supplied goes through one
fetcher (`safeFetch`, `packages/connectors/src/safe-fetch.ts`), or, for FreshRSS and RSS-Bridge,
through the egress proxy. That covers link lookup and previews, readable-text capture, link metadata,
source icons, episode covers, kept pictures, frame checks, assistants' client documents, the push relay wake, and the
Wikidata, Crossref, Polarsteps, podcast-directory and Bluesky lookups.

- Only `http` and `https`; no user name or password in the address; at most 2,048 characters; no port
  from a list of well-known non-web ports (SSH, SMTP, databases, Redis, Docker and the like).
- Names without a dot, and names ending in `.localhost`, `.local`, `.internal`, `.lan`,
  `.home.arpa`, `.corp`, `.home` and similar, are refused before DNS. That is only a clearer early
  message: the resolved addresses decide.
- Every address a name resolves to is checked, and one forbidden answer refuses the whole name. The
  connection is then bound to the checked addresses, so a second lookup can't redirect it. Refused
  ranges cover loopback, private, link-local, shared (CGNAT), documentation, benchmarking, multicast
  and reserved space, the cloud metadata addresses (AWS, GCP, Azure, Alibaba), and IPv6 forms that
  embed an IPv4 address (mapped, compatible, NAT64, 6to4).
- Redirects are followed by the fetcher, never by the HTTP stack: at most 5, each hop checked again,
  credentials headers not forwarded.
- Budgets: 2 MiB of decompressed body by default (32 MiB at most, 128 MiB when a body is read as a
  stream and never held), 20 seconds overall, with limits on DNS, connection, first byte and silence.
  Feeds and pages nested deeper than 512 elements are refused.
- No setting or environment variable turns the rules off. Tests that need a loopback server pass an
  in-process argument.

The egress proxy applies the same rules to FreshRSS and RSS-Bridge. It serves only absolute-form `GET`
and `HEAD` and `CONNECT` tunnels, refuses request bodies, resolves and checks each request and each
redirect hop (which reaches it as a separate request), pins the outgoing connection, and checks the connected
address again. By default it allows 256 connections, 60 seconds and 32 MiB per response, and 120
seconds and 64 MiB per tunnel. It binds only loopback or a private address, and logs a redacted path (no user
information, query string, fragment or token-like path piece). The only exceptions are exact
host-and-port pairs the administrator lists, which map to a fixed address and can't be tunnelled, and which the
proxy on RSS-Bridge's network doesn't have (RSS-Bridge follows redirects and checks only its first address, so a
redirect to the feed gateway's or the bridge router's alias is refused there like one to any private address). The feed
gateway and the bridge router answer only addresses signed with a key (`feed-trim-key`, `bridge-key`)
that FreshRSS never reads, so a feed that redirects FreshRSS can't make them fetch anything that was
not signed ([Sources](sources.md#identity-and-signed-addresses)).

**Page lists.** The one bridge that is given a page and expressions instead of a handle is XPathBridge, for a list of posts the detector found on a page
that has no feed ([Sources](sources.md#page-lists)). What reaches it is what the router derives from a signed key: a page and four XPath expressions,
read back only when they are exactly what PURSS's writer makes: an inflate cap of 4 KiB, an http(s) address that passes the address rules (no login, no private
or internal host, none that looks to carry a key), and expressions inside a fixed XPath 1.0 grammar (class and attribute tests, child and descendant steps, one
union or one `concat`; no `document()`, variable, extension function or regular expression). It is given no cookie, header, content or other XPathBridge parameter. It
fetches the page once per check through the egress proxy, which resolves and checks every hop, and RSS-Bridge's own refusal of a private or reserved first
address stays on. The key is made only by the detector, and a descriptor pasted from an archive is read the same way, so a hand-made one can only select text and links
from a public page. XPathBridge's answer is parsed by the router as an untrusted feed, like any other. No script of the page runs, in link lookup or in the bridge.

Addresses the administrator fixes (the SMTP server, OIDC issuers, the Jev address, the billing service)
are not supplied by people and are not subject to these rules. The push relay's address is one of them but is
still reached through the fetcher, so it can't be a local or private address. Jev requests refuse
redirects.

**Private feed links.** A source whose address is a secret (a members' feed with a key in it) is
stored as a file under `secrets/source-urls/`, never in the database, in job payloads, in exports,
in logs or in a published page. The secret link itself is never used for an icon or a directory lookup. An episode's cover is
fetched from the address its feed gives, a private source's too, and its copies are served to that account alone.
FreshRSS holds the address, since it must fetch it. Whether an address looks private is a heuristic
that only warns; the per-source private flag, set when the source is followed, decides.

## Accounts and sign-in

Sign-in is an email address and password for every account except one made by signing in with a
sign-in provider. A passkey and linked sign-in providers are optional extra ways in. There are no separate login names. Each
address belongs to one account, compared without regard to case, and the account's internal id stays
the key, so the address can change. Email never links accounts or grants a role.

- **Passwords.** 10 to 256 characters, not equal to the account's address. Stored as scrypt
  (N=2^15, r=8, p=1) with a random salt. An unknown address costs the same time as a wrong password.
  The password can be changed or reset but never removed.
- **Passkeys.** WebAuthn discoverable credentials, attestation not requested, user verification
  preferred. The relying party is the host name of `PURSS_PUBLIC_ORIGIN`: changing that host makes
  passkeys unusable until they are added again, and the password keeps working. The mobile app uses
  the installation's passkeys only where the administrator vouches for it (`PURSS_APP_ANDROID_CERT_SHA256`,
  `PURSS_APP_IOS_APP_ID`), through `/.well-known/assetlinks.json` and
  `apple-app-site-association`.
- **Sign-in providers (OpenID Connect).** Authorization code with PKCE (S256), `state` and `nonce`. A random
  value is also kept in an HttpOnly cookie in the starting browser, and the callback must present it,
  so a callback address replayed in another browser fails. Identities bind by validated issuer and
  subject, never by email. Sign-in provider tokens are not stored: only the issuer, subject and label are.
  Linking is an action of a signed-in account with a recent sign-in. Where open sign-up is on, an
  unlinked identity makes an account only if the sign-in provider says `email_verified` and no account has
  that address; otherwise nothing is made or linked. An account a sign-in provider created has no password and
  no administrator role.
- **Last way in.** A passkey can be removed only while a password or a configured sign-in provider remains; a
  sign-in provider only while a password remains. A stored sign-in for a sign-in provider no longer in `PURSS_OIDC`
  counts as nothing.

**Guessing.** Password sign-in allows 10 attempts per 10 minutes per network address and 10 tries per
15 minutes per email address. A browser or app that has signed in to the account before carries a
signed value that gives it tries of its own and skips the address limit (so someone spending the shared
tries can't lock the account's person out of a browser they use); the value stops counting when the
password changes. The tries are taken before the password is checked, so parallel guesses can't slip
past, and a correct password gives them back. The setup code and invitations are limited to 10 attempts
per 10 minutes per address.

**Making accounts.**

- *First account.* An unclaimed installation writes a one-time setup code to `secrets/setup-code`
  (mode 0600), keeps only its scrypt hash, and removes the file once an account claims it. Sign-up is
  closed until that account exists. The claimant is the first administrator.
- *Invitations.* An administrator types the address. The code (about 99 bits) is stored as a SHA-256
  hash, is valid for 1 to 60 days, and the person types the address again to accept. Where email is
  set up the code is emailed only to that address, which confirms it. Invitations never grant
  administration.
- *Open sign-up* (hosted mode with working email only). It starts with an address; a single-use link
  goes there and the account is made only when the link is used, so every such account has a confirmed
  address. Limits: 30 attempts and 10 accounts an hour per network address (kept as a salted hash for
  an hour), 3 sign-up emails an hour per email address, and `PURSS_SIGNUP_DAILY_LIMIT` accounts a day
  (50 by default).

**Enumeration.** Signing in, starting sign-up and asking for a password reset answer the same whether
or not an address has an account. Starting sign-up with an address that has one sends that address a
note with sign-in and reset links instead of a sign-up link. Two paths do say that an address is taken:
a signed-in person changing their own address to one another account uses, and an administrator
inviting an address that has an account.

**Confirm it's you.** Sensitive actions need a sign-in within the last 10 minutes. The password, a
passkey or a linked sign-in provider confirms it; the mobile app's connection has its own clock. These need it:
adding a passkey; removing a sign-in method; linking a sign-in provider; adding a first password to an account that
has only a sign-in provider; changing the account's address; deleting the account; connecting an app or an
assistant; creating an assistant token; and the administrator actions that change accounts, access
or what reaches every account (invitations, account changes, the administrator role, the Smart
filter key, the assistant switch, takedowns, publishing news). Changing a password takes the current
password however recent the sign-in. Password guesses here are limited to 10 per 10 minutes per
session and 50 an hour per account.

Sign-in providers confirm in one of two modes, set per sign-in provider in `PURSS_OIDC` (`stepUp`). `reauthenticate`
(the default) forces the sign-in provider to ask again (`prompt=login`, `max_age=0`) and refuses an ID token
without a fresh `auth_time`. `choose-account` (the default for Google, which can't be made to ask
again) only shows the account chooser, which proves less than a password does, so it confirms an
account only when that account has no password and no passkey.

**Recovery.** There are two ways, both ending in the ordinary "choose a password" page:

- *By email*, where the installation sends email: a single-use link, valid for an hour, sent to the
  account's confirmed address. It works for accounts with a password and not for administrators. At
  most 10 requests an hour per network address, 5 per email address and 3 links per account.
- *From the administrator*, for installations without email, accounts without a confirmed address and
  administrators: `node apps/api/src/cli.ts password-reset-link <account>` prints a single-use link,
  valid for 60 minutes and tied to no address, and records a host-level audit event. It refuses an
  account without a password or one whose removal has started.

Choosing a password through either link signs the account out everywhere (browser sessions, connected
apps, assistant tokens and OAuth grants, pending codes and unused email links) and tells the confirmed
address. An account made by a sign-in provider has no password to reset: its recovery is a password it added
beforehand. Changing the password in Settings ends the same, except the browser session or connected app
the change is made from.

**Deleting an account.** The person confirms with a recent sign-in. The account is signed out
everywhere, its public pages stop, and signing in during the following 7 days offers to keep it. After
that the product data and files are removed and the worker removes the FreshRSS user. Only the audit
log keeps the bare account id.

## Sessions, requests and the browser

- **Session cookie.** `purss_session` is 32 random bytes, stored only as a SHA-256 hash, `HttpOnly`,
  `SameSite=Lax`, and `Secure` when `PURSS_PUBLIC_ORIGIN` is https. It lasts 30 days and is extended as
  it is used. Choosing "This is a shared computer" makes a session that ends when the browser closes
  or after 8 hours and is not extended. Settings → Security lists sessions (with the browser's own
  description) and ends others.
- **Return paths.** After signing in, a person is sent on only to a path on the installation itself: an
  address that starts `//` or holds a backslash or control character is refused.
- **Mutations.** Every `POST`, `PUT`, `PATCH` and `DELETE` from a browser needs an `Origin` header equal
  to the public origin (a missing one is refused) and, when signed in, the session's `X-PURSS-CSRF`
  value, compared in constant time.
- **Response headers.** `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`,
  `X-Frame-Options: DENY`, `Cross-Origin-Opener-Policy: same-origin`, and a `Permissions-Policy` that
  denies camera, microphone and location. The API does not send HSTS; the administrator's proxy can.
- **Content-Security-Policy** on the app's pages: scripts, styles, fonts and API calls from the same
  origin only (no inline or eval scripts; inline styles are allowed); images from any https address
  and `data:`; audio and video from https; frames from `https:` and `http:` for the reader's players
  and originals (below); no plugins, no `<base>`, forms only to the same origin, and the page can't be
  framed.
- **Request bodies.** A body must keep arriving: a stalled or trickling one is dropped. Signed-out
  bodies are at most 64 KB and signed-in bodies 1 MB unless a route allows more (a browser capture,
  8 MB; imports stream to disk). Bodies held in memory are budgeted per account and per network
  address ([self-hosting](self-hosting.md#security-notes) has the figures).
- **Rate limits** are counted in the API process's memory and reset when it restarts, except sign-up
  capacity and assistant token refreshes, which are counted in the database. Behind a reverse proxy
  `PURSS_TRUST_PROXY` names the proxy that may say who the visitor is (only its right-most
  `X-Forwarded-For` hop is used); without it, every visitor shares the proxy's address.
- **No stored addresses.** PURSS stores no visitor's IP address in its database. The only trace is the
  salted hash used by the sign-up limit, kept for an hour.
- **The hosted service's request log.** The reverse proxy in front of purss.app (Caddy, configured on the
  server, not part of this repository) writes one JSON line per request to `access.log` in its data volume:
  time, client address, method, host, path, status, size, duration, `User-Agent` and `Referer`. Query strings
  are cut off; the secret part of `/optout/…`, `/report/…` and `/feed/…` paths is replaced with `REDACTED`;
  cookies, `Authorization` and every other header are not logged. Files roll at 10 MiB and are deleted after
  14 days. It is read only to find abuse and faults. Visitors who reach the server over IPv6 are logged
  (and counted by the rate limits) as the Docker gateway address `172.18.0.1`, because Docker's IPv6 port
  forwarding hides the real address. An installation that runs its own proxy decides for itself
  whether to keep such a log.

## Administrators and the audit log

The administrator role is separate from owning an account. The first account claims it with the
setup code; invitations and signing up through a sign-in provider never grant it. An administrator grants or removes it
for another account with a recent sign-in. An administrator can't suspend their own account or remove
their own role, and the last active administrator can't be removed or suspended. A suspended
account can't sign in and its sessions, apps and codes end at once (assistants stop being accepted and
resume with the account).

The Administration area has fixed, audited operations: health, jobs (retry or cancel), accounts
(display name, email address, status, storage use, limits, and when the account last used the app in
the foreground, to within a few minutes), invitations, reports about published pages and about what was sent with Send, counts per sender, pausing a sender,
Smart filter and assistant switches, the installation's news and the audit log. It shows no item
titles, reading history, notes, tokens or sign-in details; the one trace of what accounts follow is
the bridge log's list of failing public sources (a Telegram channel name, for instance), kept with no
account, and the counts of which routes link lookup used (the way a source was found and the way the person got to the
lookup, as two ids from fixed lists, with how many were offered and followed; no account, address or title). It has no impersonation, content browser, database console, shell, generic fetch proxy or
token viewer. The one piece of content an administrator sees is a reported public page, shown as
visitors saw it in a sandboxed frame with its links disabled.

**Audit log.** Each event has a time, the acting account (none for a visitor or a host-level command),
an action, a target, an outcome and an optional detail. It covers sign-ins and failures, changes to
sign-in methods, password and address changes, app connections and revocations, assistant tokens and
grants, invitations, administrator changes, exports and imports, publishing, reports and takedowns,
account deletion, and administrator CLI commands (`cli_*`). It holds no content, secrets or IP addresses;
addresses are masked and error texts are redacted. PURSS never deletes audit events, and they keep
the bare account id after an account is deleted.

## Connected apps

The mobile and desktop apps (client kind `mobile`) and the browser extension (`extension`) are other
programs, so they can't use the session cookie and its same-origin and CSRF checks. They connect with
a code and PKCE, then use a device token. The kinds, return addresses and permissions are fixed in
code: there is no client registration or setup for an administrator.

1. The app makes a random verifier and sends only its SHA-256 challenge (`S256`; no other method) to
   `/connect` in the system browser, with its kind, return address, state and device name.
2. The person signs in there, checks the kind, return address and name, and approves with a POST that
   passes the browser checks above and needs a recent sign-in. The page can't be framed.
3. The browser goes to the app's return address with a one-time code, `state` and `iss` (the installation's
   origin, so an app that knows several can tell which answered).
4. The app posts the code and its verifier to `/api/connect/token` and receives the device token once.

- **Return addresses** are checked against fixed rules before anything is shown or issued, so the
  page can't be an open redirect. `mobile`: exactly `purss://connect`. `extension`:
  `https://<32 letters>.chromiumapp.org/…` or `https://<40 hex>.extensions.allizom.org/…` with no
  query, fragment, port or credentials. Firefox's loopback form is refused: any local program could
  listen there. A malicious app on the device that registers `purss://` is a residual risk of any
  custom scheme; without the verifier it gets nothing from a code.
- **Codes.** Redirect codes are 32 random bytes; the code typed in by an app that can't receive a
  redirect (Safari) is 12 characters from a 31-letter alphabet, about 59 bits. A code lasts 5
  minutes, is single use, is stored as a SHA-256 hash, and is bound to the challenge, the kind and
  the exact return address. Any failed exchange burns it, so whoever intercepts one gets one try.
  The verifier is compared in constant time. Exchanges are limited to 30 per 10 minutes per address
  and approvals to 30 per 10 minutes per account.
- **Tokens.** `purss_dev_` plus 32 random bytes, shown once, stored as a SHA-256 hash, looked up on
  every request, so revoking one applies to the next request and closes that app's open event
  stream. A token stops working 90 days after its last use (the last use is written at most hourly),
  and an account has at most 20. There are no refresh tokens: PURSS doesn't rotate a device token, so
  one lasts until it is revoked or goes 90 days unused. Revocation: Settings → Connected apps, the app
  itself, suspension, a password reset (by email or from the administrator), and deleting the account.
- **Reach.** The mobile and desktop app's token is a full sign-in: a token of an administrator's account acts
  as an administrator, and it has its own "confirm it's you" clock that confirming refreshes. The one
  thing it can't do is approve another app's connection or an assistant's sign-in; those belong to the
  browser that app opened. The extension's token reaches an exact list of routes (read its session, baskets and
  collections; look up, search, keep a link or a page's text, find and follow a source; disconnect
  itself) and is never an administrator or a recent sign-in. The check runs on the route the router
  matched, and routes answer only their canonical path (no empty segment, trailing slash or encoded
  slash), so no other spelling reaches a route the check didn't see.
- **Bearer requests skip the Origin and CSRF check** because forgery needs a credential the browser
  attaches by itself, and a browser never attaches this one. A bearer request ignores cookies, and an
  invalid token is refused, never replaced by a cookie. A device token sent from any other web page is
  refused.
- **CORS** is answered only for the apps' own origins (`capacitor://localhost`, `https://localhost`,
  `http://localhost`, `tauri://localhost`, `http://tauri.localhost`, and `chrome-extension://`,
  `moz-extension://` and `safari-web-extension://` pages, whose ids aren't pinned), only for requests
  that carry a token and the endpoints an app uses before it has one (server information, the code
  exchange, signing in and creating an account), and never with credentials. The list grants nothing
  by itself: without a token, a request from an app origin is an ordinary cookie request and fails the
  Origin check.
- **Storage.** The mobile app keeps the token in the Keychain (this device only) or the Android
  Keystore; the desktop app in the system credential store (a file readable only by the person's own
  operating-system account where there is none); the extension in its local storage, never synced and sent only as a bearer header.
- **Addresses.** The apps and the extension use `https` for an installation, and plain `http` only for this
  device, private and shared ranges and local-only names, with a warning when it isn't loopback.
- **Phishing and persuasion.** A link that starts a connection for someone else's app meets an approval
  page that names the kind and the return address, needs a recent sign-in and says to connect only what
  you started. A code is bound to the challenge of whoever started the request, so reading one out to
  someone else gains them nothing unless they hold its verifier.
- **Sign-in providers in an app.** An app can't show a sign-in provider's page (Google refuses embedded web views),
  so it asks for a single-use ticket (5 minutes) and opens the system browser. That browser changes
  nothing: it hands a single-use code back to `purss://connect`, and the app redeems it with its own
  token and a verifier only it holds. A ticket address handed to someone else can't attach their
  identity, and a stolen token can't have the person confirm for it.

## Browser extension

The manifest asks for `activeTab`, `scripting`, `storage`, `contextMenus` and (not Safari)
`identity`, plus an optional `tabs` permission that is requested only when the person turns on the
toolbar mark. It has no host permissions, declares no content scripts and has no cookies or web
request access. A page is read only when the person opens the popup or the right-click menu on it.

- The extension sends addresses, never feed contents, and only to the installation it is connected to. The
  server does the fetching, through the rules above.
- Deep links and bookmarklets only open a page of your PURSS: Add source fills in an address and waits for
  Find; Keep asks which basket and waits for a press. A site that links to a deep link can't make the
  server fetch anything.
- The toolbar mark, which looks up each page opened in a normal window, is off by default, skips
  private windows, and caches answers for 10 minutes.
- Connecting checks that the answer carries the attempt's `state` and names the installation it was started
  against (`iss`), and that the installation's own information names the address typed, so a code from
  another attempt or another installation is not exchanged.
- A browser capture sends the readable text of a page as the browser showed it, which can include
  pages behind the person's own sign-in. It is on request only, at most 2,000,000 characters and 8 MB
  of body, 60 per 10 minutes per account. The server fetches nothing, sanitizes the HTML again with its
  allowlist, stores it labelled as the person's browser showed it (it can't confirm the page matched
  the original), keeps at most one per item, and counts it against storage.

## Assistants

Assistant access (the `/mcp` endpoint) is off until an administrator turns it on for the installation
and a person turns it on for their account. [Assistants](assistants.md) has the tools and endpoints;
this is the security model.

- **Who it acts as.** The token's account, never an administrator and never a recent sign-in. The
  tools can't delete anything permanently, publish, export, change sign-in methods or administer
  ([what is not offered](assistants.md#what-is-not-offered)).
  Cookies are ignored at `/mcp`, and a request with another web origin is refused (DNS rebinding).
- **Personal access tokens.** `purss_mcp_` plus 32 random bytes, stored as a SHA-256 hash, at most 20
  per account, created only with a recent sign-in, with a level of read or read and organise and an
  optional expiry. 120 calls a minute per token; write calls are audited.
- **OAuth.** On in hosted mode (over https) and off elsewhere unless `PURSS_ASSISTANT_OAUTH=on`, which
  needs an https origin. Authorization code with PKCE (S256), no client secret and no registration:
  an assistant names itself with a client ID metadata document at an https address, which the server
  fetches through the fetcher above (5 kB, 5 seconds, no redirects, status 200 only, 30 uncached
  fetches per account per 10 minutes, cached up to a day) and only when a signed-in person's consent
  page asks. The document must list the return address; matching is exact, except any port on
  `localhost`, `127.0.0.1` and `[::1]`. The consent page shows the client's own name (stripped of
  control and direction-changing characters, at most 80) next to the host that vouches for it and the
  host the code goes to, warns for loopback return addresses, and approving needs a recent sign-in (30
  per 10 minutes). The person may allow less than asked, never more.
- **Tokens.** Access tokens (`purss_oat_`, 32 random bytes) last an hour. Refresh tokens
  (`purss_ort_<grant>.<generation>.<nonce>.<mac>`) rotate on every use; the mac is an HMAC-SHA256 under
  `secrets/oauth-refresh-key`. A refresh token used a second time, or an authorization code used a
  second time, revokes the whole grant, which detects a copied token whichever holder uses it. Only
  hashes of current tokens are stored, and a refresh token can end a grant only with a valid mac, so a
  grant id (which Settings and the audit log show) isn't enough. A grant ends 90 days after its last
  refresh; an account has at most 20; refreshes are limited to 30 an hour per grant and 120 an hour
  per account. Revoking either token at `/oauth/revoke` ends the grant.
- **Audience.** A grant records `<origin>/mcp` and `/mcp` accepts only tokens for its own current
  address; OAuth tokens are never accepted on `/api`, and device tokens never on `/mcp`. Changing
  `PURSS_PUBLIC_ORIGIN` ends every grant.
- **Switches and events.** Turning an account's assistant switch off revokes its tokens and grants; a
  password reset signs it out of all of them; suspension stops them at once; deleting the account
  deletes them. There are no CORS answers on the OAuth endpoints.
- **Audit.** Approvals, grants created and revoked (with reasons), token creation and revocation,
  switches, and write calls.
- **Prompt injection.** Publisher text is returned labelled as the publisher's and the server's
  instructions tell the assistant to treat it as data. Write tools exist only for read-and-organise
  grants. One of them, `find_sources`, makes the server fetch an address the assistant supplies
  (`follow_source` then has FreshRSS poll what it found), within the address rules above. What an
  assistant reads leaves the server for its AI provider.

## Stored content, frames and public pages

**Text from outside.** Feed text, captures, browser captures and imported text are sanitized with an
allowlist on the way in, and the reader renders what is stored. Scripts, event handlers, styles,
forms, frames, objects, SVG and every attribute outside the list are dropped, only `http`, `https`
and `mailto` addresses survive, links open with `noopener noreferrer nofollow`, and images are sent
without a referrer. The Content-Security-Policy is a second layer. Source icons, episode covers and kept pictures are
fetched and served by PURSS; images inside articles load directly from the publisher, so the
publisher sees the reader's address (not the page they came from).

**Originals in the reader.** A browser refuses a frame when the page's headers say so, and the frame
can't report it, so `GET /api/frame-check` reads the headers on the server (through the fetcher, 16 KB,
8 seconds) and judges them against the installation's origin the way a browser would. Only a successful answer
counts, a download is never framed, and an https PURSS never frames plain http. Answers are kept 6
hours (5,000 at most), per account, and a check that has to read a page is limited to 300 per 10 minutes
per account. A frame is sandboxed (`allow-scripts allow-same-origin allow-forms allow-popups
allow-popups-to-escape-sandbox`, never `allow-top-navigation`); it is another origin, so it can't reach
PURSS, and PURSS's own pages refuse to be framed. A video player loads in a frame after the person
presses play, with a similar sandbox; an Instagram post's embed loads when the post opens. In the
mobile app the page policy narrows frames to the video players, and originals open in the system
browser's tab.

The desktop app shows other pages in a second web view that reaches no app command (no capability
names a remote address, and the command handler refuses every web view but the main one), loads only
`http` and `https` pages on hosts other than `localhost`, and keeps its storage in memory only, so
sites start signed out and nothing outlives the app. Downloads go to the default browser.

**Public pages and feeds.** A basket or collection is private until the person who made it chooses Publish. The
review shows the exact page and what becomes public before anything is published.

- Visitors see each item's title, link, a short plain-text summary, source name and date, and the
  person's public note. Never reading state, annotations, readable copies or anything else of the account.
  Items of private sources and links that carry a key never show, and filter collections whose rules
  read reading state can't be published.
- The address is the title plus 12 random letters (60 bits). An unlisted page is not access control.
  Pages ask search engines not to index them unless the person chose listing, which asks for its own
  confirmation. Item links are `nofollow`.
- Pages and feeds load no scripts or outside resources (`default-src 'none'`) and set no cookies. A page laid out as
  cards also shows its items' pictures, loaded by the visitor's browser from the publishers over https with no
  referrer (`img-src https: data:`); a picture that may only be shown from a stored copy (Instagram's) is left out.
  Its sources' icons are written into the page as `data:` pictures, so nothing is loaded from this server. A list
  loads no pictures.
- The curator's custom CSS (at most 20,000 characters) styles only the page above the bar: it sits in
  `@scope (.page)`, the box that fills the screen above the bar, so it can't reach the page's root boxes or the bar
  (who published the page, where it was made, the report link). That box sits in one of the page's own, which no
  margin can shrink below nothing, so the bar always follows it. It is in its own cascade layer between the page's styles and the bar's locked
  rules, which come first, so their `!important` rules beat every custom rule as a second guard. CSS
  that could load something (`url(`, `image(`, `image-set(`, `@import`, `@font-face`, …), contains `</` or a
  backslash, or has unpaired brackets, an unclosed string or comment is refused when saved; brackets are read as a
  browser reads them, so custom CSS can't close its scope or layer or swallow the locked one.
- Pages and feeds are cached for at most 60 seconds, so pausing, stopping or a takedown reaches visitors within a
  minute. Pages already fetched can't be recalled. Suspending or deleting an account pauses its
  pages.
- Reads are limited to 120 a minute per address. Each page links to a report form that posts only to
  itself and keeps the reason, the explanation and an optional contact, never the visitor's address:
  5 reports an hour per address and 50 open per page, past which reports are thanked but not stored.
  Every administrator gets one bell notification per page a day.
- An administrator reviews the page as visitors saw it. Taking it down needs a recent sign-in and a
  reason, pauses it at once, closes its open reports and tells the person who published it, who keeps the basket but can't
  publish it again until an administrator restores it. Each step is audited. The audit log
  names these actions `share_create`, `share_publish`, `share_pause`, `share_stop`, `share_report`,
  `share_report_dismiss`, `share_takedown` and `share_restore`: it is never rewritten, so rows
  already in it keep the ids they were stored under.

## Email

Outgoing email is optional and off unless the administrator sets an SMTP server. STARTTLS is required by
default (`PURSS_SMTP_SECURITY` can be `tls` or, for a relay on a private network, `none`).

- Links are 32 random bytes, stored as SHA-256 hashes, single use, and tied to the address they were
  sent to (a change of address afterwards voids them). Confirmation and sign-up links last 48 hours, reset
  links one hour; a replacement voids unused older ones. An address change takes effect only when the
  link to the replacement address is used, and the old confirmed address is told.
- A message sent after a request (sign-up, confirmation, reset, notices) is first written to a queue,
  sealed with AES-256-GCM under `secrets/mail-queue-key`, so the database alone never holds a usable
  link, and a restart doesn't lose it. It is retried from 30 seconds doubling to 15 minutes, for up to
  a day. The server stops at start if the key can't be made. Invitations and the test message are sent
  while the person waits and not queued.
- The send log keeps the kind, a masked address (`a•••@example.com`), the outcome and an error code,
  never a body, subject or link, and is purged after 90 days. Spent links are purged after a day.
- Digests and reminders are sent only when the person keeps them on and to a confirmed address. They
  carry titles from the account's own library (a digest leaves out private sources' titles).
- Send's email (below) is the one message that carries words nobody at the recipient's end chose. It has its own queue and
  lane, which waits for account mail, and its own health, so its faults never change what open sign-up checks.

## Send

Send lets a signed-in person email one thing (an item of theirs) to one address, with an optional
note. If an account holds that address, the same thing also arrives there as a card. There is no inbox, reply, receipt or chat, no
bulk sending and none by assistants, and nothing is sent from the offline outbox: a send can't be undone, so it is never queued on a device.

- **Who sends.** An account with a confirmed address that isn't suspended, being deleted or paused by an administrator. Senders are never
  anonymous: the email shows their name and confirmed address, replies go to that address (`Reply-To`), and the dialog's one line says they see their name and email.
- **What is sent.** The card is projected on the server from the sender's own id, from an allowlist of public fields (title, a summary of at
  most 280 characters, the source's name and colour, the thing's address and the address that follows its source). Private sources and their items,
  addresses that carry a key (a user name, or a path or query piece that names a credential such as `token`, `api_key`, `password`
  or `sig`, whatever its length, as a `name=value` piece or as a segment with another after it; a path is decoded until it stops changing, and one that can't be decoded is refused), that name this machine or a local network or a reserved or special-use name (`.local`, `.internal`, `.test`, `.example`, `.invalid`,
  `.onion`, `.home.arpa`, `.lan`, `.corp` and the like, or no dot at all) or a private or reserved address, that use the port of a service that isn't the web, or that are a
  `bridge:` descriptor are refused, and no address keeps a fragment (it could carry a key or be an app's route). The check is on the address's text: nothing is looked up
  for a send, so a public-looking name that points at a private address is not caught here. The card's Open original is the item's own address; the follow address of its source (what the source's name on the card looks up) is
  its public http(s) feed, or, for a bridged source, its page when the connectors' own offline reading of that page names the same source; otherwise there is none. Only an item is a kind of thing that is sent: a source, a basket or a collection is not (publishing is a separate feature with its own page). A note is one line of at most 280 characters that can't hold a web address; that is an extra, not the boundary.
- **Cleaned text.** Control, line-break and direction characters, zero-width spaces and the like are removed from every string someone else chose
  (the sender's name and note, the title, summary and source's name) when it is stored; in the email each is escaped and, wherever a word reads as
  a web address (a scheme, `www.`, a name with a top-level domain, an email address), broken with zero-width spaces so no mail program
  makes a link of it, in the text and the HTML part alike. The email's only links are its two equal buttons (Open in PURSS, Open original, with
  the host shown beside it), the follow page of the item's source, the opt-out and report pages and, on a hosted installation, the product's website (PURSS in the footer); its only pictures are the app icon in the header and the source's icon, both carried by the message and shown by `cid` (each under a Content-ID of its own, a message identifier made from the send's id and the installation's host), never loaded from anywhere; its subject is fixed and holds no word of the sender's or the publisher's. Its last line is
  "Sent with PURSS · Stop these emails · Report", the last two being those pages' links (and, hosted, PURSS the website's); it holds no sentence about itself, its sender or whether it was checked.
- **No difference for the sender.** Accepting a send depends only on the sender's own data and the request, and always answers
  `{ ok: true }`: whether the address has an account, is confirmed, is blocked, receives sends or has opted out, whether the address or the
  installation has had enough, and whether anything was delivered are decided afterwards and kept nowhere the sender can read, in nothing charged to their
  storage and in no event on their stream. A test runs the same send in two installations, with and without an account behind the address
  in each of these states, and compares everything the sender can read byte for byte. The same request sent again (its id and its content, kept as an HMAC under the
  Send key, never a plain hash) is answered first, as it was, whatever has changed since (a pause, a hold, a limit); another request under a used id is refused; every other request
  meets the rules in order: the pace limit, availability, then a queue or disk that is full, which gets one answer for everyone (`503 send_busy`, whatever the address), and then the request itself.
- **Limits.** Per sender, over a rolling 24 hours, counted from the attempts in the database (so a restart forgets nothing and forgetting an
  address changes nothing): sends, and addresses not sent to before. Hosted installations fix them by plan; self-hosted ones set them. Three
  sends to one address a day are made across all senders, and the installation has a daily ceiling; those two drop a send silently, and count
  records that name an address's HMAC and a time and no sender or send, kept 24 hours, so deleting an account or its sends gives nothing back. A send not yet decided or a message not
  yet sent that is more than a day old is dropped by the maintenance step whether or not anything is draining. The installation accepts at most 500 sends in ten minutes and 5,000 in a day
  (more when its ceiling is set higher), counted from rows written when a send is accepted that nothing afterwards changes, so a `503 send_busy` never tells anything about an address; the queue can only hold what was accepted. A person holds at most 1,000
  cards (received and imported together, as an export and an import hold them): past that no card is made and the email still goes. The one
  sentence a sender is shown is "You've sent a lot today. You can send again tomorrow." Limits are in no plan, pricing or user text:
  [self-hosting](self-hosting.md#send) is where administrators read them.
- **A person's controls.** A member may turn receiving off (*Settings → Notifications and New*), block a sender (no more cards from them; the email still
  goes), report a card (illegal content, spam, harassment, privacy or other: a send is a link, so copyright isn't offered; a report made before this keeps its reason), and remove it. Anyone may opt out from the email: of all Send email to the address, or of one sender's. An opt-out and a block made from an email
  are kept as an HMAC of the address under `secrets/send-key`, never as the address.
- **The links.** `/app/sent#<token>` is a bearer link: the token (32 random bytes, kept as SHA-256) sits in the fragment, which no server, proxy or
  scanner sees. The page takes it out of the address before any other code runs and shows the card at once, reading the preview with a POST (the token in the body) that is not cached and sends no referrer; anyone the
  email is forwarded to can open it. The token is held in memory only: never in the address, the history entry's state, storage, a cookie, a log or a sign-in's `next`, so nothing is written down and nothing can be restored for the wrong account. The link works in the tab it was opened in, for the entry that opened it: after a reload, going Back or Forward (also between two links opened in one tab), leaving the page, or the browser hiding it or bringing it back from its back-forward cache, the page says to open the link in the email again.
  Reading changes nothing and makes no card (a signed-in account that wants it uses the ordinary keep or follow). A link stops when the
  sender leaves, or after 90 days. The opt-out and report links carry a sealed token (AES-256-GCM under
  the Send key) for one address and one purpose. Their pages sit outside `/api`, are served before any session is looked up, read no cookie,
  take only a small form (so a mail program's one-click POST works, with no Origin or CSRF check, which only guard a session), never redirect, answer the same for a
  good token and a bad one, and change nothing on a GET (a scanner opening them does nothing). Their tokens are in the address's path, so a reverse proxy's access log holds
  them; each can only stop email to, or report an email to, the one address it was made for. `List-Unsubscribe` and `List-Unsubscribe-Post` are
  sent only when the administrator says (`PURSS_SEND_ONE_CLICK=1`) that DKIM covers them and the installation's address is https; PURSS can't tell whether it does.
- **Notifications.** A card's notification (the bell, a browser alert, a phone's notification with titles shown) reads "<name> sent you <a|an> <type>", the type being the item's kind (article, video, paper, post, podcast episode or link), and the body the full title. A phone's notification and a browser alert without titles shown say "Someone sent you something", with no body, and a phone's carries only the card's id.
- **The lane.** A message is sealed in its own table (`send_queue`), sent one at a time after account mail, claimed before it is handed to the server
  (the claim checks opt-outs, the sender, the thing, expiry and the on and hold switches again), retried only when the server positively didn't take it (its address couldn't be
  connected to or its name found, the login or TLS was refused, or it answered 4xx to MAIL FROM, an address or DATA), and never sent again otherwise: a server that closes or resets the connection after
  taking the whole message looks, to the mail library, like one that never opened it, so a close or a reset is never taken as "not taken". The pause between two messages holds across calls, and account mail is looked at again after it. Account mail keeps its own retry rule. Message-IDs are stable per send. The administrator's SMTP server and its reputation are
  shared with account mail: a flood of sends could cost deliverability. The ceiling, the per-sender limits, the pause and `PURSS_SEND=off` are the controls; separate SMTP settings for Send are not built.
- **Reports and administrators.** A report (from a card or an email) keeps the card as it was reported, the note, the reason and the sender. Administrators see
  those, and counts for each sender (attempts, new addresses, reports, refusals, opt-outs), never what a sender sent otherwise or to whom. They can dismiss
  a report and pause a sender, with a reason and a recent sign-in. An email reports a send once; the report and its audit event are written together and name no token and no address. The audit log names these actions `send_report`, `send_report_dismiss`, `send_block`, `send_pause`,
  `send_resume` and `send_hold_clear`.
- **Keys and holds.** `secrets/send-key` makes the address HMACs and seals the opt-out and report tokens; its fingerprint is kept in the database. A key
  that is missing while an opt-out or a fingerprint exists is never made again, a different key and a restore each put Send on hold, and an administrator
  clears the hold (with a recent sign-in), knowing that opt-outs made after the backup being restored are lost with it. Clearing it never deletes an opt-out or a block by address: their rows stay and match again if the original key comes back (until then they match
  nothing, so an address they protect can get email again). Clearing it on a key that isn't the one the waiting messages were made under drops those messages (they carry links sealed under the old key) and says how many; with the original key back it drops nothing, and a restore's hold drops what was waiting.
  A restore does all this to a staged copy and renames it into place last (a restore that fails leaves the database that was there, and its log files, as they were), and replaces every send's preview token: old preview links (`/app/sent#…`) stop working after a restore. The opt-out and report links keep working as long as the Send key came back with the backup (they are sealed under it, not looked up by a stored hash); without the key they record nothing, and Send is on hold anyway. For an email sent after the backup only the opt-out from everyone still works: a report, or an opt-out from one sender, needs the send's row, which the restored database doesn't have. Without a key, nothing records an opt-out. An opt-out or report page acts only on a bounded form (urlencoded or multipart) that says what it wants; any other kind of body does nothing.
- **Archives.** An export carries the addresses a person sent to and the cards they hold; an import makes cards only, cleaned again, with every address checked again, for the kind that is sent (an item). A card of any other kind, or one that isn't safe to show, is left out and counted in the import's `leftOut`; it never stops the file.
- **What is stored.** A sender's remembered addresses are in the database as typed, in lower case, until they forget them; a non-member's address is
  nowhere else readable: the email, with it, is sealed until the send is decided, and the send log keeps a masked address. Sends, links and cards expire after 90
  days. Deleting an account stops what it sent and removes its sends, counts, remembered addresses, cards and blocks; cards others received stay theirs.
- **Limits of these controls.** The link is a bearer link, and a forwarded email carries it. Dispatch takes place after the answer, so the sender's request takes the
  same time whoever the address belongs to, but nothing here claims to hide a difference that load on the machine could show. A person who has been sent
  something can't recall it. PURSS does not check what the publisher's page says; Send shows its words and its address, nothing more.

## Updates of the mobile and desktop interface

The mobile app (and the desktop app, at its own native level) shows an interface they download from
the installation they are connected to, so small changes reach them without a store release. The product image
packs the build of the interface it runs, and `GET /api/app/bundle` offers it with its version,
native level, SHA-256 and size; only the zip on offer is served.

- **Who may push code.** Any installation the app is connected to. Bundles are not signed. The official
  installation's updates install without a question. Any other installation is asked about once, the first time it
  offers an update (closing the question counts as *Don't allow*), and the answer, kept per installation, can
  be changed in Settings → This device.
- **What that means.** A downloaded interface is code that runs in the app with the app's access: a
  malicious installation's interface can read what is typed into the app's screens and use the connection's
  token. It can't use another installation's data by itself, because the app holds one connection's token at
  a time. Reinstalling the app or clearing its data removes a downloaded interface.
- **Fit.** Each build records the native level of the app it was made for, and the app installs a
  build only when that level equals its own. A fingerprint of the native side (the Android and iOS
  projects, the plugins and the Capacitor configuration) is stored next to the level, and a test fails
  whenever it changes until a person decides whether the interface depends on the change.
- **Integrity.** The plugin checks the zip against the offered SHA-256, which catches a damaged
  download but not a malicious installation. Plain `http` is allowed for an installation on the local network, where
  anyone on it could swap the download.
- **Rollback.** An interface must report that it started within 15 seconds or the previous one is
  restored and that version is never installed again. Updates switch in at start, or when the app is
  shown again after an hour away with nothing playing. Disconnecting returns to the interface the app
  was installed with.
- **No third party.** The updater plugin's own service is not used: its update, statistics and
  channel addresses are empty, so no check or statistic leaves the app.
- **Desktop.** The page checks the SHA-256; the Rust side unpacks only names that check out, under a
  size cap (200 MB, 5,000 files) and only a build for the app's level, and rolls back an interface that
  doesn't report started within 15 seconds.

## Hosted service

On the official hosted service (`PURSS_MODE=hosted`):

- Open sign-up exists only when configured, with a working mail server (re-checked every 10 minutes
  while failing), and under the limits above.
- Where a billing service is configured, paid subscriptions are handled by it. PURSS stores no card
  details and trusts the service for one thing: which of Free, More and Even More an account is on. The hand-off is a
  signed ticket valid for 10 minutes; the service's callback is an HMAC-SHA256 signature with a shared
  secret of at least 32 characters, accepted within 5 minutes of its timestamp and only once. It can
  never change an administrator or an unlimited account.
- An administrator with host access can technically read stored content, as for any installation. The administrator
  tools in the app show health, jobs and storage use, not items.

## Optional features and what they send

- **Discovery** (hosted only) suggests sources that people who share follow together. Only accounts
  with sharing on (`discoveryShare`, on unless switched off) count, and an account that doesn't share
  gets no suggestions. Private sources, manual sources and followed published pages never count. A source
  enters the aggregate only when at least 10 accounts follow it and a pair when 10 follow both; the
  tables hold counts with no account, counts never leave the server, and a suggested
  title and site must each be used by at least 10 followers.
- **Smart filters** send, for each post of a filtered source (and for the latest posts when the person
  tries a filter), the post's title, source name, author, stored excerpt (about 300 characters) and the
  person's own words to the Jev address the administrator fixed (TypeSafe's by default, or OpenRouter's),
  with redirects refused. Pages are never fetched for it. The key is set only by an administrator (with
  a recent sign-in), kept in `secrets/jev-server-key` and shown by its last four characters; people
  never hand the server a key. A filter on a private source sends that source's post text too, because
  filters are turned on per source. Jev has no tools and answers only probabilities.
- **Phone notifications.** A phone registers a random handle from the push relay with its installation. When
  a notice reaches the bell, the installation asks the relay to wake that handle (a POST through the fetcher,
  10 seconds) and the relay asks Google or Apple for a push with no text. The phone then fetches the
  text from its installation with a credential (`purss_push_…`, stored hashed) that reaches only that phone's
  waiting notifications. The relay, Google and Apple learn that an installation has something for that phone,
  never what. A handle is the only credential `notify` needs, so anyone who learns one can wake that
  phone, within the relay's rate limits. `PURSS_PUSH_RELAY_URL=` turns it off.
- **Lookups for finding sources.** When no feed is found, a page's address (without query string, and not one
  that looks private) can be asked of Wikidata, an ISSN of Crossref, and a name typed into Add
  source's search of Wikidata (for websites) and of Apple's podcast directory. A JSTOR journal page makes the
  server read JSTOR's public list of its journals, at a fixed address with nothing of the lookup in it. Requests to Wikimedia's
  sites name the project's public site in their User-Agent (`PURSS/0.1 (https://purss.app; feed
  reader)`), as Wikimedia's API rules ask of clients; it names the software, not the installation or a
  person. Every other request sends the generic `PURSS/0.1 (self-hosted feed reader)`.

## What the administrator can see

Anyone with access to the machine that runs PURSS (the server's file system, its containers, its
database, its backups) can read:

- **The product database**, in plain SQLite: every account's email address and display name, the addresses people remembered for Send, items,
  readable copies, browser captures, notes, highlights, baskets, sources, reading state and settings.
  It holds only hashes of passwords, setup codes, invitations, sessions, tokens, codes and email
  links, and public keys of passkeys.
- **The secrets folder:** the signing and encryption keys, the service token, the Jev key, the
  private feed addresses and the FreshRSS credentials, as plain files readable by the services
  (modes 0600 and 0640).
- **The engine's data volume**, which holds each account's subscriptions (private feed links included)
  and recent entries.

PURSS doesn't encrypt the database, the FreshRSS volume or backups. `scripts/backup.ts` copies a
consistent snapshot of the database, and with `--include-secrets` the secrets folder too; such a backup
must be protected like a password ([Backups](storage-and-retention.md#backups)). Disk encryption and
file permissions are the administrator's to set.

An administrator with host access can also make a password reset link for any account that has a password,
administrators included, and sign in as it. That is recorded as a host-level audit event with no actor,
and the account's confirmed address gets a "password changed" message once the link is used, but
nothing stops it. The Administration area's limits (no content, no impersonation) are product rules, not
protection against the person who runs the server.

Through the application, an administrator sees only what the administrator tools above show.
A visitor's network address is visible to the administrator's reverse proxy and network; PURSS doesn't store it.

Data leaves the server in these cases:

| What | Goes to | Controlled by |
| --- | --- | --- |
| Feeds, pages, icons, episode covers and pictures the person follows or keeps | The publisher, which sees the server's address | The person following the source |
| Article images, audio and video | The publisher, which sees the person's address; a video player loads from its platform after play | The person |
| Wake requests | The push relay, then Google or Apple, by handle without content | The person, per phone; the administrator |
| Post text for Smart filters | Jev (TypeSafe or OpenRouter) | The administrator's key and the person's filter |
| What an assistant reads | The assistant's AI provider | The person's switch and grant |
| Email, Send's included (the sender's name, confirmed address and note, and what was sent) | The administrator's SMTP server, then the recipient's mail provider | The administrator; for Send, the sender |
| Sign-in | The configured OpenID Connect sign-in provider, which learns that a sign-in happened | The administrator |
| Lookups when no feed is found, and names typed into Add source's search | Wikidata, Crossref, Apple's podcast directory, JSTOR's journal list | Automatic, only as described above; a search only when the person presses *Search* |
| Changes to a subscription (hosted) | The billing service | The administrator |

PURSS sends no telemetry. It calls an AI service only when an administrator has set a Smart filter key and someone has turned a filter on.

## Secrets on disk

All under `secrets/` in the data directory (mode 0700, files 0600 unless noted), never in the database,
exports, logs or job payloads:

| File | Used for | Read by |
| --- | --- | --- |
| `setup-code` | The first account's one-time code, until it is claimed | The administrator |
| `service-token` | The worker to the API's internal listener, the API to egress control | API, worker, egress |
| `engine-helper-token` (0640) | The worker's key to FreshRSS's admin helper | Worker, engine setup, FreshRSS |
| `engine-admin` (0640) | FreshRSS's administrator account | FreshRSS, engine setup |
| `engine-users/<id>` | Each account's FreshRSS API password | Worker only |
| `source-urls/<source>` | Private feed links | API, worker |
| `bridge-key` | Signing the addresses FreshRSS is given for bridged sources | API, worker, egress |
| `feed-trim-key` | Signing the addresses FreshRSS is given for big feeds | Worker, egress |
| `feed-key` | Recognising a private link followed a second time | API |
| `sign-in-key` | Signing the "known browser" values | API |
| `mail-queue-key` | Sealing queued mail | API |
| `oauth-refresh-key` | Signing assistants' refresh tokens | API |
| `jev-server-key` | The server's Smart filter key | API, worker |

[Backups and restore](self-hosting.md#backups-and-restore) says what to keep together. A restore
without `secrets/` ends assistants' OAuth grants, makes private sources ask to be reconnected, and
leaves queued mail unreadable.

## Limits worth knowing

- **No end-to-end encryption**, no encryption at rest by PURSS, and unencrypted backups: see above.
- **Rate limits** reset when the API restarts.
- **The API, worker and egress share the data and secrets volumes**, the worker and egress parse
  hostile pages and feeds, and FreshRSS holds every account's subscriptions. Isolation is by network
  and file permission, not by a sandbox.
- **Device tokens aren't rotated.** A stolen mobile or desktop token works until it is revoked or goes
  90 days unused; it can do what the account's person can do, except the changes that need a recent
  sign-in.
- **Export needs no recent sign-in** (6 an hour per account), so a stolen session or mobile or desktop
  token can export the library.
- **Interface updates aren't signed**, so connecting an app to an installation means trusting that installation's
  interface.
- **`find_sources`** lets an assistant with organise access choose addresses the server fetches.

## Reporting a vulnerability

Report problems privately, not in a public issue, through **Report a vulnerability** under the
repository's Security tab. [SECURITY.md](../SECURITY.md) says what to include and what to avoid
(other people's accounts and data, tests that slow the service down). Reports about the hosted
service and about the code are both welcome.
