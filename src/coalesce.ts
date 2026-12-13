import type { Kv } from './kv.js';

/**
 * Burst coalescing for silent pushes, which iOS budgets: at most one push per slot per window.
 * The first signal opens the window and pushes now (leading); the first one inside an open
 * window claims a single trailing push at the window's end, so a change that came meanwhile is
 * never missed; the rest are dropped. A slot is one device for one registration (a Gmail
 * address on a device, or an all-folders Graph subscription).
 */
export const BURST_WINDOW_MS = 8_000;
/** How long the trailing-push claim outlives the window, in case its function dies. */
export const TRAILING_SLACK_MS = 2_000;

export interface Slot {
  /** The open window; its value is the window's end (ms). */
  window: string;
  /** Set while a trailing push is scheduled. */
  trailing: string;
}

/**
 * What this signal does for the slot: `'lead'` pushes now, a number means this call owns the
 * trailing push and waits that many ms before it, undefined means it is covered already.
 */
export async function claim(kv: Kv, slot: Slot, now: number): Promise<'lead' | number | undefined> {
  const windowEnd = now + BURST_WINDOW_MS;
  if (await kv.set(slot.window, String(windowEnd), { pxat: windowEnd, nx: true })) return 'lead';
  if (!(await kv.set(slot.trailing, '1', { pxat: windowEnd + TRAILING_SLACK_MS, nx: true }))) return undefined;
  // The window's value is its end; gone means it just closed.
  const end = Number(await kv.get(slot.window));
  const left = Number.isFinite(end) ? end - now : 0;
  return Math.max(0, Math.min(BURST_WINDOW_MS, left));
}

/**
 * Called when the trailing push's wait is over: opens a new window for it and releases the
 * claim. A signal after the release claims the next trailing push; one before is covered.
 */
export async function reopen(kv: Kv, slot: Slot, now: number): Promise<void> {
  const windowEnd = now + BURST_WINDOW_MS;
  await kv.set(slot.window, String(windowEnd), { pxat: windowEnd });
  await kv.del(slot.trailing);
}
