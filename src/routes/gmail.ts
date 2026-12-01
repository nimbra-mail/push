import { jwtVerify } from 'jose';
import { addressKey, opaqueId } from '../crypto.js';
import type { Deps } from '../deps.js';
import { gmailPush } from '../apns.js';
import { fanOut } from '../fanout.js';
import { HttpError, bearer, empty, readJson } from '../http.js';
import { log } from '../log.js';
import { HISTORY_TTL_MS, gmailTargets, keys } from '../store.js';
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
  if (!(await deps.limiter.allow('push', opaqueId(deps.config.addressHmacKey, 'push', keys.gmail(hmac))))) {
    log({ event: 'gmail', outcome: 'rate_limited', provider: 'gmail' });
    return empty(204);
  }
  deps.waitUntil(
    fanOut(
      deps,
      'gmail',
      targets.map(({ deviceId, hint }) => ({
        deviceId,
        push: (device) => gmailPush(device.gmailMode, hint, change.historyId),
      })),
      (deviceId) => deps.kv.hdel(keys.gmail(hmac), deviceId),
    ),
  );
  return empty(204);
});
