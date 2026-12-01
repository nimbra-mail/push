import { ipAddress } from '@vercel/functions';

/** Device and account bodies (the contract's limit). */
export const BODY_LIMIT = 4 * 1024;
/** Graph batches several notifications in one body, so its webhooks get more room. */
export const GRAPH_BODY_LIMIT = 64 * 1024;
/** POST /v1/accounts: work and school Graph access tokens are JWTs of up to a few KB. */
export const ACCOUNTS_BODY_LIMIT = 8 * 1024;

const BASE_HEADERS = { 'Cache-Control': 'no-store' };

export function empty(status: number, headers: Record<string, string> = {}): Response {
  return new Response(null, { status, headers: { ...BASE_HEADERS, ...headers } });
}

export function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...BASE_HEADERS, 'Content-Type': 'application/json' },
  });
}

export class HttpError extends Error {
  override name = 'HttpError';
  constructor(readonly status: number) {
    super(`http ${status}`);
  }
}

/** Reads the body as JSON, refusing anything over `limit` bytes (413) or not JSON (400). */
export async function readJson(request: Request, limit = BODY_LIMIT): Promise<unknown> {
  const declared = Number(request.headers.get('content-length') ?? '0');
  if (Number.isFinite(declared) && declared > limit) throw new HttpError(413);
  if (!request.body) throw new HttpError(400);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel().catch(() => undefined);
      throw new HttpError(413);
    }
    chunks.push(value);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
  } catch {
    throw new HttpError(400);
  }
}

export function bearer(request: Request): string | undefined {
  const header = request.headers.get('authorization');
  const match = header ? /^Bearer ([^\s]+)$/i.exec(header) : null;
  return match?.[1];
}

export function clientIp(request: Request): string {
  return ipAddress(request) ?? request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ?? 'unknown';
}
