import { describe, expect, it } from 'vitest';
import { addressKey } from '../src/crypto.js';
import { deleteAccounts, postAccounts } from '../src/routes/accounts.js';
import { ADDRESS, CONFIG, GMAIL_TOKEN, GRAPH_TOKEN, deviceRequest, jsonResponse, makeDeps, newDevice, tokeninfoOk } from './helpers.js';
import { DAY, HOUR, registerDevice, registerGmail, registerGraph } from './flows.js';

function gmailBody(deps: ReturnType<typeof makeDeps>, overrides: Record<string, unknown> = {}) {
  return { provider: 'gmail', email: ADDRESS, accessToken: GMAIL_TOKEN, hint: 'acct-1', expiresAt: deps.clock.now + 7 * DAY, ...overrides };
}

function graphBody(deps: ReturnType<typeof makeDeps>, overrides: Record<string, unknown> = {}) {
  return {
    provider: 'graph',
    subscriptionId: '7f105c7d-2dc5-4530-97cd-4e7ae6534c07',
    clientState: 'c2VjcmV0LWNsaWVudC1zdGF0ZS0zMi1ieXRlcy1sb25n',
    accessToken: GRAPH_TOKEN,
    hint: 'acct-2',
    expiresAt: deps.clock.now + 3 * DAY,
    ...overrides,
  };
}

/** Everything stored, as one string, to look for things that must never be kept. */
async function dump(deps: ReturnType<typeof makeDeps>): Promise<string> {
  const parts: string[] = [];
  for (const key of deps.kv.keys()) {
    parts.push(key, String(await deps.kv.get(key)), JSON.stringify(await deps.kv.hgetall(key)), (await deps.kv.smembers(key)).join(','));
  }
  return parts.join('\n');
}

describe('POST /v1/accounts (Gmail)', () => {
  it('proves with tokeninfo, stores the address only as an HMAC, and drops the token', async () => {
    const deps = makeDeps();
    const device = await registerDevice(deps);
    await registerGmail(deps, device);

    const [url, init] = deps.fetch.mock.calls[0]!;
    expect(String(url)).toBe('https://oauth2.googleapis.com/tokeninfo');
    expect(init?.method).toBe('POST');
    expect(String(init?.body)).toContain('access_token=');

    const hmac = addressKey(CONFIG.addressHmacKey, ADDRESS);
    expect(Object.keys(await deps.kv.hgetall(`gm:${hmac}`))).toEqual([device.id]);
    expect(deps.kv.expiry(`gm:${hmac}`)).toBe(deps.clock.now + 7 * DAY + DAY);
    const stored = await dump(deps);
    expect(stored.toLowerCase()).not.toContain(ADDRESS.toLowerCase());
    expect(stored).not.toContain(GMAIL_TOKEN);
  });

  it('accepts our client id in aud when azp is absent', async () => {
    const deps = makeDeps();
    const device = await registerDevice(deps);
    deps.fetch.mockResolvedValueOnce(tokeninfoOk({ azp: undefined, aud: CONFIG.googleClientIds[1] }));
    expect((await postAccounts(deviceRequest('POST', '/v1/accounts', device, gmailBody(deps)), deps)).status).toBe(200);
  });

  it.each([
    ['azp from another client', { azp: 'evil.apps.googleusercontent.com', aud: 'evil.apps.googleusercontent.com' }],
    ['another address', { email: 'someone.else@gmail.com' }],
    ['unverified address', { email_verified: 'false' }],
    ['no email', { email: undefined }],
  ])('refuses a tokeninfo with %s (403)', async (_name, overrides) => {
    const deps = makeDeps();
    const device = await registerDevice(deps);
    deps.fetch.mockResolvedValueOnce(tokeninfoOk(overrides));
    expect((await postAccounts(deviceRequest('POST', '/v1/accounts', device, gmailBody(deps)), deps)).status).toBe(403);
    expect(deps.kv.keys().some((k) => k.startsWith('gm:'))).toBe(false);
  });

  it('refuses an invalid token (tokeninfo 400 -> 403) and reports Google being down (502)', async () => {
    const deps = makeDeps();
    const device = await registerDevice(deps);
    deps.fetch.mockResolvedValueOnce(jsonResponse(400, { error: 'invalid_token' }));
    expect((await postAccounts(deviceRequest('POST', '/v1/accounts', device, gmailBody(deps)), deps)).status).toBe(403);
    deps.fetch.mockResolvedValueOnce(jsonResponse(503, {}));
    expect((await postAccounts(deviceRequest('POST', '/v1/accounts', device, gmailBody(deps)), deps)).status).toBe(502);
  });

  it('needs the device secret (401) and a known device (404)', async () => {
    const deps = makeDeps();
    const device = await registerDevice(deps);
    const wrong = await postAccounts(deviceRequest('POST', '/v1/accounts', device, gmailBody(deps), { secret: newDevice().secret }), deps);
    expect(wrong.status).toBe(401);
    const unknown = await postAccounts(deviceRequest('POST', '/v1/accounts', newDevice(), gmailBody(deps)), deps);
    expect(unknown.status).toBe(404);
    expect(deps.fetch).not.toHaveBeenCalled();
  });

  it.each([
    ['bad provider', { provider: 'yahoo' }],
    ['bad email', { email: 'not-an-address' }],
    ['hint with an address', { hint: 'me@example.com' }],
    ['empty hint', { hint: '' }],
    ['expired', { expiresAt: Date.UTC(2026, 10, 1) }],
    ['too far ahead', { expiresAt: Date.UTC(2027, 11, 1) }],
    ['float expiry', { expiresAt: 1.5 }],
    ['short token', { accessToken: 'abc' }],
  ])('rejects %s (400)', async (_name, overrides) => {
    const deps = makeDeps();
    const device = await registerDevice(deps);
    expect((await postAccounts(deviceRequest('POST', '/v1/accounts', device, gmailBody(deps, overrides)), deps)).status).toBe(400);
    expect(deps.fetch).not.toHaveBeenCalled();
  });
});

describe('POST /v1/accounts (Graph)', () => {
  it('proves the subscription, stores the clientState hash only, TTL expiresAt + 1 h', async () => {
    const deps = makeDeps();
    const device = await registerDevice(deps);
    const sub = await registerGraph(deps, device);
    const [url, init] = deps.fetch.mock.calls[0]!;
    expect(String(url)).toBe(`https://graph.microsoft.com/v1.0/subscriptions/${sub.subscriptionId}`);
    expect(new Headers(init?.headers).get('authorization')).toBe(`Bearer ${GRAPH_TOKEN}`);
    expect(deps.kv.expiry(`gr:${sub.subscriptionId}`)).toBe(deps.clock.now + 3 * DAY + HOUR);
    const stored = await dump(deps);
    expect(stored).not.toContain(sub.clientState);
    expect(stored).not.toContain(GRAPH_TOKEN);
  });

  it('takes a work account JWT of a few KB (body up to 8 KB) and a re-POST of the same clientState', async () => {
    const deps = makeDeps();
    const device = await registerDevice(deps);
    const body = graphBody(deps, { accessToken: 'eyJ' + 'a'.repeat(4500) });
    const subscription = (id: string) =>
      jsonResponse(200, { id, notificationUrl: `${CONFIG.publicBaseUrl}/v1/graph` });
    for (let i = 0; i < 2; i++) {
      deps.fetch.mockResolvedValueOnce(subscription(body.subscriptionId as string));
      expect((await postAccounts(deviceRequest('POST', '/v1/accounts', device, body), deps)).status).toBe(204);
    }
  });

  it('refuses a subscription Graph does not know (404 -> 403)', async () => {
    const deps = makeDeps();
    const device = await registerDevice(deps);
    deps.fetch.mockResolvedValueOnce(jsonResponse(404, { error: { code: 'ResourceNotFound' } }));
    expect((await postAccounts(deviceRequest('POST', '/v1/accounts', device, graphBody(deps)), deps)).status).toBe(403);
  });

  it('refuses a subscription that notifies another server (403)', async () => {
    const deps = makeDeps();
    const device = await registerDevice(deps);
    const body = graphBody(deps);
    deps.fetch.mockResolvedValueOnce(jsonResponse(200, { id: body.subscriptionId, notificationUrl: 'https://attacker.example/v1/graph' }));
    expect((await postAccounts(deviceRequest('POST', '/v1/accounts', device, body), deps)).status).toBe(403);
    expect(deps.kv.keys().some((k) => k.startsWith('gr:'))).toBe(false);
  });

  it.each([
    ['non-UUID subscription', { subscriptionId: '../../me/messages' }],
    ['short clientState', { clientState: 'abc' }],
    ['missing clientState', { clientState: undefined }],
  ])('rejects %s (400)', async (_name, overrides) => {
    const deps = makeDeps();
    const device = await registerDevice(deps);
    expect((await postAccounts(deviceRequest('POST', '/v1/accounts', device, graphBody(deps, overrides)), deps)).status).toBe(400);
  });
});

describe('DELETE /v1/accounts', () => {
  it('returns how many devices still have the Gmail address', async () => {
    const deps = makeDeps();
    const phone = await registerDevice(deps);
    const ipad = await registerDevice(deps);
    await registerGmail(deps, phone);
    await registerGmail(deps, ipad);

    const first = await deleteAccounts(deviceRequest('DELETE', '/v1/accounts', phone, { provider: 'gmail', email: ADDRESS }), deps);
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ remaining: 1, watch: 'inbox' });

    const second = await deleteAccounts(deviceRequest('DELETE', '/v1/accounts', ipad, { provider: 'gmail', email: ADDRESS.toUpperCase() }), deps);
    expect(await second.json()).toEqual({ remaining: 0 });
    expect(deps.kv.keys().some((k) => k.startsWith('gm:'))).toBe(false);
  });

  it('removes a Graph registration and answers remaining 0', async () => {
    const deps = makeDeps();
    const device = await registerDevice(deps);
    const sub = await registerGraph(deps, device);
    const res = await deleteAccounts(deviceRequest('DELETE', '/v1/accounts', device, { provider: 'graph', subscriptionId: sub.subscriptionId }), deps);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ remaining: 0 });
    expect(await deps.kv.get(`gr:${sub.subscriptionId}`)).toBeNull();
  });

  it('does not remove another device\'s Graph registration', async () => {
    const deps = makeDeps();
    const owner = await registerDevice(deps);
    const other = await registerDevice(deps);
    const sub = await registerGraph(deps, owner);
    await deleteAccounts(deviceRequest('DELETE', '/v1/accounts', other, { provider: 'graph', subscriptionId: sub.subscriptionId }), deps);
    expect(await deps.kv.get(`gr:${sub.subscriptionId}`)).not.toBeNull();
  });

  it('needs the device secret (401)', async () => {
    const deps = makeDeps();
    const device = await registerDevice(deps);
    await registerGmail(deps, device);
    const res = await deleteAccounts(
      deviceRequest('DELETE', '/v1/accounts', device, { provider: 'gmail', email: ADDRESS }, { secret: newDevice().secret }),
      deps,
    );
    expect(res.status).toBe(401);
  });
});
