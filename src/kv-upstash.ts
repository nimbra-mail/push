import { Redis } from '@upstash/redis';
import type { Kv } from './kv.js';

// Compares decimal strings by length, then lexically, so ids past 2^53 stay exact.
const SET_IF_GREATER = `
local cur = redis.call('GET', KEYS[1])
local v = ARGV[1]
if cur and (#v < #cur or (#v == #cur and v <= cur)) then
  return 0
end
redis.call('SET', KEYS[1], v, 'PXAT', ARGV[2])
return 1
`;

/** Kv on Upstash Redis (REST). Values are raw strings: no automatic JSON parsing. */
export class UpstashKv implements Kv {
  private readonly redis: Redis;

  constructor(url: string, token: string) {
    this.redis = new Redis({ url, token, automaticDeserialization: false });
  }

  async get(key: string): Promise<string | null> {
    const value = await this.redis.get<string>(key);
    return value ?? null;
  }

  async set(key: string, value: string, opts: { pxat: number; nx?: boolean }): Promise<boolean> {
    const result = opts.nx
      ? await this.redis.set(key, value, { pxat: opts.pxat, nx: true })
      : await this.redis.set(key, value, { pxat: opts.pxat });
    return result === 'OK';
  }

  async del(...keys: string[]): Promise<void> {
    if (keys.length > 0) await this.redis.del(...keys);
  }

  async hset(key: string, field: string, value: string): Promise<void> {
    await this.redis.hset(key, { [field]: value });
  }

  async hgetall(key: string): Promise<Record<string, string>> {
    const raw: unknown = await this.redis.hgetall(key);
    if (Array.isArray(raw)) {
      const out: Record<string, string> = {};
      for (let i = 0; i + 1 < raw.length; i += 2) out[String(raw[i])] = String(raw[i + 1]);
      return out;
    }
    if (raw && typeof raw === 'object') {
      return Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, String(v)]));
    }
    return {};
  }

  async hdel(key: string, field: string): Promise<void> {
    await this.redis.hdel(key, field);
  }

  async sadd(key: string, member: string): Promise<void> {
    await this.redis.sadd(key, member);
  }

  async srem(key: string, member: string): Promise<void> {
    await this.redis.srem(key, member);
  }

  async smembers(key: string): Promise<string[]> {
    const members = await this.redis.smembers(key);
    return members.map(String);
  }

  async pexpireat(key: string, at: number): Promise<void> {
    await this.redis.pexpireat(key, at);
  }

  async setIfGreater(key: string, value: string, pxat: number): Promise<boolean> {
    const result = await this.redis.eval(SET_IF_GREATER, [key], [value, String(pxat)]);
    return Number(result) === 1;
  }
}
