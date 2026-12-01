import { decimalGreater, type Kv } from './kv.js';

type Entry =
  | { kind: 'string'; value: string; at: number }
  | { kind: 'hash'; value: Map<string, string>; at: number }
  | { kind: 'set'; value: Set<string>; at: number };

/** In-memory Kv for tests and local runs. Expiry follows an injectable clock. */
export class MemoryKv implements Kv {
  private readonly data = new Map<string, Entry>();

  constructor(private readonly now: () => number = Date.now) {}

  private live(key: string): Entry | undefined {
    const entry = this.data.get(key);
    if (entry && entry.at <= this.now()) {
      this.data.delete(key);
      return undefined;
    }
    return entry;
  }

  /** Test helper: every live key. */
  keys(): string[] {
    return [...this.data.keys()].filter((key) => this.live(key));
  }

  /** Test helper: the absolute expiry of a key. */
  expiry(key: string): number | undefined {
    return this.live(key)?.at;
  }

  async get(key: string): Promise<string | null> {
    const entry = this.live(key);
    return entry?.kind === 'string' ? entry.value : null;
  }

  async set(key: string, value: string, opts: { pxat: number; nx?: boolean }): Promise<boolean> {
    if (opts.nx && this.live(key)) return false;
    this.data.set(key, { kind: 'string', value, at: opts.pxat });
    return true;
  }

  async del(...keys: string[]): Promise<void> {
    for (const key of keys) this.data.delete(key);
  }

  async hset(key: string, field: string, value: string): Promise<void> {
    const entry = this.live(key);
    if (entry?.kind === 'hash') {
      entry.value.set(field, value);
    } else {
      this.data.set(key, { kind: 'hash', value: new Map([[field, value]]), at: Number.MAX_SAFE_INTEGER });
    }
  }

  async hgetall(key: string): Promise<Record<string, string>> {
    const entry = this.live(key);
    return entry?.kind === 'hash' ? Object.fromEntries(entry.value) : {};
  }

  async hdel(key: string, field: string): Promise<void> {
    const entry = this.live(key);
    if (entry?.kind !== 'hash') return;
    entry.value.delete(field);
    if (entry.value.size === 0) this.data.delete(key);
  }

  async sadd(key: string, member: string): Promise<void> {
    const entry = this.live(key);
    if (entry?.kind === 'set') {
      entry.value.add(member);
    } else {
      this.data.set(key, { kind: 'set', value: new Set([member]), at: Number.MAX_SAFE_INTEGER });
    }
  }

  async srem(key: string, member: string): Promise<void> {
    const entry = this.live(key);
    if (entry?.kind !== 'set') return;
    entry.value.delete(member);
    if (entry.value.size === 0) this.data.delete(key);
  }

  async smembers(key: string): Promise<string[]> {
    const entry = this.live(key);
    return entry?.kind === 'set' ? [...entry.value] : [];
  }

  async pexpireat(key: string, at: number): Promise<void> {
    const entry = this.live(key);
    if (entry) entry.at = at;
  }

  async setIfGreater(key: string, value: string, pxat: number): Promise<boolean> {
    const current = await this.get(key);
    if (current !== null && !decimalGreater(value, current)) return false;
    this.data.set(key, { kind: 'string', value, at: pxat });
    return true;
  }
}
