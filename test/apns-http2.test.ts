import { generateKeyPairSync } from 'node:crypto';
import { createServer, type Http2Server, type IncomingHttpHeaders } from 'node:http2';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { APNS_HOSTS, Http2ApnsSender, ProviderToken, gmailPush, graphMessagePush } from '../src/apns.js';

// A cleartext HTTP/2 server on loopback stands in for APNs: no network.
describe('Http2ApnsSender', () => {
  let server: Http2Server;
  let base: string;
  const seen: { headers: IncomingHttpHeaders; body: string; session: unknown }[] = [];
  const replies: { status: number; body?: string }[] = [];

  beforeAll(async () => {
    server = createServer();
    server.on('stream', (stream, headers) => {
      const chunks: Buffer[] = [];
      stream.on('data', (c: Buffer) => chunks.push(c));
      stream.on('end', () => {
        seen.push({ headers, body: Buffer.concat(chunks).toString('utf8'), session: stream.session });
        const reply = replies.shift() ?? { status: 200 };
        stream.respond({ ':status': reply.status, 'apns-id': 'test' });
        stream.end(reply.body ?? '');
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const pem = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

  it('uses the right production and sandbox hosts', () => {
    expect(APNS_HOSTS).toEqual({ production: 'https://api.push.apple.com', sandbox: 'https://api.sandbox.push.apple.com' });
  });

  it('sends the contract headers and body, reusing one session and one JWT', async () => {
    const sender = new Http2ApnsSender('com.riangle.nimbra', new ProviderToken('KEY', 'TEAM', pem), { production: base, sandbox: base });
    const token = 'ab'.repeat(32);
    expect(await sender.send({ token, env: 'sandbox' }, graphMessagePush('h', 'm'))).toEqual({ status: 200 });
    expect(await sender.send({ token, env: 'sandbox' }, gmailPush('background', 'h', '1'))).toEqual({ status: 200 });

    const [alert, background] = seen;
    expect(alert!.headers[':method']).toBe('POST');
    expect(alert!.headers[':path']).toBe(`/3/device/${token}`);
    expect(alert!.headers['apns-topic']).toBe('com.riangle.nimbra');
    expect(alert!.headers['apns-push-type']).toBe('alert');
    expect(alert!.headers['apns-priority']).toBe('10');
    expect(String(alert!.headers.authorization)).toMatch(/^bearer [\w-]+\.[\w-]+\.[\w-]+$/);
    expect(alert!.body).toBe(graphMessagePush('h', 'm').payload);
    expect(background!.headers['apns-push-type']).toBe('background');
    expect(background!.headers['apns-priority']).toBe('5');
    expect(background!.headers.authorization).toBe(alert!.headers.authorization);
    expect(background!.session).toBe(alert!.session);
    sender.close();
  });

  it("returns Apple's status and reason", async () => {
    const sender = new Http2ApnsSender('com.riangle.nimbra', new ProviderToken('KEY', 'TEAM', pem), { production: base, sandbox: base });
    replies.push({ status: 410, body: '{"reason":"Unregistered","timestamp":1}' });
    expect(await sender.send({ token: 'cd'.repeat(32), env: 'production' }, gmailPush('alert', 'h', '2'))).toEqual({
      status: 410,
      reason: 'Unregistered',
    });
    sender.close();
  });
});
