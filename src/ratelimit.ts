import { Ratelimit } from '@upstash/ratelimit';
import { Redis } from '@upstash/redis';

/** The three limits: registration per IP and per device, and pushes per registration key. */
export type LimitName = 'registerIp' | 'registerDevice' | 'push';

export const LIMITS: Record<LimitName, { tokens: number; windowMs: number }> = {
  registerIp: { tokens: 10, windowMs: 60_000 },
  registerDevice: { tokens: 30, windowMs: 86_400_000 },
  push: { tokens: 120, windowMs: 3_600_000 },
};

export interface RateLimiter {
  /** Counts one hit; returns false when over the limit. `id` is already opaque (hashed). */
  allow(name: LimitName, id: string): Promise<boolean>;
}

export class UpstashRateLimiter implements RateLimiter {
  private readonly limiters: Record<LimitName, Ratelimit>;

  constructor(url: string, token: string) {
    const redis = new Redis({ url, token });
    this.limiters = {
      registerIp: new Ratelimit({ redis, prefix: 'rl:rip', limiter: Ratelimit.slidingWindow(10, '1 m') }),
      registerDevice: new Ratelimit({ redis, prefix: 'rl:rdv', limiter: Ratelimit.fixedWindow(30, '1 d') }),
      push: new Ratelimit({ redis, prefix: 'rl:push', limiter: Ratelimit.slidingWindow(120, '1 h') }),
    };
  }

  async allow(name: LimitName, id: string): Promise<boolean> {
    const { success } = await this.limiters[name].limit(id);
    return success;
  }
}

/** Fixed-window limiter in memory, for tests. */
export class MemoryRateLimiter implements RateLimiter {
  private readonly windows = new Map<string, { start: number; count: number }>();

  constructor(private readonly now: () => number = Date.now) {}

  async allow(name: LimitName, id: string): Promise<boolean> {
    const { tokens, windowMs } = LIMITS[name];
    const key = `${name}:${id}`;
    const now = this.now();
    const window = this.windows.get(key);
    if (!window || now - window.start >= windowMs) {
      this.windows.set(key, { start: now, count: 1 });
      return true;
    }
    window.count += 1;
    return window.count <= tokens;
  }
}
