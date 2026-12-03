import 'dotenv/config';
import readline from 'node:readline';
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
} from './bootstrapSuperAdmin';
import { getDbPool, testDatabaseConnection, withTransaction } from './db';
import { getSupabaseAdminClient } from './supabase';
import type { AccountStatus, AppRole } from '../src/types/domain';

export const RESET_AUDIT_ACTION = 'INITIAL_SUPER_ADMIN_RESET';
const RESET_ADVISORY_LOCK_KEY = 88420102;

export type ResetErrorCode =
  | 'CONFIRMATION_REQUIRED'
  | 'UNAUTHORIZED_EMAIL'
  | 'BACKEND_NOT_CONFIGURED'
  | 'MIGRATIONS_NOT_APPLIED'
  | 'PASSWORD_REQUIRED'
  | 'WEAK_PASSWORD'
  | 'AUTH_LOOKUP_FAILED'
  | 'PROFILE_USER_ID_MISMATCH'
  | 'ORPHAN_PROFILE_EXISTS'
  | 'UNEXPECTED_ASSOCIATED_DATA'
  | 'AUTH_USER_DELETION_FAILED'
  | 'AUTH_USER_CREATION_FAILED'
  | 'RESET_TRANSACTION_FAILED';

export interface ResetInitialAdminOptions {
  targetEmail?: string;
  confirmEmail?: string;
  password?: string;
  fullName?: string;
}

export interface AssociatedDataFinding {
  table: string;
  count: number;
}

export interface ResetInitialAdminResult {
  ok: boolean;
  code: 'OK' | ResetErrorCode;
  message: string;
  deletedPreviousAuthUser?: boolean;
  previousUserId?: string;
  userId?: string;
  publicUserId?: string;
  email?: string;
  role?: AppRole;
  accountStatus?: AccountStatus;
  unexpectedData?: AssociatedDataFinding[];
}

export interface ResetDependencies {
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

const ASSOCIATED_DATA_CHECKS: ReadonlyArray<{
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
          WHERE admin_user_id = $1 AND action NOT IN ('INITIAL_SUPER_ADMIN_BOOTSTRAP', 'INITIAL_SUPER_ADMIN_RESET')`,
  },
];

function createDefaultDependencies(poolOverride?: Pool): ResetDependencies {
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
            'Reset transaction rollback error:',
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
    log: (message: string) => console.log(`[reset-admin] ${message}`),
  };
}

async function inspectUnexpectedAssociatedData(
  queryFn: <T extends QueryResultRow>(sql: string, params?: unknown[]) => Promise<QueryResult<T>>,
  userId: string
): Promise<AssociatedDataFinding[]> {
  const findings: AssociatedDataFinding[] = [];
  for (const check of ASSOCIATED_DATA_CHECKS) {
    const res = await queryFn<{ cnt: number }>(check.sql, [userId]);
    const count = Number(res.rows[0]?.cnt ?? 0);
    if (count > 0) {
      findings.push({ table: check.table, count });
    }
  }
  return findings;
}

export async function resetInitialAdmin(
  options: ResetInitialAdminOptions,
  depsOverride?: ResetDependencies
): Promise<ResetInitialAdminResult> {
  const deps = depsOverride ?? createDefaultDependencies();
  const log = deps.log ?? ((msg: string) => console.log(`[reset-admin] ${msg}`));

  // 1. Refuse any target other than coin.base.officially01@gmail.com
  const normalizedTarget = normalizeBootstrapEmail(options.targetEmail ?? INITIAL_ADMIN_EMAIL);
  if (normalizedTarget !== INITIAL_ADMIN_EMAIL) {
    return {
      ok: false,
      code: 'UNAUTHORIZED_EMAIL',
      message: `Reset command strictly targets ${INITIAL_ADMIN_EMAIL} and refuses any other email.`,
    };
  }

  // 2. Require explicit confirmation of exact target email
  if (normalizeBootstrapEmail(options.confirmEmail) !== INITIAL_ADMIN_EMAIL) {
    return {
      ok: false,
      code: 'CONFIRMATION_REQUIRED',
      message: `Explicit confirmation of the exact target email (${INITIAL_ADMIN_EMAIL}) is required before resetting the administrator account.`,
    };
  }

  // 3. Validate runtime password BEFORE touching or deleting any existing account
  const pwCheck = validateBootstrapPassword(options.password);
  if (!pwCheck.ok) {
    return {
      ok: false,
      code: pwCheck.code!,
      message: pwCheck.message!,
    };
  }

  if (!deps.hasBackendConfig()) {
    return {
      ok: false,
      code: 'BACKEND_NOT_CONFIGURED',
      message:
        'PostgreSQL DATABASE_URL and Supabase Admin credentials must be configured before running the administrator reset.',
    };
  }

  const schemaReady = await deps.ensureSchemaReady();
  if (!schemaReady) {
    return {
      ok: false,
      code: 'MIGRATIONS_NOT_APPLIED',
      message:
        'Database schema migrations (001-010) must be applied before running the administrator reset.',
    };
  }

  log(`Locating Supabase Auth user for ${INITIAL_ADMIN_EMAIL}...`);

  let existingAuthUser: User | null;
  try {
    existingAuthUser = await deps.findAuthUserByEmail(INITIAL_ADMIN_EMAIL);
  } catch (err) {
    return {
      ok: false,
      code: 'AUTH_LOOKUP_FAILED',
      message: `Unable to look up Supabase Auth user: ${err instanceof Error ? err.message : 'Unknown error'}`,
    };
  }

  if (existingAuthUser && normalizeBootstrapEmail(existingAuthUser.email) !== INITIAL_ADMIN_EMAIL) {
    return {
      ok: false,
      code: 'UNAUTHORIZED_EMAIL',
      message: 'Refusing reset because located Auth user email does not match target email.',
    };
  }

  // 4. Inspect public.profiles & check for unexpected associated data BEFORE deleting anything
  try {
    const profileByEmailRes = await deps.queryNonTx<ExistingProfileSnapshot>(
      `
      SELECT id::text AS id, email, public_user_id, referred_by_user_id::text AS referred_by_user_id
      FROM public.profiles
      WHERE LOWER(email) = LOWER($1)
      LIMIT 1
      `,
      [INITIAL_ADMIN_EMAIL]
    );
    const profileByEmail = profileByEmailRes.rows[0] ?? null;

    if (!existingAuthUser && profileByEmail) {
      return {
        ok: false,
        code: 'ORPHAN_PROFILE_EXISTS',
        message: `Found orphaned public.profiles record (${profileByEmail.id}) for ${INITIAL_ADMIN_EMAIL} without a matching Supabase Auth user; stopping safely.`,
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
      const unexpectedData = await inspectUnexpectedAssociatedData(
        deps.queryNonTx,
        existingAuthUser.id
      );
      if (profileByEmail?.referred_by_user_id) {
        unexpectedData.push({ table: 'profiles (has_referrer)', count: 1 });
      }
      if (unexpectedData.length > 0) {
        const summary = unexpectedData.map((d) => `${d.table}=${d.count}`).join(', ');
        return {
          ok: false,
          code: 'UNEXPECTED_ASSOCIATED_DATA',
          message: `Stopping safely: account ${INITIAL_ADMIN_EMAIL} (${existingAuthUser.id}) has unexpected associated data (${summary}).`,
          unexpectedData,
        };
      }
    }
  } catch (err) {
    return {
      ok: false,
      code: 'RESET_TRANSACTION_FAILED',
      message: `Pre-reset database inspection failed: ${err instanceof Error ? err.message : 'Unknown error'}`,
    };
  }

  // 5. Delete existing Supabase Auth user ONLY if email matches INITIAL_ADMIN_EMAIL
  let deletedPreviousAuthUser = false;
  let previousUserId: string | undefined;

  if (existingAuthUser) {
    if (normalizeBootstrapEmail(existingAuthUser.email) !== INITIAL_ADMIN_EMAIL) {
      return {
        ok: false,
        code: 'UNAUTHORIZED_EMAIL',
        message: 'Safety assertion blocked deletion of non-target Auth user.',
      };
    }

    log(`Deleting existing Supabase Auth user ${existingAuthUser.id} (${INITIAL_ADMIN_EMAIL})...`);
    let delResult: { error?: { message?: string } | null } | void;
    try {
      delResult = await deps.deleteAuthUser(existingAuthUser.id);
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
        message: `Failed to delete existing Supabase Auth user: ${delResult.error.message ?? 'Unknown Auth error'}`,
      };
    }
    deletedPreviousAuthUser = true;
    previousUserId = existingAuthUser.id;
    log(`Deleted previous Supabase Auth user ${existingAuthUser.id}.`);

    // Ensure any residual profile/role rows for previousUserId (if FK cascade did not run) are cleaned safely
    try {
      await deps.runInTransaction(async (client) => {
        await client.query('SELECT pg_advisory_xact_lock($1)', [RESET_ADVISORY_LOCK_KEY]);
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
        code: 'RESET_TRANSACTION_FAILED',
        deletedPreviousAuthUser,
        previousUserId,
        message: `Failed to finalize cleanup of previous profile record: ${err instanceof Error ? err.message : 'Unknown error'}`,
      };
    }
  } else {
    log(`No existing Supabase Auth user found for ${INITIAL_ADMIN_EMAIL}; creating fresh account.`);
  }

  // 6. Create fresh Supabase Auth user with email_confirm: true and runtime password
  const cleanFullName =
    typeof options.fullName === 'string' && options.fullName.trim()
      ? options.fullName.trim()
      : INITIAL_ADMIN_DEFAULT_NAME;

  let created: { data: { user: User | null }; error: { message?: string } | null };
  try {
    created = await deps.createAuthUser({
      email: INITIAL_ADMIN_EMAIL,
      password: options.password!,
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
      message: `${
        deletedPreviousAuthUser
          ? `Deleted previous Auth user ${previousUserId}, then failed`
          : 'Failed'
      } to create fresh Supabase Auth user: ${
        createErr instanceof Error ? createErr.message : 'Unknown Auth error'
      }. You can safely re-run this reset command.`,
    };
  }

  if (created.error || !created.data.user) {
    return {
      ok: false,
      code: 'AUTH_USER_CREATION_FAILED',
      deletedPreviousAuthUser,
      previousUserId,
      message: `${
        deletedPreviousAuthUser
          ? `Deleted previous Auth user ${previousUserId}, then failed`
          : 'Failed'
      } to create fresh Supabase Auth user: ${
        created.error?.message ?? 'Unknown Auth error'
      }. You can safely re-run this reset command.`,
    };
  }

  const newAuthUser = created.data.user;
  if (previousUserId && newAuthUser.id === previousUserId) {
    return {
      ok: false,
      code: 'AUTH_USER_CREATION_FAILED',
      deletedPreviousAuthUser,
      previousUserId,
      message: `Expected a fresh UUID for recreated Supabase Auth user, but received previous ID ${previousUserId}.`,
    };
  }

  log(`Created fresh Supabase Auth user ${newAuthUser.id} (${INITIAL_ADMIN_EMAIL}) with email confirmed.`);

  // 7. Create/ensure public.profiles, zeroed wallet_balances, super_admin in public.user_roles, and audit log
  try {
    const txOutcome = await deps.runInTransaction(async (client) => {
      await client.query('SELECT pg_advisory_xact_lock($1)', [RESET_ADVISORY_LOCK_KEY]);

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
        [newAuthUser.id, publicUserId, INITIAL_ADMIN_EMAIL, cleanFullName, ownReferralCode]
      );
      const finalPublicUserId = profileRes.rows[0]?.public_user_id ?? publicUserId;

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

      await client.query(
        `DELETE FROM public.user_roles WHERE user_id = $1 AND role <> $2`,
        [newAuthUser.id, INITIAL_ADMIN_ROLE]
      );

      const roleRes = await client.query<{ id: string }>(
        `
        INSERT INTO public.user_roles (user_id, role, assigned_by)
        VALUES ($1, $2, NULL)
        ON CONFLICT (user_id, role) DO UPDATE
        SET role = EXCLUDED.role
        RETURNING id::text AS id
        `,
        [newAuthUser.id, INITIAL_ADMIN_ROLE]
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
        VALUES ($1, 'CLI_ADMIN_RESET', $2, $1, $3, 'user_roles', $4, $5)
        `,
        [
          newAuthUser.id,
          RESET_AUDIT_ACTION,
          finalPublicUserId,
          roleRowId,
          `One-time initial admin reset completed for ${INITIAL_ADMIN_EMAIL} (new_user_id=${newAuthUser.id}, previous_user_id=${previousUserId ?? 'none'}, role=${INITIAL_ADMIN_ROLE}).`,
        ]
      );

      return { finalPublicUserId };
    });

    const msg = `Reset complete for ${INITIAL_ADMIN_EMAIL} (${newAuthUser.id}) with active profile and ${INITIAL_ADMIN_ROLE} role.`;
    log(msg);

    return {
      ok: true,
      code: 'OK',
      message: msg,
      deletedPreviousAuthUser,
      previousUserId,
      userId: newAuthUser.id,
      publicUserId: txOutcome.finalPublicUserId,
      email: INITIAL_ADMIN_EMAIL,
      role: INITIAL_ADMIN_ROLE,
      accountStatus: 'active',
    };
  } catch (err) {
    // Clean up newly created Auth user if DB profile/role transaction fails
    try {
      await deps.deleteAuthUser(newAuthUser.id);
      log(
        `Rolled back newly created Supabase Auth user ${newAuthUser.id} after profile/role transaction failure.`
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
      code: 'RESET_TRANSACTION_FAILED',
      deletedPreviousAuthUser,
      previousUserId,
      message: `Profile/role initialization failed during admin reset: ${
        err instanceof Error ? err.message : 'Unknown database error'
      }`,
    };
  }
}

async function promptLine(question: string): Promise<string> {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  return new Promise((resolve) => {
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer);
    });
  });
}

async function promptHiddenPassword(promptText: string): Promise<string> {
  if (!process.stdin.isTTY) {
    throw new Error(
      'Interactive password prompt requires a TTY. Supply INITIAL_ADMIN_PASSWORD via execution-time environment variable for non-interactive runs.'
    );
  }

  return new Promise((resolve, reject) => {
    process.stdout.write(promptText);
    const stdin = process.stdin;
    const wasRaw = stdin.isRaw;
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');

    let value = '';
    const cleanup = () => {
      stdin.setRawMode(Boolean(wasRaw));
      stdin.pause();
      stdin.removeListener('data', onData);
    };

    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n' || ch === '\u0004') {
          process.stdout.write('\n');
          cleanup();
          resolve(value);
          return;
        }
        if (ch === '\u0003') {
          process.stdout.write('\n');
          cleanup();
          reject(new Error('Reset cancelled by operator.'));
          return;
        }
        if (ch === '\u007f' || ch === '\b') {
          if (value.length > 0) {
            value = value.slice(0, -1);
          }
        } else {
          value += ch;
        }
      }
    };

    stdin.on('data', onData);
  });
}

function getArgValue(args: string[], prefix: string): string | undefined {
  const match = args.find((a) => a.startsWith(prefix));
  return match ? match.slice(prefix.length) : undefined;
}

async function runCli() {
  const args = process.argv.slice(2);
  if (!args.includes('--reset-initial-admin')) {
    console.error(
      `Usage: npx tsx server/resetInitialAdmin.ts --reset-initial-admin [--confirm=${INITIAL_ADMIN_EMAIL}]`
    );
    process.exit(1);
  }

  if (args.some((a) => a === '--password' || a.startsWith('--password='))) {
    console.error(
      'Refusing password via CLI flag. Set INITIAL_ADMIN_PASSWORD in the execution environment or enter it interactively when prompted.'
    );
    process.exit(1);
  }

  const emailArg = getArgValue(args, '--email=');
  if (emailArg !== undefined && normalizeBootstrapEmail(emailArg) !== INITIAL_ADMIN_EMAIL) {
    console.error(`Reset aborted: only ${INITIAL_ADMIN_EMAIL} is permitted.`);
    process.exit(1);
  }

  const dbHealth = await testDatabaseConnection();
  if (!dbHealth.connected) {
    console.error('Reset aborted:', dbHealth.reason);
    process.exit(1);
  }

  if (!getSupabaseAdminClient()) {
    console.error('Reset aborted: SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be configured.');
    process.exit(1);
  }

  let confirmEmail = normalizeBootstrapEmail(getArgValue(args, '--confirm='));
  if (process.stdin.isTTY && !confirmEmail) {
    console.log('');
    console.log('=== For-Dan One-Time Initial Administrator Reset ===');
    console.log(`Target Email : ${INITIAL_ADMIN_EMAIL}`);
    console.log(`Target Role  : ${INITIAL_ADMIN_ROLE}`);
    console.log(
      'Action       : Delete existing Auth/profile for this email (only if no operational data exists) and recreate with new password.'
    );
    console.log('');
    const typed = await promptLine(
      `Type exact target email (${INITIAL_ADMIN_EMAIL}) to confirm reset: `
    );
    confirmEmail = normalizeBootstrapEmail(typed);
  }

  if (confirmEmail !== INITIAL_ADMIN_EMAIL) {
    console.error(
      `Reset aborted: explicit confirmation of exact email (${INITIAL_ADMIN_EMAIL}) is required.`
    );
    process.exit(1);
  }

  let password = process.env.INITIAL_ADMIN_PASSWORD;
  if (!password) {
    const first = await promptHiddenPassword(
      `Enter NEW password for ${INITIAL_ADMIN_EMAIL} (min ${MIN_ADMIN_PASSWORD_LENGTH} chars, input hidden): `
    );
    const second = await promptHiddenPassword('Confirm NEW password (input hidden): ');
    if (first !== second) {
      console.error('Reset aborted: entered passwords did not match.');
      process.exit(1);
    }
    password = first;
  }

  const fullNameArg = getArgValue(args, '--name=');
  const result = await resetInitialAdmin({
    targetEmail: emailArg ?? INITIAL_ADMIN_EMAIL,
    confirmEmail,
    password,
    fullName: fullNameArg,
  });

  // Never output password, API keys, or tokens
  console.log(
    JSON.stringify(
      {
        ok: result.ok,
        code: result.code,
        message: result.message,
        deletedPreviousAuthUser: result.deletedPreviousAuthUser,
        previousUserId: result.previousUserId,
        userId: result.userId,
        publicUserId: result.publicUserId,
        email: result.email,
        role: result.role,
        accountStatus: result.accountStatus,
        unexpectedData: result.unexpectedData,
      },
      null,
      2
    )
  );
  process.exit(result.ok ? 0 : 1);
}

// Execute ONLY when directly invoked via CLI; never on import, server startup, or migrations
const isDirectCliExecution =
  typeof process.argv[1] === 'string' &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectCliExecution) {
  runCli().catch((err) => {
    console.error(
      'Initial administrator reset failed:',
      err instanceof Error ? err.message : 'Unknown error'
    );
    process.exit(1);
  });
}
