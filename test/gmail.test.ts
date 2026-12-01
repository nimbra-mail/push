import { describe, expect, it } from 'vitest';
import { addressKey } from '../src/crypto.js';
import { postGmail } from '../src/routes/gmail.js';
import { postGraph } from '../src/routes/graph.js';
import { ADDRESS, BASE, CONFIG, gmailRequest, makeDeps, pubsubBody, pubsubToken } from './helpers.js';
import { graphNotification, registerDevice, registerGmail, registerGraph } from './flows.js';

async function setup(mode: 'background' | 'alert' = 'background') {
  const deps = makeDeps();
  const device = await registerDevice(deps, undefined, mode);
  await registerGmail(deps, device, 'hint-gm');
  return { deps, device };
}

describe('POST /v1/gmail: Pub/Sub OIDC', () => {
  it.each([
    ['wrong audience', {}, { audience: 'https://elsewhere.test/v1/gmail' }],
    ['wrong issuer', {}, { issuer: 'https://evil.example' }],
    ['wrong service account', { email: 'someone@project.iam.gserviceaccount.com' }, {}],
    ['unverified email', { email_verified: false }, {}],
    ['foreign signing key', {}, { foreignKey: true }],
  ])('rejects a token with %s (401) and sends nothing', async (_name, claims, opts) => {
    const { deps } = await setup();
    const token = await pubsubToken(deps, claims, opts);
    const res = await postGmail(await gmailRequest(deps, pubsubBody(ADDRESS, 100), token), deps);
    expect(res.status).toBe(401);
    await deps.settle();
    expect(deps.apns.sent).toEqual([]);
  });

  it('rejects an expired token and a missing one (401)', async () => {
    const { deps } = await setup();
    const token = await pubsubToken(deps);
    deps.clock.now += 2 * 3_600_000;
    expect((await postGmail(await gmailRequest(deps, pubsubBody(ADDRESS, 100), token), deps)).status).toBe(401);
    const bare = new Request(`${BASE}/v1/gmail`, { method: 'POST', body: pubsubBody(ADDRESS, 100) });
    expect((await postGmail(bare, deps)).status).toBe(401);
  });

  it('accepts a valid token and pushes', async () => {
    const { deps } = await setup();
    const res = await postGmail(await gmailRequest(deps, pubsubBody(ADDRESS, 100)), deps);
    expect(res.status).toBe(204);
    await deps.settle();
    expect(deps.apns.sent).toHaveLength(1);
  });
});

describe('POST /v1/gmail: delivery', () => {
  it('answers 204 for an unknown address and sends nothing', async () => {
    const { deps } = await setup();
    const res = await postGmail(await gmailRequest(deps, pubsubBody('nobody@gmail.com', 100)), deps);
    expect(res.status).toBe(204);
    await deps.settle();
    expect(deps.apns.sent).toEqual([]);
  });

  it('answers 204 for malformed messages (no Pub/Sub retry loop)', async () => {
    const { deps } = await setup();
    for (const body of ['{}', '{"message":{"data":"!!"}}', 'not json', pubsubBody(ADDRESS, -1)]) {
      expect((await postGmail(await gmailRequest(deps, body), deps)).status).toBe(204);
    }
    await deps.settle();
    expect(deps.apns.sent).toEqual([]);
  });

  it('drops a replayed or older historyId', async () => {
    const { deps } = await setup();
    for (const id of [100, 100, 99, '101', 50]) {
      expect((await postGmail(await gmailRequest(deps, pubsubBody(ADDRESS, id)), deps)).status).toBe(204);
    }
    await deps.settle();
    expect(deps.apns.sent.map((s) => JSON.parse(s.push.payload).n.h)).toEqual(['100', '101']);
  });

  it('compares historyIds as integers, not strings', async () => {
    const { deps } = await setup();
    await postGmail(await gmailRequest(deps, pubsubBody(ADDRESS, 9)), deps);
    await postGmail(await gmailRequest(deps, pubsubBody(ADDRESS, 10)), deps);
    await deps.settle();
    expect(deps.apns.sent).toHaveLength(2);
  });

  it('matches the address case-insensitively', async () => {
    const { deps } = await setup();
    await postGmail(await gmailRequest(deps, pubsubBody(ADDRESS.toUpperCase(), 5)), deps);
    await deps.settle();
    expect(deps.apns.sent).toHaveLength(1);
  });

  it('sends a background push in background mode', async () => {
    const { deps, device } = await setup('background');
    await postGmail(await gmailRequest(deps, pubsubBody(ADDRESS, 4242)), deps);
    await deps.settle();
    const [sent] = deps.apns.sent;
    expect(sent!.target).toEqual({ token: device.apnsToken, env: 'sandbox' });
    expect(sent!.push.pushType).toBe('background');
    expect(sent!.push.priority).toBe(5);
    expect(sent!.push.payload).toBe('{"aps":{"content-available":1},"n":{"v":1,"p":"g","a":"hint-gm","h":"4242"}}');
  });

  it('sends an alert in alert mode', async () => {
    const { deps } = await setup('alert');
    await postGmail(await gmailRequest(deps, pubsubBody(ADDRESS, 4242)), deps);
    await deps.settle();
    const [sent] = deps.apns.sent;
    expect(sent!.push.pushType).toBe('alert');
    expect(sent!.push.priority).toBe(10);
    expect(sent!.push.payload).toBe(
      '{"aps":{"alert":{"title":"Nimbra","body":"New message"},"mutable-content":1,"sound":"default"},"n":{"v":1,"p":"g","a":"hint-gm","h":"4242"}}',
    );
  });

  it('fans out to every device with the address, each with its own hint and mode', async () => {
    const deps = makeDeps();
    const phone = await registerDevice(deps, undefined, 'background');
    const ipad = await registerDevice(deps, undefined, 'alert');
    await registerGmail(deps, phone, 'phone-hint');
    await registerGmail(deps, ipad, 'ipad-hint');
    await postGmail(await gmailRequest(deps, pubsubBody(ADDRESS, 7)), deps);
    await deps.settle();
    const byToken = Object.fromEntries(deps.apns.sent.map((s) => [s.target.token, s.push]));
    expect(JSON.parse(byToken[phone.apnsToken]!.payload).n.a).toBe('phone-hint');
    expect(byToken[phone.apnsToken]!.pushType).toBe('background');
    expect(JSON.parse(byToken[ipad.apnsToken]!.payload).n.a).toBe('ipad-hint');
    expect(byToken[ipad.apnsToken]!.pushType).toBe('alert');
  });

  it('drops a registration whose device has expired', async () => {
    const { deps, device } = await setup();
    await deps.kv.del(`dev:${device.id}`);
    await postGmail(await gmailRequest(deps, pubsubBody(ADDRESS, 8)), deps);
    await deps.settle();
    expect(deps.apns.sent).toEqual([]);
    expect(deps.kv.keys().some((k) => k.startsWith('gm:'))).toBe(false);
  });
});

describe('POST /v1/gmail: burst coalescing', () => {
  const historyIds = (deps: ReturnType<typeof makeDeps>) => deps.apns.sent.map((s) => JSON.parse(s.push.payload).n.h);

  it('turns a burst of 5 within 4 s into a leading push and one trailing push', async () => {
    const { deps } = await setup();
    const start = deps.clock.now;
    for (let i = 0; i < 5; i += 1) {
      expect((await postGmail(await gmailRequest(deps, pubsubBody(ADDRESS, 100 + i)), deps)).status).toBe(204);
      deps.clock.now += 1_000;
    }
    await deps.settle();
    expect(historyIds(deps)).toEqual(['100', '104']);
    // The trailing push waits for the window that opened with the first one to close.
    expect(deps.clock.now).toBe(start + 8_000);
  });

  it('answers 204 at once while the trailing push is still waiting', async () => {
    const { deps } = await setup();
    await postGmail(await gmailRequest(deps, pubsubBody(ADDRESS, 1)), deps);
    deps.clock.now += 500;
    const res = await postGmail(await gmailRequest(deps, pubsubBody(ADDRESS, 2)), deps);
    expect(res.status).toBe(204);
    expect(deps.apns.sent).toHaveLength(1);
    await deps.settle();
    expect(deps.apns.sent).toHaveLength(2);
  });

  it('pushes each of two notifications 10 s apart', async () => {
    const { deps } = await setup();
    await postGmail(await gmailRequest(deps, pubsubBody(ADDRESS, 1)), deps);
    await deps.settle();
    deps.clock.now += 10_000;
    await postGmail(await gmailRequest(deps, pubsubBody(ADDRESS, 2)), deps);
    await deps.settle();
    expect(historyIds(deps)).toEqual(['1', '2']);
  });

  it('never misses a notification that comes right after the trailing push', async () => {
    const { deps } = await setup();
    await postGmail(await gmailRequest(deps, pubsubBody(ADDRESS, 1)), deps);
    await postGmail(await gmailRequest(deps, pubsubBody(ADDRESS, 2)), deps);
    await deps.settle(); // trailing push at +8 s, which opens a new window
    deps.clock.now += 1_000;
    await postGmail(await gmailRequest(deps, pubsubBody(ADDRESS, 3)), deps);
    expect(deps.apns.sent).toHaveLength(2);
    await deps.settle();
    expect(historyIds(deps)).toEqual(['1', '2', '3']);
  });

  it('coalesces each device on its own', async () => {
    const deps = makeDeps();
    const phone = await registerDevice(deps);
    await registerGmail(deps, phone, 'phone-hint');
    await postGmail(await gmailRequest(deps, pubsubBody(ADDRESS, 1)), deps);
    await deps.settle();
    // A second device joins mid-window: its first push is a leading one.
    const ipad = await registerDevice(deps);
    await registerGmail(deps, ipad, 'ipad-hint');
    deps.clock.now += 1_000;
    await postGmail(await gmailRequest(deps, pubsubBody(ADDRESS, 2)), deps);
    await deps.settle();
    const tokens = deps.apns.sent.map((s) => s.target.token);
    expect(tokens.filter((t) => t === phone.apnsToken)).toHaveLength(2);
    expect(tokens.filter((t) => t === ipad.apnsToken)).toHaveLength(1);
  });

  it('skips the trailing push when the device left during the window', async () => {
    const { deps, device } = await setup();
    await postGmail(await gmailRequest(deps, pubsubBody(ADDRESS, 1)), deps);
    await postGmail(await gmailRequest(deps, pubsubBody(ADDRESS, 2)), deps);
    await deps.kv.hdel(`gm:${addressKey(CONFIG.addressHmacKey, ADDRESS)}`, device.id);
    await deps.settle();
    expect(deps.apns.sent).toHaveLength(1);
  });

  it('leaves Graph alone: each notification is its own message', async () => {
    const deps = makeDeps();
    const device = await registerDevice(deps);
    const sub = await registerGraph(deps, device);
    for (let i = 0; i < 5; i += 1) {
      const res = await postGraph(new Request(`${BASE}/v1/graph`, { method: 'POST', body: graphNotification(sub, `msg-${i}`) }), deps);
      expect(res.status).toBe(202);
    }
    await deps.settle();
    expect(deps.apns.sent).toHaveLength(5);
  });
});
