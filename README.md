<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/icon-dark.png" />
    <img src=".github/assets/icon-light.png" alt="Nimbra" width="128" height="128" />
  </picture>

  <h1>Nimbra push</h1>

  <p><strong>New mail the moment it arrives. Never the mail itself.</strong></p>

  <p>
    The push relay behind <a href="https://github.com/nimbra-mail/ios">Nimbra for iOS</a> and <a href="https://github.com/nimbra-mail/android">Android</a>, at <code>push.nimbra.me</code>.<br />
    It turns Gmail and Outlook's "something changed" signals into Apple and Firebase pushes, and the phone fetches the mail itself.
  </p>

  <p>
    <img src="https://img.shields.io/badge/TypeScript-5-3178c6?style=flat&logo=typescript&logoColor=white" alt="TypeScript" />
    <img src="https://img.shields.io/badge/runtime-Vercel%20Functions-black?style=flat&logo=vercel" alt="Vercel Functions" />
    <img src="https://img.shields.io/badge/store-Upstash%20Redis-00e9a3?style=flat&logo=redis&logoColor=white" alt="Upstash Redis" />
    <img src="https://img.shields.io/badge/push-Gmail%20%C2%B7%20Outlook%20%E2%86%92%20APNs%20%C2%B7%20FCM-555?style=flat" alt="Gmail and Outlook to APNs and FCM" />
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-AGPL--3.0-3da639?style=flat" alt="AGPL-3.0 license" /></a>
    <a href="https://nimbra.me/discord"><img src="https://img.shields.io/badge/chat-Discord-5865F2?style=flat&logo=discord&logoColor=white" alt="Discord" /></a>
  </p>

  <p>
    <a href="#how-it-works">How it works</a> ·
    <a href="#privacy">Privacy</a> ·
    <a href="#api-v1">API</a> ·
    <a href="#local-development">Development</a> ·
    <a href="#deploy">Deploy</a> ·
    <a href="CONTRIBUTING.md">Contributing</a> ·
    <a href="https://nimbra.me/discord">Discord</a>
  </p>
</div>

## How it works

1. **The iPhone asks the provider to watch its Inbox** (or, when the user wants to hear about
   every folder, the whole mailbox), with its own sign-in: a Gmail watch on a Google Cloud
   Pub/Sub topic, or a Microsoft Graph subscription to new messages.
2. **The provider tells the relay** that a mailbox changed. Gmail sends an address and a history
   id; Graph sends a subscription id and a message id. No subject, no sender, no body.
3. **The relay wakes the right phone**, through APNs for an iPhone or Firebase Cloud Messaging
   (FCM) for an Android phone, with an opaque hint for the account.
4. **The phone fetches what's new itself**, straight from Gmail or Outlook, and shows the sender
   and subject.

IMAP accounts have no push to listen to; the app checks them in the background.

It runs as TypeScript on Vercel Functions (Node.js runtime, no framework), with Upstash Redis for
state, HTTP/2 straight to APNs, and FCM's HTTP v1 API for Android. The mail engine's client for it lives in
[core](https://github.com/nimbra-mail/core).

## Privacy

The relay knows that *some* account changed, and which device to wake. Nothing more.

- **No mail.** Gmail's notification carries an address and a history id; Graph's carries a
  subscription id and a message id. The relay forwards the id to the device, which fetches
  the mail itself, over its own connection.
- **No OAuth tokens kept.** At registration the app sends an access token once, so the relay
  can check the app really owns the account (Google tokeninfo, or reading the Graph
  subscription). The token is used for that one request and dropped: never stored, never
  logged.
- **No addresses kept.** A Gmail address is stored only as an HMAC (`ADDRESS_HMAC_KEY`) of
  its lowercase form. Push payloads carry an opaque per-account hint from the app, never an
  address; the server refuses a hint containing `@`.
- **What is stored**, all in Redis and all with a TTL: the address HMAC, Graph subscription
  ids, device ids, APNs and FCM tokens (with which of the two a device uses), the SHA-256 of each device secret and of each Graph
  clientState, whether a registration is for every folder (`"f":"all"`, absent for the
  inbox), the last Gmail history id per address, burst windows (seconds), and rate limit
  counters. No folder or label name is ever sent or kept.
- **Logs** go through one helper with a fixed set of fields (`event`, `route`, `outcome`,
  `provider`, `count`, `apnsReason`, `fcmError`, `ms`). Addresses, HMACs, tokens, device tokens, ids,
  clientStates, bodies and upstream error messages never reach a log line.

## API (v1)

All bodies are JSON, at most 4 KB (`POST /v1/accounts` up to 8 KB, for work account tokens; Graph notification batches up to 64 KB). The full
contract, shared with the client in `nimbra-core`, is summed up here.

Device calls carry `X-Nimbra-Device: <uuid v4>` and `Authorization: Bearer <device secret>`
(32 random bytes, base64url). The first `POST /v1/devices` stores the secret's SHA-256;
every later call must present the same secret.

| Endpoint | What | Replies |
| --- | --- | --- |
| `POST /v1/devices` | iOS: `{ apnsToken, env: "sandbox" \| "production", gmailMode: "background" \| "alert" }` (`platform: "apns"` may be added). Android: `{ platform: "fcm", fcmToken }` (32 to 4096 of `A-Z a-z 0-9 _ : -`). Creates or updates the device (TTL 60 days, refreshed on every call); a device may change platform | 204; 400, 401, 413, 429, 501 (FCM not configured on this relay) |
| `DELETE /v1/devices` | Forgets the device and every registration it holds | 204; 401, 404, 429 |
| `POST /v1/accounts` | Gmail: `{ provider: "gmail", email, accessToken, hint, expiresAt, folders? }`, proved with tokeninfo (`azp` or `aud` in `GOOGLE_CLIENT_IDS`, same verified address). Graph: `{ provider: "graph", subscriptionId, clientState, accessToken, hint, expiresAt, folders? }`, proved by reading the subscription (its `notificationUrl` must be `PUBLIC_BASE_URL/v1/graph`; with `folders: "all"` its `resource` must be the whole mailbox, `me/messages` or `users/{id}/messages`, a query allowed). `folders` is `"inbox"` (the default when absent) or `"all"`. A Graph registration replaces the device's earlier one for the same `hint` and `folders` | Gmail 200 `{ "watch": "inbox" \| "all" }`, Graph 204; 400, 401, 403 (proof failed), 404 (unknown device), 429, 502 (Google or Microsoft unreachable) |
| `DELETE /v1/accounts` | `{ provider: "gmail", email }` or `{ provider: "graph", subscriptionId }` | 200 `{ "remaining": n, "watch"? }`: devices still registered for the Gmail address, and what its watch must cover for them when any are left (Graph: `{ "remaining": 0 }`) |
| `POST /v1/gmail` | Pub/Sub push, OIDC-authenticated. Drops a history id not newer than the last one seen | 204 always once authenticated (also for unknown addresses); 401 |
| `POST /v1/graph` | `?validationToken=` echo (`text/plain`), or change notifications: clientState checked in constant time, dedupe on subscription and message for 10 minutes. An inbox subscription's message is an alert; an all-folders one's is a silent wake, coalesced | 200 (echo), 202 |
| `POST /v1/graph/lifecycle` | Same echo; `reauthorizationRequired`, `subscriptionRemoved` and `missed` send the device a renew push | 200 (echo), 202 |

### APNs payloads (topic `com.riangle.nimbra`)

`n.v` is the payload version, `n.a` the app's hint.

| Push | Type, priority | Payload |
| --- | --- | --- |
| Graph new message | alert, 10 | `{"aps":{"alert":{"title":"Nimbra","body":"New message"},"mutable-content":1,"sound":"default"},"n":{"v":1,"p":"m","a":"<hint>","m":"<message id>"}}` |
| Graph, all folders | background, 5 | `{"aps":{"content-available":1},"n":{"v":1,"p":"f","a":"<hint>"}}` |
| Gmail change, `background` mode | background, 5 | `{"aps":{"content-available":1},"n":{"v":1,"p":"g","a":"<hint>","h":"<historyId>"}}` |
| Gmail change, `alert` mode | alert, 10 | the Graph alert with `"p":"g","h":"<historyId>"` and no `m` |
| Renew request | background, 5 | `{"aps":{"content-available":1},"n":{"v":1,"p":"r","a":"<hint>"}}` |

When APNs answers 410, or 400 `BadDeviceToken`, the device and all its registrations are
deleted.

### FCM messages (Android)

Every push to an Android device is a **data-only** message: no `notification` block, so nothing
of it is shown by Google or the system. The app wakes, fetches what is new itself and posts its
own notification, honouring its per-account switches. `data` is exactly the APNs payload's `n`
object, each value a string (FCM's data is string to string); nothing of `aps` goes.

| Push | `android.priority` | `data` |
| --- | --- | --- |
| Graph new message | `HIGH` | `{"v":"1","p":"m","a":"<hint>","m":"<message id>"}` |
| Graph, all folders | `HIGH` | `{"v":"1","p":"f","a":"<hint>"}` |
| Gmail change | `HIGH` | `{"v":"1","p":"g","a":"<hint>","h":"<historyId>"}` |
| Renew request | `NORMAL` | `{"v":"1","p":"r","a":"<hint>"}` |

Messages live for an hour (`ttl` `3600s`). An Android device's `gmailMode` is always
`background`: the app decides what to show. When FCM answers 404 `UNREGISTERED`, 400
`INVALID_ARGUMENT` or 403 `SENDER_ID_MISMATCH`, the device and all its registrations are
deleted, as for APNs' 410. Coalescing and limits are the same for both platforms.

### Every folder

By default a registration is for the Inbox. With `folders: "all"` the user hears about new mail
in their own folders and labels too, as the Mac app's "Notify about: All folders" does:

- **Gmail** keeps one watch per address, shared by every device registered for it. The reply's
  `watch` says what that watch must cover: `"all"` when any device registered for the address
  asked for every folder, else `"inbox"`. The app makes the watch accordingly: `labelIds:
  ["INBOX"]`, `include` for the inbox; `labelIds: ["SENT", "DRAFT", "SPAM", "TRASH"]`,
  `exclude` for every folder. Pushes are the same Gmail pushes; the app's change check
  (`checkForChanges`, with `notifyAllFolders`) finds what is new and unread outside the inbox
  (`newUnreadElsewhere`) and leaves out Sent, Drafts, Spam, Trash and Archive.
- **Microsoft** gets a second subscription, to the whole mailbox (`me/messages`), registered with
  `folders: "all"`, beside the inbox one. Graph's notification names no folder, and the relay
  reads no mail, so it cannot tell a message filed in a folder from one sent or drafted: each
  becomes a silent wake (`"p":"f"`), coalesced as Gmail's are, and the app checks for changes
  and notifies itself. The inbox subscription keeps its alert per message.
- **Changing it** is registering again: Gmail replaces the device's entry (and the app makes the
  watch the reply asks for); a Graph registration replaces the device's earlier one for the same
  account (`hint`) and `folders`. Going back to the inbox, the app unregisters the all-folders
  subscription (`DELETE /v1/accounts`) and deletes it at Graph.

### Limits

- Registration (`/v1/devices`, `/v1/accounts`): 10 a minute per IP, and `POST`s 30 a day
  per device. Over the limit: 429.
- Pushes: 120 an hour per registration (a Gmail address or a Graph subscription); the rest
  are dropped quietly.
- Gmail bursts (and all-folders Graph wakes, per subscription): Pub/Sub often sends several
  notifications for one mailbox change, and iOS budgets silent pushes, so each device gets at
  most one Gmail push per 8 second window. The
  first notification pushes at once and opens the window; the first one inside an open
  window schedules one trailing push for when it closes (with the newest historyId), so
  mail that arrived meanwhile is never missed; the rest are dropped. The trailing push
  opens the next window and counts against the hourly limit. Pub/Sub still gets its 204 at
  once. An inbox Graph subscription is not coalesced: each of its notifications is a new
  message.

## Environment

| Variable | What |
| --- | --- |
| `APNS_KEY_ID` | The APNs auth key's id |
| `APNS_TEAM_ID` | The Apple developer team id |
| `APNS_TOPIC` | The app's bundle id (`com.riangle.nimbra`) |
| `APNS_PRIVATE_KEY` | The `.p8` key's PEM (escaped `\n` newlines are fine). Never commit it |
| `KV_REST_API_URL`, `KV_REST_API_TOKEN` | Upstash Redis, set by the Vercel integration (`UPSTASH_REDIS_REST_URL` and `_TOKEN` work too) |
| `ADDRESS_HMAC_KEY` | At least 32 random characters (`openssl rand -base64 48`). Changing it orphans every Gmail registration until the apps register again |
| `GOOGLE_CLIENT_IDS` | Comma-separated OAuth client ids whose tokens may register Gmail accounts |
| `PUBSUB_AUDIENCE` | The OIDC audience set on the Pub/Sub push subscription: `PUBLIC_BASE_URL/v1/gmail` |
| `PUBSUB_SERVICE_ACCOUNT` | The invoker service account's email |
| `PUBLIC_BASE_URL` | The public origin, `https://push.nimbra.me`, no trailing slash |
| `FCM_PROJECT_ID` | Optional, for Android: the Firebase project's id |
| `FCM_CLIENT_EMAIL` | The sending service account's email (`…@<project>.iam.gserviceaccount.com`) |
| `FCM_PRIVATE_KEY` | That service account key's `private_key` PEM (escaped `\n` newlines are fine). Never commit it |

The three `FCM_*` variables go together: all set turns Android push on, none leaves it off (Android
devices then get 501), and only some stops the relay with a config error. `GOOGLE_CLIENT_IDS`
must also list the Android app's Google client id, so its Gmail sign-ins can register.

`.env.example` lists them with placeholders.

## Local development

```bash
pnpm install
pnpm typecheck
pnpm test
```

The tests run offline: an in-memory store and rate limiter, a fake APNs sender (and a
loopback HTTP/2 server for the real one), a local key set for the Pub/Sub tokens, and a
stubbed `fetch`.

To run the functions locally, link the project and pull its development env into
`.env.local` (ignored by git), then start the dev server:

```bash
vercel link
vercel env pull .env.local
vercel dev
```

## Layout

| Path | What |
| --- | --- |
| `api/` | One Vercel Function per route; `vercel.json` rewrites `/v1/*` to them |
| `src/routes/` | The handlers, taking a `Request` and their dependencies (`Deps`) |
| `src/store.ts` | The Redis layout and every read and write, behind the small `Kv` interface |
| `src/apns.ts` | Payloads, the provider token, the HTTP/2 sender |
| `src/fcm.ts` | FCM's data messages, the service account's access token, the HTTP v1 sender |
| `src/coalesce.ts` | Burst windows for silent pushes (Gmail, all-folders Graph) |
| `src/proofs.ts` | Ownership proofs (tokeninfo, Graph subscription) |
| `src/log.ts` | The only logger |
| `test/` | Vitest |

## Deploy

1. A Vercel project from this repo (framework preset: Other), domain `push.nimbra.me`.
2. The Upstash Redis integration on the project (sets `KV_REST_API_URL` and `KV_REST_API_TOKEN`).
3. The other variables above, for Production (and Preview if previews should work).
   Mark `APNS_PRIVATE_KEY`, `FCM_PRIVATE_KEY` and `ADDRESS_HMAC_KEY` sensitive.
4. Pushes to `main` deploy to production.

## Google Cloud Pub/Sub setup

Gmail publishes mailbox changes to a Pub/Sub topic; a push subscription delivers them here,
signed with an OIDC token from a service account that has no keys.

```bash
PROJECT=<project id>
PROJECT_NUMBER=<project number>
INVOKER=nimbra-push-invoker@$PROJECT.iam.gserviceaccount.com

gcloud services enable pubsub.googleapis.com --project $PROJECT

# The topic Gmail publishes to, and Gmail's right to publish.
gcloud pubsub topics create gmail-push --project $PROJECT
gcloud pubsub topics add-iam-policy-binding gmail-push --project $PROJECT \
  --member serviceAccount:gmail-api-push@system.gserviceaccount.com \
  --role roles/pubsub.publisher

# The invoker: an identity for the push, with no keys (never create one).
gcloud iam service-accounts create nimbra-push-invoker --project $PROJECT \
  --display-name "Nimbra push invoker"
# Pub/Sub's service agent mints the invoker's OIDC tokens.
gcloud iam service-accounts add-iam-policy-binding $INVOKER --project $PROJECT \
  --member serviceAccount:service-$PROJECT_NUMBER@gcp-sa-pubsub.iam.gserviceaccount.com \
  --role roles/iam.serviceAccountTokenCreator

# The push subscription, authenticated with OIDC (audience = PUBLIC_BASE_URL/v1/gmail).
gcloud pubsub subscriptions create gmail-push-relay --project $PROJECT \
  --topic gmail-push \
  --push-endpoint https://push.nimbra.me/v1/gmail \
  --push-auth-service-account $INVOKER \
  --push-auth-token-audience https://push.nimbra.me/v1/gmail \
  --ack-deadline 10 \
  --expiration-period never
```

Then set `PUBSUB_AUDIENCE=https://push.nimbra.me/v1/gmail` and
`PUBSUB_SERVICE_ACCOUNT=$INVOKER`. The app watches the mailbox with
`topicName: projects/<project id>/topics/gmail-push`.

## Firebase (Android) setup

FCM sends with a service account that may only send messages. Use the Firebase project the
Android app's `google-services.json` comes from (it can be the Pub/Sub project).

```bash
PROJECT=<firebase project id>
SENDER=nimbra-push-fcm@$PROJECT.iam.gserviceaccount.com

gcloud services enable fcm.googleapis.com --project $PROJECT
gcloud iam service-accounts create nimbra-push-fcm --project $PROJECT \
  --display-name "Nimbra push FCM sender"
gcloud projects add-iam-policy-binding $PROJECT \
  --member serviceAccount:$SENDER --role roles/firebasecloudmessaging.admin
# One key, straight into Vercel; never keep it on disk or in the repo.
gcloud iam service-accounts keys create /dev/stdout --iam-account $SENDER \
  | jq -r .private_key | vercel env add FCM_PRIVATE_KEY production --sensitive
```

Then set `FCM_PROJECT_ID=$PROJECT` and `FCM_CLIENT_EMAIL=$SENDER`, and redeploy.

## Contributing

[CONTRIBUTING.md](CONTRIBUTING.md) has how to work on it and the commit style
([Conventional Commits](https://www.conventionalcommits.org/en/v1.0.0/)). Found a security problem? Report it
privately: see [SECURITY.md](SECURITY.md).
Questions or ideas? Talk to us on [Discord](https://nimbra.me/discord).

## License

Nimbra push is free software, licensed under the GNU Affero General Public License v3.0 or later ([LICENSE](LICENSE)). Versions released before this change were MIT ([docs/license-history/MIT-LICENSE.txt](docs/license-history/MIT-LICENSE.txt)).

The AGPL asks that anyone who runs a modified version as a network service offers its source to the people who use it. The relay has no user-facing interface: the source of the relay running at `push.nimbra.me` is this repository. If you run a modified relay, offer its source to the people who use it, under the same license.
