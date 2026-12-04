import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { User } from '@supabase/supabase-js';
import type { PoolClient, QueryResult, QueryResultRow } from 'pg';
import {
  INITIAL_ADMIN_EMAIL,
  INITIAL_ADMIN_ROLE,
} from './bootstrapSuperAdmin';
import {
  RESET_AUDIT_ACTION,
  resetInitialAdmin,
  type ResetDependencies,
} from './resetInitialAdmin';
import { createApiApp } from './app';
import { createAuthRouterWithLimiters } from './routes/auth';
import { createRequireAuth, type AuthMiddlewareDependencies } from './middleware/auth';
import type { AccountStatus, AppRole } from '../src/types/domain';

interface MockResetStore {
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
      referred_by_user_id?: string | null;
    }
  >;
  userRoles: Map<string, Array<{ id: string; role: AppRole }>>;
  walletBalances: Array<{ user_id: string; asset_symbol: string; available: number; reserved: number }>;
  deposits: Array<{ user_id: string }>;
  withdrawals: Array<{ user_id: string }>;
  withdrawalApprovals: Array<{ admin_user_id: string }>;
  spotOrders: Array<{ user_id: string }>;
  trades: Array<{ user_id: string }>;
  conversions: Array<{ user_id: string }>;
  ledgerTransactions: Array<{ user_id: string }>;
  ledgerEntries: Array<{ user_id: string }>;
  manualPurchaseOrders: Array<{ user_id: string }>;
  kycSubmissions: Array<{ user_id: string }>;
  depositAddresses: Array<{ user_id: string }>;
  referrals: Array<{ inviter_user_id: string; invitee_user_id: string }>;
  referralRewards: Array<{ beneficiary_user_id: string }>;
  approvalRequests: Array<{ actor_id: string }>;
  treasuryFundingRecords: Array<{ actor_id: string }>;
  receivingAddresses: Array<{ assigned_by: string }>;
  receivingAddressAuditLogs: Array<{ actor_user_id: string }>;
  notificationCampaigns: Array<{ created_by: string }>;
  auditLogs: Array<{ admin_user_id: string; action: string; details: string }>;
  simulateCascadeOnDelete?: boolean;
  simulateAuthTriggerCreatesProfile?: boolean;
  failDeleteAuthUser?: boolean;
  failCreateAuthUser?: boolean;
  failProfileInsert?: boolean;
}

function createEmptyStore(): MockResetStore {
  return {
    authUsers: new Map(),
    profiles: new Map(),
    userRoles: new Map(),
    walletBalances: [],
    deposits: [],
    withdrawals: [],
    withdrawalApprovals: [],
    spotOrders: [],
    trades: [],
    conversions: [],
    ledgerTransactions: [],
    ledgerEntries: [],
    manualPurchaseOrders: [],
    kycSubmissions: [],
    depositAddresses: [],
    referrals: [],
    referralRewards: [],
    approvalRequests: [],
    treasuryFundingRecords: [],
    receivingAddresses: [],
    receivingAddressAuditLogs: [],
    notificationCampaigns: [],
    auditLogs: [],
    simulateCascadeOnDelete: true,
    simulateAuthTriggerCreatesProfile: true,
  };
}

function qr<T extends QueryResultRow>(rows: T[], rowCount = rows.length): QueryResult<T> {
  return {
    rows,
    rowCount,
    command: '',
    oid: 0,
    fields: [],
  };
}

function createResetHarness(store: MockResetStore) {
  const logs: string[] = [];
  const deletedUserIds: string[] = [];
  const operationTrace: string[] = [];
  let seq = 1;

  const runSql = async (sql: string, params: unknown[] = []): Promise<QueryResult<QueryResultRow>> => {
    const text = sql.trim();

    if (text.includes('pg_advisory_xact_lock')) {
      return qr([], 1);
    }

    if (text.includes('FROM public.profiles') && text.includes('LOWER(email) = LOWER($1)')) {
      operationTrace.push('inspect_profile_by_email');
      const target = String(params[0]).toLowerCase();
      const match = Array.from(store.profiles.values()).find(
        (p) => p.email.toLowerCase() === target
      );
      return qr(match ? [match] : [], match ? 1 : 0);
    }

    if (text.startsWith('SELECT') && text.includes('FROM public.profiles') && text.includes('WHERE id = $1')) {
      const p = store.profiles.get(String(params[0]));
      return qr(p ? [p] : [], p ? 1 : 0);
    }

    if (text.includes('WHERE public_user_id = $1')) {
      const match = Array.from(store.profiles.values()).find(
        (p) => p.public_user_id === String(params[0])
      );
      return qr(match ? [{ '?column?': 1 }] : [], match ? 1 : 0);
    }

    if (text.includes('WHERE UPPER(referral_code) = $1')) {
      const match = Array.from(store.profiles.values()).find(
        (p) => (p.referral_code ?? '').toUpperCase() === String(params[0]).toUpperCase()
      );
      return qr(match ? [{ '?column?': 1 }] : [], match ? 1 : 0);
    }

    // Associated data COUNT checks
    const uid = String(params[0] ?? '');
    if (text.includes('FROM public.wallet_balances WHERE user_id = $1')) {
      operationTrace.push('check_wallet_balances');
      const cnt = store.walletBalances.filter(
        (w) => w.user_id === uid && (w.available > 0 || w.reserved > 0)
      ).length;
      return qr([{ cnt }], 1);
    }
    if (text.includes('FROM public.deposits WHERE user_id = $1')) {
      return qr([{ cnt: store.deposits.filter((d) => d.user_id === uid).length }], 1);
    }
    if (text.includes('FROM public.withdrawals WHERE user_id = $1')) {
      return qr([{ cnt: store.withdrawals.filter((w) => w.user_id === uid).length }], 1);
    }
    if (text.includes('FROM public.withdrawal_approvals WHERE admin_user_id = $1')) {
      return qr([{ cnt: store.withdrawalApprovals.filter((w) => w.admin_user_id === uid).length }], 1);
    }
    if (text.includes('FROM public.spot_orders WHERE user_id = $1')) {
      return qr([{ cnt: store.spotOrders.filter((o) => o.user_id === uid).length }], 1);
    }
    if (text.includes('FROM public.trades WHERE user_id = $1')) {
      return qr([{ cnt: store.trades.filter((t) => t.user_id === uid).length }], 1);
    }
    if (text.includes('FROM public.conversions WHERE user_id = $1')) {
      return qr([{ cnt: store.conversions.filter((c) => c.user_id === uid).length }], 1);
    }
    if (text.includes('FROM public.ledger_transactions WHERE user_id = $1')) {
      return qr([{ cnt: store.ledgerTransactions.filter((t) => t.user_id === uid).length }], 1);
    }
    if (text.includes('FROM public.ledger_entries WHERE user_id = $1')) {
      return qr([{ cnt: store.ledgerEntries.filter((e) => e.user_id === uid).length }], 1);
    }
    if (text.includes('FROM public.manual_purchase_orders WHERE user_id = $1')) {
      return qr([{ cnt: store.manualPurchaseOrders.filter((m) => m.user_id === uid).length }], 1);
    }
    if (text.includes('FROM public.kyc_submissions WHERE user_id = $1')) {
      return qr([{ cnt: store.kycSubmissions.filter((k) => k.user_id === uid).length }], 1);
    }
    if (text.includes('FROM public.deposit_addresses WHERE user_id = $1')) {
      return qr([{ cnt: store.depositAddresses.filter((a) => a.user_id === uid).length }], 1);
    }
    if (text.includes('FROM public.referrals WHERE inviter_user_id = $1')) {
      return qr(
        [
          {
            cnt: store.referrals.filter(
              (r) => r.inviter_user_id === uid || r.invitee_user_id === uid
            ).length,
          },
        ],
        1
      );
    }
    if (text.includes('FROM public.referral_rewards WHERE beneficiary_user_id = $1')) {
      return qr([{ cnt: store.referralRewards.filter((r) => r.beneficiary_user_id === uid).length }], 1);
    }
    if (text.includes('FROM public.profiles WHERE referred_by_user_id = $1')) {
      return qr(
        [
          {
            cnt: Array.from(store.profiles.values()).filter((p) => p.referred_by_user_id === uid)
              .length,
          },
        ],
        1
      );
    }
    if (text.includes('FROM public.approval_requests')) {
      return qr([{ cnt: store.approvalRequests.filter((a) => a.actor_id === uid).length }], 1);
    }
    if (text.includes('FROM public.treasury_funding_records')) {
      return qr([{ cnt: store.treasuryFundingRecords.filter((a) => a.actor_id === uid).length }], 1);
    }
    if (text.includes('FROM public.receiving_addresses')) {
      return qr([{ cnt: store.receivingAddresses.filter((a) => a.assigned_by === uid).length }], 1);
    }
    if (text.includes('FROM public.receiving_address_audit_logs')) {
      return qr(
        [{ cnt: store.receivingAddressAuditLogs.filter((a) => a.actor_user_id === uid).length }],
        1
      );
    }
    if (text.includes('FROM public.notification_campaigns')) {
      return qr([{ cnt: store.notificationCampaigns.filter((c) => c.created_by === uid).length }], 1);
    }
    if (text.includes('FROM public.admin_audit_logs')) {
      operationTrace.push('check_admin_audit_logs');
      const cnt = store.auditLogs.filter(
        (a) =>
          a.admin_user_id === uid &&
          a.action !== 'INITIAL_SUPER_ADMIN_BOOTSTRAP' &&
          a.action !== 'INITIAL_SUPER_ADMIN_RESET'
      ).length;
      return qr([{ cnt }], 1);
    }

    if (text.startsWith('DELETE FROM public.user_roles WHERE user_id = $1 AND role <> $2')) {
      const keep = String(params[1]) as AppRole;
      store.userRoles.set(
        uid,
        (store.userRoles.get(uid) ?? []).filter((r) => r.role === keep)
      );
      return qr([], 1);
    }
    if (text.startsWith('DELETE FROM public.user_roles WHERE user_id = $1')) {
      store.userRoles.delete(uid);
      return qr([], 1);
    }
    if (text.startsWith('DELETE FROM public.wallet_balances WHERE user_id = $1')) {
      store.walletBalances = store.walletBalances.filter((w) => w.user_id !== uid);
      return qr([], 1);
    }
    if (text.startsWith('DELETE FROM public.profiles WHERE id = $1')) {
      store.profiles.delete(uid);
      return qr([], 1);
    }
    if (text.startsWith('INSERT INTO public.profiles')) {
      if (store.failProfileInsert) {
        throw new Error('Simulated profiles constraint failure');
      }
      const [id, publicUserId, email, fullName, referralCode] = params as [
        string,
        string,
        string,
        string,
        string,
      ];
      const existing = store.profiles.get(id);
      const finalPublicId = existing?.public_user_id ?? publicUserId;
      store.profiles.set(id, {
        id,
        public_user_id: finalPublicId,
        email,
        full_name: fullName,
        account_status: 'active',
        kyc_status: 'not_submitted',
        preferred_language: 'English',
        referral_code: existing?.referral_code ?? referralCode,
        closed_at: null,
      });
      return qr([{ public_user_id: finalPublicId, email }], 1);
    }
    if (text.startsWith('INSERT INTO public.wallet_balances')) {
      if (!store.walletBalances.some((w) => w.user_id === uid && w.asset_symbol === 'USDT')) {
        store.walletBalances.push({ user_id: uid, asset_symbol: 'USDT', available: 0, reserved: 0 });
      }
      return qr([], 1);
    }
    if (text.startsWith('INSERT INTO public.user_roles')) {
      const role = String(params[1]) as AppRole;
      const list = store.userRoles.get(uid) ?? [];
      let row = list.find((r) => r.role === role);
      if (!row) {
        row = { id: `role-${uid}-${role}`, role };
        list.push(row);
        store.userRoles.set(uid, list);
      }
      return qr([{ id: row.id }], 1);
    }
    if (text.startsWith('INSERT INTO public.admin_audit_logs')) {
      store.auditLogs.push({
        admin_user_id: String(params[0]),
        action: String(params[1]),
        details: String(params[4]),
      });
      return qr([], 1);
    }

    return qr([], 0);
  };

  const deps: ResetDependencies = {
    hasBackendConfig: () => true,
    ensureSchemaReady: async () => true,
    findAuthUserByEmail: async (email: string) => {
      operationTrace.push('find_auth_user');
      const target = email.trim().toLowerCase();
      for (const user of store.authUsers.values()) {
        if ((user.email ?? '').trim().toLowerCase() === target) {
          return user;
        }
      }
      return null;
    },
    deleteAuthUser: async (userId: string) => {
      operationTrace.push(`delete_auth_user:${userId}`);
      if (store.failDeleteAuthUser) {
        return { error: { message: 'Supabase Auth deleteUser failed' } };
      }
      deletedUserIds.push(userId);
      store.authUsers.delete(userId);
      if (store.simulateCascadeOnDelete) {
        store.profiles.delete(userId);
        store.userRoles.delete(userId);
        store.walletBalances = store.walletBalances.filter((w) => w.user_id !== userId);
      }
      return { error: null };
    },
    createAuthUser: async (params) => {
      operationTrace.push('create_auth_user');
      if (store.failCreateAuthUser) {
        return { data: { user: null }, error: { message: 'Supabase Auth createUser failed' } };
      }
      const id = `00000000-0000-4000-9000-${String(seq++).padStart(12, '0')}`;
      const newUser: User & { password?: string } = {
        id,
        app_metadata: {},
        user_metadata: params.user_metadata,
        aud: 'authenticated',
        created_at: '2026-12-02T22:00:00.000Z',
        email: params.email,
        email_confirmed_at: params.email_confirm ? '2026-12-02T22:00:00.000Z' : undefined,
        password: params.password,
      };
      store.authUsers.set(id, newUser);
      if (store.simulateAuthTriggerCreatesProfile) {
        store.profiles.set(id, {
          id,
          public_user_id: String(200000000 + seq),
          email: params.email,
          full_name: String(params.user_metadata.full_name ?? 'Platform Administrator'),
          account_status: 'active',
          kyc_status: 'not_submitted',
          preferred_language: 'English',
          referral_code: `FD-TRG${seq}`,
          closed_at: null,
        });
        store.userRoles.set(id, [{ id: `role-trg-${seq}`, role: 'customer' }]);
        store.walletBalances.push({ user_id: id, asset_symbol: 'USDT', available: 0, reserved: 0 });
      }
      return { data: { user: newUser }, error: null };
    },
    runInTransaction: async <T>(fn: (client: PoolClient) => Promise<T>) => {
      const snapProfiles = new Map(
        Array.from(store.profiles.entries()).map(([k, v]) => [k, { ...v }])
      );
      const snapRoles = new Map(
        Array.from(store.userRoles.entries()).map(([k, v]) => [k, v.map((r) => ({ ...r }))])
      );
      const snapWallets = store.walletBalances.map((w) => ({ ...w }));
      const snapAudits = [...store.auditLogs];

      const client = {
        query: (sql: string, params?: unknown[]) => runSql(sql, params),
      } as unknown as PoolClient;

      try {
        return await fn(client);
      } catch (err) {
        store.profiles = snapProfiles;
        store.userRoles = snapRoles;
        store.walletBalances = snapWallets;
        store.auditLogs = snapAudits;
        throw err;
      }
    },
    queryNonTx: <T extends QueryResultRow>(sql: string, params?: unknown[]) =>
      runSql(sql, params) as Promise<QueryResult<T>>,
    log: (m) => logs.push(m),
  };

  return { deps, logs, deletedUserIds, operationTrace };
}

test('Successful reset: checks run before delete, creates fresh UUID confirmed Auth user, active profile, super_admin role, and preserves unrelated users/records', async () => {
  const store = createEmptyStore();
  const oldAdminId = '11111111-1111-4111-8111-111111111111';
  const otherUserId = '22222222-2222-4222-8222-222222222222';

  store.authUsers.set(oldAdminId, {
    id: oldAdminId,
    app_metadata: {},
    user_metadata: {},
    aud: 'authenticated',
    created_at: '2026-12-01T00:00:00.000Z',
    email: 'coin.base.officially01@gmail.com',
    email_confirmed_at: '2026-12-01T00:00:00.000Z',
    password: 'UnknownOldPassword',
  });
  store.profiles.set(oldAdminId, {
    id: oldAdminId,
    public_user_id: '100000001',
    email: 'coin.base.officially01@gmail.com',
    full_name: 'Old Test',
    account_status: 'active',
    kyc_status: 'not_submitted',
    preferred_language: 'English',
    referral_code: 'FD-OLD001',
    closed_at: null,
  });
  store.userRoles.set(oldAdminId, [{ id: 'role-old', role: 'customer' }]);
  store.walletBalances.push({ user_id: oldAdminId, asset_symbol: 'USDT', available: 0, reserved: 0 });

  // Unrelated user + financial/audit records must remain completely untouched
  store.authUsers.set(otherUserId, {
    id: otherUserId,
    app_metadata: {},
    user_metadata: {},
    aud: 'authenticated',
    created_at: '2026-12-01T00:00:00.000Z',
    email: 'customer@zoomex-one.com',
    email_confirmed_at: '2026-12-01T00:00:00.000Z',
    password: 'CustomerPassword!99',
  });
  store.profiles.set(otherUserId, {
    id: otherUserId,
    public_user_id: '100000002',
    email: 'customer@zoomex-one.com',
    full_name: 'Regular Customer',
    account_status: 'active',
    kyc_status: 'approved',
    preferred_language: 'English',
    referral_code: 'FD-CUST02',
    closed_at: null,
  });
  store.deposits.push({ user_id: otherUserId });
  store.auditLogs.push({
    admin_user_id: otherUserId,
    action: 'OTHER_AUDIT_ENTRY',
    details: 'Existing unrelated audit history',
  });

  const newPassword = 'ResetAdmin!2026#StrongPass';
  const { deps, logs, deletedUserIds, operationTrace } = createResetHarness(store);
  const res = await resetInitialAdmin(
    {
      targetEmail: 'Coin.base.officially01@gmail.com',
      confirmEmail: 'coin.base.officially01@gmail.com',
      password: newPassword,
    },
    deps
  );

  assert.equal(res.ok, true);
  assert.equal(res.deletedPreviousAuthUser, true);
  assert.equal(res.previousUserId, oldAdminId);
  assert.notEqual(res.userId, oldAdminId);
  assert.equal(res.email, INITIAL_ADMIN_EMAIL);
  assert.equal(res.role, INITIAL_ADMIN_ROLE);
  assert.equal(res.accountStatus, 'active');

  // Verify safety checks executed strictly BEFORE deleteAuthUser
  const deleteIdx = operationTrace.indexOf(`delete_auth_user:${oldAdminId}`);
  const checkAuditIdx = operationTrace.indexOf('check_admin_audit_logs');
  const createIdx = operationTrace.indexOf('create_auth_user');
  assert.ok(checkAuditIdx !== -1 && deleteIdx !== -1 && checkAuditIdx < deleteIdx);
  assert.ok(createIdx !== -1 && deleteIdx < createIdx);

  assert.deepEqual(deletedUserIds, [oldAdminId]);
  assert.equal(store.authUsers.has(oldAdminId), false);
  assert.equal(store.authUsers.has(otherUserId), true);
  assert.equal(store.profiles.has(otherUserId), true);
  assert.equal(store.deposits.length, 1);

  const freshAuth = store.authUsers.get(res.userId!);
  assert.ok(freshAuth);
  assert.equal(freshAuth.email, INITIAL_ADMIN_EMAIL);
  assert.ok(freshAuth.email_confirmed_at);
  assert.equal(freshAuth.password, newPassword);

  const freshProfile = store.profiles.get(res.userId!);
  assert.ok(freshProfile);
  assert.equal(freshProfile.account_status, 'active');
  assert.deepEqual(
    (store.userRoles.get(res.userId!) ?? []).map((r) => r.role),
    ['super_admin']
  );

  const latestAudit = store.auditLogs.at(-1);
  assert.ok(latestAudit);
  assert.equal(latestAudit.action, RESET_AUDIT_ACTION);
  assert.equal(store.auditLogs.length, 2);
  assert.ok(!logs.join('\n').includes(newPassword));
  assert.ok(!latestAudit.details.includes(newPassword));
});

test('Protection against deleting or targeting another account and missing confirmation', async () => {
  const store = createEmptyStore();
  const otherId = '33333333-3333-4333-8333-333333333333';
  store.authUsers.set(otherId, {
    id: otherId,
    app_metadata: {},
    user_metadata: {},
    aud: 'authenticated',
    created_at: '2026-12-01T00:00:00.000Z',
    email: 'someone-else@zoomex-one.com',
    email_confirmed_at: '2026-12-01T00:00:00.000Z',
  });

  const { deps, deletedUserIds } = createResetHarness(store);

  const wrongTarget = await resetInitialAdmin(
    {
      targetEmail: 'someone-else@zoomex-one.com',
      confirmEmail: 'someone-else@zoomex-one.com',
      password: 'ValidLongPassword!2026',
    },
    deps
  );
  assert.equal(wrongTarget.ok, false);
  assert.equal(wrongTarget.code, 'UNAUTHORIZED_EMAIL');

  const missingConfirm = await resetInitialAdmin(
    {
      targetEmail: INITIAL_ADMIN_EMAIL,
      confirmEmail: 'wrong@gmail.com',
      password: 'ValidLongPassword!2026',
    },
    deps
  );
  assert.equal(missingConfirm.ok, false);
  assert.equal(missingConfirm.code, 'CONFIRMATION_REQUIRED');

  const weakPw = await resetInitialAdmin(
    {
      targetEmail: INITIAL_ADMIN_EMAIL,
      confirmEmail: INITIAL_ADMIN_EMAIL,
      password: 'short',
    },
    deps
  );
  assert.equal(weakPw.ok, false);
  assert.equal(weakPw.code, 'WEAK_PASSWORD');

  // Even if findAuthUserByEmail somehow returned a non-target user, deleteAuthUser must NEVER run
  const poisonedDeps: ResetDependencies = {
    ...deps,
    findAuthUserByEmail: async () => store.authUsers.get(otherId) ?? null,
  };
  const poisonedAttempt = await resetInitialAdmin(
    {
      targetEmail: INITIAL_ADMIN_EMAIL,
      confirmEmail: INITIAL_ADMIN_EMAIL,
      password: 'ValidLongPassword!2026',
    },
    poisonedDeps
  );
  assert.equal(poisonedAttempt.ok, false);
  assert.equal(poisonedAttempt.code, 'UNAUTHORIZED_EMAIL');

  assert.deepEqual(deletedUserIds, []);
  assert.equal(store.authUsers.has(otherId), true);
});

test('Stops safely without deleting account when unexpected associated data exists', async () => {
  const store = createEmptyStore();
  const adminId = '44444444-4444-4444-8444-444444444444';
  store.authUsers.set(adminId, {
    id: adminId,
    app_metadata: {},
    user_metadata: {},
    aud: 'authenticated',
    created_at: '2026-12-01T00:00:00.000Z',
    email: INITIAL_ADMIN_EMAIL,
    email_confirmed_at: '2026-12-01T00:00:00.000Z',
  });
  store.profiles.set(adminId, {
    id: adminId,
    public_user_id: '100000009',
    email: INITIAL_ADMIN_EMAIL,
    full_name: 'Admin',
    account_status: 'active',
    kyc_status: 'not_submitted',
    preferred_language: 'English',
    referral_code: 'FD-TEST09',
    closed_at: null,
  });
  store.walletBalances.push({ user_id: adminId, asset_symbol: 'USDT', available: 100, reserved: 0 });
  store.deposits.push({ user_id: adminId });

  const { deps, deletedUserIds } = createResetHarness(store);
  const res = await resetInitialAdmin(
    {
      targetEmail: INITIAL_ADMIN_EMAIL,
      confirmEmail: INITIAL_ADMIN_EMAIL,
      password: 'ValidLongPassword!2026',
    },
    deps
  );

  assert.equal(res.ok, false);
  assert.equal(res.code, 'UNEXPECTED_ASSOCIATED_DATA');
  assert.ok((res.unexpectedData ?? []).some((d) => d.table === 'deposits' && d.count === 1));
  assert.ok(
    (res.unexpectedData ?? []).some((d) => d.table === 'wallet_balances (non-zero)' && d.count === 1)
  );
  assert.deepEqual(deletedUserIds, []);
  assert.equal(store.authUsers.has(adminId), true);
  assert.equal(store.profiles.has(adminId), true);
});

test('Failure handling: Auth deletion failure, post-delete Auth creation failure with safe recovery, and DB profile rollback', async () => {
  // 1. deleteUser failure stops safely before creating a duplicate
  const delFailStore = createEmptyStore();
  delFailStore.failDeleteAuthUser = true;
  delFailStore.authUsers.set('55555555-5555-4555-8555-555555555555', {
    id: '55555555-5555-4555-8555-555555555555',
    app_metadata: {},
    user_metadata: {},
    aud: 'authenticated',
    created_at: '2026-12-01T00:00:00.000Z',
    email: INITIAL_ADMIN_EMAIL,
  });
  const delFailHarness = createResetHarness(delFailStore);
  const delFailRes = await resetInitialAdmin(
    {
      confirmEmail: INITIAL_ADMIN_EMAIL,
      password: 'ValidLongPassword!2026',
    },
    delFailHarness.deps
  );
  assert.equal(delFailRes.ok, false);
  assert.equal(delFailRes.code, 'AUTH_USER_DELETION_FAILED');
  assert.equal(delFailStore.authUsers.size, 1);

  // 2. deleteUser succeeds, then createAuthUser fails -> handles safely, leaves zero stale rows, and recovers cleanly on re-run
  const createFailStore = createEmptyStore();
  const prevId = '66666666-6666-4666-8666-666666666666';
  createFailStore.authUsers.set(prevId, {
    id: prevId,
    app_metadata: {},
    user_metadata: {},
    aud: 'authenticated',
    created_at: '2026-12-01T00:00:00.000Z',
    email: INITIAL_ADMIN_EMAIL,
  });
  createFailStore.profiles.set(prevId, {
    id: prevId,
    public_user_id: '100000010',
    email: INITIAL_ADMIN_EMAIL,
    full_name: 'Old',
    account_status: 'active',
    kyc_status: 'not_submitted',
    preferred_language: 'English',
    referral_code: 'FD-OLD10',
    closed_at: null,
  });
  createFailStore.userRoles.set(prevId, [{ id: 'role-prev', role: 'customer' }]);
  createFailStore.failCreateAuthUser = true;

  const createFailHarness = createResetHarness(createFailStore);
  const createFailRes = await resetInitialAdmin(
    {
      confirmEmail: INITIAL_ADMIN_EMAIL,
      password: 'ValidLongPassword!2026',
    },
    createFailHarness.deps
  );
  assert.equal(createFailRes.ok, false);
  assert.equal(createFailRes.code, 'AUTH_USER_CREATION_FAILED');
  assert.equal(createFailRes.deletedPreviousAuthUser, true);
  assert.equal(createFailRes.previousUserId, prevId);
  assert.equal(createFailStore.authUsers.size, 0);
  assert.equal(createFailStore.profiles.size, 0);
  assert.equal(createFailStore.userRoles.size, 0);

  // Re-running once Supabase Auth is healthy again completes cleanly
  createFailStore.failCreateAuthUser = false;
  const recoveryRes = await resetInitialAdmin(
    {
      confirmEmail: INITIAL_ADMIN_EMAIL,
      password: 'ValidLongPassword!2026',
    },
    createFailHarness.deps
  );
  assert.equal(recoveryRes.ok, true);
  assert.equal(recoveryRes.role, 'super_admin');
  assert.notEqual(recoveryRes.userId, prevId);

  // 3. DB profile insert failure rolls back and deletes newly created Auth user
  const dbFailStore = createEmptyStore();
  dbFailStore.simulateAuthTriggerCreatesProfile = false;
  dbFailStore.failProfileInsert = true;
  const dbFailHarness = createResetHarness(dbFailStore);
  const dbFailRes = await resetInitialAdmin(
    {
      confirmEmail: INITIAL_ADMIN_EMAIL,
      password: 'ValidLongPassword!2026',
    },
    dbFailHarness.deps
  );
  assert.equal(dbFailRes.ok, false);
  assert.equal(dbFailRes.code, 'RESET_TRANSACTION_FAILED');
  assert.equal(dbFailStore.authUsers.size, 0);
  assert.equal(dbFailStore.profiles.size, 0);
  assert.equal(dbFailHarness.deletedUserIds.length, 1);
});

test('Reset administrator account can sign in on https://admin.zoomex-one.com and access admin routes', async () => {
  const store = createEmptyStore();
  const { deps } = createResetHarness(store);
  const resetPassword = 'ResetLoginVerify!2026';

  const resetRes = await resetInitialAdmin(
    {
      confirmEmail: INITIAL_ADMIN_EMAIL,
      password: resetPassword,
    },
    deps
  );
  assert.equal(resetRes.ok, true);
  const resetUserId = resetRes.userId!;

  const sessionDeps: AuthMiddlewareDependencies = {
    hasDatabase: () => true,
    getSupabaseAdmin: () => ({
      auth: {
        getUser: async (jwt: string) =>
          jwt === 'fresh-reset-admin-jwt'
            ? { data: { user: { id: resetUserId } }, error: null }
            : { data: { user: null }, error: { message: 'invalid' } },
        admin: { signOut: async () => ({}) },
      },
    }),
    getSupabaseAuth: () => ({
      auth: { refreshSession: async () => ({ data: { session: null }, error: null }) },
    }),
    queryAccountStatus: async () => store.profiles.get(resetUserId)?.account_status ?? null,
    queryAuthenticatedProfile: async () => {
      const p = store.profiles.get(resetUserId);
      const r = store.userRoles.get(resetUserId)?.[0]?.role ?? 'customer';
      if (!p) return null;
      return {
        id: p.id,
        public_user_id: p.public_user_id,
        email: p.email,
        full_name: p.full_name,
        phone: null,
        totp_enabled: false,
        account_status: p.account_status,
        kyc_status: p.kyc_status,
        preferred_language: p.preferred_language,
        referral_code: p.referral_code,
        created_at: '2026-12-02T22:00:00.000Z',
        role: r,
      };
    },
  };

  const { router: authRouter } = createAuthRouterWithLimiters({
    sessionDeps,
    fetchBalancesForUser: async () => [],
    authService: {
      isBackendReady: () => true,
      signInWithPassword: async ({ email, password }) => {
        const u = store.authUsers.get(resetUserId);
        if (u && u.email === email && u.password === password) {
          return {
            data: {
              session: {
                access_token: 'fresh-reset-admin-jwt',
                refresh_token: 'fresh-reset-admin-refresh',
                expires_in: 3600,
              },
              user: { id: resetUserId, email_confirmed_at: '2026-01-01T00:00:00.000Z' },
            },
            error: null,
          };
        }
        return { data: { session: null, user: null }, error: { message: 'Invalid login' } };
      },
      signOut: async () => ({}),
      fetchAccountSnapshot: async () => {
        const p = store.profiles.get(resetUserId)!;
        return {
          profile: {
            id: p.id,
            publicUserId: p.public_user_id,
            email: p.email,
            fullName: p.full_name,
            phone: null,
            twoFactorEnabled: false,
            accountStatus: p.account_status,
            kycStatus: p.kyc_status,
            preferredLanguage: p.preferred_language,
            referralCode: p.referral_code,
            createdAt: '2026-12-02T22:00:00.000Z',
          },
          role: store.userRoles.get(resetUserId)![0].role,
          balances: [],
        };
      },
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
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: {
        'x-forwarded-host': 'admin.zoomex-one.com',
        'x-forwarded-proto': 'https',
        origin: 'https://admin.zoomex-one.com',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        identifier: INITIAL_ADMIN_EMAIL,
        password: resetPassword,
      }),
    });
    assert.equal(loginRes.status, 200);
    const body = (await loginRes.json()) as { ok: boolean; data: { role: AppRole } };
    assert.equal(body.data.role, 'super_admin');

    const secRes = await fetch(`${baseUrl}/api/admin/security/provider-status`, {
      headers: {
        'x-forwarded-host': 'admin.zoomex-one.com',
        'x-forwarded-proto': 'https',
        cookie: 'sb_access_token=fresh-reset-admin-jwt',
      },
    });
    assert.equal(secRes.status, 200);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve()))
    );
  }
});
