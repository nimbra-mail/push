import { generateKeyPairSync } from 'node:crypto';
import { decodeJwt, decodeProtectedHeader } from 'jose';
import { describe, expect, it } from 'vitest';
import { JWT_TTL_MS, ProviderToken, gmailPush, graphMessagePush, isDeadToken, renewPush } from '../src/apns.js';
import { addressKey } from '../src/crypto.js';
import { postGmail } from '../src/routes/gmail.js';
import { postGraph } from '../src/routes/graph.js';
import { ADDRESS, BASE, CONFIG, gmailRequest, makeDeps, pubsubBody } from './helpers.js';
import { graphNotification, registerDevice, registerGmail, registerGraph } from './flows.js';

describe('APNs payloads (contract v1)', () => {
  it('Graph new message', () => {
    expect(graphMessagePush('h1', 'AAMk=')).toEqual({
      pushType: 'alert',
      priority: 10,
      payload: '{"aps":{"alert":{"title":"Nimbra","body":"New message"},"mutable-content":1,"sound":"default"},"n":{"v":1,"p":"m","a":"h1","m":"AAMk="}}',
    });
  });

  it('Gmail background', () => {
    expect(gmailPush('background', 'h1', '123')).toEqual({
      pushType: 'background',
      priority: 5,
      payload: '{"aps":{"content-available":1},"n":{"v":1,"p":"g","a":"h1","h":"123"}}',
    });
  });

  it('Gmail alert', () => {
    expect(gmailPush('alert', 'h1', '123')).toEqual({
      pushType: 'alert',
      priority: 10,
      payload: '{"aps":{"alert":{"title":"Nimbra","body":"New message"},"mutable-content":1,"sound":"default"},"n":{"v":1,"p":"g","a":"h1","h":"123"}}',
    });
  });

  it('Renew request', () => {
    expect(renewPush('h1')).toEqual({
      pushType: 'background',
      priority: 5,
      payload: '{"aps":{"content-available":1},"n":{"v":1,"p":"r","a":"h1"}}',
    });
  });

  it('never carries the address or its HMAC, whatever the flow', async () => {
    const deps = makeDeps();
    const phone = await registerDevice(deps, undefined, 'alert');
    const ipad = await registerDevice(deps, undefined, 'background');
    await registerGmail(deps, phone, 'p1');
    await registerGmail(deps, ipad, 'p2');
    const sub = await registerGraph(deps, phone, 'p3');
    await postGmail(await gmailRequest(deps, pubsubBody(ADDRESS, 77)), deps);
    await postGraph(new Request(`${BASE}/v1/graph`, { method: 'POST', body: graphNotification(sub, 'm-1') }), deps);
    await deps.settle();
    expect(deps.apns.sent).toHaveLength(3);
    const hmac = addressKey(CONFIG.addressHmacKey, ADDRESS);
    for (const { push } of deps.apns.sent) {
      expect(push.payload.toLowerCase()).not.toContain(ADDRESS.toLowerCase());
      expect(push.payload).not.toContain('@');
      expect(push.payload).not.toContain(hmac);
      expect(push.payload).not.toContain(sub.subscriptionId);
      expect(push.payload).not.toContain(sub.clientState);
    }
  });
});

describe('APNs provider token', () => {
  const pem = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

  it('is an ES256 JWT with kid and iss, reused within its window and renewed after', async () => {
    const clock = { now: Date.UTC(2026, 11, 1) };
    const token = new ProviderToken('KEYID12345', 'TEAMID1234', pem, () => clock.now);
    const first = await token.get();
    expect(decodeProtectedHeader(first)).toEqual({ alg: 'ES256', kid: 'KEYID12345' });
    expect(decodeJwt(first)).toEqual({ iss: 'TEAMID1234', iat: Math.floor(clock.now / 1000) });

    clock.now += JWT_TTL_MS - 1000;
    expect(await token.get()).toBe(first);

    clock.now += 2000;
    const second = await token.get();
    expect(second).not.toBe(first);
    expect(decodeJwt(second).iat).toBe(Math.floor(clock.now / 1000));
  });

  it('signs a new one after reset (Apple said it expired)', async () => {
    const clock = { now: Date.UTC(2026, 11, 1) };
    const token = new ProviderToken('KEYID12345', 'TEAMID1234', pem, () => clock.now);
    const first = await token.get();
    token.reset();
    clock.now += 1000;
    expect(await token.get()).not.toBe(first);
  });
});

describe('dead tokens', () => {
  it('410 and 400 BadDeviceToken are dead; other errors are not', () => {
    expect(isDeadToken({ status: 410, reason: 'Unregistered' })).toBe(true);
    expect(isDeadToken({ status: 400, reason: 'BadDeviceToken' })).toBe(true);
    expect(isDeadToken({ status: 400, reason: 'BadTopic' })).toBe(false);
    expect(isDeadToken({ status: 429, reason: 'TooManyRequests' })).toBe(false);
    expect(isDeadToken({ status: 200 })).toBe(false);
  });

  it.each([
    [{ status: 410, reason: 'Unregistered' }],
    [{ status: 400, reason: 'BadDeviceToken' }],
  ])('deletes the device and all its registrations on %o', async (result) => {
    const deps = makeDeps();
    const device = await registerDevice(deps);
    await registerGmail(deps, device);
    const sub = await registerGraph(deps, device);
    deps.apns.queue.push(result);
    await postGmail(await gmailRequest(deps, pubsubBody(ADDRESS, 10)), deps);
    await deps.settle();
    expect(await deps.kv.get(`dev:${device.id}`)).toBeNull();
    expect(await deps.kv.get(`gr:${sub.subscriptionId}`)).toBeNull();
    expect(deps.kv.keys().filter((k) => /^(dev|dk|gm|gr):/.test(k))).toEqual([]);
  });

  it('keeps the device on other APNs errors', async () => {
    const deps = makeDeps();
    const device = await registerDevice(deps);
    await registerGmail(deps, device);
    deps.apns.queue.push({ status: 429, reason: 'TooManyRequests' });
    await postGmail(await gmailRequest(deps, pubsubBody(ADDRESS, 10)), deps);
    await deps.settle();
    expect(await deps.kv.get(`dev:${device.id}`)).not.toBeNull();
  });
});
