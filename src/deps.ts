import type { JWTVerifyGetKey } from 'jose';
import type { ApnsSender } from './apns.js';
import type { Config } from './config.js';
import type { FcmSender } from './fcm.js';
import type { Kv } from './kv.js';
import type { RateLimiter } from './ratelimit.js';

/** Everything a route needs from the outside world, injected so tests run offline. */
export interface Deps {
  config: Pick<
    Config,
    'addressHmacKey' | 'googleClientIds' | 'pubsubAudience' | 'pubsubServiceAccount' | 'publicBaseUrl'
  >;
  kv: Kv;
  limiter: RateLimiter;
  apns: ApnsSender;
  /** Android devices' sender; absent when FCM is not configured (Android devices are then refused). */
  fcm?: FcmSender;
  fetch: typeof fetch;
  /** Google's signing keys for Pub/Sub OIDC tokens. */
  jwks: JWTVerifyGetKey;
  /** Keeps the function alive for work done after the response (Vercel's waitUntil). */
  waitUntil: (promise: Promise<unknown>) => void;
  now: () => number;
  /** Waits `ms` (inside waitUntil work only; tests advance a fake clock instead). */
  sleep: (ms: number) => Promise<void>;
}
