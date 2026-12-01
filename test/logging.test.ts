import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { addressKey } from '../src/crypto.js';
import { errorOutcome, logLine } from '../src/log.js';
import { deleteAccounts, postAccounts } from '../src/routes/accounts.js';
import { deleteDevices } from '../src/routes/devices.js';
import { postGmail } from '../src/routes/gmail.js';
import { postGraph, postGraphLifecycle } from '../src/routes/graph.js';
import { ADDRESS, BASE, CONFIG, GMAIL_TOKEN, GRAPH_TOKEN, deviceRequest, gmailRequest, jsonResponse, makeDeps, newDevice, pubsubBody, pubsubToken } from './helpers.js';
import { DAY, graphNotification, registerDevice, registerGmail, registerGraph } from './flows.js';

describe('logging', () => {
  let lines: string[];

  beforeEach(() => {
    lines = [];
    for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
        lines.push(args.map(String).join(' '));
      });
    }
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('never logs an address, token, id, secret or body, on success or failure', async () => {
    const deps = makeDeps();
    const phone = await registerDevice(deps, undefined, 'alert');
    const ipad = await registerDevice(deps);
    await registerGmail(deps, phone, 'hint-one');
    await registerGmail(deps, ipad, 'hint-two');
    const sub = await registerGraph(deps, phone, 'hint-three');

    // Failures of every kind.
    deps.fetch.mockResolvedValueOnce(jsonResponse(400, { error: 'invalid_token', error_description: `bad ${GMAIL_TOKEN}` }));
    await postAccounts(
      deviceRequest('POST', '/v1/accounts', phone, { provider: 'gmail', email: ADDRESS, accessToken: GMAIL_TOKEN, hint: 'h', expiresAt: deps.clock.now + DAY }),
      deps,
    );
    deps.fetch.mockRejectedValueOnce(new Error(`connect failed for ${ADDRESS} with ${GRAPH_TOKEN}`));
    await postAccounts(
      deviceRequest('POST', '/v1/accounts', phone, {
        provider: 'graph', subscriptionId: sub.subscriptionId, clientState: sub.clientState, accessToken: GRAPH_TOKEN, hint: 'h', expiresAt: deps.clock.now + DAY,
      }),
      deps,
    );
    await postAccounts(deviceRequest('POST', '/v1/accounts', phone, { provider: 'gmail', email: ADDRESS }, { secret: newDevice().secret }), deps);
    await postGmail(await gmailRequest(deps, pubsubBody(ADDRESS, 5), await pubsubToken(deps, { email: 'x@y.z' })), deps);
    await postGraph(new Request(`${BASE}/v1/graph`, { method: 'POST', body: graphNotification(sub, 'msg-secret-id', 'wrong-state-xxxxxxxxxxxxxxxx') }), deps);
    deps.kv.hgetall = async () => {
      throw new Error(`redis down while reading ${ADDRESS}`);
    };
    await postGmail(await gmailRequest(deps, pubsubBody(ADDRESS, 6)), deps);
    delete (deps.kv as { hgetall?: unknown }).hgetall;

    // Successes, an APNs refusal and a dead token.
    deps.apns.queue.push({ status: 400, reason: 'BadTopic' });
    await postGmail(await gmailRequest(deps, pubsubBody(ADDRESS, 7)), deps);
    await postGraph(new Request(`${BASE}/v1/graph`, { method: 'POST', body: graphNotification(sub, 'msg-secret-id') }), deps);
    await postGraphLifecycle(
      new Request(`${BASE}/v1/graph/lifecycle`, {
        method: 'POST',
        body: JSON.stringify({ value: [{ subscriptionId: sub.subscriptionId, clientState: sub.clientState, lifecycleEvent: 'missed' }] }),
      }),
      deps,
    );
    deps.apns.queue.push({ status: 410, reason: 'Unregistered' });
    await postGmail(await gmailRequest(deps, pubsubBody(ADDRESS, 8)), deps);
    await deps.settle();
    await deleteAccounts(deviceRequest('DELETE', '/v1/accounts', ipad, { provider: 'gmail', email: ADDRESS }), deps);
    await deleteDevices(deviceRequest('DELETE', '/v1/devices', ipad), deps);

    expect(lines.length).toBeGreaterThan(10);
    const forbidden = [
      ADDRESS,
      ADDRESS.toLowerCase(),
      '@',
      addressKey(CONFIG.addressHmacKey, ADDRESS),
      GMAIL_TOKEN,
      GRAPH_TOKEN,
      phone.id,
      phone.secret,
      phone.apnsToken,
      ipad.id,
      ipad.secret,
      ipad.apnsToken,
      sub.subscriptionId,
      sub.clientState,
      'msg-secret-id',
      'hint-one',
      'hint-two',
      'hint-three',
      'redis down',
      'connect failed',
    ];
    for (const line of lines) {
      for (const value of forbidden) expect(line).not.toContain(value);
      const parsed = JSON.parse(line) as Record<string, unknown>;
      for (const key of Object.keys(parsed)) {
        expect(['event', 'route', 'outcome', 'provider', 'count', 'apnsReason', 'ms']).toContain(key);
      }
    }
    expect(lines.some((l) => l.includes('"apnsReason":"BadTopic"'))).toBe(true);
    expect(lines.some((l) => l.includes('"outcome":"error.Error"'))).toBe(true);
    // The Gmail burst above went through coalescing, and those lines are checked too.
    expect(lines.some((l) => l.includes('"outcome":"coalesced"'))).toBe(true);
    expect(lines.some((l) => l.includes('"outcome":"trailing"'))).toBe(true);
  });

  it('drops fields outside the allowlist and values that are not plain words', () => {
    const line = logLine({
      event: 'push',
      route: 'gmail',
      outcome: 'user@example.com',
      apnsReason: 'Bad Device Token: abc123',
      count: 3,
      ms: 12.4,
      ...({ email: 'user@example.com', token: 'secret' } as object),
    });
    expect(JSON.parse(line)).toEqual({ event: 'push', route: 'gmail', count: 3, ms: 12 });
  });

  it('turns errors into their name only', () => {
    expect(errorOutcome(new TypeError('leaks user@example.com'))).toBe('error.TypeError');
    const odd = new Error('x');
    odd.name = 'user@example.com';
    expect(errorOutcome(odd)).toBe('error.Error');
    expect(errorOutcome('string thrown')).toBe('error.unknown');
  });
});
