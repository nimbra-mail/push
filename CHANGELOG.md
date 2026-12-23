# nimbra-push changelog

Changes to Nimbra's push relay (push.nimbra.me). The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the API is versioned in its path (`/v1`): a change that breaks the app's client gets a new version.

## [Unreleased]

### Added
- **Android, through Firebase Cloud Messaging.** `POST /v1/devices` takes `{ platform: "fcm", fcmToken }` beside the iOS body (unchanged; `platform` absent is APNs), and every push to such a device goes out over FCM's HTTP v1 API as a data-only message: its `data` is the APNs payload's `n` fields as strings, high priority for new mail and normal for a renew request, with no notification text. FCM's `UNREGISTERED`, `INVALID_ARGUMENT` and `SENDER_ID_MISMATCH` drop the device as APNs' 410 does. It is on when `FCM_PROJECT_ID`, `FCM_CLIENT_EMAIL` and `FCM_PRIVATE_KEY` are set; without them Android devices get 501.
- **Notifications for every folder.** `POST /v1/accounts` takes an optional `folders`: `"inbox"` (the default, so older apps are unchanged) or `"all"`, kept as one flag on the registration. Gmail answers 200 `{ "watch": "inbox" | "all" }`, what the address's one shared watch must cover so every device registered for it hears what it asked for (`DELETE` says the same for the devices left). A Graph registration for every folder must be a subscription to the whole mailbox (`me/messages`), and each of its notifications becomes a silent wake (`"p":"f"`, no message id), coalesced like Gmail's, since the relay cannot tell mail filed in a folder from mail sent or drafted; the app checks for changes and notifies itself. Inbox subscriptions keep their alert per message.

### Changed
- **The relay is now AGPL-3.0-or-later.** Anyone who runs a modified relay as a service must offer its source to the people who use it. Earlier versions stay MIT (`docs/license-history/MIT-LICENSE.txt`).
- Registering a Graph subscription replaces the device's earlier one for the same account (`hint`) and folders, so a subscription made again never leaves the old one pushing.
- Burst coalescing lives in `src/coalesce.ts`, shared by Gmail and all-folders Graph; Gmail's behaviour is unchanged.
- Every response sends `Content-Security-Policy: default-src 'none'; frame-ancestors 'none'` and `X-Frame-Options: DENY`. The relay serves no pages, so nothing changes for the app; security scanners stop flagging their absence.
- Gmail pushes are coalesced per device: at most one per 8 second window, plus one trailing push after a burst (with the newest historyId), so a burst of Pub/Sub notifications for one change no longer spends the device's silent push budget. Graph is unchanged.
- Functions run in `iad1` (US East), next to the Upstash database.
- The Redis store is read from the Vercel Upstash integration's `KV_REST_API_URL` and `KV_REST_API_TOKEN` (the `UPSTASH_REDIS_REST_*` names still work).
- `POST /v1/accounts` takes bodies up to 8 KB and access tokens up to 6144 characters, so Microsoft work and school accounts (whose Graph tokens are JWTs of a few KB) can register.

### Added
- **The push relay, API v1.** Devices register with a device id and secret (`POST`/`DELETE /v1/devices`), then each account with a one-time ownership proof (`POST`/`DELETE /v1/accounts`): Google tokeninfo for Gmail, the subscription itself for Microsoft Graph. The token is used once and dropped.
- **Gmail through Pub/Sub** (`POST /v1/gmail`): the push's OIDC token is checked against Google's keys, audience and invoker account; an older or repeated historyId is dropped; unknown addresses get the same 204.
- **Microsoft Graph change notifications** (`POST /v1/graph`, `/v1/graph/lifecycle`): the validation echo, a constant-time clientState check, 10 minute dedupe, and a renew push when Graph asks for reauthorization.
- **APNs over HTTP/2** with a cached ES256 provider token, one session per host, and the payloads of the contract (no address ever). A token Apple calls dead takes its device and registrations with it.
- **Privacy by design**: addresses are stored only as an HMAC, device secrets and clientStates only as SHA-256, everything with a TTL; logs carry a fixed set of fields and never an address, token, id or body.
- Rate limits: registration 10 a minute per IP and 30 a day per device; pushes 120 an hour per registration.
