import crypto from 'node:crypto';
import { Router, type Request, type RequestHandler } from 'express';
import type { Pool, PoolClient, QueryResult, QueryResultRow } from 'pg';
import { getEnvConfig } from '../config';
import { dbQuery, withTransaction } from '../db';
import { getHostDomainConfigFromEnv, resolveRequestHostContext } from '../hostname';
import {
  clearAuthCookies,
  createRequireAuth,
  extractAccessToken,
  isAdminRole,
  requireAuth,
  requireBackendReady,
  resolveSessionWithActiveCheck,
  setAuthCookies,
  type AuthMiddlewareDependencies,
  type AuthSessionTokens,
} from '../middleware/auth';
import {
  asyncHandler,
  createRateLimiter,
  getClientRateLimitIp,
  type RateLimiterInstance,
} from '../middleware/security';
import { getSupabaseAdminClient, getSupabaseAuthClient } from '../supabase';
import { normalizePhoneNumber, parseLoginIdentifier } from '../services/phone';
import { extractServerConnectionContext } from '../services/connectionContext';
import { captureAndRecordAuthSecurityEvent } from '../services/securityEvents';
import {
  sendLoginSecurityAlertEmail,
  sendPasswordChangedAlertEmail,
  sendPasswordRecoveryCodeEmail,
  sendTransactionalEmailBestEffort,
  sendVerificationCodeEmail,
  type EmailTransportFn,
} from '../services/emailService';
import {
  generateCandidateReferralCode,
  normalizeReferralCodeInput,
  processRegistrationReferral,
} from './referrals';
import { dispatchPushPostCommit, type SendPushToUserFn } from '../services/pushService';
import type { AccountStatus, AppRole, KycStatus } from '../../src/types/domain';

const DEFAULT_CHALLENGE_TTL_SECONDS = 15 * 60;
const DEFAULT_RESEND_COOLDOWN_SECONDS = 60;
const DEFAULT_MAX_VERIFY_ATTEMPTS = 5;
const DEFAULT_RECOVERY_TOKEN_TTL_SECONDS = 10 * 60;

function generateCandidatePublicUserId(): string {
  const randomDigits = Math.floor(100000000 + Math.random() * 899999999);
  return String(randomDigits);
}

async function fetchAccountSnapshot(
  userId: string,
  queryFn: typeof dbQuery = dbQuery
) {
  const profileRes = await queryFn<{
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
    created_at: string;
  }>(
    `
    SELECT
      id,
      public_user_id,
      email,
      full_name,
      phone,
      totp_enabled,
      account_status,
      kyc_status,
      preferred_language,
      referral_code,
      created_at::text AS created_at
    FROM public.profiles
    WHERE id = $1
    `,
    [userId]
  );

  const roleRes = await queryFn<{
    id: string;
    user_id: string;
    role: AppRole;
    assigned_by: string | null;
    created_at: string;
  }>(
    `
    SELECT
      id,
      user_id,
      role,
      assigned_by,
      created_at::text AS created_at
    FROM public.user_roles
    WHERE user_id = $1
    ORDER BY CASE role
      WHEN 'super_admin' THEN 1
      WHEN 'finance_admin' THEN 2
      WHEN 'operations_admin' THEN 3
      WHEN 'compliance_admin' THEN 4
      ELSE 5
    END
    LIMIT 1
    `,
    [userId]
  );

  const balanceRes = await queryFn<{
    id: string;
    user_id: string;
    asset_symbol: string;
    available: string;
    reserved: string;
    updated_at: string;
  }>(
    `
    SELECT
      id,
      user_id,
      asset_symbol,
      available::text AS available,
      reserved::text AS reserved,
      updated_at::text AS updated_at
    FROM public.wallet_balances
    WHERE user_id = $1
    ORDER BY asset_symbol ASC
    `,
    [userId]
  );

  const p = profileRes.rows[0];
  if (!p) return null;

  return {
    profile: {
      id: p.id,
      publicUserId: p.public_user_id,
      email: p.email,
      fullName: p.full_name,
      phone: p.phone,
      twoFactorEnabled: p.totp_enabled,
      accountStatus: p.account_status,
      kycStatus: p.kyc_status,
      preferredLanguage: p.preferred_language,
      referralCode: p.referral_code ?? null,
      createdAt: p.created_at,
    },
    role: roleRes.rows[0]?.role ?? ('customer' as AppRole),
    balances: balanceRes.rows.map((b) => ({
      id: b.id,
      userId: b.user_id,
      assetSymbol: b.asset_symbol,
      available: Number(b.available),
      reserved: Number(b.reserved),
      updatedAt: b.updated_at,
    })),
  };
}

export function buildCanonicalRateLimitIdentifier(rawIdentifier: unknown): string | null {
  if (typeof rawIdentifier !== 'string') return null;
  const trimmed = rawIdentifier.trim();
  if (!trimmed) return null;

  const parsed = parseLoginIdentifier(trimmed);
  switch (parsed.kind) {
    case 'email':
      return `email:${parsed.email}`;
    case 'phone':
      return `phone:${parsed.phone}`;
    case 'public_user_id':
      return `uid:${parsed.publicUserId}`;
    case 'invalid':
      // Collapse all malformed/invalid identifiers into one constant bucket to prevent cardinality DoS
      return 'invalid:__unclassified__';
  }
}

export function hashRateLimitIdentifier(canonicalIdentifier: string): string {
  return crypto.createHash('sha256').update(canonicalIdentifier).digest('hex').slice(0, 32);
}

function extractNormalizedIdentifierKey(req: Request): string[] {
  const ipKey = `ip:${getClientRateLimitIp(req)}`;
  const canonical = buildCanonicalRateLimitIdentifier(req.body?.identifier);
  if (!canonical) return [ipKey];
  return [ipKey, `id:${hashRateLimitIdentifier(canonical)}`];
}

export interface AuthRouteServiceOverrides {
  isBackendReady?: () => boolean;
  lookupEmailByPublicUserId?: (publicUserId: string) => Promise<string | null>;
  lookupEmailByPhone?: (phone: string) => Promise<string | null>;
  generateLink?: (params: {
    type: 'signup' | 'magiclink' | 'recovery';
    email: string;
    password?: string;
    options?: { data?: Record<string, unknown> };
  }) => Promise<{
    data: {
      properties: { email_otp?: string | null } | null;
      user: { id: string; email?: string | null; email_confirmed_at?: string | null } | null;
    };
    error: { message?: string } | null;
  }>;
  verifyOtp?: (params: {
    email: string;
    token: string;
    type: 'email' | 'recovery';
  }) => Promise<{
    data: {
      session: AuthSessionTokens | null;
      user: { id: string; email?: string | null; email_confirmed_at?: string | null } | null;
    };
    error: { message?: string } | null;
  }>;
  getAuthUserById?: (userId: string) => Promise<{
    data: { user: { id: string; email?: string | null; email_confirmed_at?: string | null } | null };
    error: { message?: string } | null;
  }>;
  deleteAuthUser?: (userId: string) => Promise<unknown>;
  signInWithPassword?: (params: {
    email: string;
    password: string;
  }) => Promise<{
    data: {
      session: AuthSessionTokens | null;
      user: { id: string; email?: string | null; email_confirmed_at?: string | null } | null;
    };
    error: { message?: string } | null;
  }>;
  signOut?: (jwt: string, scope?: 'global' | 'local' | 'others') => Promise<unknown>;
  updateUserPassword?: (
    userId: string,
    newPassword: string
  ) => Promise<{ error: { message?: string } | null }>;
  fetchAccountSnapshot?: (userId: string) => Promise<Awaited<ReturnType<typeof fetchAccountSnapshot>>>;
  recordSecurityEvent?: (params: {
    req: Request;
    eventType: 'register' | 'login_success' | 'login_failure';
    userId: string | null;
    identifierAttempted?: string | null;
  }) => Promise<unknown>;
  sendEmail?: EmailTransportFn;
  resendCooldownSeconds?: number;
  challengeTtlSeconds?: number;
  maxVerifyAttempts?: number;
  recoveryTokenTtlSeconds?: number;
}

export interface AuthRouterOptions {
  pool?: Pool;
  rateLimits?: {
    windowMs?: number;
    maxBuckets?: number;
    loginMax?: number;
    registerMax?: number;
    verifyEmailMax?: number;
    resendVerificationMax?: number;
    recoverMax?: number;
    recoverVerifyMax?: number;
    recoverResetMax?: number;
    updatePasswordMax?: number;
    now?: () => number;
  };
  sessionDeps?: AuthMiddlewareDependencies;
  authService?: AuthRouteServiceOverrides;
  sendPushFn?: SendPushToUserFn;
  fetchBalancesForUser?: (userId: string) => Promise<
    Array<{
      id: string;
      userId: string;
      assetSymbol: string;
      available: number;
      reserved: number;
      updatedAt: string;
    }>
  >;
}

export interface AuthRouterWithLimiters {
  router: Router;
  limiters: {
    register: RateLimiterInstance;
    verifyEmail: RateLimiterInstance;
    resendVerification: RateLimiterInstance;
    login: RateLimiterInstance;
    recover: RateLimiterInstance;
    recoverVerify: RateLimiterInstance;
    recoverReset: RateLimiterInstance;
    updatePassword: RateLimiterInstance;
  };
}

export function createAuthRouterWithLimiters(
  options?: AuthRouterOptions
): AuthRouterWithLimiters {
  const router = Router();
  const windowMs = options?.rateLimits?.windowMs ?? 15 * 60 * 1000;
  const maxBuckets = options?.rateLimits?.maxBuckets;
  const now = options?.rateLimits?.now;
  const getNowMs = () => (now ? now() : Date.now());
  const resendCooldownSeconds =
    options?.authService?.resendCooldownSeconds ?? DEFAULT_RESEND_COOLDOWN_SECONDS;
  const challengeTtlSeconds =
    options?.authService?.challengeTtlSeconds ?? DEFAULT_CHALLENGE_TTL_SECONDS;
  const maxVerifyAttempts =
    options?.authService?.maxVerifyAttempts ?? DEFAULT_MAX_VERIFY_ATTEMPTS;
  const recoveryTokenTtlSeconds =
    options?.authService?.recoveryTokenTtlSeconds ?? DEFAULT_RECOVERY_TOKEN_TTL_SECONDS;
  const emailTransport = options?.authService?.sendEmail;

  const ensureBackendReady: RequestHandler = options?.authService?.isBackendReady
    ? (_req, res, next) => {
        if (!options.authService!.isBackendReady!()) {
          res.status(503).json({
            ok: false,
            code: 'BACKEND_NOT_CONFIGURED',
            message:
              'Supabase PostgreSQL database and Auth secrets must be configured in the server environment before this operation can proceed.',
          });
          return;
        }
        next();
      }
    : requireBackendReady;

  const requireAuthMiddleware = options?.sessionDeps
    ? createRequireAuth(options.sessionDeps)
    : requireAuth;

  const recordSecurityEvent =
    options?.authService?.recordSecurityEvent ?? captureAndRecordAuthSecurityEvent;

  async function queryDb<T extends QueryResultRow = QueryResultRow>(
    text: string,
    params?: unknown[]
  ): Promise<QueryResult<T>> {
    if (options?.pool) {
      return options.pool.query<T>(text, params);
    }
    return dbQuery<T>(text, params);
  }

  const loadAccountSnapshot =
    options?.authService?.fetchAccountSnapshot ??
    ((userId: string) => fetchAccountSnapshot(userId, queryDb as typeof dbQuery));

  async function runInTx<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
    if (!options?.pool) {
      return withTransaction(fn);
    }
    const client = await options.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch (rollbackErr) {
        console.error('Transaction rollback error:', rollbackErr);
      }
      throw err;
    } finally {
      client.release();
    }
  }

  const registerLimiter = createRateLimiter({
    keyPrefix: 'auth:register',
    windowMs,
    maxBuckets,
    maxRequests: options?.rateLimits?.registerMax ?? 5,
    now,
  });

  const verifyEmailLimiter = createRateLimiter({
    keyPrefix: 'auth:verify-email',
    windowMs,
    maxBuckets,
    maxRequests: options?.rateLimits?.verifyEmailMax ?? 15,
    now,
  });

  const resendVerificationLimiter = createRateLimiter({
    keyPrefix: 'auth:resend-verification',
    windowMs,
    maxBuckets,
    maxRequests: options?.rateLimits?.resendVerificationMax ?? 5,
    now,
  });

  const loginLimiter = createRateLimiter({
    keyPrefix: 'auth:login',
    windowMs,
    maxBuckets,
    maxRequests: options?.rateLimits?.loginMax ?? 10,
    extractKeys: extractNormalizedIdentifierKey,
    now,
  });

  const recoverLimiter = createRateLimiter({
    keyPrefix: 'auth:recover',
    windowMs,
    maxBuckets,
    maxRequests: options?.rateLimits?.recoverMax ?? 5,
    extractKeys: extractNormalizedIdentifierKey,
    now,
  });

  const recoverVerifyLimiter = createRateLimiter({
    keyPrefix: 'auth:recover-verify',
    windowMs,
    maxBuckets,
    maxRequests: options?.rateLimits?.recoverVerifyMax ?? 15,
    extractKeys: extractNormalizedIdentifierKey,
    now,
  });

  const recoverResetLimiter = createRateLimiter({
    keyPrefix: 'auth:recover-reset',
    windowMs,
    maxBuckets,
    maxRequests: options?.rateLimits?.recoverResetMax ?? 10,
    now,
  });

  const updatePasswordLimiter = createRateLimiter({
    keyPrefix: 'auth:update-password',
    windowMs,
    maxBuckets,
    maxRequests: options?.rateLimits?.updatePasswordMax ?? 8,
    extractKeys: (req) => {
      const keys = [`ip:${getClientRateLimitIp(req)}`];
      if (req.auth?.userId) keys.push(`uid:${req.auth.userId}`);
      return keys;
    },
    now,
  });

  const getGenerateLinkFn = () =>
    options?.authService?.generateLink ??
    ((params: {
      type: 'signup' | 'magiclink' | 'recovery';
      email: string;
      password?: string;
      options?: { data?: Record<string, unknown> };
    }) => {
      const admin = getSupabaseAdminClient()!;
      if (params.type === 'signup') {
        return admin.auth.admin.generateLink({
          type: 'signup',
          email: params.email,
          password: params.password ?? '',
          options: params.options,
        });
      }
      if (params.type === 'recovery') {
        return admin.auth.admin.generateLink({
          type: 'recovery',
          email: params.email,
        });
      }
      return admin.auth.admin.generateLink({
        type: 'magiclink',
        email: params.email,
      });
    });

  const getVerifyOtpFn = () =>
    options?.authService?.verifyOtp ??
    ((params: { email: string; token: string; type: 'email' | 'recovery' }) =>
      getSupabaseAuthClient()!.auth.verifyOtp({
        email: params.email,
        token: params.token,
        type: params.type,
      }));

  const getAuthUserByIdFn = () =>
    options?.authService?.getAuthUserById ??
    ((userId: string) => getSupabaseAdminClient()!.auth.admin.getUserById(userId));

  async function resolveProfileByIdentifier(cleanIdentifier: string): Promise<{
    id: string;
    email: string;
    fullName: string | null;
    accountStatus: AccountStatus;
  } | null> {
    const parsedIdentifier = parseLoginIdentifier(cleanIdentifier);
    if (parsedIdentifier.kind === 'invalid') {
      return null;
    }

    if (parsedIdentifier.kind === 'email') {
      const lookup = await queryDb<{
        id: string;
        email: string;
        full_name: string | null;
        account_status: AccountStatus;
      }>(
        `
        SELECT id, email, full_name, account_status
        FROM public.profiles
        WHERE LOWER(email) = LOWER($1) AND account_status <> 'closed'
        LIMIT 1
        `,
        [parsedIdentifier.email]
      );
      const row = lookup.rows[0];
      return row
        ? {
            id: row.id,
            email: row.email.toLowerCase(),
            fullName: row.full_name,
            accountStatus: row.account_status,
          }
        : null;
    }

    if (parsedIdentifier.kind === 'public_user_id') {
      if (options?.authService?.lookupEmailByPublicUserId) {
        const email = await options.authService.lookupEmailByPublicUserId(
          parsedIdentifier.publicUserId
        );
        if (!email) return null;
        const prof = await queryDb<{
          id: string;
          email: string;
          full_name: string | null;
          account_status: AccountStatus;
        }>(
          `SELECT id, email, full_name, account_status FROM public.profiles WHERE LOWER(email) = LOWER($1) AND account_status <> 'closed' LIMIT 1`,
          [email]
        );
        const row = prof.rows[0];
        return row
          ? {
              id: row.id,
              email: row.email.toLowerCase(),
              fullName: row.full_name,
              accountStatus: row.account_status,
            }
          : { id: 'mock-lookup-id', email: email.toLowerCase(), fullName: null, accountStatus: 'active' };
      }

      const lookup = await queryDb<{
        id: string;
        email: string;
        full_name: string | null;
        account_status: AccountStatus;
      }>(
        `
        SELECT id, email, full_name, account_status
        FROM public.profiles
        WHERE public_user_id = $1 AND account_status <> 'closed'
        LIMIT 1
        `,
        [parsedIdentifier.publicUserId]
      );
      const row = lookup.rows[0];
      return row
        ? {
            id: row.id,
            email: row.email.toLowerCase(),
            fullName: row.full_name,
            accountStatus: row.account_status,
          }
        : null;
    }

    if (options?.authService?.lookupEmailByPhone) {
      const email = await options.authService.lookupEmailByPhone(parsedIdentifier.phone);
      if (!email) return null;
      const prof = await queryDb<{
        id: string;
        email: string;
        full_name: string | null;
        account_status: AccountStatus;
      }>(
        `SELECT id, email, full_name, account_status FROM public.profiles WHERE LOWER(email) = LOWER($1) AND account_status <> 'closed' LIMIT 1`,
        [email]
      );
      const row = prof.rows[0];
      return row
        ? {
            id: row.id,
            email: row.email.toLowerCase(),
            fullName: row.full_name,
            accountStatus: row.account_status,
          }
        : { id: 'mock-lookup-id', email: email.toLowerCase(), fullName: null, accountStatus: 'active' };
    }

    const lookup = await queryDb<{
      id: string;
      email: string;
      full_name: string | null;
      account_status: AccountStatus;
    }>(
      `
      SELECT id, email, full_name, account_status
      FROM public.profiles
      WHERE phone = $1 AND phone IS NOT NULL AND account_status <> 'closed'
      LIMIT 1
      `,
      [parsedIdentifier.phone]
    );
    const row = lookup.rows[0];
    return row
      ? {
          id: row.id,
          email: row.email.toLowerCase(),
          fullName: row.full_name,
          accountStatus: row.account_status,
        }
      : null;
  }

  router.post(
    '/register',
    registerLimiter.middleware,
    ensureBackendReady,
    asyncHandler(async (req, res) => {
      const hostContext =
        req.hostContext ?? resolveRequestHostContext(req, getHostDomainConfigFromEnv());
      if (hostContext.mode === 'admin') {
        res.status(403).json({
          ok: false,
          code: 'REGISTRATION_DISABLED_ON_ADMIN_HOST',
          message: 'Account registration is disabled on the administration domain.',
        });
        return;
      }

      const { fullName, email, phone, password, preferredLanguage, referralCode } = req.body ?? {};
      const cleanEmail = typeof email === 'string' ? email.trim().toLowerCase() : '';
      const cleanName = typeof fullName === 'string' ? fullName.trim() : '';
      const cleanLang =
        typeof preferredLanguage === 'string' && preferredLanguage.trim()
          ? preferredLanguage.trim()
          : 'English';
      const normalizedReferralCode = normalizeReferralCodeInput(referralCode);

      const phoneResult = normalizePhoneNumber(phone);
      if (phoneResult.ok === false) {
        res.status(400).json({
          ok: false,
          code: phoneResult.code,
          message: phoneResult.message,
        });
        return;
      }
      const normalizedPhone = phoneResult.value;

      if (
        !cleanName ||
        !cleanEmail ||
        !cleanEmail.includes('@') ||
        typeof password !== 'string' ||
        password.length < 8
      ) {
        res.status(400).json({
          ok: false,
          code: 'VALIDATION_ERROR',
          message: 'Full name, valid email, and password (minimum 8 characters) are required.',
        });
        return;
      }

      const generateLinkFn = getGenerateLinkFn();
      const deleteAuthUserFn =
        options?.authService?.deleteAuthUser ??
        ((userId: string) => getSupabaseAdminClient()!.auth.admin.deleteUser(userId));

      const existing = await queryDb<{ id: string }>(
        'SELECT id FROM public.profiles WHERE LOWER(email) = LOWER($1) LIMIT 1',
        [cleanEmail]
      );
      if (existing.rows.length > 0) {
        res.status(409).json({
          ok: false,
          code: 'EMAIL_EXISTS',
          message: 'An account with this email already exists.',
        });
        return;
      }

      if (normalizedPhone !== null) {
        const existingPhone = await queryDb<{ id: string }>(
          'SELECT id FROM public.profiles WHERE phone = $1 AND phone IS NOT NULL LIMIT 1',
          [normalizedPhone]
        );
        if (existingPhone.rows.length > 0) {
          res.status(409).json({
            ok: false,
            code: 'PHONE_EXISTS',
            message: 'An account with this phone number already exists.',
          });
          return;
        }
      }

      let inviterUserId: string | null = null;
      if (normalizedReferralCode) {
        const inviterRes = await queryDb<{ id: string; account_status: AccountStatus }>(
          `SELECT id, account_status
           FROM public.profiles
           WHERE UPPER(referral_code) = $1
           LIMIT 1`,
          [normalizedReferralCode]
        );
        const inviter = inviterRes.rows[0];
        if (!inviter || inviter.account_status !== 'active') {
          res.status(400).json({
            ok: false,
            code: 'INVALID_REFERRAL_CODE',
            message: 'The entered referral code is invalid or belongs to an inactive account.',
          });
          return;
        }
        inviterUserId = inviter.id;
      }

      const createdLink = await generateLinkFn({
        type: 'signup',
        email: cleanEmail,
        password,
        options: {
          data: {
            full_name: cleanName,
            ...(normalizedPhone !== null ? { phone: normalizedPhone } : {}),
            preferred_language: cleanLang,
          },
        },
      });

      const emailOtp = createdLink.data?.properties?.email_otp ?? null;
      const createdUser = createdLink.data?.user ?? null;

      if (createdLink.error || !createdUser) {
        const rawErrMsg = createdLink.error?.message ?? 'Unknown auth registration error';
        console.warn('Supabase Auth signup generateLink failed:', rawErrMsg);
        const isAlreadyRegistered = rawErrMsg.toLowerCase().includes('already');
        res.status(isAlreadyRegistered ? 409 : 400).json({
          ok: false,
          code: isAlreadyRegistered ? 'EMAIL_EXISTS' : 'AUTH_REGISTRATION_FAILED',
          message: isAlreadyRegistered
            ? 'An account with this email already exists.'
            : 'Unable to register account with the provided details.',
        });
        return;
      }

      const authUserId = createdUser.id;
      if (!emailOtp || !/^\d{6}$/.test(emailOtp)) {
        try {
          await deleteAuthUserFn(authUserId);
        } catch {
          // Best-effort rollback
        }
        res.status(502).json({
          ok: false,
          code: 'VERIFICATION_CODE_UNAVAILABLE',
          message: 'Unable to issue an email verification code right now. Please try again later.',
        });
        return;
      }

      if (inviterUserId && inviterUserId === authUserId) {
        try {
          await deleteAuthUserFn(authUserId);
        } catch {
          // best-effort rollback
        }
        res.status(400).json({
          ok: false,
          code: 'SELF_REFERRAL_FORBIDDEN',
          message: 'Self-referrals are not permitted.',
        });
        return;
      }

      const nowMs = getNowMs();
      const sentAtIso = new Date(nowMs).toISOString();
      const expiresAtIso = new Date(nowMs + challengeTtlSeconds * 1000).toISOString();
      const connectionContext = extractServerConnectionContext(req);
      const registrationIp = connectionContext.ipInfo.ip ?? null;
      let referralPushType: 'credited' | 'held_review' | null = null;

      try {
        await runInTx(async (client) => {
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

          await client.query(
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
              referral_code,
              referred_by_user_id,
              referred_at
            )
            VALUES ($1, $2, $3, $4, $5, FALSE, 'active', 'not_submitted', $6, $7, $8::uuid, CASE WHEN $8::uuid IS NOT NULL THEN NOW() ELSE NULL END)
            ON CONFLICT (id) DO NOTHING
            `,
            [
              authUserId,
              publicUserId,
              cleanEmail,
              cleanName,
              normalizedPhone,
              cleanLang,
              ownReferralCode,
              inviterUserId,
            ]
          );

          await client.query(
            `
            INSERT INTO public.user_roles (user_id, role, assigned_by)
            VALUES ($1, 'customer', NULL)
            ON CONFLICT (user_id, role) DO NOTHING
            `,
            [authUserId]
          );

          // Every new customer account starts strictly with 0.00 available and 0.00 reserved balances
          await client.query(
            `
            INSERT INTO public.wallet_balances (user_id, asset_symbol, available, reserved)
            SELECT $1, a.symbol, 0, 0
            FROM public.assets a
            WHERE a.is_enabled = TRUE
            ON CONFLICT (user_id, asset_symbol) DO NOTHING
            `,
            [authUserId]
          );

          if (inviterUserId) {
            const refRes = await processRegistrationReferral(client, {
              inviterUserId,
              inviteeUserId: authUserId,
              referralCodeUsed: normalizedReferralCode,
              registrationIp,
            });
            referralPushType = refRes.inviterNotification;
          }

          await client.query(
            `
            INSERT INTO public.auth_email_challenges (
              user_id, email, challenge_type, attempt_count, max_attempts, resend_count, last_sent_at, expires_at
            )
            VALUES ($1, $2, 'signup_verification', 0, $3, 1, $4::timestamptz, $5::timestamptz)
            `,
            [authUserId, cleanEmail, maxVerifyAttempts, sentAtIso, expiresAtIso]
          );
        });
      } catch (dbErr) {
        console.error('Registration database profile/wallet error:', {
          code: (dbErr as { code?: string })?.code,
          constraint: (dbErr as { constraint?: string })?.constraint,
          message: dbErr instanceof Error ? dbErr.message : String(dbErr),
        });
        try {
          await deleteAuthUserFn(authUserId);
        } catch (cleanupErr) {
          console.error('Failed to roll back Supabase Auth user after DB error:', cleanupErr);
        }
        const pgErr = dbErr as { code?: string; constraint?: string; detail?: string } | undefined;
        if (pgErr?.code === '23505') {
          const isPhoneConflict =
            pgErr.constraint === 'uq_profiles_phone_normalized' ||
            (pgErr.detail ?? '').toLowerCase().includes('phone');
          res.status(409).json({
            ok: false,
            code: isPhoneConflict ? 'PHONE_EXISTS' : 'EMAIL_EXISTS',
            message: isPhoneConflict
              ? 'An account with this phone number already exists.'
              : 'An account with this email already exists.',
          });
          return;
        }

        console.error('Database profile creation failed during register:', dbErr);
        res.status(500).json({
          ok: false,
          code: 'PROFILE_CREATION_FAILED',
          message: 'Account initialization failed. Please try again later.',
        });
        return;
      }

      if (inviterUserId && referralPushType) {
        dispatchPushPostCommit(
          inviterUserId,
          referralPushType === 'credited'
            ? {
                title: 'Referral Reward Credited',
                body: 'You earned a referral reward for an invited registration.',
                url: '/referrals',
              }
            : {
                title: 'Referral Held for Review',
                body: 'A referral registration is pending compliance review.',
                url: '/referrals',
              },
          options?.sendPushFn
        );
      }

      const emailDelivery = await sendVerificationCodeEmail(
        {
          to: cleanEmail,
          fullName: cleanName,
          code: emailOtp,
          expiresMinutes: Math.max(1, Math.round(challengeTtlSeconds / 60)),
        },
        emailTransport
      );

      if (!emailDelivery.ok) {
        // Attempt rollback when no immutable referral link prevents deletion; always fail safely without cookies
        if (!inviterUserId) {
          try {
            await queryDb('DELETE FROM public.auth_email_challenges WHERE user_id = $1', [authUserId]);
          } catch {
            // ignore
          }
          try {
            await deleteAuthUserFn(authUserId);
          } catch {
            // ignore
          }
        }
        res.status(502).json({
          ok: false,
          code: 'EMAIL_DELIVERY_FAILED',
          message:
            'Unable to deliver your verification email right now. Please try again shortly.',
        });
        return;
      }

      await recordSecurityEvent({
        req,
        eventType: 'register',
        userId: authUserId,
        identifierAttempted: cleanEmail,
      });

      clearAuthCookies(req, res);
      res.status(201).json({
        ok: true,
        requiresEmailVerification: true,
        email: cleanEmail,
        resendCooldownSeconds,
        message:
          'Account created. Enter the 6-digit verification code sent to your email address to activate your session.',
        data: null,
      });
    })
  );

  router.post(
    '/verify-email',
    verifyEmailLimiter.middleware,
    ensureBackendReady,
    asyncHandler(async (req, res) => {
      const { email, code } = req.body ?? {};
      const cleanEmail = typeof email === 'string' ? email.trim().toLowerCase() : '';
      const cleanCode = typeof code === 'string' ? code.trim() : '';

      if (!cleanEmail || !cleanEmail.includes('@') || !/^\d{6}$/.test(cleanCode)) {
        res.status(400).json({
          ok: false,
          code: 'VALIDATION_ERROR',
          message: 'A valid email address and 6-digit verification code are required.',
        });
        return;
      }

      const nowMs = getNowMs();
      const challengeRes = await queryDb<{
        id: string;
        user_id: string | null;
        attempt_count: number;
        max_attempts: number;
        expires_at: string;
        consumed_at: string | null;
      }>(
        `
        SELECT id, user_id, attempt_count, max_attempts, expires_at::text AS expires_at, consumed_at::text AS consumed_at
        FROM public.auth_email_challenges
        WHERE LOWER(email) = LOWER($1)
          AND challenge_type = 'signup_verification'
        ORDER BY created_at DESC
        LIMIT 1
        `,
        [cleanEmail]
      );
      const challenge = challengeRes.rows[0] ?? null;

      if (challenge?.consumed_at) {
        res.status(400).json({
          ok: false,
          code: 'CODE_ALREADY_USED',
          message: 'This verification code has already been used. Request a new code or sign in.',
        });
        return;
      }

      if (challenge && challenge.attempt_count >= challenge.max_attempts) {
        res.status(429).json({
          ok: false,
          code: 'TOO_MANY_ATTEMPTS',
          message: 'Maximum verification attempts reached. Request a new 6-digit verification code.',
        });
        return;
      }

      if (challenge && new Date(challenge.expires_at).getTime() <= nowMs) {
        res.status(400).json({
          ok: false,
          code: 'CODE_EXPIRED',
          message: 'This 6-digit verification code has expired. Request a new code.',
        });
        return;
      }

      const verifyOtpFn = getVerifyOtpFn();
      const signOutFn =
        options?.authService?.signOut ??
        ((jwt: string, scope?: 'global' | 'local' | 'others') =>
          getSupabaseAdminClient()!.auth.admin.signOut(jwt, scope));

      const verified = await verifyOtpFn({
        email: cleanEmail,
        token: cleanCode,
        type: 'email',
      });

      if (verified.error || !verified.data?.session || !verified.data?.user) {
        const errMsg = (verified.error?.message ?? '').toLowerCase();
        const isExpired = errMsg.includes('expired') && !errMsg.includes('invalid');
        let nextAttempts = challenge?.attempt_count ?? 0;

        if (challenge) {
          const upd = await queryDb<{ attempt_count: number }>(
            `
            UPDATE public.auth_email_challenges
            SET attempt_count = attempt_count + 1
            WHERE id = $1 AND consumed_at IS NULL
            RETURNING attempt_count
            `,
            [challenge.id]
          );
          nextAttempts = upd.rows[0]?.attempt_count ?? nextAttempts + 1;
        }

        if (challenge && nextAttempts >= challenge.max_attempts) {
          res.status(429).json({
            ok: false,
            code: 'TOO_MANY_ATTEMPTS',
            message: 'Maximum verification attempts reached. Request a new 6-digit verification code.',
          });
          return;
        }

        if (isExpired) {
          res.status(400).json({
            ok: false,
            code: 'CODE_EXPIRED',
            message: 'This 6-digit verification code has expired. Request a new code.',
          });
          return;
        }

        res.status(400).json({
          ok: false,
          code: 'INVALID_VERIFICATION_CODE',
          message: 'Invalid 6-digit verification code. Please check your email and try again.',
        });
        return;
      }

      await queryDb(
        `
        UPDATE public.auth_email_challenges
        SET consumed_at = $2::timestamptz
        WHERE LOWER(email) = LOWER($1)
          AND challenge_type = 'signup_verification'
          AND consumed_at IS NULL
        `,
        [cleanEmail, new Date(nowMs).toISOString()]
      );

      const snapshot = await loadAccountSnapshot(verified.data.user.id);
      if (!snapshot) {
        clearAuthCookies(req, res);
        try {
          await signOutFn(verified.data.session.access_token, 'global');
        } catch {
          // Best-effort revocation
        }
        res.status(403).json({
          ok: false,
          code: 'PROFILE_NOT_FOUND',
          message: 'Verified user does not have an initialized exchange profile.',
        });
        return;
      }

      if (snapshot.profile.accountStatus !== 'active') {
        clearAuthCookies(req, res);
        try {
          await signOutFn(verified.data.session.access_token, 'global');
        } catch {
          // Best-effort revocation
        }
        res.status(403).json({
          ok: false,
          code: 'ACCOUNT_INACTIVE',
          message: 'This account is not active and cannot be signed into. Contact platform administration.',
        });
        return;
      }

      const hostContext =
        req.hostContext ?? resolveRequestHostContext(req, getHostDomainConfigFromEnv());

      if (hostContext.mode === 'admin' && !isAdminRole(snapshot.role)) {
        clearAuthCookies(req, res);
        try {
          await signOutFn(verified.data.session.access_token, 'local');
        } catch {
          // Best-effort cleanup
        }
        res.status(403).json({
          ok: false,
          code: 'ADMIN_ACCESS_REQUIRED',
          message: 'Customer accounts cannot sign in on the administration portal.',
        });
        return;
      }

      if (hostContext.mode === 'main' && isAdminRole(snapshot.role)) {
        clearAuthCookies(req, res);
        try {
          await signOutFn(verified.data.session.access_token, 'local');
        } catch {
          // Best-effort cleanup
        }
        res.status(403).json({
          ok: false,
          code: 'ADMIN_HOST_REDIRECT',
          message: 'Administrator accounts must sign in on the admin domain.',
          redirectUrl: `${hostContext.adminOrigin}/login`,
        });
        return;
      }

      await recordSecurityEvent({
        req,
        eventType: 'login_success',
        userId: verified.data.user.id,
        identifierAttempted: cleanEmail,
      });

      setAuthCookies(req, res, verified.data.session);

      res.json({
        ok: true,
        message: 'Email verified and signed in successfully.',
        data: snapshot,
      });
    })
  );

  router.post(
    '/resend-verification',
    resendVerificationLimiter.middleware,
    ensureBackendReady,
    asyncHandler(async (req, res) => {
      const { email } = req.body ?? {};
      const cleanEmail = typeof email === 'string' ? email.trim().toLowerCase() : '';
      if (!cleanEmail || !cleanEmail.includes('@')) {
        res.status(400).json({
          ok: false,
          code: 'VALIDATION_ERROR',
          message: 'Enter a valid email address.',
        });
        return;
      }

      const genericOkMessage =
        'If an unverified account matches that email address, a new 6-digit verification code has been sent.';

      const profRes = await queryDb<{
        id: string;
        email: string;
        full_name: string | null;
        account_status: AccountStatus;
      }>(
        `
        SELECT id, email, full_name, account_status
        FROM public.profiles
        WHERE LOWER(email) = LOWER($1)
        LIMIT 1
        `,
        [cleanEmail]
      );
      const profile = profRes.rows[0];
      if (!profile || profile.account_status !== 'active') {
        res.json({ ok: true, resendCooldownSeconds, message: genericOkMessage });
        return;
      }

      const authUserRes = await getAuthUserByIdFn()(profile.id);
      if (authUserRes.error || !authUserRes.data?.user || authUserRes.data.user.email_confirmed_at) {
        res.json({ ok: true, resendCooldownSeconds, message: genericOkMessage });
        return;
      }

      const nowMs = getNowMs();
      const latestChallengeRes = await queryDb<{
        id: string;
        last_sent_at: string;
        resend_count: number;
        consumed_at: string | null;
      }>(
        `
        SELECT id, last_sent_at::text AS last_sent_at, resend_count, consumed_at::text AS consumed_at
        FROM public.auth_email_challenges
        WHERE user_id = $1 AND challenge_type = 'signup_verification'
        ORDER BY created_at DESC
        LIMIT 1
        `,
        [profile.id]
      );
      const latestChallenge = latestChallengeRes.rows[0];
      if (latestChallenge && !latestChallenge.consumed_at) {
        const elapsedSeconds = Math.floor(
          (nowMs - new Date(latestChallenge.last_sent_at).getTime()) / 1000
        );
        if (elapsedSeconds >= 0 && elapsedSeconds < resendCooldownSeconds) {
          const retryAfterSeconds = Math.max(1, resendCooldownSeconds - elapsedSeconds);
          res.status(429).json({
            ok: false,
            code: 'RESEND_COOLDOWN',
            retryAfterSeconds,
            message: `Please wait ${retryAfterSeconds} seconds before requesting another verification code.`,
          });
          return;
        }
      }

      const linkRes = await getGenerateLinkFn()({
        type: 'magiclink',
        email: profile.email,
      });
      const emailOtp = linkRes.data?.properties?.email_otp ?? null;
      if (linkRes.error || !emailOtp || !/^\d{6}$/.test(emailOtp)) {
        res.status(502).json({
          ok: false,
          code: 'EMAIL_DELIVERY_FAILED',
          message: 'Unable to issue a new verification code right now. Please try again later.',
        });
        return;
      }

      const delivery = await sendVerificationCodeEmail(
        {
          to: profile.email,
          fullName: profile.full_name,
          code: emailOtp,
          expiresMinutes: Math.max(1, Math.round(challengeTtlSeconds / 60)),
        },
        emailTransport
      );

      if (!delivery.ok) {
        res.status(502).json({
          ok: false,
          code: 'EMAIL_DELIVERY_FAILED',
          message: 'Unable to send verification email right now. Please try again later.',
        });
        return;
      }

      const sentAtIso = new Date(nowMs).toISOString();
      const expiresAtIso = new Date(nowMs + challengeTtlSeconds * 1000).toISOString();
      await queryDb(
        `
        UPDATE public.auth_email_challenges
        SET consumed_at = $2::timestamptz
        WHERE user_id = $1 AND challenge_type = 'signup_verification' AND consumed_at IS NULL
        `,
        [profile.id, sentAtIso]
      );
      await queryDb(
        `
        INSERT INTO public.auth_email_challenges (
          user_id, email, challenge_type, attempt_count, max_attempts, resend_count, last_sent_at, expires_at
        )
        VALUES ($1, $2, 'signup_verification', 0, $3, $4, $5::timestamptz, $6::timestamptz)
        `,
        [
          profile.id,
          profile.email.toLowerCase(),
          maxVerifyAttempts,
          (latestChallenge?.resend_count ?? 0) + 1,
          sentAtIso,
          expiresAtIso,
        ]
      );

      res.json({
        ok: true,
        resendCooldownSeconds,
        message: 'A new 6-digit verification code has been sent to your email address.',
      });
    })
  );

  router.post(
    '/login',
    loginLimiter.middleware,
    ensureBackendReady,
    asyncHandler(async (req, res) => {
      const { identifier, password } = req.body ?? {};
      const cleanIdentifier = typeof identifier === 'string' ? identifier.trim() : '';

      if (!cleanIdentifier || typeof password !== 'string' || !password) {
        res.status(400).json({
          ok: false,
          code: 'VALIDATION_ERROR',
          message: 'Account email, phone, or User ID and password are required.',
        });
        return;
      }

      const parsedIdentifier = parseLoginIdentifier(cleanIdentifier);
      if (parsedIdentifier.kind === 'invalid') {
        await recordSecurityEvent({
          req,
          eventType: 'login_failure',
          userId: null,
          identifierAttempted: cleanIdentifier,
        });
        res.status(401).json({
          ok: false,
          code: 'INVALID_CREDENTIALS',
          message: 'Invalid account credentials.',
        });
        return;
      }

      let resolvedEmail = '';
      if (parsedIdentifier.kind === 'email') {
        resolvedEmail = parsedIdentifier.email;
      } else {
        let lookedUpEmail: string | null = null;
        if (parsedIdentifier.kind === 'public_user_id') {
          if (options?.authService?.lookupEmailByPublicUserId) {
            lookedUpEmail = await options.authService.lookupEmailByPublicUserId(
              parsedIdentifier.publicUserId
            );
          } else {
            const lookup = await queryDb<{ email: string }>(
              `
              SELECT email
              FROM public.profiles
              WHERE public_user_id = $1
              LIMIT 1
              `,
              [parsedIdentifier.publicUserId]
            );
            lookedUpEmail = lookup.rows[0]?.email ?? null;
          }
        } else if (options?.authService?.lookupEmailByPhone) {
          lookedUpEmail = await options.authService.lookupEmailByPhone(parsedIdentifier.phone);
        } else {
          const lookup = await queryDb<{ email: string }>(
            `
            SELECT email
            FROM public.profiles
            WHERE phone = $1 AND phone IS NOT NULL
            LIMIT 1
            `,
            [parsedIdentifier.phone]
          );
          lookedUpEmail = lookup.rows[0]?.email ?? null;
        }

        if (!lookedUpEmail) {
          await recordSecurityEvent({
            req,
            eventType: 'login_failure',
            userId: null,
            identifierAttempted: cleanIdentifier,
          });
          res.status(401).json({
            ok: false,
            code: 'INVALID_CREDENTIALS',
            message: 'Invalid account credentials.',
          });
          return;
        }
        resolvedEmail = lookedUpEmail.toLowerCase();
      }

      const signInFn =
        options?.authService?.signInWithPassword ??
        ((params: { email: string; password: string }) =>
          getSupabaseAuthClient()!.auth.signInWithPassword(params));
      const signOutFn =
        options?.authService?.signOut ??
        ((jwt: string, scope?: 'global' | 'local' | 'others') =>
          getSupabaseAdminClient()!.auth.admin.signOut(jwt, scope));

      const signIn = await signInFn({
        email: resolvedEmail,
        password,
      });

      if (signIn.error) {
        const msgLower = (signIn.error.message ?? '').toLowerCase();
        if (msgLower.includes('not confirmed')) {
          clearAuthCookies(req, res);
          await recordSecurityEvent({
            req,
            eventType: 'login_failure',
            userId: null,
            identifierAttempted: resolvedEmail,
          });
          res.status(403).json({
            ok: false,
            code: 'EMAIL_VERIFICATION_REQUIRED',
            requiresEmailVerification: true,
            email: resolvedEmail,
            message:
              'Email verification is required before signing in. Enter the 6-digit verification code sent to your email.',
          });
          return;
        }
      }

      if (signIn.error || !signIn.data.session || !signIn.data.user) {
        await recordSecurityEvent({
          req,
          eventType: 'login_failure',
          userId: null,
          identifierAttempted: resolvedEmail,
        });
        res.status(401).json({
          ok: false,
          code: 'INVALID_CREDENTIALS',
          message: 'Invalid account credentials.',
        });
        return;
      }

      if (!signIn.data.user.email_confirmed_at) {
        clearAuthCookies(req, res);
        try {
          await signOutFn(signIn.data.session.access_token, 'local');
        } catch {
          // Best-effort revocation of unconfirmed session
        }
        await recordSecurityEvent({
          req,
          eventType: 'login_failure',
          userId: signIn.data.user.id,
          identifierAttempted: resolvedEmail,
        });
        res.status(403).json({
          ok: false,
          code: 'EMAIL_VERIFICATION_REQUIRED',
          requiresEmailVerification: true,
          email: resolvedEmail,
          message:
            'Email verification is required before signing in. Enter the 6-digit verification code sent to your email.',
        });
        return;
      }

      const snapshot = await loadAccountSnapshot(signIn.data.user.id);
      if (!snapshot) {
        clearAuthCookies(req, res);
        try {
          await signOutFn(signIn.data.session.access_token, 'global');
        } catch {
          // Best-effort revocation; login still fails closed without cookies
        }
        await recordSecurityEvent({
          req,
          eventType: 'login_failure',
          userId: signIn.data.user.id,
          identifierAttempted: resolvedEmail,
        });
        res.status(403).json({
          ok: false,
          code: 'PROFILE_NOT_FOUND',
          message: 'Authenticated user does not have an initialized exchange profile.',
        });
        return;
      }

      if (snapshot.profile.accountStatus !== 'active') {
        clearAuthCookies(req, res);
        try {
          await signOutFn(signIn.data.session.access_token, 'global');
        } catch {
          // Best-effort revocation; cookies cleared and no tokens returned
        }
        await recordSecurityEvent({
          req,
          eventType: 'login_failure',
          userId: signIn.data.user.id,
          identifierAttempted: resolvedEmail,
        });
        res.status(403).json({
          ok: false,
          code: 'ACCOUNT_INACTIVE',
          message: 'This account is not active and cannot be signed into. Contact platform administration.',
        });
        return;
      }

      const hostContext =
        req.hostContext ?? resolveRequestHostContext(req, getHostDomainConfigFromEnv());

      if (hostContext.mode === 'admin' && !isAdminRole(snapshot.role)) {
        clearAuthCookies(req, res);
        try {
          await signOutFn(signIn.data.session.access_token, 'local');
        } catch {
          // Best-effort cleanup of disallowed customer session on admin host
        }
        await recordSecurityEvent({
          req,
          eventType: 'login_failure',
          userId: signIn.data.user.id,
          identifierAttempted: resolvedEmail,
        });
        res.status(403).json({
          ok: false,
          code: 'ADMIN_ACCESS_REQUIRED',
          message: 'Customer accounts cannot sign in on the administration portal.',
        });
        return;
      }

      if (hostContext.mode === 'main' && isAdminRole(snapshot.role)) {
        clearAuthCookies(req, res);
        try {
          await signOutFn(signIn.data.session.access_token, 'local');
        } catch {
          // Best-effort cleanup; never issue customer-domain cookies for administrators
        }
        res.status(403).json({
          ok: false,
          code: 'ADMIN_HOST_REDIRECT',
          message: 'Administrator accounts must sign in on the admin domain.',
          redirectUrl: `${hostContext.adminOrigin}/login`,
        });
        return;
      }

      await recordSecurityEvent({
        req,
        eventType: 'login_success',
        userId: signIn.data.user.id,
        identifierAttempted: resolvedEmail,
      });

      setAuthCookies(req, res, signIn.data.session);

      const conn = extractServerConnectionContext(req);
      void sendTransactionalEmailBestEffort('login_security_alert', () =>
        sendLoginSecurityAlertEmail(
          {
            to: snapshot.profile.email,
            fullName: snapshot.profile.fullName,
            ipAddress: conn.ipInfo.ip,
            deviceLabel: conn.userAgentSummary,
            timestampIso: new Date(getNowMs()).toISOString(),
          },
          emailTransport
        )
      );

      res.json({
        ok: true,
        message: 'Signed in successfully.',
        data: snapshot,
      });
    })
  );

  router.post(
    '/logout',
    asyncHandler(async (req, res) => {
      const token = extractAccessToken(req);
      const signOutFn =
        options?.authService?.signOut ??
        (getSupabaseAdminClient()
          ? (jwt: string, scope?: 'global' | 'local' | 'others') =>
              getSupabaseAdminClient()!.auth.admin.signOut(jwt, scope)
          : null);
      if (token && signOutFn) {
        try {
          await signOutFn(token, 'global');
        } catch {
          // Cookie clearing still completes logout locally
        }
      }
      clearAuthCookies(req, res);
      res.json({ ok: true, message: 'Signed out.' });
    })
  );

  router.post(
    '/recover',
    recoverLimiter.middleware,
    ensureBackendReady,
    asyncHandler(async (req, res) => {
      const { identifier } = req.body ?? {};
      const cleanIdentifier = typeof identifier === 'string' ? identifier.trim() : '';

      if (!cleanIdentifier) {
        res.status(400).json({
          ok: false,
          code: 'VALIDATION_ERROR',
          message: 'Enter your account email, phone, or User ID.',
        });
        return;
      }

      const profile = await resolveProfileByIdentifier(cleanIdentifier);
      if (profile) {
        const nowMs = getNowMs();
        const latestRes = await queryDb<{
          id: string;
          last_sent_at: string;
          resend_count: number;
          consumed_at: string | null;
        }>(
          `
          SELECT id, last_sent_at::text AS last_sent_at, resend_count, consumed_at::text AS consumed_at
          FROM public.auth_email_challenges
          WHERE LOWER(email) = LOWER($1) AND challenge_type = 'password_recovery'
          ORDER BY created_at DESC
          LIMIT 1
          `,
          [profile.email]
        );
        const latest = latestRes.rows[0];
        const elapsedSeconds = latest
          ? Math.floor((nowMs - new Date(latest.last_sent_at).getTime()) / 1000)
          : resendCooldownSeconds;
        const inCooldown = Boolean(
          latest && !latest.consumed_at && elapsedSeconds >= 0 && elapsedSeconds < resendCooldownSeconds
        );

        if (!inCooldown) {
          const linkRes = await getGenerateLinkFn()({
            type: 'recovery',
            email: profile.email,
          });
          const emailOtp = linkRes.data?.properties?.email_otp ?? null;
          if (!linkRes.error && emailOtp && /^\d{6}$/.test(emailOtp)) {
            const delivery = await sendPasswordRecoveryCodeEmail(
              {
                to: profile.email,
                fullName: profile.fullName,
                code: emailOtp,
                expiresMinutes: Math.max(1, Math.round(challengeTtlSeconds / 60)),
              },
              emailTransport
            );
            if (delivery.ok) {
              const sentAtIso = new Date(nowMs).toISOString();
              const expiresAtIso = new Date(nowMs + challengeTtlSeconds * 1000).toISOString();
              await queryDb(
                `
                UPDATE public.auth_email_challenges
                SET consumed_at = $2::timestamptz
                WHERE LOWER(email) = LOWER($1)
                  AND challenge_type = 'password_recovery'
                  AND consumed_at IS NULL
                `,
                [profile.email, sentAtIso]
              );
              await queryDb(
                `
                INSERT INTO public.auth_email_challenges (
                  user_id, email, challenge_type, attempt_count, max_attempts, resend_count, last_sent_at, expires_at
                )
                VALUES ($1, $2, 'password_recovery', 0, $3, $4, $5::timestamptz, $6::timestamptz)
                `,
                [
                  profile.id,
                  profile.email,
                  maxVerifyAttempts,
                  (latest?.resend_count ?? 0) + 1,
                  sentAtIso,
                  expiresAtIso,
                ]
              );
            }
          }
        }
      }

      // Strictly non-enumerating response regardless of whether account matched or cooldown skipped
      res.json({
        ok: true,
        resendCooldownSeconds,
        message:
          'If an active account matches those details, a 6-digit password recovery code has been sent to the registered email address.',
      });
    })
  );

  router.post(
    '/recover/verify',
    recoverVerifyLimiter.middleware,
    ensureBackendReady,
    asyncHandler(async (req, res) => {
      const { identifier, code } = req.body ?? {};
      const cleanIdentifier = typeof identifier === 'string' ? identifier.trim() : '';
      const cleanCode = typeof code === 'string' ? code.trim() : '';

      if (!cleanIdentifier || !/^\d{6}$/.test(cleanCode)) {
        res.status(400).json({
          ok: false,
          code: 'VALIDATION_ERROR',
          message: 'Account identifier and a 6-digit recovery code are required.',
        });
        return;
      }

      const profile = await resolveProfileByIdentifier(cleanIdentifier);
      if (!profile) {
        res.status(400).json({
          ok: false,
          code: 'INVALID_RECOVERY_CODE',
          message: 'Invalid or expired password recovery code.',
        });
        return;
      }

      const nowMs = getNowMs();
      const challengeRes = await queryDb<{
        id: string;
        attempt_count: number;
        max_attempts: number;
        expires_at: string;
        consumed_at: string | null;
      }>(
        `
        SELECT id, attempt_count, max_attempts, expires_at::text AS expires_at, consumed_at::text AS consumed_at
        FROM public.auth_email_challenges
        WHERE LOWER(email) = LOWER($1)
          AND challenge_type = 'password_recovery'
        ORDER BY created_at DESC
        LIMIT 1
        `,
        [profile.email]
      );
      const challenge = challengeRes.rows[0] ?? null;

      if (!challenge || challenge.consumed_at) {
        res.status(400).json({
          ok: false,
          code: 'INVALID_RECOVERY_CODE',
          message: 'Invalid, used, or expired password recovery code. Request a new code.',
        });
        return;
      }

      if (challenge.attempt_count >= challenge.max_attempts) {
        res.status(429).json({
          ok: false,
          code: 'TOO_MANY_ATTEMPTS',
          message: 'Maximum recovery code attempts reached. Request a new recovery code.',
        });
        return;
      }

      if (new Date(challenge.expires_at).getTime() <= nowMs) {
        res.status(400).json({
          ok: false,
          code: 'CODE_EXPIRED',
          message: 'This password recovery code has expired. Request a new code.',
        });
        return;
      }

      const verified = await getVerifyOtpFn()({
        email: profile.email,
        token: cleanCode,
        type: 'recovery',
      });

      const signOutFn =
        options?.authService?.signOut ??
        ((jwt: string, scope?: 'global' | 'local' | 'others') =>
          getSupabaseAdminClient()!.auth.admin.signOut(jwt, scope));

      if (verified.data?.session?.access_token) {
        try {
          await signOutFn(verified.data.session.access_token, 'local');
        } catch {
          // Best-effort revocation; recovery verify never issues login cookies
        }
      }

      if (verified.error || !verified.data?.user) {
        const errMsg = (verified.error?.message ?? '').toLowerCase();
        const isExpired = errMsg.includes('expired') && !errMsg.includes('invalid');
        const upd = await queryDb<{ attempt_count: number }>(
          `
          UPDATE public.auth_email_challenges
          SET attempt_count = attempt_count + 1
          WHERE id = $1 AND consumed_at IS NULL
          RETURNING attempt_count
          `,
          [challenge.id]
        );
        const nextAttempts = upd.rows[0]?.attempt_count ?? challenge.attempt_count + 1;

        if (nextAttempts >= challenge.max_attempts) {
          res.status(429).json({
            ok: false,
            code: 'TOO_MANY_ATTEMPTS',
            message: 'Maximum recovery code attempts reached. Request a new recovery code.',
          });
          return;
        }
        if (isExpired) {
          res.status(400).json({
            ok: false,
            code: 'CODE_EXPIRED',
            message: 'This password recovery code has expired. Request a new code.',
          });
          return;
        }

        res.status(400).json({
          ok: false,
          code: 'INVALID_RECOVERY_CODE',
          message: 'Invalid or expired password recovery code.',
        });
        return;
      }

      const recoveryToken = crypto.randomBytes(32).toString('hex');
      const recoveryTokenHash = crypto.createHash('sha256').update(recoveryToken).digest('hex');
      const consumedAtIso = new Date(nowMs).toISOString();
      const tokenExpiresIso = new Date(nowMs + recoveryTokenTtlSeconds * 1000).toISOString();

      await queryDb(
        `
        UPDATE public.auth_email_challenges
        SET consumed_at = $2::timestamptz,
            recovery_token_hash = $3,
            recovery_token_expires_at = $4::timestamptz
        WHERE id = $1
        `,
        [challenge.id, consumedAtIso, recoveryTokenHash, tokenExpiresIso]
      );

      res.json({
        ok: true,
        recoveryToken,
        expiresInSeconds: recoveryTokenTtlSeconds,
        message: 'Recovery code verified. Set your new password.',
      });
    })
  );

  router.post(
    '/recover/reset',
    recoverResetLimiter.middleware,
    ensureBackendReady,
    asyncHandler(async (req, res) => {
      const { recoveryToken, newPassword } = req.body ?? {};
      const cleanToken = typeof recoveryToken === 'string' ? recoveryToken.trim() : '';

      if (
        cleanToken.length < 32 ||
        typeof newPassword !== 'string' ||
        newPassword.length < 8
      ) {
        res.status(400).json({
          ok: false,
          code: 'VALIDATION_ERROR',
          message: 'Valid recovery verification token and new password (minimum 8 characters) are required.',
        });
        return;
      }

      const nowIso = new Date(getNowMs()).toISOString();
      const tokenHash = crypto.createHash('sha256').update(cleanToken).digest('hex');

      const claimed = await queryDb<{
        id: string;
        user_id: string | null;
        email: string;
      }>(
        `
        UPDATE public.auth_email_challenges
        SET recovery_token_consumed_at = $2::timestamptz
        WHERE recovery_token_hash = $1
          AND challenge_type = 'password_recovery'
          AND recovery_token_consumed_at IS NULL
          AND recovery_token_expires_at > $2::timestamptz
        RETURNING id, user_id, email
        `,
        [tokenHash, nowIso]
      );

      const row = claimed.rows[0];
      if (!row || !row.user_id) {
        res.status(400).json({
          ok: false,
          code: 'INVALID_OR_EXPIRED_RECOVERY_TOKEN',
          message: 'Recovery token is invalid, expired, or already used. Restart password recovery.',
        });
        return;
      }

      const profileRes = await queryDb<{
        full_name: string | null;
        email: string;
        account_status: AccountStatus;
      }>(
        `SELECT full_name, email, account_status FROM public.profiles WHERE id = $1 LIMIT 1`,
        [row.user_id]
      );
      const profile = profileRes.rows[0];
      if (profile && profile.account_status === 'closed') {
        res.status(403).json({
          ok: false,
          code: 'ACCOUNT_INACTIVE',
          message: 'Closed accounts cannot reset passwords.',
        });
        return;
      }

      const updateUserPasswordFn =
        options?.authService?.updateUserPassword ??
        ((userId: string, password: string) =>
          getSupabaseAdminClient()!.auth.admin.updateUserById(userId, { password }));

      const updated = await updateUserPasswordFn(row.user_id, newPassword);
      if (updated.error) {
        console.warn('Supabase Auth recovery updateUserById password failure:', updated.error.message);
        res.status(400).json({
          ok: false,
          code: 'PASSWORD_UPDATE_FAILED',
          message: 'Unable to update password. Ensure the new password meets security requirements.',
        });
        return;
      }

      void sendTransactionalEmailBestEffort('password_changed_recovery', () =>
        sendPasswordChangedAlertEmail(
          {
            to: profile?.email ?? row.email,
            fullName: profile?.full_name ?? null,
            viaRecovery: true,
            timestampIso: nowIso,
          },
          emailTransport
        )
      );

      res.json({
        ok: true,
        message: 'Password reset successfully. Sign in with your new password.',
      });
    })
  );

  router.post(
    '/update-password',
    requireAuthMiddleware,
    updatePasswordLimiter.middleware,
    asyncHandler(async (req, res) => {
      const { currentPassword, newPassword } = req.body ?? {};
      if (
        typeof currentPassword !== 'string' ||
        !currentPassword ||
        typeof newPassword !== 'string' ||
        newPassword.length < 8
      ) {
        res.status(400).json({
          ok: false,
          code: 'VALIDATION_ERROR',
          message: 'Current password and new password (minimum 8 characters) are required.',
        });
        return;
      }

      const signInFn =
        options?.authService?.signInWithPassword ??
        ((params: { email: string; password: string }) =>
          getSupabaseAuthClient()!.auth.signInWithPassword(params));
      const signOutFn =
        options?.authService?.signOut ??
        ((jwt: string, scope?: 'global' | 'local' | 'others') =>
          getSupabaseAdminClient()!.auth.admin.signOut(jwt, scope));
      const updateUserPasswordFn =
        options?.authService?.updateUserPassword ??
        ((userId: string, password: string) =>
          getSupabaseAdminClient()!.auth.admin.updateUserById(userId, { password }));

      const verify = await signInFn({
        email: req.auth!.email,
        password: currentPassword,
      });

      const tempAccessToken = verify.data?.session?.access_token;
      if (tempAccessToken) {
        try {
          // Immediately revoke the temporary password-verification session
          await signOutFn(tempAccessToken, 'local');
        } catch {
          // Best-effort local cleanup of verification session
        }
      }

      if (verify.error || !verify.data.user) {
        res.status(401).json({
          ok: false,
          code: 'INVALID_CURRENT_PASSWORD',
          message: 'Current password is incorrect.',
        });
        return;
      }

      const currentSnapshot = await loadAccountSnapshot(req.auth!.userId);
      if (!currentSnapshot || currentSnapshot.profile.accountStatus !== 'active') {
        clearAuthCookies(req, res);
        try {
          await signOutFn(req.auth!.accessToken, 'global');
        } catch {
          // Best-effort revocation
        }
        res.status(403).json({
          ok: false,
          code: 'ACCOUNT_INACTIVE',
          message: 'This account is not active. Contact platform administration.',
        });
        return;
      }

      const updated = await updateUserPasswordFn(req.auth!.userId, newPassword);

      if (updated.error) {
        console.warn('Supabase Auth updateUserById password failure:', updated.error.message);
        res.status(400).json({
          ok: false,
          code: 'PASSWORD_UPDATE_FAILED',
          message: 'Unable to update password. Ensure the new password meets security requirements.',
        });
        return;
      }

      void sendTransactionalEmailBestEffort('password_changed_settings', () =>
        sendPasswordChangedAlertEmail(
          {
            to: currentSnapshot.profile.email,
            fullName: currentSnapshot.profile.fullName,
            viaRecovery: false,
            timestampIso: new Date(getNowMs()).toISOString(),
          },
          emailTransport
        )
      );

      res.json({
        ok: true,
        message: 'Password updated successfully.',
      });
    })
  );

  router.get(
    '/session',
    asyncHandler(async (req, res) => {
      const resolution = await resolveSessionWithActiveCheck(req, res, options?.sessionDeps);

      if (resolution.status === 'unconfigured') {
        res.json({
          ok: true,
          authenticated: false,
          backendConfigured: false,
          data: null,
        });
        return;
      }

      if (resolution.status === 'lookup_error') {
        console.error('Session lookup failed:', resolution.error);
        res.json({
          ok: true,
          authenticated: false,
          backendConfigured: false,
          data: null,
        });
        return;
      }

      if (resolution.status === 'host_mismatch') {
        res.json({
          ok: true,
          authenticated: false,
          backendConfigured: true,
          code: resolution.code,
          message: resolution.message,
          ...(resolution.redirectUrl ? { redirectUrl: resolution.redirectUrl } : {}),
          data: null,
        });
        return;
      }

      if (resolution.status !== 'active') {
        res.json({
          ok: true,
          authenticated: false,
          backendConfigured: true,
          data: null,
        });
        return;
      }

      const { profile: p } = resolution;
      let balances: Array<{
        id: string;
        userId: string;
        assetSymbol: string;
        available: number;
        reserved: number;
        updatedAt: string;
      }> = [];

      if (options?.fetchBalancesForUser) {
        balances = await options.fetchBalancesForUser(p.id);
      } else {
        const balanceRes = await dbQuery<{
          id: string;
          user_id: string;
          asset_symbol: string;
          available: string;
          reserved: string;
          updated_at: string;
        }>(
          `
          SELECT
            id,
            user_id,
            asset_symbol,
            available::text AS available,
            reserved::text AS reserved,
            updated_at::text AS updated_at
          FROM public.wallet_balances
          WHERE user_id = $1
          ORDER BY asset_symbol ASC
          `,
          [p.id]
        );
        balances = balanceRes.rows.map((b) => ({
          id: b.id,
          userId: b.user_id,
          assetSymbol: b.asset_symbol,
          available: Number(b.available),
          reserved: Number(b.reserved),
          updatedAt: b.updated_at,
        }));
      }

      res.json({
        ok: true,
        authenticated: true,
        backendConfigured: true,
        data: {
          profile: {
            id: p.id,
            publicUserId: p.public_user_id,
            email: p.email,
            fullName: p.full_name,
            phone: p.phone,
            twoFactorEnabled: p.totp_enabled,
            accountStatus: p.account_status,
            kycStatus: p.kyc_status,
            preferredLanguage: p.preferred_language,
            referralCode: p.referral_code ?? null,
            createdAt: p.created_at,
          },
          role: p.role ?? ('customer' as AppRole),
          balances,
        },
      });
    })
  );

  router.get(
    '/me',
    requireAuthMiddleware,
    asyncHandler(async (req, res) => {
      const snapshot = await loadAccountSnapshot(req.auth!.userId);
      if (!snapshot) {
        res.status(404).json({
          ok: false,
          code: 'PROFILE_NOT_FOUND',
          message: 'Account profile not found.',
        });
        return;
      }

      res.json({
        ok: true,
        data: snapshot,
      });
    })
  );

  return {
    router,
    limiters: {
      register: registerLimiter,
      verifyEmail: verifyEmailLimiter,
      resendVerification: resendVerificationLimiter,
      login: loginLimiter,
      recover: recoverLimiter,
      recoverVerify: recoverVerifyLimiter,
      recoverReset: recoverResetLimiter,
      updatePassword: updatePasswordLimiter,
    },
  };
}

export function createAuthRouter(options?: AuthRouterOptions): Router {
  return createAuthRouterWithLimiters(options).router;
}

export default createAuthRouter();
