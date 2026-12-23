/** Field validation for request bodies. Each returns the normalized value or undefined. */

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const UUID_ANY = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const APNS_TOKEN = /^(?:[0-9a-f]{2}){32,100}$/i;
// FCM registration tokens: base64url-like with ':' (about 150 to 250 characters today).
const FCM_TOKEN = /^[A-Za-z0-9_:-]{32,4096}$/;
const EMAIL = /^[^\s@<>()",;:\\[\]]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9-]{0,62}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,62}[A-Za-z0-9])?)+$/;
const DEVICE_SECRET = /^[A-Za-z0-9_-]{43}$/;
const CLIENT_STATE = /^[A-Za-z0-9_-]{16,128}$/;
const HISTORY_ID = /^[1-9][0-9]{0,19}$/;
// Printable ASCII without '@', so a hint can never carry an address.
const HINT = /^[\x21-\x3f\x41-\x7e]{1,128}$/;
const GRAPH_ID = /^[\x21-\x7e]{1,512}$/;

/** The longest registration Gmail (7 d) or Graph (under 7 d for mail) grants, with slack. */
export const MAX_EXPIRY_MS = 31 * 86_400_000;

export type Env = 'sandbox' | 'production';
/** Where a device's pushes go: Apple's APNs (iOS, the default) or Firebase Cloud Messaging (Android). */
export type Platform = 'apns' | 'fcm';
export type GmailMode = 'background' | 'alert';
export type Provider = 'gmail' | 'graph';
/** Which folders a registration notifies about: the inbox (the default), or every folder. */
export type Folders = 'inbox' | 'all';

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function deviceId(value: unknown): string | undefined {
  return typeof value === 'string' && UUID_V4.test(value) ? value.toLowerCase() : undefined;
}

export function deviceSecret(value: unknown): string | undefined {
  if (typeof value !== 'string' || !DEVICE_SECRET.test(value)) return undefined;
  return Buffer.from(value, 'base64url').length === 32 ? value : undefined;
}

export function apnsToken(value: unknown): string | undefined {
  return typeof value === 'string' && APNS_TOKEN.test(value) ? value.toLowerCase() : undefined;
}

export function fcmToken(value: unknown): string | undefined {
  return typeof value === 'string' && FCM_TOKEN.test(value) ? value : undefined;
}

/** `platform`, optional: absent is APNs (the iOS app never sends it). */
export function platform(value: unknown): Platform | undefined {
  if (value === undefined) return 'apns';
  return value === 'apns' || value === 'fcm' ? value : undefined;
}

export function env(value: unknown): Env | undefined {
  return value === 'sandbox' || value === 'production' ? value : undefined;
}

export function gmailMode(value: unknown): GmailMode | undefined {
  return value === 'background' || value === 'alert' ? value : undefined;
}

export function provider(value: unknown): Provider | undefined {
  return value === 'gmail' || value === 'graph' ? value : undefined;
}

/** `folders`, optional: absent is the inbox (apps from before it never send it). */
export function folders(value: unknown): Folders | undefined {
  if (value === undefined) return 'inbox';
  return value === 'inbox' || value === 'all' ? value : undefined;
}

export function email(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 254) return undefined;
  return EMAIL.test(value) ? value.toLowerCase() : undefined;
}

export function subscriptionId(value: unknown): string | undefined {
  return typeof value === 'string' && UUID_ANY.test(value) ? value.toLowerCase() : undefined;
}

export function clientState(value: unknown): string | undefined {
  return typeof value === 'string' && CLIENT_STATE.test(value) ? value : undefined;
}

export function accessToken(value: unknown): string | undefined {
  return typeof value === 'string' && value.length >= 16 && value.length <= 6144 && /^[\x21-\x7e]+$/.test(value)
    ? value
    : undefined;
}

export function hint(value: unknown): string | undefined {
  return typeof value === 'string' && HINT.test(value) ? value : undefined;
}

/** A future expiry in ms, at most MAX_EXPIRY_MS ahead. */
export function expiresAt(value: unknown, now: number): number | undefined {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) return undefined;
  return value > now && value <= now + MAX_EXPIRY_MS ? value : undefined;
}

/** Gmail historyId, as a JSON number or a decimal string. */
export function historyId(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return String(value);
  return typeof value === 'string' && HISTORY_ID.test(value) ? value : undefined;
}

export function graphMessageId(value: unknown): string | undefined {
  return typeof value === 'string' && GRAPH_ID.test(value) ? value : undefined;
}
