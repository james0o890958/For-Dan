/**
 * Automated tests for:
 * - Hostname separation (zoomex-one.com vs admin.zoomex-one.com vs preview)
 * - Host-only cookie isolation (Option A: no Domain attribute, HttpOnly, SameSite=Lax, Secure on HTTPS)
 * - Admin login vs regular-user 403 rejection and disabled registration on admin host
 * - Admin API rejection on main customer hostname
 * - Equal full permissions across all 4 admin roles (super_admin, finance_admin, operations_admin, compliance_admin)
 * - Dual-origin CSRF allowlisting and cross-hostname CSRF blocking
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { NextFunction, Request, Response } from 'express';
import type { Pool } from 'pg';
import { createApiApp, type CreateApiAppOptions } from './app';
import { createAuthRouterWithLimiters } from './routes/auth';
import {
  ADMIN_ROLES,
  createRequireAuth,
  isAdminRole,
  type AuthMiddlewareDependencies,
  type ProfileAuthRow,
} from './middleware/auth';
import { classifyHostname, normalizeHostname } from './hostname';
import type { AppRole } from '../src/types/domain';

async function withServer(options: CreateApiAppOptions, fn: (baseUrl: string) => Promise<void>) {
  const app = createApiApp(options);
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

function makeFakeAuth(role: AppRole, userId = '11111111-1111-4111-8111-111111111111') {
  return (req: Request, _res: Response, next: NextFunction) => {
    req.auth = {
      userId,
      publicUserId: '100000001',
      email: `${role}@zoomex-one.com`,
      fullName: `Test ${role}`,
      phone: null,
      twoFactorEnabled: false,
      accountStatus: 'active',
      kycStatus: 'approved',
      preferredLanguage: 'English',
      referralCode: 'FD-TEST01',
      createdAt: '2026-01-01T00:00:00.000Z',
      role,
      accessToken: `jwt-${role}`,
    };
    next();
  };
}

function makeSessionDepsForRole(role: AppRole, userId: string): AuthMiddlewareDependencies {
  const row: ProfileAuthRow = {
    id: userId,
    public_user_id: '100000001',
    email: `${role}@zoomex-one.com`,
    full_name: `User ${role}`,
    phone: null,
    totp_enabled: false,
    account_status: 'active',
    kyc_status: 'approved',
    preferred_language: 'English',
    referral_code: 'FD-TEST01',
    created_at: '2026-01-01T00:00:00.000Z',
    role,
  };
  return {
    hasDatabase: () => true,
    getSupabaseAdmin: () => ({
      auth: {
        getUser: async (jwt: string) =>
          jwt === 'valid-access' || jwt === 'refreshed-access'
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
              access_token: 'refreshed-access',
              refresh_token: 'refreshed-refresh',
              expires_in: 3600,
            },
          },
          error: null,
        }),
      },
    }),
    queryAccountStatus: async () => 'active',
    queryAuthenticatedProfile: async () => row,
  };
}

test('Server hostname normalization and classification distinguish main, admin, and preview domains', () => {
  assert.equal(normalizeHostname('Zoomex-One.COM:8080.'), 'zoomex-one.com');
  assert.equal(classifyHostname('zoomex-one.com'), 'main');
  assert.equal(classifyHostname('www.zoomex-one.com'), 'main');
  assert.equal(classifyHostname('admin.zoomex-one.com'), 'admin');
  assert.equal(classifyHostname('localhost'), 'preview');
  assert.equal(classifyHostname('fordan-prod.up.railway.app'), 'preview');
});

test('isAdminRole recognizes all four admin roles and rejects customer/null', () => {
  for (const role of ADMIN_ROLES) {
    assert.equal(isAdminRole(role), true);
  }
  assert.equal(isAdminRole('customer'), false);
  assert.equal(isAdminRole(null), false);
});

test('Hostname enforcement: login, register, host-only cookies, /api/admin guard, and logout', async () => {
  const usersByEmail: Record<string, { id: string; role: AppRole }> = {
    'customer@zoomex-one.com': { id: '11111111-1111-4111-8111-111111111111', role: 'customer' },
    'super@zoomex-one.com': { id: '22222222-2222-4222-8222-222222222222', role: 'super_admin' },
    'finance@zoomex-one.com': { id: '33333333-3333-4333-8333-333333333333', role: 'finance_admin' },
    'ops@zoomex-one.com': { id: '44444444-4444-4444-8444-444444444444', role: 'operations_admin' },
    'compliance@zoomex-one.com': { id: '55555555-5555-4555-8555-555555555555', role: 'compliance_admin' },
  };
  const signOutCalls: Array<{ jwt: string; scope?: string }> = [];

  const { router: authRouter } = createAuthRouterWithLimiters({
    rateLimits: { loginMax: 50, registerMax: 50 },
    authService: {
      isBackendReady: () => true,
      signInWithPassword: async ({ email }) => {
        const found = usersByEmail[email];
        if (!found) {
          return { data: { session: null, user: null }, error: { message: 'Invalid login' } };
        }
        return {
          data: {
            session: {
              access_token: `access-${found.role}`,
              refresh_token: `refresh-${found.role}`,
              expires_in: 3600,
            },
            user: { id: found.id, email_confirmed_at: '2026-01-01T00:00:00.000Z' },
          },
          error: null,
        };
      },
      signOut: async (jwt, scope) => {
        signOutCalls.push({ jwt, scope });
        return {};
      },
      fetchAccountSnapshot: async (userId) => {
        const entry = Object.entries(usersByEmail).find(([, v]) => v.id === userId);
        if (!entry) return null;
        return {
          profile: {
            id: userId,
            publicUserId: '100000001',
            email: entry[0],
            fullName: `Name ${entry[1].role}`,
            phone: null,
            twoFactorEnabled: false,
            accountStatus: 'active',
            kycStatus: 'approved',
            preferredLanguage: 'English',
            referralCode: 'FD-TEST01',
            createdAt: '2026-01-01T00:00:00.000Z',
          },
          role: entry[1].role,
          balances: [],
        };
      },
      recordSecurityEvent: async () => undefined,
    },
  });

  await withServer(
    {
      isProduction: true,
      appUrl: 'https://zoomex-one.com',
      trustedProxyHops: 1,
      authRouter,
      authMiddleware: makeFakeAuth('super_admin'),
    },
    async (baseUrl) => {
      // 1. Registration disabled on admin.zoomex-one.com
      const adminRegRes = await fetch(`${baseUrl}/api/auth/register`, {
        method: 'POST',
        headers: {
          'x-forwarded-host': 'admin.zoomex-one.com',
          'x-forwarded-proto': 'https',
          origin: 'https://admin.zoomex-one.com',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          fullName: 'New User',
          email: 'new@zoomex-one.com',
          password: 'Password123!',
        }),
      });
      assert.equal(adminRegRes.status, 403);
      assert.equal(((await adminRegRes.json()) as { code: string }).code, 'REGISTRATION_DISABLED_ON_ADMIN_HOST');

      // 2. Ordinary customer login rejected with 403 on admin.zoomex-one.com and sets no active cookies
      const custOnAdminRes = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: {
          'x-forwarded-host': 'admin.zoomex-one.com',
          'x-forwarded-proto': 'https',
          origin: 'https://admin.zoomex-one.com',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ identifier: 'customer@zoomex-one.com', password: 'Password123!' }),
      });
      assert.equal(custOnAdminRes.status, 403);
      assert.equal(((await custOnAdminRes.json()) as { code: string }).code, 'ADMIN_ACCESS_REQUIRED');
      const custAdminCookies = custOnAdminRes.headers.getSetCookie();
      assert.ok(!custAdminCookies.some((c) => c.includes('access-customer')));
      assert.ok(signOutCalls.some((c) => c.jwt === 'access-customer' && c.scope === 'local'));

      // 3. All 4 admin roles succeed on admin.zoomex-one.com with strictly host-only cookies (NO Domain=)
      for (const email of [
        'super@zoomex-one.com',
        'finance@zoomex-one.com',
        'ops@zoomex-one.com',
        'compliance@zoomex-one.com',
      ]) {
        const res = await fetch(`${baseUrl}/api/auth/login`, {
          method: 'POST',
          headers: {
            'x-forwarded-host': 'admin.zoomex-one.com',
            'x-forwarded-proto': 'https',
            origin: 'https://admin.zoomex-one.com',
            'content-type': 'application/json',
          },
          body: JSON.stringify({ identifier: email, password: 'Password123!' }),
        });
        assert.equal(res.status, 200, `${email} should log in on admin subdomain`);
        const setCookies = res.headers.getSetCookie();
        const accessCookie = setCookies.find((c) => c.startsWith('sb_access_token='));
        const refreshCookie = setCookies.find((c) => c.startsWith('sb_refresh_token='));
        assert.ok(accessCookie && refreshCookie);
        assert.equal(/;\s*domain=/i.test(accessCookie), false, 'Cookie must be host-only (no Domain)');
        assert.equal(/;\s*domain=/i.test(refreshCookie), false, 'Refresh cookie must be host-only (no Domain)');
        assert.match(accessCookie, /HttpOnly/i);
        assert.match(accessCookie, /SameSite=Lax/i);
        assert.match(accessCookie, /Secure/i);
      }

      // 4. Customer login succeeds on zoomex-one.com with strictly host-only cookies
      const custMainRes = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: {
          'x-forwarded-host': 'zoomex-one.com',
          'x-forwarded-proto': 'https',
          origin: 'https://zoomex-one.com',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ identifier: 'customer@zoomex-one.com', password: 'Password123!' }),
      });
      assert.equal(custMainRes.status, 200);
      const custMainCookies = custMainRes.headers.getSetCookie();
      assert.ok(custMainCookies.some((c) => c.startsWith('sb_access_token=access-customer')));
      assert.equal(custMainCookies.some((c) => /;\s*domain=/i.test(c)), false);

      // 5. Admin login on zoomex-one.com does NOT issue customer-domain cookies and redirects to admin domain
      const adminOnMainRes = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: {
          'x-forwarded-host': 'zoomex-one.com',
          'x-forwarded-proto': 'https',
          origin: 'https://zoomex-one.com',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ identifier: 'ops@zoomex-one.com', password: 'Password123!' }),
      });
      assert.equal(adminOnMainRes.status, 403);
      const adminMainBody = (await adminOnMainRes.json()) as { code: string; redirectUrl?: string };
      assert.equal(adminMainBody.code, 'ADMIN_HOST_REDIRECT');
      assert.equal(adminMainBody.redirectUrl, 'https://admin.zoomex-one.com/login');
      const adminMainCookies = adminOnMainRes.headers.getSetCookie();
      assert.ok(!adminMainCookies.some((c) => c.includes('access-operations_admin')));
      assert.ok(signOutCalls.some((c) => c.jwt === 'access-operations_admin' && c.scope === 'local'));

      // 6. /api/admin/* requests through main hostname zoomex-one.com are rejected with 403
      for (const path of [
        '/api/admin/bootstrap',
        '/api/admin/customers',
        '/api/admin/security/events',
        '/api/admin/roles/11111111-1111-4111-8111-111111111111',
      ]) {
        const res = await fetch(`${baseUrl}${path}`, {
          headers: {
            'x-forwarded-host': 'zoomex-one.com',
            'x-forwarded-proto': 'https',
          },
        });
        assert.equal(res.status, 403, `${path} must return 403 on zoomex-one.com`);
        assert.equal(((await res.json()) as { code: string }).code, 'ADMIN_HOST_REQUIRED');
      }

      // 7. Cross-hostname CSRF is rejected (zoomex-one.com origin targeting admin.zoomex-one.com and vice versa)
      const crossAdminRes = await fetch(`${baseUrl}/api/auth/logout`, {
        method: 'POST',
        headers: {
          'x-forwarded-host': 'admin.zoomex-one.com',
          'x-forwarded-proto': 'https',
          origin: 'https://zoomex-one.com',
        },
      });
      assert.equal(crossAdminRes.status, 403);
      assert.equal(((await crossAdminRes.json()) as { code: string }).code, 'CSRF_VALIDATION_FAILED');

      const crossMainRes = await fetch(`${baseUrl}/api/auth/logout`, {
        method: 'POST',
        headers: {
          'x-forwarded-host': 'zoomex-one.com',
          'x-forwarded-proto': 'https',
          origin: 'https://admin.zoomex-one.com',
        },
      });
      assert.equal(crossMainRes.status, 403);
      assert.equal(((await crossMainRes.json()) as { code: string }).code, 'CSRF_VALIDATION_FAILED');

      // 8. Same-origin logout succeeds on both domains and clears host-only cookies
      for (const host of ['zoomex-one.com', 'admin.zoomex-one.com']) {
        const logoutRes = await fetch(`${baseUrl}/api/auth/logout`, {
          method: 'POST',
          headers: {
            'x-forwarded-host': host,
            'x-forwarded-proto': 'https',
            origin: `https://${host}`,
          },
        });
        assert.equal(logoutRes.status, 200);
        const cleared = logoutRes.headers.getSetCookie();
        assert.ok(cleared.some((c) => c.startsWith('sb_access_token=;')));
        assert.equal(cleared.some((c) => /;\s*domain=/i.test(c)), false);
      }
    }
  );
});

test('Session endpoint and requireAuth enforce host-role isolation and unauthenticated 401 on admin host', async () => {
  const customerDeps = makeSessionDepsForRole('customer', '11111111-1111-4111-8111-111111111111');
  const adminDeps = makeSessionDepsForRole('compliance_admin', '55555555-5555-4555-8555-555555555555');

  const { router: customerSessionRouter } = createAuthRouterWithLimiters({
    sessionDeps: customerDeps,
    fetchBalancesForUser: async () => [],
  });
  const { router: adminSessionRouter } = createAuthRouterWithLimiters({
    sessionDeps: adminDeps,
    fetchBalancesForUser: async () => [],
  });

  // Unauthenticated admin host check
  await withServer(
    {
      isProduction: true,
      appUrl: 'https://zoomex-one.com',
      trustedProxyHops: 1,
      authRouter: adminSessionRouter,
      authMiddleware: createRequireAuth(adminDeps),
    },
    async (baseUrl) => {
      const unauthSession = await fetch(`${baseUrl}/api/auth/session`, {
        headers: { 'x-forwarded-host': 'admin.zoomex-one.com', 'x-forwarded-proto': 'https' },
      });
      assert.equal(unauthSession.status, 200);
      const sessJson = (await unauthSession.json()) as { authenticated: boolean; data: unknown };
      assert.equal(sessJson.authenticated, false);
      assert.equal(sessJson.data, null);

      const unauthAdminApi = await fetch(`${baseUrl}/api/admin/bootstrap`, {
        headers: { 'x-forwarded-host': 'admin.zoomex-one.com', 'x-forwarded-proto': 'https' },
      });
      assert.equal(unauthAdminApi.status, 401);
    }
  );

  // Customer refresh cookie sent to admin.zoomex-one.com must NOT emit new cookies and must fail closed
  await withServer(
    {
      isProduction: true,
      appUrl: 'https://zoomex-one.com',
      trustedProxyHops: 1,
      authRouter: customerSessionRouter,
      extraTestRouter: (app) => {
        app.get('/api/test-auth', createRequireAuth(customerDeps), (_req, res) => {
          res.json({ ok: true });
        });
      },
    },
    async (baseUrl) => {
      const sessRes = await fetch(`${baseUrl}/api/auth/session`, {
        headers: {
          'x-forwarded-host': 'admin.zoomex-one.com',
          'x-forwarded-proto': 'https',
          cookie: 'sb_refresh_token=cust-refresh',
        },
      });
      assert.equal(sessRes.status, 200);
      const body = (await sessRes.json()) as { authenticated: boolean; code?: string };
      assert.equal(body.authenticated, false);
      assert.equal(body.code, 'ADMIN_ACCESS_REQUIRED');
      assert.ok(!sessRes.headers.getSetCookie().some((c) => c.includes('refreshed-access')));

      const protectedRes = await fetch(`${baseUrl}/api/test-auth`, {
        headers: {
          'x-forwarded-host': 'admin.zoomex-one.com',
          'x-forwarded-proto': 'https',
          cookie: 'sb_refresh_token=cust-refresh',
        },
      });
      assert.equal(protectedRes.status, 403);
      assert.equal(((await protectedRes.json()) as { code: string }).code, 'ADMIN_ACCESS_REQUIRED');
    }
  );

  // Admin refresh cookie sent to zoomex-one.com must NOT issue customer cookies and signals redirectUrl
  await withServer(
    {
      isProduction: true,
      appUrl: 'https://zoomex-one.com',
      trustedProxyHops: 1,
      authRouter: adminSessionRouter,
    },
    async (baseUrl) => {
      const sessRes = await fetch(`${baseUrl}/api/auth/session`, {
        headers: {
          'x-forwarded-host': 'zoomex-one.com',
          'x-forwarded-proto': 'https',
          cookie: 'sb_refresh_token=adm-refresh',
        },
      });
      assert.equal(sessRes.status, 200);
      const body = (await sessRes.json()) as {
        authenticated: boolean;
        code?: string;
        redirectUrl?: string;
      };
      assert.equal(body.authenticated, false);
      assert.equal(body.code, 'ADMIN_HOST_REDIRECT');
      assert.equal(body.redirectUrl, 'https://admin.zoomex-one.com/login');
      assert.ok(!sessRes.headers.getSetCookie().some((c) => c.includes('refreshed-access')));
    }
  );
});

test('All four admin roles share identical full backend permissions while customer is rejected with 403', async () => {
  const targetUserId = '99999999-9999-4999-8999-999999999999';
  const mockPool = {
    connect: async () => ({
      query: async (sql: string) => {
        if (
          sql.includes('pg_advisory_xact_lock') ||
          sql.includes('payment_idempotency_records')
        ) {
          return { rows: [], rowCount: 0 };
        }
        if (sql.includes('FROM public.profiles WHERE id = $1 LIMIT 1')) {
          return { rows: [{ public_user_id: '555666777', email: 'target@zoomex-one.com' }], rowCount: 1 };
        }
        if (sql.includes('INSERT INTO public.user_roles')) {
          return {
            rows: [
              {
                id: 'role-row-1',
                user_id: targetUserId,
                role: 'operations_admin',
                assigned_by: '11111111-1111-4111-8111-111111111111',
                created_at: '2026-01-01T00:00:00.000Z',
              },
            ],
            rowCount: 1,
          };
        }
        if (sql.includes('FROM public.deposits WHERE id = $1')) {
          return { rows: [], rowCount: 0 };
        }
        if (sql.includes('FROM public.withdrawals WHERE id = $1')) {
          return { rows: [], rowCount: 0 };
        }
        if (sql.includes('FROM public.manual_purchase_orders')) {
          return { rows: [], rowCount: 0 };
        }
        if (sql.includes('FROM public.kyc_submissions')) {
          return { rows: [], rowCount: 0 };
        }
        return { rows: [], rowCount: 0 };
      },
      release: () => undefined,
    }),
  } as unknown as Pool;

  // Test all 4 admin roles pass RBAC (reaching handler/validation or 404/200, never 403 FORBIDDEN)
  for (const role of ADMIN_ROLES) {
    await withServer(
      {
        isProduction: true,
        appUrl: 'https://admin.zoomex-one.com',
        trustedProxyHops: 1,
        pool: mockPool,
        authMiddleware: makeFakeAuth(role),
      },
      async (baseUrl) => {
        const headers = {
          'x-forwarded-host': 'admin.zoomex-one.com',
          'x-forwarded-proto': 'https',
          origin: 'https://admin.zoomex-one.com',
          'content-type': 'application/json',
        };

        // 1. Role management (previously super_admin only)
        const roleRes = await fetch(`${baseUrl}/api/admin/roles/${targetUserId}`, {
          method: 'PATCH',
          headers,
          body: JSON.stringify({ role: 'operations_admin' }),
        });
        assert.equal(roleRes.status, 200, `${role} should succeed on PATCH /api/admin/roles/:userId`);

        // 2. Ledger adjustment (previously super_admin + finance_admin only)
        const adjRes = await fetch(`${baseUrl}/api/admin/adjustments`, {
          method: 'POST',
          headers: { ...headers, 'Idempotency-Key': `rbac-adj-${role}` },
          body: JSON.stringify({
            userId: targetUserId,
            assetSymbol: 'USDT',
            direction: 'credit',
            amount: 100,
            reasonCode: 'CORRECTION',
            note: 'Reconciliation correction',
          }),
        });
        assert.notEqual(adjRes.status, 403, `${role} must not get 403 on POST /api/admin/adjustments`);

        // 3. Deposit review approval (previously blocked non-super/finance with 403)
        const depRes = await fetch(`${baseUrl}/api/admin/deposits/${targetUserId}/review`, {
          method: 'POST',
          headers: { ...headers, 'Idempotency-Key': `rbac-dep-${role}` },
          body: JSON.stringify({ decision: 'approved', adminNote: 'Verified' }),
        });
        assert.equal(depRes.status, 404, `${role} should pass RBAC and reach 404 lookup on deposits review`);

        // 4. Withdrawal approval & refund (previously restricted)
        const wdRes = await fetch(`${baseUrl}/api/admin/withdrawals/${targetUserId}/review`, {
          method: 'POST',
          headers: { ...headers, 'Idempotency-Key': `rbac-wd-${role}` },
          body: JSON.stringify({ decision: 'approved', note: 'Approved' }),
        });
        assert.equal(wdRes.status, 404, `${role} should pass RBAC and reach 404 lookup on withdrawal review`);

        const refundRes = await fetch(`${baseUrl}/api/admin/withdrawals/${targetUserId}/refund`, {
          method: 'POST',
          headers: { ...headers, 'Idempotency-Key': `rbac-wd-ref-${role}` },
          body: JSON.stringify({ reason: 'Manual return' }),
        });
        assert.notEqual(refundRes.status, 403, `${role} must not get 403 on withdrawal refund`);

        // 5. Security provider-status (previously excluded finance_admin)
        const secRes = await fetch(`${baseUrl}/api/admin/security/provider-status`, {
          headers,
        });
        assert.equal(secRes.status, 200, `${role} should succeed on GET /api/admin/security/provider-status`);
      }
    );
  }

  // Ordinary customer gets 403 FORBIDDEN on all admin endpoints
  await withServer(
    {
      isProduction: true,
      appUrl: 'https://admin.zoomex-one.com',
      trustedProxyHops: 1,
      pool: mockPool,
      authMiddleware: makeFakeAuth('customer'),
    },
    async (baseUrl) => {
      const headers = {
        'x-forwarded-host': 'admin.zoomex-one.com',
        'x-forwarded-proto': 'https',
        origin: 'https://admin.zoomex-one.com',
        'content-type': 'application/json',
      };

      for (const [method, path, body] of [
        ['GET', '/api/admin/bootstrap'],
        ['GET', '/api/admin/customers'],
        ['GET', '/api/admin/security/provider-status'],
        ['PATCH', `/api/admin/roles/${targetUserId}`, { role: 'super_admin' }],
        ['POST', '/api/admin/adjustments', { userId: targetUserId, assetSymbol: 'USDT', direction: 'credit', amount: 10, reasonCode: 'BONUS', note: 'Test note' }],
        ['POST', `/api/admin/deposits/${targetUserId}/review`, { decision: 'approved' }],
        ['POST', `/api/admin/withdrawals/${targetUserId}/review`, { decision: 'approved' }],
        ['POST', `/api/admin/purchase-orders/${targetUserId}/fulfil`, {}],
      ] as Array<[string, string, unknown?]>) {
        const res = await fetch(`${baseUrl}${path}`, {
          method,
          headers,
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        });
        assert.equal(res.status, 403, `Customer must receive 403 on ${method} ${path}`);
      }
    }
  );
});
