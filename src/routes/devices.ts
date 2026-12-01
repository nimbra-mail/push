import type { Deps } from '../deps.js';
import { HttpError, empty, readJson } from '../http.js';
import { createDevice, forgetDevice, getDevice, putDevice, secretMatches, type Device } from '../store.js';
import * as v from '../validate.js';
import { authenticate, credentials, limit, limitIp, route } from './common.js';

/** POST /v1/devices: creates the device (storing sha256 of its secret) or updates it. */
export const postDevices = route('devices.post', async (request: Request, deps: Deps) => {
  await limitIp(request, deps);
  const { deviceId, secretHash } = credentials(request);
  const body = await readJson(request);
  if (!v.isObject(body)) throw new HttpError(400);
  const apnsToken = v.apnsToken(body.apnsToken);
  const env = v.env(body.env);
  const gmailMode = v.gmailMode(body.gmailMode);
  if (!apnsToken || !env || !gmailMode) throw new HttpError(400);

  const existing = await getDevice(deps.kv, deviceId);
  if (existing && !secretMatches(existing, secretHash)) throw new HttpError(401);
  await limit(deps, 'registerDevice', 'device', deviceId);

  const device: Device = { secretHash, apnsToken, env, gmailMode };
  const now = deps.now();
  if (!existing && !(await createDevice(deps.kv, deviceId, device, now))) {
    // Another call created it in between: it must carry the same secret.
    const raced = await getDevice(deps.kv, deviceId);
    if (!raced || !secretMatches(raced, secretHash)) throw new HttpError(401);
  }
  await putDevice(deps.kv, deviceId, device, now);
  return empty(204);
});

/** DELETE /v1/devices: forgets the device and every registration it holds. */
export const deleteDevices = route('devices.delete', async (request: Request, deps: Deps) => {
  await limitIp(request, deps);
  const { deviceId } = await authenticate(request, deps);
  await forgetDevice(deps.kv, deviceId, deps.now());
  return empty(204);
});
