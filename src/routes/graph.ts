import { opaqueId, sha256Hex, digestsEqual } from '../crypto.js';
import type { Deps } from '../deps.js';
import { graphMessagePush, renewPush, type Push } from '../apns.js';
import { fanOut } from '../fanout.js';
import { GRAPH_BODY_LIMIT, HttpError, empty, readJson } from '../http.js';
import { log } from '../log.js';
import { DEDUPE_TTL_MS, getGraph, keys, type GraphRegistration } from '../store.js';
import * as v from '../validate.js';
import { route } from './common.js';

const MAX_ITEMS = 100;
const LIFECYCLE_EVENTS = new Set(['reauthorizationRequired', 'subscriptionRemoved', 'missed']);

/** Graph's subscription handshake: echo the token as text/plain, or undefined when not one. */
function validationEcho(request: Request): Response | undefined {
  const token = new URL(request.url).searchParams.get('validationToken');
  if (token === null) return undefined;
  if (token.length === 0 || Buffer.byteLength(token, 'utf8') > 1024) throw new HttpError(400);
  return new Response(token, {
    status: 200,
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store',
    },
  });
}

async function items(request: Request): Promise<Record<string, unknown>[]> {
  const body = await readJson(request, GRAPH_BODY_LIMIT);
  if (!v.isObject(body) || !Array.isArray(body.value) || body.value.length > MAX_ITEMS) throw new HttpError(400);
  return body.value.filter(v.isObject);
}

/** The registration for a notification whose clientState matches its stored hash (constant time). */
async function authentic(deps: Deps, item: Record<string, unknown>): Promise<{ subscriptionId: string; registration: GraphRegistration } | undefined> {
  const subscriptionId = v.subscriptionId(item.subscriptionId);
  if (!subscriptionId || typeof item.clientState !== 'string' || item.clientState.length > 256) return undefined;
  const registration = await getGraph(deps.kv, subscriptionId);
  if (!registration) return undefined;
  if (!digestsEqual(registration.clientStateHash, sha256Hex(item.clientState))) {
    log({ event: 'graph', provider: 'graph', outcome: 'client_state_mismatch' });
    return undefined;
  }
  return { subscriptionId, registration };
}

function allowPush(deps: Deps, subscriptionId: string): Promise<boolean> {
  return deps.limiter.allow('push', opaqueId(deps.config.addressHmacKey, 'push', keys.graph(subscriptionId)));
}

function send(deps: Deps, deliveries: { subscriptionId: string; deviceId: string; push: Push }[]): void {
  if (deliveries.length === 0) return;
  deps.waitUntil(
    fanOut(
      deps,
      'graph',
      deliveries.map(({ deviceId, push }) => ({ deviceId, push: () => push })),
      async (deviceId) => {
        for (const d of deliveries) {
          if (d.deviceId === deviceId) await deps.kv.del(keys.graph(d.subscriptionId));
        }
      },
    ),
  );
}

/** POST /v1/graph: change notifications for new inbox messages. */
export const postGraph = route('graph', async (request: Request, deps: Deps) => {
  const echo = validationEcho(request);
  if (echo) return echo;
  const deliveries: { subscriptionId: string; deviceId: string; push: Push }[] = [];
  for (const item of await items(request)) {
    const found = await authentic(deps, item);
    if (!found) continue;
    const messageId = v.isObject(item.resourceData) ? v.graphMessageId(item.resourceData.id) : undefined;
    if (!messageId) continue;
    // Graph may deliver the same notification more than once.
    const seen = keys.graphSeen(sha256Hex(`${found.subscriptionId}\n${messageId}`));
    if (!(await deps.kv.set(seen, '1', { pxat: deps.now() + DEDUPE_TTL_MS, nx: true }))) continue;
    if (!(await allowPush(deps, found.subscriptionId))) {
      log({ event: 'graph', provider: 'graph', outcome: 'rate_limited' });
      continue;
    }
    deliveries.push({
      subscriptionId: found.subscriptionId,
      deviceId: found.registration.deviceId,
      push: graphMessagePush(found.registration.hint, messageId),
    });
  }
  send(deps, deliveries);
  return empty(202);
});

/** POST /v1/graph/lifecycle: asks the app to renew (or recreate) its subscription. */
export const postGraphLifecycle = route('graph.lifecycle', async (request: Request, deps: Deps) => {
  const echo = validationEcho(request);
  if (echo) return echo;
  const deliveries: { subscriptionId: string; deviceId: string; push: Push }[] = [];
  for (const item of await items(request)) {
    if (typeof item.lifecycleEvent !== 'string' || !LIFECYCLE_EVENTS.has(item.lifecycleEvent)) continue;
    const found = await authentic(deps, item);
    if (!found) continue;
    if (!(await allowPush(deps, found.subscriptionId))) continue;
    deliveries.push({
      subscriptionId: found.subscriptionId,
      deviceId: found.registration.deviceId,
      push: renewPush(found.registration.hint),
    });
  }
  send(deps, deliveries);
  return empty(202);
});
