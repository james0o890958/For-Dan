import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { User } from '@supabase/supabase-js';
import type { PoolClient } from 'pg';
import {
  BOOTSTRAP_AUDIT_ACTION,
  bootstrapInitialAdmin,
  INITIAL_ADMIN_EMAIL,
  INITIAL_ADMIN_ROLE,
  type BootstrapDependencies,
} from './bootstrapSuperAdmin';
import { createApiApp } from './app';
import { createAuthRouterWithLimiters } from './routes/auth';
import { createRequireAuth, type AuthMiddlewareDependencies } from './middleware/auth';
import type { AccountStatus, AppRole } from '../src/types/domain';

interface InMemoryStore {
  authUsers: Map<string, User & { password?: string }>;
  profiles: Map<
    string,
    {
      id: string;
      public_user_id: string;
      email: string;
      full_name: string;
      account_status: AccountStatus;
      kyc_status: 'not_submitted' | 'pending' | 'approved' | 'rejected';
      preferred_language: string;
      referral_code: string | null;
      closed_at: string | null;
    }
  >;
  userRoles: Map<string, Array<{ id: string; role: AppRole }>>;
  walletBalances: Set<string>;
  auditLogs: Array<{
    action: string;
    affected_user_id: string;
    details: string;
  }>;
  failProfileInsert?: boolean;
  failRoleInsert?: boolean;
  simulateAuthTriggerCreatesProfile?: boolean;
}

function createMockBootstrapHarness(store: InMemoryStore): {
  deps: BootstrapDependencies;
  logs: string[];
  calls: {
    createAuthUser: number;
    updateAuthUser: number;
    deleteAuthUser: number;
    rollbacks: number;
  };
} {
  const logs: string[] = [];
  const calls = {
    createAuthUser: 0,
    updateAuthUser: 0,
    deleteAuthUser: 0,
    rollbacks: 0,
  };
  let seq = 1;

  const deps: BootstrapDependencies = {
    hasBackendConfig: () => true,
    ensureSchemaReady: async () => true,
    findAuthUserByEmail: async (email: string) => {
      const target = email.trim().toLowerCase();
      for (const user of store.authUsers.values()) {
        if ((user.email ?? '').trim().toLowerCase() === target) {
          return user;
        }
      }
      return null;
    },
    createAuthUser: async (params) => {
      calls.createAuthUser += 1;
      const id = `00000000-0000-4000-8000-${String(seq++).padStart(12, '0')}`;
      const newUser: User & { password?: string } = {
        id,
        app_metadata: {},
        user_metadata: params.user_metadata,
        aud: 'authenticated',
        created_at: '2026-12-02T00:00:00.000Z',
        email: params.email,
        email_confirmed_at: params.email_confirm ? '2026-12-02T00:00:00.000Z' : undefined,
        password: params.password,
      };
      store.authUsers.set(id, newUser);

      if (store.simulateAuthTriggerCreatesProfile) {
        store.profiles.set(id, {
          id,
          public_user_id: String(100000000 + seq),
          email: params.email,
          full_name: String(params.user_metadata.full_name ?? 'Platform Admin'),
          account_status: 'active',
          kyc_status: 'not_submitted',
          preferred_language: 'English',
          referral_code: `FD-TRIG${seq}`,
          closed_at: null,
        });
        store.userRoles.set(id, [{ id: `role-trig-${seq}`, role: 'customer' }]);
      }

      return { data: { user: newUser }, error: null };
    },
    updateAuthUserById: async (userId, attributes) => {
      calls.updateAuthUser += 1;
      const existing = store.authUsers.get(userId);
      if (!existing) {
        return { data: { user: null }, error: { message: 'User not found' } };
      }
      const updated = {
        ...existing,
        ...(attributes.password ? { password: attributes.password } : {}),
        ...(attributes.email_confirm ? { email_confirmed_at: '2026-12-02T00:00:00.000Z' } : {}),
      };
      store.authUsers.set(userId, updated);
      return { data: { user: updated }, error: null };
    },
    deleteAuthUser: async (userId: string) => {
      calls.deleteAuthUser += 1;
      store.authUsers.delete(userId);
      store.profiles.delete(userId);
      store.userRoles.delete(userId);
      return {};
    },
    runInTransaction: async <T>(fn: (client: PoolClient) => Promise<T>) => {
      // Snapshot store for atomic rollback simulation
      const snapProfiles = new Map(
        Array.from(store.profiles.entries()).map(([k, v]) => [k, { ...v }])
      );
      const snapRoles = new Map(
        Array.from(store.userRoles.entries()).map(([k, v]) => [k, v.map((r) => ({ ...r }))])
      );
      const snapWallets = new Set(store.walletBalances);
      const snapAudits = [...store.auditLogs];

      const fakeClient = {
        query: async (sql: string, params: unknown[] = []) => {
          const text = sql.trim();
          if (text.includes('pg_advisory_xact_lock')) {
            return { rows: [], rowCount: 1 };
          }
          if (text.includes('FROM public.profiles') && text.includes('WHERE id = $1')) {
            const p = store.profiles.get(String(params[0]));
            return { rows: p ? [p] : [], rowCount: p ? 1 : 0 };
          }
          if (text.includes('FROM public.profiles') && text.includes('LOWER(email) = LOWER($1)')) {
            const target = String(params[0]).toLowerCase();
            const match = Array.from(store.profiles.values()).find(
              (p) => p.email.toLowerCase() === target
            );
            return { rows: match ? [match] : [], rowCount: match ? 1 : 0 };
          }
          if (text.includes('WHERE public_user_id = $1')) {
            const match = Array.from(store.profiles.values()).find(
              (p) => p.public_user_id === String(params[0])
            );
            return { rows: match ? [{ '?column?': 1 }] : [], rowCount: match ? 1 : 0 };
          }
          if (text.includes('WHERE UPPER(referral_code) = $1')) {
            const match = Array.from(store.profiles.values()).find(
              (p) => (p.referral_code ?? '').toUpperCase() === String(params[0]).toUpperCase()
            );
            return { rows: match ? [{ '?column?': 1 }] : [], rowCount: match ? 1 : 0 };
          }
          if (text.startsWith('INSERT INTO public.profiles')) {
            if (store.failProfileInsert) {
              throw new Error('Simulated PostgreSQL profiles constraint failure');
            }
            const [id, publicUserId, email, fullName, referralCode] = params as [
              string,
              string,
              string,
              string,
              string,
            ];
            store.profiles.set(id, {
              id,
              public_user_id: publicUserId,
              email,
              full_name: fullName,
              account_status: 'active',
              kyc_status: 'not_submitted',
              preferred_language: 'English',
              referral_code: referralCode,
              closed_at: null,
            });
            return { rows: [{ public_user_id: publicUserId, email }], rowCount: 1 };
          }
          if (text.startsWith('UPDATE public.profiles')) {
            const [id, email, fallbackRef] = params as [string, string, string | null];
            const existing = store.profiles.get(id)!;
            existing.account_status = 'active';
            existing.closed_at = null;
            existing.email = email;
            if (!existing.referral_code && fallbackRef) {
              existing.referral_code = fallbackRef;
            }
            return { rows: [{ email: existing.email }], rowCount: 1 };
          }
          if (text.startsWith('INSERT INTO public.wallet_balances')) {
            store.walletBalances.add(`${String(params[0])}:USDT`);
            return { rows: [], rowCount: 1 };
          }
          if (text.startsWith('SELECT') && text.includes('FROM public.user_roles') && text.includes('WHERE user_id = $1')) {
            const rows = store.userRoles.get(String(params[0])) ?? [];
            return { rows, rowCount: rows.length };
          }
          if (text.startsWith('DELETE FROM public.user_roles')) {
            const uid = String(params[0]);
            const keepRole = String(params[1]) as AppRole;
            const current = store.userRoles.get(uid) ?? [];
            store.userRoles.set(
              uid,
              current.filter((r) => r.role === keepRole)
            );
            return { rows: [], rowCount: 1 };
          }
          if (text.startsWith('INSERT INTO public.user_roles')) {
            if (store.failRoleInsert) {
              throw new Error('Simulated PostgreSQL user_roles failure');
            }
            const uid = String(params[0]);
            const role = String(params[1]) as AppRole;
            const current = store.userRoles.get(uid) ?? [];
            let existing = current.find((r) => r.role === role);
            if (!existing) {
              existing = { id: `role-${uid}-${role}`, role };
              current.push(existing);
              store.userRoles.set(uid, current);
            }
            return { rows: [{ id: existing.id }], rowCount: 1 };
          }
          if (text.startsWith('INSERT INTO public.admin_audit_logs')) {
            store.auditLogs.push({
              action: String(params[1]),
              affected_user_id: String(params[0]),
              details: String(params[4]),
            });
            return { rows: [], rowCount: 1 };
          }
          return { rows: [], rowCount: 0 };
        },
      } as unknown as PoolClient;

      try {
        return await fn(fakeClient);
      } catch (err) {
        calls.rollbacks += 1;
        store.profiles = snapProfiles;
        store.userRoles = snapRoles;
        store.walletBalances = snapWallets;
        store.auditLogs = snapAudits;
        throw err;
      }
    },
    log: (m) => logs.push(m),
  };

  return { deps, logs, calls };
}

function makeEmptyStore(): InMemoryStore {
  return {
    authUsers: new Map(),
    profiles: new Map(),
    userRoles: new Map(),
    walletBalances: new Set(),
    auditLogs: [],
  };
}

test('Designated bootstrap constants match Coin.base.officially01@gmail.com and super_admin', () => {
  assert.equal(INITIAL_ADMIN_EMAIL, 'coin.base.officially01@gmail.com');
  assert.equal(INITIAL_ADMIN_ROLE, 'super_admin');
  assert.equal(BOOTSTRAP_AUDIT_ACTION, 'INITIAL_SUPER_ADMIN_BOOTSTRAP');
});

test('New account creation: creates Auth user, linked active profile, super_admin role, and never logs password', async () => {
  const store = makeEmptyStore();
  store.simulateAuthTriggerCreatesProfile = true;
  const { deps, logs, calls } = createMockBootstrapHarness(store);
  const secretPw = 'AdminBoot!2026#Secure';

  const result = await bootstrapInitialAdmin(
    {
      targetEmail: 'Coin.base.officially01@gmail.com',
      password: secretPw,
      confirm: true,
    },
    deps
  );

  assert.equal(result.ok, true);
  assert.equal(result.status, 'created_and_promoted');
  assert.equal(result.changed, true);
  assert.equal(result.email, 'coin.base.officially01@gmail.com');
  assert.equal(result.role, 'super_admin');
  assert.equal(result.accountStatus, 'active');
  assert.equal(calls.createAuthUser, 1);

  const profile = store.profiles.get(result.userId!);
  assert.ok(profile);
  assert.equal(profile.id, result.userId);
  assert.equal(profile.account_status, 'active');
  assert.deepEqual(
    (store.userRoles.get(result.userId!) ?? []).map((r) => r.role),
    ['super_admin']
  );
  assert.equal(store.auditLogs.length, 1);
  assert.ok(!logs.join('\n').includes(secretPw));
  assert.ok(!store.auditLogs[0].details.includes(secretPw));
});

test('Existing account handling: locates existing Auth user, preserves ID & password, reactivates profile, and promotes to super_admin', async () => {
  const store = makeEmptyStore();
  const existingId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  store.authUsers.set(existingId, {
    id: existingId,
    app_metadata: {},
    user_metadata: {},
    aud: 'authenticated',
    created_at: '2026-01-01T00:00:00.000Z',
    email: 'Coin.base.officially01@gmail.com',
    email_confirmed_at: '2026-01-01T00:00:00.000Z',
    password: 'ExistingOwnerPassword!99',
  });
  store.profiles.set(existingId, {
    id: existingId,
    public_user_id: '777888999',
    email: 'Coin.base.officially01@gmail.com',
    full_name: 'Founder',
    account_status: 'suspended',
    kyc_status: 'approved',
    preferred_language: 'English',
    referral_code: 'FD-KEEP0001',
    closed_at: null,
  });
  store.userRoles.set(existingId, [{ id: 'r-1', role: 'customer' }]);

  const { deps, calls } = createMockBootstrapHarness(store);
  const result = await bootstrapInitialAdmin({ confirm: true }, deps);

  assert.equal(result.ok, true);
  assert.equal(result.status, 'promoted_existing');
  assert.equal(result.userId, existingId);
  assert.equal(result.publicUserId, '777888999');
  assert.equal(result.accountStatus, 'active');
  assert.equal(result.role, 'super_admin');
  assert.equal(calls.createAuthUser, 0);
  assert.equal(calls.updateAuthUser, 0);
  assert.equal(store.authUsers.get(existingId)?.password, 'ExistingOwnerPassword!99');
  assert.equal(store.profiles.get(existingId)?.kyc_status, 'approved');
  assert.equal(store.profiles.get(existingId)?.referral_code, 'FD-KEEP0001');
  assert.deepEqual(
    (store.userRoles.get(existingId) ?? []).map((r) => r.role),
    ['super_admin']
  );

  // Attempting to overwrite password without allowPasswordReset fails closed
  const pwOverwriteAttempt = await bootstrapInitialAdmin(
    { confirm: true, password: 'NewUnauthorizedPassword123!' },
    deps
  );
  assert.equal(pwOverwriteAttempt.ok, false);
  assert.equal(pwOverwriteAttempt.code, 'PASSWORD_OVERWRITE_NOT_AUTHORIZED');
  assert.equal(store.authUsers.get(existingId)?.password, 'ExistingOwnerPassword!99');
});

test('Repeated execution is idempotent: second run makes zero mutations and preserves existing state', async () => {
  const store = makeEmptyStore();
  const { deps, calls } = createMockBootstrapHarness(store);

  const first = await bootstrapInitialAdmin(
    { confirm: true, password: 'StrongInitialPassword!2026' },
    deps
  );
  assert.equal(first.ok, true);
  assert.equal(first.status, 'created_and_promoted');
  assert.equal(store.auditLogs.length, 1);

  const second = await bootstrapInitialAdmin({ confirm: true }, deps);
  assert.equal(second.ok, true);
  assert.equal(second.status, 'already_configured');
  assert.equal(second.changed, false);
  assert.equal(second.userId, first.userId);
  assert.equal(second.role, 'super_admin');
  assert.equal(calls.createAuthUser, 1);
  assert.equal(calls.updateAuthUser, 0);
  assert.equal(store.auditLogs.length, 1);
});

test('Failed profile/role creation rolls back DB transaction and deletes newly created Auth user without touching pre-existing Auth users', async () => {
  // Case 1: New Auth user -> DB failure -> deletes newly created Auth user
  const freshStore = makeEmptyStore();
  freshStore.failProfileInsert = true;
  const freshHarness = createMockBootstrapHarness(freshStore);

  const failNew = await bootstrapInitialAdmin(
    { confirm: true, password: 'StrongInitialPassword!2026' },
    freshHarness.deps
  );
  assert.equal(failNew.ok, false);
  assert.equal(failNew.code, 'BOOTSTRAP_TRANSACTION_FAILED');
  assert.equal(freshHarness.calls.rollbacks, 1);
  assert.equal(freshHarness.calls.deleteAuthUser, 1);
  assert.equal(freshStore.authUsers.size, 0);
  assert.equal(freshStore.profiles.size, 0);

  // Case 2: Pre-existing Auth user -> DB failure -> rolls back DB but NEVER deletes existing Auth user
  const existingStore = makeEmptyStore();
  const existingId = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff';
  existingStore.authUsers.set(existingId, {
    id: existingId,
    app_metadata: {},
    user_metadata: {},
    aud: 'authenticated',
    created_at: '2026-01-01T00:00:00.000Z',
    email: 'coin.base.officially01@gmail.com',
    email_confirmed_at: '2026-01-01T00:00:00.000Z',
    password: 'PreExistingPassword!2026',
  });
  existingStore.failRoleInsert = true;
  const existingHarness = createMockBootstrapHarness(existingStore);

  const failExisting = await bootstrapInitialAdmin({ confirm: true }, existingHarness.deps);
  assert.equal(failExisting.ok, false);
  assert.equal(failExisting.code, 'BOOTSTRAP_TRANSACTION_FAILED');
  assert.equal(existingHarness.calls.rollbacks, 1);
  assert.equal(existingHarness.calls.deleteAuthUser, 0);
  assert.equal(existingStore.authUsers.has(existingId), true);
  assert.equal(existingStore.profiles.size, 0);

  // Case 3: Profile email/ID mismatch fails closed preserving Auth <-> Profile relationship
  const mismatchStore = makeEmptyStore();
  mismatchStore.authUsers.set(existingId, {
    id: existingId,
    app_metadata: {},
    user_metadata: {},
    aud: 'authenticated',
    created_at: '2026-01-01T00:00:00.000Z',
    email: 'coin.base.officially01@gmail.com',
    email_confirmed_at: '2026-01-01T00:00:00.000Z',
  });
  mismatchStore.profiles.set('99999999-9999-4999-8999-999999999999', {
    id: '99999999-9999-4999-8999-999999999999',
    public_user_id: '123456789',
    email: 'coin.base.officially01@gmail.com',
    full_name: 'Wrong Link',
    account_status: 'active',
    kyc_status: 'not_submitted',
    preferred_language: 'English',
    referral_code: null,
    closed_at: null,
  });
  const mismatchHarness = createMockBootstrapHarness(mismatchStore);
  const mismatchRes = await bootstrapInitialAdmin({ confirm: true }, mismatchHarness.deps);
  assert.equal(mismatchRes.ok, false);
  assert.equal(mismatchRes.code, 'PROFILE_USER_ID_MISMATCH');
});

test('Unauthorized promotion attempts are rejected (missing confirmation, wrong email, non-admin role, weak/missing password)', async () => {
  const store = makeEmptyStore();
  const { deps, calls } = createMockBootstrapHarness(store);

  const noConfirm = await bootstrapInitialAdmin(
    { confirm: false, password: 'StrongInitialPassword!2026' },
    deps
  );
  assert.equal(noConfirm.ok, false);
  assert.equal(noConfirm.code, 'CONFIRMATION_REQUIRED');

  const wrongEmail = await bootstrapInitialAdmin(
    {
      targetEmail: 'attacker@gmail.com',
      confirm: true,
      password: 'StrongInitialPassword!2026',
    },
    deps
  );
  assert.equal(wrongEmail.ok, false);
  assert.equal(wrongEmail.code, 'UNAUTHORIZED_EMAIL');

  const customerRole = await bootstrapInitialAdmin(
    {
      confirm: true,
      role: 'customer',
      password: 'StrongInitialPassword!2026',
    },
    deps
  );
  assert.equal(customerRole.ok, false);
  assert.equal(customerRole.code, 'UNAUTHORIZED_ROLE');

  const weakPw = await bootstrapInitialAdmin({ confirm: true, password: 'short' }, deps);
  assert.equal(weakPw.ok, false);
  assert.equal(weakPw.code, 'WEAK_PASSWORD');

  assert.equal(calls.createAuthUser, 0);
  assert.equal(store.profiles.size, 0);
  assert.equal(store.userRoles.size, 0);
});

test('Bootstrapped initial administrator authenticates on admin.zoomex-one.com and receives unified admin access', async () => {
  const adminId = '22222222-3333-4444-8555-666666666666';
  const sessionDeps: AuthMiddlewareDependencies = {
    hasDatabase: () => true,
    getSupabaseAdmin: () => ({
      auth: {
        getUser: async (jwt: string) =>
          jwt === 'initial-admin-jwt'
            ? { data: { user: { id: adminId } }, error: null }
            : { data: { user: null }, error: { message: 'invalid' } },
        admin: { signOut: async () => ({}) },
      },
    }),
    getSupabaseAuth: () => ({
      auth: { refreshSession: async () => ({ data: { session: null }, error: null }) },
    }),
    queryAccountStatus: async () => 'active',
    queryAuthenticatedProfile: async () => ({
      id: adminId,
      public_user_id: '888111222',
      email: INITIAL_ADMIN_EMAIL,
      full_name: 'Platform Administrator',
      phone: null,
      totp_enabled: false,
      account_status: 'active',
      kyc_status: 'not_submitted',
      preferred_language: 'English',
      referral_code: 'FD-ADMIN001',
      created_at: '2026-12-02T00:00:00.000Z',
      role: 'super_admin',
    }),
  };

  const { router: authRouter } = createAuthRouterWithLimiters({
    sessionDeps,
    fetchBalancesForUser: async () => [],
    authService: {
      isBackendReady: () => true,
      signInWithPassword: async ({ email }) =>
        email === INITIAL_ADMIN_EMAIL
          ? {
              data: {
                session: {
                  access_token: 'initial-admin-jwt',
                  refresh_token: 'initial-admin-refresh',
                  expires_in: 3600,
                },
                user: { id: adminId, email_confirmed_at: '2026-01-01T00:00:00.000Z' },
              },
              error: null,
            }
          : { data: { session: null, user: null }, error: { message: 'Invalid login' } },
      signOut: async () => ({}),
      fetchAccountSnapshot: async () => ({
        profile: {
          id: adminId,
          publicUserId: '888111222',
          email: INITIAL_ADMIN_EMAIL,
          fullName: 'Platform Administrator',
          phone: null,
          twoFactorEnabled: false,
          accountStatus: 'active',
          kycStatus: 'not_submitted',
          preferredLanguage: 'English',
          referralCode: 'FD-ADMIN001',
          createdAt: '2026-12-02T00:00:00.000Z',
        },
        role: 'super_admin',
        balances: [],
      }),
      recordSecurityEvent: async () => undefined,
    },
  });

  const app = createApiApp({
    isProduction: true,
    appUrl: 'https://zoomex-one.com',
    trustedProxyHops: 1,
    authRouter,
    authMiddleware: createRequireAuth(sessionDeps),
  });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${address.port}`;

  try {
    // 1. Authenticates on admin.zoomex-one.com with mixed-case email input
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: {
        'x-forwarded-host': 'admin.zoomex-one.com',
        'x-forwarded-proto': 'https',
        origin: 'https://admin.zoomex-one.com',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        identifier: 'Coin.base.officially01@gmail.com',
        password: 'StrongInitialPassword!2026',
      }),
    });
    assert.equal(loginRes.status, 200);
    const loginBody = (await loginRes.json()) as {
      ok: boolean;
      data: { role: AppRole; profile: { email: string; accountStatus: AccountStatus } };
    };
    assert.equal(loginBody.data.role, 'super_admin');
    assert.equal(loginBody.data.profile.email, INITIAL_ADMIN_EMAIL);
    assert.equal(loginBody.data.profile.accountStatus, 'active');

    // 2. Accesses protected admin API on admin.zoomex-one.com
    const secRes = await fetch(`${baseUrl}/api/admin/security/provider-status`, {
      headers: {
        'x-forwarded-host': 'admin.zoomex-one.com',
        'x-forwarded-proto': 'https',
        cookie: 'sb_access_token=initial-admin-jwt',
      },
    });
    assert.equal(secRes.status, 200);

    // 3. Denied customer-domain login/cookies on zoomex-one.com
    const mainLoginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: {
        'x-forwarded-host': 'zoomex-one.com',
        'x-forwarded-proto': 'https',
        origin: 'https://zoomex-one.com',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        identifier: 'Coin.base.officially01@gmail.com',
        password: 'StrongInitialPassword!2026',
      }),
    });
    assert.equal(mainLoginRes.status, 403);
    assert.equal(((await mainLoginRes.json()) as { code: string }).code, 'ADMIN_HOST_REDIRECT');

    // 4. There is no public promotion endpoint (404/403)
    const publicPromoteRes = await fetch(`${baseUrl}/api/auth/promote-admin`, {
      method: 'POST',
      headers: {
        'x-forwarded-host': 'zoomex-one.com',
        'x-forwarded-proto': 'https',
        origin: 'https://zoomex-one.com',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ email: 'attacker@gmail.com' }),
    });
    assert.equal(publicPromoteRes.status, 404);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve()))
    );
  }
});
