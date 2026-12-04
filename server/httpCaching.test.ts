/**
 * HTTP caching and Cache-Control header regression tests across:
 * - Public API endpoints
 * - Authenticated API & session refresh endpoints (including Set-Cookie)
 * - Admin API endpoints & RBAC errors
 * - API 400 / 401 / 403 / 404 / 500 / 503 error responses
 * - Non-API Set-Cookie safeguard
 * - Static HTML, SPA fallback, content-hashed Vite assets, and unhashed public assets
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { NextFunction, Request, Response } from 'express';
import { createApiApp, type CreateApiAppOptions } from './app';
import { createAuthRouter } from './routes/auth';
import { requireRole, type AuthMiddlewareDependencies } from './middleware/auth';
import { asyncHandler } from './middleware/security';
import {
  isContentHashedViteAsset,
  mountStaticFrontend,
  resolveStaticCacheControl,
  STATIC_CACHE_HEADERS,
} from './staticFrontend';
import type { AppRole } from '../src/types/domain';

function assertApiNoStoreHeaders(res: globalThis.Response, contextLabel: string) {
  assert.equal(
    res.headers.get('cache-control'),
    'private, no-store',
    `${contextLabel}: expected Cache-Control: private, no-store`
  );
  assert.equal(
    res.headers.get('pragma'),
    'no-cache',
    `${contextLabel}: expected Pragma: no-cache`
  );
  assert.equal(
    res.headers.get('expires'),
    '0',
    `${contextLabel}: expected Expires: 0`
  );
  assert.equal(
    res.headers.get('cdn-cache-control'),
    'no-store',
    `${contextLabel}: expected CDN-Cache-Control: no-store`
  );
  assert.equal(
    res.headers.get('surrogate-control'),
    'no-store',
    `${contextLabel}: expected Surrogate-Control: no-store`
  );
  assert.equal(
    res.headers.get('etag'),
    null,
    `${contextLabel}: expected no ETag on API response`
  );

  const vary = (res.headers.get('vary') || '').toLowerCase();
  assert.ok(vary.includes('cookie'), `${contextLabel}: Vary should include Cookie (got ${vary})`);
  assert.ok(
    vary.includes('authorization'),
    `${contextLabel}: Vary should include Authorization (got ${vary})`
  );
}

async function withServer(
  options: CreateApiAppOptions & { staticDir?: string },
  fn: (baseUrl: string) => Promise<void>
) {
  const app = createApiApp(options);
  if (options.staticDir) {
    mountStaticFrontend(app, options.staticDir);
  }
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const baseUrl = `http://127.0.0.1:${address.port}`;
  try {
    await fn(baseUrl);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve()))
    );
  }
}

function makeFakeAuthMiddleware(role: AppRole = 'customer') {
  return (req: Request, _res: Response, next: NextFunction) => {
    req.auth = {
      userId: '11111111-1111-4111-8111-111111111111',
      publicUserId: '100000001',
      email: `${role}@example.com`,
      fullName: `Test ${role}`,
      phone: null,
      twoFactorEnabled: false,
      accountStatus: 'active',
      kycStatus: 'approved',
      preferredLanguage: 'English',
      referralCode: 'FD-TEST1234',
      createdAt: '2026-01-01T00:00:00.000Z',
      role,
      accessToken: 'fake-access-token',
    };
    next();
  };
}

test('Static path classifier distinguishes Vite hashed assets, HTML, and unhashed public assets', () => {
  assert.equal(isContentHashedViteAsset('/assets/index-D4x7_kL2.js'), true);
  assert.equal(isContentHashedViteAsset('/assets/style-9f8e7d6c.css'), true);
  assert.equal(isContentHashedViteAsset('/assets/aistudio/IMG_0131_bb270163.png'), false);
  assert.equal(isContentHashedViteAsset('/favicon.ico'), false);
  assert.equal(isContentHashedViteAsset('/index.html'), false);

  assert.equal(resolveStaticCacheControl('/index.html'), STATIC_CACHE_HEADERS.html);
  assert.equal(resolveStaticCacheControl('/assets/index-D4x7_kL2.js'), STATIC_CACHE_HEADERS.hashedAsset);
  assert.equal(
    resolveStaticCacheControl('/assets/aistudio/IMG_0131_bb270163.png'),
    STATIC_CACHE_HEADERS.unhashedPublicAsset
  );
  assert.equal(resolveStaticCacheControl('/favicon.ico'), STATIC_CACHE_HEADERS.unhashedPublicAsset);
});

test('Public API, error responses, and Set-Cookie auth responses always send private, no-store headers', async () => {
  const userId = '11111111-1111-4111-8111-111111111111';
  const sessionDeps: AuthMiddlewareDependencies = {
    hasDatabase: () => true,
    getSupabaseAdmin: () => ({
      auth: {
        getUser: async (jwt: string) =>
          jwt === 'refreshed-access-jwt'
            ? { data: { user: { id: userId } }, error: null }
            : { data: { user: null }, error: { message: 'expired' } },
        admin: { signOut: async () => ({}) },
      },
    }),
    getSupabaseAuth: () => ({
      auth: {
        refreshSession: async () => ({
          data: {
            session: {
              access_token: 'refreshed-access-jwt',
              refresh_token: 'refreshed-refresh-jwt',
              expires_in: 3600,
            },
          },
          error: null,
        }),
      },
    }),
    queryAccountStatus: async () => 'active',
    queryAuthenticatedProfile: async () => ({
      id: userId,
      public_user_id: '100000001',
      email: 'alice@example.com',
      full_name: 'Alice',
      phone: null,
      totp_enabled: false,
      account_status: 'active',
      kyc_status: 'not_submitted',
      preferred_language: 'English',
      referral_code: 'FD-ALICE01',
      created_at: '2026-01-01T00:00:00.000Z',
      role: 'customer',
    }),
  };

  const authRouter = createAuthRouter({
    sessionDeps,
    fetchBalancesForUser: async () => [
      {
        id: 'bal-1',
        userId,
        assetSymbol: 'USDT',
        available: 250,
        reserved: 0,
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    ],
    authService: {
      isBackendReady: () => true,
      signInWithPassword: async () => ({
        data: {
          session: {
            access_token: 'login-access-jwt',
            refresh_token: 'login-refresh-jwt',
            expires_in: 3600,
          },
          user: { id: userId, email_confirmed_at: '2026-01-01T00:00:00.000Z' },
        },
        error: null,
      }),
      fetchAccountSnapshot: async () => ({
        profile: {
          id: userId,
          publicUserId: '100000001',
          email: 'alice@example.com',
          fullName: 'Alice',
          phone: null,
          twoFactorEnabled: false,
          accountStatus: 'active',
          kycStatus: 'not_submitted',
          preferredLanguage: 'English',
          referralCode: 'FD-ALICE01',
          createdAt: '2026-01-01T00:00:00.000Z',
        },
        role: 'customer',
        balances: [],
      }),
      recordSecurityEvent: async () => undefined,
    },
  });

  await withServer(
    {
      isProduction: false,
      authRouter,
      checkHealth: async () => ({ databaseConnected: true, authReachable: true }),
      extraTestRouter: (app) => {
        app.get(
          '/api/test-boom',
          asyncHandler(async () => {
            throw new Error('forced failure');
          })
        );
        app.get('/non-api-with-cookie', (_req, res) => {
          res.setHeader('Cache-Control', 'public, max-age=86400');
          res.cookie('session_probe', '1', { httpOnly: true });
          res.send('ok');
        });
      },
    },
    async (baseUrl) => {
      // 1. Public health endpoint
      const healthRes = await fetch(`${baseUrl}/api/health`);
      assert.equal(healthRes.status, 200);
      assertApiNoStoreHeaders(healthRes, 'GET /api/health');

      // 2. Public market data endpoint (malformed pair -> 400 error)
      const marketBadRes = await fetch(`${baseUrl}/api/markets/%25/orderbook`);
      assert.equal(marketBadRes.status, 400);
      assertApiNoStoreHeaders(marketBadRes, 'GET /api/markets/%25/orderbook (400)');

      // 3. Session refresh endpoint emitting Set-Cookie
      const sessionRes = await fetch(`${baseUrl}/api/auth/session`, {
        headers: { cookie: 'sb_refresh_token=old-refresh-token' },
      });
      assert.equal(sessionRes.status, 200);
      const setCookies = sessionRes.headers.getSetCookie();
      assert.ok(
        setCookies.some((c) => c.startsWith('sb_access_token=refreshed-access-jwt')),
        'Session refresh should emit Set-Cookie'
      );
      assertApiNoStoreHeaders(sessionRes, 'GET /api/auth/session (refreshed Set-Cookie)');

      // 4. Login endpoint emitting Set-Cookie
      const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: baseUrl,
        },
        body: JSON.stringify({ identifier: 'alice@example.com', password: 'password123' }),
      });
      assert.equal(loginRes.status, 200);
      assert.ok(
        loginRes.headers.getSetCookie().some((c) => c.startsWith('sb_access_token=login-access-jwt'))
      );
      assertApiNoStoreHeaders(loginRes, 'POST /api/auth/login');

      // 5. Malformed JSON (400), Unauthenticated protected route (401), 404, 500, and 503
      const malformedJsonRes = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: baseUrl },
        body: '{invalid-json',
      });
      assert.equal(malformedJsonRes.status, 400);
      assertApiNoStoreHeaders(malformedJsonRes, 'POST /api/auth/login (400 malformed JSON)');

      const unauthMeRes = await fetch(`${baseUrl}/api/auth/me`);
      assert.equal(unauthMeRes.status, 401);
      assertApiNoStoreHeaders(unauthMeRes, 'GET /api/auth/me (401)');

      const unconfiguredDepositRes = await fetch(`${baseUrl}/api/deposits/address`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: baseUrl },
        body: '{}',
      });
      assert.equal(unconfiguredDepositRes.status, 503);
      assertApiNoStoreHeaders(unconfiguredDepositRes, 'POST /api/deposits/address (503 unconfigured)');

      const notFoundRes = await fetch(`${baseUrl}/api/does-not-exist`);
      assert.equal(notFoundRes.status, 404);
      assertApiNoStoreHeaders(notFoundRes, 'GET /api/does-not-exist (404)');

      const boomRes = await fetch(`${baseUrl}/api/test-boom`);
      assert.equal(boomRes.status, 500);
      assertApiNoStoreHeaders(boomRes, 'GET /api/test-boom (500)');

      // 6. Non-API response with Set-Cookie must never be cached
      const cookieRes = await fetch(`${baseUrl}/non-api-with-cookie`);
      assert.equal(cookieRes.status, 200);
      assertApiNoStoreHeaders(cookieRes, 'GET /non-api-with-cookie (Set-Cookie guard)');
    }
  );
});

test('Authenticated customer, admin API, and static frontend/SPA routes enforce exact caching policies without overriding /api/*', async () => {
  const tempDist = await fs.mkdtemp(path.join(os.tmpdir(), 'fordan-static-cache-'));
  try {
    await fs.mkdir(path.join(tempDist, 'assets', 'aistudio'), { recursive: true });
    await fs.writeFile(
      path.join(tempDist, 'index.html'),
      '<!doctype html><html><body><script type="module" src="/assets/index-Ab12Cd34.js"></script></body></html>',
      'utf8'
    );
    await fs.writeFile(
      path.join(tempDist, 'assets', 'index-Ab12Cd34.js'),
      'console.log("hashed-bundle");',
      'utf8'
    );
    await fs.writeFile(
      path.join(tempDist, 'assets', 'style-9f8e7d6c.css'),
      'body{margin:0}',
      'utf8'
    );
    await fs.writeFile(
      path.join(tempDist, 'assets', 'aistudio', 'IMG_0131_bb270163.png'),
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
    );
    await fs.writeFile(path.join(tempDist, 'favicon.ico'), Buffer.from([0, 0, 1, 0]));

    const mockPool = {
      connect: async () => ({
        query: async () => ({ rows: [], rowCount: 0 }),
        release: () => undefined,
      }),
    } as never;

    // Customer-authenticated server with static frontend mounted
    await withServer(
      {
        isProduction: true,
        appUrl: 'http://127.0.0.1',
        pool: mockPool,
        authMiddleware: makeFakeAuthMiddleware('customer'),
        staticDir: tempDist,
        checkHealth: async () => ({ databaseConnected: true, authReachable: true }),
        extraTestRouter: (app) => {
          app.get('/api/test-auth-data', makeFakeAuthMiddleware('customer'), (_req, res) => {
            res.json({ ok: true, data: { balances: [{ asset: 'BTC', available: 1.5 }] } });
          });
          app.get(
            '/api/test-admin-data',
            makeFakeAuthMiddleware('customer'),
            requireRole('super_admin'),
            (_req, res) => {
              res.json({ ok: true, data: [] });
            }
          );
          app.get(
            '/api/test-admin-allowed',
            makeFakeAuthMiddleware('super_admin'),
            requireRole('super_admin'),
            (_req, res) => {
              res.json({ ok: true, data: { kycSubmissions: [] } });
            }
          );
        },
      },
      async (baseUrl) => {
        // Authenticated customer API
        const custRes = await fetch(`${baseUrl}/api/test-auth-data`);
        assert.equal(custRes.status, 200);
        assertApiNoStoreHeaders(custRes, 'Authenticated customer API');

        // Authenticated 503 API endpoint
        const depAddrRes = await fetch(`${baseUrl}/api/deposits/address`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: baseUrl },
          body: '{}',
        });
        assert.equal(depAddrRes.status, 503);
        assertApiNoStoreHeaders(depAddrRes, 'POST /api/deposits/address (503)');

        // Customer blocked from admin route (403 FORBIDDEN)
        const forbiddenAdminRes = await fetch(`${baseUrl}/api/test-admin-data`);
        assert.equal(forbiddenAdminRes.status, 403);
        assertApiNoStoreHeaders(forbiddenAdminRes, 'Admin RBAC 403');

        // Admin allowed response
        const adminRes = await fetch(`${baseUrl}/api/test-admin-allowed`);
        assert.equal(adminRes.status, 200);
        assertApiNoStoreHeaders(adminRes, 'Admin API 200');

        // Ensure static middleware never catches /api/* unknown routes
        const api404 = await fetch(`${baseUrl}/api/unknown-route`);
        assert.equal(api404.status, 404);
        assertApiNoStoreHeaders(api404, 'GET /api/unknown-route (404 with static mounted)');
        const api404Json = (await api404.json()) as { code?: string };
        assert.equal(api404Json.code, 'NOT_FOUND');

        // HTML root & direct /index.html -> no-cache, must-revalidate (+ ETag for revalidation)
        for (const htmlPath of ['/', '/index.html', '/trade/BTC-USDT', '/admin/kyc']) {
          const htmlRes = await fetch(`${baseUrl}${htmlPath}`);
          assert.equal(htmlRes.status, 200, `Expected 200 for ${htmlPath}`);
          assert.equal(
            htmlRes.headers.get('cache-control'),
            'no-cache, must-revalidate',
            `Expected no-cache, must-revalidate for ${htmlPath}`
          );
          assert.ok(htmlRes.headers.get('etag'), `Expected ETag on ${htmlPath}`);
          assert.ok(htmlRes.headers.get('last-modified'), `Expected Last-Modified on ${htmlPath}`);
        }

        // Content-hashed Vite assets under /assets/* -> immutable 1 year
        for (const assetPath of ['/assets/index-Ab12Cd34.js', '/assets/style-9f8e7d6c.css']) {
          const assetRes = await fetch(`${baseUrl}${assetPath}`);
          assert.equal(assetRes.status, 200, `Expected 200 for ${assetPath}`);
          assert.equal(
            assetRes.headers.get('cache-control'),
            'public, max-age=31536000, immutable',
            `Expected immutable caching for ${assetPath}`
          );
        }

        // Unhashed public assets -> short public cache duration
        for (const publicPath of ['/assets/aistudio/IMG_0131_bb270163.png', '/favicon.ico']) {
          const pubRes = await fetch(`${baseUrl}${publicPath}`);
          assert.equal(pubRes.status, 200, `Expected 200 for ${publicPath}`);
          assert.equal(
            pubRes.headers.get('cache-control'),
            'public, max-age=3600',
            `Expected short public max-age for ${publicPath}`
          );
        }
      }
    );
  } finally {
    await fs.rm(tempDist, { recursive: true, force: true });
  }
});
