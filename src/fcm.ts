import { importPKCS8, SignJWT } from 'jose';
import type { Push } from './apns.js';

/**
 * Firebase Cloud Messaging (HTTP v1) for Android. Every push is a data-only message: the app
 * wakes, fetches what is new itself and posts its own notification, so no title or body ever
 * goes through Google. The data is exactly the APNs payload's `n` object (`v`, `p`, `a`, and
 * `m` or `h`), each value a string as FCM requires.
 */

export interface FcmMessage {
  data: Record<string, string>;
  /** HIGH wakes the app at once, even in Doze; NORMAL may wait for a maintenance window. */
  priority: 'HIGH' | 'NORMAL';
}

/** The FCM shape of a push built for APNs: the same `n` fields, nothing from `aps`. */
export function fcmMessage(push: Push): FcmMessage {
  const parsed = JSON.parse(push.payload) as { n?: Record<string, unknown> };
  const data: Record<string, string> = {};
  for (const [key, value] of Object.entries(parsed.n ?? {})) {
    if (typeof value === 'string' || typeof value === 'number') data[key] = String(value);
  }
  // A renew request is not urgent (Graph asks hours ahead); new mail is.
  return { data, priority: data.p === 'r' ? 'NORMAL' : 'HIGH' };
}

export interface FcmResult {
  status: number;
  /** FCM's `errorCode` (UNREGISTERED, INVALID_ARGUMENT, ...), when the push was refused. */
  errorCode?: string;
}

export interface FcmSender {
  send(token: string, message: FcmMessage): Promise<FcmResult>;
}

/**
 * Whether FCM says the token is dead: the app was uninstalled or the token rotated
 * (UNREGISTERED), it is not a token (INVALID_ARGUMENT: the message itself is fixed and
 * tested, so only the token can be wrong), or it belongs to another Firebase project.
 */
export function isDeadFcmToken(result: FcmResult): boolean {
  return (
    (result.status === 404 && result.errorCode === 'UNREGISTERED') ||
    (result.status === 400 && result.errorCode === 'INVALID_ARGUMENT') ||
    (result.status === 403 && result.errorCode === 'SENDER_ID_MISMATCH')
  );
}

export const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
export const FCM_SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';
const REQUEST_TIMEOUT_MS = 10_000;
/** An access token is used until this long before Google says it ends. */
const TOKEN_MARGIN_MS = 5 * 60_000;

export class FcmError extends Error {
  override name = 'FcmError';
}

/**
 * The OAuth 2 access token FCM takes, from the service account's key: an RS256 JWT
 * assertion exchanged at Google's token endpoint, cached until shortly before it expires.
 */
export class GoogleAccessToken {
  private cached: { token: string; until: number } | undefined;
  private key: ReturnType<typeof importPKCS8> | undefined;

  constructor(
    private readonly clientEmail: string,
    private readonly privateKeyPem: string,
    private readonly fetcher: typeof fetch,
    private readonly now: () => number = Date.now,
  ) {}

  async get(): Promise<string> {
    const now = this.now();
    if (this.cached && now < this.cached.until) return this.cached.token;
    this.key ??= importPKCS8(this.privateKeyPem, 'RS256');
    const iat = Math.floor(now / 1000);
    const assertion = await new SignJWT({ scope: FCM_SCOPE })
      .setProtectedHeader({ alg: 'RS256', typ: 'JWT' })
      .setIssuer(this.clientEmail)
      .setAudience(GOOGLE_TOKEN_URL)
      .setIssuedAt(iat)
      .setExpirationTime(iat + 3600)
      .sign(await this.key);
    const response = await this.fetcher(GOOGLE_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }).toString(),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) throw new FcmError('token');
    const body = (await response.json()) as { access_token?: unknown; expires_in?: unknown };
    if (typeof body.access_token !== 'string' || typeof body.expires_in !== 'number') throw new FcmError('token');
    this.cached = { token: body.access_token, until: now + body.expires_in * 1000 - TOKEN_MARGIN_MS };
    return body.access_token;
  }

  /** FCM refused the token: get a new one next time. */
  reset(): void {
    this.cached = undefined;
  }
}

/** FCM HTTP v1: one request per message, authenticated with the service account. */
export class HttpFcmSender implements FcmSender {
  private readonly url: string;

  constructor(
    projectId: string,
    private readonly token: GoogleAccessToken,
    private readonly fetcher: typeof fetch,
  ) {
    this.url = `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/messages:send`;
  }

  async send(token: string, message: FcmMessage): Promise<FcmResult> {
    const response = await this.fetcher(this.url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${await this.token.get()}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message: { token, data: message.data, android: { priority: message.priority, ttl: '3600s' } },
      }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (response.ok) return { status: response.status };
    if (response.status === 401) this.token.reset();
    const errorCode = await fcmErrorCode(response);
    return errorCode ? { status: response.status, errorCode } : { status: response.status };
  }
}

/** The FcmError detail's `errorCode`, else the status name (`google.rpc.Status`). */
async function fcmErrorCode(response: Response): Promise<string | undefined> {
  try {
    const body = (await response.json()) as { error?: { status?: unknown; details?: unknown } };
    const details = Array.isArray(body.error?.details) ? body.error.details : [];
    for (const detail of details) {
      const code = (detail as { errorCode?: unknown } | null)?.errorCode;
      if (typeof code === 'string') return code;
    }
    return typeof body.error?.status === 'string' ? body.error.status : undefined;
  } catch {
    return undefined;
  }
}
