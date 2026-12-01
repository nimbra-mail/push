import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from '../src/config.js';

const BASE = {
  APNS_KEY_ID: 'KEYID12345',
  APNS_TEAM_ID: 'TEAMID1234',
  APNS_TOPIC: 'com.riangle.nimbra',
  APNS_PRIVATE_KEY: '-----BEGIN PRIVATE KEY-----\\nabc\\n-----END PRIVATE KEY-----',
  ADDRESS_HMAC_KEY: 'x'.repeat(48),
  GOOGLE_CLIENT_IDS: 'a.apps.googleusercontent.com, b.apps.googleusercontent.com',
  PUBSUB_AUDIENCE: 'https://push.example.com/v1/gmail',
  PUBSUB_SERVICE_ACCOUNT: 'Invoker@project.iam.gserviceaccount.com',
  PUBLIC_BASE_URL: 'https://push.example.com/',
};

describe('loadConfig', () => {
  it("reads the Vercel Upstash integration's KV_* names", () => {
    const config = loadConfig({ ...BASE, KV_REST_API_URL: 'https://kv.example.io', KV_REST_API_TOKEN: 'kv-token' });
    expect(config.upstashUrl).toBe('https://kv.example.io');
    expect(config.upstashToken).toBe('kv-token');
    expect(config.publicBaseUrl).toBe('https://push.example.com');
    expect(config.apnsPrivateKey).toContain('\nabc\n');
    expect(config.googleClientIds).toEqual(['a.apps.googleusercontent.com', 'b.apps.googleusercontent.com']);
    expect(config.pubsubServiceAccount).toBe('invoker@project.iam.gserviceaccount.com');
  });

  it('still reads the UPSTASH_REDIS_REST_* names', () => {
    const config = loadConfig({ ...BASE, UPSTASH_REDIS_REST_URL: 'https://u.example.io', UPSTASH_REDIS_REST_TOKEN: 'u-token' });
    expect(config.upstashUrl).toBe('https://u.example.io');
    expect(config.upstashToken).toBe('u-token');
  });

  it('refuses a missing store', () => {
    expect(() => loadConfig(BASE)).toThrow(ConfigError);
  });
});
