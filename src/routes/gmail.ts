import { jwtVerify } from 'jose';
import { addressKey, opaqueId } from '../crypto.js';
import type { Deps } from '../deps.js';
import { gmailPush } from '../apns.js';
import { fanOut } from '../fanout.js';
import { HttpError, bearer, empty, readJson } from '../http.js';
import { errorOutcome, log } from '../log.js';
import {
  GMAIL_TRAILING_SLACK_MS,
  GMAIL_WINDOW_MS,
  HISTORY_TTL_MS,
  gmailTargets,
  keys,
} from '../store.js';
import * as v from '../validate.js';
import { route } from './common.js';

export const GOOGLE_ISSUER = 'https://accounts.google.com';

/** Verifies the Pub/Sub push's OIDC token: Google signed it, for us, as our invoker account. */
export async function verifyPubsub(request: Request, deps: Deps): Promise<boolean> {
  const token = bearer(request);
  if (!token) return false;
  try {
    const { payload } = await jwtVerify(token, deps.jwks, {
      issuer: GOOGLE_ISSUER,
      audience: deps.config.pubsubAudience,
      algorithms: ['RS256'],
      clockTolerance: 30,
      currentDate: new Date(deps.now()),
    });
    return (
      typeof payload.email === 'string' &&
      payload.email.toLowerCase() === deps.config.pubsubServiceAccount &&
      payload.email_verified === true
    );
  } catch {
    return false;
  }
}

/** The Gmail notification inside a Pub/Sub push, or undefined when it isn't one. */
function notification(body: unknown): { email: string; historyId: string } | undefined {
  if (!v.isObject(body) || !v.isObject(body.message) || typeof body.message.data !== 'string') return undefined;
  if (body.message.data.length > 2048) return undefined;
  let data: unknown;
  try {
    data = JSON.parse(Buffer.from(body.message.data, 'base64').toString('utf8'));
  } catch {
    return undefined;
  }
  if (!v.isObject(data)) return undefined;
  const email = v.email(data.emailAddress);
  const historyId = v.historyId(data.historyId);
  return email && historyId ? { email, historyId } : undefined;
}

/**
 * POST /v1/gmail: Pub/Sub push. Always 204 once authenticated (also for unknown addresses and
 * malformed messages), so Pub/Sub neither retries nor learns which addresses are registered.
 */
export const postGmail = route('gmail', async (request: Request, deps: Deps) => {
  if (!(await verifyPubsub(request, deps))) throw new HttpError(401);
  let body: unknown;
  try {
    body = await readJson(request);
  } catch {
    return empty(204);
  }
  const change = notification(body);
  if (!change) return empty(204);

  const now = deps.now();
  const hmac = addressKey(deps.config.addressHmacKey, change.email);
  const targets = await gmailTargets(deps.kv, hmac, now);
  if (targets.length === 0) return empty(204);
  // Pub/Sub delivers at least once and out of order: only a newer historyId goes through.
  if (!(await deps.kv.setIfGreater(keys.history(hmac), change.historyId, now + HISTORY_TTL_MS))) {
    log({ event: 'gmail', outcome: 'stale', provider: 'gmail' });
    return empty(204);
  }
  const { leading, trailing, delay } = await coalesce(deps, hmac, targets, now);
  if (leading.length < targets.length) {
    log({ event: 'gmail', outcome: 'coalesced', provider: 'gmail', count: targets.length - leading.length });
  }
  if (leading.length > 0) {
    if (await allowPush(deps, hmac)) {
      deps.waitUntil(send(deps, hmac, leading, change.historyId));
    } else {
      log({ event: 'gmail', outcome: 'rate_limited', provider: 'gmail' });
    }
  }
  if (trailing.length > 0) deps.waitUntil(trailingPush(deps, hmac, trailing, delay));
  return empty(204);
});

type Target = { deviceId: string; hint: string };

/**
 * Gmail Pub/Sub sends several notifications for one mailbox change, and iOS budgets silent
 * pushes, so each device gets at most one push per window. The first notification opens the
 * window and pushes now (leading); the first one inside an open window claims a single
 * trailing push at the window's end, so mail that arrived meanwhile is never missed; the
 * rest are dropped. Returns the targets to push now, those this request owns the trailing
 * push for, and how long to wait before it.
 */
async function coalesce(
  deps: Deps,
  hmac: string,
  targets: Target[],
  now: number,
): Promise<{ leading: Target[]; trailing: Target[]; delay: number }> {
  const windowEnd = now + GMAIL_WINDOW_MS;
  const leading: Target[] = [];
  const trailing: Target[] = [];
  let delay = 0;
  await Promise.all(
    targets.map(async (target) => {
      const window = keys.gmailWindow(hmac, target.deviceId);
      if (await deps.kv.set(window, String(windowEnd), { pxat: windowEnd, nx: true })) {
        leading.push(target);
        return;
      }
      const claim = keys.gmailTrailing(hmac, target.deviceId);
      if (await deps.kv.set(claim, '1', { pxat: windowEnd + GMAIL_TRAILING_SLACK_MS, nx: true })) {
        trailing.push(target);
        // The window's value is its end; gone means it just closed.
        const end = Number(await deps.kv.get(window));
        const left = Number.isFinite(end) ? end - now : 0;
        delay = Math.max(delay, Math.min(GMAIL_WINDOW_MS, left));
      }
    }),
  );
  return { leading, trailing, delay };
}

/**
 * Waits for the window to close, opens a new one, releases the claim, then pushes the newest
 * historyId to the devices still registered. A notification that comes after the release
 * claims the next trailing push; one that came before is covered by this one.
 */
async function trailingPush(deps: Deps, hmac: string, targets: Target[], delay: number): Promise<void> {
  try {
    await deps.sleep(delay);
    const now = deps.now();
    const windowEnd = now + GMAIL_WINDOW_MS;
    for (const { deviceId } of targets) {
      await deps.kv.set(keys.gmailWindow(hmac, deviceId), String(windowEnd), { pxat: windowEnd });
      await deps.kv.del(keys.gmailTrailing(hmac, deviceId));
    }
    const ids = new Set(targets.map((t) => t.deviceId));
    const live = (await gmailTargets(deps.kv, hmac, now)).filter((t) => ids.has(t.deviceId));
    const historyId = await deps.kv.get(keys.history(hmac));
    if (live.length === 0 || historyId === null) return;
    if (!(await allowPush(deps, hmac))) {
      log({ event: 'gmail', outcome: 'rate_limited', provider: 'gmail' });
      return;
    }
    log({ event: 'gmail', outcome: 'trailing', provider: 'gmail', count: live.length });
    await send(deps, hmac, live, historyId);
  } catch (error) {
    log({ event: 'gmail', outcome: errorOutcome(error), provider: 'gmail' });
  }
}

/** Counts one push against the address's rate limit; false when over it. */
function allowPush(deps: Deps, hmac: string): Promise<boolean> {
  return deps.limiter.allow('push', opaqueId(deps.config.addressHmacKey, 'push', keys.gmail(hmac)));
}

/** Sends one Gmail push to each target. */
function send(deps: Deps, hmac: string, targets: Target[], historyId: string): Promise<void> {
  return fanOut(
    deps,
    'gmail',
    targets.map(({ deviceId, hint }) => ({
      deviceId,
      push: (device) => gmailPush(device.gmailMode, hint, historyId),
    })),
    (deviceId) => deps.kv.hdel(keys.gmail(hmac), deviceId),
  );
}
