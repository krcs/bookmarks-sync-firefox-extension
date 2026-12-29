# Bookmarks-Sync

Browser extension for Firefox and Chromium-based browsers (Chrome, Edge, Brave, Opera, Vivaldi)
that encrypts the bookmarks toolbar locally and stores it on your own Cloudflare Worker
(Workers KV). The server only ever sees ciphertext.

One code base and one Manifest V3 `manifest.json` serve both browser families: Firefox (128+)
runs `background.js` as an event page (`background.scripts`), Chromium (121+) as a service
worker (`background.service_worker`); each browser ignores the other key.

## Installing

* **Firefox** – sign the `browser-extension` folder on addons.mozilla.org (unlisted is fine) and
  install the signed `.xpi`. For a quick test: `about:debugging` → *Load Temporary Add-on* →
  `browser-extension/manifest.json`.
* **Chrome / Edge / Brave / …** – open the extensions page (`chrome://extensions`, `edge://extensions`),
  switch on *Developer mode*, click *Load unpacked* and pick the `browser-extension` folder.

## Browser differences

| | Firefox | Chromium browsers |
| --- | --- | --- |
| Synced folder | Bookmarks Toolbar | Bookmarks bar (the account-synced one if Chrome keeps two) |
| Separators | Saved and restored | Not supported by Chromium; left out on Load and reported |
| Firefox-only URLs (`place:` queries) | Restored | Restored where Chromium accepts them, otherwise skipped and reported |

A backup saved in one browser can be loaded in the other. Use the same Id to share bookmarks
between browsers, or a different Id per browser to keep them separate.

## Settings

| Field | Meaning |
| --- | --- |
| Server address | Base URL of the worker, `https://…` (plain `http://` only for localhost) |
| Id | Name of the stored backup (`A-Z a-z 0-9 . _ -`, max 64). Different Ids = independent backups |
| Token | Bearer token checked by the worker. Stored in `storage.local`; it does not protect the content |

The password is typed in the popup for every Save/Load and is never stored.

## Using it

* **Save** – encrypts the toolbar and uploads it. If a backup already exists, the password is first
  checked against it, so a typo cannot lock you out. The first save for an Id (or *Set new password*)
  asks for confirmation and requires at least 12 characters.
* **Load** – downloads and decrypts, shows the backup date and size, and replaces the toolbar only
  after *Replace toolbar* is clicked. The new tree is built in a temporary folder under
  *Other Bookmarks* first; the toolbar is cleared only when that succeeded.

## Encryption

* Key derivation: Argon2id, 64 MiB, 3 passes, parallelism 4, random 16-byte salt (RFC 9106).
* Cipher: AES-256-GCM, random 12-byte IV; the whole envelope header is authenticated (AAD).
* Plaintext: gzip-compressed JSON `{ savedAt, count, root }`.

Envelope v2 (request body of `POST /save/:id`, response of `GET /get/:id`):

```json
{
  "v": 2,
  "kdf": { "alg": "argon2id", "m": 65536, "t": 3, "p": 4, "salt": "<base64>" },
  "enc": { "alg": "A256GCM", "iv": "<base64>" },
  "comp": "gzip",
  "ct": "<base64 ciphertext+tag>"
}
```

Only the v2 format is supported; backups written by extension version 2 (`{ salt, iv, cipher }`)
cannot be read. Overwrite such a backup with *Set new password* in the popup.

## Server contract

* `GET  {server}/get/{id}` with `Authorization: Bearer <token>` → `200` + envelope JSON, or `404`
  (an empty body or `null` is also treated as "no backup").
* `POST {server}/save/{id}` with the same header and the envelope as JSON body → any `2xx`.
* Any other status is shown to the user as an error.

## Third-party code

`browser-extension/lib/hash-wasm.esm.min.js` is the unmodified `dist/index.esm.min.js` from
[hash-wasm](https://www.npmjs.com/package/hash-wasm) **4.13.0** (MIT),
SHA-256 `694548e2f0a9399fdbe4990165439a8931e6d3559aeb5a712b259b06e67461c4`.

## Tests

* `npm test` – crypto and sync tests (Node 22+) against mocked Firefox and Chromium APIs.
* `npm run test:e2e` – loads the unpacked extension in real Chromium (Playwright) and runs
  settings → save → load against a local mock worker, including a backup made in Firefox.
  Needs `npm install` and `npx playwright install chromium` once.
* `npm run lint:firefox` – Mozilla's add-on linter. The only expected warning is
  `"/background/service_worker" is not supported` (Firefox uses `background.scripts`).
