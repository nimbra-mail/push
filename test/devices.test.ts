import { describe, expect, it } from 'vitest';
import { deleteDevices, postDevices } from '../src/routes/devices.js';
import { DEVICE_TTL_MS } from '../src/store.js';
import { deviceRequest, makeDeps, newDevice } from './helpers.js';
import { registerDevice, registerGmail, registerGraph } from './flows.js';

describe('POST /v1/devices', () => {
  it('creates a device, stores only the secret hash, with a 60 day TTL', async () => {
    const deps = makeDeps();
    const device = await registerDevice(deps);
    const raw = await deps.kv.get(`dev:${device.id}`);
    expect(raw).not.toBeNull();
    expect(raw).not.toContain(device.secret);
    expect(JSON.parse(raw!).secretHash).toMatch(/^[0-9a-f]{64}$/);
    expect(deps.kv.expiry(`dev:${device.id}`)).toBe(deps.clock.now + DEVICE_TTL_MS);
  });

  it('accepts an uppercase device id (Swift UUID strings) and normalizes it', async () => {
    const deps = makeDeps();
    const device = newDevice();
    device.id = device.id.toUpperCase();
    await registerDevice(deps, device);
    expect(await deps.kv.get(`dev:${device.id.toLowerCase()}`)).not.toBeNull();
  });

  it('updates the token and mode with the same secret, and refreshes the TTL', async () => {
    const deps = makeDeps();
    const device = await registerDevice(deps);
    deps.clock.now += 10 * 86_400_000;
    const res = await postDevices(
      deviceRequest('POST', '/v1/devices', device, { apnsToken: 'ab'.repeat(32), env: 'production', gmailMode: 'alert' }),
      deps,
    );
    expect(res.status).toBe(204);
    const stored = JSON.parse((await deps.kv.get(`dev:${device.id}`))!);
    expect(stored).toMatchObject({ apnsToken: 'ab'.repeat(32), env: 'production', gmailMode: 'alert' });
    expect(deps.kv.expiry(`dev:${device.id}`)).toBe(deps.clock.now + DEVICE_TTL_MS);
  });

  it('refuses a different secret for an existing device (401)', async () => {
    const deps = makeDeps();
    const device = await registerDevice(deps);
    const res = await postDevices(
      deviceRequest('POST', '/v1/devices', device, { apnsToken: device.apnsToken, env: 'sandbox', gmailMode: 'background' }, {
        secret: newDevice().secret,
      }),
      deps,
    );
    expect(res.status).toBe(401);
  });

  it('refuses malformed device headers (401)', async () => {
    const deps = makeDeps();
    const body = { apnsToken: 'ab'.repeat(32), env: 'sandbox', gmailMode: 'background' };
    const notV4 = { ...newDevice(), id: '00000000-0000-1000-8000-000000000000' };
    expect((await postDevices(deviceRequest('POST', '/v1/devices', notV4, body), deps)).status).toBe(401);
    const shortSecret = { ...newDevice(), secret: 'c2hvcnQ' };
    expect((await postDevices(deviceRequest('POST', '/v1/devices', shortSecret, body), deps)).status).toBe(401);
  });

  it.each([
    ['non-hex token', { apnsToken: 'zz'.repeat(32), env: 'sandbox', gmailMode: 'background' }],
    ['short token', { apnsToken: 'ab'.repeat(8), env: 'sandbox', gmailMode: 'background' }],
    ['odd token', { apnsToken: 'a'.repeat(65), env: 'sandbox', gmailMode: 'background' }],
    ['bad env', { apnsToken: 'ab'.repeat(32), env: 'staging', gmailMode: 'background' }],
    ['bad mode', { apnsToken: 'ab'.repeat(32), env: 'sandbox', gmailMode: 'loud' }],
    ['token as number', { apnsToken: 12, env: 'sandbox', gmailMode: 'background' }],
    ['array body', []],
  ])('rejects a bad body: %s (400)', async (_name, body) => {
    const deps = makeDeps();
    expect((await postDevices(deviceRequest('POST', '/v1/devices', newDevice(), body), deps)).status).toBe(400);
  });

  it('rejects invalid JSON (400) and bodies over 4 KB (413)', async () => {
    const deps = makeDeps();
    expect((await postDevices(deviceRequest('POST', '/v1/devices', newDevice(), undefined, { rawBody: '{nope' }), deps)).status).toBe(400);
    const big = JSON.stringify({ apnsToken: 'ab'.repeat(32), env: 'sandbox', gmailMode: 'background', pad: 'x'.repeat(4096) });
    expect((await postDevices(deviceRequest('POST', '/v1/devices', newDevice(), undefined, { rawBody: big }), deps)).status).toBe(413);
  });
});

describe('DELETE /v1/devices', () => {
  it('forgets the device and every registration it holds', async () => {
    const deps = makeDeps();
    const device = await registerDevice(deps);
    await registerGmail(deps, device);
    await registerGraph(deps, device);
    expect(deps.kv.keys().some((k) => k.startsWith('gm:'))).toBe(true);
    expect(deps.kv.keys().some((k) => k.startsWith('gr:'))).toBe(true);

    const res = await deleteDevices(deviceRequest('DELETE', '/v1/devices', device), deps);
    expect(res.status).toBe(204);
    expect(deps.kv.keys().filter((k) => !k.startsWith('gh:'))).toEqual([]);
  });

  it('needs the device secret (401) and an existing device (404)', async () => {
    const deps = makeDeps();
    const device = await registerDevice(deps);
    expect((await deleteDevices(deviceRequest('DELETE', '/v1/devices', device, undefined, { secret: newDevice().secret }), deps)).status).toBe(401);
    expect((await deleteDevices(deviceRequest('DELETE', '/v1/devices', newDevice()), deps)).status).toBe(404);
    expect(await deps.kv.get(`dev:${device.id}`)).not.toBeNull();
  });
});
