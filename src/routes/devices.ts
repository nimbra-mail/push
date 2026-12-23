import type { Deps } from '../deps.js';
import { HttpError, empty, readJson } from '../http.js';
import { createDevice, forgetDevice, getDevice, putDevice, secretMatches, type Device } from '../store.js';
import * as v from '../validate.js';
import { authenticate, credentials, limit, limitIp, route } from './common.js';

/** The device a body describes: an APNs one (iOS), or an FCM one (Android); undefined when malformed. */
function describedDevice(body: Record<string, unknown>, secretHash: string): Device | undefined {
  const platform = v.platform(body.platform);
  if (platform === 'fcm') {
    const fcmToken = v.fcmToken(body.fcmToken);
    // Android always gets data messages and checks for itself: Gmail's mode means nothing there.
    return fcmToken ? { secretHash, platform, fcmToken, gmailMode: 'background' } : undefined;
  }
  if (platform !== 'apns') return undefined;
  const apnsToken = v.apnsToken(body.apnsToken);
  const env = v.env(body.env);
  const gmailMode = v.gmailMode(body.gmailMode);
  return apnsToken && env && gmailMode ? { secretHash, apnsToken, env, gmailMode } : undefined;
}

/** POST /v1/devices: creates the device (storing sha256 of its secret) or updates it. */
export const postDevices = route('devices.post', async (request: Request, deps: Deps) => {
  await limitIp(request, deps);
  const { deviceId, secretHash } = credentials(request);
  const body = await readJson(request);
  if (!v.isObject(body)) throw new HttpError(400);
  const device = describedDevice(body, secretHash);
  if (!device) throw new HttpError(400);
  // A relay without FCM configured cannot push to Android: say so before keeping anything.
  if (device.platform === 'fcm' && !deps.fcm) throw new HttpError(501);

  const existing = await getDevice(deps.kv, deviceId);
  if (existing && !secretMatches(existing, secretHash)) throw new HttpError(401);
  await limit(deps, 'registerDevice', 'device', deviceId);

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
