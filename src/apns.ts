import { connect, constants, type ClientHttp2Session } from 'node:http2';
import { importPKCS8, SignJWT } from 'jose';
import type { Env } from './validate.js';

/** Payload version (`n.v`). */
const V = 1;

const ALERT = { title: 'Nimbra', body: 'New message' } as const;

export interface Push {
  pushType: 'alert' | 'background';
  priority: 10 | 5;
  payload: string;
}

/** Graph new message: an alert the Notification Service Extension rewrites. */
export function graphMessagePush(hint: string, messageId: string): Push {
  return {
    pushType: 'alert',
    priority: 10,
    payload: JSON.stringify({
      aps: { alert: ALERT, 'mutable-content': 1, sound: 'default' },
      n: { v: V, p: 'm', a: hint, m: messageId },
    }),
  };
}

/** Gmail change: background by default, an alert when the device asked for it. */
export function gmailPush(mode: 'background' | 'alert', hint: string, historyId: string): Push {
  if (mode === 'alert') {
    return {
      pushType: 'alert',
      priority: 10,
      payload: JSON.stringify({
        aps: { alert: ALERT, 'mutable-content': 1, sound: 'default' },
        n: { v: V, p: 'g', a: hint, h: historyId },
      }),
    };
  }
  return {
    pushType: 'background',
    priority: 5,
    payload: JSON.stringify({ aps: { 'content-available': 1 }, n: { v: V, p: 'g', a: hint, h: historyId } }),
  };
}

/**
 * New mail somewhere in a mailbox watched in every folder (Graph): a silent wake, since the
 * relay cannot tell a message filed in a folder from one sent or drafted. The app checks for
 * changes and notifies about what is new and unread itself.
 */
export function foldersPush(hint: string): Push {
  return {
    pushType: 'background',
    priority: 5,
    payload: JSON.stringify({ aps: { 'content-available': 1 }, n: { v: V, p: 'f', a: hint } }),
  };
}

/** Asks the app to renew a Graph subscription (lifecycle notifications). */
export function renewPush(hint: string): Push {
  return {
    pushType: 'background',
    priority: 5,
    payload: JSON.stringify({ aps: { 'content-available': 1 }, n: { v: V, p: 'r', a: hint } }),
  };
}

export interface ApnsTarget {
  token: string;
  env: Env;
}

export interface ApnsResult {
  status: number;
  /** Apple's `reason` (an identifier such as BadDeviceToken), when the push was refused. */
  reason?: string;
}

export interface ApnsSender {
  send(target: ApnsTarget, push: Push): Promise<ApnsResult>;
}

/** Whether Apple says the token is dead: the device and its registrations go. */
export function isDeadToken(result: ApnsResult): boolean {
  return result.status === 410 || (result.status === 400 && result.reason === 'BadDeviceToken');
}

/** Provider token lifetime: Apple accepts 20 to 60 minutes; refresh at 50. */
export const JWT_TTL_MS = 50 * 60_000;

/** ES256 provider JWT, signed once and reused for JWT_TTL_MS. */
export class ProviderToken {
  private cached: { jwt: string; at: number } | undefined;
  private key: ReturnType<typeof importPKCS8> | undefined;

  constructor(
    private readonly keyId: string,
    private readonly teamId: string,
    private readonly privateKeyPem: string,
    private readonly now: () => number = Date.now,
  ) {}

  async get(): Promise<string> {
    const now = this.now();
    if (this.cached && now - this.cached.at < JWT_TTL_MS) return this.cached.jwt;
    this.key ??= importPKCS8(this.privateKeyPem, 'ES256');
    const jwt = await new SignJWT({})
      .setProtectedHeader({ alg: 'ES256', kid: this.keyId })
      .setIssuer(this.teamId)
      .setIssuedAt(Math.floor(now / 1000))
      .sign(await this.key);
    this.cached = { jwt, at: now };
    return jwt;
  }

  /** Apple said the token expired or is invalid: sign a new one next time. */
  reset(): void {
    this.cached = undefined;
  }
}

export const APNS_HOSTS: Record<Env, string> = {
  production: 'https://api.push.apple.com',
  sandbox: 'https://api.sandbox.push.apple.com',
};

const REQUEST_TIMEOUT_MS = 10_000;

/** APNs over HTTP/2: one session per host, kept for the life of the function instance. */
export class Http2ApnsSender implements ApnsSender {
  private readonly sessions = new Map<Env, ClientHttp2Session>();

  constructor(
    private readonly topic: string,
    private readonly token: ProviderToken,
    private readonly hosts: Record<Env, string> = APNS_HOSTS,
  ) {}

  /** Closes the HTTP/2 sessions (tests, shutdown). */
  close(): void {
    for (const session of this.sessions.values()) session.close();
    this.sessions.clear();
  }

  private session(env: Env): ClientHttp2Session {
    const existing = this.sessions.get(env);
    if (existing && !existing.closed && !existing.destroyed) return existing;
    const session = connect(this.hosts[env]);
    const forget = () => {
      if (this.sessions.get(env) === session) this.sessions.delete(env);
    };
    session.on('error', forget);
    session.on('goaway', forget);
    session.on('close', forget);
    this.sessions.set(env, session);
    return session;
  }

  async send(target: ApnsTarget, push: Push): Promise<ApnsResult> {
    const jwt = await this.token.get();
    const result = await this.request(target, push, jwt);
    if (result.status === 403 && (result.reason === 'ExpiredProviderToken' || result.reason === 'InvalidProviderToken')) {
      this.token.reset();
    }
    return result;
  }

  private request(target: ApnsTarget, push: Push, jwt: string): Promise<ApnsResult> {
    return new Promise((resolve, reject) => {
      const session = this.session(target.env);
      const stream = session.request({
        [constants.HTTP2_HEADER_METHOD]: 'POST',
        [constants.HTTP2_HEADER_PATH]: `/3/device/${target.token}`,
        authorization: `bearer ${jwt}`,
        'apns-topic': this.topic,
        'apns-push-type': push.pushType,
        'apns-priority': String(push.priority),
        'apns-expiration': String(Math.floor(Date.now() / 1000) + 3600),
        'content-type': 'application/json',
      });
      let status = 0;
      const chunks: Buffer[] = [];
      const done = (fn: () => void) => fn();
      stream.setTimeout(REQUEST_TIMEOUT_MS, () => {
        stream.close(constants.NGHTTP2_CANCEL);
        done(() => reject(new ApnsTimeout()));
      });
      stream.on('response', (headers) => {
        status = Number(headers[constants.HTTP2_HEADER_STATUS] ?? 0);
      });
      stream.on('data', (chunk: Buffer) => chunks.push(chunk));
      stream.on('error', (error) => done(() => reject(error)));
      stream.on('end', () => {
        let reason: string | undefined;
        if (chunks.length > 0) {
          try {
            const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { reason?: unknown };
            if (typeof body.reason === 'string') reason = body.reason;
          } catch {
            // Not JSON: keep the status only.
          }
        }
        done(() => resolve(reason ? { status, reason } : { status }));
      });
      stream.end(push.payload);
    });
  }
}

export class ApnsTimeout extends Error {
  override name = 'ApnsTimeout';
}
