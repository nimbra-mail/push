import { sha256Hex, opaqueId } from '../crypto.js';
import type { Deps } from '../deps.js';
import { HttpError, bearer, clientIp, empty } from '../http.js';
import { errorOutcome, log } from '../log.js';
import type { LimitName } from '../ratelimit.js';
import { getDevice, secretMatches, type Device } from '../store.js';
import * as v from '../validate.js';

export type Handler = (request: Request, deps: Deps) => Promise<Response>;

/** Wraps a route: HttpErrors become their status, anything else a 500; one log line each. */
export function route(name: string, handler: Handler): Handler {
  return async (request, deps) => {
    const started = deps.now();
    let response: Response;
    try {
      response = await handler(request, deps);
    } catch (error) {
      if (error instanceof HttpError) {
        response = empty(error.status);
      } else {
        log({ event: 'request', route: name, outcome: errorOutcome(error), ms: deps.now() - started });
        return empty(500);
      }
    }
    log({ event: 'request', route: name, outcome: `status.${response.status}`, ms: deps.now() - started });
    return response;
  };
}

export async function limit(deps: Deps, name: LimitName, kind: string, value: string): Promise<void> {
  if (!(await deps.limiter.allow(name, opaqueId(deps.config.addressHmacKey, kind, value)))) {
    throw new HttpError(429);
  }
}

export async function limitIp(request: Request, deps: Deps): Promise<void> {
  await limit(deps, 'registerIp', 'ip', clientIp(request));
}

export interface Credentials {
  deviceId: string;
  secretHash: string;
}

/** Reads `X-Nimbra-Device` and the bearer device secret; malformed means 401. */
export function credentials(request: Request): Credentials {
  const deviceId = v.deviceId(request.headers.get('x-nimbra-device'));
  const secret = v.deviceSecret(bearer(request));
  if (!deviceId || !secret) throw new HttpError(401);
  return { deviceId, secretHash: sha256Hex(secret) };
}

/** An existing device whose secret matches: 401 on a bad secret, 404 when unknown. */
export async function authenticate(request: Request, deps: Deps): Promise<{ deviceId: string; device: Device }> {
  const { deviceId, secretHash } = credentials(request);
  const device = await getDevice(deps.kv, deviceId);
  if (!device) throw new HttpError(404);
  if (!secretMatches(device, secretHash)) throw new HttpError(401);
  return { deviceId, device };
}
