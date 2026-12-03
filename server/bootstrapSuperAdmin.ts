import 'dotenv/config';
import crypto from 'node:crypto';
import readline from 'node:readline';
import { pathToFileURL } from 'node:url';
import type { User } from '@supabase/supabase-js';
import type { Pool, PoolClient, QueryResult, QueryResultRow } from 'pg';
import { getDbPool, testDatabaseConnection, withTransaction } from './db';
import { isAdminRole } from './middleware/auth';
import { getSupabaseAdminClient } from './supabase';
import type { AccountStatus, AppRole, KycStatus } from '../src/types/domain';

export const INITIAL_ADMIN_EMAIL = 'coin.base.officially01@gmail.com';
export const INITIAL_SUPER_ADMIN_EMAIL = INITIAL_ADMIN_EMAIL;
export const INITIAL_ADMIN_ROLE: Exclude<AppRole, 'customer'> = 'super_admin';
export const INITIAL_ADMIN_DEFAULT_NAME = 'Platform Administrator';
export const BOOTSTRAP_AUDIT_ACTION = 'INITIAL_SUPER_ADMIN_BOOTSTRAP';
const BOOTSTRAP_ADVISORY_LOCK_KEY = 88420101;
export const MIN_ADMIN_PASSWORD_LENGTH = 12;

export type BootstrapStatus =
  | 'created_and_promoted'
  | 'promoted_existing'
  | 'already_configured';

export type BootstrapErrorCode =
  | 'CONFIRMATION_REQUIRED'
  | 'UNAUTHORIZED_EMAIL'
  | 'UNAUTHORIZED_ROLE'
  | 'BACKEND_NOT_CONFIGURED'
  | 'MIGRATIONS_NOT_APPLIED'
  | 'AUTH_LOOKUP_FAILED'
  | 'PASSWORD_REQUIRED'
  | 'WEAK_PASSWORD'
  | 'PASSWORD_OVERWRITE_NOT_AUTHORIZED'
  | 'AUTH_USER_CREATION_FAILED'
  | 'AUTH_PASSWORD_UPDATE_FAILED'
  | 'PROFILE_USER_ID_MISMATCH'
  | 'EMAIL_MISMATCH'
  | 'BOOTSTRAP_TRANSACTION_FAILED';

export interface BootstrapInitialAdminOptions {
  targetEmail?: string;
  role?: AppRole;
  fullName?: string;
  password?: string;
  confirm?: boolean;
  allowPasswordReset?: boolean;
}

export interface BootstrapExecutionResult {
  ok: boolean;
  code: 'OK' | BootstrapErrorCode;
  status?: BootstrapStatus;
  changed?: boolean;
  message: string;
  userId?: string;
  publicUserId?: string;
  email?: string;
  role?: AppRole;
  accountStatus?: AccountStatus;
  createdAuthUser?: boolean;
  createdProfile?: boolean;
  passwordUpdated?: boolean;
}

export interface BootstrapDependencies {
  hasBackendConfig: () => boolean;
  ensureSchemaReady: () => Promise<boolean>;
  findAuthUserByEmail: (email: string) => Promise<User | null>;
  createAuthUser: (params: {
    email: string;
    password: string;
    email_confirm: boolean;
    user_metadata: Record<string, unknown>;
  }) => Promise<{ data: { user: User | null }; error: { message?: string } | null }>;
  updateAuthUserById: (
    userId: string,
    attributes: { password?: string; email_confirm?: boolean; user_metadata?: Record<string, unknown> }
  ) => Promise<{ data: { user: User | null }; error: { message?: string } | null }>;
  deleteAuthUser: (userId: string) => Promise<unknown>;
  runInTransaction: <T>(fn: (client: PoolClient) => Promise<T>) => Promise<T>;
  log?: (message: string) => void;
}

export function normalizeBootstrapEmail(email?: string | null): string {
  return typeof email === 'string' ? email.trim().toLowerCase() : '';
}

export function generateCandidatePublicUserId(): string {
  const randomDigits = crypto.randomInt(100000000, 1000000000);
  return String(randomDigits);
}

export function generateCandidateReferralCode(): string {
  return `FD-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
}

export function validateBootstrapPassword(password: string | undefined): {
  ok: boolean;
  code?: 'PASSWORD_REQUIRED' | 'WEAK_PASSWORD';
  message?: string;
} {
  if (!password || !password.trim()) {
    return {
      ok: false,
      code: 'PASSWORD_REQUIRED',
      message:
        'A password supplied securely at execution time is required to create the initial administrator account.',
    };
  }
  if (password.length < MIN_ADMIN_PASSWORD_LENGTH) {
    return {
      ok: false,
      code: 'WEAK_PASSWORD',
      message: `Administrator password must be at least ${MIN_ADMIN_PASSWORD_LENGTH} characters long.`,
    };
  }
  return { ok: true };
}

function createDefaultDependencies(poolOverride?: Pool): BootstrapDependencies {
  const pool = poolOverride ?? getDbPool();
  const supabaseAdmin = getSupabaseAdminClient();

  return {
    hasBackendConfig: () => Boolean(pool && supabaseAdmin),
    ensureSchemaReady: async () => {
      if (!pool) return false;
      const tableCheck = await pool.query<{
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
      const row = tableCheck.rows[0];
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
      const normalizedTarget = normalizeBootstrapEmail(email);
      let page = 1;
      const perPage = 200;

      while (true) {
        const { data, error } = await supabaseAdmin.auth.admin.listUsers({ page, perPage });
        if (error) {
          throw new Error(error.message);
        }
        const users = data?.users ?? [];
        const matched = users.find((u) => normalizeBootstrapEmail(u.email) === normalizedTarget);
        if (matched) {
          const detail = await supabaseAdmin.auth.admin.getUserById(matched.id);
          if (detail.error || !detail.data.user) {
            throw new Error(detail.error?.message ?? 'Failed to load Supabase Auth user details.');
          }
          return detail.data.user;
        }
        if (users.length < perPage) {
          return null;
        }
        page += 1;
      }
    },
    createAuthUser: async (params) => {
      if (!supabaseAdmin) throw new Error('SUPABASE_ADMIN_NOT_CONFIGURED');
      return supabaseAdmin.auth.admin.createUser(params);
    },
    updateAuthUserById: async (userId, attributes) => {
      if (!supabaseAdmin) throw new Error('SUPABASE_ADMIN_NOT_CONFIGURED');
      return supabaseAdmin.auth.admin.updateUserById(userId, attributes);
    },
    deleteAuthUser: async (userId: string) => {
      if (!supabaseAdmin) throw new Error('SUPABASE_ADMIN_NOT_CONFIGURED');
      return supabaseAdmin.auth.admin.deleteUser(userId);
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
          console.error('Bootstrap transaction rollback failed:', rollbackErr instanceof Error ? rollbackErr.message : 'Unknown error');
        }
        throw err;
      } finally {
        client.release();
      }
    },
    log: (message: string) => console.log(`[bootstrap-admin] ${message}`),
  };
}

interface ExistingProfileRow {
  id: string;
  public_user_id: string;
  email: string;
  full_name: string;
  account_status: AccountStatus;
  kyc_status: KycStatus;
  preferred_language: string;
  referral_code: string | null;
}

export async function bootstrapInitialAdmin(
  options: BootstrapInitialAdminOptions,
  depsOverride?: BootstrapDependencies
): Promise<BootstrapExecutionResult> {
  const deps = depsOverride ?? createDefaultDependencies();
  const log = deps.log ?? ((msg: string) => console.log(`[bootstrap-admin] ${msg}`));

  const normalizedTarget = normalizeBootstrapEmail(options.targetEmail ?? INITIAL_ADMIN_EMAIL);
  if (normalizedTarget !== INITIAL_ADMIN_EMAIL) {
    return {
      ok: false,
      code: 'UNAUTHORIZED_EMAIL',
      message: `Bootstrap is strictly restricted to the designated initial administrator (${INITIAL_ADMIN_EMAIL}).`,
    };
  }

  const targetRole: AppRole = options.role ?? INITIAL_ADMIN_ROLE;
  if (!isAdminRole(targetRole)) {
    return {
      ok: false,
      code: 'UNAUTHORIZED_ROLE',
      message: `Invalid administrator role "${String(targetRole)}".`,
    };
  }

  if (options.confirm !== true) {
    return {
      ok: false,
      code: 'CONFIRMATION_REQUIRED',
      message:
        'Explicit confirmation is required before creating or promoting the initial administrator account.',
    };
  }

  if (!deps.hasBackendConfig()) {
    return {
      ok: false,
      code: 'BACKEND_NOT_CONFIGURED',
      message:
        'PostgreSQL DATABASE_URL and Supabase Admin credentials must be configured before running the initial administrator bootstrap.',
    };
  }

  const schemaReady = await deps.ensureSchemaReady();
  if (!schemaReady) {
    return {
      ok: false,
      code: 'MIGRATIONS_NOT_APPLIED',
      message:
        'Database schema migrations (001-010) must be applied before running the initial administrator bootstrap.',
    };
  }

  log(`Checking Supabase Auth for designated administrator (${INITIAL_ADMIN_EMAIL})...`);

  let existingAuthUser: User | null;
  try {
    existingAuthUser = await deps.findAuthUserByEmail(INITIAL_ADMIN_EMAIL);
  } catch (err) {
    const reason = err instanceof Error ? err.message : 'Supabase Auth lookup failed';
    return {
      ok: false,
      code: 'AUTH_LOOKUP_FAILED',
      message: `Unable to query Supabase Auth account: ${reason}`,
    };
  }

  const cleanFullName =
    typeof options.fullName === 'string' && options.fullName.trim()
      ? options.fullName.trim()
      : INITIAL_ADMIN_DEFAULT_NAME;

  let authUser: User;
  let createdAuthUser = false;
  let passwordUpdated = false;

  if (!existingAuthUser) {
    const pwCheck = validateBootstrapPassword(options.password);
    if (!pwCheck.ok) {
      return {
        ok: false,
        code: pwCheck.code!,
        message: pwCheck.message!,
      };
    }

    log(`No existing Supabase Auth account found for ${INITIAL_ADMIN_EMAIL}; creating Auth user...`);
    const created = await deps.createAuthUser({
      email: INITIAL_ADMIN_EMAIL,
      password: options.password!,
      email_confirm: true,
      user_metadata: {
        full_name: cleanFullName,
        preferred_language: 'English',
      },
    });

    if (created.error || !created.data.user) {
      return {
        ok: false,
        code: 'AUTH_USER_CREATION_FAILED',
        message: `Failed to create Supabase Auth user: ${created.error?.message ?? 'Unknown Auth error'}`,
      };
    }

    authUser = created.data.user;
    createdAuthUser = true;
    log(`Created Supabase Auth user ${authUser.id} (${INITIAL_ADMIN_EMAIL}).`);
  } else {
    authUser = existingAuthUser;
    log(`Located existing Supabase Auth user ${authUser.id} (${INITIAL_ADMIN_EMAIL}).`);

    if (options.password !== undefined && options.password !== '') {
      if (options.allowPasswordReset !== true) {
        return {
          ok: false,
          code: 'PASSWORD_OVERWRITE_NOT_AUTHORIZED',
          message:
            'Account already exists in Supabase Auth. Refusing to overwrite existing password without explicit authorization.',
        };
      }
      const pwCheck = validateBootstrapPassword(options.password);
      if (!pwCheck.ok) {
        return {
          ok: false,
          code: pwCheck.code!,
          message: pwCheck.message!,
        };
      }
      const updated = await deps.updateAuthUserById(authUser.id, {
        password: options.password,
        email_confirm: true,
      });
      if (updated.error) {
        return {
          ok: false,
          code: 'AUTH_PASSWORD_UPDATE_FAILED',
          message: `Failed to update authorized account password: ${updated.error.message ?? 'Unknown error'}`,
        };
      }
      passwordUpdated = true;
      log(`Updated password for existing Supabase Auth user ${authUser.id} per explicit authorization.`);
    } else if (!authUser.email_confirmed_at) {
      // Confirm email without touching the existing password
      const confirmedEmail = await deps.updateAuthUserById(authUser.id, { email_confirm: true });
      if (confirmedEmail.error) {
        return {
          ok: false,
          code: 'AUTH_LOOKUP_FAILED',
          message: `Failed to confirm existing Supabase Auth user email: ${confirmedEmail.error.message ?? 'Unknown error'}`,
        };
      }
      log(`Confirmed email verification timestamp on existing Supabase Auth user ${authUser.id}.`);
    }
  }

  try {
    const txOutcome = await deps.runInTransaction(async (client) => {
      await client.query('SELECT pg_advisory_xact_lock($1)', [BOOTSTRAP_ADVISORY_LOCK_KEY]);

      const byIdRes = (await client.query<ExistingProfileRow>(
        `
        SELECT id::text AS id, public_user_id, email, full_name, account_status, kyc_status, preferred_language, referral_code
        FROM public.profiles
        WHERE id = $1
        LIMIT 1
        `,
        [authUser.id]
      )) as QueryResult<ExistingProfileRow>;

      const byEmailRes = (await client.query<ExistingProfileRow>(
        `
        SELECT id::text AS id, public_user_id, email, full_name, account_status, kyc_status, preferred_language, referral_code
        FROM public.profiles
        WHERE LOWER(email) = LOWER($1)
        LIMIT 1
        `,
        [INITIAL_ADMIN_EMAIL]
      )) as QueryResult<ExistingProfileRow>;

      const existingById = byIdRes.rows[0] ?? null;
      const existingByEmail = byEmailRes.rows[0] ?? null;

      if (existingByEmail && existingByEmail.id !== authUser.id) {
        throw Object.assign(
          new Error(
            `Existing public.profiles row (${existingByEmail.id}) for ${INITIAL_ADMIN_EMAIL} does not match Supabase Auth user ID (${authUser.id}).`
          ),
          { bootstrapCode: 'PROFILE_USER_ID_MISMATCH' as BootstrapErrorCode }
        );
      }

      if (existingById && normalizeBootstrapEmail(existingById.email) !== INITIAL_ADMIN_EMAIL) {
        throw Object.assign(
          new Error(
            `Profile ${existingById.id} has mismatched email and cannot be promoted under ${INITIAL_ADMIN_EMAIL}.`
          ),
          { bootstrapCode: 'EMAIL_MISMATCH' as BootstrapErrorCode }
        );
      }

      let createdProfile = false;
      let publicUserId: string;
      let profileEmail = INITIAL_ADMIN_EMAIL;
      let previousStatus: AccountStatus | null = existingById?.account_status ?? null;
      let statusChanged = false;

      if (!existingById) {
        createdProfile = true;
        publicUserId = generateCandidatePublicUserId();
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

        const insertedProfile = await client.query<{
          public_user_id: string;
          email: string;
        }>(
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
          SET account_status = 'active',
              closed_at = NULL,
              referral_code = COALESCE(public.profiles.referral_code, EXCLUDED.referral_code),
              updated_at = NOW()
          RETURNING public_user_id, email
          `,
          [authUser.id, publicUserId, INITIAL_ADMIN_EMAIL, cleanFullName, ownReferralCode]
        );
        publicUserId = insertedProfile.rows[0]?.public_user_id ?? publicUserId;
        profileEmail = insertedProfile.rows[0]?.email ?? INITIAL_ADMIN_EMAIL;
        statusChanged = true;
      } else {
        publicUserId = existingById.public_user_id;
        profileEmail = existingById.email;
        const needsActivation = existingById.account_status !== 'active';
        const needsEmailNormalization = existingById.email !== INITIAL_ADMIN_EMAIL;
        const needsReferralBackfill = !existingById.referral_code;

        if (needsActivation || needsEmailNormalization || needsReferralBackfill) {
          const fallbackReferralCode = needsReferralBackfill ? generateCandidateReferralCode() : null;
          const updatedProfile = await client.query<{ email: string }>(
            `
            UPDATE public.profiles
            SET account_status = 'active',
                closed_at = NULL,
                email = $2,
                referral_code = COALESCE(referral_code, $3),
                updated_at = NOW()
            WHERE id = $1
            RETURNING email
            `,
            [authUser.id, INITIAL_ADMIN_EMAIL, fallbackReferralCode]
          );
          profileEmail = updatedProfile.rows[0]?.email ?? INITIAL_ADMIN_EMAIL;
          if (needsActivation) {
            statusChanged = true;
          }
        }
      }

      await client.query(
        `
        INSERT INTO public.wallet_balances (user_id, asset_symbol, available, reserved)
        SELECT $1, a.symbol, 0, 0
        FROM public.assets a
        WHERE a.is_enabled = TRUE
        ON CONFLICT (user_id, asset_symbol) DO NOTHING
        `,
        [authUser.id]
      );

      const rolesRes = await client.query<{ id: string; role: AppRole }>(
        `
        SELECT id::text AS id, role
        FROM public.user_roles
        WHERE user_id = $1
        `,
        [authUser.id]
      );
      const currentRoles = rolesRes.rows.map((r) => r.role);
      const alreadySoleTargetRole =
        currentRoles.length === 1 && currentRoles[0] === targetRole;

      let roleRowId = rolesRes.rows.find((r) => r.role === targetRole)?.id ?? null;
      let roleChanged = false;

      if (!alreadySoleTargetRole) {
        await client.query(
          `DELETE FROM public.user_roles WHERE user_id = $1 AND role <> $2`,
          [authUser.id, targetRole]
        );
        const roleInsert = await client.query<{ id: string }>(
          `
          INSERT INTO public.user_roles (user_id, role, assigned_by)
          VALUES ($1, $2, NULL)
          ON CONFLICT (user_id, role) DO UPDATE
          SET role = EXCLUDED.role
          RETURNING id::text AS id
          `,
          [authUser.id, targetRole]
        );
        roleRowId = roleInsert.rows[0]?.id ?? roleRowId ?? authUser.id;
        roleChanged = true;
      }

      const changed = createdProfile || statusChanged || roleChanged || createdAuthUser || passwordUpdated;

      if (createdProfile || statusChanged || roleChanged) {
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
          VALUES ($1, 'CLI_ADMIN_BOOTSTRAP', $2, $1, $3, 'user_roles', $4, $5)
          `,
          [
            authUser.id,
            BOOTSTRAP_AUDIT_ACTION,
            publicUserId,
            roleRowId ?? authUser.id,
            `Initial administrator bootstrap for ${INITIAL_ADMIN_EMAIL} (role=${targetRole}, account_status=active, previous_status=${previousStatus ?? 'none'}, created_profile=${createdProfile}).`,
          ]
        );
      }

      const status: BootstrapStatus = !changed
        ? 'already_configured'
        : createdAuthUser
          ? 'created_and_promoted'
          : 'promoted_existing';

      return {
        status,
        changed,
        publicUserId,
        profileEmail,
        createdProfile,
      };
    });

    const msg =
      txOutcome.status === 'already_configured'
        ? `Administrator ${txOutcome.profileEmail} (${authUser.id}) is already active with ${targetRole}; no changes applied.`
        : txOutcome.status === 'created_and_promoted'
          ? `Created and promoted initial administrator ${txOutcome.profileEmail} (${authUser.id}) with role ${targetRole} and active account status.`
          : `Promoted existing account ${txOutcome.profileEmail} (${authUser.id}) to ${targetRole} with active account status.`;

    log(msg);

    return {
      ok: true,
      code: 'OK',
      status: txOutcome.status,
      changed: txOutcome.changed,
      message: msg,
      userId: authUser.id,
      publicUserId: txOutcome.publicUserId,
      email: txOutcome.profileEmail,
      role: targetRole,
      accountStatus: 'active',
      createdAuthUser,
      createdProfile: txOutcome.createdProfile,
      passwordUpdated,
    };
  } catch (err) {
    // Only roll back newly created Supabase Auth account; never delete pre-existing users
    if (createdAuthUser) {
      try {
        await deps.deleteAuthUser(authUser.id);
        log(`Rolled back newly created Supabase Auth user ${authUser.id} after profile/role transaction failure.`);
      } catch (cleanupErr) {
        log(
          `Warning: Auth rollback failed for ${authUser.id}: ${
            cleanupErr instanceof Error ? cleanupErr.message : 'Unknown error'
          }`
        );
      }
    }

    const customCode =
      err && typeof err === 'object' && 'bootstrapCode' in err
        ? (err as { bootstrapCode?: BootstrapErrorCode }).bootstrapCode
        : undefined;
    const message = err instanceof Error ? err.message : 'Database bootstrap transaction failed.';
    return {
      ok: false,
      code: customCode ?? 'BOOTSTRAP_TRANSACTION_FAILED',
      message,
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
          reject(new Error('Bootstrap cancelled by operator.'));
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
  if (!args.includes('--bootstrap-initial-admin')) {
    console.error(
      'Usage: npx tsx server/bootstrapSuperAdmin.ts --bootstrap-initial-admin [--confirm=coin.base.officially01@gmail.com] [--reset-password]'
    );
    process.exit(1);
  }

  if (args.some((a) => a === '--password' || a.startsWith('--password='))) {
    console.error(
      'Refusing password via CLI flag. Supply INITIAL_ADMIN_PASSWORD via execution-time env or enter it interactively when prompted.'
    );
    process.exit(1);
  }

  const dbHealth = await testDatabaseConnection();
  if (!dbHealth.connected) {
    console.error('Bootstrap aborted:', dbHealth.reason);
    process.exit(1);
  }

  const supabaseAdmin = getSupabaseAdminClient();
  if (!supabaseAdmin) {
    console.error('Bootstrap aborted: SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be configured.');
    process.exit(1);
  }

  const envPassword = process.env.INITIAL_ADMIN_PASSWORD;
  const allowPasswordReset = args.includes('--reset-password');

  // Determine confirmation before making any privilege assignment
  const cliConfirmEmail = normalizeBootstrapEmail(getArgValue(args, '--confirm='));
  let confirmed = false;

  if (process.stdin.isTTY && !cliConfirmEmail) {
    console.log('');
    console.log('=== For-Dan One-Time Initial Administrator Bootstrap ===');
    console.log(`Target Email : ${INITIAL_ADMIN_EMAIL}`);
    console.log(`Target Role  : ${INITIAL_ADMIN_ROLE}`);
    console.log('Target Status: active');
    console.log('');
    const answer = await promptLine(
      `Type "CONFIRM" to authorize administrator setup for ${INITIAL_ADMIN_EMAIL}: `
    );
    confirmed = answer.trim() === 'CONFIRM';
  } else {
    confirmed = cliConfirmEmail === INITIAL_ADMIN_EMAIL;
  }

  if (!confirmed) {
    console.error(
      'Bootstrap aborted: explicit confirmation is required (--confirm=coin.base.officially01@gmail.com or interactive CONFIRM).'
    );
    process.exit(1);
  }

  // Only ask for password interactively if Auth user does not exist yet (or --reset-password was passed) and INITIAL_ADMIN_PASSWORD is not set
  let passwordToUse = envPassword;
  if (!passwordToUse) {
    const defaultDeps = createDefaultDependencies();
    const existing = await defaultDeps.findAuthUserByEmail(INITIAL_ADMIN_EMAIL);
    if (!existing || allowPasswordReset) {
      const first = await promptHiddenPassword(
        `Enter password for ${INITIAL_ADMIN_EMAIL} (min ${MIN_ADMIN_PASSWORD_LENGTH} chars, input hidden): `
      );
      const second = await promptHiddenPassword('Confirm password (input hidden): ');
      if (first !== second) {
        console.error('Bootstrap aborted: entered passwords did not match.');
        process.exit(1);
      }
      passwordToUse = first;
    }
  }

  const fullNameArg = getArgValue(args, '--name=');
  const result = await bootstrapInitialAdmin({
    targetEmail: INITIAL_ADMIN_EMAIL,
    role: INITIAL_ADMIN_ROLE,
    fullName: fullNameArg,
    password: passwordToUse,
    confirm: true,
    allowPasswordReset,
  });

  // Never log password, API secrets, or tokens
  console.log(
    JSON.stringify(
      {
        ok: result.ok,
        code: result.code,
        status: result.status,
        changed: result.changed,
        message: result.message,
        userId: result.userId,
        publicUserId: result.publicUserId,
        email: result.email,
        role: result.role,
        accountStatus: result.accountStatus,
        createdAuthUser: result.createdAuthUser,
        createdProfile: result.createdProfile,
        passwordUpdated: result.passwordUpdated,
      },
      null,
      2
    )
  );
  process.exit(result.ok ? 0 : 1);
}

// Execute ONLY when invoked directly as a standalone CLI script; never on import or server startup
const isDirectCliExecution =
  typeof process.argv[1] === 'string' &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectCliExecution) {
  runCli().catch((err) => {
    console.error('Initial administrator bootstrap failed:', err instanceof Error ? err.message : 'Unknown error');
    process.exit(1);
  });
}
