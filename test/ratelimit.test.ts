import { describe, expect, it } from 'vitest';
import { postAccounts } from '../src/routes/accounts.js';
import { postDevices } from '../src/routes/devices.js';
import { postGmail } from '../src/routes/gmail.js';
import { postGraph } from '../src/routes/graph.js';
import { ADDRESS, BASE, GMAIL_TOKEN, deviceRequest, gmailRequest, makeDeps, newDevice, pubsubBody, tokeninfoOk } from './helpers.js';
import { DAY, graphNotification, registerDevice, registerGmail, registerGraph } from './flows.js';

describe('rate limits', () => {
  it('registration: 10 a minute per IP', async () => {
    const deps = makeDeps();
    const statuses: number[] = [];
    for (let i = 0; i < 11; i += 1) {
      const device = newDevice();
      const req = deviceRequest('POST', '/v1/devices', device, { apnsToken: device.apnsToken, env: 'sandbox', gmailMode: 'background' }, { ip: '203.0.113.9' });
      statuses.push((await postDevices(req, deps)).status);
    }
    expect(statuses.slice(0, 10).every((s) => s === 204)).toBe(true);
    expect(statuses[10]).toBe(429);
    deps.clock.now += 61_000;
    const device = newDevice();
    const again = deviceRequest('POST', '/v1/devices', device, { apnsToken: device.apnsToken, env: 'sandbox', gmailMode: 'background' }, { ip: '203.0.113.9' });
    expect((await postDevices(again, deps)).status).toBe(204);
  });

  it('registration: 30 a day per device', async () => {
    const deps = makeDeps();
    const device = await registerDevice(deps); // 1
    for (let i = 0; i < 29; i += 1) {
      deps.fetch.mockResolvedValueOnce(tokeninfoOk());
      const res = await postAccounts(
        deviceRequest('POST', '/v1/accounts', device, { provider: 'gmail', email: ADDRESS, accessToken: GMAIL_TOKEN, hint: 'a', expiresAt: deps.clock.now + DAY }),
        deps,
      );
      expect(res.status).toBe(204);
    }
    const over = await postAccounts(
      deviceRequest('POST', '/v1/accounts', device, { provider: 'gmail', email: ADDRESS, accessToken: GMAIL_TOKEN, hint: 'a', expiresAt: deps.clock.now + DAY }),
      deps,
    );
    expect(over.status).toBe(429);
    expect((await postDevices(deviceRequest('POST', '/v1/devices', device, { apnsToken: device.apnsToken, env: 'sandbox', gmailMode: 'background' }), deps)).status).toBe(429);
  });

  it('pushes: 120 an hour per Gmail registration', async () => {
    const deps = makeDeps();
    const device = await registerDevice(deps);
    await registerGmail(deps, device);
    // Spaced past the coalescing window, so each one would push.
    for (let i = 1; i <= 125; i += 1) {
      expect((await postGmail(await gmailRequest(deps, pubsubBody(ADDRESS, i)), deps)).status).toBe(204);
      deps.clock.now += 9_000;
    }
    await deps.settle();
    expect(deps.apns.sent).toHaveLength(120);
  });

  it('pushes: the trailing push of a burst counts against the limit too', async () => {
    const deps = makeDeps();
    const device = await registerDevice(deps);
    await registerGmail(deps, device);
    let id = 1;
    for (let i = 0; i < 60; i += 1) {
      // A burst: a leading and a trailing push, both counted.
      await postGmail(await gmailRequest(deps, pubsubBody(ADDRESS, id++)), deps);
      await postGmail(await gmailRequest(deps, pubsubBody(ADDRESS, id++)), deps);
      await deps.settle();
      deps.clock.now += 9_000;
    }
    expect(deps.apns.sent).toHaveLength(120);
    await postGmail(await gmailRequest(deps, pubsubBody(ADDRESS, id++)), deps);
    await postGmail(await gmailRequest(deps, pubsubBody(ADDRESS, id++)), deps);
    await deps.settle();
    expect(deps.apns.sent).toHaveLength(120);
  });

  it('pushes: 120 an hour per Graph subscription', async () => {
    const deps = makeDeps();
    const device = await registerDevice(deps);
    const sub = await registerGraph(deps, device);
    for (let i = 0; i < 125; i += 1) {
      const res = await postGraph(new Request(`${BASE}/v1/graph`, { method: 'POST', body: graphNotification(sub, `m-${i}`) }), deps);
      expect(res.status).toBe(202);
    }
    await deps.settle();
    expect(deps.apns.sent).toHaveLength(120);
  });
});
