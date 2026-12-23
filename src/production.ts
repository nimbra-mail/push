import { waitUntil } from '@vercel/functions';
import { createRemoteJWKSet } from 'jose';
import { Http2ApnsSender, ProviderToken } from './apns.js';
import { loadConfig } from './config.js';
import { GoogleAccessToken, HttpFcmSender } from './fcm.js';
import type { Deps } from './deps.js';
import { empty } from './http.js';
import { UpstashKv } from './kv-upstash.js';
import { errorOutcome, log } from './log.js';
import { UpstashRateLimiter } from './ratelimit.js';
import type { Handler } from './routes/common.js';

const GOOGLE_JWKS = new URL('https://www.googleapis.com/oauth2/v3/certs');

// Module level: reused across invocations of a warm instance (APNs JWT, HTTP/2 sessions, JWKS).
let deps: Deps | undefined;

function productionDeps(): Deps {
  if (deps) return deps;
  const config = loadConfig();
  const plainFetch: typeof fetch = (input, init) => fetch(input, init);
  deps = {
    config,
    kv: new UpstashKv(config.upstashUrl, config.upstashToken),
    limiter: new UpstashRateLimiter(config.upstashUrl, config.upstashToken),
    apns: new Http2ApnsSender(
      config.apnsTopic,
      new ProviderToken(config.apnsKeyId, config.apnsTeamId, config.apnsPrivateKey),
    ),
    ...(config.fcm
      ? {
          fcm: new HttpFcmSender(
            config.fcm.projectId,
            new GoogleAccessToken(config.fcm.clientEmail, config.fcm.privateKey, plainFetch),
            plainFetch,
          ),
        }
      : {}),
    fetch: plainFetch,
    jwks: createRemoteJWKSet(GOOGLE_JWKS),
    waitUntil: (promise) => {
      waitUntil(promise);
    },
    now: Date.now,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  };
  return deps;
}

/** Binds a route to the production dependencies. */
export function serve(handler: Handler): (request: Request) => Promise<Response> {
  return async (request) => {
    let current: Deps;
    try {
      current = productionDeps();
    } catch (error) {
      log({ event: 'config', outcome: errorOutcome(error) });
      return empty(500);
    }
    return handler(request, current);
  };
}
