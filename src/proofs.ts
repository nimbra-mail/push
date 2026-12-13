import { isObject, type Folders } from './validate.js';

/**
 * Ownership proofs at registration. The access token is used for one request and then dropped:
 * it is never stored, logged or returned.
 */
export type Proof = 'ok' | 'denied' | 'unavailable';

const TIMEOUT_MS = 5_000;

/** Google tokeninfo: the token was issued to one of our clients, for this verified address. */
export async function proveGmail(
  fetchFn: typeof fetch,
  accessToken: string,
  email: string,
  clientIds: readonly string[],
): Promise<Proof> {
  let response: Response;
  try {
    response = await fetchFn('https://oauth2.googleapis.com/tokeninfo', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ access_token: accessToken }).toString(),
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    return 'unavailable';
  }
  if (response.status >= 500) return 'unavailable';
  if (response.status !== 200) return 'denied';
  let info: unknown;
  try {
    info = await response.json();
  } catch {
    return 'unavailable';
  }
  if (!isObject(info)) return 'denied';
  const azp = typeof info.azp === 'string' ? info.azp : undefined;
  const aud = typeof info.aud === 'string' ? info.aud : undefined;
  const client = (azp !== undefined && clientIds.includes(azp)) || (aud !== undefined && clientIds.includes(aud));
  const verified = info.email_verified === true || info.email_verified === 'true';
  const sameAddress = typeof info.email === 'string' && info.email.toLowerCase() === email.toLowerCase();
  return client && verified && sameAddress ? 'ok' : 'denied';
}

// Every message in the signed-in user's mailbox: `me/messages` or `users/{id}/messages`, with
// an optional query (a `$filter`). A folder's messages (`…/mailFolders(…)/messages`) is not.
const MAILBOX_WIDE = /^\/?(?:me|users\/[^/?]+)\/messages(?:\?.*)?$/i;

/** Whether a subscription's `resource` covers every folder of the mailbox. */
export function coversEveryFolder(resource: unknown): boolean {
  return typeof resource === 'string' && resource.length <= 2048 && MAILBOX_WIDE.test(resource);
}

/**
 * Microsoft Graph: the token can read this subscription, and it notifies this server. An
 * all-folders registration must also subscribe to the whole mailbox, so what is stored matches
 * what Graph sends; an inbox registration is checked as before.
 */
export async function proveGraph(
  fetchFn: typeof fetch,
  accessToken: string,
  subscriptionId: string,
  notificationUrl: string,
  folders: Folders = 'inbox',
): Promise<Proof> {
  let response: Response;
  try {
    response = await fetchFn(`https://graph.microsoft.com/v1.0/subscriptions/${encodeURIComponent(subscriptionId)}`, {
      headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    return 'unavailable';
  }
  if (response.status >= 500 || response.status === 429) return 'unavailable';
  if (response.status !== 200) return 'denied';
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return 'unavailable';
  }
  if (!isObject(body)) return 'denied';
  const sameId = typeof body.id === 'string' && body.id.toLowerCase() === subscriptionId.toLowerCase();
  if (!sameId || body.notificationUrl !== notificationUrl) return 'denied';
  return folders === 'all' && !coversEveryFolder(body.resource) ? 'denied' : 'ok';
}
