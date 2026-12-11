import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import express from 'express';
import type { Pool, PoolClient, QueryResult } from 'pg';
import { createAuthRouterWithLimiters } from './routes/auth';
import { createAdminOpsRouter } from './routes/adminOps';
import { createDepositsRouter } from './routes/deposits';
import { createWithdrawalsRouter } from './routes/withdrawals';
import {
  sendEmailViaResend,
  setEmailTransportForTests,
  type EmailSendPayload,
  type EmailSendResult,
} from './services/emailService';
import { computeTotpCode, decryptTotpSecret, encryptTotpSecret } from './services/totp';

interface ChallengeRecord {
  id: string;
  user_id: string | null;
  email: string;
  challenge_type: 'signup_verification' | 'password_recovery';
  attempt_count: number;
  max_attempts: number;
  resend_count: number;
  last_sent_at: string;
  expires_at: string;
  consumed_at: string | null;
  recovery_token_hash: string | null;
  recovery_token_expires_at: string | null;
  recovery_token_consumed_at: string | null;
  created_at: string;
}

interface MockProfileRecord {
  id: string;
  public_user_id: string;
  email: string;
  full_name: string;
  phone: string | null;
  totp_enabled: boolean;
  totp_secret_encrypted: string | null;
  totp_pending_secret_encrypted: string | null;
  totp_last_used_step: number | null;
  account_status: 'active' | 'suspended' | 'closed';
  kyc_status: 'not_submitted' | 'pending' | 'approved' | 'rejected';
  preferred_language: string;
  referral_code: string | null;
  created_at: string;
}

function makeQueryResult<T extends Record<string, unknown>>(rows: T[], rowCount?: number): QueryResult<T> {
  return {
    rows,
    rowCount: rowCount ?? rows.length,
    command: 'SELECT',
    oid: 0,
    fields: [],
  };
}

function getSetCookies(res: Response): string[] {
  const anyHeaders = res.headers as unknown as { getSetCookie?: () => string[] };
  if (typeof anyHeaders.getSetCookie === 'function') {
    return anyHeaders.getSetCookie();
  }
  const combined = res.headers.get('set-cookie');
  return combined ? [combined] : [];
}

function hasSessionCookies(res: Response): boolean {
  const cookies = getSetCookies(res);
  return cookies.some(
    (c) =>
      (c.startsWith('sb_access_token=') && !c.startsWith('sb_access_token=;')) ||
      (c.startsWith('sb_refresh_token=') && !c.startsWith('sb_refresh_token=;'))
  );
}

async function withExpressRouter(
  mountPath: string,
  router: express.Router,
  fn: (baseUrl: string) => Promise<void>
) {
  const app = express();
  app.use(express.json());
  app.use(mountPath, router);
  app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    const message = err instanceof Error ? err.message : 'Internal server error';
    res.status(500).json({ ok: false, code: 'INTERNAL_ERROR', message });
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  try {
    await fn(baseUrl);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve()))
    );
  }
}

function createAuthMockPool(nowProvider: () => number) {
  const profiles: MockProfileRecord[] = [];
  const roles = new Map<string, string>();
  const challenges: ChallengeRecord[] = [];

  async function runSql(text: string, params: unknown[] = []): Promise<QueryResult<Record<string, unknown>>> {
    const sql = text.replace(/\s+/g, ' ').trim();

    if (/^(BEGIN|COMMIT|ROLLBACK)$/i.test(sql)) {
      return makeQueryResult([]);
    }

    if (sql.includes('FROM public.profiles WHERE LOWER(email) = LOWER($1) AND account_status')) {
      const email = String(params[0]).toLowerCase();
      const row = profiles.find((p) => p.email.toLowerCase() === email && p.account_status !== 'closed');
      return makeQueryResult(row ? [{ ...row }] : []);
    }

    if (sql.includes('FROM public.profiles WHERE LOWER(email) = LOWER($1) LIMIT 1')) {
      const email = String(params[0]).toLowerCase();
      const row = profiles.find((p) => p.email.toLowerCase() === email);
      return makeQueryResult(row ? [{ ...row }] : []);
    }

    if (sql.includes('FROM public.profiles WHERE phone = $1')) {
      const phone = String(params[0]);
      const row = profiles.find((p) => p.phone === phone);
      return makeQueryResult(row ? [{ ...row }] : []);
    }

    if (sql.includes('FROM public.profiles WHERE public_user_id = $1')) {
      const uid = String(params[0]);
      const row = profiles.find((p) => p.public_user_id === uid);
      return makeQueryResult(row ? [{ ...row }] : []);
    }

    if (sql.includes('FROM public.profiles WHERE UPPER(referral_code) = $1')) {
      const code = String(params[0]).toUpperCase();
      const row = profiles.find((p) => p.referral_code?.toUpperCase() === code);
      return makeQueryResult(row ? [{ ...row }] : []);
    }

    if (sql.includes('FROM public.profiles WHERE id = $1')) {
      const id = String(params[0]);
      const row = profiles.find((p) => p.id === id);
      return makeQueryResult(row ? [{ ...row }] : []);
    }

    if (sql.startsWith('INSERT INTO public.profiles')) {
      const [id, publicUserId, email, fullName, phone, lang, referralCode] = params as [
        string,
        string,
        string,
        string,
        string | null,
        string,
        string | null,
      ];
      if (!profiles.some((p) => p.id === id)) {
        profiles.push({
          id,
          public_user_id: publicUserId,
          email: email.toLowerCase(),
          full_name: fullName,
          phone,
          totp_enabled: false,
          totp_secret_encrypted: null,
          totp_pending_secret_encrypted: null,
          totp_last_used_step: null,
          account_status: 'active',
          kyc_status: 'not_submitted',
          preferred_language: lang,
          referral_code: referralCode,
          created_at: new Date(nowProvider()).toISOString(),
        });
      }
      return makeQueryResult([]);
    }

    if (sql.startsWith('INSERT INTO public.user_roles')) {
      roles.set(String(params[0]), 'customer');
      return makeQueryResult([]);
    }

    if (sql.startsWith('INSERT INTO public.wallet_balances')) {
      return makeQueryResult([]);
    }

    if (sql.includes('FROM public.user_roles WHERE user_id = $1')) {
      const userId = String(params[0]);
      const role = roles.get(userId) ?? 'customer';
      return makeQueryResult([
        {
          id: `role-${userId}`,
          user_id: userId,
          role,
          assigned_by: null,
          created_at: new Date(nowProvider()).toISOString(),
        },
      ]);
    }

    if (sql.includes('FROM public.wallet_balances WHERE user_id = $1')) {
      const userId = String(params[0]);
      return makeQueryResult([
        {
          id: `bal-${userId}`,
          user_id: userId,
          asset_symbol: 'USDT',
          available: '0',
          reserved: '0',
          updated_at: new Date(nowProvider()).toISOString(),
        },
      ]);
    }

    if (sql.startsWith('INSERT INTO public.auth_email_challenges')) {
      const typeMatch = sql.includes("'password_recovery'") ? 'password_recovery' : 'signup_verification';
      const userId = String(params[0]);
      const email = String(params[1]);
      const maxAttempts = Number(params[2]);
      const resendCount = params.length === 5 ? 1 : Number(params[3]);
      const lastSentAt = String(params.length === 5 ? params[3] : params[4]);
      const expiresAt = String(params.length === 5 ? params[4] : params[5]);
      challenges.push({
        id: crypto.randomUUID(),
        user_id: userId,
        email: email.toLowerCase(),
        challenge_type: typeMatch,
        attempt_count: 0,
        max_attempts: maxAttempts,
        resend_count: resendCount,
        last_sent_at: lastSentAt,
        expires_at: expiresAt,
        consumed_at: null,
        recovery_token_hash: null,
        recovery_token_expires_at: null,
        recovery_token_consumed_at: null,
        created_at: new Date(nowProvider()).toISOString(),
      });
      return makeQueryResult([]);
    }

    if (sql.startsWith('DELETE FROM public.auth_email_challenges WHERE user_id = $1')) {
      const userId = String(params[0]);
      for (let i = challenges.length - 1; i >= 0; i -= 1) {
        if (challenges[i].user_id === userId) {
          challenges.splice(i, 1);
        }
      }
      return makeQueryResult([]);
    }

    if (
      sql.includes('FROM public.auth_email_challenges') &&
      sql.includes('WHERE LOWER(email) = LOWER($1)')
    ) {
      const email = String(params[0]).toLowerCase();
      const challengeType = sql.includes("'password_recovery'")
        ? 'password_recovery'
        : 'signup_verification';
      const match = [...challenges]
        .reverse()
        .find((c) => c.email === email && c.challenge_type === challengeType);
      return makeQueryResult(match ? [{ ...match }] : []);
    }

    if (
      sql.includes('FROM public.auth_email_challenges') &&
      sql.includes('WHERE user_id = $1')
    ) {
      const userId = String(params[0]);
      const challengeType = sql.includes("'password_recovery'")
        ? 'password_recovery'
        : 'signup_verification';
      const match = [...challenges]
        .reverse()
        .find((c) => c.user_id === userId && c.challenge_type === challengeType);
      return makeQueryResult(match ? [{ ...match }] : []);
    }

    if (sql.startsWith('UPDATE public.auth_email_challenges SET attempt_count = attempt_count + 1')) {
      const id = String(params[0]);
      const target = challenges.find((c) => c.id === id && c.consumed_at === null);
      if (!target) return makeQueryResult([]);
      target.attempt_count += 1;
      return makeQueryResult([{ attempt_count: target.attempt_count }]);
    }

    if (
      sql.startsWith('UPDATE public.auth_email_challenges SET consumed_at = $2::timestamptz, recovery_token_hash = $3')
    ) {
      const [id, consumedAt, tokenHash, tokenExpiresAt] = params as [string, string, string, string];
      const target = challenges.find((c) => c.id === id);
      if (!target) return makeQueryResult([]);
      target.consumed_at = consumedAt;
      target.recovery_token_hash = tokenHash;
      target.recovery_token_expires_at = tokenExpiresAt;
      return makeQueryResult([]);
    }

    if (sql.startsWith('UPDATE public.auth_email_challenges SET recovery_token_consumed_at = $2::timestamptz')) {
      const [tokenHash, nowIso] = params as [string, string];
      const target = challenges.find(
        (c) =>
          c.recovery_token_hash === tokenHash &&
          c.challenge_type === 'password_recovery' &&
          c.recovery_token_consumed_at === null &&
          c.recovery_token_expires_at !== null &&
          new Date(c.recovery_token_expires_at).getTime() > new Date(nowIso).getTime()
      );
      if (!target) return makeQueryResult([]);
      target.recovery_token_consumed_at = nowIso;
      return makeQueryResult([{ id: target.id, user_id: target.user_id, email: target.email }]);
    }

    if (sql.startsWith('UPDATE public.auth_email_challenges SET consumed_at = $2::timestamptz')) {
      const [firstParam, consumedAt] = params as [string, string];
      const byEmail = sql.includes('WHERE LOWER(email) = LOWER($1)');
      const challengeType = sql.includes("'password_recovery'")
        ? 'password_recovery'
        : 'signup_verification';
      for (const ch of challenges) {
        const keyMatches = byEmail
          ? ch.email === firstParam.toLowerCase()
          : ch.user_id === firstParam;
        if (keyMatches && ch.challenge_type === challengeType && ch.consumed_at === null) {
          ch.consumed_at = consumedAt;
        }
      }
      return makeQueryResult([]);
    }

    throw new Error(`Unhandled SQL in auth mock pool: ${sql}`);
  }

  const client = {
    query: (text: string, params?: unknown[]) => runSql(text, params),
    release: () => undefined,
  } as unknown as PoolClient;

  const pool = {
    query: (text: string, params?: unknown[]) => runSql(text, params),
    connect: async () => client,
  } as unknown as Pool;

  return { pool, profiles, roles, challenges };
}

test('Resend transport sends Authorization Bearer header and fixed no-reply sender, handles outage safely, and never logs RESEND_API_KEY', async () => {
  const prevKey = process.env.RESEND_API_KEY;
  const prevFrom = process.env.RESEND_FROM_EMAIL;
  const originalFetch = globalThis.fetch;
  const capturedLogs: string[] = [];
  const origWarn = console.warn;

  setEmailTransportForTests(null);
  console.warn = (...args: unknown[]) => {
    capturedLogs.push(args.map((a) => String(a)).join(' '));
  };

  try {
    delete process.env.RESEND_API_KEY;
    delete process.env.RESEND_FROM_EMAIL;

    const unconfigured = await sendEmailViaResend({
      to: 'customer@example.com',
      subject: 'Test',
      html: '<p>Test</p>',
      text: 'Test',
      category: 'test_unconfigured',
    });
    assert.equal(unconfigured.ok, false);
    assert.match(unconfigured.error ?? '', /RESEND_API_KEY is not configured/i);

    const secretApiKey = 're_test_secret_api_key_99887766';
    process.env.RESEND_API_KEY = secretApiKey;

    let capturedUrl = '';
    let capturedAuthHeader = '';
    let capturedBody: { from?: string; to?: string[] } = {};

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      capturedUrl = String(input);
      const headers = (init?.headers ?? {}) as Record<string, string>;
      capturedAuthHeader = headers.Authorization ?? '';
      capturedBody = JSON.parse(String(init?.body ?? '{}')) as { from?: string; to?: string[] };
      return new Response(JSON.stringify({ id: 'resend-msg-001' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;

    const success = await sendEmailViaResend({
      to: 'customer@example.com',
      subject: 'Verify your Zoomex email address',
      html: '<p>Code 123456</p>',
      text: 'Code 123456',
      category: 'email_verification_code',
    });

    assert.equal(success.ok, true);
    assert.equal(success.id, 'resend-msg-001');
    assert.equal(capturedUrl, 'https://api.resend.com/emails');
    assert.equal(capturedAuthHeader, `Bearer ${secretApiKey}`);
    assert.equal(capturedBody.from, 'Zoomex <no-reply@zoomex-one.com>');
    assert.deepEqual(capturedBody.to, ['customer@example.com']);

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ message: 'Upstream gateway timeout' }), {
        status: 503,
        headers: { 'content-type': 'application/json' },
      })) as typeof fetch;

    const httpFailure = await sendEmailViaResend({
      to: 'customer@example.com',
      subject: 'Failure test',
      html: '<p>Failure</p>',
      text: 'Failure',
      category: 'test_503',
    });
    assert.equal(httpFailure.ok, false);
    assert.match(httpFailure.error ?? '', /503/);

    globalThis.fetch = (async () => {
      throw new Error('Network socket reset');
    }) as typeof fetch;

    const networkFailure = await sendEmailViaResend({
      to: 'customer@example.com',
      subject: 'Network failure test',
      html: '<p>Network</p>',
      text: 'Network',
      category: 'test_network',
    });
    assert.equal(networkFailure.ok, false);
    assert.match(networkFailure.error ?? '', /Network socket reset/i);

    assert.equal(
      capturedLogs.join('\n').includes(secretApiKey),
      false,
      'RESEND_API_KEY must never appear in console logs'
    );
  } finally {
    console.warn = origWarn;
    globalThis.fetch = originalFetch;
    if (prevKey === undefined) delete process.env.RESEND_API_KEY;
    else process.env.RESEND_API_KEY = prevKey;
    if (prevFrom === undefined) delete process.env.RESEND_FROM_EMAIL;
    else process.env.RESEND_FROM_EMAIL = prevFrom;
  }
});

test('Registration sends 6-digit OTP via Resend without session cookies, enforces verification before login, handles resend cooldowns/attempts/expiry/reuse, and rolls back on initial delivery failure', async () => {
  let nowMs = Date.parse('2026-06-01T10:00:00.000Z');
  const mockDb = createAuthMockPool(() => nowMs);
  const sentEmails: EmailSendPayload[] = [];
  const deletedUserIds: string[] = [];
  const revokedTokens: string[] = [];

  interface AuthRecord {
    id: string;
    email: string;
    password: string;
    confirmedAt: string | null;
    currentOtp: string | null;
    otpIssuedAtMs: number;
  }
  const authUsers = new Map<string, AuthRecord>();
  let failNextDelivery = false;

  const { router } = createAuthRouterWithLimiters({
    pool: mockDb.pool,
    rateLimits: {
      now: () => nowMs,
      registerMax: 20,
      verifyEmailMax: 50,
      resendVerificationMax: 20,
      loginMax: 20,
    },
    authService: {
      isBackendReady: () => true,
      resendCooldownSeconds: 60,
      challengeTtlSeconds: 900,
      maxVerifyAttempts: 5,
      recordSecurityEvent: async () => undefined,
      sendEmail: async (payload): Promise<EmailSendResult> => {
        if (failNextDelivery) {
          return { ok: false, error: 'Resend outage' };
        }
        sentEmails.push(payload);
        return { ok: true, id: `email-${sentEmails.length}` };
      },
      generateLink: async ({ type, email, password }) => {
        const lower = email.toLowerCase();
        if (type === 'signup') {
          const existing = authUsers.get(lower);
          if (existing) {
            return { data: { properties: null, user: null }, error: { message: 'User already registered' } };
          }
          const userId = crypto.randomUUID();
          const otp = '482913';
          authUsers.set(lower, {
            id: userId,
            email: lower,
            password: password ?? '',
            confirmedAt: null,
            currentOtp: otp,
            otpIssuedAtMs: nowMs,
          });
          return {
            data: {
              properties: { email_otp: otp },
              user: { id: userId, email: lower, email_confirmed_at: null },
            },
            error: null,
          };
        }
        const rec = authUsers.get(lower);
        if (!rec) {
          return { data: { properties: null, user: null }, error: { message: 'User not found' } };
        }
        const nextOtp = '739104';
        rec.currentOtp = nextOtp;
        rec.otpIssuedAtMs = nowMs;
        return {
          data: {
            properties: { email_otp: nextOtp },
            user: { id: rec.id, email: rec.email, email_confirmed_at: rec.confirmedAt },
          },
          error: null,
        };
      },
      deleteAuthUser: async (userId) => {
        deletedUserIds.push(userId);
        for (const [email, user] of authUsers.entries()) {
          if (user.id === userId) authUsers.delete(email);
        }
        const pIdx = mockDb.profiles.findIndex((p) => p.id === userId);
        if (pIdx !== -1) mockDb.profiles.splice(pIdx, 1);
      },
      getAuthUserById: async (userId) => {
        const rec = [...authUsers.values()].find((u) => u.id === userId) ?? null;
        return {
          data: {
            user: rec
              ? { id: rec.id, email: rec.email, email_confirmed_at: rec.confirmedAt }
              : null,
          },
          error: null,
        };
      },
      verifyOtp: async ({ email, token, type }) => {
        if (type !== 'email') {
          return { data: { session: null, user: null }, error: { message: 'Invalid OTP type' } };
        }
        const rec = authUsers.get(email.toLowerCase());
        if (!rec || !rec.currentOtp || rec.currentOtp !== token) {
          return { data: { session: null, user: null }, error: { message: 'Token has expired or is invalid' } };
        }
        rec.currentOtp = null;
        rec.confirmedAt = new Date(nowMs).toISOString();
        return {
          data: {
            session: {
              access_token: `access-${rec.id}`,
              refresh_token: `refresh-${rec.id}`,
              expires_in: 3600,
            },
            user: { id: rec.id, email: rec.email, email_confirmed_at: rec.confirmedAt },
          },
          error: null,
        };
      },
      signInWithPassword: async ({ email, password }) => {
        const rec = authUsers.get(email.toLowerCase());
        if (!rec || rec.password !== password) {
          return { data: { session: null, user: null }, error: { message: 'Invalid login credentials' } };
        }
        if (!rec.confirmedAt) {
          // Simulate Supabase returning an unconfirmed session to verify server-side failsafe revocation too
          return {
            data: {
              session: { access_token: `unconfirmed-${rec.id}`, refresh_token: 'unconfirmed-ref' },
              user: { id: rec.id, email: rec.email, email_confirmed_at: null },
            },
            error: null,
          };
        }
        return {
          data: {
            session: { access_token: `login-access-${rec.id}`, refresh_token: `login-refresh-${rec.id}`, expires_in: 3600 },
            user: { id: rec.id, email: rec.email, email_confirmed_at: rec.confirmedAt },
          },
          error: null,
        };
      },
      signOut: async (jwt) => {
        revokedTokens.push(jwt);
      },
    },
  });

  await withExpressRouter('/api/auth', router, async (baseUrl) => {
    // 1) Initial Resend outage during registration rolls back user & sets zero auth cookies
    failNextDelivery = true;
    const failedReg = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        fullName: 'Failed Email User',
        email: 'rollback@example.com',
        password: 'StrongPassword123!',
      }),
    });
    assert.equal(failedReg.status, 502);
    const failedRegBody = (await failedReg.json()) as { code?: string };
    assert.equal(failedRegBody.code, 'EMAIL_DELIVERY_FAILED');
    assert.equal(hasSessionCookies(failedReg), false);
    assert.equal(deletedUserIds.length, 1);
    assert.equal(mockDb.profiles.length, 0);

    // 2) Successful registration delivers 6-digit verification code and sets NO session cookies
    failNextDelivery = false;
    const okReg = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        fullName: 'Alice Trader',
        email: 'alice@example.com',
        password: 'StrongPassword123!',
      }),
    });
    assert.equal(okReg.status, 201);
    const okRegBody = (await okReg.json()) as {
      ok: boolean;
      requiresEmailVerification: boolean;
      email: string;
      data: unknown;
    };
    assert.equal(okRegBody.ok, true);
    assert.equal(okRegBody.requiresEmailVerification, true);
    assert.equal(okRegBody.email, 'alice@example.com');
    assert.equal(okRegBody.data, null);
    assert.equal(hasSessionCookies(okReg), false);
    assert.equal(sentEmails.length, 1);
    assert.equal(sentEmails[0].category, 'email_verification_code');
    assert.ok(sentEmails[0].text.includes('482913'));
    assert.equal(sentEmails[0].text.includes('http://'), false);

    // 3) Unverified user cannot log in and temporary session is revoked cleanly
    const unverifiedLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        identifier: 'alice@example.com',
        password: 'StrongPassword123!',
      }),
    });
    assert.equal(unverifiedLogin.status, 403);
    const unverifiedLoginBody = (await unverifiedLogin.json()) as {
      code?: string;
      requiresEmailVerification?: boolean;
    };
    assert.equal(unverifiedLoginBody.code, 'EMAIL_VERIFICATION_REQUIRED');
    assert.equal(unverifiedLoginBody.requiresEmailVerification, true);
    assert.equal(hasSessionCookies(unverifiedLogin), false);
    assert.equal(revokedTokens.length, 1);

    // 4) Resend cooldown enforced for 60s, then succeeds after 60s
    const cooldownRes = await fetch(`${baseUrl}/api/auth/resend-verification`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'alice@example.com' }),
    });
    assert.equal(cooldownRes.status, 429);
    assert.equal(((await cooldownRes.json()) as { code?: string }).code, 'RESEND_COOLDOWN');

    nowMs += 61 * 1000;
    const resendOk = await fetch(`${baseUrl}/api/auth/resend-verification`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'alice@example.com' }),
    });
    assert.equal(resendOk.status, 200);
    assert.equal(sentEmails.length, 2);
    assert.ok(sentEmails[1].text.includes('739104'));

    // Unknown email returns generic non-enumerating 200 without sending email
    const unknownResend = await fetch(`${baseUrl}/api/auth/resend-verification`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'nobody@example.com' }),
    });
    assert.equal(unknownResend.status, 200);
    assert.equal(sentEmails.length, 2);

    // 5) Attempt limit locks out after 5 wrong verification attempts
    for (let i = 1; i <= 4; i += 1) {
      const badCode = await fetch(`${baseUrl}/api/auth/verify-email`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'alice@example.com', code: '000000' }),
      });
      assert.equal(badCode.status, 400);
      assert.equal(((await badCode.json()) as { code?: string }).code, 'INVALID_VERIFICATION_CODE');
    }
    const lockedRes = await fetch(`${baseUrl}/api/auth/verify-email`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'alice@example.com', code: '000000' }),
    });
    assert.equal(lockedRes.status, 429);
    assert.equal(((await lockedRes.json()) as { code?: string }).code, 'TOO_MANY_ATTEMPTS');

    // Request a fresh code after cooldown to clear attempts, then verify expiration handling
    nowMs += 61 * 1000;
    const freshResend = await fetch(`${baseUrl}/api/auth/resend-verification`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'alice@example.com' }),
    });
    assert.equal(freshResend.status, 200);

    // Advance past 15m expiry
    nowMs += 16 * 60 * 1000;
    const expiredRes = await fetch(`${baseUrl}/api/auth/verify-email`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'alice@example.com', code: '739104' }),
    });
    assert.equal(expiredRes.status, 400);
    assert.equal(((await expiredRes.json()) as { code?: string }).code, 'CODE_EXPIRED');

    // Re-issue after expiry and complete verification with real OTP -> issues cookies
    nowMs += 61 * 1000;
    const reissueOk = await fetch(`${baseUrl}/api/auth/resend-verification`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'alice@example.com' }),
    });
    assert.equal(reissueOk.status, 200);

    const verifyOk = await fetch(`${baseUrl}/api/auth/verify-email`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'alice@example.com', code: '739104' }),
    });
    assert.equal(verifyOk.status, 200);
    assert.equal(hasSessionCookies(verifyOk), true);
    const verifyBody = (await verifyOk.json()) as { ok: boolean; data: { profile: { email: string } } };
    assert.equal(verifyBody.data.profile.email, 'alice@example.com');

    // Code cannot be reused
    const reuseRes = await fetch(`${baseUrl}/api/auth/verify-email`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'alice@example.com', code: '739104' }),
    });
    assert.equal(reuseRes.status, 400);
    assert.equal(((await reuseRes.json()) as { code?: string }).code, 'CODE_ALREADY_USED');
  });
});

test('Password recovery enforces non-enumerating 6-digit OTP issuance, cooldowns, attempt limits, expiry, single-use recoveryToken, and updates password via Resend alerts', async () => {
  let nowMs = Date.parse('2026-06-02T12:00:00.000Z');
  const mockDb = createAuthMockPool(() => nowMs);
  const userId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  mockDb.profiles.push({
    id: userId,
    public_user_id: '555666777',
    email: 'recover@example.com',
    full_name: 'Recovery Customer',
    phone: null,
    totp_enabled: false,
    totp_secret_encrypted: null,
    totp_pending_secret_encrypted: null,
    totp_last_used_step: null,
    account_status: 'active',
    kyc_status: 'not_submitted',
    preferred_language: 'English',
    referral_code: null,
    created_at: new Date(nowMs).toISOString(),
  });
  mockDb.roles.set(userId, 'customer');

  const sentEmails: EmailSendPayload[] = [];
  const updatedPasswords: Array<{ userId: string; password: string }> = [];
  const revokedTokens: string[] = [];
  let currentOtp = '614298';
  let generateCount = 0;

  const { router } = createAuthRouterWithLimiters({
    pool: mockDb.pool,
    rateLimits: {
      now: () => nowMs,
      recoverMax: 20,
      recoverVerifyMax: 20,
      recoverResetMax: 20,
    },
    authService: {
      isBackendReady: () => true,
      resendCooldownSeconds: 60,
      challengeTtlSeconds: 900,
      maxVerifyAttempts: 5,
      recoveryTokenTtlSeconds: 600,
      sendEmail: async (payload) => {
        sentEmails.push(payload);
        return { ok: true, id: `rec-email-${sentEmails.length}` };
      },
      generateLink: async ({ type, email }) => {
        assert.equal(type, 'recovery');
        generateCount += 1;
        currentOtp = generateCount === 1 ? '614298' : '908172';
        return {
          data: {
            properties: { email_otp: currentOtp },
            user: { id: userId, email, email_confirmed_at: new Date(nowMs).toISOString() },
          },
          error: null,
        };
      },
      verifyOtp: async ({ email, token, type }) => {
        assert.equal(type, 'recovery');
        if (token !== currentOtp) {
          return { data: { session: null, user: null }, error: { message: 'Invalid code' } };
        }
        return {
          data: {
            session: { access_token: 'temp-rec-session', refresh_token: 'temp-rec-refresh' },
            user: { id: userId, email, email_confirmed_at: new Date(nowMs).toISOString() },
          },
          error: null,
        };
      },
      signOut: async (jwt) => {
        revokedTokens.push(jwt);
      },
      updateUserPassword: async (uid, password) => {
        updatedPasswords.push({ userId: uid, password });
        return { error: null };
      },
    },
  });

  await withExpressRouter('/api/auth', router, async (baseUrl) => {
    // Known vs unknown email return identical non-enumerating 200 status/message
    const knownReq = await fetch(`${baseUrl}/api/auth/recover`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ identifier: 'recover@example.com' }),
    });
    const unknownReq = await fetch(`${baseUrl}/api/auth/recover`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ identifier: 'nonexistent@example.com' }),
    });
    assert.equal(knownReq.status, 200);
    assert.equal(unknownReq.status, 200);
    const knownBody = (await knownReq.json()) as { message: string };
    const unknownBody = (await unknownReq.json()) as { message: string };
    assert.equal(knownBody.message, unknownBody.message);
    assert.equal(sentEmails.length, 1);
    assert.equal(sentEmails[0].category, 'password_recovery_code');
    assert.ok(sentEmails[0].text.includes('614298'));
    assert.equal(sentEmails[0].text.includes('http://'), false);

    // Repeating /recover inside 60s cooldown stays non-enumerating 200 and silently skips duplicate send
    const cooldownReq = await fetch(`${baseUrl}/api/auth/recover`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ identifier: 'recover@example.com' }),
    });
    assert.equal(cooldownReq.status, 200);
    assert.equal(generateCount, 1);

    // Wrong recovery OTP increments attempt counter to lockout (5 attempts)
    for (let i = 1; i <= 4; i += 1) {
      const badVerify = await fetch(`${baseUrl}/api/auth/recover/verify`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ identifier: 'recover@example.com', code: '111111' }),
      });
      assert.equal(badVerify.status, 400);
      assert.equal(((await badVerify.json()) as { code?: string }).code, 'INVALID_RECOVERY_CODE');
    }
    const lockedVerify = await fetch(`${baseUrl}/api/auth/recover/verify`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ identifier: 'recover@example.com', code: '111111' }),
    });
    assert.equal(lockedVerify.status, 429);
    assert.equal(((await lockedVerify.json()) as { code?: string }).code, 'TOO_MANY_ATTEMPTS');

    // Issue fresh code after cooldown and complete verification -> no login cookies, issues recoveryToken
    nowMs += 61 * 1000;
    await fetch(`${baseUrl}/api/auth/recover`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ identifier: 'recover@example.com' }),
    });
    assert.equal(generateCount, 2);

    const verifyOk = await fetch(`${baseUrl}/api/auth/recover/verify`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ identifier: 'recover@example.com', code: '908172' }),
    });
    assert.equal(verifyOk.status, 200);
    assert.equal(hasSessionCookies(verifyOk), false);
    assert.ok(revokedTokens.includes('temp-rec-session'));
    const verifyBody = (await verifyOk.json()) as { ok: boolean; recoveryToken: string };
    assert.ok(verifyBody.recoveryToken && verifyBody.recoveryToken.length >= 64);

    // Reset password using single-use recoveryToken -> sends alert and invalidates reuse
    const resetOk = await fetch(`${baseUrl}/api/auth/recover/reset`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        recoveryToken: verifyBody.recoveryToken,
        newPassword: 'BrandNewPassword!99',
      }),
    });
    assert.equal(resetOk.status, 200);
    assert.deepEqual(updatedPasswords, [{ userId, password: 'BrandNewPassword!99' }]);
    assert.equal(sentEmails.at(-1)?.category, 'password_changed_alert');

    const replayReset = await fetch(`${baseUrl}/api/auth/recover/reset`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        recoveryToken: verifyBody.recoveryToken,
        newPassword: 'AnotherPassword!88',
      }),
    });
    assert.equal(replayReset.status, 400);
    assert.equal(
      ((await replayReset.json()) as { code?: string }).code,
      'INVALID_OR_EXPIRED_RECOVERY_TOKEN'
    );
  });
});

test('Optional RFC 6238 TOTP setup/verify/disable and withdrawal authorization reject fake proofs and support password fallback', async () => {
  const userId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const email = 'totp-user@example.com';
  const totpKey = 'test-totp-aes-256-key-material';

  let currentProfile = {
    id: userId,
    public_user_id: '777888999',
    email,
    full_name: 'TOTP Customer',
    account_status: 'active',
    kyc_status: 'approved',
    totp_enabled: false,
    totp_secret_encrypted: null as string | null,
    totp_pending_secret_encrypted: null as string | null,
    totp_last_used_step: null as number | null,
  };
  let availBalance = '500.000000000000000000';
  let reservedBalance = '0.000000000000000000';
  const withdrawals: Record<string, unknown>[] = [];
  const sentEmails: EmailSendPayload[] = [];

  async function runSql(text: string, params: unknown[] = []): Promise<QueryResult<Record<string, unknown>>> {
    const sql = text.replace(/\s+/g, ' ').trim();
    if (
      /^(BEGIN|COMMIT|ROLLBACK)$/i.test(sql) ||
      sql.startsWith('SELECT public.acquire_user_account_lock') ||
      sql.startsWith('SELECT pg_advisory_xact_lock')
    ) {
      return makeQueryResult([]);
    }
    if (sql.includes('FROM public.payment_idempotency_records')) {
      return makeQueryResult([]);
    }
    if (sql.startsWith('INSERT INTO public.payment_idempotency_records')) {
      return makeQueryResult([]);
    }
    if (sql.includes('FROM public.profiles WHERE id = $1')) {
      return makeQueryResult([{ ...currentProfile }]);
    }
    if (sql.startsWith('UPDATE public.profiles SET totp_pending_secret_encrypted = $2')) {
      currentProfile.totp_pending_secret_encrypted = String(params[1]);
      return makeQueryResult([]);
    }
    if (sql.startsWith('UPDATE public.profiles SET totp_enabled = TRUE')) {
      currentProfile.totp_enabled = true;
      currentProfile.totp_secret_encrypted = currentProfile.totp_pending_secret_encrypted;
      currentProfile.totp_pending_secret_encrypted = null;
      currentProfile.totp_last_used_step = Number(params[1]);
      return makeQueryResult([]);
    }
    if (sql.startsWith('UPDATE public.profiles SET totp_enabled = FALSE')) {
      currentProfile.totp_enabled = false;
      currentProfile.totp_secret_encrypted = null;
      currentProfile.totp_pending_secret_encrypted = null;
      currentProfile.totp_last_used_step = Number(params[1]);
      return makeQueryResult([]);
    }
    if (sql.startsWith('UPDATE public.profiles SET totp_last_used_step = $2')) {
      currentProfile.totp_last_used_step = Number(params[1]);
      return makeQueryResult([]);
    }
    if (sql.startsWith('SELECT * FROM public.withdrawals WHERE idempotency_key = $1')) {
      return makeQueryResult([]);
    }
    if (sql.includes('FROM public.networks WHERE UPPER(asset_symbol) = $1 AND UPPER(code) = $2')) {
      return makeQueryResult([
        {
          code: 'TRC20',
          asset_symbol: 'USDT',
          required_confirmations: 20,
          min_withdrawal: '10',
          network_fee: '1',
          platform_fee: '0.5',
          address_regex: '^T[A-Za-z0-9]{10,40}$',
          memo_required: false,
          is_withdrawal_enabled: true,
        },
      ]);
    }
    if (sql.includes('FROM public.wallet_balances WHERE user_id = $1 AND asset_symbol = $2')) {
      return makeQueryResult([
        { id: 'bal-usdt-1', available: availBalance, reserved: reservedBalance },
      ]);
    }
    if (sql.startsWith('UPDATE public.wallet_balances SET available = $1, reserved = $2')) {
      availBalance = String(params[0]);
      reservedBalance = String(params[1]);
      return makeQueryResult([]);
    }
    if (sql.startsWith('UPDATE public.wallet_balances SET available = $1, updated_at = NOW()')) {
      availBalance = String(params[0]);
      return makeQueryResult([]);
    }
    if (sql.includes('FROM public.company_inventory WHERE asset_symbol = $1')) {
      return makeQueryResult([
        { id: 'inv-usdt-1', available_amount: '50000', trading_enabled: true },
      ]);
    }
    if (sql.startsWith('UPDATE public.company_inventory SET available_amount = $1')) {
      return makeQueryResult([]);
    }
    if (sql.startsWith('INSERT INTO public.withdrawals')) {
      const row = {
        id: params[0],
        user_id: params[1],
        asset_symbol: params[2],
        network_code: params[3],
        destination_address: params[4],
        memo_or_tag: params[5],
        gross_amount: params[6],
        network_fee: params[7],
        platform_fee: params[8],
        net_amount: params[9],
        two_factor_verified: params[10],
        risk_level: params[11],
        kyt_status: 'passed',
        required_approvals: 1,
        confirmations: 0,
        required_confirmations: params[12],
        status: 'COMPLETED',
        failure_reason: null,
        rejection_reason: null,
        idempotency_key: params[13],
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      };
      withdrawals.push(row);
      return makeQueryResult([row]);
    }
    if (
      sql.startsWith('INSERT INTO public.ledger_transactions') ||
      sql.startsWith('INSERT INTO public.ledger_entries') ||
      sql.startsWith('INSERT INTO public.inventory_movements') ||
      sql.startsWith('INSERT INTO public.notifications')
    ) {
      return makeQueryResult([]);
    }
    throw new Error(`Unhandled SQL in TOTP mock pool: ${sql}`);
  }

  const client = {
    query: (text: string, params?: unknown[]) => runSql(text, params),
    release: () => undefined,
  } as unknown as PoolClient;
  const pool = {
    query: (text: string, params?: unknown[]) => runSql(text, params),
    connect: async () => client,
  } as unknown as Pool;

  const customerAuth: express.RequestHandler = (req, _res, next) => {
    req.auth = {
      userId,
      publicUserId: '777888999',
      email,
      fullName: 'TOTP Customer',
      phone: null,
      twoFactorEnabled: currentProfile.totp_enabled,
      accountStatus: 'active',
      kycStatus: 'approved',
      preferredLanguage: 'English',
      createdAt: '2026-01-01T00:00:00.000Z',
      role: 'customer',
      accessToken: 'jwt-cust',
    };
    next();
  };

  const verifyPasswordFn = async (_email: string, password: string) => password === 'CustomerPass!1';
  const sendEmailFn = async (payload: EmailSendPayload): Promise<EmailSendResult> => {
    sentEmails.push(payload);
    return { ok: true, id: `totp-email-${sentEmails.length}` };
  };

  const adminOpsRouter = createAdminOpsRouter({
    pool,
    authMiddleware: customerAuth,
    totpEncryptionKey: totpKey,
    verifyPasswordFn,
    sendEmailFn,
  });

  const withdrawalsRouter = createWithdrawalsRouter({
    pool,
    authMiddleware: customerAuth,
    totpEncryptionKey: totpKey,
    verifyPasswordFn,
  });

  const combinedRouter = express.Router();
  combinedRouter.use(adminOpsRouter);
  combinedRouter.use(withdrawalsRouter);

  await withExpressRouter('/api', combinedRouter, async (baseUrl) => {
    // 1) Legacy boolean endpoint returns 410 DEPRECATED_ENDPOINT
    const legacy = await fetch(`${baseUrl}/api/account/2fa`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: true }),
    });
    assert.equal(legacy.status, 410);
    assert.equal(((await legacy.json()) as { code?: string }).code, 'DEPRECATED_ENDPOINT');

    // 2) Customer WITHOUT TOTP can still withdraw with account password (escalated dual approval, twoFactorVerified: false)
    const noPwWd = await fetch(`${baseUrl}/api/withdrawals`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        assetSymbol: 'USDT',
        networkCode: 'TRC20',
        destinationAddress: 'TRxValidDestination123456',
        grossAmount: 25,
        idempotencyKey: 'wd-nopw-1',
      }),
    });
    assert.equal(noPwWd.status, 400);
    assert.equal(((await noPwWd.json()) as { code?: string }).code, 'PASSWORD_CONFIRMATION_REQUIRED');

    const badPwWd = await fetch(`${baseUrl}/api/withdrawals`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        assetSymbol: 'USDT',
        networkCode: 'TRC20',
        destinationAddress: 'TRxValidDestination123456',
        grossAmount: 25,
        currentPassword: 'WrongPassword!',
        idempotencyKey: 'wd-badpw-1',
      }),
    });
    assert.equal(badPwWd.status, 401);

    const optionalPassWd = await fetch(`${baseUrl}/api/withdrawals`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        assetSymbol: 'USDT',
        networkCode: 'TRC20',
        destinationAddress: 'TRxValidDestination123456',
        grossAmount: 25,
        currentPassword: 'CustomerPass!1',
        idempotencyKey: 'wd-optional-pw-1',
      }),
    });
    assert.equal(optionalPassWd.status, 201);
    const optionalBody = (await optionalPassWd.json()) as {
      data: { twoFactorVerified: boolean; riskLevel: string; requiredApprovals: number; status: string };
    };
    assert.equal(optionalBody.data.twoFactorVerified, false);
    assert.equal(optionalBody.data.riskLevel, 'high');
    assert.equal(optionalBody.data.requiredApprovals, 1);
    assert.equal(optionalBody.data.status, 'COMPLETED');

    // 3) Setup TOTP -> pending encrypted secret stored, totp_enabled remains FALSE until verified
    const setupRes = await fetch(`${baseUrl}/api/account/2fa/setup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
    });
    assert.equal(setupRes.status, 200);
    const setupBody = (await setupRes.json()) as {
      data: { manualEntryKey: string; otpauthUri: string; qrCodeDataUrl: string };
    };
    assert.ok(setupBody.data.qrCodeDataUrl.startsWith('data:image/png;base64,'));
    assert.equal(currentProfile.totp_enabled, false);
    assert.ok(currentProfile.totp_pending_secret_encrypted);
    assert.equal(
      decryptTotpSecret(currentProfile.totp_pending_secret_encrypted!, totpKey),
      setupBody.data.manualEntryKey
    );

    // Reject arbitrary 6-digit code
    const badVerify = await fetch(`${baseUrl}/api/account/2fa/verify`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: '000000' }),
    });
    assert.equal(badVerify.status, 400);
    assert.equal(currentProfile.totp_enabled, false);

    // Verify with genuine RFC 6238 code at step - 1 so next step is usable for withdrawal without waiting 30s
    const currentStep = Math.floor(Date.now() / 1000 / 30);
    const setupCode = computeTotpCode(setupBody.data.manualEntryKey, currentStep - 1);
    const verifyRes = await fetch(`${baseUrl}/api/account/2fa/verify`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: setupCode }),
    });
    assert.equal(verifyRes.status, 200);
    assert.equal(currentProfile.totp_enabled, true);
    assert.equal(sentEmails.some((e) => e.category === 'totp_security_alert'), true);

    // 4) With TOTP enabled, arbitrary code fails, genuine next-step code succeeds, and same-step replay fails
    const fakeWdCode = await fetch(`${baseUrl}/api/withdrawals`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        assetSymbol: 'USDT',
        networkCode: 'TRC20',
        destinationAddress: 'TRxValidDestination123456',
        grossAmount: 20,
        twoFactorCode: '123456',
        idempotencyKey: 'wd-fakecode-1',
      }),
    });
    assert.equal(fakeWdCode.status, 400);
    assert.equal(((await fakeWdCode.json()) as { code?: string }).code, 'INVALID_TOTP_CODE');

    const stepZeroCode = computeTotpCode(setupBody.data.manualEntryKey, currentStep);
    const validTotpWd = await fetch(`${baseUrl}/api/withdrawals`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        assetSymbol: 'USDT',
        networkCode: 'TRC20',
        destinationAddress: 'TRxValidDestination123456',
        grossAmount: 20,
        twoFactorCode: stepZeroCode,
        idempotencyKey: 'wd-totp-ok-1',
      }),
    });
    assert.equal(validTotpWd.status, 201);
    const totpWdBody = (await validTotpWd.json()) as {
      data: { twoFactorVerified: boolean; requiredApprovals: number };
    };
    assert.equal(totpWdBody.data.twoFactorVerified, true);
    assert.equal(totpWdBody.data.requiredApprovals, 1);

    // Replaying same step code immediately is rejected
    const replayWd = await fetch(`${baseUrl}/api/withdrawals`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        assetSymbol: 'USDT',
        networkCode: 'TRC20',
        destinationAddress: 'TRxValidDestination123456',
        grossAmount: 20,
        twoFactorCode: stepZeroCode,
        idempotencyKey: 'wd-totp-replay-1',
      }),
    });
    assert.equal(replayWd.status, 400);
    assert.equal(((await replayWd.json()) as { code?: string }).code, 'INVALID_TOTP_CODE');

    // 5) Authenticated disable requires valid password AND fresh valid TOTP code (step + 1)
    const stepPlusOneCode = computeTotpCode(setupBody.data.manualEntryKey, currentStep + 1);
    const badDisablePw = await fetch(`${baseUrl}/api/account/2fa/disable`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ currentPassword: 'WrongPassword', code: stepPlusOneCode }),
    });
    assert.equal(badDisablePw.status, 401);

    const okDisable = await fetch(`${baseUrl}/api/account/2fa/disable`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ currentPassword: 'CustomerPass!1', code: stepPlusOneCode }),
    });
    assert.equal(okDisable.status, 200);
    assert.equal(currentProfile.totp_enabled, false);
    assert.equal(currentProfile.totp_secret_encrypted, null);
  });
});

test('Resend email outages do not reverse committed login, KYC review, or deposit submission operations, and secrets/OTPs are never logged', async () => {
  const userId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const adminId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  const kycId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
  const email = 'nonblocking@example.com';
  const password = 'SuperSecretPassword!42';
  const secretBase32 = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';
  const encryptedSecret = encryptTotpSecret(secretBase32, 'nonblocking-key');
  const otpCode = '654321';

  const capturedLogs: string[] = [];
  const origLog = console.log;
  const origWarn = console.warn;
  const origError = console.error;
  console.log = (...args: unknown[]) => capturedLogs.push(args.map(String).join(' '));
  console.warn = (...args: unknown[]) => capturedLogs.push(args.map(String).join(' '));
  console.error = (...args: unknown[]) => capturedLogs.push(args.map(String).join(' '));

  let kycStatus: 'pending' | 'approved' = 'pending';
  let depositCount = 0;
  let withdrawalCount = 0;

  async function runSql(text: string): Promise<QueryResult<Record<string, unknown>>> {
    const sql = text.replace(/\s+/g, ' ').trim();
    if (
      /^(BEGIN|COMMIT|ROLLBACK)$/i.test(sql) ||
      sql.startsWith('SELECT public.acquire_user_account_lock') ||
      sql.startsWith('SELECT pg_advisory_xact_lock')
    ) {
      return makeQueryResult([]);
    }
    if (sql.includes('FROM public.payment_idempotency_records')) {
      return makeQueryResult([]);
    }
    if (sql.startsWith('INSERT INTO public.payment_idempotency_records')) {
      return makeQueryResult([]);
    }
    if (sql.includes('FROM public.profiles WHERE LOWER(email) = LOWER($1)')) {
      return makeQueryResult([
        {
          id: userId,
          public_user_id: '999000111',
          email,
          full_name: 'NonBlocking User',
          phone: null,
          totp_enabled: false,
          account_status: 'active',
          kyc_status: 'approved',
          preferred_language: 'English',
          referral_code: null,
          created_at: new Date().toISOString(),
        },
      ]);
    }
    if (sql.includes('FROM public.profiles WHERE id = $1')) {
      return makeQueryResult([
        {
          id: userId,
          public_user_id: '999000111',
          email,
          full_name: 'NonBlocking User',
          phone: null,
          totp_enabled: false,
          totp_secret_encrypted: null,
          totp_last_used_step: null,
          account_status: 'active',
          kyc_status: 'approved',
          preferred_language: 'English',
          referral_code: null,
          created_at: new Date().toISOString(),
        },
      ]);
    }
    if (sql.includes('FROM public.user_roles WHERE user_id = $1')) {
      return makeQueryResult([
        {
          id: 'r-1',
          user_id: userId,
          role: 'customer',
          assigned_by: null,
          created_at: new Date().toISOString(),
        },
      ]);
    }
    if (sql.includes('FROM public.wallet_balances WHERE user_id = $1 AND asset_symbol = $2')) {
      return makeQueryResult([{ id: 'wb-1', available: '1000', reserved: '0' }]);
    }
    if (sql.includes('FROM public.wallet_balances WHERE user_id = $1')) {
      return makeQueryResult([
        {
          id: 'wb-1',
          user_id: userId,
          asset_symbol: 'USDT',
          available: '1000',
          reserved: '0',
          updated_at: new Date().toISOString(),
        },
      ]);
    }
    if (sql.includes('FROM public.kyc_submissions WHERE id = $1')) {
      return makeQueryResult([
        {
          id: kycId,
          user_id: userId,
          provider_name: 'Compliance Review Desk',
          provider_applicant_id: 'last4:8899',
          full_name: 'NonBlocking User',
          country: 'SG',
          document_type: 'passport',
          sanctions_status: 'clear',
          liveness_passed: true,
          status: kycStatus,
          rejection_reason: null,
          reviewed_by: null,
          reviewed_at: null,
          submitted_at: new Date().toISOString(),
        },
      ]);
    }
    if (sql.startsWith('UPDATE public.kyc_submissions SET status = $2')) {
      kycStatus = 'approved';
      return makeQueryResult([
        {
          id: kycId,
          user_id: userId,
          provider_name: 'Compliance Review Desk',
          provider_applicant_id: 'last4:8899',
          full_name: 'NonBlocking User',
          country: 'SG',
          document_type: 'passport',
          sanctions_status: 'clear',
          liveness_passed: true,
          status: 'approved',
          rejection_reason: null,
          reviewed_by: adminId,
          reviewed_at: new Date().toISOString(),
          submitted_at: new Date().toISOString(),
        },
      ]);
    }
    if (sql.startsWith('UPDATE public.profiles SET kyc_status = $2')) {
      return makeQueryResult([]);
    }
    if (sql.includes('FROM public.networks WHERE UPPER(asset_symbol) = $1 AND UPPER(code) = $2')) {
      return makeQueryResult([
        {
          code: 'TRC20',
          asset_symbol: 'USDT',
          required_confirmations: 20,
          min_deposit: '10',
          min_withdrawal: '10',
          network_fee: '1',
          platform_fee: '0.5',
          address_regex: '^T[A-Za-z0-9]{10,40}$',
          memo_required: false,
          is_deposit_enabled: true,
          is_withdrawal_enabled: true,
        },
      ]);
    }
    if (sql.includes('FROM public.deposit_addresses')) {
      return makeQueryResult([{ address: 'TDepositAddress1234567890', memo_or_tag: null }]);
    }
    if (sql.includes('FROM public.deposits WHERE UPPER(network_code)') || sql.includes('FROM public.manual_purchase_orders')) {
      return makeQueryResult([]);
    }
    if (sql.startsWith('INSERT INTO public.deposits')) {
      depositCount += 1;
      return makeQueryResult([
        {
          id: crypto.randomUUID(),
          user_id: userId,
          asset_symbol: 'USDT',
          network_code: 'TRC20',
          deposit_address: 'TDepositAddress1234567890',
          memo_or_tag: null,
          tx_hash: 'txhashnonblocking0001',
          log_index: 0,
          from_address: null,
          amount: '100',
          confirmations: 1,
          required_confirmations: 20,
          address_verified: true,
          network_verified: true,
          amount_verified: true,
          duplicate_checked: true,
          kyt_status: 'passed',
          kyt_risk_score: 10,
          status: 'PENDING_ADMIN_REVIEW',
          reviewed_by: null,
          reviewed_at: null,
          credited_at: null,
          rejection_reason: null,
          created_at: new Date().toISOString(),
        },
      ]);
    }
    if (sql.startsWith('SELECT * FROM public.withdrawals WHERE idempotency_key = $1')) {
      return makeQueryResult([]);
    }
    if (
      sql.startsWith('UPDATE public.wallet_balances SET available = $1, reserved = $2') ||
      sql.startsWith('UPDATE public.wallet_balances SET available = $1, updated_at = NOW()')
    ) {
      return makeQueryResult([]);
    }
    if (sql.includes('FROM public.company_inventory WHERE asset_symbol = $1')) {
      return makeQueryResult([
        { id: 'inv-usdt-nb', available_amount: '50000', trading_enabled: true },
      ]);
    }
    if (sql.startsWith('UPDATE public.company_inventory SET available_amount = $1')) {
      return makeQueryResult([]);
    }
    if (sql.startsWith('INSERT INTO public.withdrawals')) {
      withdrawalCount += 1;
      return makeQueryResult([
        {
          id: crypto.randomUUID(),
          user_id: userId,
          asset_symbol: 'USDT',
          network_code: 'TRC20',
          destination_address: 'TWithdrawAddress1234567',
          memo_or_tag: null,
          gross_amount: '50',
          network_fee: '1',
          platform_fee: '0.5',
          net_amount: '48.5',
          two_factor_verified: false,
          risk_level: 'high',
          kyt_status: 'passed',
          required_approvals: 1,
          confirmations: 0,
          required_confirmations: 20,
          status: 'COMPLETED',
          failure_reason: null,
          rejection_reason: null,
          idempotency_key: 'wd-nonblocking-1',
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        },
      ]);
    }
    if (
      sql.startsWith('INSERT INTO public.admin_audit_logs') ||
      sql.startsWith('INSERT INTO public.notifications') ||
      sql.startsWith('INSERT INTO public.ledger_transactions') ||
      sql.startsWith('INSERT INTO public.ledger_entries') ||
      sql.startsWith('INSERT INTO public.inventory_movements')
    ) {
      return makeQueryResult([]);
    }
    throw new Error(`Unhandled SQL in non-blocking email test: ${sql}`);
  }

  const client = {
    query: (text: string) => runSql(text),
    release: () => undefined,
  } as unknown as PoolClient;
  const pool = {
    query: (text: string) => runSql(text),
    connect: async () => client,
  } as unknown as Pool;

  const alwaysFailingEmailTransport = async (): Promise<EmailSendResult> => {
    throw new Error('Simulated Resend 503 outage');
  };

  const { router: authRouter } = createAuthRouterWithLimiters({
    pool,
    rateLimits: { loginMax: 20 },
    authService: {
      isBackendReady: () => true,
      sendEmail: alwaysFailingEmailTransport,
      recordSecurityEvent: async () => undefined,
      signInWithPassword: async () => ({
        data: {
          session: { access_token: 'tok-login-ok', refresh_token: 'ref-login-ok', expires_in: 3600 },
          user: { id: userId, email, email_confirmed_at: '2026-01-01T00:00:00.000Z' },
        },
        error: null,
      }),
    },
  });

  const customerAuth: express.RequestHandler = (req, _res, next) => {
    req.auth = {
      userId,
      publicUserId: '999000111',
      email,
      fullName: 'NonBlocking User',
      phone: null,
      twoFactorEnabled: false,
      accountStatus: 'active',
      kycStatus: 'approved',
      preferredLanguage: 'English',
      createdAt: '2026-01-01T00:00:00.000Z',
      role: 'customer',
      accessToken: 'tok',
    };
    next();
  };
  const adminAuth: express.RequestHandler = (req, _res, next) => {
    req.auth = {
      userId: adminId,
      publicUserId: '100000001',
      email: 'admin@zoomex-one.com',
      fullName: 'Admin',
      phone: null,
      twoFactorEnabled: false,
      accountStatus: 'active',
      kycStatus: 'approved',
      preferredLanguage: 'English',
      createdAt: '2026-01-01T00:00:00.000Z',
      role: 'super_admin',
      accessToken: 'adm',
    };
    next();
  };

  const adminRouter = createAdminOpsRouter({
    pool,
    authMiddleware: adminAuth,
    sendEmailFn: alwaysFailingEmailTransport,
  });
  const depositsRouter = createDepositsRouter({
    pool,
    authMiddleware: customerAuth,
    sendEmailFn: alwaysFailingEmailTransport,
  });
  const withdrawalsRouter = createWithdrawalsRouter({
    pool,
    authMiddleware: customerAuth,
    verifyPasswordFn: async () => true,
  });

  try {
    const appRouter = express.Router();
    appRouter.use('/auth', authRouter);
    appRouter.use(adminRouter);
    appRouter.use(depositsRouter);
    appRouter.use(withdrawalsRouter);

    await withExpressRouter('/api', appRouter, async (baseUrl) => {
      const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ identifier: email, password }),
      });
      assert.equal(loginRes.status, 200);
      assert.equal(hasSessionCookies(loginRes), true);

      const kycReviewRes = await fetch(`${baseUrl}/api/admin/kyc/${kycId}/review`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ decision: 'approved' }),
      });
      assert.equal(kycReviewRes.status, 200);
      assert.equal(kycStatus, 'approved');

      const depRes = await fetch(`${baseUrl}/api/deposits`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          assetSymbol: 'USDT',
          networkCode: 'TRC20',
          amount: 100,
          txHash: 'txhashnonblocking0001',
          idempotencyKey: 'dep-nonblocking-1',
        }),
      });
      assert.equal(depRes.status, 201);
      assert.equal(depositCount, 1);

      const wdRes = await fetch(`${baseUrl}/api/withdrawals`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          assetSymbol: 'USDT',
          networkCode: 'TRC20',
          destinationAddress: 'TWithdrawAddress1234567',
          grossAmount: 50,
          currentPassword: password,
          idempotencyKey: 'wd-nonblocking-1',
        }),
      });
      assert.equal(wdRes.status, 201);
      assert.equal(withdrawalCount, 1);
    });

    // Give fire-and-forget best-effort promise callbacks one tick to settle
    await new Promise((resolve) => setTimeout(resolve, 25));

    const logDump = capturedLogs.join('\n');
    assert.equal(logDump.includes(password), false, 'Passwords must never be logged');
    assert.equal(logDump.includes(otpCode), false, 'OTPs must never be logged');
    assert.equal(logDump.includes(secretBase32), false, 'TOTP secrets must never be logged');
    assert.equal(logDump.includes(encryptedSecret), false, 'Encrypted TOTP secrets must never be logged');
  } finally {
    console.log = origLog;
    console.warn = origWarn;
    console.error = origError;
  }
});
