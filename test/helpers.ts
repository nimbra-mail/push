import { randomBytes, randomUUID } from 'node:crypto';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type JWTPayload } from 'jose';
import { vi } from 'vitest';
import type { ApnsResult, ApnsSender, ApnsTarget, Push } from '../src/apns.js';
import type { Deps } from '../src/deps.js';
import type { FcmMessage, FcmResult, FcmSender } from '../src/fcm.js';
import { MemoryKv } from '../src/kv-memory.js';
import { MemoryRateLimiter } from '../src/ratelimit.js';

export const CONFIG = {
  addressHmacKey: 'test-hmac-key-0123456789abcdefghijklmnopqrstuvwxyz',
  googleClientIds: ['ios-client.apps.googleusercontent.com', 'desktop-client.apps.googleusercontent.com'],
  pubsubAudience: 'https://push.test/v1/gmail',
  pubsubServiceAccount: 'nimbra-push-invoker@project.iam.gserviceaccount.com',
  publicBaseUrl: 'https://push.test',
};

export const BASE = 'https://push.test';

export class FakeApns implements ApnsSender {
  readonly sent: { target: ApnsTarget; push: Push }[] = [];
  /** Responses to give, in order; then 200. */
  readonly queue: ApnsResult[] = [];

  async send(target: ApnsTarget, push: Push): Promise<ApnsResult> {
    this.sent.push({ target, push });
    return this.queue.shift() ?? { status: 200 };
  }
}

export class FakeFcm implements FcmSender {
  readonly sent: { token: string; message: FcmMessage }[] = [];
  /** Responses to give, in order; then 200. */
  readonly queue: FcmResult[] = [];

  async send(token: string, message: FcmMessage): Promise<FcmResult> {
    this.sent.push({ token, message });
    return this.queue.shift() ?? { status: 200 };
  }
}

const pubsubKeys = await generateKeyPair('RS256');
const pubsubJwk = { ...(await exportJWK(pubsubKeys.publicKey)), kid: 'test-key', alg: 'RS256', use: 'sig' };
const otherKeys = await generateKeyPair('RS256');

export interface TestDeps extends Deps {
  kv: MemoryKv;
  apns: FakeApns;
  fcm: FakeFcm;
  fetch: ReturnType<typeof vi.fn<typeof fetch>>;
  clock: { now: number };
  /**
   * Waits for everything handed to waitUntil. Pending sleeps wake in order, each moving the
   * clock to its end (never back).
   */
  settle(): Promise<void>;
}

export function makeDeps(): TestDeps {
  const clock = { now: Date.UTC(2026, 11, 1, 12, 0, 0) };
  const now = () => clock.now;
  const pending: Promise<unknown>[] = [];
  const sleepers: { until: number; wake: () => void }[] = [];
  // setImmediate runs after every queued microtask: the in-memory work has gone as far as it can.
  const idle = () => new Promise<void>((resolve) => setImmediate(resolve));
  return {
    config: CONFIG,
    kv: new MemoryKv(now),
    limiter: new MemoryRateLimiter(now),
    apns: new FakeApns(),
    fcm: new FakeFcm(),
    fetch: vi.fn<typeof fetch>(async () => {
      throw new Error('unexpected fetch');
    }),
    jwks: createLocalJWKSet({ keys: [pubsubJwk] }),
    waitUntil: (promise) => {
      pending.push(promise);
    },
    now,
    sleep: (ms) =>
      new Promise<void>((wake) => {
        sleepers.push({ until: clock.now + ms, wake });
      }),
    clock,
    settle: async () => {
      for (;;) {
        await idle();
        if (sleepers.length > 0) {
          sleepers.sort((a, b) => a.until - b.until);
          const next = sleepers.shift()!;
          clock.now = Math.max(clock.now, next.until);
          next.wake();
          continue;
        }
        if (pending.length === 0) return;
        while (pending.length > 0) await pending.shift();
      }
    },
  };
}

/** A Pub/Sub style OIDC token; override claims or sign with a foreign key to test rejections. */
export async function pubsubToken(
  deps: TestDeps,
  claims: JWTPayload & { email?: unknown; email_verified?: unknown } = {},
  opts: { foreignKey?: boolean; issuer?: string; audience?: string } = {},
): Promise<string> {
  const iat = Math.floor(deps.clock.now / 1000);
  return new SignJWT({ email: CONFIG.pubsubServiceAccount, email_verified: true, ...claims })
    .setProtectedHeader({ alg: 'RS256', kid: 'test-key' })
    .setIssuer(opts.issuer ?? 'https://accounts.google.com')
    .setAudience(opts.audience ?? CONFIG.pubsubAudience)
    .setIssuedAt(iat)
    .setExpirationTime(iat + 3600)
    .sign(opts.foreignKey ? otherKeys.privateKey : pubsubKeys.privateKey);
}

export function pubsubBody(emailAddress: string, historyId: number | string): string {
  const data = Buffer.from(JSON.stringify({ emailAddress, historyId })).toString('base64');
  return JSON.stringify({
    message: { data, messageId: '1234', publishTime: '2026-12-01T12:00:00Z' },
    subscription: 'projects/p/subscriptions/gmail-push',
  });
}

export async function gmailRequest(deps: TestDeps, body: string, token?: string): Promise<Request> {
  return new Request(`${BASE}/v1/gmail`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token ?? (await pubsubToken(deps))}`, 'Content-Type': 'application/json' },
    body,
  });
}

export interface TestDevice {
  id: string;
  secret: string;
  apnsToken: string;
}

export function newDevice(): TestDevice {
  return {
    id: randomUUID(),
    secret: randomBytes(32).toString('base64url'),
    apnsToken: randomBytes(32).toString('hex'),
  };
}

let ipCounter = 0;

/** A device-authenticated request; each gets its own client IP unless one is given. */
export function deviceRequest(
  method: string,
  path: string,
  device: TestDevice,
  body?: unknown,
  opts: { ip?: string; secret?: string; rawBody?: string } = {},
): Request {
  ipCounter += 1;
  const init: RequestInit = {
    method,
    headers: {
      'X-Nimbra-Device': device.id,
      Authorization: `Bearer ${opts.secret ?? device.secret}`,
      'Content-Type': 'application/json',
      'X-Real-IP': opts.ip ?? `10.0.${Math.floor(ipCounter / 250)}.${ipCounter % 250}`,
    },
  };
  if (opts.rawBody !== undefined) init.body = opts.rawBody;
  else if (body !== undefined) init.body = JSON.stringify(body);
  return new Request(`${BASE}${path}`, init);
}

export function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

export const GMAIL_TOKEN = 'ya29.a0AfB_test-google-access-token-value';
export const GRAPH_TOKEN = 'eyJ0eXAiOiJKV1QiLCJhbGciOiJSUzI1NiJ9.test-graph-access-token.sig';
export const ADDRESS = 'Someone.Private@gmail.com';

/** tokeninfo answering for ADDRESS issued to our iOS client. */
export function tokeninfoOk(overrides: Record<string, unknown> = {}): Response {
  return jsonResponse(200, {
    azp: CONFIG.googleClientIds[0],
    aud: CONFIG.googleClientIds[0],
    email: ADDRESS.toLowerCase(),
    email_verified: 'true',
    scope: 'https://www.googleapis.com/auth/gmail.modify https://www.googleapis.com/auth/userinfo.email',
    expires_in: '3599',
    ...overrides,
  });
}
