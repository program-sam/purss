# Translations package

Every word people read in PURSS lives here, so wording can be changed in one place and a
language can be added later. Code imports the translation file for its audience and never writes visible
text inline.

All of it is in `src/en/`:

| Import | Audience | Files |
|---|---|---|
| `@purss/translations/app` | the web app, which the desktop and mobile apps also run | `app/words.ts` (what several places say), `app/screens.ts` (Home, lists, the item panel, the sidebar, menus and notices), `app/dialogs.ts`, `app/account.ts` (signing in, the account, the mobile and desktop apps, downloads), `app/admin.ts`, `app/features.ts` (your data, publishing, connected apps, assistants, review, Discovery), `app/send.ts` (Share…, Send, the card a person received, the page a link in an email opens, Send's Settings and administration) |
| `@purss/translations/site` | the public site (`apps/site`) | `site.ts`, one section per page source, and its `words` |
| `@purss/translations/server` | what the server sends to people: API errors, emails, public pages, source messages, Send's errors, email, notification and pages, the push relay's fallback notification | `server/api.ts`, `server/sources.ts`, `server/send.ts`, and the `words` in `server/index.ts` |
| `@purss/translations/extension` | the browser extension | `extension.ts` |
| `@purss/translations/common` | text the app and the server share (`packages/domain`), including the store and download names | `common.ts` |
| `@purss/translations/ui` | the shared UI kit (`packages/ui`) | `ui.ts` |
| `@purss/translations/native` | the Android app's string resources, the iOS widgets' and notification extension's Swift, and the desktop app's Rust code | `native.ts` |

The translation files are split by audience so the public site, the web app and the extension each bundle only
their own text. English is the only language.

## Editing text

Find the text in the translation file for the screen it appears on (inside a file, texts are grouped by
the folder and component of `apps/web/src`, or the page source of `apps/site/src`) and change the
string. Text that several places show is written once, in its audience's `words` (`app.words.cancel`,
"Cancel" on every button that says it), so changing it there changes it everywhere; a place that
should say something of its own gets its own text instead. In a text
that is a function, keep its `${…}` values; `npm run check` catches a misspelled one. Tests take
the text they look for from the translation files, so rewording a text never breaks one; a test that
writes visible text out instead of reading it from the translation files is a mistake. The end-to-end tests
run against a built app, so build it again after changing text.

Code never decides anything by the words it shows. The server stores a state or a code and shows
the translation files' words for it when read: a source waiting for its first items stores no text, a
failed follow stores its reason (`sources.health_reason`) beside the message, and the source that
holds links kept by hand is recognised by its kind and takes its name from the translation files each time the API
starts. Messages written when something happened (notifications, a source's failure message) keep
the words they were written with.

`scripts/translations-guard.test.ts` fails when a component of the app, the UI kit or the extension writes
visible text inline.

## Writing texts

- Plain text is a string: `title: "Coming up"`.
- Text with values is a function returning a string: `exported: (date: string) => \`Exported ${date}.\``.
  Plurals are functions too: `shown: (n: number) => n === 1 ? "1 item shown" : \`${n} items shown\``.
- Text with a link or emphasis inside is split into its pieces, and the code puts the markup
  between them: `{ before: "Read the ", link: "install guide", after: " first." }`. The translation
  files hold no React or HTML, except where the public site or an email already builds its pages as HTML
  strings, where a text may hold the HTML it always had.
- Group texts by component or page, named after it: `app.dialogs.notificationSettings.tellMe`.
- Write a text once. When a second place says the same thing, move the text to the audience's
  `words` and read it from there; a table the code reads by key (the workflow states, the filters)
  points its texts at `words` (`toread: words.toRead`).
- Names that are the same in every language (PURSS, YouTube, Feedly) and punctuation stay in code.
- Keep the text exactly as people see it, including punctuation, curly quotes and non-breaking
  spaces.

## Native shells

Android resources, Swift and Rust code can't import TypeScript, so `scripts/native-translations.ts` writes their
files from `@purss/translations/native`. After changing a text there, run `npm run translations:native`; the
generated files are committed, start with a note saying where to edit, and are never edited by
hand. A test (`scripts/native-translations.test.ts`, part of `npm test`) fails when one is out of date, and
when the app uses an Android string the translation file doesn't write or the translation file writes one the app
doesn't use.

- **Android** (the `android` section of `native.ts`): a group and a key make the resource's name, so
  `push.channelName` is `@string/push_channel_name`. The `widget` and `widgetPreview` groups are written to
  `values/widget_strings.xml`, the others to `values/strings.xml`; `values/app_identifiers.xml` (the
  application id and URL scheme, which are not text) is edited by hand.
- **The mobile app's widgets** (the `widget` section): Android writes them to `values/widget_strings.xml` as
  `widget_…`, iOS reads them as `NativeTranslations.Widget`.
- **iOS** (the `ios` and `widget` sections): `apps/mobile/ios/App/Widgets/NativeTranslations.swift`, compiled into the
  app, the widgets and the notification extension; a group becomes a nested enum, a plain text a constant
  (`NativeTranslations.Widget.loading`) and a text with values a function (`NativeTranslations.Ios.Notification.more(count:)`). The
  widget settings' App Intent names have to be written out where they are declared, because Xcode reads them while
  building: in `PanelChoice.swift` a line ending in `// translation: ios.panelChoice.source` gets that text written into its
  string by the same script.
- **Desktop** (the `desktop` section): a group becomes a module of `apps/desktop/src-tauri/src/translations.rs`, a
  plain text a constant (`translations::tray::OPEN`) and a text with values a function (`translations::tray::restart(version)`).
- Unlike the other translation files, this one holds plain strings and no functions. A `{name}` (lower-case letters and
  digits) stands for a value the code fills in; the generator turns it into the platform's own placeholder.
  Values are numbered by where their names first appear in the text (Android's `%1$s`, `%2$s`; a Rust function's
  arguments), so moving a `{name}` before another in a sentence also changes the order the code passes them in.

## What stays in code

Ids, keys, CSS classes, URLs, log and console messages, error codes, command-line output for
administrators, and labels only screen readers announce stay where they are used. So do: The component map is in [architecture](../../docs/architecture.md#components).

- the static HTML titles and loading messages (`apps/web/index.html`, the extension's `popup.html`
  and `options.html`);
- the messages the mobile and desktop plugins reject a call with (`call.reject(...)` in Kotlin and Swift,
  the desktop's one-word codes and lower-case diagnostics), which only developers read (the page words a
  failed download itself from the error code);
- the desktop installer's own metadata (`apps/desktop/src-tauri/tauri.conf.json`'s window title, short
  description and file type names);
- the iOS app's name (`CFBundleDisplayName` in the four `Info.plist` files).
