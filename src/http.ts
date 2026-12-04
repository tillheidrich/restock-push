import type { FetchResult } from './types.js';

const MAX_BODY_BYTES = 4 * 1024 * 1024;
const MAX_REDIRECTS = 3;

export class FetchError extends Error {
  constructor(
    message: string,
    readonly kind: 'timeout' | 'network' | 'too-large' | 'redirect-blocked' | 'too-many-redirects',
  ) {
    super(message);
  }
}

export type Fetcher = (
  url: string,
  opts: { timeoutMs: number; userAgent: string; followRedirects?: boolean; headers?: Record<string, string> },
) => Promise<FetchResult>;

async function readCapped(res: Response): Promise<string> {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_BODY_BYTES) {
      await reader.cancel();
      throw new FetchError('response too large', 'too-large');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * Fetches only https URLs on the allowlist; every redirect hop is checked again.
 * Hard time and size limits. No cookies, no proxies, no disguise.
 */
export function createSafeFetch(allowedHosts: ReadonlySet<string>): Fetcher {
  const assertAllowed = (url: URL): void => {
    if (url.protocol !== 'https:' || !allowedHosts.has(url.hostname) || url.port !== '' || url.username || url.password) {
      throw new FetchError(`target not allowed: ${url.protocol}//${url.hostname}`, 'redirect-blocked');
    }
  };
  return async (rawUrl, { timeoutMs, userAgent, followRedirects = true, headers: extra = {} }) => {
    let url = new URL(rawUrl);
    const requestStartMs = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
        assertAllowed(url);
        let res: Response;
        try {
          res = await fetch(url, {
            redirect: 'manual',
            signal: controller.signal,
            headers: { 'user-agent': userAgent, accept: 'text/html,application/xhtml+xml', ...extra },
          });
        } catch (err) {
          if (controller.signal.aborted) throw new FetchError(`timeout after ${timeoutMs} ms`, 'timeout');
          throw new FetchError(`network error: ${(err as Error).message}`, 'network');
        }
        if (res.status >= 300 && res.status < 400 && res.headers.get('location') && followRedirects) {
          await res.body?.cancel();
          url = new URL(res.headers.get('location')!, url);
          continue;
        }
        const responseReceivedMs = Date.now();
        const body = await readCapped(res);
        const headers: Record<string, string> = {};
        res.headers.forEach((v, k) => (headers[k] = v));
        return { status: res.status, body, headers, finalUrl: url.toString(), requestStartMs, responseReceivedMs };
      }
      throw new FetchError('too many redirects', 'too-many-redirects');
    } catch (err) {
      if (err instanceof FetchError) throw err;
      if (controller.signal.aborted) throw new FetchError(`timeout after ${timeoutMs} ms`, 'timeout');
      throw new FetchError(`network error: ${(err as Error).message}`, 'network');
    } finally {
      clearTimeout(timer);
    }
  };
}
