import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { decodeJwt, decodeProtectedHeader } from 'jose';
import { describe, expect, it, vi } from 'vitest';
import { foldersPush, gmailPush, graphMessagePush, renewPush } from '../src/apns.js';
import { ConfigError, loadConfig } from '../src/config.js';
import { addressKey } from '../src/crypto.js';
import {
  FCM_SCOPE,
  GOOGLE_TOKEN_URL,
  GoogleAccessToken,
  HttpFcmSender,
  fcmMessage,
  isDeadFcmToken,
} from '../src/fcm.js';
import { postDevices } from '../src/routes/devices.js';
import { postGmail } from '../src/routes/gmail.js';
import { postGraph, postGraphLifecycle } from '../src/routes/graph.js';
import { ADDRESS, BASE, CONFIG, deviceRequest, gmailRequest, jsonResponse, makeDeps, newDevice, pubsubBody, type TestDeps, type TestDevice } from './helpers.js';
import { graphNotification, registerDevice, registerGmail, registerGraph } from './flows.js';

/** An FCM registration token's shape: an instance id, ':', then a long base64url part. */
function fcmToken(): string {
  return `${randomBytes(16).toString('base64url')}:APA91b${randomBytes(110).toString('base64url')}`;
}

async function registerAndroid(deps: TestDeps, device: TestDevice = newDevice(), token = fcmToken()) {
  const res = await postDevices(deviceRequest('POST', '/v1/devices', device, { platform: 'fcm', fcmToken: token }), deps);
  expect(res.status).toBe(204);
  return { device, token };
}

describe('FCM messages (contract v1)', () => {
  it("carry the APNs payload's n fields as strings, and nothing of aps", () => {
    expect(fcmMessage(graphMessagePush('h1', 'AAMk='))).toEqual({
      data: { v: '1', p: 'm', a: 'h1', m: 'AAMk=' },
      priority: 'HIGH',
    });
    expect(fcmMessage(gmailPush('background', 'h1', '123'))).toEqual({ data: { v: '1', p: 'g', a: 'h1', h: '123' }, priority: 'HIGH' });
    expect(fcmMessage(gmailPush('alert', 'h1', '123'))).toEqual({ data: { v: '1', p: 'g', a: 'h1', h: '123' }, priority: 'HIGH' });
    expect(fcmMessage(foldersPush('h1'))).toEqual({ data: { v: '1', p: 'f', a: 'h1' }, priority: 'HIGH' });
    expect(fcmMessage(renewPush('h1'))).toEqual({ data: { v: '1', p: 'r', a: 'h1' }, priority: 'NORMAL' });
  });

  it('UNREGISTERED, INVALID_ARGUMENT and SENDER_ID_MISMATCH are dead; other errors are not', () => {
    expect(isDeadFcmToken({ status: 404, errorCode: 'UNREGISTERED' })).toBe(true);
    expect(isDeadFcmToken({ status: 400, errorCode: 'INVALID_ARGUMENT' })).toBe(true);
    expect(isDeadFcmToken({ status: 403, errorCode: 'SENDER_ID_MISMATCH' })).toBe(true);
    expect(isDeadFcmToken({ status: 429, errorCode: 'QUOTA_EXCEEDED' })).toBe(false);
    expect(isDeadFcmToken({ status: 503, errorCode: 'UNAVAILABLE' })).toBe(false);
    expect(isDeadFcmToken({ status: 500 })).toBe(false);
    expect(isDeadFcmToken({ status: 401, errorCode: 'THIRD_PARTY_AUTH_ERROR' })).toBe(false);
  });
});

describe('POST /v1/devices for Android', () => {
  it('stores the FCM token, the platform and the secret hash only', async () => {
    const deps = makeDeps();
    const { device, token } = await registerAndroid(deps);
    const stored = JSON.parse((await deps.kv.get(`dev:${device.id}`))!);
    expect(stored).toEqual({ secretHash: expect.stringMatching(/^[0-9a-f]{64}$/), platform: 'fcm', fcmToken: token, gmailMode: 'background' });
  });

  it('refuses Android devices when FCM is not configured (501), keeping nothing', async () => {
    const deps = makeDeps();
    delete (deps as { fcm?: unknown }).fcm;
    const device = newDevice();
    const res = await postDevices(deviceRequest('POST', '/v1/devices', device, { platform: 'fcm', fcmToken: fcmToken() }), deps);
    expect(res.status).toBe(501);
    expect(await deps.kv.get(`dev:${device.id}`)).toBeNull();
  });

  it.each([
    ['no token', { platform: 'fcm' }],
    ['short token', { platform: 'fcm', fcmToken: 'abc:def' }],
    ['token with spaces', { platform: 'fcm', fcmToken: `${'a'.repeat(40)} ${'b'.repeat(40)}` }],
    ['token as number', { platform: 'fcm', fcmToken: 12 }],
    ['an APNs token for FCM', { platform: 'fcm', apnsToken: 'ab'.repeat(32) }],
    ['unknown platform', { platform: 'webpush', fcmToken: fcmToken() }],
  ])('rejects a bad body: %s (400)', async (_name, body) => {
    const deps = makeDeps();
    expect((await postDevices(deviceRequest('POST', '/v1/devices', newDevice(), body), deps)).status).toBe(400);
  });

  it('takes an explicit "apns" platform as the iOS body', async () => {
    const deps = makeDeps();
    const device = newDevice();
    const res = await postDevices(
      deviceRequest('POST', '/v1/devices', device, { platform: 'apns', apnsToken: device.apnsToken, env: 'sandbox', gmailMode: 'alert' }),
      deps,
    );
    expect(res.status).toBe(204);
    expect(JSON.parse((await deps.kv.get(`dev:${device.id}`))!)).not.toHaveProperty('platform');
  });

  it('needs the same secret to update an Android device (401)', async () => {
    const deps = makeDeps();
    const { device } = await registerAndroid(deps);
    const res = await postDevices(
      deviceRequest('POST', '/v1/devices', device, { platform: 'fcm', fcmToken: fcmToken() }, { secret: newDevice().secret }),
      deps,
    );
    expect(res.status).toBe(401);
  });

  it('a rotated token replaces the old one', async () => {
    const deps = makeDeps();
    const { device } = await registerAndroid(deps);
    const next = fcmToken();
    await registerAndroid(deps, device, next);
    expect(JSON.parse((await deps.kv.get(`dev:${device.id}`))!).fcmToken).toBe(next);
  });
});

describe('pushes to Android', () => {
  it('Gmail changes go through FCM, not APNs', async () => {
    const deps = makeDeps();
    const { device, token } = await registerAndroid(deps);
    await registerGmail(deps, device, 'hint-gm');
    await postGmail(await gmailRequest(deps, pubsubBody(ADDRESS, 4242)), deps);
    await deps.settle();
    expect(deps.apns.sent).toEqual([]);
    expect(deps.fcm.sent).toEqual([{ token, message: { data: { v: '1', p: 'g', a: 'hint-gm', h: '4242' }, priority: 'HIGH' } }]);
  });

  it('an address on an iPhone and an Android phone reaches each through its own service', async () => {
    const deps = makeDeps();
    const phone = await registerDevice(deps);
    const { device: android, token } = await registerAndroid(deps);
    await registerGmail(deps, phone, 'ios-hint');
    await registerGmail(deps, android, 'android-hint');
    await postGmail(await gmailRequest(deps, pubsubBody(ADDRESS, 9)), deps);
    await deps.settle();
    expect(deps.apns.sent.map((s) => JSON.parse(s.push.payload).n.a)).toEqual(['ios-hint']);
    expect(deps.fcm.sent.map((s) => [s.token, s.message.data.a])).toEqual([[token, 'android-hint']]);
  });

  it('a Graph message and a lifecycle renew go through FCM', async () => {
    const deps = makeDeps();
    const { device } = await registerAndroid(deps);
    const sub = await registerGraph(deps, device, 'hint-ms');
    await postGraph(new Request(`${BASE}/v1/graph`, { method: 'POST', body: graphNotification(sub, 'm-1') }), deps);
    const lifecycle = JSON.stringify({
      value: [{ subscriptionId: sub.subscriptionId, clientState: sub.clientState, lifecycleEvent: 'reauthorizationRequired' }],
    });
    await postGraphLifecycle(new Request(`${BASE}/v1/graph/lifecycle`, { method: 'POST', body: lifecycle }), deps);
    await deps.settle();
    expect(deps.fcm.sent.map((s) => s.message)).toEqual([
      { data: { v: '1', p: 'm', a: 'hint-ms', m: 'm-1' }, priority: 'HIGH' },
      { data: { v: '1', p: 'r', a: 'hint-ms' }, priority: 'NORMAL' },
    ]);
  });

  it('never carries the address or its HMAC', async () => {
    const deps = makeDeps();
    const { device } = await registerAndroid(deps);
    await registerGmail(deps, device, 'p1');
    await postGmail(await gmailRequest(deps, pubsubBody(ADDRESS, 77)), deps);
    await deps.settle();
    const hmac = addressKey(CONFIG.addressHmacKey, ADDRESS);
    const data = JSON.stringify(deps.fcm.sent.map((s) => s.message));
    expect(deps.fcm.sent).toHaveLength(1);
    expect(data).not.toContain('@');
    expect(data).not.toContain(hmac);
  });

  it.each([
    [{ status: 404, errorCode: 'UNREGISTERED' }],
    [{ status: 400, errorCode: 'INVALID_ARGUMENT' }],
  ])('a dead token (%o) takes the device and its registrations', async (result) => {
    const deps = makeDeps();
    const { device } = await registerAndroid(deps);
    await registerGmail(deps, device);
    await registerGraph(deps, device);
    deps.fcm.queue.push(result);
    await postGmail(await gmailRequest(deps, pubsubBody(ADDRESS, 5)), deps);
    await deps.settle();
    expect(await deps.kv.get(`dev:${device.id}`)).toBeNull();
    expect(deps.kv.keys().filter((k) => k.startsWith('gm:') || k.startsWith('gr:') || k.startsWith('dk:'))).toEqual([]);
  });

  it('a passing error keeps the device', async () => {
    const deps = makeDeps();
    const { device } = await registerAndroid(deps);
    await registerGmail(deps, device);
    deps.fcm.queue.push({ status: 503, errorCode: 'UNAVAILABLE' });
    await postGmail(await gmailRequest(deps, pubsubBody(ADDRESS, 5)), deps);
    await deps.settle();
    expect(await deps.kv.get(`dev:${device.id}`)).not.toBeNull();
  });

  it('with FCM turned off later, an Android device is skipped and kept', async () => {
    const deps = makeDeps();
    const { device } = await registerAndroid(deps);
    await registerGmail(deps, device);
    delete (deps as { fcm?: unknown }).fcm;
    await postGmail(await gmailRequest(deps, pubsubBody(ADDRESS, 5)), deps);
    await deps.settle();
    expect(deps.apns.sent).toEqual([]);
    expect(await deps.kv.get(`dev:${device.id}`)).not.toBeNull();
  });
});

describe('HttpFcmSender', () => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const CLIENT = 'firebase-adminsdk-x@nimbra-test.iam.gserviceaccount.com';

  function setup() {
    const clock = { now: Date.UTC(2026, 11, 1, 12) };
    const fetcher = vi.fn<typeof fetch>();
    const sender = new HttpFcmSender('nimbra-test', new GoogleAccessToken(CLIENT, pem, fetcher, () => clock.now), fetcher);
    return { clock, fetcher, sender };
  }
  const tokenReply = (token = 'ya29.access') => jsonResponse(200, { access_token: token, expires_in: 3599, token_type: 'Bearer' });
  const message = fcmMessage(gmailPush('background', 'h1', '7'));

  it('signs a service account assertion, then sends a data-only high priority message', async () => {
    const { fetcher, sender } = setup();
    fetcher.mockResolvedValueOnce(tokenReply()).mockResolvedValueOnce(jsonResponse(200, { name: 'projects/nimbra-test/messages/1' }));
    expect(await sender.send('device-token', message)).toEqual({ status: 200 });

    const [tokenUrl, tokenInit] = fetcher.mock.calls[0]!;
    expect(tokenUrl).toBe(GOOGLE_TOKEN_URL);
    const form = new URLSearchParams(String(tokenInit!.body));
    expect(form.get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:jwt-bearer');
    const assertion = form.get('assertion')!;
    expect(decodeProtectedHeader(assertion).alg).toBe('RS256');
    expect(decodeJwt(assertion)).toMatchObject({ iss: CLIENT, aud: GOOGLE_TOKEN_URL, scope: FCM_SCOPE });

    const [url, init] = fetcher.mock.calls[1]!;
    expect(url).toBe('https://fcm.googleapis.com/v1/projects/nimbra-test/messages:send');
    expect((init!.headers as Record<string, string>).Authorization).toBe('Bearer ya29.access');
    expect(JSON.parse(String(init!.body))).toEqual({
      message: { token: 'device-token', data: { v: '1', p: 'g', a: 'h1', h: '7' }, android: { priority: 'HIGH', ttl: '3600s' } },
    });
  });

  it('reuses the access token until shortly before it ends', async () => {
    const { clock, fetcher, sender } = setup();
    fetcher.mockResolvedValueOnce(tokenReply('one'));
    fetcher.mockResolvedValueOnce(jsonResponse(200, {}));
    fetcher.mockResolvedValueOnce(jsonResponse(200, {}));
    await sender.send('t', message);
    clock.now += 50 * 60_000;
    await sender.send('t', message);
    expect(fetcher.mock.calls.filter(([url]) => url === GOOGLE_TOKEN_URL)).toHaveLength(1);
    clock.now += 6 * 60_000;
    fetcher.mockResolvedValueOnce(tokenReply('two')).mockResolvedValueOnce(jsonResponse(200, {}));
    await sender.send('t', message);
    expect(fetcher.mock.calls.filter(([url]) => url === GOOGLE_TOKEN_URL)).toHaveLength(2);
  });

  it("reads FCM's errorCode, and gets a new access token after a 401", async () => {
    const { fetcher, sender } = setup();
    fetcher.mockResolvedValueOnce(tokenReply('one'));
    fetcher.mockResolvedValueOnce(
      jsonResponse(404, {
        error: {
          code: 404,
          message: 'Requested entity was not found.',
          status: 'NOT_FOUND',
          details: [{ '@type': 'type.googleapis.com/google.firebase.fcm.v1.FcmError', errorCode: 'UNREGISTERED' }],
        },
      }),
    );
    expect(await sender.send('t', message)).toEqual({ status: 404, errorCode: 'UNREGISTERED' });
    fetcher.mockResolvedValueOnce(jsonResponse(401, { error: { status: 'UNAUTHENTICATED' } }));
    expect(await sender.send('t', message)).toEqual({ status: 401, errorCode: 'UNAUTHENTICATED' });
    fetcher.mockResolvedValueOnce(tokenReply('two')).mockResolvedValueOnce(jsonResponse(200, {}));
    await sender.send('t', message);
    const auth = fetcher.mock.calls.filter(([url]) => url !== GOOGLE_TOKEN_URL).map(([, init]) => (init!.headers as Record<string, string>).Authorization);
    expect(auth).toEqual(['Bearer one', 'Bearer one', 'Bearer two']);
  });

  it('a refused token exchange is an error, never a send', async () => {
    const { fetcher, sender } = setup();
    fetcher.mockResolvedValueOnce(jsonResponse(400, { error: 'invalid_grant' }));
    await expect(sender.send('t', message)).rejects.toThrow('token');
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});

describe('FCM config', () => {
  const BASE_ENV = {
    APNS_KEY_ID: 'KEYID12345',
    APNS_TEAM_ID: 'TEAMID1234',
    APNS_TOPIC: 'com.riangle.nimbra',
    APNS_PRIVATE_KEY: 'pem',
    ADDRESS_HMAC_KEY: 'x'.repeat(48),
    GOOGLE_CLIENT_IDS: 'a.apps.googleusercontent.com',
    PUBSUB_AUDIENCE: 'https://push.example.com/v1/gmail',
    PUBSUB_SERVICE_ACCOUNT: 'invoker@project.iam.gserviceaccount.com',
    PUBLIC_BASE_URL: 'https://push.example.com',
    KV_REST_API_URL: 'https://kv.example.io',
    KV_REST_API_TOKEN: 'kv-token',
  };
  const FCM = {
    FCM_PROJECT_ID: 'nimbra-mail',
    FCM_CLIENT_EMAIL: 'Nimbra-Push-Fcm@nimbra-mail.iam.gserviceaccount.com',
    FCM_PRIVATE_KEY: '-----BEGIN PRIVATE KEY-----\\nabc\\n-----END PRIVATE KEY-----',
  };

  it('is off without its variables', () => {
    expect(loadConfig(BASE_ENV).fcm).toBeUndefined();
  });

  it('reads all three', () => {
    expect(loadConfig({ ...BASE_ENV, ...FCM }).fcm).toEqual({
      projectId: 'nimbra-mail',
      clientEmail: 'nimbra-push-fcm@nimbra-mail.iam.gserviceaccount.com',
      privateKey: '-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----',
    });
  });

  it.each([
    ['only some', { FCM_PROJECT_ID: 'nimbra-mail' }],
    ['a bad project id', { ...FCM, FCM_PROJECT_ID: 'Nimbra Mail' }],
    ['a user address as the account', { ...FCM, FCM_CLIENT_EMAIL: 'someone@gmail.com' }],
  ])('refuses %s', (_name, vars) => {
    expect(() => loadConfig({ ...BASE_ENV, ...vars })).toThrow(ConfigError);
  });
});
