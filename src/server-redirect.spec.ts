import {
  buildRedirectCacheControl,
  cacheShortenedResponse,
  DEFAULT_CACHE_CONTROL,
  isSafeHttpUrl,
  isValidShortCode,
  resolveShortCode,
} from './server-redirect';

describe('server-redirect', () => {
  describe('isValidShortCode', () => {
    it('accepts 3-8 character alphanumeric/hyphen/underscore codes', () => {
      expect(isValidShortCode('LpjUs-zx')).toBe(true);
      expect(isValidShortCode('abc')).toBe(true);
      expect(isValidShortCode('my_link1')).toBe(true);
    });

    it('rejects reserved paths, static assets, and out-of-range lengths', () => {
      expect(isValidShortCode('api')).toBe(false);
      expect(isValidShortCode('favicon.ico')).toBe(false);
      expect(isValidShortCode('ab')).toBe(false);
      expect(isValidShortCode('toolong99')).toBe(false);
      expect(isValidShortCode('')).toBe(false);
    });
  });

  describe('isSafeHttpUrl', () => {
    it('allows only http and https URLs', () => {
      expect(isSafeHttpUrl('https://example.com/path?q=1')).toBe(true);
      expect(isSafeHttpUrl('http://example.com')).toBe(true);
      expect(isSafeHttpUrl('javascript:alert(1)')).toBe(false);
      expect(isSafeHttpUrl('//evil.com')).toBe(false);
      expect(isSafeHttpUrl('data:text/html,hi')).toBe(false);
    });
  });

  describe('buildRedirectCacheControl', () => {
    it('returns default CDN cache-control when expiresAt is null', () => {
      expect(buildRedirectCacheControl(null)).toBe(DEFAULT_CACHE_CONTROL);
    });

    it('caps cache TTL to remaining expiration time', () => {
      const expiresSoon = new Date(Date.now() + 120_000).toISOString();
      const header = buildRedirectCacheControl(expiresSoon);
      expect(header).toMatch(/^public, max-age=\d+, s-maxage=\d+$/);
    });

    it('returns no-store for already expired links', () => {
      const expired = new Date(Date.now() - 10_000).toISOString();
      expect(buildRedirectCacheControl(expired)).toBe('no-store');
    });
  });

  describe('resolveShortCode', () => {
    it('returns cached URL from Upstash Redis without hitting backend (legacy plain string)', async () => {
      const fetchMock = vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ result: 'https://cached.example.com' }), { status: 200 }),
      );

      const result = await resolveShortCode('LpjUs-zx', {
        apiBaseUrl: 'https://api.example.com',
        env: {
          UPSTASH_REDIS_REST_URL: 'https://redis.upstash.io',
          UPSTASH_REDIS_REST_TOKEN: 'secret-token',
        },
        fetchImpl: fetchMock as unknown as typeof fetch,
      });

      expect(result).toEqual({
        status: 'found',
        longUrl: 'https://cached.example.com',
        expiresAt: null,
        source: 'redis',
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('preserves expiresAt from JSON Redis cache hits and guards against already-expired entries', async () => {
      const future = new Date(Date.now() + 120_000).toISOString();
      const fetchValid = vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            result: JSON.stringify({ longUrl: 'https://expiring.example.com', expiresAt: future }),
          }),
          { status: 200 },
        ),
      );

      const validResult = await resolveShortCode('LpjUs-zx', {
        apiBaseUrl: 'https://api.example.com',
        env: {
          UPSTASH_REDIS_REST_URL: 'https://redis.upstash.io',
          UPSTASH_REDIS_REST_TOKEN: 'secret-token',
        },
        fetchImpl: fetchValid as unknown as typeof fetch,
      });

      expect(validResult).toEqual({
        status: 'found',
        longUrl: 'https://expiring.example.com',
        expiresAt: future,
        source: 'redis',
      });
      expect(buildRedirectCacheControl(validResult?.status === 'found' ? validResult.expiresAt : null)).toMatch(
        /^public, max-age=\d+, s-maxage=\d+$/,
      );

      const past = new Date(Date.now() - 5_000).toISOString();
      const fetchExpired = vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            result: JSON.stringify({ longUrl: 'https://stale.example.com', expiresAt: past }),
          }),
          { status: 200 },
        ),
      );

      const expiredResult = await resolveShortCode('LpjUs-zx', {
        apiBaseUrl: 'https://api.example.com',
        env: {
          UPSTASH_REDIS_REST_URL: 'https://redis.upstash.io',
          UPSTASH_REDIS_REST_TOKEN: 'secret-token',
        },
        fetchImpl: fetchExpired as unknown as typeof fetch,
      });

      expect(expiredResult).toEqual({
        status: 'expired',
        source: 'redis',
      });
    });

    it('supports Vercel KV_REST_API_* environment variables as fallback', async () => {
      const fetchMock = vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ result: 'https://kv-cached.example.com' }), { status: 200 }),
      );

      const result = await resolveShortCode('LpjUs-zx', {
        apiBaseUrl: 'https://api.example.com',
        env: {
          KV_REST_API_URL: 'https://kv-redis.upstash.io/',
          KV_REST_API_TOKEN: 'kv-secret-token',
        },
        fetchImpl: fetchMock as unknown as typeof fetch,
      });

      expect(result).toEqual({
        status: 'found',
        longUrl: 'https://kv-cached.example.com',
        expiresAt: null,
        source: 'redis',
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0];
      expect(url).toBe('https://kv-redis.upstash.io');
      expect((init.headers as Record<string, string>)['Authorization']).toBe(
        'Bearer kv-secret-token',
      );
    });

    it('falls back to backend on Redis miss and backfills Redis with JSON payload', async () => {
      const expiresAt = new Date(Date.now() + 3600_000).toISOString();
      const fetchMock = vi
        .fn()
        // 1. Redis GET miss
        .mockResolvedValueOnce(new Response(JSON.stringify({ result: null }), { status: 200 }))
        // 2. Backend POST /long hit
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              shortUrl: 'LpjUs-zx',
              longUrl: 'https://origin.example.com',
              expiresAt,
            }),
            { status: 200 },
          ),
        )
        // 3. Redis SET backfill
        .mockResolvedValueOnce(new Response(JSON.stringify({ result: 'OK' }), { status: 200 }));

      const result = await resolveShortCode('LpjUs-zx', {
        apiBaseUrl: 'https://api.example.com',
        env: {
          UPSTASH_REDIS_REST_URL: 'https://redis.upstash.io',
          UPSTASH_REDIS_REST_TOKEN: 'secret-token',
        },
        fetchImpl: fetchMock as unknown as typeof fetch,
      });

      expect(result).toEqual({
        status: 'found',
        longUrl: 'https://origin.example.com',
        expiresAt,
        source: 'backend',
      });
      expect(fetchMock).toHaveBeenCalledTimes(3);
      const [, setInit] = fetchMock.mock.calls[2];
      const setCommand = JSON.parse(setInit.body as string);
      expect(setCommand[0]).toBe('SET');
      expect(setCommand[1]).toBe('short:LpjUs-zx');
      expect(JSON.parse(setCommand[2])).toEqual({
        longUrl: 'https://origin.example.com',
        expiresAt,
      });
    });

    it('returns expired status on backend 410 Gone', async () => {
      const fetch410 = vi.fn().mockResolvedValue(new Response('', { status: 410 }));
      expect(
        await resolveShortCode('LpjUs-zx', {
          apiBaseUrl: 'https://api.example.com',
          env: {},
          fetchImpl: fetch410 as unknown as typeof fetch,
        }),
      ).toEqual({
        status: 'expired',
        source: 'backend',
      });
    });

    it('returns null on backend 404 or unsafe redirect URL', async () => {
      const fetch404 = vi.fn().mockResolvedValue(new Response('', { status: 404 }));
      expect(
        await resolveShortCode('LpjUs-zx', {
          apiBaseUrl: 'https://api.example.com',
          env: {},
          fetchImpl: fetch404 as unknown as typeof fetch,
        }),
      ).toBeNull();

      const fetchUnsafe = vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ longUrl: 'javascript:alert(1)' }), { status: 200 }),
      );
      expect(
        await resolveShortCode('LpjUs-zx', {
          apiBaseUrl: 'https://api.example.com',
          env: {},
          fetchImpl: fetchUnsafe as unknown as typeof fetch,
        }),
      ).toBeNull();
    });
  });

  describe('cacheShortenedResponse', () => {
    it('writes extracted short code, long URL, and expiresAt JSON to Upstash Redis', async () => {
      const fetchMock = vi
        .fn()
        .mockResolvedValue(new Response(JSON.stringify({ result: 'OK' }), { status: 200 }));
      const expiresAt = new Date(Date.now() + 7200_000).toISOString();

      await cacheShortenedResponse(
        {
          shortUrl: 'https://precis-ui-ng.vercel.app/LpjUs-zx',
          longUrl: 'https://example.com',
          expiresAt,
        },
        {
          UPSTASH_REDIS_REST_URL: 'https://redis.upstash.io',
          UPSTASH_REDIS_REST_TOKEN: 'secret-token',
        },
        fetchMock as unknown as typeof fetch,
      );

      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [, init] = fetchMock.mock.calls[0];
      const command = JSON.parse(init.body as string);
      expect(command[0]).toBe('SET');
      expect(command[1]).toBe('short:LpjUs-zx');
      expect(JSON.parse(command[2])).toEqual({
        longUrl: 'https://example.com',
        expiresAt,
      });
      expect(command[3]).toBe('EX');
    });
  });
});
