# Precis UI

Frontend and edge/server redirect layer for **Precis**, a fast URL shortener.

- **Live App:** [https://precis-ui-ng.vercel.app/](https://precis-ui-ng.vercel.app/)
- **Backend API (`precis-rest`):** [github.com/nandeshwarshubh/precis-rest](https://github.com/nandeshwarshubh/precis-rest)

---

## Overview & Key Features

- **Instant HTTP `302` Redirects (Zero SPA Overhead):** Short-code requests (`GET /<shortCode>`) are handled directly by a lightweight Vercel Serverless Function (`api/redirect.js`) with **Vercel Edge Network CDN caching** and **Upstash Redis**—completely bypassing Angular SSR, HTML, CSS, and JavaScript.
- **Multi-Layer Caching (CDN → Redis → Origin):**
  1. **Vercel Edge CDN** caches `302` responses via `Cache-Control` (`s-maxage=86400`, `stale-while-revalidate`, `stale-if-error`).
  2. **Upstash Redis (REST API)** serves sub-second cache hits (`short:<shortCode>`) without waking the Render free-tier backend.
  3. **Origin Backend (`precis-rest`)** is only called on cache misses and automatically backfills Redis.
- **Write-Through Cache Warming:** In production, `POST /api/shorten` proxies to the backend and immediately writes the newly created `short:<shortCode>` mapping to Upstash Redis so the very first click is already cached.
- **Custom Aliases & Conflict Recovery:** Supports optional 3–8 character custom aliases (`[a-zA-Z0-9_-]`) and renders backend-verified, available 3–8 character alias suggestions returned in `409 ALIAS_ALREADY_EXISTS` responses.
- **Expiration-Aware TTLs:** Respects `expiresAt` from the backend when setting both Redis `EX` TTLs and HTTP `Cache-Control` headers.
- **Security Hardening:**
  - Strict short-code validation (`^[a-zA-Z0-9_-]{3,8}$`, reserving `api`).
  - Protocol allowlist (`http:` and `https:` only) on all redirect targets to block `javascript:`, `data:`, and protocol-relative open redirects.
  - Angular SSR `allowedHosts` protection in `angular.json`.
- **Zero Extra Redis SDK Dependencies:** Communicates with Upstash Redis over standard HTTPS `fetch`, keeping cold starts and bundle sizes minimal.
- **Modern Angular UI:** Built with Angular 22 standalone components, Signals, Angular SSR (`@angular/ssr`), `$localize` i18n message catalog, and Tailwind CSS v4 (light & dark mode).

---

## Tech Stack

| Layer | Technology |
| --- | --- |
| Frontend & SSR | Angular `^22.1` / `^22.3`, `@angular/ssr`, RxJS `^7.8`, Express `^5.3` |
| Styling | Tailwind CSS `^4.3`, PostCSS |
| Hosting & Serverless | Vercel (Serverless Functions + Edge Network CDN) |
| Cache | Upstash Redis (HTTPS REST API via Vercel Storage / Marketplace) |
| Testing | Vitest `^5.1`, `jsdom` |
| Language & Build | TypeScript `^6.0`, `@angular/build` (`application` builder), `npm@11.7.0` |

---

## Architecture & Request Flows

### 1. Redirect Flow (`GET /<shortCode>`)

```text
Client: GET /<shortCode>
   │
   ▼
Vercel Edge Network (CDN)
   ├── HIT  ──► Immediate 302 Found (Location: <longUrl>)
   └── MISS
        │
        ▼  vercel.json rewrite: /((?!api$)[a-zA-Z0-9_-]{3,8}) -> /api/redirect?code=$1
api/redirect.js (handleNodeRedirect in api/_redirect-core.js)
   │
   ├── 1. Validate short code (3–8 chars, [a-zA-Z0-9_-], not "api")
   ├── 2. Read Upstash Redis: POST ["GET", "short:<shortCode>"] (1.5s timeout)
   │      └── HIT (safe http/https URL) ──► 302 Found + Cache-Control
   ├── 3. Fallback to Backend: POST <API_BASE_URL>/long (25s timeout)
   │      ├── 200 + safe URL ──► Backfill Redis (SET ... EX <ttl>) ──► 302 Found + Cache-Control
   │      └── 404 / error / unsafe URL ──► 302 Found -> "/" (Cache-Control: no-store)
```

### 2. Shorten Flow (`POST /api/shorten`)

```text
Browser (HomeComponent -> UrlShortenerService)
   │  POST /api/shorten  { longUrl, customAlias? }
   ▼
api/shorten.js (or Express POST /api/shorten in src/server.ts locally)
   │
   ├── 1. Forward request to <API_BASE_URL>/shorten
   ├── 2. On 2xx response, extract shortCode and warm Upstash Redis:
   │      POST ["SET", "short:<shortCode>", "<longUrl>", "EX", "<ttl>"]
   │      (non-fatal: Redis errors never fail the shorten response)
   └── 3. Return upstream status, Content-Type, and JSON body verbatim
```

### 3. Angular App & SSR Routes

- `/` is **prerendered** (`RenderMode.Prerender` in `src/app/app.routes.server.ts`).
- `/:shortCode` uses `RenderMode.Client` strictly as a browser fallback (`RedirectComponent`) if a short code is ever navigated to client-side; server/Vercel routes intercept valid short codes first at three layers (`api/redirect.js`, `api/index.js`, and `src/server.ts`).
- All other routes fall through `vercel.json`'s `/(.*)` rewrite to `api/index.js`, which lazily imports the compiled Angular SSR handler (`dist/precis-ui/server/server.mjs`).

### Caching & TTL Policy

| Scenario | Redis Key & TTL | HTTP `Cache-Control` Header |
| --- | --- | --- |
| Non-expiring link (`expiresAt: null`) | `short:<shortCode>`, `EX 604800` (7 days) | `public, max-age=300, s-maxage=86400, stale-while-revalidate=604800, stale-if-error=604800` |
| Expiring link (`expiresAt` in future) | `short:<shortCode>`, `EX <remainingSeconds>` | `public, max-age=min(300, remaining), s-maxage=min(86400, remaining)` |
| Expired or missing link | Not written | `no-store` (redirects to `/`) |

- **Timeouts:** Redis REST calls time out after `1500ms`; backend `/long` calls time out after `25000ms` (accommodating Render free-tier cold starts).
- **Graceful Degradation:** If Redis env vars are unset or Redis is unreachable, reads return `null` and writes are skipped without breaking shortening or redirects.

---

## Project Structure

```text
precis-ui/
├── api/                              # Vercel Serverless Functions (server-side only)
│   ├── _redirect-core.js             # Shared validation, Upstash REST client, TTL/Cache-Control, 302 handler
│   ├── redirect.js                   # GET/HEAD /api/redirect -> fast 302 redirect endpoint
│   ├── shorten.js                    # POST /api/shorten -> backend proxy + Redis cache warmer
│   └── index.js                      # Catch-all Vercel entry -> short-code fast path or Angular SSR handler
├── src/
│   ├── server.ts                     # Express SSR server (local/Node) with /api/shorten & /:shortCode handlers
│   ├── server-redirect.ts            # TypeScript redirect & Upstash Redis helpers used by src/server.ts
│   ├── server-redirect.spec.ts       # Unit tests for validation, Cache-Control, Redis hit/miss/KV fallback
│   ├── environments/
│   │   ├── environment.ts            # Development config (localhost:8080 backend, direct /shorten)
│   │   └── environment.prod.ts       # Production config (Render backend, /api/shorten proxy)
│   └── app/
│       ├── app.routes.ts             # Client routes ("" -> HomeComponent, ":shortCode" -> RedirectComponent)
│       ├── app.routes.server.ts      # SSR render modes (Prerender / Client / Server)
│       ├── home/                     # Landing, success, error, and alias-conflict UI states
│       ├── redirect/                 # Client-side fallback redirect component
│       ├── services/                 # UrlShortenerService (HTTP client + error mapping)
│       ├── models/                   # API DTO interfaces & UrlUtils.extractShortCode
│       └── i18n/                     # Centralized $localize message catalog
├── angular.json                      # Angular application + SSR build config & allowedHosts
├── vercel.json                       # Vercel rewrites & api/index.js includeFiles bundling
└── package.json                      # Scripts & dependencies
```

---

## Environment Variables & Configuration

All environment variables below are read **exclusively on the server** (`api/` and `src/server*.ts`) and are never bundled into the browser app.

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `UPSTASH_REDIS_REST_URL` | Optional* | — | Upstash Redis REST endpoint URL (takes precedence over `KV_REST_API_URL`) |
| `UPSTASH_REDIS_REST_TOKEN` | Optional* | — | Upstash Redis REST read/write token (takes precedence over `KV_REST_API_TOKEN`) |
| `KV_REST_API_URL` | Optional* | — | Vercel Storage / Marketplace Upstash Redis REST URL (automatic fallback) |
| `KV_REST_API_TOKEN` | Optional* | — | Vercel Storage / Marketplace Upstash Redis REST token (automatic fallback) |
| `API_BASE_URL` | Optional | `https://precis-rest.onrender.com/app/rest` (Vercel) / `environment.apiBaseUrl` (Node SSR) | Upstream `precis-rest` base URL |
| `PORT` | Optional | `4000` | Port for the local Express SSR server (`npm run serve:ssr:precis-ui`) |

*\*Redis caching is enabled automatically when either (`UPSTASH_REDIS_REST_URL` + `UPSTASH_REDIS_REST_TOKEN`) or (`KV_REST_API_URL` + `KV_REST_API_TOKEN`) is present. When neither pair is set, the app falls back directly to the backend API.*

> **Note:** Vercel Marketplace Upstash integrations also create `KV_REST_API_READ_ONLY_TOKEN`, `KV_URL`, and `REDIS_URL`. Those are not needed here because `KV_REST_API_TOKEN` covers both `GET` and `SET` over HTTPS REST.

### Frontend Environment Files

- **`src/environments/environment.ts` (Development):** Calls `http://localhost:8080/app/rest/shorten` directly (`ng serve`).
- **`src/environments/environment.prod.ts` (Production):** Calls `/api/shorten` so Vercel / Express warms Upstash Redis on every shorten request.

---

## Local Development & Testing

### Prerequisites

- Node.js (LTS) and `npm`
- Optional: local `precis-rest` backend running on `http://localhost:8080` for `ng serve`

### Install Dependencies

```bash
npm install
```

### Run Angular Dev Server

```bash
npm start
```

Opens at `http://localhost:4200/` and talks to `http://localhost:8080/app/rest`.

### Run Full Production SSR Locally (with Redis)

To exercise `/api/shorten`, server-side `302` redirects, and Upstash Redis locally, run the compiled SSR server (`http://localhost:4000`):

**PowerShell (Windows):**
```powershell
$env:KV_REST_API_URL="https://<your-db>.upstash.io"
$env:KV_REST_API_TOKEN="<your-token>"
# Optional: $env:API_BASE_URL="http://localhost:8080/app/rest"
npm run serve:prod
```

**Bash / macOS / Linux:**
```bash
KV_REST_API_URL="https://<your-db>.upstash.io" \
KV_REST_API_TOKEN="<your-token>" \
npm run serve:prod
```

### NPM Scripts

| Script | Description |
| --- | --- |
| `npm start` | Start Angular development server (`ng serve`) |
| `npm run build` | Production browser + SSR build (`ng build --configuration production`) |
| `npm run watch` | Development build in watch mode |
| `npm test` | Run Vitest unit tests (`ng test`) |
| `npm run serve:ssr:precis-ui` | Start compiled Node Express SSR server (`dist/precis-ui/server/server.mjs`) |
| `npm run serve:prod` | Build for production and start the SSR server |

### Unit Tests

Run once (CI / non-watch mode):

```bash
npx ng test --watch=false
```

Test coverage includes:
- **`src/server-redirect.spec.ts`**: Short-code validation, safe `http:`/`https:` URL filtering, `Cache-Control` calculation (default, expiring, expired), Redis cache hit, Redis miss + backend fallback + backfill, `KV_REST_API_*` fallback support, unsafe/404 handling, and `cacheShortenedResponse` writes.
- **`src/app/home/home.component.spec.ts`**: Conflict (`409 ALIAS_ALREADY_EXISTS`) handling, rendering and defensive filtering of backend-verified `suggestions`, applying a clicked suggestion to `alias`, and hiding the suggestions row when none are returned.
- **`src/app/app.spec.ts`**: Root `App` component creation and `<router-outlet>` rendering.

---

## Deployment on Vercel

### How Vercel Routing Works (`vercel.json`)

Vercel evaluates routes in this order:
1. Static files
2. Serverless Functions in `api/` (`/api/redirect`, `/api/shorten`, `/api/index`)
3. `rewrites` in `vercel.json`:
   - `"/((?!api$)[a-zA-Z0-9_-]{3,8})"` → `"/api/redirect?code=$1"` (fast server-side `302` redirect)
   - `"/(.*)"` → `"/api"` (`api/index.js`, bundled with `dist/precis-ui/**` via `functions["api/index.js"].includeFiles`)

### Enabling Upstash Redis on Vercel

**Option A — Vercel Storage / Marketplace (Recommended)**
1. Open the project in the **Vercel Dashboard** → **Storage** tab.
2. Click **Create Database** → select **Upstash (Upstash for Redis)** and connect it to the project (Production / Preview / Development).
3. Vercel automatically injects `KV_REST_API_URL` and `KV_REST_API_TOKEN` into **Settings → Environment Variables**, which `api/_redirect-core.js` and `src/server-redirect.ts` pick up automatically.
4. **Redeploy** the project so serverless functions load the new environment variables.

**Option B — Existing Upstash Account**
1. Copy the **REST URL** and **REST Token** from [console.upstash.com](https://console.upstash.com/).
2. Add `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN` in **Vercel → Settings → Environment Variables**.
3. **Redeploy** the project.

### Changing the Vercel Production Branch

1. Open the project in the **Vercel Dashboard**.
2. Go to **Settings → Environments → Production → Branch Tracking** *(or **Settings → Git → Production Branch** on older layouts)*.
3. Set the desired production branch (e.g., `develop` or `master`) and click **Save**.
4. Push a new commit to that branch—or manually **Redeploy** / **Promote to Production** from the **Deployments** tab—to make it live.

### Verifying Redirects & Caching in Production

1. **Create a short URL** at `https://precis-ui-ng.vercel.app/` and confirm `short:<shortCode>` appears in the **Upstash Data Browser**.
2. **Inspect HTTP headers** (run twice to verify Vercel Edge CDN caching):
   ```bash
   curl -I https://precis-ui-ng.vercel.app/<shortCode>
   ```
   Expected response:
   - `HTTP/2 302` (or `HTTP/1.1 302 Found`)
   - `Location: <your-long-url>`
   - `Cache-Control: public, max-age=300, s-maxage=86400, stale-while-revalidate=604800, stale-if-error=604800`
   - `X-Vercel-Cache: HIT` on repeat requests from the same edge region
   - No HTML/CSS/JS downloaded and no `X-Powered-By: Express` header

---

## Backend API Contract (`precis-rest`)

| Endpoint | Used By | Request Body | Response Fields |
| --- | --- | --- | --- |
| `POST /shorten` | `api/shorten.js`, `src/server.ts`, dev `UrlShortenerService` | `{ longUrl: string, customAlias?: string }` | `{ shortUrl, longUrl, createdAt, expiresAt }` |
| `POST /long` | `api/_redirect-core.js`, `src/server-redirect.ts`, fallback `RedirectComponent` | `{ shortUrl: string }` | `{ shortUrl, longUrl, createdAt, expiresAt }` |

Handled error codes (`ApiErrorResponse`): `VALIDATION_ERROR` (`400`), `NOT_FOUND` (`404`), `ALIAS_ALREADY_EXISTS` (`409`, includes optional DB-verified `suggestions: string[]` of 3–8 character available aliases), `INTERNAL_SERVER_ERROR` (`500`).

