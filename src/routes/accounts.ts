import { addressKey, sha256Hex } from '../crypto.js';
import type { Deps } from '../deps.js';
import { ACCOUNTS_BODY_LIMIT, HttpError, empty, json, readJson } from '../http.js';
import { proveGmail, proveGraph, type Proof } from '../proofs.js';
import { addGmail, gmailTargets, gmailWatch, removeGmail, removeGraph, replaceGraph, touchDevice } from '../store.js';
import * as v from '../validate.js';
import { authenticate, limit, limitIp, route } from './common.js';

function check(proof: Proof): void {
  if (proof === 'denied') throw new HttpError(403);
  if (proof === 'unavailable') throw new HttpError(502);
}

/**
 * POST /v1/accounts: proves the account with its token, then registers it for this device.
 * Gmail answers 200 `{ watch }`: what the address's one watch must cover for every device
 * registered for it. Graph answers 204.
 */
export const postAccounts = route('accounts.post', async (request: Request, deps: Deps) => {
  await limitIp(request, deps);
  const { deviceId } = await authenticate(request, deps);
  const body = await readJson(request, ACCOUNTS_BODY_LIMIT);
  if (!v.isObject(body)) throw new HttpError(400);
  const now = deps.now();
  const provider = v.provider(body.provider);
  const accessToken = v.accessToken(body.accessToken);
  const hint = v.hint(body.hint);
  const expiresAt = v.expiresAt(body.expiresAt, now);
  const folders = v.folders(body.folders);
  if (!provider || !accessToken || !hint || !expiresAt || !folders) throw new HttpError(400);

  if (provider === 'gmail') {
    const email = v.email(body.email);
    if (!email) throw new HttpError(400);
    await limit(deps, 'registerDevice', 'device', deviceId);
    check(await proveGmail(deps.fetch, accessToken, email, deps.config.googleClientIds));
    const hmac = addressKey(deps.config.addressHmacKey, email);
    await addGmail(deps.kv, deviceId, hmac, hint, folders, expiresAt, now);
    const watch = gmailWatch(await gmailTargets(deps.kv, hmac, now));
    await touchDevice(deps.kv, deviceId, now);
    return json(200, { watch });
  } else {
    const subscriptionId = v.subscriptionId(body.subscriptionId);
    const clientState = v.clientState(body.clientState);
    if (!subscriptionId || !clientState) throw new HttpError(400);
    await limit(deps, 'registerDevice', 'device', deviceId);
    const notificationUrl = `${deps.config.publicBaseUrl}/v1/graph`;
    check(await proveGraph(deps.fetch, accessToken, subscriptionId, notificationUrl, folders));
    const registration = { deviceId, hint, clientStateHash: sha256Hex(clientState) };
    await replaceGraph(
      deps.kv,
      subscriptionId,
      folders === 'all' ? { ...registration, f: 'all' } : registration,
      expiresAt,
      now,
    );
  }
  await touchDevice(deps.kv, deviceId, now);
  return empty(204);
});

/**
 * DELETE /v1/accounts: unregisters an account. Gmail says how many devices still have the
 * address and what its watch must cover for them (`watch`, absent when none is left).
 */
export const deleteAccounts = route('accounts.delete', async (request: Request, deps: Deps) => {
  await limitIp(request, deps);
  const { deviceId } = await authenticate(request, deps);
  const body = await readJson(request);
  if (!v.isObject(body)) throw new HttpError(400);
  const now = deps.now();
  const provider = v.provider(body.provider);
  if (provider === 'gmail') {
    const email = v.email(body.email);
    if (!email) throw new HttpError(400);
    const left = await removeGmail(deps.kv, deviceId, addressKey(deps.config.addressHmacKey, email), now);
    await touchDevice(deps.kv, deviceId, now);
    return json(200, left.length > 0 ? { remaining: left.length, watch: gmailWatch(left) } : { remaining: 0 });
  }
  if (provider === 'graph') {
    const subscriptionId = v.subscriptionId(body.subscriptionId);
    if (!subscriptionId) throw new HttpError(400);
    await removeGraph(deps.kv, deviceId, subscriptionId);
    await touchDevice(deps.kv, deviceId, now);
    return json(200, { remaining: 0 });
  }
  throw new HttpError(400);
});
