import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { User } from '@supabase/supabase-js';
import type { PoolClient, QueryResult, QueryResultRow } from 'pg';
import {
  ADMIN_SEEDER_AUDIT_ACTION,
  ADMIN_SEEDER_RECOVERY_COMMAND,
  ADMIN_SEEDER_TARGET_EMAIL,
  ADMIN_SEEDER_TARGET_ROLE,
  AdminSeeder,
  type AdminSeederDependencies,
} from './AdminSeeder';
import { createApiApp } from '../app';
import { createAuthRouterWithLimiters } from '../routes/auth';
import { createRequireAuth, type AuthMiddlewareDependencies } from '../middleware/auth';
import type { AccountStatus, AppRole } from '../../src/types/domain';

const EXPECTED_CATALOG_ASSETS = ['USDT', 'BTC', 'ETH', 'XRP', 'LTC', 'BCH', 'TRX', 'SOL'];

interface MockSeederStore {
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

function createEmptySeederStore(): MockSeederStore {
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

function createSeederHarness(store: MockSeederStore) {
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

    if (
      text.startsWith('SELECT') &&
      text.includes('FROM public.profiles') &&
      text.includes('WHERE id = $1')
    ) {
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

    const uid = String(params[0] ?? '');

    if (text.includes('FROM public.wallet_balances WHERE user_id = $1') && text.includes('COUNT(*)')) {
      operationTrace.push('check_wallet_balances');
      const cnt = store.walletBalances.filter(
        (w) => w.user_id === uid && (w.available > 0 || w.reserved > 0)
      ).length;
      return qr([{ cnt }], 1);
    }
    if (
      text.includes('SELECT asset_symbol') &&
      text.includes('FROM public.wallet_balances') &&
      text.includes('WHERE user_id = $1')
    ) {
      const rows = store.walletBalances
        .filter((w) => w.user_id === uid)
        .map((w) => ({ asset_symbol: w.asset_symbol }))
        .sort((a, b) => a.asset_symbol.localeCompare(b.asset_symbol));
      return qr(rows, rows.length);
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
          a.action !== 'INITIAL_SUPER_ADMIN_RESET' &&
          a.action !== ADMIN_SEEDER_AUDIT_ACTION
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
      for (const symbol of EXPECTED_CATALOG_ASSETS) {
        if (!store.walletBalances.some((w) => w.user_id === uid && w.asset_symbol === symbol)) {
          store.walletBalances.push({ user_id: uid, asset_symbol: symbol, available: 0, reserved: 0 });
        }
      }
      return qr([], EXPECTED_CATALOG_ASSETS.length);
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

  const deps: AdminSeederDependencies = {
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
      const id = `00000000-0000-4000-a000-${String(seq++).padStart(12, '0')}`;
      const newUser: User & { password?: string } = {
        id,
        app_metadata: {},
        user_metadata: params.user_metadata,
        aud: 'authenticated',
        created_at: '2026-12-02T23:00:00.000Z',
        email: params.email,
        email_confirmed_at: params.email_confirm ? '2026-12-02T23:00:00.000Z' : undefined,
        password: params.password,
      };
      store.authUsers.set(id, newUser);
      if (store.simulateAuthTriggerCreatesProfile) {
        store.profiles.set(id, {
          id,
          public_user_id: String(300000000 + seq),
          email: params.email,
          full_name: String(params.user_metadata.full_name ?? 'Platform Administrator'),
          account_status: 'active',
          kyc_status: 'not_submitted',
          preferred_language: 'English',
          referral_code: `FD-SEED${seq}`,
          closed_at: null,
        });
        store.userRoles.set(id, [{ id: `role-trg-${seq}`, role: 'customer' }]);
        for (const symbol of EXPECTED_CATALOG_ASSETS) {
          store.walletBalances.push({ user_id: id, asset_symbol: symbol, available: 0, reserved: 0 });
        }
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

test('AdminSeeder fresh creation: creates Auth user with confirmed email, active profile, super_admin role, and zeroed wallets', async () => {
  const store = createEmptySeederStore();
  store.simulateAuthTriggerCreatesProfile = false; // verifies AdminSeeder creates profile/wallets directly too
  const { deps, logs, deletedUserIds } = createSeederHarness(store);
  const seeder = new AdminSeeder(deps);

  const res = await seeder.run();
  assert.equal(res.ok, true);
  assert.equal(res.action, 'created');
  assert.equal(res.deletedPreviousAuthUser, false);
  assert.equal(res.email, ADMIN_SEEDER_TARGET_EMAIL);
  assert.equal(res.role, ADMIN_SEEDER_TARGET_ROLE);
  assert.equal(res.accountStatus, 'active');
  assert.equal(res.emailConfirmed, true);
  assert.deepEqual(deletedUserIds, []);

  const authUser = store.authUsers.get(res.userId!);
  assert.ok(authUser);
  assert.equal(authUser.email, 'coin.base.officially01@gmail.com');
  assert.equal(authUser.password, AdminSeeder.resolveConfiguredPassword());
  assert.ok(authUser.email_confirmed_at);

  const profile = store.profiles.get(res.userId!);
  assert.ok(profile);
  assert.equal(profile.account_status, 'active');
  assert.equal(profile.kyc_status, 'not_submitted');

  assert.deepEqual(
    (store.userRoles.get(res.userId!) ?? []).map((r) => r.role),
    ['super_admin']
  );

  const wallets = store.walletBalances.filter((w) => w.user_id === res.userId!);
  assert.equal(wallets.length, EXPECTED_CATALOG_ASSETS.length);
  for (const w of wallets) {
    assert.equal(w.available, 0);
    assert.equal(w.reserved, 0);
  }

  const audit = store.auditLogs.at(-1);
  assert.ok(audit);
  assert.equal(audit.action, ADMIN_SEEDER_AUDIT_ACTION);
  assert.ok(!logs.join('\n').includes(AdminSeeder.resolveConfiguredPassword()));
  assert.ok(!audit.details.includes(AdminSeeder.resolveConfiguredPassword()));
});

test('AdminSeeder existing account reset: checks run before delete, deletes old Auth user, generates fresh UUID, initializes wallets, and preserves unrelated users', async () => {
  const store = createEmptySeederStore();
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
    full_name: 'Old Admin',
    account_status: 'active',
    kyc_status: 'not_submitted',
    preferred_language: 'English',
    referral_code: 'FD-OLD001',
    closed_at: null,
  });
  store.userRoles.set(oldAdminId, [{ id: 'role-old', role: 'customer' }]);
  store.walletBalances.push({ user_id: oldAdminId, asset_symbol: 'USDT', available: 0, reserved: 0 });

  // Unrelated customer + financial/audit history must remain completely untouched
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
  store.ledgerTransactions.push({ user_id: otherUserId });
  store.auditLogs.push({
    admin_user_id: otherUserId,
    action: 'OTHER_AUDIT_RECORD',
    details: 'Must never be removed',
  });

  const { deps, deletedUserIds, operationTrace } = createSeederHarness(store);
  const seeder = new AdminSeeder(deps);
  const res = await seeder.run();

  assert.equal(res.ok, true);
  assert.equal(res.action, 'deleted_and_recreated');
  assert.equal(res.deletedPreviousAuthUser, true);
  assert.equal(res.previousUserId, oldAdminId);
  assert.ok(res.userId && res.userId !== oldAdminId);
  assert.equal(res.role, 'super_admin');
  assert.deepEqual(deletedUserIds, [oldAdminId]);

  const deleteIdx = operationTrace.indexOf(`delete_auth_user:${oldAdminId}`);
  const checkAuditIdx = operationTrace.indexOf('check_admin_audit_logs');
  const createIdx = operationTrace.indexOf('create_auth_user');
  assert.ok(checkAuditIdx !== -1 && deleteIdx !== -1 && checkAuditIdx < deleteIdx);
  assert.ok(createIdx !== -1 && deleteIdx < createIdx);

  assert.equal(store.authUsers.has(oldAdminId), false);
  assert.equal(store.authUsers.has(otherUserId), true);
  assert.equal(store.profiles.has(otherUserId), true);
  assert.equal(store.ledgerTransactions.length, 1);
  assert.equal(store.auditLogs.length, 2);
});

test('AdminSeeder refuses targeting or deleting unrelated users', async () => {
  const store = createEmptySeederStore();
  const otherId = '33333333-3333-4333-8333-333333333333';
  store.authUsers.set(otherId, {
    id: otherId,
    app_metadata: {},
    user_metadata: {},
    aud: 'authenticated',
    created_at: '2026-12-01T00:00:00.000Z',
    email: 'unrelated@zoomex-one.com',
  });

  const { deps, deletedUserIds } = createSeederHarness(store);
  const seeder = new AdminSeeder(deps);

  const wrongEmailRes = await seeder.run({ targetEmail: 'unrelated@zoomex-one.com' });
  assert.equal(wrongEmailRes.ok, false);
  assert.equal(wrongEmailRes.code, 'UNAUTHORIZED_EMAIL');

  const wrongRoleRes = await seeder.run({ role: 'finance_admin' });
  assert.equal(wrongRoleRes.ok, false);
  assert.equal(wrongRoleRes.code, 'UNAUTHORIZED_ROLE');

  const poisonedSeeder = new AdminSeeder({
    ...deps,
    findAuthUserByEmail: async () => store.authUsers.get(otherId) ?? null,
  });
  const poisonedRes = await poisonedSeeder.run();
  assert.equal(poisonedRes.ok, false);
  assert.equal(poisonedRes.code, 'UNAUTHORIZED_EMAIL');

  assert.deepEqual(deletedUserIds, []);
  assert.equal(store.authUsers.has(otherId), true);
});

test('AdminSeeder stops safely when unexpected financial or operational data exists', async () => {
  const store = createEmptySeederStore();
  const adminId = '44444444-4444-4444-8444-444444444444';
  store.authUsers.set(adminId, {
    id: adminId,
    app_metadata: {},
    user_metadata: {},
    aud: 'authenticated',
    created_at: '2026-12-01T00:00:00.000Z',
    email: ADMIN_SEEDER_TARGET_EMAIL,
  });
  store.profiles.set(adminId, {
    id: adminId,
    public_user_id: '100000009',
    email: ADMIN_SEEDER_TARGET_EMAIL,
    full_name: 'Admin',
    account_status: 'active',
    kyc_status: 'not_submitted',
    preferred_language: 'English',
    referral_code: 'FD-TEST09',
    closed_at: null,
  });
  store.walletBalances.push({ user_id: adminId, asset_symbol: 'BTC', available: 0.5, reserved: 0 });
  store.spotOrders.push({ user_id: adminId });
  store.ledgerTransactions.push({ user_id: adminId });

  const { deps, deletedUserIds } = createSeederHarness(store);
  const seeder = new AdminSeeder(deps);
  const res = await seeder.run();

  assert.equal(res.ok, false);
  assert.equal(res.code, 'UNEXPECTED_ASSOCIATED_DATA');
  assert.ok((res.unexpectedData ?? []).some((d) => d.table === 'wallet_balances (non-zero)'));
  assert.ok((res.unexpectedData ?? []).some((d) => d.table === 'spot_orders'));
  assert.ok((res.unexpectedData ?? []).some((d) => d.table === 'ledger_transactions'));
  assert.deepEqual(deletedUserIds, []);
  assert.equal(store.authUsers.has(adminId), true);
  assert.equal(store.profiles.has(adminId), true);
});

test('AdminSeeder failure handling: post-delete Auth failure reports recovery command and recovers on re-run, and DB failure rolls back new Auth user', async () => {
  // 1. Auth deletion succeeds, then createAuthUser fails -> reports safe recovery path & recovers cleanly on re-run
  const store = createEmptySeederStore();
  const prevId = '55555555-5555-4555-8555-555555555555';
  store.authUsers.set(prevId, {
    id: prevId,
    app_metadata: {},
    user_metadata: {},
    aud: 'authenticated',
    created_at: '2026-12-01T00:00:00.000Z',
    email: ADMIN_SEEDER_TARGET_EMAIL,
  });
  store.profiles.set(prevId, {
    id: prevId,
    public_user_id: '100000010',
    email: ADMIN_SEEDER_TARGET_EMAIL,
    full_name: 'Old',
    account_status: 'active',
    kyc_status: 'not_submitted',
    preferred_language: 'English',
    referral_code: 'FD-OLD10',
    closed_at: null,
  });
  store.userRoles.set(prevId, [{ id: 'role-prev', role: 'customer' }]);
  store.failCreateAuthUser = true;

  const harness = createSeederHarness(store);
  const seeder = new AdminSeeder(harness.deps);
  const failRes = await seeder.run();

  assert.equal(failRes.ok, false);
  assert.equal(failRes.code, 'AUTH_USER_CREATION_FAILED');
  assert.equal(failRes.deletedPreviousAuthUser, true);
  assert.equal(failRes.previousUserId, prevId);
  assert.equal(failRes.recoveryCommand, ADMIN_SEEDER_RECOVERY_COMMAND);
  assert.equal(store.authUsers.size, 0);
  assert.equal(store.profiles.size, 0);

  store.failCreateAuthUser = false;
  const recoveryRes = await seeder.run();
  assert.equal(recoveryRes.ok, true);
  assert.equal(recoveryRes.action, 'created');
  assert.equal(recoveryRes.role, 'super_admin');
  assert.notEqual(recoveryRes.userId, prevId);

  // 2. DB failure after Auth creation rolls back DB and deletes newly created Auth user
  const dbFailStore = createEmptySeederStore();
  dbFailStore.simulateAuthTriggerCreatesProfile = false;
  dbFailStore.failProfileInsert = true;
  const dbHarness = createSeederHarness(dbFailStore);
  const dbFailRes = await new AdminSeeder(dbHarness.deps).run();

  assert.equal(dbFailRes.ok, false);
  assert.equal(dbFailRes.code, 'SEEDER_TRANSACTION_FAILED');
  assert.equal(dbFailRes.recoveryCommand, ADMIN_SEEDER_RECOVERY_COMMAND);
  assert.equal(dbFailStore.authUsers.size, 0);
  assert.equal(dbFailStore.profiles.size, 0);
  assert.equal(dbHarness.deletedUserIds.length, 1);
});

test('Seeded super_admin authenticates through https://admin.zoomex-one.com while main-domain admin API access remains blocked', async () => {
  const store = createEmptySeederStore();
  const { deps } = createSeederHarness(store);
  const seedRes = await new AdminSeeder(deps).run();
  assert.equal(seedRes.ok, true);

  const seededUserId = seedRes.userId!;
  const configuredPassword = AdminSeeder.resolveConfiguredPassword();

  const sessionDeps: AuthMiddlewareDependencies = {
    hasDatabase: () => true,
    getSupabaseAdmin: () => ({
      auth: {
        getUser: async (jwt: string) =>
          jwt === 'seeded-admin-jwt'
            ? { data: { user: { id: seededUserId } }, error: null }
            : { data: { user: null }, error: { message: 'invalid' } },
        admin: { signOut: async () => ({}) },
      },
    }),
    getSupabaseAuth: () => ({
      auth: { refreshSession: async () => ({ data: { session: null }, error: null }) },
    }),
    queryAccountStatus: async () => store.profiles.get(seededUserId)?.account_status ?? null,
    queryAuthenticatedProfile: async () => {
      const p = store.profiles.get(seededUserId);
      const r = store.userRoles.get(seededUserId)?.[0]?.role ?? 'customer';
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
        created_at: '2026-12-02T23:00:00.000Z',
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
        const u = store.authUsers.get(seededUserId);
        if (u && u.email === email && u.password === password) {
          return {
            data: {
              session: {
                access_token: 'seeded-admin-jwt',
                refresh_token: 'seeded-admin-refresh',
                expires_in: 3600,
              },
              user: { id: seededUserId, email_confirmed_at: '2026-01-01T00:00:00.000Z' },
            },
            error: null,
          };
        }
        return { data: { session: null, user: null }, error: { message: 'Invalid login' } };
      },
      signOut: async () => ({}),
      fetchAccountSnapshot: async () => {
        const p = store.profiles.get(seededUserId)!;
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
            createdAt: '2026-12-02T23:00:00.000Z',
          },
          role: store.userRoles.get(seededUserId)![0].role,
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
        identifier: ADMIN_SEEDER_TARGET_EMAIL,
        password: configuredPassword,
      }),
    });
    assert.equal(loginRes.status, 200);
    const body = (await loginRes.json()) as { ok: boolean; data: { role: AppRole } };
    assert.equal(body.data.role, 'super_admin');

    const adminHostRes = await fetch(`${baseUrl}/api/admin/security/provider-status`, {
      headers: {
        'x-forwarded-host': 'admin.zoomex-one.com',
        'x-forwarded-proto': 'https',
        cookie: 'sb_access_token=seeded-admin-jwt',
      },
    });
    assert.equal(adminHostRes.status, 200);

    const mainHostRes = await fetch(`${baseUrl}/api/admin/security/provider-status`, {
      headers: {
        'x-forwarded-host': 'zoomex-one.com',
        'x-forwarded-proto': 'https',
        cookie: 'sb_access_token=seeded-admin-jwt',
      },
    });
    assert.equal(mainHostRes.status, 403);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve()))
    );
  }
});
