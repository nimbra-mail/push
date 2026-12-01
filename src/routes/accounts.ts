import { addressKey, sha256Hex } from '../crypto.js';
import type { Deps } from '../deps.js';
import { ACCOUNTS_BODY_LIMIT, HttpError, empty, json, readJson } from '../http.js';
import { proveGmail, proveGraph, type Proof } from '../proofs.js';
import { addGmail, addGraph, removeGmail, removeGraph, touchDevice } from '../store.js';
import * as v from '../validate.js';
import { authenticate, limit, limitIp, route } from './common.js';

function check(proof: Proof): void {
  if (proof === 'denied') throw new HttpError(403);
  if (proof === 'unavailable') throw new HttpError(502);
}

/** POST /v1/accounts: proves the account with its token, then registers it for this device. */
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
  if (!provider || !accessToken || !hint || !expiresAt) throw new HttpError(400);

  if (provider === 'gmail') {
    const email = v.email(body.email);
    if (!email) throw new HttpError(400);
    await limit(deps, 'registerDevice', 'device', deviceId);
    check(await proveGmail(deps.fetch, accessToken, email, deps.config.googleClientIds));
    await addGmail(deps.kv, deviceId, addressKey(deps.config.addressHmacKey, email), hint, expiresAt, now);
  } else {
    const subscriptionId = v.subscriptionId(body.subscriptionId);
    const clientState = v.clientState(body.clientState);
    if (!subscriptionId || !clientState) throw new HttpError(400);
    await limit(deps, 'registerDevice', 'device', deviceId);
    const notificationUrl = `${deps.config.publicBaseUrl}/v1/graph`;
    check(await proveGraph(deps.fetch, accessToken, subscriptionId, notificationUrl));
    await addGraph(
      deps.kv,
      subscriptionId,
      { deviceId, hint, clientStateHash: sha256Hex(clientState) },
      expiresAt,
      now,
    );
  }
  await touchDevice(deps.kv, deviceId, now);
  return empty(204);
});

/** DELETE /v1/accounts: unregisters an account; says how many devices still have the address. */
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
    const remaining = await removeGmail(deps.kv, deviceId, addressKey(deps.config.addressHmacKey, email), now);
    await touchDevice(deps.kv, deviceId, now);
    return json(200, { remaining });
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
