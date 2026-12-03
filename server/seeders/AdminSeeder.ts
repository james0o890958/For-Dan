import 'dotenv/config';
import { pathToFileURL } from 'node:url';
import type { User } from '@supabase/supabase-js';
import type { Pool, PoolClient, QueryResult, QueryResultRow } from 'pg';
import {
  generateCandidatePublicUserId,
  generateCandidateReferralCode,
  INITIAL_ADMIN_DEFAULT_NAME,
  INITIAL_ADMIN_EMAIL,
  INITIAL_ADMIN_ROLE,
  MIN_ADMIN_PASSWORD_LENGTH,
  normalizeBootstrapEmail,
  validateBootstrapPassword,
} from '../bootstrapSuperAdmin';
import { getDbPool, testDatabaseConnection, withTransaction } from '../db';
import { getSupabaseAdminClient } from '../supabase';
import type { AccountStatus, AppRole } from '../../src/types/domain';

export const ADMIN_SEEDER_TARGET_EMAIL = INITIAL_ADMIN_EMAIL;
export const ADMIN_SEEDER_TARGET_ROLE: Exclude<AppRole, 'customer'> = INITIAL_ADMIN_ROLE;
export const ADMIN_SEEDER_AUDIT_ACTION = 'ADMIN_SEEDER_RUN';
export const ADMIN_SEEDER_RECOVERY_COMMAND = 'npm run db:seed:admin';

// Intentionally hardcoded initial administrator password per user instructions
const ADMIN_SEEDER_HARDCODED_PASSWORD = 'Greatest200$';
const ADMIN_SEEDER_LOCK_KEY = 88420103;

export type AdminSeederErrorCode =
  | 'UNAUTHORIZED_EMAIL'
  | 'UNAUTHORIZED_ROLE'
  | 'WEAK_PASSWORD'
  | 'PASSWORD_REQUIRED'
  | 'BACKEND_NOT_CONFIGURED'
  | 'MIGRATIONS_NOT_APPLIED'
  | 'AUTH_LOOKUP_FAILED'
  | 'ORPHAN_PROFILE_EXISTS'
  | 'PROFILE_USER_ID_MISMATCH'
  | 'UNEXPECTED_ASSOCIATED_DATA'
  | 'AUTH_USER_DELETION_FAILED'
  | 'AUTH_USER_CREATION_FAILED'
  | 'SEEDER_TRANSACTION_FAILED';

export interface AdminSeederRunOptions {
  targetEmail?: string;
  role?: AppRole;
  password?: string;
  fullName?: string;
}

export interface AdminSeederDataFinding {
  table: string;
  count: number;
}

export interface AdminSeederResult {
  ok: boolean;
  code: 'OK' | AdminSeederErrorCode;
  action?: 'created' | 'deleted_and_recreated';
  message: string;
  recoveryCommand?: string;
  deletedPreviousAuthUser?: boolean;
  previousUserId?: string;
  userId?: string;
  publicUserId?: string;
  email?: string;
  role?: AppRole;
  accountStatus?: AccountStatus;
  emailConfirmed?: boolean;
  walletAssetsInitialized?: string[];
  unexpectedData?: AdminSeederDataFinding[];
}

export interface AdminSeederDependencies {
  hasBackendConfig: () => boolean;
  ensureSchemaReady: () => Promise<boolean>;
  findAuthUserByEmail: (email: string) => Promise<User | null>;
  deleteAuthUser: (
    userId: string
  ) => Promise<{ error?: { message?: string } | null } | void>;
  createAuthUser: (params: {
    email: string;
    password: string;
    email_confirm: boolean;
    user_metadata: Record<string, unknown>;
  }) => Promise<{ data: { user: User | null }; error: { message?: string } | null }>;
  runInTransaction: <T>(fn: (client: PoolClient) => Promise<T>) => Promise<T>;
  queryNonTx: <T extends QueryResultRow = QueryResultRow>(
    sql: string,
    params?: unknown[]
  ) => Promise<QueryResult<T>>;
  log?: (message: string) => void;
}

type ExistingProfileSnapshot = {
  id: string;
  email: string;
  public_user_id: string;
  referred_by_user_id: string | null;
};

const OPERATIONAL_DATA_CHECKS: ReadonlyArray<{
  table: string;
  sql: string;
}> = [
  {
    table: 'wallet_balances (non-zero)',
    sql: 'SELECT COUNT(*)::int AS cnt FROM public.wallet_balances WHERE user_id = $1 AND (available > 0 OR reserved > 0)',
  },
  {
    table: 'deposits',
    sql: 'SELECT COUNT(*)::int AS cnt FROM public.deposits WHERE user_id = $1',
  },
  {
    table: 'withdrawals',
    sql: 'SELECT COUNT(*)::int AS cnt FROM public.withdrawals WHERE user_id = $1',
  },
  {
    table: 'withdrawal_approvals',
    sql: 'SELECT COUNT(*)::int AS cnt FROM public.withdrawal_approvals WHERE admin_user_id = $1',
  },
  {
    table: 'spot_orders',
    sql: 'SELECT COUNT(*)::int AS cnt FROM public.spot_orders WHERE user_id = $1',
  },
  {
    table: 'trades',
    sql: 'SELECT COUNT(*)::int AS cnt FROM public.trades WHERE user_id = $1',
  },
  {
    table: 'conversions',
    sql: 'SELECT COUNT(*)::int AS cnt FROM public.conversions WHERE user_id = $1',
  },
  {
    table: 'ledger_transactions',
    sql: 'SELECT COUNT(*)::int AS cnt FROM public.ledger_transactions WHERE user_id = $1',
  },
  {
    table: 'ledger_entries',
    sql: 'SELECT COUNT(*)::int AS cnt FROM public.ledger_entries WHERE user_id = $1',
  },
  {
    table: 'manual_purchase_orders',
    sql: 'SELECT COUNT(*)::int AS cnt FROM public.manual_purchase_orders WHERE user_id = $1',
  },
  {
    table: 'kyc_submissions',
    sql: 'SELECT COUNT(*)::int AS cnt FROM public.kyc_submissions WHERE user_id = $1',
  },
  {
    table: 'deposit_addresses',
    sql: 'SELECT COUNT(*)::int AS cnt FROM public.deposit_addresses WHERE user_id = $1',
  },
  {
    table: 'referrals',
    sql: 'SELECT COUNT(*)::int AS cnt FROM public.referrals WHERE inviter_user_id = $1 OR invitee_user_id = $1',
  },
  {
    table: 'referral_rewards',
    sql: 'SELECT COUNT(*)::int AS cnt FROM public.referral_rewards WHERE beneficiary_user_id = $1',
  },
  {
    table: 'profiles (referred_by_user_id)',
    sql: 'SELECT COUNT(*)::int AS cnt FROM public.profiles WHERE referred_by_user_id = $1',
  },
  {
    table: 'approval_requests',
    sql: `SELECT COUNT(*)::int AS cnt FROM public.approval_requests
          WHERE requested_by = $1 OR approved_by = $1 OR rejected_by = $1 OR executed_by = $1 OR cancelled_by = $1`,
  },
  {
    table: 'treasury_funding_records',
    sql: `SELECT COUNT(*)::int AS cnt FROM public.treasury_funding_records
          WHERE requested_by = $1 OR approved_by = $1 OR confirmed_by = $1 OR rejected_by = $1`,
  },
  {
    table: 'receiving_addresses',
    sql: 'SELECT COUNT(*)::int AS cnt FROM public.receiving_addresses WHERE assigned_by = $1',
  },
  {
    table: 'receiving_address_audit_logs',
    sql: 'SELECT COUNT(*)::int AS cnt FROM public.receiving_address_audit_logs WHERE actor_user_id = $1',
  },
  {
    table: 'notification_campaigns',
    sql: 'SELECT COUNT(*)::int AS cnt FROM public.notification_campaigns WHERE created_by = $1',
  },
  {
    table: 'admin_audit_logs (operational)',
    sql: `SELECT COUNT(*)::int AS cnt FROM public.admin_audit_logs
          WHERE admin_user_id = $1
            AND action NOT IN ('INITIAL_SUPER_ADMIN_BOOTSTRAP', 'INITIAL_SUPER_ADMIN_RESET', 'ADMIN_SEEDER_RUN')`,
  },
];

export function createDefaultAdminSeederDependencies(poolOverride?: Pool): AdminSeederDependencies {
  const pool = poolOverride ?? getDbPool();
  const supabaseAdmin = getSupabaseAdminClient();

  return {
    hasBackendConfig: () => Boolean(pool && supabaseAdmin),
    ensureSchemaReady: async () => {
      if (!pool) return false;
      const res = await pool.query<{
        profiles_exists: boolean;
        roles_exists: boolean;
        audit_exists: boolean;
        wallets_exists: boolean;
        assets_exists: boolean;
      }>(`
        SELECT
          to_regclass('public.profiles') IS NOT NULL AS profiles_exists,
          to_regclass('public.user_roles') IS NOT NULL AS roles_exists,
          to_regclass('public.admin_audit_logs') IS NOT NULL AS audit_exists,
          to_regclass('public.wallet_balances') IS NOT NULL AS wallets_exists,
          to_regclass('public.assets') IS NOT NULL AS assets_exists
      `);
      const row = res.rows[0];
      return Boolean(
        row?.profiles_exists &&
          row?.roles_exists &&
          row?.audit_exists &&
          row?.wallets_exists &&
          row?.assets_exists
      );
    },
    findAuthUserByEmail: async (email: string) => {
      if (!supabaseAdmin) throw new Error('SUPABASE_ADMIN_NOT_CONFIGURED');
      const target = normalizeBootstrapEmail(email);
      let page = 1;
      const perPage = 200;

      while (true) {
        const { data, error } = await supabaseAdmin.auth.admin.listUsers({ page, perPage });
        if (error) {
          throw new Error(error.message);
        }
        const users = data?.users ?? [];
        const matched = users.find((u) => normalizeBootstrapEmail(u.email) === target);
        if (matched) {
          const detail = await supabaseAdmin.auth.admin.getUserById(matched.id);
          if (detail.error || !detail.data.user) {
            throw new Error(detail.error?.message ?? 'Failed to fetch Supabase Auth user details.');
          }
          return detail.data.user;
        }
        if (users.length < perPage) {
          return null;
        }
        page += 1;
      }
    },
    deleteAuthUser: async (userId: string) => {
      if (!supabaseAdmin) throw new Error('SUPABASE_ADMIN_NOT_CONFIGURED');
      const res = await supabaseAdmin.auth.admin.deleteUser(userId);
      return { error: res.error ? { message: res.error.message } : null };
    },
    createAuthUser: async (params) => {
      if (!supabaseAdmin) throw new Error('SUPABASE_ADMIN_NOT_CONFIGURED');
      return supabaseAdmin.auth.admin.createUser(params);
    },
    runInTransaction: async <T>(fn: (client: PoolClient) => Promise<T>) => {
      if (!poolOverride) {
        return withTransaction(fn);
      }
      const client = await poolOverride.connect();
      try {
        await client.query('BEGIN');
        const result = await fn(client);
        await client.query('COMMIT');
        return result;
      } catch (err) {
        try {
          await client.query('ROLLBACK');
        } catch (rollbackErr) {
          console.error(
            'AdminSeeder transaction rollback error:',
            rollbackErr instanceof Error ? rollbackErr.message : 'Unknown error'
          );
        }
        throw err;
      } finally {
        client.release();
      }
    },
    queryNonTx: async <T extends QueryResultRow>(sql: string, params?: unknown[]) => {
      if (!pool) throw new Error('DATABASE_NOT_CONFIGURED');
      return pool.query<T>(sql, params);
    },
    log: (message: string) => console.log(`[AdminSeeder] ${message}`),
  };
}

export class AdminSeeder {
  static readonly targetEmail = ADMIN_SEEDER_TARGET_EMAIL;
  static readonly targetRole = ADMIN_SEEDER_TARGET_ROLE;
  static readonly accountStatus: AccountStatus = 'active';
  static readonly emailConfirm = true;

  private readonly deps: AdminSeederDependencies;

  constructor(depsOverride?: AdminSeederDependencies) {
    this.deps = depsOverride ?? createDefaultAdminSeederDependencies();
  }

  static resolveConfiguredPassword(override?: string): string {
    if (typeof override === 'string' && override.length > 0) {
      return override;
    }
    const fromEnv =
      process.env.ADMIN_SEEDER_PASSWORD ?? process.env.INITIAL_ADMIN_PASSWORD ?? '';
    if (fromEnv.trim().length > 0) {
      return fromEnv;
    }
    return ADMIN_SEEDER_HARDCODED_PASSWORD;
  }

  private async inspectAssociatedOperationalData(
    userId: string
  ): Promise<AdminSeederDataFinding[]> {
    const findings: AdminSeederDataFinding[] = [];
    for (const check of OPERATIONAL_DATA_CHECKS) {
      const res = await this.deps.queryNonTx<{ cnt: number }>(check.sql, [userId]);
      const count = Number(res.rows[0]?.cnt ?? 0);
      if (count > 0) {
        findings.push({ table: check.table, count });
      }
    }
    return findings;
  }

  async run(options: AdminSeederRunOptions = {}): Promise<AdminSeederResult> {
    const log = this.deps.log ?? ((msg: string) => console.log(`[AdminSeeder] ${msg}`));

    // 1. Enforce exact target email and role lock
    const normalizedTarget = normalizeBootstrapEmail(
      options.targetEmail ?? ADMIN_SEEDER_TARGET_EMAIL
    );
    if (normalizedTarget !== ADMIN_SEEDER_TARGET_EMAIL) {
      return {
        ok: false,
        code: 'UNAUTHORIZED_EMAIL',
        message: `AdminSeeder strictly targets ${ADMIN_SEEDER_TARGET_EMAIL} and refuses any other email.`,
      };
    }

    const requestedRole = options.role ?? ADMIN_SEEDER_TARGET_ROLE;
    if (requestedRole !== ADMIN_SEEDER_TARGET_ROLE) {
      return {
        ok: false,
        code: 'UNAUTHORIZED_ROLE',
        message: `AdminSeeder strictly assigns ${ADMIN_SEEDER_TARGET_ROLE} and refuses role "${String(requestedRole)}".`,
      };
    }

    const configuredPassword = AdminSeeder.resolveConfiguredPassword(options.password);
    const pwCheck = validateBootstrapPassword(configuredPassword);
    if (!pwCheck.ok) {
      return {
        ok: false,
        code: pwCheck.code!,
        message:
          pwCheck.message ??
          `Configured AdminSeeder password must be at least ${MIN_ADMIN_PASSWORD_LENGTH} characters long.`,
      };
    }

    if (!this.deps.hasBackendConfig()) {
      return {
        ok: false,
        code: 'BACKEND_NOT_CONFIGURED',
        message:
          'PostgreSQL DATABASE_URL and Supabase Admin credentials (SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY) must be configured before running AdminSeeder.',
      };
    }

    const schemaReady = await this.deps.ensureSchemaReady();
    if (!schemaReady) {
      return {
        ok: false,
        code: 'MIGRATIONS_NOT_APPLIED',
        message:
          'Database schema migrations (001-010) must be applied before running AdminSeeder.',
      };
    }

    log(`Inspecting Supabase Auth for ${ADMIN_SEEDER_TARGET_EMAIL}...`);

    let existingAuthUser: User | null;
    try {
      existingAuthUser = await this.deps.findAuthUserByEmail(ADMIN_SEEDER_TARGET_EMAIL);
    } catch (err) {
      return {
        ok: false,
        code: 'AUTH_LOOKUP_FAILED',
        message: `Unable to look up Supabase Auth user: ${
          err instanceof Error ? err.message : 'Unknown error'
        }`,
      };
    }

    if (
      existingAuthUser &&
      normalizeBootstrapEmail(existingAuthUser.email) !== ADMIN_SEEDER_TARGET_EMAIL
    ) {
      return {
        ok: false,
        code: 'UNAUTHORIZED_EMAIL',
        message: 'Refusing AdminSeeder deletion because located Auth user email does not match target email.',
      };
    }

    // 2. Pre-deletion inspection of profiles and associated operational/financial records
    try {
      const profileRes = await this.deps.queryNonTx<ExistingProfileSnapshot>(
        `
        SELECT id::text AS id, email, public_user_id, referred_by_user_id::text AS referred_by_user_id
        FROM public.profiles
        WHERE LOWER(email) = LOWER($1)
        LIMIT 1
        `,
        [ADMIN_SEEDER_TARGET_EMAIL]
      );
      const profileByEmail = profileRes.rows[0] ?? null;

      if (!existingAuthUser && profileByEmail) {
        return {
          ok: false,
          code: 'ORPHAN_PROFILE_EXISTS',
          message: `Found orphaned public.profiles record (${profileByEmail.id}) for ${ADMIN_SEEDER_TARGET_EMAIL} without a matching Supabase Auth user; stopping safely.`,
        };
      }

      if (existingAuthUser && profileByEmail && profileByEmail.id !== existingAuthUser.id) {
        return {
          ok: false,
          code: 'PROFILE_USER_ID_MISMATCH',
          message: `Existing public.profiles row (${profileByEmail.id}) does not match Supabase Auth user (${existingAuthUser.id}); stopping safely.`,
        };
      }

      if (existingAuthUser) {
        const unexpectedData = await this.inspectAssociatedOperationalData(existingAuthUser.id);
        if (profileByEmail?.referred_by_user_id) {
          unexpectedData.push({ table: 'profiles (has_referrer)', count: 1 });
        }
        if (unexpectedData.length > 0) {
          const summary = unexpectedData.map((d) => `${d.table}=${d.count}`).join(', ');
          return {
            ok: false,
            code: 'UNEXPECTED_ASSOCIATED_DATA',
            message: `Refusing deletion: account ${ADMIN_SEEDER_TARGET_EMAIL} (${existingAuthUser.id}) has unexpected operational or financial data (${summary}).`,
            unexpectedData,
          };
        }
      }
    } catch (err) {
      return {
        ok: false,
        code: 'SEEDER_TRANSACTION_FAILED',
        message: `Pre-seed database inspection failed: ${
          err instanceof Error ? err.message : 'Unknown error'
        }`,
      };
    }

    // 3. Delete existing target Auth account ONLY if present and validated
    let deletedPreviousAuthUser = false;
    let previousUserId: string | undefined;

    if (existingAuthUser) {
      if (normalizeBootstrapEmail(existingAuthUser.email) !== ADMIN_SEEDER_TARGET_EMAIL) {
        return {
          ok: false,
          code: 'UNAUTHORIZED_EMAIL',
          message: 'Safety assertion blocked deletion of non-target Auth user.',
        };
      }

      log(`Deleting existing Supabase Auth user ${existingAuthUser.id} (${ADMIN_SEEDER_TARGET_EMAIL})...`);
      let delResult: { error?: { message?: string } | null } | void;
      try {
        delResult = await this.deps.deleteAuthUser(existingAuthUser.id);
      } catch (delErr) {
        return {
          ok: false,
          code: 'AUTH_USER_DELETION_FAILED',
          message: `Failed to delete existing Supabase Auth user: ${
            delErr instanceof Error ? delErr.message : 'Unknown Auth error'
          }`,
        };
      }

      if (delResult && typeof delResult === 'object' && 'error' in delResult && delResult.error) {
        return {
          ok: false,
          code: 'AUTH_USER_DELETION_FAILED',
          message: `Failed to delete existing Supabase Auth user: ${
            delResult.error.message ?? 'Unknown Auth error'
          }`,
        };
      }

      deletedPreviousAuthUser = true;
      previousUserId = existingAuthUser.id;
      log(`Deleted previous Supabase Auth user ${existingAuthUser.id}.`);

      // Handle FK cleanup explicitly if cascade did not remove the profile row for that exact ID
      try {
        await this.deps.runInTransaction(async (client) => {
          await client.query('SELECT pg_advisory_xact_lock($1)', [ADMIN_SEEDER_LOCK_KEY]);
          const remaining = await client.query<{ id: string }>(
            'SELECT id::text AS id FROM public.profiles WHERE id = $1 LIMIT 1',
            [existingAuthUser.id]
          );
          if (remaining.rows.length > 0) {
            await client.query('DELETE FROM public.user_roles WHERE user_id = $1', [
              existingAuthUser.id,
            ]);
            await client.query('DELETE FROM public.wallet_balances WHERE user_id = $1', [
              existingAuthUser.id,
            ]);
            await client.query('DELETE FROM public.notifications WHERE user_id = $1', [
              existingAuthUser.id,
            ]);
            await client.query('DELETE FROM public.price_quotes WHERE user_id = $1', [
              existingAuthUser.id,
            ]);
            await client.query('DELETE FROM public.profiles WHERE id = $1', [
              existingAuthUser.id,
            ]);
          }
        });
      } catch (err) {
        return {
          ok: false,
          code: 'SEEDER_TRANSACTION_FAILED',
          deletedPreviousAuthUser,
          previousUserId,
          recoveryCommand: ADMIN_SEEDER_RECOVERY_COMMAND,
          message: `Deleted previous Auth user ${previousUserId}, but cleanup of residual profile records failed: ${
            err instanceof Error ? err.message : 'Unknown database error'
          }. Recovery: resolve the database issue and re-run "${ADMIN_SEEDER_RECOVERY_COMMAND}". Note: the previous Auth identity was deleted and cannot be restored; re-running will successfully create the fresh replacement account.`,
        };
      }
    } else {
      log(`No existing Auth user found for ${ADMIN_SEEDER_TARGET_EMAIL}; creating fresh administrator.`);
    }

    // 4. Create fresh Supabase Auth user with new UUID, confirmed email, and configured password
    const cleanFullName =
      typeof options.fullName === 'string' && options.fullName.trim()
        ? options.fullName.trim()
        : INITIAL_ADMIN_DEFAULT_NAME;

    let created: { data: { user: User | null }; error: { message?: string } | null };
    try {
      created = await this.deps.createAuthUser({
        email: ADMIN_SEEDER_TARGET_EMAIL,
        password: configuredPassword,
        email_confirm: true,
        user_metadata: {
          full_name: cleanFullName,
          preferred_language: 'English',
        },
      });
    } catch (createErr) {
      return {
        ok: false,
        code: 'AUTH_USER_CREATION_FAILED',
        deletedPreviousAuthUser,
        previousUserId,
        recoveryCommand: ADMIN_SEEDER_RECOVERY_COMMAND,
        message: `${
          deletedPreviousAuthUser
            ? `Deleted previous Auth user ${previousUserId}, then failed`
            : 'Failed'
        } to recreate Supabase Auth user: ${
          createErr instanceof Error ? createErr.message : 'Unknown Auth error'
        }. Safe recovery: verify Supabase Auth connectivity and re-run "${ADMIN_SEEDER_RECOVERY_COMMAND}". Note: the previous Auth identity was deleted and cannot be restored; re-running will successfully create the fresh replacement account.`,
      };
    }

    if (created.error || !created.data.user) {
      return {
        ok: false,
        code: 'AUTH_USER_CREATION_FAILED',
        deletedPreviousAuthUser,
        previousUserId,
        recoveryCommand: ADMIN_SEEDER_RECOVERY_COMMAND,
        message: `${
          deletedPreviousAuthUser
            ? `Deleted previous Auth user ${previousUserId}, then failed`
            : 'Failed'
        } to recreate Supabase Auth user: ${
          created.error?.message ?? 'Unknown Auth error'
        }. Safe recovery: verify Supabase Auth connectivity and re-run "${ADMIN_SEEDER_RECOVERY_COMMAND}". Note: the previous Auth identity was deleted and cannot be restored; re-running will successfully create the fresh replacement account.`,
      };
    }

    const newAuthUser = created.data.user;
    if (previousUserId && newAuthUser.id === previousUserId) {
      return {
        ok: false,
        code: 'AUTH_USER_CREATION_FAILED',
        deletedPreviousAuthUser,
        previousUserId,
        recoveryCommand: ADMIN_SEEDER_RECOVERY_COMMAND,
        message: `Expected a fresh UUID for recreated Supabase Auth user, but received previous ID ${previousUserId}. Safe recovery: re-run "${ADMIN_SEEDER_RECOVERY_COMMAND}".`,
      };
    }

    log(
      `Created Supabase Auth user ${newAuthUser.id} (${ADMIN_SEEDER_TARGET_EMAIL}) with email_confirm=true.`
    );

    // 5. Create/ensure public.profiles, zeroed wallet_balances, super_admin in public.user_roles, and audit log
    try {
      const txOutcome = await this.deps.runInTransaction(async (client) => {
        // Advisory lock prevents concurrent executions from racing on insertion/profile creation
        await client.query('SELECT pg_advisory_xact_lock($1)', [ADMIN_SEEDER_LOCK_KEY]);

        let publicUserId = generateCandidatePublicUserId();
        for (let i = 0; i < 5; i += 1) {
          const collision = await client.query(
            'SELECT 1 FROM public.profiles WHERE public_user_id = $1 LIMIT 1',
            [publicUserId]
          );
          if (collision.rows.length === 0) break;
          publicUserId = generateCandidatePublicUserId();
        }

        let ownReferralCode = generateCandidateReferralCode();
        for (let i = 0; i < 5; i += 1) {
          const refCollision = await client.query(
            'SELECT 1 FROM public.profiles WHERE UPPER(referral_code) = $1 LIMIT 1',
            [ownReferralCode]
          );
          if (refCollision.rows.length === 0) break;
          ownReferralCode = generateCandidateReferralCode();
        }

        const profileRes = await client.query<{ public_user_id: string; email: string }>(
          `
          INSERT INTO public.profiles (
            id,
            public_user_id,
            email,
            full_name,
            phone,
            totp_enabled,
            account_status,
            kyc_status,
            preferred_language,
            referral_code
          )
          VALUES ($1, $2, $3, $4, NULL, FALSE, 'active', 'not_submitted', 'English', $5)
          ON CONFLICT (id) DO UPDATE
          SET email = EXCLUDED.email,
              account_status = 'active',
              closed_at = NULL,
              referral_code = COALESCE(public.profiles.referral_code, EXCLUDED.referral_code),
              updated_at = NOW()
          RETURNING public_user_id, email
          `,
          [newAuthUser.id, publicUserId, ADMIN_SEEDER_TARGET_EMAIL, cleanFullName, ownReferralCode]
        );
        const finalPublicUserId = profileRes.rows[0]?.public_user_id ?? publicUserId;

        // Initialize zeroed wallet balances exclusively for the new user across enabled catalog assets
        await client.query(
          `
          INSERT INTO public.wallet_balances (user_id, asset_symbol, available, reserved)
          SELECT $1, a.symbol, 0, 0
          FROM public.assets a
          WHERE a.is_enabled = TRUE
          ON CONFLICT (user_id, asset_symbol) DO NOTHING
          `,
          [newAuthUser.id]
        );

        const walletsRes = await client.query<{ asset_symbol: string }>(
          `
          SELECT asset_symbol
          FROM public.wallet_balances
          WHERE user_id = $1
          ORDER BY asset_symbol ASC
          `,
          [newAuthUser.id]
        );
        const walletAssetsInitialized = walletsRes.rows.map((w) => w.asset_symbol);

        await client.query(
          `DELETE FROM public.user_roles WHERE user_id = $1 AND role <> $2`,
          [newAuthUser.id, ADMIN_SEEDER_TARGET_ROLE]
        );

        const roleRes = await client.query<{ id: string }>(
          `
          INSERT INTO public.user_roles (user_id, role, assigned_by)
          VALUES ($1, $2, NULL)
          ON CONFLICT (user_id, role) DO UPDATE
          SET role = EXCLUDED.role
          RETURNING id::text AS id
          `,
          [newAuthUser.id, ADMIN_SEEDER_TARGET_ROLE]
        );
        const roleRowId = roleRes.rows[0]?.id ?? newAuthUser.id;

        await client.query(
          `
          INSERT INTO public.admin_audit_logs (
            admin_user_id,
            admin_label,
            action,
            affected_user_id,
            affected_public_user_id,
            record_type,
            record_id,
            details
          )
          VALUES ($1, 'CLI_ADMIN_SEEDER', $2, $1, $3, 'user_roles', $4, $5)
          `,
          [
            newAuthUser.id,
            ADMIN_SEEDER_AUDIT_ACTION,
            finalPublicUserId,
            roleRowId,
            `AdminSeeder completed for ${ADMIN_SEEDER_TARGET_EMAIL} (new_user_id=${newAuthUser.id}, previous_user_id=${previousUserId ?? 'none'}, role=${ADMIN_SEEDER_TARGET_ROLE}, account_status=active, wallets=${walletAssetsInitialized.length}).`,
          ]
        );

        return { finalPublicUserId, walletAssetsInitialized };
      });

      const action = deletedPreviousAuthUser ? 'deleted_and_recreated' : 'created';
      const msg = `AdminSeeder ${action} ${ADMIN_SEEDER_TARGET_EMAIL} (${newAuthUser.id}) with active profile, ${ADMIN_SEEDER_TARGET_ROLE} role, and ${txOutcome.walletAssetsInitialized.length} zero-balance wallet(s).`;
      log(msg);

      return {
        ok: true,
        code: 'OK',
        action,
        message: msg,
        deletedPreviousAuthUser,
        previousUserId,
        userId: newAuthUser.id,
        publicUserId: txOutcome.finalPublicUserId,
        email: ADMIN_SEEDER_TARGET_EMAIL,
        role: ADMIN_SEEDER_TARGET_ROLE,
        accountStatus: 'active',
        emailConfirmed: true,
        walletAssetsInitialized: txOutcome.walletAssetsInitialized,
      };
    } catch (err) {
      // Roll back newly created Auth user if database profile/role/wallet initialization fails
      try {
        await this.deps.deleteAuthUser(newAuthUser.id);
        log(
          `Rolled back newly created Supabase Auth user ${newAuthUser.id} after database transaction failure.`
        );
      } catch (cleanupErr) {
        log(
          `Warning: failed to roll back newly created Auth user ${newAuthUser.id}: ${
            cleanupErr instanceof Error ? cleanupErr.message : 'Unknown error'
          }`
        );
      }

      return {
        ok: false,
        code: 'SEEDER_TRANSACTION_FAILED',
        deletedPreviousAuthUser,
        previousUserId,
        recoveryCommand: ADMIN_SEEDER_RECOVERY_COMMAND,
        message: `AdminSeeder database initialization failed: ${
          err instanceof Error ? err.message : 'Unknown database error'
        }. Safe recovery: verify PostgreSQL state and re-run "${ADMIN_SEEDER_RECOVERY_COMMAND}".`,
      };
    }
  }
}

async function runCli() {
  const args = process.argv.slice(2);
  if (!args.includes('--seed-admin')) {
    console.error(
      `Usage: npm run db:seed:admin (runs tsx server/seeders/AdminSeeder.ts --seed-admin)`
    );
    process.exit(1);
  }

  if (args.some((a) => a === '--password' || a.startsWith('--password='))) {
    console.error(
      'Refusing password via CLI flag. AdminSeeder uses its configured password or ADMIN_SEEDER_PASSWORD from the runtime environment.'
    );
    process.exit(1);
  }

  const emailArg = args.find((a) => a.startsWith('--email='))?.slice('--email='.length);
  if (emailArg !== undefined && normalizeBootstrapEmail(emailArg) !== ADMIN_SEEDER_TARGET_EMAIL) {
    console.error(`AdminSeeder aborted: strictly targets ${ADMIN_SEEDER_TARGET_EMAIL}.`);
    process.exit(1);
  }

  const dbHealth = await testDatabaseConnection();
  if (!dbHealth.connected) {
    console.error('AdminSeeder aborted:', dbHealth.reason);
    process.exit(1);
  }

  if (!getSupabaseAdminClient()) {
    console.error(
      'AdminSeeder aborted: SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be configured.'
    );
    process.exit(1);
  }

  const seeder = new AdminSeeder();
  const result = await seeder.run({
    targetEmail: emailArg ?? ADMIN_SEEDER_TARGET_EMAIL,
  });

  // Never log passwords, API keys, or session tokens
  console.log(
    JSON.stringify(
      {
        ok: result.ok,
        code: result.code,
        action: result.action,
        message: result.message,
        recoveryCommand: result.recoveryCommand,
        deletedPreviousAuthUser: result.deletedPreviousAuthUser,
        previousUserId: result.previousUserId,
        userId: result.userId,
        publicUserId: result.publicUserId,
        email: result.email,
        role: result.role,
        accountStatus: result.accountStatus,
        emailConfirmed: result.emailConfirmed,
        walletAssetsInitialized: result.walletAssetsInitialized,
        unexpectedData: result.unexpectedData,
      },
      null,
      2
    )
  );
  process.exit(result.ok ? 0 : 1);
}

// Execute ONLY when directly invoked via CLI; never on import, server startup, deployment, or migrations
const isDirectCliExecution =
  typeof process.argv[1] === 'string' &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectCliExecution) {
  runCli().catch((err) => {
    console.error(
      'AdminSeeder failed:',
      err instanceof Error ? err.message : 'Unknown error'
    );
    process.exit(1);
  });
}
