import { describe, expect, it } from 'vitest';
import { postGraph, postGraphLifecycle } from '../src/routes/graph.js';
import { BASE, makeDeps } from './helpers.js';
import { graphNotification, registerDevice, registerGraph } from './flows.js';

function post(path: string, body?: string): Request {
  const init: RequestInit = { method: 'POST', headers: { 'Content-Type': 'application/json' } };
  if (body !== undefined) init.body = body;
  return new Request(`${BASE}${path}`, init);
}

async function setup() {
  const deps = makeDeps();
  const device = await registerDevice(deps);
  const sub = await registerGraph(deps, device, 'hint-gr');
  return { deps, device, sub };
}

describe('Graph validation handshake', () => {
  it.each(['/v1/graph', '/v1/graph/lifecycle'])('echoes the decoded validationToken as text/plain on %s', async (path) => {
    const deps = makeDeps();
    const handler = path === '/v1/graph' ? postGraph : postGraphLifecycle;
    const token = 'Validation: Testing client application reachability <script>';
    const res = await handler(post(`${path}?validationToken=${encodeURIComponent(token)}`), deps);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(await res.text()).toBe(token);
  });

  it('refuses a validationToken over 1 KB (400)', async () => {
    const deps = makeDeps();
    const res = await postGraph(post(`/v1/graph?validationToken=${'a'.repeat(1025)}`), deps);
    expect(res.status).toBe(400);
  });
});

describe('POST /v1/graph', () => {
  it('pushes a new message alert (202)', async () => {
    const { deps, device, sub } = await setup();
    const res = await postGraph(post('/v1/graph', graphNotification(sub, 'AAMkAGI2THVSAAA=')), deps);
    expect(res.status).toBe(202);
    await deps.settle();
    expect(deps.apns.sent).toHaveLength(1);
    const [sent] = deps.apns.sent;
    expect(sent!.target.token).toBe(device.apnsToken);
    expect(sent!.push.pushType).toBe('alert');
    expect(sent!.push.priority).toBe(10);
    expect(sent!.push.payload).toBe(
      '{"aps":{"alert":{"title":"Nimbra","body":"New message"},"mutable-content":1,"sound":"default"},"n":{"v":1,"p":"m","a":"hint-gr","m":"AAMkAGI2THVSAAA="}}',
    );
  });

  it('sends nothing when the clientState does not match', async () => {
    const { deps, sub } = await setup();
    const res = await postGraph(post('/v1/graph', graphNotification(sub, 'msg-1', 'wrong-client-state-value-xxxxxxxx')), deps);
    expect(res.status).toBe(202);
    await deps.settle();
    expect(deps.apns.sent).toEqual([]);
  });

  it('sends nothing for an unknown subscription', async () => {
    const { deps, sub } = await setup();
    const unknown = { ...sub, subscriptionId: '11111111-2222-4333-8444-555555555555' };
    await postGraph(post('/v1/graph', graphNotification(unknown, 'msg-1')), deps);
    await deps.settle();
    expect(deps.apns.sent).toEqual([]);
  });

  it('dedupes the same message for 10 minutes', async () => {
    const { deps, sub } = await setup();
    await postGraph(post('/v1/graph', graphNotification(sub, 'msg-1')), deps);
    await postGraph(post('/v1/graph', graphNotification(sub, 'msg-1')), deps);
    await postGraph(post('/v1/graph', graphNotification(sub, 'msg-2')), deps);
    deps.clock.now += 11 * 60_000;
    await postGraph(post('/v1/graph', graphNotification(sub, 'msg-1')), deps);
    await deps.settle();
    expect(deps.apns.sent.map((s) => JSON.parse(s.push.payload).n.m)).toEqual(['msg-1', 'msg-2', 'msg-1']);
  });

  it('rejects a body that is not a notification batch (400)', async () => {
    const deps = makeDeps();
    expect((await postGraph(post('/v1/graph', '{"value":"x"}'), deps)).status).toBe(400);
    expect((await postGraph(post('/v1/graph', 'nope'), deps)).status).toBe(400);
  });

  it('accepts a batch over 4 KB (Graph batches notifications)', async () => {
    const { deps, sub } = await setup();
    const items = Array.from({ length: 8 }, (_, i) => JSON.parse(graphNotification(sub, `message-${i}-${'x'.repeat(400)}`)).value[0]);
    const body = JSON.stringify({ value: items });
    expect(body.length).toBeGreaterThan(4096);
    expect((await postGraph(post('/v1/graph', body), deps)).status).toBe(202);
    await deps.settle();
    expect(deps.apns.sent).toHaveLength(8);
  });
});

describe('POST /v1/graph/lifecycle', () => {
  function lifecycle(sub: { subscriptionId: string; clientState: string }, event: string, clientState = sub.clientState): string {
    return JSON.stringify({
      value: [{ subscriptionId: sub.subscriptionId, subscriptionExpirationDateTime: '2026-12-05T12:00:00Z', lifecycleEvent: event, clientState }],
    });
  }

  it.each(['reauthorizationRequired', 'subscriptionRemoved', 'missed'])('sends a renew push for %s', async (event) => {
    const { deps, sub } = await setup();
    const res = await postGraphLifecycle(post('/v1/graph/lifecycle', lifecycle(sub, event)), deps);
    expect(res.status).toBe(202);
    await deps.settle();
    expect(deps.apns.sent).toHaveLength(1);
    expect(deps.apns.sent[0]!.push).toEqual({
      pushType: 'background',
      priority: 5,
      payload: '{"aps":{"content-available":1},"n":{"v":1,"p":"r","a":"hint-gr"}}',
    });
  });

  it('ignores unknown events and a wrong clientState', async () => {
    const { deps, sub } = await setup();
    await postGraphLifecycle(post('/v1/graph/lifecycle', lifecycle(sub, 'somethingElse')), deps);
    await postGraphLifecycle(post('/v1/graph/lifecycle', lifecycle(sub, 'missed', 'not-the-client-state-xxxxxxxx')), deps);
    await deps.settle();
    expect(deps.apns.sent).toEqual([]);
  });
});
