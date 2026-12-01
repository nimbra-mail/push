import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

/** HMAC-SHA256 of the lowercased address: the only form an address is ever stored in. */
export function addressKey(hmacKey: string, email: string): string {
  return createHmac('sha256', hmacKey).update(`addr:${email.trim().toLowerCase()}`, 'utf8').digest('hex');
}

/** Keyed hash for rate limit identifiers (IPs, registration keys), so none is stored in clear. */
export function opaqueId(hmacKey: string, kind: string, value: string): string {
  return createHmac('sha256', hmacKey).update(`${kind}:${value}`, 'utf8').digest('base64url').slice(0, 32);
}

/** Constant-time comparison of two hex digests of the same length. */
export function digestsEqual(aHex: string, bHex: string): boolean {
  const a = Buffer.from(aHex, 'hex');
  const b = Buffer.from(bHex, 'hex');
  if (a.length !== 32 || b.length !== 32) return false;
  return timingSafeEqual(a, b);
}
