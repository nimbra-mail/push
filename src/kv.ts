/**
 * The storage this server needs, kept small so tests run on memory and production on Upstash.
 * Every key written carries an expiry.
 */
export interface Kv {
  get(key: string): Promise<string | null>;
  /** SET with an absolute expiry (ms since epoch). With `nx`, only when absent; returns whether it was set. */
  set(key: string, value: string, opts: { pxat: number; nx?: boolean }): Promise<boolean>;
  del(...keys: string[]): Promise<void>;
  hset(key: string, field: string, value: string): Promise<void>;
  hgetall(key: string): Promise<Record<string, string>>;
  hdel(key: string, field: string): Promise<void>;
  sadd(key: string, member: string): Promise<void>;
  srem(key: string, member: string): Promise<void>;
  smembers(key: string): Promise<string[]>;
  pexpireat(key: string, at: number): Promise<void>;
  /**
   * Atomically stores `value` (a decimal integer string) when it is greater than the stored
   * one, or when none is stored. Returns whether it was stored.
   */
  setIfGreater(key: string, value: string, pxat: number): Promise<boolean>;
}

/** Compares two decimal integer strings without leading zeros. */
export function decimalGreater(a: string, b: string): boolean {
  if (a.length !== b.length) return a.length > b.length;
  return a > b;
}
