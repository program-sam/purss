# Self-hosting

How to run and operate PURSS. [Host it yourself](install.md) is the step-by-step version for
a first installation; this page is the reference. [Architecture](architecture.md) explains the
parts named here, [Security](security.md) the threat model and the controls behind the
[Security notes](#security-notes) below, and [Storage and retention](storage-and-retention.md) what the
server keeps and how allowances work.

## Requirements

- **Local run:** Node.js 26 or newer, and podman (rootless works). The pinned FreshRSS image
  is pulled on first start if it is missing.
- **Docker Compose:** Docker Engine with a recent Compose v2 (the proxy overlay uses
  `!reset`). The containers are limited to about 1.7 GiB of memory together (API 1 GiB,
  worker 192 MiB, egress 192 MiB, FreshRSS 256 MiB, bridge 96 MiB). The API uses about 200 MiB; the rest is room for
  importing a large export, which is checked and applied whole. An export too large for that (roughly
  over 100,000 items) is refused with a message rather than imported. On a server with about 1 GiB of
  memory in all, lower the API's share in `.env` so a large import can't starve the other containers, for
  example `PURSS_API_MEMORY=384m`, `PURSS_API_HEAP_MB=256` and `PURSS_IMPORT_CHECK_HEAP_MB=128`: imports
  then go up to roughly a quarter of that size, and larger ones are refused. Applying an import runs as one
  transaction on the API's single thread, so the API answers nothing else meanwhile: seconds for most
  imports, around half a minute at 100,000 items, up to about a minute for the largest. More CPU cores
  don't shorten that pause. Each account may check 20 and apply 5 imports a day.
- **Disk:** keep more than 1 GiB free on the data volume. Below that reserve, PURSS
  pauses growth (see `PURSS_DISK_RESERVE_BYTES`).
- Outbound internet access for fetching feeds and pages.

## Running locally

```sh
npm install
npm run dev
```

`npm run dev` builds the web app, creates `data/secrets/service-token`,
`data/secrets/bridge-key` and `data/secrets/feed-trim-key` if needed, starts RSS-Bridge in podman (`node scripts/bridge.ts up`; on
127.0.0.1:8944, the image and settings Compose uses), the egress proxy and bridge router, starts
or resumes FreshRSS in podman (`node scripts/engine.ts up`), then the API and the worker. If
RSS-Bridge doesn't start, the stack runs without it and the services it fetches (Telegram,
Bandcamp and the rest) say they have no feeds; journals through Crossref
need only the bridge router and still work (see [Sources](sources.md)). Their logs share the terminal, each line prefixed with the process name.
Ctrl+C stops everything and removes the FreshRSS and RSS-Bridge containers (FreshRSS's data stays in `data/engine`).

- `npm run dev -- --keep-engine` leaves FreshRSS and RSS-Bridge running on exit.
- `npm run dev -- --no-build` skips the web build.

Open `http://localhost:8940`. Use `localhost`, not `127.0.0.1`: the API only accepts changes
from the exact origin in `PURSS_PUBLIC_ORIGIN` (default `http://localhost:8940`), and passkeys
are tied to that host name.

All state lives in `data/` (ignored by Git): `product.db`, `secrets/`, `engine/` (FreshRSS),
`egress/` (the bridge fetch log) and `backups/`. The server stores no audio or video files.

Local listeners, all on 127.0.0.1:

| Port | Service |
| --- | --- |
| 8940 | PURSS: web app, `/api`, public published pages |
| 8941 | FreshRSS (administrator web UI and GReader API) |
| 8944 | RSS-Bridge (development only; reached by the bridge router) |
| 8945 | Bridge router (signed source addresses for FreshRSS and the API's previews) |
| 8946 | Egress proxy (FreshRSS's only way out) |
| 8947 | Feed gateway (big feeds trimmed for FreshRSS) |
| 8948 | API internal listener (worker jobs; service token) |
| 8949 | Egress control (service token) |

Engine commands (`status`, `down`, `reset-confirm`) are in
[infra/engine/README.md](../infra/engine/README.md).

## Docker Compose

[infra/compose.yaml](../infra/compose.yaml) builds two images, the product image (API, worker,
egress and two one-shot setup steps) and a thin FreshRSS image, pulls a pinned RSS-Bridge image,
and runs:

| Service | Role | Networks |
| --- | --- | --- |
| `init` | Creates secrets and FreshRSS's install-time settings, then exits | none |
| `egress` | Egress proxy, feed gateway, bridge router, control listener; on the bridge network also the proxy and a DNS resolver for RSS-Bridge | internal, bridge-net, outside |
| `bridge` | RSS-Bridge, pinned by digest, with only the bridges PURSS uses; its only way out is egress | bridge-net only |
| `engine` | FreshRSS with the fixed admin helper | internal only |
| `engine-setup` | Checks the proxy setting and administrator sign-in once FreshRSS is healthy, then exits | internal |
| `api` | Web app and API | internal, outside (plus the proxy network in proxy mode) |
| `worker` | Background jobs | internal, outside |

Volumes: `data` (product database, bridge fetch log, backups), `secrets` (service
token, engine helper token, bridge key, engine administrator credentials, engine-user passwords, private source links, the setup code) and
`engine-data` (FreshRSS). FreshRSS can read only its admin helper's token and its administrator secret.

Settings go in a `.env` file at the repository root (ignored by Git). Compose reads only the
variables `compose.yaml` refers to:

| Variable | Default | Purpose |
| --- | --- | --- |
| `PURSS_PUBLIC_ORIGIN` | `http://localhost:8940` | The exact address people open (scheme, host, port) |
| `PURSS_HOST_PORT` | `8940` | Host port in localhost mode; change `PURSS_PUBLIC_ORIGIN` to match |
| `PURSS_BIND_ADDRESS` | `127.0.0.1` | Host address the port is published on; a LAN address opens it to the home network |
| `PURSS_PROXY_NETWORK` | `nginx_default` | Proxy mode: the reverse proxy's Docker network |
| `PURSS_MODE` | `self` | `hosted` adds plans, optional storage allowances and optional open sign-up |
| `PURSS_SIGNUP` | `invite` | `open` (hosted mode only, needs outgoing email): anyone can create an account |
| `PURSS_SIGNUP_DAILY_LIMIT` | `50` | Most open sign-ups accepted per day |
| `PURSS_DEFAULT_ALLOWANCE_BYTES` | empty | Hosted mode's allowance for new accounts; empty means no limit |
| `PURSS_SMTP_HOST` … `PURSS_MAIL_FROM` | empty | Optional outgoing email; see [Outgoing email](#outgoing-email) |
| `PURSS_SEND`, `PURSS_SEND_FROM`, `PURSS_SEND_ONE_CLICK`, `PURSS_SEND_DAILY_LIMIT`, `PURSS_SEND_NEW_ADDRESSES`, `PURSS_SEND_PER_ADDRESS`, `PURSS_SEND_CEILING` | empty | Send, emailing one thing to one address; see [Send](#send) |
| `PURSS_ASSISTANT_OAUTH` | empty | Assistants signing in with OAuth: on in hosted mode; `on` opts in when self-hosted (needs https) |
| `PURSS_PUSH_RELAY_URL` | unset | Phone notifications go through the project's relay; set it empty (`PURSS_PUSH_RELAY_URL=`) or `off` to turn them off |
| `PURSS_APP_ANDROID_CERT_SHA256`, `PURSS_APP_ANDROID_PACKAGE`, `PURSS_APP_IOS_APP_ID` | empty | The mobile app builds this installation vouches for, so they can use its passkeys; see [Configuration](#configuration) |
| `PURSS_DISK_RESERVE_BYTES` | empty | Free disk kept in reserve; empty means 1 GiB |
| `PURSS_API_MEMORY`, `PURSS_API_HEAP_MB`, `PURSS_IMPORT_CHECK_HEAP_MB` | `1g`, `640`, empty (384) | The API container's memory limit, its JavaScript heap in MB, and the memory one import check may use; lower all three on a small server (see [Requirements](#requirements)) |
| `PURSS_OIDC` | empty | Sign-in through sign-in providers such as Google; see [Signing in with Google or another sign-in provider](#signing-in-with-google-or-another-sign-in-provider) |
| `PURSS_SYNC_INTERVAL` | empty | Seconds between scheduled syncs per account; empty means 120 |
| `PURSS_JEV_URL`, `PURSS_JEV_MODEL` | empty | Jev's address and model for Smart filters; empty means TypeSafe's and the newest Jev |

Other variables from the [configuration list](#configuration) are not passed to the
containers by `compose.yaml`. To set them, add an `environment:` entry for the
`api` service (and `worker` where relevant) in a Compose file of your own, passed with another
`-f`.

### Localhost mode

```sh
docker compose --env-file .env -f infra/compose.yaml up -d --build
```

PURSS listens on `127.0.0.1:8940` of the host only. Reach it from another machine
through an SSH tunnel (`ssh -L 8940:127.0.0.1:8940 <host>`) and open `http://localhost:8940`, so
passkeys work.

### On a home network over plain HTTP

To let everyone in the house open it at the server's LAN address, set in `.env`:

```sh
PURSS_BIND_ADDRESS=192.168.1.20
PURSS_PUBLIC_ORIGIN=http://192.168.1.20:8940
```

Browsers refuse passkeys on plain HTTP outside `localhost`, so on such an address the app
doesn't offer fingerprint, face or screen lock: everyone signs in with their **email address and
password**, chosen during setup or when they accept an invitation. Anyone on the network can see traffic to a
plain-HTTP address; keep it to a network you trust, or put it behind HTTPS (below) to use
passkeys. Browsers also install the app and keep offline copies only over HTTPS or at
`localhost`, so on a plain-HTTP LAN address those features are unavailable. The Android and iOS
apps and the browser extension connect to a plain-HTTP address only on the local network (private,
CGNAT and link-local ranges, and `.local`, `.lan`, `.internal` and `.home.arpa` names), and say
that it isn't encrypted; anywhere else they need HTTPS.

### Behind an HTTPS reverse proxy

```sh
# .env
PURSS_PUBLIC_ORIGIN=https://purss.example.com
PURSS_PROXY_NETWORK=<your proxy's Docker network>
PURSS_TRUST_PROXY=<your proxy's container name, e.g. nginx-proxy-manager>

docker compose --env-file .env -f infra/compose.yaml -f infra/compose.proxy.yaml up -d --build
```

[compose.proxy.yaml](../infra/compose.proxy.yaml) removes the host port, joins the API to the
proxy's (external) network under the alias `purss-api`, and requires `PURSS_PUBLIC_ORIGIN` and
`PURSS_TRUST_PROXY`, the proxy's container name (`docker ps` shows it): only that container, not others on
the same network, can say which address a visitor has. Point the proxy at `http://purss-api:8940`. The proxy should:

- serve HTTPS at exactly `PURSS_PUBLIC_ORIGIN` and pass the `Host` and `Origin` headers through;
- append the client's address to `X-Forwarded-For` (nginx: `proxy_set_header X-Forwarded-For
  $proxy_add_x_forwarded_for;`, which Nginx Proxy Manager and Caddy do by default). Only the right-most hop is
  used, for sign-in rate limits, and only from the named proxy; `X-Real-IP` is ignored, since a proxy
  that doesn't set it passes on whatever the client sent;
- not buffer `/api/events` (a server-sent event stream; the API sends `X-Accel-Buffering: no`);
- pass `/mcp` and its `Authorization` header through unchanged, if assistant access is used, and
  with assistant OAuth on also `/.well-known/oauth-protected-resource…`,
  `/.well-known/oauth-authorization-server` and `/oauth/…`;
- pass `Authorization` headers and `OPTIONS` requests on `/api` through unchanged, and add no CORS
  headers of its own: the mobile app and browser extension use them (there is nothing to configure);
- allow request bodies large enough for imports (the import endpoint accepts up to 128 MiB) and for
  pages kept with their text from the browser extension (up to 8 MiB);
- add HSTS if you want it; the API doesn't;
- leave `/sw.js` and `/manifest.webmanifest` uncached (the API sends `Cache-Control: no-cache`), so
  a new version reaches installed apps promptly. Installing the app and offline reading need this
  HTTPS address.

### Reading the setup code

```sh
docker compose -f infra/compose.yaml exec api cat /data/secrets/setup-code
```

Locally it is `data/secrets/setup-code`. The API also logs where to find it at start-up while
the installation is unclaimed.

### Logs

```sh
docker compose -f infra/compose.yaml logs -f api worker egress engine
docker compose -f infra/compose.yaml logs init engine-setup     # one-shot setup steps
```

Worker and egress write JSON lines with credentials, query strings and token-like path parts
redacted. FreshRSS's access log is off. The API logs plain lines.

## The first administrator

On start, an API with no accounts writes a one-time **setup code** to `secrets/setup-code`
(mode 0600) and stores only its hash. Whoever enters it at `/app/setup` becomes the
administrator. The setup page asks for the code, the administrator's **email address** and a **password** (typed twice),
and then, where the browser supports it, offers fingerprint, face or screen lock (a passkey), which
can be skipped and added later in *Settings → Security*. The code works once; the
file is removed the next time the API starts. There is no first-visitor-wins page and no other
way to become administrator: invitations never grant administration.

## Forgotten passwords

Every account made with a password keeps one: it can be changed (*Settings → Security*)
or reset but never removed. (An account made by [signing in with a sign-in provider](#signing-in-with-google-or-another-sign-in-provider)
has no password until it adds one there, so it has none to forget or reset.) Someone who has forgotten theirs gets back in in one of two ways:

- **By email**, where the installation has [outgoing email](#outgoing-email) and the account has a
  confirmed address: **Can't sign in?** on the sign-in page leads to a page that emails a link to
  that address. The link works once, for an hour.
- **With a link from the administrator**, for a server without email, an account without a confirmed
  address, and administrators (who don't reset by email). On the server:

  ```sh
  docker compose -f infra/compose.yaml exec api node apps/api/src/cli.ts password-reset-link "Alex"
  ```

  (Locally: `node apps/api/src/cli.ts password-reset-link "Alex"`, with `PURSS_DATA_DIR` set if the
  data isn't in `./data`.) The account is an id (`acc_…`), its email address, or a unique display name. The command needs only the data
  directory, like the other [administrator commands](#administrator-cli). It
  prints a single-use link such as `https://purss.example/app/reset-password?token=…`, which is
  shown once and valid for 60 minutes. Give it only to the person it is for, by a channel you
  trust. Opening the link shows the ordinary **Choose a new password** page: they keep their
  email address and choose a new password, then sign in with it. Choosing it signs the account out
  everywhere: browser sessions, connected apps and assistant tokens. It works whether or not
  email is set up, and is recorded in the audit log as a host-level action. It refuses an account
  that has no password or whose removal has already started.

When the sign-in page can't offer the email reset, it tells the person to ask the server's
administrator for a password reset link.

## Signing in with Google or another sign-in provider

`PURSS_OIDC` lets people sign in with an OpenID Connect provider instead of an email address and password.
PURSS ships no sign-in provider and needs none: Google is just one sign-in provider in the list. Each one shows a
**Continue with …** button on the sign-in page (and the sign-up page when sign-up is open), and in
the mobile and desktop apps, where it opens the system browser, because Google refuses to sign
anyone in inside an app's embedded web view. Signed in there, the person presses *Connect* and the
browser hands the app back to itself.

What a sign-in provider can do:

- **Sign in** to an account that linked it in *Settings → Security* (*Link Google*, which asks the
  person to confirm it's them first). Accounts are matched by the sign-in provider's issuer and its
  account id, never by email address, and nothing is ever linked automatically.
- **Make an account**, when [open sign-up](#self-and-hosted-mode) is on (hosted mode with outgoing email) and the
  sign-in provider account isn't linked yet. The sign-in provider must vouch for the email address (`email_verified`).
  The account has that address already confirmed (no mail is sent), the sign-in provider's name as its display
  name, the sign-in provider as its way to sign in, and no password. It counts against the same limits as
  signing up with a password (30 attempts an hour and 10 accounts an hour per address,
  `PURSS_SIGNUP_DAILY_LIMIT` a day). If an account with that email address exists, confirmed or not, no
  second account is made and nothing is linked: the person is told to sign in with their email address and
  password and connect the sign-in provider in *Settings → Security*. Where sign-up is closed, a sign-in provider account
  that isn't linked signs in to nothing.
- **Confirm it's you.** An account made this way has no password and perhaps no passkey, so for sensitive
  changes (adding a sign-in method, deleting the account, connecting an app) *Confirm with Google* sends the
  person to the sign-in provider again in the same browser and returns them. In the apps it opens the system browser,
  which sends the app a one-time code that only that app can redeem. The sign-in provider must be the one linked to that account, and only the
  browser session (or app) that asked is confirmed. Google can only show its account chooser, so it confirms an
  account that has no password and no passkey; accounts that have one confirm with it (see `stepUp` below).

A person without a password can add one in *Settings → Security* (*Add a password*). A sign-in provider can be
removed only while a password remains (a passkey on its own is not a way in), and so can't be removed from an account
that has none; a sign-in provider you stop configuring stops counting as a way in. Their data can always be exported and the account
deleted, whatever their sign-in. There is no email recovery for an account without a password: a person who
loses the sign-in provider account loses the way in, so tell people to add a password if the account matters to them.

### Setting up Google

1. In the [Google Cloud console](https://console.cloud.google.com/), create a project, then *Google Auth
   Platform* (APIs & Services → OAuth consent screen): user type *External*, an app name, a support email
   and your site's domain. The only scopes PURSS asks for are `openid`, `email` and `profile`, which need no
   Google review. Publish the app (*In production*); in *Testing* only the listed test users can sign in.
2. *Clients* (Credentials) → *Create client* → *Web application*. Under *Authorized redirect URIs* add exactly
   `<PURSS_PUBLIC_ORIGIN>/api/auth/oidc/google/callback`, for example
   `https://purss.example.org/api/auth/oidc/google/callback` (https, except for localhost). Copy the client ID
   and the client secret.
3. Set `PURSS_OIDC` where the other settings live (for Compose, the `.env` next to `compose.yaml`; keep the
   secret out of Git):

   ```sh
   PURSS_OIDC='[{"id":"google","label":"Google","issuer":"https://accounts.google.com","clientId":"1234-abc.apps.googleusercontent.com","clientSecret":"GOCSPX-…"}]'
   ```

4. Restart the API (`docker compose -f infra/compose.yaml up -d api`). The sign-in page then shows **Continue
   with Google**; the apps show it the next time they open the sign-in screen.

Use the id `google` for Google: it is what gives the button Google's own look. Any other OpenID Connect
sign-in provider is set up the same way, with its own `issuer` (the address that serves `/.well-known/openid-configuration`),
`clientId` and `clientSecret`; a sign-in provider that registers an app per redirect address wants
`<PURSS_PUBLIC_ORIGIN>/api/auth/oidc/<id>/callback`.

`stepUp` (optional) says how *Confirm it's you* asks the sign-in provider to check the person again. `"reauthenticate"`
sends `prompt=login&max_age=0` and refuses an ID token whose `auth_time` is missing or older than the request:
right for sign-in providers that follow OpenID Connect, and the default for them; it lets any account that linked the
sign-in provider confirm with it. Google offers neither (its documented `prompt` values are `none`, `consent` and
`select_account`), so a sign-in provider with Google's issuer defaults to `"choose-account"`: Google's account chooser opens in
that browser, and only the account linked to this account can confirm it. That proves the person has a
signed-in Google account in that browser, not that they typed its password just now, so it confirms only accounts
that have no password and no passkey; accounts that have one confirm with it. Set `"stepUp"` yourself to override
either default.

## Self and hosted mode

`PURSS_MODE` selects what an installation offers on top of accounts. Every installation can have
several accounts, for example one per member of a household: an administrator invites people,
and each account has its own PURSS and FreshRSS user, isolated from the others.

| | `self` (default) | `hosted` |
| --- | --- | --- |
| Accounts | The first administrator plus people an administrator invites | The same, plus optional open sign-up |
| Plans | None: no source or collection limits | Free (100 sources, 5 collections) for new accounts, More (500 sources, 25 collections), Even More (1,500 sources, 50 collections) or Unlimited; see [Plans](#plans-in-hosted-mode). Administrators are Unlimited |
| Storage allowance | None, unless set with the CLI | None, unless set by `PURSS_DEFAULT_ALLOWANCE_BYTES`, per invitation or per account; a safeguard people don't see |
| Publishing baskets and collections | Available, with a report link and takedowns | More and above, with a report link and takedowns |
| Discovery | None: nothing is compared or kept | Source suggestions from what accounts that share follow together; see [Discovery](#discovery-hosted-only) |
| Smart filters | Every account, on the server's Jev key | Even More and above, within a weekly allowance; see [Smart filters](#smart-filters) |
| Assistants signing in with OAuth | Off unless `PURSS_ASSISTANT_OAUTH=on` | On when `PURSS_PUBLIC_ORIGIN` is https; see [Assistants](assistants.md) |
| Administration | Health, jobs, audit log, usage check, accounts (suspend, admin role), invitations, assistant access, reports about published pages and news | Also plans and storage allowances |

**Administration → News** is where administrators write posts for everyone on the installation.
A draft stays there; publishing (which asks to confirm it's you) puts the post on the public
page `/news`, in the Atom feed `/news/feed.atom`, and into every account's *PURSS
news* source, which each account gets with the first published post. Nothing is fetched for
this: the API writes the posts into each account itself, so it works behind any firewall. Editing
a published post updates every item (a kept item keeps its version); deleting one removes the
items nobody kept. Each post shows how many accounts it reached and how many opened, kept,
ignored or deleted it, as counts only.

**Administration → Health** shows the engine, jobs, disk, database, followed sources, egress and, when it is
set up, outgoing email. Three more sections show how well following works:

- **Bridged sources** appears when this server runs the bridge for services that publish no feed
  (see [Sources](sources.md)). For each service it shows the last 7 days: attempts, how
  many worked, came back empty or failed, answers repeated from the bridge's cache, and the success
  rate (an empty feed counts as a success). Below that it lists the sources failing now: what failed,
  since when and when each last worked. The numbers come from the egress service's log of bridge
  requests, which keeps 30 days and is not tied to any account; if egress doesn't answer, the section
  says so. A server without the bridge says that instead. A service that worked and whose every source
  has failed for six hours is marked as stopped working, with since when, and every administrator gets one
  notification, which opens this page, and one email (when outgoing email is set up). The email says which server, since
  when, how the service is fetched (the RSS-Bridge bridge or the API), its last 7 days, and up to ten failing sources, each
  with what failed and the router's outcome word, since when, how many tries and when it last worked, and its page. It works again with
  its next good answer; if it breaks again later, that is told again. The people who follow its sources
  aren't told.
- **Sites people couldn't follow** lists the sites most often pasted without success over the last 30
  days, with the reason (no feed found, can't be followed, couldn't be reached, took too long). Only the
  site is counted (`bandcamp.com`, never the page, a creator's subdomain or who looked), kept 180 days.
- **Discovery routes** shows which ways of finding a source are used, so that those nobody uses can go. Each route
  (an advertised feed, a known service, a list read from a page, a feed found in a page's scripts…) and each way of getting
  to the lookup (a pasted link, a name search, an import, the extension, an assistant) is listed with, over the last 90 days and across
  every account: how many candidates it was offered for, how many were followed, the follow rate, how many of the sources followed in those days are still
  followed, and how many of those followed at least 30 days ago were followed for 30 days. Routes with nothing at all are named under
  the table. Only the two ids and counts are kept (per day, 180 days), never an account, an address or a title ([Sources](sources.md#discovery-routes)).

An administrator creates invitations under **Administration → Invitations** (confirming with
fingerprint, face or screen lock or a password) or with the CLI, and can list and
revoke open ones there. An
invitation is for one email address, which must not have an account yet, and is a code valid 1 to
60 days (14 by default), delivered as a link `/app/invite?code=…`: emailed to the address where
outgoing email is set up (only then; the administrator never sees it), otherwise passed on by the administrator. The person types the address to
accept it; it can be used once and never grants administration. Under **Accounts** an
administrator can suspend an account or grant and remove the administrator role; nobody can
remove their own role or the last administrator.

People delete their own accounts in *Settings → Account*, on every installation. A deletion has
a 7-day grace period in which signing in can keep the account; **Accounts** shows it as
*Deleting on* its date and refuses changes to it. The last active administrator can't delete
their own account until someone else is an administrator. After the grace period the API
removes the account's data and files and the worker removes its FreshRSS user. If that user is
found missing after a removal attempt that wasn't confirmed, the account shows *Confirm engine
removal…*: check that the user's folder under the engine's `data/users/` is gone, then confirm
to finish the deletion. Administrators can't delete other people's accounts. Backups made before
a deletion still contain the account.

Open sign-up exists only in hosted mode and is off by default, and stays closed until the installation is
claimed with its setup code (so the first account is always the administrator's).
`PURSS_SIGNUP=open` adds *create an account* to the sign-in page; attempts are limited to 30 per address an hour, successful
account creations to 10 per address an hour, and the installation-wide daily cap is
`PURSS_SIGNUP_DAILY_LIMIT` (50 a day by default). When every blocking limit has a known release,
refusals include the latest release time. It also needs
[outgoing email](#outgoing-email): every new account gives an address, confirmed by a link, that
can receive a password-reset link. Without a mail server, or while the mail server check fails,
sign-up stays closed and the API says so in its log at start. There is no bot check beyond these limits
and the confirmed address; administrators can suspend an account. The limits and the answers that don't
reveal whether an address has an account are described in [Security](security.md).

### Plans in hosted mode

| Plan | Followed sources | Collections | Publishing | Smart filters |
| --- | --- | --- | --- | --- |
| Free | 100 | 5 | no | no |
| More | 500 | 25 | yes | no |
| Even More | 1,500 | 50 | yes | yes |
| Unlimited | unlimited | unlimited | yes | yes |

A new account starts on Free. Administrators are Unlimited while they hold the role; the plan stored for
them applies again if they stop being administrators. An administrator sets another account's plan under
**Administration → Accounts**, by opening the account and choosing **Change plan…** (it asks to confirm it's you) or with `set-plan`, and where a
[billing service](#billing-service) is connected it sets the plan after a payment. Kept links don't count
as followed sources. The people themselves see their sources used of their plan under *Settings → Plan*;
the storage allowance stays an administrator's safeguard that they don't see.

The limits are checked inside the write transaction of every path that adds a followed source or a
collection: following (including following a source again), OPML import, data import and the assistant
tools. Two requests can't both take the last place.

Going over a limit never removes anything. After a move to a smaller plan, or a lower limit, the account
keeps all its sources, collections, baskets and items, and can still read, organise and export them;
following sources and creating collections are refused until the account is under the limits. Published
pages of an account whose plan no longer includes publishing stop answering (visitors see what they see for
an address that doesn't exist) and answer again when publishing returns; nothing is deleted. An account that
drops below Even More stops using the server's key for Smart filters, and no post is changed back. Export never
depends on the plan.

### Billing service

Payment is handled outside PURSS. PURSS stores no payment details and talks to no payment provider; it
trusts an external **billing service** for one thing, which of Free, More and Even More an account is on. That
service is a separate program that this repository doesn't include. A hosted installation without one
offers no payment: *Settings → Plan* shows the plan and its limits, and an administrator sets plans.

Two settings, hosted mode only (set both or neither; they are read by the API and aren't passed on by
`infra/compose.yaml`, so add them as described under [Docker Compose](#docker-compose)):

| Variable | Meaning |
| --- | --- |
| `PURSS_BILLING_URL` | The billing service's plain https address (no credentials, query or fragment) |
| `PURSS_BILLING_SECRET` | A secret of at least 32 characters, the same one the service holds |

The two sides meet in two places, both signed with HMAC-SHA256 under the shared secret:

- **Hand-off.** When someone picks a plan or chooses to manage the one they pay for in *Settings → Plan*,
  PURSS answers with the service's address and a ticket valid for 10 minutes. The ticket names the account,
  the plan it is on, the chosen offer (`more_month`, `more_year`, `even_more_month`, `even_more_year` or `manage`), its confirmed email address (to fill in the payment page), and where
  to send the person back. The payment pages belong to the service.
- **Plan.** The service sets Free, More or Even More (`free`, `more`, `even_more`) with `POST /api/billing/plan` (`{accountId, plan, at}`,
  signature in the `X-PURSS-Billing-Signature` header, no cookies). A request more than 5 minutes
  off the server's clock, or one already used, is refused. The service can't change an administrator or an
  account an administrator made Unlimited (answered `200` with no change), and an account that no longer exists
  answers `404`, so the service can stop charging for it. A cancelled subscription lasts to the end of the
  period paid for, after which the service sets Free; nothing is removed (see above).

The proxy must pass `/api/billing/plan` to the API unchanged. The route reads no cookies and needs no CSRF
token; the signature is its only credential.

### Discovery (hosted only)

Hosted installations can suggest sources a person doesn't follow yet: if many accounts that follow A also
follow B, someone who follows A is shown B, with A named as the reason. A self-hosted installation builds,
keeps and serves none of it and has no Discovery page.

- **Who counts.** Only accounts that share (*Settings → General → Share my sources*, on by default and
  also offered on the Discovery page) count, and only they get suggestions. Followed public feeds, YouTube
  channels and podcasts count; private sources, kept links, followed published pages and addresses
  with a name or password in them never do.
- **Thresholds.** A source enters the graph only when at least 10 accounts follow it, and a pair of
  sources only when at least 10 accounts follow both. Thinner data is dropped, never shown. The title and
  site shown for a suggestion must themselves be used by at least 10 of its followers, otherwise the
  feed's host shows, so a name someone gave their own version never reaches anyone else.
- **Name search.** Add source's search by name lists the graph's sources whose shown name or site
  contains the name, first, for a person who shares. It shows what a suggestion would (the shared name
  and site, never a count, never a private source).
- **What is kept.** Two tables of counts, with no account in them. Counts are never shown: a
  suggestion names the person's own sources that led to it, or says *Popular here*. *Not
  interested* is stored per account and deleted with it.
- **When.** The graph is rebuilt every 6 hours, and within a minute after someone changes the sharing
  setting, in the API process. Until at least one source reaches the threshold the page says *Coming soon*.
  Scoring is described in [Architecture](architecture.md).
- **Popular sources by topic.** Below the suggestions, the Discovery page shows one box per topic with
  popular sources, read from `discovery-catalogue.sqlite` in the data directory. The hosted service's
  catalogue is its own editorial choice, put on its server by hand and not part of this repository.
  Without the file the page shows no topic boxes. Add source's name search also lists the file's
  sources of that name.

### A catalogue of popular sources

Any installation can show popular sources by topic on its Discovery page: put a SQLite file named
`discovery-catalogue.sqlite` in the data directory (the `data` volume, `/data` in the containers). PURSS
reads it read-only, picks up a changed file without a restart, and leaves out a file it can't read
(the API log says why). The Discovery page then appears in the menu even on a self-hosted
installation, without the suggestions. The file needs one table:

```sql
CREATE TABLE sources (
  feed_url TEXT PRIMARY KEY,   -- the address to follow
  title TEXT NOT NULL,
  site_url TEXT,
  category TEXT NOT NULL,      -- news, technology, programming, science, business, design, gaming,
                               -- entertainment, sports, food, health, travel or culture
  kind TEXT NOT NULL,          -- feed, youtube or podcast
  language TEXT NOT NULL,      -- a language code; only "en" rows are shown
  description TEXT,
  weight REAL NOT NULL,        -- popularity on a log scale, e.g. ln(1 + followers)
  icon BLOB                    -- optional: a WebP of at most 64 KiB
);
```

Other tables in the file are ignored. Icons are served by PURSS itself, so people's browsers load
nothing from other sites for the page.

## Outgoing email

Optional. Every account signs in with its email address either way, one account per address
(capital letters don't matter). Without a mail server you make every account by invitation, so an
address is taken as the administrator typed it and changes in *Settings → Security* apply at once.
With one set, the API proves addresses with links and sends a few account messages through a mail
server you name:

- **Invitations:** the code goes only by email, to the address the administrator typed (neither the
  Administration area nor `create-invite` shows it); the person types that address again to accept it, and it
  counts as confirmed. One that can't be sent is withdrawn, and the administrator is told.
- **Open sign-up** (hosted only) starts with the address: the account is made only when the link
  sent there is used. An address that already has an account is sent a note with sign-in and reset
  links instead, so the page answers the same either way.
- **Account addresses:** a new address in *Settings → Security* gets a confirmation link and takes
  over only once it is opened; the old address keeps signing in until then and is told afterwards. An
  account made before email was set up confirms its address from there. A forgotten password can be
  reset with a link sent to a confirmed address (**Can't sign in?** on the sign-in page). Resetting
  signs the account out everywhere, revokes its assistant tokens and tells the address.
  Administrators don't get reset links by email: the administrator makes one with `password-reset-link`
  ([forgotten passwords](#forgotten-passwords)). The address is never used to link accounts or grant
  anything.
- **Reminders:** a person can ask for the days they set with *Remind me* to be emailed too
  (*Settings → Notifications and New*, off by default); it needs a confirmed address.
- **Digests:** the daily or weekly digest is also emailed to an account's confirmed address, unless
  the person turns off *Email me the digest* (*Settings → Notifications and New*). Weekly is the
  default, and nothing is sent for a period with nothing new.

| Variable | Default | Meaning |
| --- | --- | --- |
| `PURSS_SMTP_HOST` | empty | Mail server host name; empty turns outgoing email off |
| `PURSS_SMTP_PORT` | `587` (`465` with `tls`) | Mail server port |
| `PURSS_SMTP_SECURITY` | `starttls` | `starttls`: upgrade the connection and refuse to send without TLS; `tls`: TLS from the start (port 465); `none`: no encryption, only for a relay on the same host or a private network |
| `PURSS_SMTP_USER`, `PURSS_SMTP_PASSWORD` | empty | Login, if the server needs one |
| `PURSS_MAIL_FROM` | (required with a host) | Sender, for example `PURSS <purss@example.com>`; the server must allow it |

### Send

With outgoing email set up, a person can email one thing (an item of theirs) to one address, with an optional
note. A member's PURSS also gets it as a card (*Sent to you*) and a notification. The email is sent as the sender's PURSS, comes from
`PURSS_SEND_FROM` (or `PURSS_MAIL_FROM`), carries the sender's name and confirmed address in its body and as `Reply-To`, and ends with "Sent with PURSS · Stop these emails · Report", the last two being links to opt out
and to report. Nothing else is sent to anyone: no replies, receipts or reminders.
`PURSS_PUBLIC_ORIGIN` must be a plain http or https address (no path (a backslash counts as one), query, fragment or user name; http is fine on a LAN), because the links in an email are built from it: otherwise Send stays off, and *Administration → Send* says why.

| Variable | Default | Meaning |
| --- | --- | --- |
| `PURSS_SEND` | `on` | `off` turns Send off for everyone: what waits to be sent is dropped at the next start |
| `PURSS_SEND_FROM` | `PURSS_MAIL_FROM` | A separate sender for Send's email, for example `PURSS Send <send@example.com>`, so a provider can tell it from account mail; the server must allow it |
| `PURSS_SEND_ONE_CLICK` | `0` | `1`: add `List-Unsubscribe` and `List-Unsubscribe-Post` headers (when `PURSS_PUBLIC_ORIGIN` is https). Set it only when your mail server signs these headers with DKIM; PURSS can't check. The body's opt-out link is always there |
| `PURSS_SEND_DAILY_LIMIT` | `100` | Self-hosted: most sends one person makes in 24 hours (hosted installations fix 10 on Free and 100 on a paid plan) |
| `PURSS_SEND_NEW_ADDRESSES` | `25` | Self-hosted: most addresses one person sends to in 24 hours that they hadn't sent to before (hosted: 3 on Free, 25 on a paid plan) |
| `PURSS_SEND_PER_ADDRESS` | `3` | Most sends one address gets in 24 hours, from everyone together; the rest are dropped without telling the sender |
| `PURSS_SEND_CEILING` | `1000` | Most sends this installation hands on in 24 hours; the rest are dropped without telling the sender |

A sender who reaches their own limit is told "You've sent a lot today. You can send again tomorrow." and nothing about the numbers. They are not
shown on any plan or pricing page. The per-address and installation ceilings are counted from records that name no sender, so deleting an account gives nothing back. When more than 500
sends were accepted in the last ten minutes (or 5,000 in a day, more if `PURSS_SEND_CEILING` is higher), or the disk is down to its reserve (`PURSS_DISK_RESERVE_BYTES`), a new send is answered `503` with one neutral message, the same for everyone whatever the address; what has waited more than a day is dropped.

- **Mail lane.** Send's email is queued apart from account mail (`send_queue`, sealed with `secrets/mail-queue-key`) and goes one message at a time after
  account mail has had the mail server. Its health is kept apart too (*Administration → Send*). Both lanes share your mail server and its reputation, so a flood of
  sends could hurt deliverability of account mail; the ceiling, the per-person limits, pausing a sender and `PURSS_SEND=off` are what you have to stop one. Separate mail server settings
  for Send are not built. Mail you send as the installation should have SPF and DKIM set up at your mail provider; PURSS can't see whether it has.
- **Reports and senders.** *Administration* lists reports about what was sent (the card as it was reported, the note and the sender), counts per sender, and can
  pause a sender with a reason (with a recent sign-in). It shows nothing else of what people send or to whom.
- **The Send key.** `secrets/send-key` is made at the first start. The address of someone who opted out is kept only as an HMAC under it, so a lost or changed key would silently forget every opt-out:
  PURSS notices (it keeps the key's fingerprint in the database), refuses to make a new key while an opt-out or a fingerprint exists, and puts Send on hold. A restore puts Send on hold too, drops
  what was waiting to go, replaces every link's token so links from before it stop, and says that opt-outs made after the backup are lost with it (the restore is staged and renamed into place last, so one that stops leaves no database to start). Sending stays off until an administrator clears the hold in *Administration → Send*
  (with a recent sign-in). Clearing it never deletes an opt-out or a block by address: their rows stay, and match again if the original key is put back. Clearing it with a key that isn't the one the waiting messages were made under (a new key, or a changed one) drops those messages and says how many;
  with the original key put back it drops nothing, and a restore's hold drops what was waiting. Back up `secrets/` with the database.
- **Retention.** A send, its link and a card last 90 days. See [storage and retention](storage-and-retention.md#what-send-keeps).

Invitations and the test message are sent while the person waits. Every other message is first written
to a queue in the database, sealed with a key in `secrets/mail-queue-key` (made at start-up; the API stops
with the reason if it can't be), and sent at once. One the mail server can't take yet (it is down, or the
API stopped) is retried from 30 seconds, doubling to 15 minutes, for up to a day, also after a restart; one
the server refuses is dropped. If email is turned off while messages are queued, the API drops them at
start-up, records each as failed (`unconfigured`) and logs how many. Shutdown gives sends in progress ten
seconds and leaves the rest queued. How the reset and sign-up answers avoid revealing whether an address has
an account, and their rate limits, are described in [Security](security.md).

The API checks the server (connect and log in) when it starts and every 10 minutes while that
fails; *Administration → Health* shows the result and how many messages were sent or refused in
the last day. Check it by hand with `node apps/api/src/cli.ts test-email you@example.com`. Each
message is recorded in the database with its kind, a masked recipient (`a•••@example.com`), the
outcome and an error code, never its text or links, and the records are deleted after 90 days.
Links in messages are single-use: a confirmation works for 48 hours, a reset link for one hour.

## Smart filters

[Basic filters](user-guide.md#basic-filters) (words, authors and categories) need no setup and are on every plan; this is
about the ones that use AI.

A source or collection can have a Smart filter that marks the posts the person who set it doesn't want
as Ignored. Filters are off until someone adds one, and they ask
[Jev](https://docs.typesafe.ai), TypeSafe AI's decision model, about each new post: its title,
summary excerpt, author and source name, with the person's words about what to keep or drop, are sent to
Jev's address (TypeSafe's by default, or OpenRouter's; see below). Pages are never fetched for filtering,
and private sources are not excluded: a filter is switched on per source or collection. Jev is not open
source and can't run on your own server.

- **Key.** Filters use one Jev key for the whole server, which only an administrator adds, in
  *Admin → Smart filters*. People never enter a key of their own. It is stored in
  `<data>/secrets/jev-server-key` (mode 0600), read by the API (to try a filter) and the worker
  (to run it), and shown again only by its last four characters.
- **Self-hosted:** once an administrator has added the server key, every account on the server
  can use it. Nothing else to set up.
- **Hosted:** the server key is used by accounts on the **Even More** plan, and by Unlimited ones (administrators
  always are), with an allowance of 10 million Jev input tokens a week each (Monday to Sunday UTC; people
  never see this number, only that the week's allowance is used up). Plans are set in *Admin → Accounts* or
  by the [billing service](#billing-service). When the allowance is used up, that account's filters wait
  until the next week and new posts arrive unfiltered. Administrators see each account's tokens used this
  week in *Admin → Accounts*. On a move to a smaller plan the filters stop using the server key; no post is
  changed back.

Each judged post costs about 200 to 500 input tokens (output is free), so a week's allowance is
roughly 20,000 posts. Jev is reached at TypeSafe (`https://api.typesafe.ai`) by default; to use
an OpenRouter key instead, set `PURSS_JEV_URL=https://openrouter.ai/api`. Keys must come from the
AI provider set here, and the key field in Admin says which one. The model is the newest Jev
(`jev-latest`, or `~typesafe/jev-latest` on OpenRouter); pin one with `PURSS_JEV_MODEL` (for
example `jev-1.13.0`, or `typesafe/jev-1.13` on OpenRouter) if a new release judges worse. The
address is always the administrator's, never a person's. When Jev refuses the
key, the Admin page says so, and filters stop using it until it is replaced.

## Big feeds

FreshRSS reads a whole feed into memory before it keeps anything, inside PHP's 128 MB limit per request. A
podcast feed that lists every episode since it began, with the show notes repeated three times for each, is
tens of megabytes (The Daily's is 20.7 MB for 3,039 episodes) and would take several times the limit, so the
engine fails the request itself. PURSS follows such feeds through its own feed gateway instead:
the gateway reads the feed as a stream, keeps its channel details and
its newest 50 items exactly as written, and gives FreshRSS that trimmed version of the same public feed. FreshRSS
stays the only thing that fetches items. (It keeps a feed's items for 90 days, at least its newest 50 and at most 1,000,
so 50 is what the engine would keep of any feed at the least; a feed that publishes more than fifty items between
two of its refreshes, every 15 minutes or so, would lose some, and none does.) A person following a big feed is told nothing about
its size: the source is an ordinary one, and its page starts at the newest items.

- **When.** A feed larger than 4 MiB when it is looked up (the part a lookup reads), or with more than 1,000 items,
  is followed through the gateway from the start. A feed the engine itself fails on (an HTTP 500 or a dropped connection, not an
  answer about the feed's site; an import or a retry) is checked once, and moved there if the feed really is that big.
  The source keeps its own address: it is what the person sees, what an export names and what is compared.
- **What the engine is given.** `http://feed-gateway.internal:8947/t/<signature>/<address>`, reached through the
  egress proxy's internal alias like the bridge router. The signature is an HMAC under
  `<data>/secrets/feed-trim-key`, which `npm run dev` and Compose's `init` make. The worker signs, the gateway checks,
  and anything unsigned is a 404, so a public feed that redirects FreshRSS to the alias gets nothing. Without the
  key (`EGRESS_TRIM_KEY_FILE` pointing nowhere, or the file missing) a feed goes to the engine as it is: one the engine can't read fails there, the source says
  *PURSS couldn't follow this feed. Try again later or check the link.*, and the worker's log for the job says that the installation has no feed gateway key.
- **What the gateway does.** Every fetch goes through the same address, redirect, time and size rules as any other
  feed fetch. It reads the whole feed, nothing in a feed saying that its later items are older than its first (at most
  64 MiB, two feeds at once), and keeps the 50 newest. Items bigger than 1 MiB are left out whole. A feed longer than the
  ceiling is served from what was read, the newest items of its first 64 MiB, with no complaint (the log says `capped`);
  a page, JSON, text or a channel whose own details are over 1 MiB answers *not a feed*;
  the feed's own 404, 403 and 429 are passed on. The log names the feed's host and the outcome, never its address.
- **Bandwidth and memory.** Reading a feed whole costs its size (The Daily's is 20.7 MB), so the work is shared: the trimmed answer is kept in memory
  only, per upstream address (a private feed's address, key included, is its own), 8 MiB in all, and every account that follows the feed
  is given that one answer for ten minutes after it was made. Then the gateway asks the publisher whether the feed changed
  (`If-None-Match` / `If-Modified-Since` from what the publisher last sent): a `304` costs a small request and renews the answer, and only a changed feed is read
  again (at most once in ten minutes, however many accounts follow it). A feed from a publisher that sends neither ETag nor Last-Modified is read in full each time
  it is asked for. Only a request signed for that exact address is given an answer.
- **Links.** The trimmed feed is served from the gateway's address, so its root element carries `xml:base` with the address the feed was read from (after
  redirects) and relative links in the feed keep resolving against the publisher.
- **Under `npm run dev` and Compose alike:** the same code runs in the egress process; nothing to configure
  beyond the key, which both create. FreshRSS's only way out is still the egress proxy.

## Administrator CLI

For the administrator, including when the web app can't be used. It works on the database file directly and needs
only the data directory; every change is written to the audit log as a host-level action.

```sh
node apps/api/src/cli.ts status
node apps/api/src/cli.ts create-invite <address> [--note "text"] [--allowance <bytes>] [--days <n>]
node apps/api/src/cli.ts set-email <account> <address>
node apps/api/src/cli.ts set-allowance <account> <bytes|none>
node apps/api/src/cli.ts set-plan <account> <free|more|even_more|unlimited>
node apps/api/src/cli.ts password-reset-link <account>
node apps/api/src/cli.ts reconcile-usage
node apps/api/src/cli.ts test-email <address>
```

`<account>` is an account id (`acc_…`), its email address, or a unique display name.

- `status`: data directory, mode, database and log size, migrations, counts of accounts
  (administrators, suspended, being deleted), sources, items, kept items, jobs and open review
  entries (incoming items), and the outgoing email server if any.
- `create-invite`: makes an invitation for an address that has no account. With outgoing email set up
  it is emailed there and the code isn't printed; otherwise the code is printed once. `--allowance` only takes effect in hosted
  mode; the CLI warns when it is given elsewhere.
- `set-email`: gives an account the address it signs in with, refused when another account has it.
  With outgoing email set up, an account that has an address keeps it until the new one's confirmation
  link is used, as in Settings; one without an address gets it at once, with a link to confirm it. Use it for an account that has no
  address, or one whose person can no longer use theirs.
- `set-allowance`: changes an account's storage allowance; over the new limit, growth pauses and
  nothing is deleted. Refused for an account that is being deleted.
- `set-plan` (hosted only): changes an account's plan. Over the new plan's limits nothing is
  removed; new follows and collections wait until the account is under them.
- `password-reset-link`: prints a single-use link, shown once and valid for 60 minutes, to
  `<public origin>/app/reset-password?token=…`, the ordinary *Choose a new password* page. Using it
  sets a new password for the account, signs the account out everywhere,
  revokes its assistant tokens and OAuth grants, disconnects its connected apps and ends connections
  still waiting for their code. Use it for someone who forgot their password on a server without
  email, and for administrators ([forgotten passwords](#forgotten-passwords)). It is refused for an
  account that has no password. During an account's deletion grace period the new password lets
  the person sign in and keep the account; once removal has started it is refused.
- `reconcile-usage`: compares each account's storage ledger with its stored objects and reports
  differences without changing them; exits 1 if any differ. It also recounts the used-bytes
  total the storage allowance check reads and corrects it if it has drifted.
- `test-email`: checks the mail server and sends a test message to the address, with the
  server's error code if it fails. Needs the same `PURSS_SMTP_*` and `PURSS_MAIL_FROM` settings as
  the API (under Compose, `exec api` has them).

Locally run it from the repository; set `PURSS_DATA_DIR` if the data isn't in `./data`. Under
Compose: `docker compose -f infra/compose.yaml exec api node apps/api/src/cli.ts status`. The
CLI reads `PURSS_MODE` from its own environment, so the allowance warning only reflects the
running service when both see the same value. Opening the database applies any pending
migrations.

## Backups and restore

```sh
node scripts/backup.ts [--data-dir <dir>] [--out <dir>] [--include-secrets]
```

The backup uses SQLite's online backup API, so the app can keep running. It writes
`<out>/<timestamp>/product.db` and `manifest.json` (counts, migrations, sizes and SHA-256 of every
file), checks integrity, and refuses to start without room for a full backup. `--out` defaults
to `<data>/backups`. Never copy `product.db` by hand while the app runs.

- `--include-secrets` adds the secrets directory (service token, bridge key, feed-trim key, the keys that sign
  assistant refresh tokens and seal queued email, private source links, and the
  server's Jev key for Smart filters). Such a backup must be protected like a
  password, and a restore puts the keys back. Without it, private sources need reconnecting, the Jev
  key adding again and connected assistants connecting again after a restore. Data exports from the app never contain keys.
- The engine's data is **not** included. Back it up separately (`data/engine` locally, the
  `engine-data` volume under Compose) while the engine is stopped.
- For a full recovery keep all three together: the product database, the secrets directory
  (it holds each account's engine password in `engine-users/`) and the engine's data. Restoring
  only the database brings back your product data, but nothing rebuilds the engine users,
  their passwords or their subscriptions automatically, so fetching stops until that is
  done by hand. Restoring the same engine data keeps its identity. If FreshRSS is replaced by
  an installation with a different identity while PURSS already has items from the old
  one, incoming items wait in the **Review** queue.

Under Compose the backup lands inside the `data` volume; copy it out:

```sh
docker compose -f infra/compose.yaml exec api node scripts/backup.ts
docker compose -f infra/compose.yaml cp api:/data/backups ./backups
```

Restore into an empty data directory, with the API and worker stopped:

```sh
node scripts/restore.ts <backup-dir> --data-dir <target> [--force] [--skip-secrets]
```

The restore accepts only the file names a backup holds (the database and `secrets/…`, each inside the
backup and the target folder), verifies every checksum, refuses backups
that contain migrations this version
doesn't know, checks integrity and foreign keys, applies newer migrations, rebuilds the search
index, drops what Send was about to send, puts Send on hold until an administrator clears it (opt-outs made after the backup are not in it), and reports any storage-ledger differences
(`reconcile-usage`). A non-empty target is refused unless `--force`, which moves the existing
database (and secrets, when the backup includes them) aside with a
`.replaced-<timestamp>` suffix instead of deleting them. On failure
everything is rolled back.

Restoring inside the Compose `data` volume has not been exercised. Note that `/data/secrets` is
a separate mounted volume there, which `--force` can't move aside; use `--skip-secrets` and keep
the existing secrets volume.

## Upgrades

Update the repository, take a backup, and rebuild:

```sh
docker compose --env-file .env -f infra/compose.yaml up -d --build   # add -f infra/compose.proxy.yaml in proxy mode
```

The image takes its version from your clone's history (the commit's UTC day and its place among that
day's commits), so it changes with every update you pull; Settings shows it at the bottom. A checkout
without history has none.

Locally, restart `npm run dev`. Database migrations apply automatically when the API opens
the database; there are no down migrations, so rolling back an image does not roll back its
migrations: go back to an older version only by restoring a backup made with it. FreshRSS is pinned by digest and changes only when the repository changes
the pin. `init` never overwrites existing secrets. Browsers that have the app open pick up the new
build in the background and show **A new version is ready**; people press *Reload* to switch.
The mobile app connected to your installation takes its new interface too: the image packs it for it, it
downloads it and switches the next time it's opened (after asking once whether your installation may update
it). A build made for a newer version of the app's native code waits until the app itself is updated
from the store. See the [mobile app](../apps/mobile/README.md).

## Configuration

Variables read by the code, with defaults. Paths default relative to the repository.

**API** (`apps/api/src/config.ts`):

| Variable | Default | Meaning |
| --- | --- | --- |
| `PURSS_DATA_DIR` | `<repo>/data` (`/data` in the image) | Data directory; secrets in `<data>/secrets` |
| `PURSS_DB_FILE` | `<data>/product.db` | Product database |
| `PURSS_HOST`, `PURSS_PORT` | `127.0.0.1`, `8940` | Public listener |
| `PURSS_PUBLIC_ORIGIN` | `http://localhost:<PURSS_PORT>` | Exact public origin: request origin checks, passkey host, `Secure` cookies when https, published page and OIDC callback links |
| `PURSS_INTERNAL_HOST`, `PURSS_INTERNAL_PORT` | `127.0.0.1`, `8948` | Internal job listener (service token) |
| `PURSS_MODE` | `self` | `hosted` adds plans, optional storage allowances and optional open sign-up, and has published pages and follow pages link to the public site |
| `PURSS_SIGNUP` | `invite` | `open` (hosted mode only, with working outgoing email): anyone can create an account; attempts are limited to 30/hour/address and successful creations to 10/hour/address |
| `PURSS_SIGNUP_DAILY_LIMIT` | `50` | Most open sign-ups accepted per day installation-wide |
| `PURSS_SMTP_HOST`, `PURSS_SMTP_PORT`, `PURSS_SMTP_SECURITY`, `PURSS_SMTP_USER`, `PURSS_SMTP_PASSWORD`, `PURSS_MAIL_FROM` | off | Optional outgoing email; see [Outgoing email](#outgoing-email) |
| `PURSS_SEND`, `PURSS_SEND_FROM`, `PURSS_SEND_ONE_CLICK`, `PURSS_SEND_DAILY_LIMIT`, `PURSS_SEND_NEW_ADDRESSES`, `PURSS_SEND_PER_ADDRESS`, `PURSS_SEND_CEILING` | on, mail's sender, off, 100, 25, 3, 1000 | Send; see [Send](#send) |
| `PURSS_ASSISTANT_OAUTH` | on in hosted mode, otherwise off | `on`: assistants that only connect by signing in (Claude and ChatGPT custom connectors) can use `/mcp` with OAuth as well as with tokens. Needs an https `PURSS_PUBLIC_ORIGIN` (or localhost) reachable from the internet, and `on` over plain http elsewhere stops the API from starting; nothing else to set up. `off` turns it off in hosted mode. See [Assistants](assistants.md) |
| `PURSS_PUSH_RELAY_URL` | the project's relay | Where the API asks for connected phones to be woken (see the [push relay](../apps/push-relay/README.md)). Unset or `official`: the project's relay; empty or `off`: no phone notifications; or the https address of another relay that holds your own app build's push credentials. Nothing to set up for the official apps |
| `PURSS_APP_ANDROID_CERT_SHA256` | empty | SHA-256 fingerprints (`AB:CD:…`, comma-separated) of the keys that sign the Android app you hand out. PURSS then serves `/.well-known/assetlinks.json` for it, and the app can sign in and confirm it's you with the phone's passkeys (the same passkeys as in a browser on this address). Get one with `keytool -list -v -keystore release.jks` (or from Play Console → App signing). Needs https |
| `PURSS_APP_ANDROID_PACKAGE` | `app.purss` | The Android app's package name, if you build it under another one |
| `PURSS_APP_IOS_APP_ID` | empty | `TEAMID.bundle.id` of the iOS app (comma-separated): serves `/.well-known/apple-app-site-association`. iOS also needs this installation's domain in the app's own build (see Passkeys in apps/mobile/README.md) |
| `PURSS_DEFAULT_ALLOWANCE_BYTES` | none | Allowance for new hosted accounts; empty means no limit; not used in self mode |
| `PURSS_DISK_RESERVE_BYTES` | 1 GiB | Free disk below which growth pauses |
| `PURSS_IMPORT_CHECK_HEAP_MB` | `384` | Memory in MB one import check may use; an export needing more is refused as too large to import here |
| `PURSS_OIDC` | none | JSON array of `{id, label, issuer, clientId, clientSecret?, stepUp?}`; callback `<origin>/api/auth/oidc/<id>/callback`; see [Signing in with Google or another sign-in provider](#signing-in-with-google-or-another-sign-in-provider) |
| `PURSS_ENGINE_URL` | `http://127.0.0.1:8941` | FreshRSS address handed to the worker |
| `PURSS_EGRESS_CONTROL_URL` | `http://127.0.0.1:8949/status` | Egress status for admin health |
| `PURSS_BRIDGE_URL` | none | The bridge router (`http://127.0.0.1:8945` in development). Unset, the bridged services (Telegram, Bandcamp and the rest, and journals through Crossref; see [Sources](sources.md)) get the "no feeds" answer |
| `PURSS_RSS_BRIDGE` | off | `1` when the bridge router has RSS-Bridge behind it (Compose sets it): only then are the services RSS-Bridge fetches offered. Crossref needs only the router |
| `PURSS_SYNC_INTERVAL` | `120` | Seconds between scheduled syncs per account |
| `PURSS_JEV_URL`, `PURSS_JEV_MODEL` | `https://api.typesafe.ai`, the newest Jev | Jev's address (`https://openrouter.ai/api` for OpenRouter keys) and the model Smart filters use (API and worker) |
| `PURSS_TRUST_PROXY` | off | A comma-separated list of the reverse proxy's addresses or host names (looked up every 30 seconds): the client address is taken from the right-most `X-Forwarded-For` hop only on connections from them. `1` accepts it from any private-network peer, which is safe only when nothing but the proxy can reach the API's port |
| `PURSS_WEB_DIST` | `apps/web/dist` | Built web app, served at `/app/` |
| `PURSS_SITE_DIST` | `apps/site/dist` | Built public site, served at `/` in hosted mode (signed in, `/` opens the app); self-hosted, `/` opens the app |

**Worker** (`apps/worker/src/config.ts`; details in the [worker README](../apps/worker/README.md)):
`PURSS_INTERNAL_URL` (`http://127.0.0.1:8948`), `PURSS_DATA_DIR`, `PURSS_ENGINE_EXEC`
(`podman exec --user www-data purss-freshrss`), `PURSS_ENGINE_ADMIN_URL` (engine admin helper,
used instead of `PURSS_ENGINE_EXEC` under Compose), `PURSS_WORKER_CONCURRENCY` (4),
`PURSS_WORKER_POLL_MS` (2000), `PURSS_WORKER_MAX_BACKOFF_MS` (60000), `PURSS_WORKER_DRAIN_MS`
(25000), `PURSS_WORKER_REQUEST_TIMEOUT_MS` (30000), `PURSS_SYNC_PAGE_SIZE` (200, max 500),
`PURSS_SYNC_OVERLAP_SECONDS` (3600), `PURSS_SYNC_MAX_BATCH_BYTES` (700000), `PURSS_BRIDGE_ENGINE_URL`
(`http://feed-bridge.internal:8945`, where FreshRSS reaches the bridge router through the proxy) and
`PURSS_GATEWAY_ENGINE_URL` (`http://feed-gateway.internal:8947`, where FreshRSS reaches the feed gateway
for big feeds; change it only with `EGRESS_GATEWAY_ALIAS` or the gateway port).

**Egress** (`apps/egress/src/config.ts`; table in the [egress README](../apps/egress/README.md)):
`EGRESS_PROXY_HOST`/`_PORT` (`127.0.0.1`/8946), `EGRESS_GATEWAY_HOST`/`_PORT` (8947),
`EGRESS_CONTROL_HOST`/`_PORT` (8949), `EGRESS_GATEWAY_ALIAS`, `EGRESS_INTERNAL_DESTINATIONS`,
`EGRESS_SERVICE_TOKEN_FILE`, `EGRESS_TRIM_KEY_FILE`
(`<data>/secrets/feed-trim-key`; without that file big feeds are not trimmed), `EGRESS_MAX_CONNECTIONS` (256),
`EGRESS_CONNECT_TIMEOUT_MS` (10 s), `EGRESS_IDLE_TIMEOUT_MS` (30 s), `EGRESS_REQUEST_TIMEOUT_MS`
(60 s), `EGRESS_MAX_RESPONSE_BYTES` (32 MiB), `EGRESS_MAX_REQUEST_BODY_BYTES` (1 MiB),
`EGRESS_MAX_TUNNEL_BYTES` (64 MiB), `EGRESS_MAX_TUNNEL_MS` (120 s). The bridge router runs whenever
the bridge key exists (setup makes one); `EGRESS_BRIDGE_BACKEND` (RSS-Bridge's `http://ip:port`) adds the
RSS-Bridge services. Its settings: `EGRESS_BRIDGE_HOST`/`_PORT`
(`127.0.0.1`/8945), `EGRESS_BRIDGE_ALIAS` (`feed-bridge.internal`), `EGRESS_BRIDGE_KEY_FILE`
(`<data>/secrets/bridge-key`), `EGRESS_BRIDGE_DB` (`<data>/egress/bridge.db`), and
`EGRESS_BRIDGE_NET_HOST`/`EGRESS_BRIDGE_DNS_PORT` (egress's address on RSS-Bridge's network, where
the proxy and a DNS resolver also listen; port 53). Listeners accept only
loopback or private addresses. Egress resolves a relative `PURSS_DATA_DIR` (default `data`)
against its working directory.

**Local engine** (`scripts/engine.ts`): `PURSS_ENGINE_CONTAINER` (`purss-freshrss`),
`PURSS_ENGINE_PORT` (8941), `PURSS_EGRESS_PROXY` (`http://host.containers.internal:8946`),
`PURSS_ENGINE_CRON_MIN` (`3,18,33,48`).

**Local bridge** (`scripts/bridge.ts`): `PURSS_BRIDGE_CONTAINER` (`purss-rss-bridge`),
`PURSS_BRIDGE_BACKEND_PORT` (8944). Unlike under Compose, the development RSS-Bridge isn't cut off
from the network: its requests go through the egress proxy, but its name lookups use the host's, and the proxy is the one
FreshRSS uses, with the internal aliases that Compose's proxy for RSS-Bridge doesn't have.

**Web dev server** (`apps/web/vite.config.ts`): `PURSS_API_URL` (`http://127.0.0.1:8940`),
`PURSS_WEB_PORT` (5173).

Set internally and not meant for administrators: `PURSS_ENGINE_PROXY` and `PURSS_ENGINE_DATA_DIR`
(Compose setup steps), `PURSS_ENGINE_ADMIN_PASSWORD` and `PURSS_ENGINE_ADMIN_API_PASSWORD`
(handed to FreshRSS's first-run install).

## Security notes

- **Exposure:** run PURSS on localhost, over an SSH tunnel, or behind an HTTPS proxy you control (see
  [Docker Compose](#docker-compose)). The threat model, what each control defends against and what it
  doesn't are in [Security](security.md); the notes below are what an administrator needs to know.
- **HTTPS:** use it for anything but localhost or a trusted home network. Passkeys need it, and
  session cookies get the `Secure` flag only when `PURSS_PUBLIC_ORIGIN` is https.
- **Offline copies:** with "Offline reading on this device" on, a browser keeps the person's reading
  list in its own Cache Storage, per account. It is off by default in an ordinary tab and on in an
  installed app, and it is deleted at sign-out, when the session ends, or when the setting is turned off.
  The server stores nothing for it. A shared computer's browser profile should keep the setting off.
- **Assistant access (MCP):** off until an administrator turns it on under *Administration →
  Assistants* and a person turns it on for themselves. `/mcp` accepts only bearer tokens (personal
  access tokens, and OAuth access tokens where Assistant OAuth is on; stored as SHA-256 hashes, and
  cookies are ignored there), acts as that one account, never as an administrator, and offers no permanent
  deletion, publishing, export or account-security actions. Calls are limited to 120 a minute per token; write
  calls are in the audit log. What an assistant reads leaves the server for the assistant's AI provider. See
  [Assistants](assistants.md).
- **Phone notifications:** when the connected mobile app turns on *Notifications on this phone*, it
  registers a handle from the project's push relay with this installation. When a notice reaches the
  bell (outside quiet hours), the API asks the relay, by that handle only, to wake the phone: a POST
  through the same safe fetcher (https, public addresses only, no
  redirects, 10 seconds). The relay, Google and Apple learn that this installation has something new for that
  phone, never what; the phone then fetches the texts from this installation. Nothing is sent while no phone
  has registered. `PURSS_PUSH_RELAY_URL=` (empty) or `off` turns it off. See the
  [push relay](../apps/push-relay/README.md).
- **Assistant OAuth:** off when self-hosted unless `PURSS_ASSISTANT_OAUTH=on`; personal access tokens
  work either way. When on, the same two switches apply, a person allows each assistant on a
  consent page (recent sign-in, can't be framed), and *Settings → Assistants* lists and disconnects
  them. The API then fetches an assistant's public client metadata document (its `client_id` URL)
  through the same safe fetcher as link lookup: https only, public addresses only, no
  redirects, 5 kB, 5 seconds. Access tokens last an hour; refresh tokens rotate, and an earlier one
  presented again ends that assistant's access (it is recognised with `secrets/oauth-refresh-key`;
  restored without that key, assistants connected before must connect again). Refreshes are limited to 30 an hour per assistant and 120 per
  account. Changing `PURSS_PUBLIC_ORIGIN` ends every OAuth connection. See
  [Assistants](assistants.md#signing-in-with-oauth).
- **Connected apps:** the mobile app and browser extension connect with a one-time code and PKCE
  approved in the browser, then use a device token (stored as a SHA-256 hash) instead of cookies.
  Return addresses are fixed in code, so no client registration or OAuth setup is needed. The mobile
  and desktop app's token is a full sign-in (an administrator's included) with its own *confirm it's
  you* clock, except that it can't approve another app's connection or an assistant's sign-in; the
  extension's token reaches only the few routes the extension uses. A token stops after 90 days unused,
  and is revoked from *Settings → Connected apps*, by suspension, by a password reset (by email, or with a link
  from `password-reset-link`).
  The browser extension's text captures are what the person's browser showed; the server sanitizes
  them and fetches nothing for them (see the [browser extension](../apps/extension/README.md)).
  CORS is answered only for the apps' own origins and only for token requests, never with
  credentials. See [Security](security.md).
- **Passwords:** stored only as salted scrypt hashes. Sign-in attempts are limited per network address
  and per email address, and an unknown address takes as long to refuse as a wrong password.
- **Egress:** FreshRSS fetches every feed through the egress proxy, which refuses loopback,
  private, link-local, metadata and other internal destinations on every request and redirect,
  and pins each connection to the address it checked. Link lookup (in the API) and readable-text
  capture (in the worker) fetch directly with the same address rules. No setting turns these rules off.
- **Media:** the server stores and serves no audio or video files. The page's CSP allows
  `media-src https:`, so playing an episode streams it from the publisher, who sees the listener's
  address; the mobile app's downloads also come straight from the publisher, only over `https`.
- **FreshRSS isolation:** under Compose, FreshRSS sits on an internal network with no route out
  except egress, has no published port, and is administered only through a helper that runs a
  fixed list of commands and requires its own token (`secrets/engine-helper-token`, the only product
  secret FreshRSS can read). Locally it listens on loopback and
  reaches the egress proxy through podman's mapped host loopback, which also lets it address
  other loopback ports; that is a development convenience.
- **Service token:** `secrets/service-token` authenticates the worker to the API's internal
  listener and the API to egress control. Anyone holding it can drive those internal routes. Under
  Compose only the product's containers can read it, and the internal listener (8948) and egress
  control (8949) listen only on the `services` network, which FreshRSS and the shared proxy network
  are not on.
- **Feed-trim key:** `secrets/feed-trim-key` signs the gateway addresses that FreshRSS is given for big feeds
  (see [Big feeds](#big-feeds)). Only egress and the worker read it; FreshRSS never does, so a feed that
  redirects it can't make it fetch anything the installation didn't sign. Like the bridge key it is made once
  and never rotated; a replaced key makes the gateway answer 404 to every address FreshRSS holds, so those
  sources go quiet until they are followed again. Back it up with the rest of `secrets/`.
- **Feed key:** `secrets/feed-key` keys the fingerprints that recognise a private feed link followed a second
  time. Back it up with the rest of `secrets/`; if it is lost, the API warns in its log and makes the
  fingerprints again from the private link files, so nothing is lost as long as those files are there.
- **Browser side:** strict Content Security Policy (scripts, styles, fonts and API calls are
  same-origin; feed and article images load directly from publishers over HTTPS), same-origin check
  plus a per-session CSRF token on every change, HttpOnly SameSite=Lax session cookies, and
  in-memory rate limits on sign-in, setup and invitation attempts.
- **Request bodies:** a body must keep arriving (a stalled or trickling one is dropped), large uploads go
  to disk, and the bodies being read into memory are capped: 64 MiB for sign-in-sized forms and 64 MiB for
  everything else, with each signed-in account limited to 16 MiB of it and each network address (an IPv6
  /64) to 1 MiB. That keeps the API's memory bounded; the price is that someone holding several accounts or
  dozens of networks can briefly make others' changes answer "busy, try again".
- **Secrets on disk:** the database holds only hashes of the setup code and
  invitations (the setup code's plain text is the administrator's file). Private source links and
  engine passwords are files under `secrets/` (0600), never in the database or job payloads.
- **Notifications in browsers:** a browser shows notices only while PURSS is open in it; there is no Web
  Push. Connected phones are woken through the push relay (see above).

More on the threat model, the controls and their limits: [Security](security.md). What the server keeps
and for how long: [Storage and retention](storage-and-retention.md).
