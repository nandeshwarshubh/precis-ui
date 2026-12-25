import { UrlUtils } from './app/models/api.models';

export const SHORT_CODE_REGEX = /^[a-zA-Z0-9_-]{3,8}$/;
export const RESERVED_PATHS = new Set(['api']);
export const DEFAULT_REDIS_TTL_SECONDS = 60 * 60 * 24 * 7; // 7 days
export const DEFAULT_CACHE_CONTROL =
  'public, max-age=300, s-maxage=86400, stale-while-revalidate=604800, stale-if-error=604800';

const REDIS_TIMEOUT_MS = 1500;
const BACKEND_TIMEOUT_MS = 25000;

export type ResolvedRedirect =
  | {
      status: 'found';
      longUrl: string;
      expiresAt: string | null;
      source: 'redis' | 'backend';
    }
  | {
      status: 'expired';
      source: 'redis' | 'backend';
    };

export type CachedRedisEntry =
  | {
      status: 'found';
      longUrl: string;
      expiresAt: string | null;
    }
  | {
      status: 'expired';
    };

export interface RedirectOptions {
  apiBaseUrl: string;
  env?: Record<string, string | undefined>;
  fetchImpl?: typeof fetch;
}

export function isValidShortCode(code: string | null | undefined): code is string {
  return typeof code === 'string' && SHORT_CODE_REGEX.test(code) && !RESERVED_PATHS.has(code);
}

export function isSafeHttpUrl(url: unknown): url is string {
  if (typeof url !== 'string' || !url) return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export function computeRemainingTtlSeconds(
  expiresAt: string | null | undefined,
  fallbackSeconds = DEFAULT_REDIS_TTL_SECONDS,
): number {
  if (!expiresAt) return fallbackSeconds;
  const expiresMs = Date.parse(expiresAt);
  if (Number.isNaN(expiresMs)) return fallbackSeconds;
  const remaining = Math.floor((expiresMs - Date.now()) / 1000);
  return remaining > 0 ? remaining : 0;
}

export function buildRedirectCacheControl(expiresAt: string | null | undefined): string {
  if (!expiresAt) return DEFAULT_CACHE_CONTROL;
  const remaining = computeRemainingTtlSeconds(expiresAt, 0);
  if (remaining <= 0) return 'no-store';
  const sMaxAge = Math.min(86400, remaining);
  const maxAge = Math.min(300, remaining);
  return `public, max-age=${maxAge}, s-maxage=${sMaxAge}`;
}

function getDefaultEnv(): Record<string, string | undefined> {
  return (
    (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env ?? {}
  );
}

function getUpstashConfig(
  env: Record<string, string | undefined> = getDefaultEnv(),
): { url: string; token: string } | null {
  const url = (env['UPSTASH_REDIS_REST_URL'] || env['KV_REST_API_URL'])?.replace(/\/+$/, '');
  const token = env['UPSTASH_REDIS_REST_TOKEN'] || env['KV_REST_API_TOKEN'];
  return url && token ? { url, token } : null;
}

export async function readFromRedis(
  shortCode: string,
  env: Record<string, string | undefined> = getDefaultEnv(),
  fetchImpl: typeof fetch = fetch,
): Promise<CachedRedisEntry | null> {
  const cfg = getUpstashConfig(env);
  if (!cfg) return null;
  try {
    const res = await fetchImpl(cfg.url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${cfg.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(['GET', `short:${shortCode}`]),
      signal: AbortSignal.timeout(REDIS_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { result?: unknown };
    const raw = data?.result;
    if (typeof raw !== 'string' || !raw) return null;

    if (raw.startsWith('{')) {
      try {
        const parsed = JSON.parse(raw) as { longUrl?: unknown; expiresAt?: unknown };
        if (!isSafeHttpUrl(parsed?.longUrl)) return null;
        const expiresAt = typeof parsed.expiresAt === 'string' ? parsed.expiresAt : null;
        if (expiresAt && computeRemainingTtlSeconds(expiresAt, 0) <= 0) {
          return { status: 'expired' };
        }
        return { status: 'found', longUrl: parsed.longUrl, expiresAt };
      } catch {
        return null;
      }
    }

    return isSafeHttpUrl(raw) ? { status: 'found', longUrl: raw, expiresAt: null } : null;
  } catch {
    return null;
  }
}

export async function writeToRedis(
  shortCode: string,
  longUrl: string,
  expiresAt: string | null | undefined = null,
  env: Record<string, string | undefined> = getDefaultEnv(),
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const cfg = getUpstashConfig(env);
  if (!cfg || !isValidShortCode(shortCode) || !isSafeHttpUrl(longUrl)) return;
  const remaining = computeRemainingTtlSeconds(expiresAt, DEFAULT_REDIS_TTL_SECONDS);
  if (remaining <= 0) return;
  const ttl = Math.min(remaining, DEFAULT_REDIS_TTL_SECONDS);
  const value = JSON.stringify({ longUrl, expiresAt: expiresAt ?? null });
  try {
    await fetchImpl(cfg.url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${cfg.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(['SET', `short:${shortCode}`, value, 'EX', String(ttl)]),
      signal: AbortSignal.timeout(REDIS_TIMEOUT_MS),
    });
  } catch {
    // Non-fatal: cache write failure must not break redirects or shortening
  }
}

export async function resolveShortCode(
  shortCode: string,
  { apiBaseUrl, env = getDefaultEnv(), fetchImpl = fetch }: RedirectOptions,
): Promise<ResolvedRedirect | null> {
  if (!isValidShortCode(shortCode)) return null;

  const cached = await readFromRedis(shortCode, env, fetchImpl);
  if (cached?.status === 'found') {
    return {
      status: 'found',
      longUrl: cached.longUrl,
      expiresAt: cached.expiresAt,
      source: 'redis',
    };
  }
  if (cached?.status === 'expired') {
    return { status: 'expired', source: 'redis' };
  }

  const base = apiBaseUrl.replace(/\/+$/, '');
  try {
    const apiRes = await fetchImpl(`${base}/long`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ shortUrl: shortCode }),
      signal: AbortSignal.timeout(BACKEND_TIMEOUT_MS),
    });
    if (apiRes.status === 410) {
      return { status: 'expired', source: 'backend' };
    }
    if (!apiRes.ok) return null;

    const payload = (await apiRes.json()) as { longUrl?: unknown; expiresAt?: string | null };
    if (!isSafeHttpUrl(payload?.longUrl)) return null;

    const expiresAt = payload.expiresAt ?? null;
    if (expiresAt && computeRemainingTtlSeconds(expiresAt, 0) <= 0) {
      return { status: 'expired', source: 'backend' };
    }
    await writeToRedis(shortCode, payload.longUrl, expiresAt, env, fetchImpl);
    return { status: 'found', longUrl: payload.longUrl, expiresAt, source: 'backend' };
  } catch {
    return null;
  }
}

export async function cacheShortenedResponse(
  responseBody: unknown,
  env: Record<string, string | undefined> = getDefaultEnv(),
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  if (!responseBody || typeof responseBody !== 'object') return;
  const { shortUrl, longUrl, expiresAt } = responseBody as {
    shortUrl?: unknown;
    longUrl?: unknown;
    expiresAt?: string | null;
  };
  if (typeof shortUrl !== 'string' || !isSafeHttpUrl(longUrl)) return;
  const shortCode = UrlUtils.extractShortCode(shortUrl);
  await writeToRedis(shortCode, longUrl, expiresAt ?? null, env, fetchImpl);
}
