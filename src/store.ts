import { digestsEqual } from './crypto.js';
import type { Kv } from './kv.js';
import type { Env, GmailMode } from './validate.js';

/**
 * Redis layout (every key expires):
 *   dev:{deviceId}  device JSON {secretHash, apnsToken, env, gmailMode}       60 d, refreshed
 *   dk:{deviceId}   set of the registration keys the device holds           60 d, refreshed
 *   gm:{hmac}       hash deviceId -> {hint, exp}                     last exp + 1 d
 *   gh:{hmac}       last Gmail historyId pushed for the address               8 d, refreshed
 *   gr:{subId}      Graph registration JSON {deviceId, hint, clientStateHash} exp + 1 h
 *   gn:{hash}       Graph notification seen (subscription + message)          10 min
 *   gw:{hmac}:{dev} Gmail push window for one device; value = its end (ms)    8 s
 *   gt:{hmac}:{dev} a trailing Gmail push is scheduled for the device         10 s
 *   rl:*            rate limit windows (Upstash Ratelimit)
 */
export const DEVICE_TTL_MS = 60 * 86_400_000;
export const GMAIL_GRACE_MS = 86_400_000;
export const GRAPH_GRACE_MS = 3_600_000;
export const HISTORY_TTL_MS = 8 * 86_400_000;
export const DEDUPE_TTL_MS = 10 * 60_000;
/** At most one Gmail push per device per window; a burst inside it gets one trailing push. */
export const GMAIL_WINDOW_MS = 8_000;
/** How long the trailing-push claim outlives the window, in case its function dies. */
export const GMAIL_TRAILING_SLACK_MS = 2_000;

export interface Device {
  secretHash: string;
  apnsToken: string;
  env: Env;
  gmailMode: GmailMode;
}

export interface GraphRegistration {
  deviceId: string;
  hint: string;
  clientStateHash: string;
}

export const keys = {
  device: (id: string) => `dev:${id}`,
  deviceKeys: (id: string) => `dk:${id}`,
  gmail: (hmac: string) => `gm:${hmac}`,
  history: (hmac: string) => `gh:${hmac}`,
  graph: (subscriptionId: string) => `gr:${subscriptionId}`,
  graphSeen: (hash: string) => `gn:${hash}`,
  gmailWindow: (hmac: string, deviceId: string) => `gw:${hmac}:${deviceId}`,
  gmailTrailing: (hmac: string, deviceId: string) => `gt:${hmac}:${deviceId}`,
};

function parse<T>(raw: string | null, check: (value: Record<string, unknown>) => boolean): T | null {
  if (raw === null) return null;
  try {
    const value = JSON.parse(raw) as unknown;
    return typeof value === 'object' && value !== null && check(value as Record<string, unknown>) ? (value as T) : null;
  } catch {
    return null;
  }
}

export async function getDevice(kv: Kv, id: string): Promise<Device | null> {
  return parse<Device>(
    await kv.get(keys.device(id)),
    (v) => typeof v.secretHash === 'string' && typeof v.apnsToken === 'string' && typeof v.env === 'string',
  );
}

/** Creates the device only if absent. Returns false when another call created it first. */
export async function createDevice(kv: Kv, id: string, device: Device, now: number): Promise<boolean> {
  return kv.set(keys.device(id), JSON.stringify(device), { pxat: now + DEVICE_TTL_MS, nx: true });
}

export async function putDevice(kv: Kv, id: string, device: Device, now: number): Promise<void> {
  await kv.set(keys.device(id), JSON.stringify(device), { pxat: now + DEVICE_TTL_MS });
  await kv.pexpireat(keys.deviceKeys(id), now + DEVICE_TTL_MS);
}

/** Refreshes the device's TTL (and its key index) on every authenticated call. */
export async function touchDevice(kv: Kv, id: string, now: number): Promise<void> {
  await kv.pexpireat(keys.device(id), now + DEVICE_TTL_MS);
  await kv.pexpireat(keys.deviceKeys(id), now + DEVICE_TTL_MS);
}

export function secretMatches(device: Device, secretHash: string): boolean {
  return digestsEqual(device.secretHash, secretHash);
}

interface GmailEntry {
  hint: string;
  exp: number;
}

function gmailEntry(raw: string): GmailEntry | null {
  return parse<GmailEntry>(raw, (v) => typeof v.hint === 'string' && typeof v.exp === 'number');
}

/** Live Gmail registrations for an address; expired ones are dropped on the way. */
export async function gmailTargets(kv: Kv, hmac: string, now: number): Promise<{ deviceId: string; hint: string }[]> {
  const all = await kv.hgetall(keys.gmail(hmac));
  const live: { deviceId: string; hint: string }[] = [];
  for (const [deviceId, raw] of Object.entries(all)) {
    const entry = gmailEntry(raw);
    if (entry && entry.exp + GMAIL_GRACE_MS > now) {
      live.push({ deviceId, hint: entry.hint });
    } else {
      await kv.hdel(keys.gmail(hmac), deviceId);
    }
  }
  return live;
}

export async function addGmail(kv: Kv, deviceId: string, hmac: string, hint: string, exp: number, now: number): Promise<void> {
  const key = keys.gmail(hmac);
  await kv.hset(key, deviceId, JSON.stringify({ hint, exp } satisfies GmailEntry));
  // The hash lives as long as its longest registration.
  let latest = exp;
  for (const raw of Object.values(await kv.hgetall(key))) {
    const entry = gmailEntry(raw);
    if (entry && entry.exp > latest) latest = entry.exp;
  }
  await kv.pexpireat(key, latest + GMAIL_GRACE_MS);
  await kv.sadd(keys.deviceKeys(deviceId), key);
  await kv.pexpireat(keys.deviceKeys(deviceId), now + DEVICE_TTL_MS);
}

/** Removes one device from an address; returns how many devices are still registered for it. */
export async function removeGmail(kv: Kv, deviceId: string, hmac: string, now: number): Promise<number> {
  const key = keys.gmail(hmac);
  await kv.hdel(key, deviceId);
  await kv.srem(keys.deviceKeys(deviceId), key);
  const remaining = (await gmailTargets(kv, hmac, now)).length;
  if (remaining === 0) await kv.del(key, keys.history(hmac));
  return remaining;
}

export async function getGraph(kv: Kv, subscriptionId: string): Promise<GraphRegistration | null> {
  return parse<GraphRegistration>(
    await kv.get(keys.graph(subscriptionId)),
    (v) => typeof v.deviceId === 'string' && typeof v.hint === 'string' && typeof v.clientStateHash === 'string',
  );
}

export async function addGraph(
  kv: Kv,
  subscriptionId: string,
  registration: GraphRegistration,
  exp: number,
  now: number,
): Promise<void> {
  const key = keys.graph(subscriptionId);
  await kv.set(key, JSON.stringify(registration), { pxat: exp + GRAPH_GRACE_MS });
  await kv.sadd(keys.deviceKeys(registration.deviceId), key);
  await kv.pexpireat(keys.deviceKeys(registration.deviceId), now + DEVICE_TTL_MS);
}

/** Removes a Graph registration, only if this device holds it. */
export async function removeGraph(kv: Kv, deviceId: string, subscriptionId: string): Promise<void> {
  const key = keys.graph(subscriptionId);
  const existing = await getGraph(kv, subscriptionId);
  if (existing?.deviceId === deviceId) await kv.del(key);
  await kv.srem(keys.deviceKeys(deviceId), key);
}

/** Forgets a device and every registration it holds. */
export async function forgetDevice(kv: Kv, deviceId: string, now: number): Promise<void> {
  for (const key of await kv.smembers(keys.deviceKeys(deviceId))) {
    if (key.startsWith('gm:')) {
      await removeGmail(kv, deviceId, key.slice(3), now);
    } else if (key.startsWith('gr:')) {
      await removeGraph(kv, deviceId, key.slice(3));
    }
  }
  await kv.del(keys.device(deviceId), keys.deviceKeys(deviceId));
}
