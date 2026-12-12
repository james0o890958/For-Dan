import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { RequestHandler } from 'express';
import type { Pool, PoolClient, QueryResult } from 'pg';
import { createApiApp } from './app';
import { deriveEffectiveKycStatus } from '../src/utils/kycStatus';
import type {
  AccountStatus,
  AppRole,
  KycStatus,
  KycSubmission,
  Profile,
} from '../src/types/domain';

test('KYC status derivation: customers without actual submission default to not_submitted', () => {
  const profile: Pick<Profile, 'id' | 'kycStatus'> = {
    id: 'user-001',
    kycStatus: 'pending',
  };

  assert.equal(
    deriveEffectiveKycStatus(profile, []),
    'not_submitted',
    'Unsubmitted profile must not show pending review'
  );
});

test('KYC status transitions: pending, approved, rejected, and resubmission after rejection follow latest submission', () => {
  const profile: Pick<Profile, 'id' | 'kycStatus'> = {
    id: 'user-002',
    kycStatus: 'not_submitted',
  };
  const submissions: Pick<KycSubmission, 'userId' | 'status' | 'submittedAt'>[] = [];

  // 1. Customer submits KYC -> pending
  submissions.push({
    userId: 'user-002',
    status: 'pending',
    submittedAt: '2026-01-01T10:00:00.000Z',
  });
  assert.equal(deriveEffectiveKycStatus(profile, submissions), 'pending');

  // 2. Admin rejects first submission -> rejected
  submissions[0].status = 'rejected';
  assert.equal(deriveEffectiveKycStatus(profile, submissions), 'rejected');

  // 3. Customer resubmits new KYC application -> pending overrides older rejected submission
  submissions.push({
    userId: 'user-002',
    status: 'pending',
    submittedAt: '2026-01-02T10:00:00.000Z',
  });
  assert.equal(deriveEffectiveKycStatus(profile, submissions), 'pending');

  // 4. Admin approves latest submission -> approved
  submissions[1].status = 'approved';
  assert.equal(deriveEffectiveKycStatus(profile, submissions), 'approved');
});

interface PgProfileRow {
  id: string;
  public_user_id: string;
  email: string;
  full_name: string;
  phone: string | null;
  totp_enabled: boolean;
  account_status: AccountStatus;
  kyc_status: KycStatus;
  preferred_language: string;
  referral_code: string | null;
  created_at: Date;
}

interface PgRoleRow {
  id: string;
  user_id: string;
  role: AppRole;
  assigned_by: string | null;
  created_at: Date;
}

interface PgKycRow {
  id: string;
  user_id: string;
  provider_name: string;
  provider_applicant_id: string | null;
  full_name: string;
  country: string;
  document_type: 'National ID' | 'Passport' | 'Driver License';
  document_number_hash: string;
  sanctions_status: 'pending' | 'clear' | 'match';
  liveness_passed: boolean;
  status: 'pending' | 'approved' | 'rejected';
  rejection_reason: string | null;
  reviewed_by: string | null;
  reviewed_at: Date | null;
  submitted_at: Date;
}

interface PgMarketSettingsRow {
  id: number;
  provider_name: string;
  provider_status: 'live' | 'delayed' | 'unavailable';
  refresh_interval_seconds: number;
  updated_by: string | null;
  updated_at: Date;
}

interface PgAuditLogRow {
  id: string;
  admin_user_id: string;
  admin_label: string;
  action: string;
  affected_user_id: string | null;
  affected_public_user_id: string | null;
  record_type: string;
  record_id: string;
  details: string;
  created_at: Date;
}

interface PgNotificationRow {
  id: string;
  campaign_id: string | null;
  user_id: string;
  title: string;
  message: string;
  category: string;
  is_read: boolean;
  read_at: Date | null;
  created_at: Date;
}

function createSchemaStrictKycTestPool() {
  const customerId = '11111111-1111-4111-8111-111111111111';
  const adminId = '22222222-2222-4222-8222-222222222222';
  let seqMs = Date.UTC(2026, 5, 1, 12, 0, 0);

  const state = {
    profiles: [
      {
        id: customerId,
        public_user_id: '216378127',
        email: 'kyctest.customer@example.com',
        full_name: 'Test KYC Customer',
        phone: null,
        totp_enabled: false,
        account_status: 'active' as AccountStatus,
        kyc_status: 'not_submitted' as KycStatus,
        preferred_language: 'en',
        referral_code: null,
        created_at: new Date('2026-05-01T00:00:00.000Z'),
      },
      {
        id: adminId,
        public_user_id: '900000001',
        email: 'compliance.admin@zoomex-one.com',
        full_name: 'Compliance Operator',
        phone: null,
        totp_enabled: true,
        account_status: 'active' as AccountStatus,
        kyc_status: 'approved' as KycStatus,
        preferred_language: 'en',
        referral_code: null,
        created_at: new Date('2026-05-01T00:00:00.000Z'),
      },
    ] satisfies PgProfileRow[],
    userRoles: [
      {
        id: '33333333-3333-4333-8333-333333333331',
        user_id: customerId,
        role: 'customer' as AppRole,
        assigned_by: null,
        created_at: new Date('2026-05-01T00:00:00.000Z'),
      },
      {
        id: '33333333-3333-4333-8333-333333333332',
        user_id: adminId,
        role: 'compliance_admin' as AppRole,
        assigned_by: adminId,
        created_at: new Date('2026-05-01T00:00:00.000Z'),
      },
    ] satisfies PgRoleRow[],
    kycSubmissions: [] as PgKycRow[],
    marketSettings: {
      id: 1,
      provider_name: 'Kraken Spot Market Feed',
      provider_status: 'live',
      refresh_interval_seconds: 10,
      updated_by: null,
      updated_at: new Date('2026-05-01T00:00:00.000Z'),
    } as PgMarketSettingsRow,
    adminAuditLogs: [] as PgAuditLogRow[],
    notifications: [] as PgNotificationRow[],
  };

  function makeResult<T extends Record<string, unknown>>(rows: T[]): QueryResult<T> {
    return {
      command: 'SELECT',
      rowCount: rows.length,
      oid: 0,
      fields: [],
      rows,
    };
  }

  async function runSql(text: string, params: unknown[] = []): Promise<QueryResult<Record<string, unknown>>> {
    const sql = text.replace(/\s+/g, ' ').trim();

    if (/^(BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE SAVEPOINT|ROLLBACK TO SAVEPOINT)/i.test(sql)) {
      return makeResult([]);
    }
    if (/^SET TRANSACTION/i.test(sql) || /acquire_user_account_lock/i.test(sql)) {
      return makeResult([]);
    }

    // Schema guard matching db/migrations/010_simplified_platform_upgrade.sql:
    // public.market_settings has updated_at, NOT last_synced_at.
    if (/FROM\s+public\.market_settings|UPDATE\s+public\.market_settings/i.test(sql)) {
      const strippedAlias = sql.replace(/\bAS\s+last_synced_at\b/gi, '');
      if (/\blast_synced_at\b/i.test(strippedAlias)) {
        const err = new Error('column "last_synced_at" of relation "market_settings" does not exist') as Error & {
          code?: string;
        };
        err.code = '42703';
        throw err;
      }

      if (/^UPDATE\s+public\.market_settings/i.test(sql)) {
        const [providerName, providerStatus, refreshIntervalSeconds, updatedBy] = params as [
          string,
          'live' | 'delayed' | 'unavailable',
          number,
          string,
        ];
        state.marketSettings = {
          ...state.marketSettings,
          provider_name: providerName,
          provider_status: providerStatus,
          refresh_interval_seconds: refreshIntervalSeconds,
          updated_by: updatedBy,
          updated_at: new Date((seqMs += 1000)),
        };
        return makeResult([
          {
            provider_name: state.marketSettings.provider_name,
            provider_status: state.marketSettings.provider_status,
            refresh_interval_seconds: state.marketSettings.refresh_interval_seconds,
            last_synced_at: state.marketSettings.updated_at.toISOString(),
          },
        ]);
      }

      if (/SELECT \* FROM public\.market_settings/i.test(sql)) {
        return makeResult([{ ...state.marketSettings }]);
      }

      return makeResult([
        {
          provider_name: state.marketSettings.provider_name,
          provider_status: state.marketSettings.provider_status,
          refresh_interval_seconds: state.marketSettings.refresh_interval_seconds,
          last_synced_at: state.marketSettings.updated_at.toISOString(),
        },
      ]);
    }

    // public.profiles queries
    if (/FROM public\.profiles WHERE id = \$1/i.test(sql)) {
      const id = String(params[0]);
      const p = state.profiles.find((row) => row.id === id);
      if (!p) return makeResult([]);
      return makeResult([
        {
          ...p,
          created_at: p.created_at.toISOString(),
        },
      ]);
    }

    if (/FROM public\.profiles ORDER BY created_at DESC/i.test(sql)) {
      const sorted = [...state.profiles].sort((a, b) => b.created_at.getTime() - a.created_at.getTime());
      return makeResult(
        sorted.map((p) => ({
          ...p,
          created_at: p.created_at.toISOString(),
        }))
      );
    }

    if (/^UPDATE public\.profiles SET kyc_status = 'pending' WHERE id = \$1$/i.test(sql)) {
      const id = String(params[0]);
      const p = state.profiles.find((row) => row.id === id);
      if (p) p.kyc_status = 'pending';
      return makeResult([]);
    }

    if (/^UPDATE public\.profiles SET kyc_status = \$2 WHERE id = \$1$/i.test(sql)) {
      const [id, status] = params as [string, KycStatus];
      const p = state.profiles.find((row) => row.id === id);
      if (p) p.kyc_status = status;
      return makeResult([]);
    }

    // public.user_roles
    if (/FROM public\.user_roles ORDER BY created_at ASC/i.test(sql)) {
      return makeResult(
        state.userRoles.map((r) => ({
          ...r,
          created_at: r.created_at.toISOString(),
        }))
      );
    }

    // public.kyc_submissions
    if (/SELECT id FROM public\.kyc_submissions WHERE user_id = \$1 AND status = 'pending'/i.test(sql)) {
      const uid = String(params[0]);
      const pending = state.kycSubmissions.find((k) => k.user_id === uid && k.status === 'pending');
      return makeResult(pending ? [{ id: pending.id }] : []);
    }

    if (/INSERT INTO public\.kyc_submissions/i.test(sql)) {
      const [id, userId, applicantId, fullName, country, docType, docHash] = params as [
        string,
        string,
        string,
        string,
        string,
        'National ID' | 'Passport' | 'Driver License',
        string,
      ];
      const livenessMatch = sql.match(/VALUES\s*\([^)]*'pending'\s*,\s*(TRUE|FALSE)\s*,\s*'pending'\)/i);
      const livenessPassed = livenessMatch ? livenessMatch[1].toUpperCase() === 'TRUE' : false;

      const row: PgKycRow = {
        id,
        user_id: userId,
        provider_name: 'Compliance Review Desk',
        provider_applicant_id: applicantId,
        full_name: fullName,
        country,
        document_type: docType,
        document_number_hash: docHash,
        sanctions_status: 'pending',
        liveness_passed: livenessPassed,
        status: 'pending',
        rejection_reason: null,
        reviewed_by: null,
        reviewed_at: null,
        submitted_at: new Date((seqMs += 1000)),
      };
      state.kycSubmissions.push(row);
      return makeResult([
        {
          ...row,
          reviewed_at: null,
          submitted_at: row.submitted_at.toISOString(),
        },
      ]);
    }

    if (/FROM public\.kyc_submissions WHERE user_id = \$1 ORDER BY submitted_at DESC/i.test(sql)) {
      const uid = String(params[0]);
      const rows = state.kycSubmissions
        .filter((k) => k.user_id === uid)
        .sort((a, b) => b.submitted_at.getTime() - a.submitted_at.getTime());
      return makeResult(
        rows.map((r) => ({
          ...r,
          reviewed_at: r.reviewed_at ? r.reviewed_at.toISOString() : null,
          submitted_at: r.submitted_at.toISOString(),
        }))
      );
    }

    if (/FROM public\.kyc_submissions (WHERE status = \$1 )?ORDER BY submitted_at DESC/i.test(sql)) {
      const statusFilter = params.length > 0 ? String(params[0]) : null;
      const rows = state.kycSubmissions
        .filter((k) => (!statusFilter ? true : k.status === statusFilter))
        .sort((a, b) => b.submitted_at.getTime() - a.submitted_at.getTime());
      return makeResult(
        rows.map((r) => ({
          ...r,
          reviewed_at: r.reviewed_at ? r.reviewed_at.toISOString() : null,
          submitted_at: r.submitted_at.toISOString(),
        }))
      );
    }

    if (/SELECT \* FROM public\.kyc_submissions WHERE id = \$1 FOR UPDATE/i.test(sql)) {
      const id = String(params[0]);
      const row = state.kycSubmissions.find((k) => k.id === id);
      return makeResult(row ? [{ ...row }] : []);
    }

    if (/UPDATE public\.kyc_submissions SET status = \$2/i.test(sql)) {
      const [id, status, rejectionReason, reviewedBy] = params as [
        string,
        'approved' | 'rejected',
        string | null,
        string,
      ];
      const row = state.kycSubmissions.find((k) => k.id === id);
      if (!row) return makeResult([]);
      row.status = status;
      row.rejection_reason = rejectionReason;
      row.reviewed_by = reviewedBy;
      row.reviewed_at = new Date((seqMs += 1000));
      return makeResult([
        {
          ...row,
          reviewed_at: row.reviewed_at.toISOString(),
          submitted_at: row.submitted_at.toISOString(),
        },
      ]);
    }

    // Wallet summary / bootstrap supporting tables
    if (/FROM public\.wallet_balances/i.test(sql)) {
      return makeResult([]);
    }
    if (/FROM public\.deposit_addresses/i.test(sql)) {
      return makeResult([]);
    }
    if (/FROM public\.deposit_address_requests/i.test(sql)) {
      return makeResult([]);
    }
    if (/FROM public\.assets/i.test(sql)) {
      return makeResult([]);
    }
    if (/FROM public\.networks/i.test(sql)) {
      return makeResult([]);
    }
    if (/FROM public\.trading_pairs/i.test(sql)) {
      return makeResult([]);
    }
    if (/FROM public\.reconciliation_runs/i.test(sql)) {
      return makeResult([]);
    }
    if (/FROM public\.notification_campaigns/i.test(sql)) {
      return makeResult([]);
    }

    if (/INSERT INTO public\.notifications/i.test(sql)) {
      const userId = String(params[0]);
      const title =
        params.length >= 2
          ? String(params[1])
          : 'KYC Documents Submitted';
      const message =
        params.length >= 3
          ? String(params[2])
          : 'Your identity verification submission is queued for compliance review.';
      const category = params.length >= 4 ? String(params[3]) : 'KYC';
      state.notifications.push({
        id: crypto.randomUUID(),
        campaign_id: null,
        user_id: userId,
        title,
        message,
        category,
        is_read: false,
        read_at: null,
        created_at: new Date((seqMs += 1000)),
      });
      return makeResult([]);
    }

    if (/FROM public\.notifications WHERE user_id = \$1/i.test(sql)) {
      const uid = String(params[0]);
      const rows = state.notifications
        .filter((n) => n.user_id === uid)
        .sort((a, b) => b.created_at.getTime() - a.created_at.getTime());
      return makeResult(
        rows.map((n) => ({
          ...n,
          read_at: n.read_at ? n.read_at.toISOString() : null,
          created_at: n.created_at.toISOString(),
        }))
      );
    }

    if (/INSERT INTO public\.admin_audit_logs/i.test(sql)) {
      if (sql.includes('MARKET_SETTINGS_UPDATED')) {
        const [adminUserId, adminLabel, details] = params as [string, string, string];
        state.adminAuditLogs.push({
          id: crypto.randomUUID(),
          admin_user_id: adminUserId,
          admin_label: adminLabel,
          action: 'MARKET_SETTINGS_UPDATED',
          affected_user_id: null,
          affected_public_user_id: null,
          record_type: 'market_settings',
          record_id: '1',
          details,
          created_at: new Date((seqMs += 1000)),
        });
        return makeResult([]);
      }
      const [adminUserId, adminLabel, action, affectedUserId, affectedPublicUserId, recordId, details] =
        params as [string, string, string, string | null, string | null, string, string];
      state.adminAuditLogs.push({
        id: crypto.randomUUID(),
        admin_user_id: adminUserId,
        admin_label: adminLabel,
        action,
        affected_user_id: affectedUserId,
        affected_public_user_id: affectedPublicUserId,
        record_type: 'kyc_submissions',
        record_id: recordId,
        details,
        created_at: new Date((seqMs += 1000)),
      });
      return makeResult([]);
    }

    throw new Error(`Unexpected SQL in KYC integration test pool: ${sql}`);
  }

  const client: PoolClient = {
    query: (text: string | { text: string; values?: unknown[] }, values?: unknown[]) => {
      const qText = typeof text === 'string' ? text : text.text;
      const qValues = typeof text === 'string' ? values : text.values;
      return runSql(qText, qValues) as never;
    },
    release: () => undefined,
  } as unknown as PoolClient;

  const pool = {
    connect: async () => client,
    query: (text: string | { text: string; values?: unknown[] }, values?: unknown[]) => {
      const qText = typeof text === 'string' ? text : text.text;
      const qValues = typeof text === 'string' ? values : text.values;
      return runSql(qText, qValues) as never;
    },
  } as unknown as Pool;

  return { pool, state, ids: { customerId, adminId } };
}

test('End-to-end KYC submission-to-admin-review flow: persists in PostgreSQL, loads in admin KYC queue & bootstrap, supports rejection, resubmission, and approval', async () => {
  const { pool, state, ids } = createSchemaStrictKycTestPool();

  const authMiddleware: RequestHandler = (req, res, next) => {
    const uid = req.header('x-user-id');
    if (!uid) {
      res.status(401).json({ ok: false, code: 'UNAUTHORIZED', message: 'Authentication required.' });
      return;
    }
    const profile = state.profiles.find((p) => p.id === uid);
    const roleRow = state.userRoles.find((r) => r.user_id === uid);
    if (!profile) {
      res.status(401).json({ ok: false, code: 'UNAUTHORIZED', message: 'Unknown user.' });
      return;
    }
    req.auth = {
      userId: profile.id,
      publicUserId: profile.public_user_id,
      email: profile.email,
      fullName: profile.full_name,
      phone: profile.phone,
      twoFactorEnabled: profile.totp_enabled,
      accountStatus: profile.account_status,
      kycStatus: profile.kyc_status,
      preferredLanguage: profile.preferred_language,
      referralCode: profile.referral_code,
      createdAt: profile.created_at.toISOString(),
      role: roleRow?.role ?? 'customer',
      accessToken: 'test-token',
    };
    next();
  };

  const app = createApiApp({
    pool,
    authMiddleware,
    mainDomain: 'zoomex-one.com',
    adminDomain: 'admin.zoomex-one.com',
    mainOrigin: 'https://zoomex-one.com',
    adminOrigin: 'https://admin.zoomex-one.com',
    trustedProxyHops: false,
    isProduction: true,
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;

  async function requestJson<T = unknown>(
    host: 'zoomex-one.com' | 'admin.zoomex-one.com',
    method: string,
    path: string,
    opts?: { userId?: string; body?: unknown }
  ) {
    const payload = opts?.body !== undefined ? JSON.stringify(opts.body) : undefined;
    const headers: Record<string, string> = {
      Host: host,
    };
    if (opts?.userId) headers['x-user-id'] = opts.userId;
    if (payload !== undefined) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = String(Buffer.byteLength(payload));
      headers.Origin = `https://${host}`;
    }

    return new Promise<{
      status: number;
      body: { ok: boolean; code?: string; message?: string; data?: T };
    }>((resolve, reject) => {
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port,
          path,
          method,
          headers,
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () => {
            try {
              const json = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
                ok: boolean;
                code?: string;
                message?: string;
                data?: T;
              };
              resolve({ status: res.statusCode ?? 0, body: json });
            } catch (err) {
              reject(err);
            }
          });
        }
      );
      req.on('error', reject);
      if (payload !== undefined) req.write(payload);
      req.end();
    });
  }

  try {
    // 1. Customer submits a real KYC application on main domain
    const submitRes = await requestJson<KycSubmission>('zoomex-one.com', 'POST', '/api/kyc', {
      userId: ids.customerId,
      body: {
        fullName: 'Test KYC Customer',
        country: 'United States',
        documentType: 'Passport',
        documentNumber: 'P987654321',
      },
    });
    assert.equal(submitRes.status, 201);
    assert.equal(submitRes.body.ok, true);
    assert.ok(submitRes.body.data?.id);
    assert.equal(submitRes.body.data?.status, 'pending');
    assert.equal(submitRes.body.data?.sanctionsStatus, 'pending');
    assert.equal(submitRes.body.data?.livenessPassed, false, 'Must not fabricate liveness_passed = true on submission');

    const firstSubmissionId = submitRes.body.data!.id;

    // Verify PostgreSQL state directly
    assert.equal(state.kycSubmissions.length, 1);
    assert.equal(state.kycSubmissions[0].id, firstSubmissionId);
    assert.equal(state.kycSubmissions[0].user_id, ids.customerId);
    assert.equal(state.kycSubmissions[0].status, 'pending');
    assert.equal(state.profiles.find((p) => p.id === ids.customerId)?.kyc_status, 'pending');

    // Duplicate pending submission returns 409
    const dupRes = await requestJson('zoomex-one.com', 'POST', '/api/kyc', {
      userId: ids.customerId,
      body: {
        fullName: 'Test KYC Customer',
        country: 'United States',
        documentType: 'Passport',
        documentNumber: 'P987654321',
      },
    });
    assert.equal(dupRes.status, 409);
    assert.equal(dupRes.body.code, 'KYC_PENDING');

    // 2. Customer reads /api/kyc and /api/wallet/summary cleanly (schema-valid market_settings query)
    const [custKycRes, custWalletRes] = await Promise.all([
      requestJson<KycSubmission[]>('zoomex-one.com', 'GET', '/api/kyc', { userId: ids.customerId }),
      requestJson<{ profile: Profile; marketSettings: { lastSyncedAt: string } | null }>(
        'zoomex-one.com',
        'GET',
        '/api/wallet/summary',
        { userId: ids.customerId }
      ),
    ]);
    assert.equal(custKycRes.status, 200);
    assert.equal(custKycRes.body.data?.length, 1);
    assert.equal(custKycRes.body.data?.[0].id, firstSubmissionId);
    assert.equal(custKycRes.body.data?.[0].status, 'pending');
    assert.equal(custWalletRes.status, 200);
    assert.equal(custWalletRes.body.data?.profile.kycStatus, 'pending');
    assert.ok(custWalletRes.body.data?.marketSettings?.lastSyncedAt);

    // 3. Enforce domain separation & admin RBAC on /api/admin/kyc
    const mainDomainAdminRes = await requestJson('zoomex-one.com', 'GET', '/api/admin/kyc', {
      userId: ids.adminId,
    });
    assert.equal(mainDomainAdminRes.status, 403);
    assert.equal(mainDomainAdminRes.body.code, 'ADMIN_HOST_REQUIRED');

    const customerOnAdminHostRes = await requestJson('admin.zoomex-one.com', 'GET', '/api/admin/kyc', {
      userId: ids.customerId,
    });
    assert.equal(customerOnAdminHostRes.status, 403);
    assert.equal(customerOnAdminHostRes.body.code, 'FORBIDDEN');

    // 4. Admin fetches KYC queue, bootstrap, customers, and market-settings on admin domain
    const [adminKycRes, adminPendingKycRes, adminBootstrapRes, adminCustomersRes] = await Promise.all([
      requestJson<KycSubmission[]>('admin.zoomex-one.com', 'GET', '/api/admin/kyc', {
        userId: ids.adminId,
      }),
      requestJson<KycSubmission[]>('admin.zoomex-one.com', 'GET', '/api/admin/kyc?status=pending', {
        userId: ids.adminId,
      }),
      requestJson<{ kycSubmissions: KycSubmission[]; marketSettings: { lastSyncedAt: string } | null }>(
        'admin.zoomex-one.com',
        'GET',
        '/api/admin/bootstrap',
        { userId: ids.adminId }
      ),
      requestJson<{ profiles: Profile[] }>('admin.zoomex-one.com', 'GET', '/api/admin/customers', {
        userId: ids.adminId,
      }),
    ]);

    assert.equal(adminKycRes.status, 200);
    assert.equal(adminPendingKycRes.status, 200);
    assert.equal(adminBootstrapRes.status, 200);
    assert.equal(adminCustomersRes.status, 200);

    assert.equal(adminKycRes.body.data?.length, 1);
    assert.equal(adminKycRes.body.data?.[0].id, firstSubmissionId);
    assert.equal(adminPendingKycRes.body.data?.length, 1);
    assert.equal(adminPendingKycRes.body.data?.[0].id, firstSubmissionId);
    assert.equal(adminBootstrapRes.body.data?.kycSubmissions.length, 1);
    assert.equal(adminBootstrapRes.body.data?.kycSubmissions[0].id, firstSubmissionId);
    assert.ok(adminBootstrapRes.body.data?.marketSettings?.lastSyncedAt);

    const customerRow = adminCustomersRes.body.data?.profiles.find((p) => p.id === ids.customerId);
    assert.ok(customerRow);
    assert.equal(
      deriveEffectiveKycStatus(customerRow, adminKycRes.body.data!),
      'pending'
    );

    // PATCH /api/admin/market-settings must also use updated_at cleanly without failing
    const patchMsRes = await requestJson<{ providerStatus: string; lastSyncedAt: string }>(
      'admin.zoomex-one.com',
      'PATCH',
      '/api/admin/market-settings',
      {
        userId: ids.adminId,
        body: { providerStatus: 'delayed', refreshIntervalSeconds: 20 },
      }
    );
    assert.equal(patchMsRes.status, 200);
    assert.equal(patchMsRes.body.data?.providerStatus, 'delayed');
    assert.ok(patchMsRes.body.data?.lastSyncedAt);

    // 5. Unknown submission review returns 404, short rejection reason returns 400
    const missingReviewRes = await requestJson(
      'admin.zoomex-one.com',
      'POST',
      `/api/admin/kyc/${crypto.randomUUID()}/review`,
      {
        userId: ids.adminId,
        body: { decision: 'approved' },
      }
    );
    assert.equal(missingReviewRes.status, 404);

    const badRejectRes = await requestJson(
      'admin.zoomex-one.com',
      'POST',
      `/api/admin/kyc/${firstSubmissionId}/review`,
      {
        userId: ids.adminId,
        body: { decision: 'rejected', reason: 'no' },
      }
    );
    assert.equal(badRejectRes.status, 400);

    // 6. Admin rejects first submission -> status & profile updated
    const rejectRes = await requestJson<KycSubmission>(
      'admin.zoomex-one.com',
      'POST',
      `/api/admin/kyc/${firstSubmissionId}/review`,
      {
        userId: ids.adminId,
        body: { decision: 'rejected', reason: 'Document photo edges are cropped.' },
      }
    );
    assert.equal(rejectRes.status, 200);
    assert.equal(rejectRes.body.data?.status, 'rejected');
    assert.equal(rejectRes.body.data?.rejectionReason, 'Document photo edges are cropped.');
    assert.equal(state.profiles.find((p) => p.id === ids.customerId)?.kyc_status, 'rejected');

    // Re-reviewing terminal submission fails with 409
    const reReviewRes = await requestJson(
      'admin.zoomex-one.com',
      'POST',
      `/api/admin/kyc/${firstSubmissionId}/review`,
      {
        userId: ids.adminId,
        body: { decision: 'approved' },
      }
    );
    assert.equal(reReviewRes.status, 409);
    assert.equal(reReviewRes.body.code, 'INVALID_TRANSITION');

    // 7. Customer resubmits KYC after rejection -> appears in pending queue & overrides older rejected status
    const resubmitRes = await requestJson<KycSubmission>('zoomex-one.com', 'POST', '/api/kyc', {
      userId: ids.customerId,
      body: {
        fullName: 'Test KYC Customer',
        country: 'United States',
        documentType: 'Passport',
        documentNumber: 'P987654321',
      },
    });
    assert.equal(resubmitRes.status, 201);
    const secondSubmissionId = resubmitRes.body.data!.id;
    assert.notEqual(secondSubmissionId, firstSubmissionId);

    const adminAfterResubmit = await requestJson<KycSubmission[]>(
      'admin.zoomex-one.com',
      'GET',
      '/api/admin/kyc',
      { userId: ids.adminId }
    );
    assert.equal(adminAfterResubmit.status, 200);
    assert.equal(adminAfterResubmit.body.data?.length, 2);
    assert.equal(adminAfterResubmit.body.data?.[0].id, secondSubmissionId);
    assert.equal(adminAfterResubmit.body.data?.[0].status, 'pending');
    assert.equal(
      deriveEffectiveKycStatus(
        { id: ids.customerId, kycStatus: 'rejected' },
        adminAfterResubmit.body.data!
      ),
      'pending'
    );

    // 8. Admin approves the resubmitted submission
    const approveRes = await requestJson<KycSubmission>(
      'admin.zoomex-one.com',
      'POST',
      `/api/admin/kyc/${secondSubmissionId}/review`,
      {
        userId: ids.adminId,
        body: { decision: 'approved' },
      }
    );
    assert.equal(approveRes.status, 200);
    assert.equal(approveRes.body.data?.status, 'approved');
    assert.equal(
      approveRes.body.data?.sanctionsStatus,
      'pending',
      'Manual KYC approval must not falsely mark sanctions check as clear'
    );
    assert.equal(
      approveRes.body.data?.livenessPassed,
      false,
      'Manual KYC approval must not falsely mark liveness check as passed'
    );
    assert.equal(state.profiles.find((p) => p.id === ids.customerId)?.kyc_status, 'approved');
    assert.ok(state.adminAuditLogs.some((log) => log.action === 'KYC_APPROVED' && log.record_id === secondSubmissionId));

    // Confirm existing KYC history is preserved in full
    const historyCheck = await requestJson<KycSubmission[]>(
      'admin.zoomex-one.com',
      'GET',
      '/api/admin/kyc',
      { userId: ids.adminId }
    );
    assert.equal(historyCheck.status, 200);
    assert.equal(historyCheck.body.data?.length, 2);
    assert.equal(historyCheck.body.data?.[0].id, secondSubmissionId);
    assert.equal(historyCheck.body.data?.[0].status, 'approved');
    assert.equal(historyCheck.body.data?.[1].id, firstSubmissionId);
    assert.equal(historyCheck.body.data?.[1].status, 'rejected');

    // 9. Sanctions match submission cannot be approved
    const matchSubmissionId = crypto.randomUUID();
    state.kycSubmissions.push({
      id: matchSubmissionId,
      user_id: ids.customerId,
      provider_name: 'Compliance Review Desk',
      provider_applicant_id: 'last4:9999',
      full_name: 'Test KYC Customer',
      country: 'United States',
      document_type: 'Passport',
      document_number_hash: 'match-hash',
      sanctions_status: 'match',
      liveness_passed: false,
      status: 'pending',
      rejection_reason: null,
      reviewed_by: null,
      reviewed_at: null,
      submitted_at: new Date(),
    });
    const sanctionsBlockRes = await requestJson(
      'admin.zoomex-one.com',
      'POST',
      `/api/admin/kyc/${matchSubmissionId}/review`,
      {
        userId: ids.adminId,
        body: { decision: 'approved' },
      }
    );
    assert.equal(sanctionsBlockRes.status, 409);
    assert.equal(sanctionsBlockRes.body.code, 'SANCTIONS_MATCH');
    assert.equal(
      state.kycSubmissions.find((k) => k.id === matchSubmissionId)?.status,
      'pending'
    );
  } finally {
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  }
});
