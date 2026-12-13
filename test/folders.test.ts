import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { addressKey } from '../src/crypto.js';
import { coversEveryFolder } from '../src/proofs.js';
import { deleteAccounts, postAccounts } from '../src/routes/accounts.js';
import { deleteDevices } from '../src/routes/devices.js';
import { postGmail } from '../src/routes/gmail.js';
import { postGraph } from '../src/routes/graph.js';
import {
  ADDRESS,
  BASE,
  CONFIG,
  GMAIL_TOKEN,
  GRAPH_TOKEN,
  deviceRequest,
  gmailRequest,
  jsonResponse,
  makeDeps,
  pubsubBody,
  tokeninfoOk,
  type TestDeps,
} from './helpers.js';
import {
  DAY,
  INBOX_RESOURCE,
  MAILBOX_RESOURCE,
  graphNotification,
  registerDevice,
  registerGmail,
  registerGraph,
  type GraphSub,
} from './flows.js';

const hmac = () => addressKey(CONFIG.addressHmacKey, ADDRESS);

function graphPost(body: string): Request {
  return new Request(`${BASE}/v1/graph`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
}

/** Registers a Graph subscription whose proof answers with `resource`; returns the status. */
async function registerGraphWith(deps: TestDeps, resource: unknown, folders: unknown): Promise<number> {
  const device = await registerDevice(deps);
  const subscriptionId = randomUUID();
  deps.fetch.mockResolvedValueOnce(
    jsonResponse(200, { id: subscriptionId, resource, notificationUrl: `${CONFIG.publicBaseUrl}/v1/graph` }),
  );
  const res = await postAccounts(
    deviceRequest('POST', '/v1/accounts', device, {
      provider: 'graph',
      subscriptionId,
      clientState: 'c2VjcmV0LWNsaWVudC1zdGF0ZS0zMi1ieXRlcy1sb25n',
      accessToken: GRAPH_TOKEN,
      hint: 'acct-2',
      expiresAt: deps.clock.now + 3 * DAY,
      folders,
    }),
    deps,
  );
  return res.status;
}

describe('folders: validation', () => {
  it.each([['sent'], ['ALL'], [''], [null], [1], [['all']]])('refuses folders %j (400) before any proof', async (folders) => {
    const deps = makeDeps();
    const device = await registerDevice(deps);
    const res = await postAccounts(
      deviceRequest('POST', '/v1/accounts', device, {
        provider: 'gmail',
        email: ADDRESS,
        accessToken: GMAIL_TOKEN,
        hint: 'acct-1',
        expiresAt: deps.clock.now + DAY,
        folders,
      }),
      deps,
    );
    expect(res.status).toBe(400);
    expect(deps.fetch).not.toHaveBeenCalled();
  });

  it('tells a mailbox-wide Graph resource from a folder', () => {
    for (const resource of ['me/messages', '/me/messages', 'Me/Messages', 'users/abc-123/messages', "me/messages?$filter=isRead eq false"]) {
      expect(coversEveryFolder(resource), resource).toBe(true);
    }
    for (const resource of [INBOX_RESOURCE, 'me/mailFolders/inbox/messages', 'me/events', 'me/messages/x', 'me/messagesx', '', undefined, 1]) {
      expect(coversEveryFolder(resource), String(resource)).toBe(false);
    }
  });
});

describe('folders: Gmail', () => {
  it('stores nothing more for the inbox, the default, and answers watch inbox', async () => {
    const deps = makeDeps();
    const device = await registerDevice(deps);
    expect(await registerGmail(deps, device)).toEqual({ watch: 'inbox' });
    expect(JSON.parse((await deps.kv.hgetall(`gm:${hmac()}`))[device.id]!)).toEqual({ hint: 'acct-1', exp: deps.clock.now + 7 * DAY });
    expect(await registerGmail(deps, device, 'acct-1', ADDRESS, 'inbox')).toEqual({ watch: 'inbox' });
  });

  it('stores f "all" for every folder and answers watch all', async () => {
    const deps = makeDeps();
    const device = await registerDevice(deps);
    expect(await registerGmail(deps, device, 'acct-1', ADDRESS, 'all')).toEqual({ watch: 'all' });
    expect(JSON.parse((await deps.kv.hgetall(`gm:${hmac()}`))[device.id]!).f).toBe('all');
  });

  it('keeps the shared watch covering every folder while any device wants it', async () => {
    const deps = makeDeps();
    const phone = await registerDevice(deps);
    const ipad = await registerDevice(deps);
    expect(await registerGmail(deps, phone, 'phone', ADDRESS, 'all')).toEqual({ watch: 'all' });
    // The iPad renews its inbox-only registration: the watch it makes must still cover all.
    expect(await registerGmail(deps, ipad, 'ipad', ADDRESS, 'inbox')).toEqual({ watch: 'all' });

    const left = await deleteAccounts(deviceRequest('DELETE', '/v1/accounts', phone, { provider: 'gmail', email: ADDRESS }), deps);
    expect(await left.json()).toEqual({ remaining: 1, watch: 'inbox' });
    const none = await deleteAccounts(deviceRequest('DELETE', '/v1/accounts', ipad, { provider: 'gmail', email: ADDRESS }), deps);
    expect(await none.json()).toEqual({ remaining: 0 });
  });

  it('switches a device back to the inbox by registering again', async () => {
    const deps = makeDeps();
    const device = await registerDevice(deps);
    await registerGmail(deps, device, 'acct-1', ADDRESS, 'all');
    expect(await registerGmail(deps, device, 'acct-1', ADDRESS, 'inbox')).toEqual({ watch: 'inbox' });
    expect(Object.keys(await deps.kv.hgetall(`gm:${hmac()}`))).toEqual([device.id]);
  });

  it('a device forgotten takes its all-folders wish with it', async () => {
    const deps = makeDeps();
    const phone = await registerDevice(deps);
    const ipad = await registerDevice(deps);
    await registerGmail(deps, phone, 'phone', ADDRESS, 'all');
    await registerGmail(deps, ipad, 'ipad');
    expect((await deleteDevices(deviceRequest('DELETE', '/v1/devices', phone), deps)).status).toBe(204);
    expect(await registerGmail(deps, ipad, 'ipad')).toEqual({ watch: 'inbox' });
  });

  it('pushes all-folders Gmail changes the same way (the watch decides what Gmail sends)', async () => {
    const deps = makeDeps();
    const device = await registerDevice(deps);
    await registerGmail(deps, device, 'acct-1', ADDRESS, 'all');
    await postGmail(await gmailRequest(deps, pubsubBody(ADDRESS, 10)), deps);
    await deps.settle();
    expect(deps.apns.sent.map((s) => s.push.payload)).toEqual(['{"aps":{"content-available":1},"n":{"v":1,"p":"g","a":"acct-1","h":"10"}}']);
  });
});

describe('folders: Graph registration', () => {
  it.each([
    ['me/messages', MAILBOX_RESOURCE],
    ['a filtered mailbox', "me/messages?$filter=isRead eq false"],
    ['a user id', 'users/622eaaff-0683-4862-9de4-f2ec83c2bd98/messages'],
  ])('accepts every folder for %s', async (_name, resource) => {
    expect(await registerGraphWith(makeDeps(), resource, 'all')).toBe(204);
  });

  it.each([
    ['the inbox', INBOX_RESOURCE],
    ['another folder', "me/mailFolders('archive')/messages"],
    ['no resource', undefined],
  ])('refuses every folder for a subscription to %s (403), storing nothing', async (_name, resource) => {
    const deps = makeDeps();
    expect(await registerGraphWith(deps, resource, 'all')).toBe(403);
    expect(deps.kv.keys().some((k) => k.startsWith('gr:'))).toBe(false);
  });

  it('checks an inbox registration as before (no resource check)', async () => {
    expect(await registerGraphWith(makeDeps(), undefined, undefined)).toBe(204);
    expect(await registerGraphWith(makeDeps(), MAILBOX_RESOURCE, 'inbox')).toBe(204);
  });

  it('stores f "all" only for every folder', async () => {
    const deps = makeDeps();
    const device = await registerDevice(deps);
    const inbox = await registerGraph(deps, device, 'acct-2');
    const all = await registerGraph(deps, device, 'acct-2', 'all');
    expect(JSON.parse((await deps.kv.get(`gr:${inbox.subscriptionId}`))!).f).toBeUndefined();
    expect(JSON.parse((await deps.kv.get(`gr:${all.subscriptionId}`))!).f).toBe('all');
  });

  it('replaces the device\'s earlier subscription for the same account and folders, and only that', async () => {
    const deps = makeDeps();
    const device = await registerDevice(deps);
    const other = await registerDevice(deps);
    const inbox = await registerGraph(deps, device, 'acct-2');
    const all = await registerGraph(deps, device, 'acct-2', 'all');
    const otherAccount = await registerGraph(deps, device, 'acct-3', 'all');
    const otherDevice = await registerGraph(deps, other, 'acct-2', 'all');

    // The all-folders subscription made again (say, after Graph removed it): the old one goes.
    const allAgain = await registerGraph(deps, device, 'acct-2', 'all');
    expect(await deps.kv.get(`gr:${all.subscriptionId}`)).toBeNull();
    for (const kept of [inbox, allAgain, otherAccount, otherDevice]) {
      expect(await deps.kv.get(`gr:${kept.subscriptionId}`)).not.toBeNull();
    }
    expect(await deps.kv.smembers(`dk:${device.id}`)).not.toContain(`gr:${all.subscriptionId}`);

    // Its old notifications reach nobody.
    await postGraph(graphPost(graphNotification(all, 'msg-old')), deps);
    await deps.settle();
    expect(deps.apns.sent).toEqual([]);
  });

  it('keeps a subscription renewed with the same id', async () => {
    const deps = makeDeps();
    const device = await registerDevice(deps);
    const sub = await registerGraph(deps, device, 'acct-2', 'all');
    await registerGraph(deps, device, 'acct-2', 'all', sub.subscriptionId);
    expect(await deps.kv.get(`gr:${sub.subscriptionId}`)).not.toBeNull();
  });
});

describe('folders: Graph notifications', () => {
  async function setup() {
    const deps = makeDeps();
    const device = await registerDevice(deps);
    const sub = await registerGraph(deps, device, 'hint-all', 'all');
    return { deps, device, sub };
  }
  const notify = (deps: TestDeps, sub: GraphSub, id: string) => postGraph(graphPost(graphNotification(sub, id)), deps);

  it('wakes the device silently, with no message id', async () => {
    const { deps, device, sub } = await setup();
    expect((await notify(deps, sub, 'AAMkAGI2THVSAAA=')).status).toBe(202);
    await deps.settle();
    expect(deps.apns.sent).toHaveLength(1);
    expect(deps.apns.sent[0]!.target.token).toBe(device.apnsToken);
    expect(deps.apns.sent[0]!.push).toEqual({
      pushType: 'background',
      priority: 5,
      payload: '{"aps":{"content-available":1},"n":{"v":1,"p":"f","a":"hint-all"}}',
    });
  });

  it('coalesces a burst into a leading push and one trailing push', async () => {
    const { deps, sub } = await setup();
    const start = deps.clock.now;
    for (let i = 0; i < 5; i += 1) {
      expect((await notify(deps, sub, `msg-${i}`)).status).toBe(202);
      deps.clock.now += 1_000;
    }
    await deps.settle();
    expect(deps.apns.sent).toHaveLength(2);
    expect(deps.clock.now).toBe(start + 8_000);
    expect(deps.kv.keys().filter((k) => k.startsWith('ft:'))).toEqual([]);
  });

  it('coalesces a batch with several messages too', async () => {
    const { deps, sub } = await setup();
    const one = JSON.parse(graphNotification(sub, 'a')).value[0];
    const batch = JSON.stringify({ value: ['a', 'b', 'c'].map((id) => ({ ...one, resourceData: { id } })) });
    await postGraph(graphPost(batch), deps);
    await deps.settle();
    expect(deps.apns.sent).toHaveLength(2);
  });

  it('pushes each of two messages 10 s apart', async () => {
    const { deps, sub } = await setup();
    await notify(deps, sub, 'msg-1');
    await deps.settle();
    deps.clock.now += 10_000;
    await notify(deps, sub, 'msg-2');
    await deps.settle();
    expect(deps.apns.sent).toHaveLength(2);
  });

  it('still dedupes a repeated notification before coalescing', async () => {
    const { deps, sub } = await setup();
    await notify(deps, sub, 'msg-1');
    await notify(deps, sub, 'msg-1');
    await deps.settle();
    expect(deps.apns.sent).toHaveLength(1);
    expect(deps.kv.keys().filter((k) => k.startsWith('ft:'))).toEqual([]);
  });

  it('skips the trailing push when the subscription was unregistered during the window', async () => {
    const { deps, device, sub } = await setup();
    await notify(deps, sub, 'msg-1');
    await notify(deps, sub, 'msg-2');
    await deleteAccounts(deviceRequest('DELETE', '/v1/accounts', device, { provider: 'graph', subscriptionId: sub.subscriptionId }), deps);
    await deps.settle();
    expect(deps.apns.sent).toHaveLength(1);
  });

  it('leaves the inbox subscription of the same account an alert per message', async () => {
    const { deps, device, sub } = await setup();
    const inbox = await registerGraph(deps, device, 'hint-all');
    await notify(deps, inbox, 'msg-1');
    await notify(deps, inbox, 'msg-2');
    await notify(deps, sub, 'msg-1');
    await deps.settle();
    expect(deps.apns.sent.map((s) => JSON.parse(s.push.payload).n.p)).toEqual(['m', 'm', 'f']);
  });

  it('counts against the registration\'s hourly limit', async () => {
    const { deps, sub } = await setup();
    for (let i = 0; i < 130; i += 1) {
      await notify(deps, sub, `msg-${i}`);
      await deps.settle();
      deps.clock.now += 9_000;
    }
    // 130 windows of 9 s span under 20 minutes: 120 go out, the rest are dropped.
    expect(deps.apns.sent).toHaveLength(120);
  });
});

describe('folders: privacy', () => {
  it('keeps no address or token for an all-folders registration', async () => {
    const deps = makeDeps();
    const device = await registerDevice(deps);
    deps.fetch.mockResolvedValueOnce(tokeninfoOk());
    await postAccounts(
      deviceRequest('POST', '/v1/accounts', device, {
        provider: 'gmail',
        email: ADDRESS,
        accessToken: GMAIL_TOKEN,
        hint: 'acct-1',
        expiresAt: deps.clock.now + DAY,
        folders: 'all',
      }),
      deps,
    );
    const parts: string[] = [];
    for (const key of deps.kv.keys()) parts.push(key, String(await deps.kv.get(key)), JSON.stringify(await deps.kv.hgetall(key)));
    const stored = parts.join('\n');
    expect(stored.toLowerCase()).not.toContain(ADDRESS.toLowerCase());
    expect(stored).not.toContain(GMAIL_TOKEN);
  });
});
