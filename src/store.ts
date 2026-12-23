import { digestsEqual } from './crypto.js';
import type { Kv } from './kv.js';
import type { Slot } from './coalesce.js';
import type { Env, Folders, GmailMode } from './validate.js';

/**
 * Redis layout (every key expires):
 *   dev:{deviceId}  device JSON {secretHash, apnsToken, env, gmailMode}       60 d, refreshed
 *                   or, for Android, {secretHash, platform: "fcm", fcmToken, gmailMode}
 *   dk:{deviceId}   set of the registration keys the device holds           60 d, refreshed
 *   gm:{hmac}       hash deviceId -> {hint, exp, f?}                 last exp + 1 d
 *   gh:{hmac}       last Gmail historyId pushed for the address               8 d, refreshed
 *   gr:{subId}      Graph registration JSON {deviceId, hint, clientStateHash, f?}  exp + 1 h
 *   gn:{hash}       Graph notification seen (subscription + message)          10 min
 *   gw:{hmac}:{dev} Gmail push window for one device; value = its end (ms)    8 s
 *   gt:{hmac}:{dev} a trailing Gmail push is scheduled for the device         10 s
 *   fw:{subId}      all-folders Graph push window; value = its end (ms)       8 s
 *   ft:{subId}      a trailing all-folders Graph push is scheduled            10 s
 *
 * `f` is `"all"` for a registration that notifies about every folder; absent is the inbox.
 *   rl:*            rate limit windows (Upstash Ratelimit)
 */
export const DEVICE_TTL_MS = 60 * 86_400_000;
export const GMAIL_GRACE_MS = 86_400_000;
export const GRAPH_GRACE_MS = 3_600_000;
export const HISTORY_TTL_MS = 8 * 86_400_000;
export const DEDUPE_TTL_MS = 10 * 60_000;

/** An iPhone or iPad: pushed through APNs. Records from before Android carry no `platform`. */
export interface ApnsDevice {
  secretHash: string;
  platform?: undefined;
  apnsToken: string;
  env: Env;
  gmailMode: GmailMode;
}

/** An Android phone: pushed through FCM, always as a data message (`gmailMode` is `background`). */
export interface FcmDevice {
  secretHash: string;
  platform: 'fcm';
  fcmToken: string;
  gmailMode: GmailMode;
}

export type Device = ApnsDevice | FcmDevice;

export interface GraphRegistration {
  deviceId: string;
  hint: string;
  clientStateHash: string;
  /** `"all"`: the subscription covers every folder. Absent: the inbox. */
  f?: 'all';
}

/** The folders a stored registration notifies about. */
export function foldersOf(entry: { f?: unknown }): Folders {
  return entry.f === 'all' ? 'all' : 'inbox';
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
  graphWindow: (subscriptionId: string) => `fw:${subscriptionId}`,
  graphTrailing: (subscriptionId: string) => `ft:${subscriptionId}`,
};

/** The coalescing slot for one device's Gmail address. */
export function gmailSlot(hmac: string, deviceId: string): Slot {
  return { window: keys.gmailWindow(hmac, deviceId), trailing: keys.gmailTrailing(hmac, deviceId) };
}

/** The coalescing slot for an all-folders Graph subscription (it has one device). */
export function graphSlot(subscriptionId: string): Slot {
  return { window: keys.graphWindow(subscriptionId), trailing: keys.graphTrailing(subscriptionId) };
}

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
    (v) =>
      typeof v.secretHash === 'string' &&
      (v.platform === 'fcm'
        ? typeof v.fcmToken === 'string'
        : v.platform === undefined && typeof v.apnsToken === 'string' && typeof v.env === 'string'),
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
  f?: 'all';
}

export interface GmailTarget {
  deviceId: string;
  hint: string;
  folders: Folders;
}

function gmailEntry(raw: string): GmailEntry | null {
  return parse<GmailEntry>(raw, (v) => typeof v.hint === 'string' && typeof v.exp === 'number');
}

/** Live Gmail registrations for an address; expired ones are dropped on the way. */
export async function gmailTargets(kv: Kv, hmac: string, now: number): Promise<GmailTarget[]> {
  const all = await kv.hgetall(keys.gmail(hmac));
  const live: GmailTarget[] = [];
  for (const [deviceId, raw] of Object.entries(all)) {
    const entry = gmailEntry(raw);
    if (entry && entry.exp + GMAIL_GRACE_MS > now) {
      live.push({ deviceId, hint: entry.hint, folders: foldersOf(entry) });
    } else {
      await kv.hdel(keys.gmail(hmac), deviceId);
    }
  }
  return live;
}

/**
 * What the address's one Gmail watch must cover so every device registered for it hears about
 * what it asked for: every folder when any of them wants that, else the inbox.
 */
export function gmailWatch(targets: readonly GmailTarget[]): Folders {
  return targets.some((t) => t.folders === 'all') ? 'all' : 'inbox';
}

/** Registers (or replaces) this device's entry for the address. */
export async function addGmail(
  kv: Kv,
  deviceId: string,
  hmac: string,
  hint: string,
  folders: Folders,
  exp: number,
  now: number,
): Promise<void> {
  const key = keys.gmail(hmac);
  const entry: GmailEntry = folders === 'all' ? { hint, exp, f: 'all' } : { hint, exp };
  await kv.hset(key, deviceId, JSON.stringify(entry));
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

/** Removes one device from an address; returns the devices still registered for it. */
export async function removeGmail(kv: Kv, deviceId: string, hmac: string, now: number): Promise<GmailTarget[]> {
  const key = keys.gmail(hmac);
  await kv.hdel(key, deviceId);
  await kv.srem(keys.deviceKeys(deviceId), key);
  const remaining = await gmailTargets(kv, hmac, now);
  if (remaining.length === 0) await kv.del(key, keys.history(hmac));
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

/**
 * Registers a Graph subscription. Another subscription this device registered for the same
 * account (same hint) and the same folders is dropped: the new one replaces it, so a
 * subscription the app made again never leaves the old one pushing.
 */
export async function replaceGraph(
  kv: Kv,
  subscriptionId: string,
  registration: GraphRegistration,
  exp: number,
  now: number,
): Promise<void> {
  const own = keys.graph(subscriptionId);
  const folders = foldersOf(registration);
  for (const key of await kv.smembers(keys.deviceKeys(registration.deviceId))) {
    if (!key.startsWith('gr:') || key === own) continue;
    const other = await getGraph(kv, key.slice(3));
    if (!other) {
      await kv.srem(keys.deviceKeys(registration.deviceId), key);
    } else if (other.deviceId === registration.deviceId && other.hint === registration.hint && foldersOf(other) === folders) {
      await removeGraph(kv, registration.deviceId, key.slice(3));
    }
  }
  await addGraph(kv, subscriptionId, registration, exp, now);
}

/** Removes a Graph registration, only if this device holds it. */
export async function removeGraph(kv: Kv, deviceId: string, subscriptionId: string): Promise<void> {
  const key = keys.graph(subscriptionId);
  const existing = await getGraph(kv, subscriptionId);
  if (existing?.deviceId === deviceId) await kv.del(key, keys.graphWindow(subscriptionId), keys.graphTrailing(subscriptionId));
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
