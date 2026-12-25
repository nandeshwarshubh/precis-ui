import {
  AngularNodeAppEngine,
  createNodeRequestHandler,
  isMainModule,
  writeResponseToNodeResponse,
} from '@angular/ssr/node';
import express from 'express';
import { join } from 'node:path';
import { environment } from './environments/environment';
import {
  buildRedirectCacheControl,
  cacheShortenedResponse,
  isValidShortCode,
  resolveShortCode,
} from './server-redirect';

const browserDistFolder = join(import.meta.dirname, '../browser');
const apiBaseUrl = (process.env['API_BASE_URL'] || environment.apiBaseUrl).replace(/\/+$/, '');

const app = express();
const angularApp = new AngularNodeAppEngine();

/**
 * Proxy POST /api/shorten to the backend and warm Upstash Redis (when configured).
 */
app.post('/api/shorten', express.json(), async (req, res) => {
  try {
    const upstream = await fetch(`${apiBaseUrl}/shorten`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(req.body ?? {}),
    });

    const text = await upstream.text();
    if (upstream.ok) {
      try {
        await cacheShortenedResponse(JSON.parse(text));
      } catch {
        // Non-fatal: still return the upstream response verbatim
      }
    }

    res
      .status(upstream.status)
      .type(upstream.headers.get('content-type') || 'application/json')
      .send(text);
  } catch {
    res.status(502).json({
      error: 'INTERNAL_SERVER_ERROR',
      message: 'Unable to reach the shortening service.',
      status: 502,
      timestamp: new Date().toISOString(),
    });
  }
});

/**
 * Serve static files from /browser
 */
app.use(
  express.static(browserDistFolder, {
    maxAge: '1y',
    index: false,
    redirect: false,
  }),
);

/**
 * Fast server-side HTTP 302 redirect for short codes, bypassing Angular SSR completely.
 */
app.get('/:shortCode', async (req, res, next) => {
  const shortCode = req.params.shortCode;
  if (!isValidShortCode(shortCode)) {
    next();
    return;
  }

  const resolved = await resolveShortCode(shortCode, { apiBaseUrl });
  if (resolved?.status === 'found') {
    res.setHeader('Cache-Control', buildRedirectCacheControl(resolved.expiresAt));
    res.redirect(302, resolved.longUrl);
    return;
  }

  res.setHeader('Cache-Control', 'no-store');
  res.redirect(302, resolved?.status === 'expired' ? '/?expired=1' : '/');
});

/**
 * Handle all other requests by rendering the Angular application.
 */
app.use((req, res, next) => {
  angularApp
    .handle(req)
    .then((response) =>
      response ? writeResponseToNodeResponse(response, res) : next(),
    )
    .catch(next);
});

/**
 * Start the server if this module is the main entry point, or it is ran via PM2.
 * The server listens on the port defined by the `PORT` environment variable, or defaults to 4000.
 */
if (isMainModule(import.meta.url) || process.env['pm_id']) {
  const port = process.env['PORT'] || 4000;
  app.listen(port, (error) => {
    if (error) {
      throw error;
    }

    console.log(`Node Express server listening on http://localhost:${port}`);
  });
}

/**
 * Request handler used by the Angular CLI (for dev-server and during build) or Firebase Cloud Functions.
 */
export const reqHandler = createNodeRequestHandler(app);
