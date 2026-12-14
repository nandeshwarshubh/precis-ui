import { DEFAULT_API_BASE_URL, writeToRedis } from './_redirect-core.js';

async function readJsonBody(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  if (typeof req.body === 'string') return JSON.parse(req.body);

  const chunks = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  return raw ? JSON.parse(raw) : {};
}

function extractShortCode(shortUrl) {
  if (typeof shortUrl !== 'string' || !shortUrl) return '';
  if (!shortUrl.includes('/') && !shortUrl.includes(':')) return shortUrl;
  try {
    return new URL(shortUrl).pathname.replace(/^\/+/, '');
  } catch {
    const parts = shortUrl.split('/');
    return parts[parts.length - 1] || '';
  }
}

export async function handleNodeShorten(req, res, { env = process.env, fetchImpl = fetch } = {}) {
  if (req.method !== 'POST') {
    res.writeHead(405, { Allow: 'POST' });
    return res.end();
  }

  let body;
  try {
    body = await readJsonBody(req);
  } catch {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    return res.end(
      JSON.stringify({
        error: 'VALIDATION_ERROR',
        message: 'Invalid JSON request body.',
        status: 400,
        timestamp: new Date().toISOString(),
      }),
    );
  }

  const apiBaseUrl = (env.API_BASE_URL || DEFAULT_API_BASE_URL).replace(/\/+$/, '');
  try {
    const upstream = await fetchImpl(`${apiBaseUrl}/shorten`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(body),
    });

    const text = await upstream.text();
    if (upstream.ok) {
      try {
        const data = JSON.parse(text);
        const code = extractShortCode(data?.shortUrl);
        if (code && data?.longUrl) {
          await writeToRedis(code, data.longUrl, {
            expiresAt: data.expiresAt ?? null,
            env,
            fetchImpl,
          });
        }
      } catch {
        // Non-fatal: still return the upstream response verbatim
      }
    }

    res.writeHead(upstream.status, {
      'Content-Type': upstream.headers.get('content-type') || 'application/json',
    });
    return res.end(text);
  } catch {
    res.writeHead(502, { 'Content-Type': 'application/json' });
    return res.end(
      JSON.stringify({
        error: 'INTERNAL_SERVER_ERROR',
        message: 'Unable to reach the shortening service.',
        status: 502,
        timestamp: new Date().toISOString(),
      }),
    );
  }
}

export default async (req, res) => handleNodeShorten(req, res);
