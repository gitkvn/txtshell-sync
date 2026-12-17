# txtshell-sync

A Cloudflare Worker that stores encrypted notes and an append-only inbox for [Txtshell](https://txtshell.com).
It's a **thin storage layer**: it stores and returns ciphertext, and never decrypts, inspects or logs your data.
It's open source ([MIT](#license)).

> **This is the self-hosted way to sync, for people comfortable with a developer dashboard.** Txtshell works
> fully without it: notes live in your browser, and you can back them up with an encrypted export file. The
> app also offers Cloud sync (`/account`), which we run for you. Deploy this Worker if you'd rather sync through
> your own Cloudflare account.

## What this is

- **Single-user, self-hosted.** You deploy your own Worker on your own Cloudflare account. Only you and anyone
  holding your token can reach it.
- **End-to-end encrypted.** All encryption and decryption happen in the Txtshell app. The Worker only ever sees
  ciphertext.
- **Minimal surface.** R2 storage only: no Durable Objects, KV or D1.

## Before you start

- A Cloudflare account with **R2 turned on** (dashboard → R2). Cloudflare may ask for a payment method even for
  the free tier.
- In Txtshell, run **`/encrypt`** first: sync only works with encrypted notes.
- On txtshell.com, use your Worker's **`*.workers.dev` URL**. The app's security policy only lets it connect to
  `*.workers.dev`, so a custom domain is blocked in the browser.
- Path A needs a GitHub or GitLab account. Path B needs Node.js (LTS) and git.

**Cost.** One person's sync fits easily inside Cloudflare's free tiers: Workers Free allows 100,000 requests a
day, and R2 includes 10 GB-month of storage, 1 million writes and 10 million reads a month, with free egress.
Check Cloudflare's pricing pages for current limits. Each save is one write and each pull is one read. The
encrypted blob is limited to 5 MB.

## Setup

### Path A: Deploy to Cloudflare button

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/gitkvn/txtshell-sync)

Cloudflare copies this repo into your GitHub or GitLab account, creates the R2 bucket, deploys the Worker, and
redeploys whenever *your copy* changes. When it asks for **AUTH_SECRET**, paste a long random value (for
example the output of `openssl rand -hex 32`, or a password manager's generator) and keep a copy. Your Worker
URL is `https://txtshell-sync.<your-subdomain>.workers.dev`.

### Path B: command line

```bash
git clone https://github.com/gitkvn/txtshell-sync.git && cd txtshell-sync
npm install                                   # the wrangler version this repo is tested with
npx wrangler login
npx wrangler r2 bucket create txtshell-sync-storage
npx wrangler deploy --env=""                  # first time: wrangler asks you to choose a workers.dev subdomain
npx wrangler secret put AUTH_SECRET           # paste the output of: openssl rand -hex 32
```

`wrangler deploy` prints your Worker URL. The Worker answers every request with an error until the secret is
set. (`--env=""` deploys the top-level configuration and silences a warning about the `reference` environment
in `wrangler.toml`, which is our own deployment and not for you.)

## Check it works

Smoke-test before connecting the app. Put the token in a variable first, so it stays out of your shell history:

```bash
read -s TOKEN  # paste your token, press enter (it won't echo)
export WORKER_URL="https://txtshell-sync.<your-subdomain>.workers.dev"
```

```bash
# 1. Unauthenticated request is rejected
curl -i "$WORKER_URL/v1/blocks"
# Expect: 401 { "error": "unauthorized", ... }

# 2. Wrong method is rejected
curl -i -X PATCH -H "Authorization: Bearer $TOKEN" "$WORKER_URL/v1/blocks"
# Expect: 405 { "error": "method-not-allowed", ... }

# 3. Authenticated GET on an empty store
curl -i -H "Authorization: Bearer $TOKEN" "$WORKER_URL/v1/blocks"
# Expect: 404 { "error": "no-blob", ... }

# 4. Upload a small test blob
curl -i -X PUT -H "Authorization: Bearer $TOKEN" \
  --data-binary "test-blob-data" "$WORKER_URL/v1/blocks"
# Expect: 200 { "ok": true, "generation": 1 }

# 5. Download it
curl -i -H "Authorization: Bearer $TOKEN" "$WORKER_URL/v1/blocks"
# Expect: 200, body "test-blob-data"

# 6. Inbox
curl -i -H "Authorization: Bearer $TOKEN" "$WORKER_URL/v1/inbox"
# Expect: 200 []

curl -i -X POST -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"id":"test1","ciphertext":"fake","iv":"fake","createdAt":"2026-06-04T00:00:00Z"}' \
  "$WORKER_URL/v1/inbox"
# Expect: 200 { "id": "test1", "accepted": true }

# 7. Overwrite the test blob with an empty one (there's no delete; the app's first sync replaces it)
curl -i -X PUT -H "Authorization: Bearer $TOKEN" \
  --data-binary "" "$WORKER_URL/v1/blocks"
# Expect: 200 { "ok": true, "generation": 2 }

# 8. Remove the test inbox entry
curl -i -X DELETE -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"ids":["test1"]}' "$WORKER_URL/v1/inbox"
# Expect: 200 { "removed": 1, "remaining": 0 }
```

If a check fails:

- **401 where 200 was expected**: the token doesn't match the secret (`npx wrangler secret list` shows it's set).
- **500, or a Cloudflare error page**: the secret isn't set yet, or see the Worker's logs in the dashboard.
- **404 in the first seconds after the first deploy**: the new `workers.dev` address is still spreading; try again
  in a minute.
- **404 where 200 was expected**: the R2 binding is wrong (check `wrangler.toml`).
- **400 `https-required` locally**: expected over plain HTTP; see [Running it locally](#running-it-locally).

## Connect Txtshell

1. On your first browser: run `/encrypt`, then `/sync setup`. Paste the `workers.dev` URL and the token. You
   should see "Synced — N notes in the cloud".
2. On every other browser, **pair it instead of running `/sync setup`**. On the first browser, run `/mirror`:
   it asks for your passphrase and shows the pairing data. On the new browser, run `/port`, paste the pairing
   data, and choose a passphrase. (`/port` needs a browser with no notes yet. If it already has some,
   `/export` them first and `/import` the file after pairing.)
3. Browsers pull when you come back to the tab, or when you run `/pull`. Edits made on two browsers at once are
   merged.

If a browser with its own separate notes runs `/sync setup` against a Worker that already holds notes, the app
uploads nothing. It tells you the Worker already has notes it can't open and offers to stop syncing that
browser.

The **inbox** (`/v1/inbox`, `/inbox` in the app) is for clients that POST encrypted captures, such as a phone
client. No public client writes to it yet; the Txtshell Capture extension delivers into an open tab instead.

## Updating

- **Path A:** pull this repo's changes into your copy; Cloudflare redeploys it.
- **Path B:** `git pull && npm install && npx wrangler deploy --env=""`.

There's no data migration, and the app and the Worker can be updated in either order. A Worker from before
conditional writes keeps working; the app shows a one-time hint to redeploy it.

## Backups

The Worker keeps **one** encrypted copy, replaced on every save. It's sync, not a backup. Keep a Txtshell
`/export`, or download the object:

```bash
npx wrangler r2 object get txtshell-sync-storage/users/kavan/blocks.encrypted --file blocks.bak --remote
```

(`kavan` is the fixed single-user path in v1; see [Storage keys](#configuration-reference).) Restore with
`npx wrangler r2 object put txtshell-sync-storage/users/kavan/blocks.encrypted --file blocks.bak --remote`.

## Hosting the app yourself

The Worker accepts browser requests only from `https://txtshell.com`, `https://www.txtshell.com` and
`http://localhost:8080`. If you serve Txtshell from your own domain, add it to `ALLOWED_ORIGINS` in
`src/worker.ts` and redeploy. If you serve it with Txtshell's `_headers`, also add your Worker's address to its
`connect-src`.

## Running it locally

```bash
cp .dev.vars.example .dev.vars        # set AUTH_SECRET in it
npx wrangler dev --local-protocol https
```

Serve the Txtshell app on `http://localhost:8080`, an allowed origin, and use `https://localhost:8787` as the
Worker URL (your browser will warn about wrangler's self-signed certificate). `npm run gates` runs the test
suite: real browsers against local Workers, including the compatibility matrix between old and new versions of
the app and the Worker.

## Endpoints

All endpoints are versioned under `/v1`. Auth is required on all of them (see [Authentication](#authentication)).

| Method   | Path          | Purpose                              |
| -------- | ------------- | ------------------------------------ |
| `PUT`    | `/v1/blocks`  | Replace the encrypted blocks blob (conditional on `If-Match`, or unconditional without it) |
| `GET`    | `/v1/blocks`  | Fetch the encrypted blocks blob (`If-None-Match` → `304` when unchanged) |
| `POST`   | `/v1/inbox`   | Append an encrypted inbox entry      |
| `GET`    | `/v1/inbox`   | Fetch the full inbox                 |
| `DELETE` | `/v1/inbox`   | Remove specified entry IDs from inbox |

### Request/response shapes

**`PUT /v1/blocks`** — Body: raw encrypted bytes.
- With `If-Match: "g<N>"` (the generation this device last synced; `"g0"` = "no blob yet"): the write happens only if the cloud is at generation N → `204` with `ETag: "g<N+1>"`. Otherwise `412 { "error": "generation-mismatch", "current": <N> }` and nothing is written — the client pulls, compares, and merges.
- Without `If-Match`: unconditional overwrite → `200 { "ok": true, "generation": <N+1> }` with the same `ETag`. Older clients keep working unchanged.

**`GET /v1/blocks`** — → `200` raw bytes, `Content-Type: application/octet-stream`, `ETag: "g<N>"`, `X-Blob-Generation: N`. With `If-None-Match: "g<N>"` matching the current generation → `304` (no body). If no blob exists: `404 { "error": "no-blob", ... }` with `X-Blob-Generation: 0`.

The generation is stored in the object's R2 custom metadata and starts at 1; a blob written by an older version of this Worker counts as generation 1 on the first conditional write. `ETag` and `X-Blob-Generation` are exposed to browsers (`Access-Control-Expose-Headers`), and `If-Match` / `If-None-Match` are allowed in the CORS preflight.

**`POST /v1/inbox`** — Body: JSON `{ id, ciphertext, iv, createdAt }` (all strings). → `200 { "id": "...", "accepted": true }`. If the inbox already holds 1000+ entries: `413 { "error": "inbox-full", ... }`.

**`GET /v1/inbox`** — → `200` JSON array of entries (or `[]` if none).

**`DELETE /v1/inbox`** — Body: JSON `{ "ids": ["..."] }`. → `200 { "removed": <n>, "remaining": <n> }`.

### Error format

All errors use a consistent JSON shape — switch on `error`, display `message`:

```json
{ "error": "machine-readable-code", "message": "Human readable explanation" }
```

| Status | `error` code           | When                                          |
| ------ | ---------------------- | --------------------------------------------- |
| 400    | `https-required`       | Request not over HTTPS                         |
| 400    | `bad-request`          | Malformed JSON or invalid body shape          |
| 400    | `bad-if-match`         | `If-Match` present but not of the form `"g<N>"` |
| 401    | `unauthorized`         | Missing or invalid bearer token               |
| 403    | `forbidden-origin`     | `Origin` header not in the allow-list         |
| 404    | `no-blob`              | `GET /v1/blocks` with no stored blob          |
| 404    | `not-found`            | Unknown path                                  |
| 405    | `method-not-allowed`   | Unsupported method (globally or on that path) |
| 412    | `generation-mismatch`  | `PUT /v1/blocks` with an `If-Match` that is not the cloud's current generation (`current` in the body) |
| 413    | `payload-too-large`    | Body exceeds the 5 MB limit                   |
| 413    | `inbox-full`           | Inbox at 1000-entry capacity                  |
| 500    | `internal-error`       | Unexpected failure (e.g. corrupt stored state) |

## Authentication

Every request must include:

```
Authorization: Bearer <token>
```

- One shared token per Worker (v1), set as the `AUTH_SECRET` secret (the Deploy button's field, or
  `npx wrangler secret put AUTH_SECRET`).
- The token is compared in constant time.
- The token is accepted **only** in the `Authorization` header, never in query parameters, body fields or
  cookies. Any request without a valid bearer token gets `401`.

CORS: browser requests are accepted only from `https://txtshell.com`, `https://www.txtshell.com` and
`http://localhost:8080` (see [Hosting the app yourself](#hosting-the-app-yourself)). Requests with no `Origin`
header (curl, a native client) pass the origin check and still need the token.

## Threat model

**What the Worker protects against:**

- Random scanners (the token is required)
- Network eavesdroppers (HTTPS only)
- Cross-origin attacks from malicious websites (the CORS origin allow-list)
- Stale cached responses (`Cache-Control: no-store`)
- Cloudflare reading your notes (they're encrypted before upload)

**What it does NOT protect against:**

- Compromise of your Cloudflare account (full control of the Worker)
- Compromise of your encryption key (it decrypts everything stored; it lives in your browsers, not here)
- Compromise of the auth token (full read/write/delete access to the Worker)
- Cloudflare seeing request **metadata**: times, source IP, sizes, access patterns
- Cloudflare being compelled to hand over the stored ciphertext (still encrypted)

Metadata exposure is the trade-off for cheap hosting on a hosted edge service. For metadata privacy, use a VPN
or Tor, or port the Worker to infrastructure you control; it needs only minor changes.

## Operational runbooks

### Rotating the auth token (every 6–12 months, or if you suspect it leaked)

1. `openssl rand -hex 32` for a new token
2. `npx wrangler secret put AUTH_SECRET --name txtshell-sync` and paste it. The old token stops working at once.
3. In each browser, run `/sync setup` and paste the new token (the URL stays the same)
4. Check with curl that the new token works and the old one gets `401`

### Suspected token compromise

1. Rotate the token immediately (above)
2. Review the Worker's analytics in the dashboard for unusual traffic in that window
3. Check the inbox (`GET /v1/inbox`) for entries you didn't make, and remove them with `DELETE /v1/inbox`
4. If the exposure was serious, consider changing your encryption key: `/export` your notes, start a fresh
   encrypted browser, `/import` them, and pair your other browsers again

### The cloud copy is damaged

The notes in your browsers are the real copies; the Worker's blob is a sync copy.

1. In a browser that has all your notes, add or edit any note: every save pushes. If the push is refused, the
   app pulls and merges, then pushes again.
2. Your other browsers pick it up on their next pull.
3. If no browser has your notes (all reinstalled), restore from an encrypted export file if you have one;
   otherwise the notes may be unrecoverable.

### Moving to another Cloudflare account

1. On the new account, follow Path B
2. Download from the old account: `npx wrangler r2 object get txtshell-sync-storage/users/kavan/blocks.encrypted --file blocks.bak --remote`
3. Upload on the new one: `npx wrangler r2 object put txtshell-sync-storage/users/kavan/blocks.encrypted --file blocks.bak --remote`
4. Do the same for `users/kavan/inbox.json` if it isn't empty
5. In each browser, run `/sync setup` with the new URL and token

## Known limitations and accepted risks

- **No per-request rate limiting.** Someone holding the token could use up your Workers request quota.
  Cloudflare protects against DDoS, but the free tier has no per-token rate limiting. Keep the token secret and
  rotate it if it's abused.
- **Tests:** `npm run gates` (see [Running it locally](#running-it-locally)).
- **No metadata privacy from Cloudflare.** See the threat model. It's inherent, not a bug.
- **Whole-blob replace with conflict detection.** When two browsers push at once, the second is refused (`412`).
  It pulls, merges and pushes again. A client that sends no `If-Match` (older app versions) still overwrites
  unconditionally.
- **The inbox is one JSON object.** Two captures POSTed at the same instant can lose one. That's fine for a
  single phone.
- **Cloudflare is a single point of failure.** During an outage, sync stops; your browsers keep working with
  their local notes and sync when it's back.
- **A stolen encryption key is catastrophic.** If your key is taken from any device, everything uploaded can
  be decrypted. Recovery means a new key (see above).

## Configuration reference

`wrangler.toml` (top level, what you deploy):

```toml
name = "txtshell-sync"
main = "src/worker.ts"
compatibility_date = "2026-01-01"

[[r2_buckets]]
binding = "STORAGE"
bucket_name = "txtshell-sync-storage"
```

The `[env.reference]` section below that is our own deployment (it declares a custom domain on txtshell.com).
Ignore it.

Environment binding (`src/worker.ts`):

```typescript
interface Env {
  STORAGE: R2Bucket;   // R2 bucket binding
  AUTH_SECRET: string; // set via: npx wrangler secret put AUTH_SECRET
}
```

Storage keys (`USER_ID` is fixed to `kavan` in v1):

- `users/kavan/blocks.encrypted`: the encrypted blocks blob
- `users/kavan/inbox.json`: the inbox array

## License

[MIT](LICENSE). Copyright (c) 2026 Kavan Ravi.
