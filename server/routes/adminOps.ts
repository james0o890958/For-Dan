import crypto from 'node:crypto';
import { Router, type RequestHandler } from 'express';
import type { Pool, PoolClient } from 'pg';
import { withTransaction } from '../db';
import { isAdminRole, requireAdmin, requireAuth } from '../middleware/auth';
import { asyncHandler } from '../middleware/security';
import { normalizePhoneNumber } from '../services/phone';
import { getSupabaseAdminClient, getSupabaseAuthClient } from '../supabase';
import {
  buildOtpAuthUri,
  encryptTotpSecret,
  generateTotpQrDataUrl,
  generateTotpSecret,
  verifyTotpCode,
} from '../services/totp';
import {
  sendAccountStatusEmail,
  sendAdminNotificationEmail,
  sendKycStatusEmail,
  sendTotpSecurityAlertEmail,
  sendTransactionalEmailBestEffort,
  type EmailTransportFn,
} from '../services/emailService';
import {
  addScaled,
  parseToScaled,
  roundScaled,
  scaledToFixed,
  subScaled,
} from '../../src/utils/decimalMath';
import type {
  AccountStatus,
  AppRole,
  Asset,
  CompanyInventoryItem,
  KycStatus,
  KycSubmission,
  LedgerEntry,
  LedgerTransaction,
  MarketDataStatus,
  MarketSettings,
  NetworkConfig,
  NotificationCampaign,
  NotificationCategory,
  NotificationItem,
  NotificationRecipientType,
  ReconciliationRun,
  TradingPair,
} from '../../src/types/domain';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface AdminOpsRouterOptions {
  pool?: Pool;
  authMiddleware?: RequestHandler;
  sendEmailFn?: EmailTransportFn;
  totpEncryptionKey?: string;
  verifyPasswordFn?: (email: string, password: string) => Promise<boolean>;
}

const toIso = (val: unknown): string => {
  if (val === null || val === undefined) return '';
  if (val instanceof Date) return val.toISOString();
  return String(val);
};

function mapKycRow(row: Record<string, unknown>): KycSubmission {
  const providerApplicant = row.provider_applicant_id ? String(row.provider_applicant_id) : '';
  return {
    id: String(row.id),
    userId: String(row.user_id),
    providerName: String(row.provider_name),
    sanctionsStatus: (row.sanctions_status ? String(row.sanctions_status) : 'pending') as KycSubmission['sanctionsStatus'],
    livenessPassed: Boolean(row.liveness_passed),
    fullName: String(row.full_name),
    country: String(row.country),
    documentType: String(row.document_type) as KycSubmission['documentType'],
    documentNumber: providerApplicant && providerApplicant.startsWith('last4:')
      ? `••••${providerApplicant.slice(6)}`
      : '••••',
    submittedAt: toIso(row.submitted_at),
    status: String(row.status) as KycSubmission['status'],
    rejectionReason: row.rejection_reason ? String(row.rejection_reason) : null,
    reviewedBy: row.reviewed_by ? String(row.reviewed_by) : null,
    reviewedAt: row.reviewed_at ? toIso(row.reviewed_at) : null,
  };
}

function mapAssetRow(row: Record<string, unknown>): Asset {
  return {
    id: String(row.id),
    symbol: String(row.symbol),
    name: String(row.name),
    decimals: Number(row.decimals),
    isEnabled: Boolean(row.is_enabled),
    sortOrder: Number(row.sort_order),
    badgeColor: String(row.badge_color),
    description: String(row.description),
  };
}

function mapNetworkRow(row: Record<string, unknown>): NetworkConfig {
  return {
    id: String(row.id),
    code: String(row.code),
    name: String(row.name),
    assetSymbol: String(row.asset_symbol),
    requiredConfirmations: Number(row.required_confirmations),
    minDeposit: Number(row.min_deposit),
    minWithdrawal: Number(row.min_withdrawal),
    networkFee: Number(row.network_fee),
    platformFee: Number(row.platform_fee),
    addressPattern: String(row.address_regex),
    memoRequired: Boolean(row.memo_required),
    isDepositEnabled: Boolean(row.is_deposit_enabled),
    isWithdrawalEnabled: Boolean(row.is_withdrawal_enabled),
    updatedAt: toIso(row.updated_at),
  };
}

function mapPairRow(row: Record<string, unknown>): TradingPair {
  return {
    id: String(row.id),
    symbol: String(row.symbol),
    baseAsset: String(row.base_asset),
    quoteAsset: String(row.quote_asset),
    feeRate: Number(row.fee_rate),
    minOrderUsdt: Number(row.min_order_usdt),
    venueSymbol: row.venue_symbol ? String(row.venue_symbol) : '',
    isEnabled: Boolean(row.is_enabled),
    buySpreadBps: row.buy_spread_bps !== undefined ? Number(row.buy_spread_bps) : undefined,
    sellSpreadBps: row.sell_spread_bps !== undefined ? Number(row.sell_spread_bps) : undefined,
    maxOrderUsdt: row.max_order_usdt !== undefined ? Number(row.max_order_usdt) : undefined,
    quoteTtlSeconds: row.quote_ttl_seconds !== undefined ? Number(row.quote_ttl_seconds) : undefined,
    buyEnabled: row.buy_enabled !== undefined ? Boolean(row.buy_enabled) : undefined,
    sellEnabled: row.sell_enabled !== undefined ? Boolean(row.sell_enabled) : undefined,
  };
}

function mapMarketSettingsRow(row: Record<string, unknown>): MarketSettings {
  return {
    providerName: String(row.provider_name),
    providerStatus: String(row.provider_status) as MarketDataStatus,
    refreshIntervalSeconds: Number(row.refresh_interval_seconds),
    lastSyncedAt: toIso(row.last_synced_at),
  };
}

function mapReconciliationRow(row: Record<string, unknown>): ReconciliationRun {
  return {
    id: String(row.id),
    scope: String(row.scope) as ReconciliationRun['scope'],
    assetSymbol: row.asset_symbol ? String(row.asset_symbol) : null,
    expectedTotal: Number(row.expected_total),
    observedTotal: Number(row.observed_total),
    discrepancy: Number(row.discrepancy),
    status: String(row.status) as ReconciliationRun['status'],
    details: String(row.details),
    createdAt: toIso(row.created_at),
  };
}

function mapCampaignRow(row: Record<string, unknown>): NotificationCampaign {
  return {
    id: String(row.id),
    title: String(row.title),
    message: String(row.message),
    category: String(row.category) as NotificationCategory,
    recipientType: String(row.recipient_type) as NotificationRecipientType,
    filterSummary: String(row.filter_summary),
    recipientCount: Number(row.recipient_count),
    createdBy: row.created_by ? String(row.created_by) : 'system',
    createdAt: toIso(row.created_at),
  };
}

function mapInventoryRow(row: Record<string, unknown>): CompanyInventoryItem {
  return {
    id: String(row.id),
    assetSymbol: String(row.asset_symbol),
    availableAmount: Number(row.available_amount),
    reservedAmount: Number(row.reserved_amount),
    committedAmount: Number(row.committed_amount),
    minThreshold: Number(row.min_threshold),
    tradingEnabled: Boolean(row.trading_enabled),
    updatedAt: toIso(row.updated_at),
  };
}

function mapNotificationRow(row: Record<string, unknown>): NotificationItem {
  return {
    id: String(row.id),
    campaignId: row.campaign_id ? String(row.campaign_id) : 'system',
    userId: String(row.user_id),
    title: String(row.title),
    message: String(row.message),
    category: String(row.category) as NotificationCategory,
    isRead: Boolean(row.is_read),
    readAt: row.read_at ? toIso(row.read_at) : null,
    createdAt: toIso(row.created_at),
  };
}

function mapLedgerTxRow(row: Record<string, unknown>): LedgerTransaction {
  return {
    id: String(row.id),
    userId: String(row.user_id),
    type: String(row.type) as LedgerTransaction['type'],
    referenceId: String(row.reference_id),
    idempotencyKey: String(row.idempotency_key),
    sourceAccount: String(row.source_account),
    reasonCode: row.reason_code ? String(row.reason_code) : null,
    reversalOfTxId: row.reversal_of_tx_id ? String(row.reversal_of_tx_id) : null,
    summary: String(row.summary),
    createdAt: toIso(row.created_at),
  };
}

function mapLedgerEntryRow(row: Record<string, unknown>): LedgerEntry {
  return {
    id: String(row.id),
    transactionId: String(row.transaction_id),
    userId: String(row.user_id),
    assetSymbol: String(row.asset_symbol),
    bucket: String(row.bucket) as LedgerEntry['bucket'],
    deltaAmount: Number(row.delta_amount),
    balanceAfter: Number(row.balance_after),
    entryRole: String(row.entry_role),
    createdAt: toIso(row.created_at),
  };
}

function classifyPgError(err: unknown): { status: number; code: string; message: string } | null {
  if (!err || typeof err !== 'object') return null;
  const e = err as { code?: string; message?: string; constraint?: string };
  const msg = e.message ?? 'Database operation failed.';

  if (e.code === '23505') {
    if (e.constraint?.includes('phone') || msg.includes('phone')) {
      return { status: 409, code: 'PHONE_EXISTS', message: 'An account with this phone number already exists.' };
    }
    return { status: 409, code: 'CONFLICT', message: 'Duplicate record conflict.' };
  }
  if (e.code === '23503') {
    return { status: 400, code: 'VALIDATION_ERROR', message: 'Referenced record does not exist.' };
  }
  if (e.code === '22P02') {
    return { status: 400, code: 'VALIDATION_ERROR', message: 'Malformed identifier format.' };
  }
  if (e.code === 'P0001') {
    const isConflict = /closed|suspended|open|withdrawal|deposit|order|inventory|balance/i.test(msg);
    return {
      status: isConflict ? 409 : 400,
      code: isConflict ? 'CONFLICT' : 'VALIDATION_ERROR',
      message: msg,
    };
  }
  return null;
}

export function createAdminOpsRouter(options?: AdminOpsRouterOptions): Router {
  const router = Router();
  const auth = options?.authMiddleware ?? requireAuth;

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
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  // ───────────────────────────────────────────────────────────────────────────
  // Customer Profile, Security, KYC & Notifications
  // ───────────────────────────────────────────────────────────────────────────

  router.patch(
    '/account/profile',
    auth,
    asyncHandler(async (req, res) => {
      const actor = req.auth!;
      const { fullName, phone, preferredLanguage } = req.body ?? {};
      const cleanName = typeof fullName === 'string' ? fullName.trim() : actor.fullName;
      const cleanLang =
        typeof preferredLanguage === 'string' && preferredLanguage.trim()
          ? preferredLanguage.trim()
          : actor.preferredLanguage;

      if (!cleanName || cleanName.length < 2) {
        res.status(400).json({
          ok: false,
          code: 'VALIDATION_ERROR',
          message: 'Full name must be at least 2 characters.',
        });
        return;
      }

      const phoneResult = normalizePhoneNumber(phone === undefined ? actor.phone : phone);
      if (phoneResult.ok === false) {
        res.status(400).json({
          ok: false,
          code: phoneResult.code,
          message: phoneResult.message,
        });
        return;
      }

      try {
        const outcome = await runInTx(async (client) => {
          await client.query('SELECT public.acquire_user_account_lock($1)', [actor.userId]);
          const upd = await client.query<{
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
            `UPDATE public.profiles
             SET full_name = $2,
                 phone = $3,
                 preferred_language = $4
             WHERE id = $1 AND account_status = 'active'
             RETURNING id, public_user_id, email, full_name, phone, totp_enabled,
                       account_status, kyc_status, preferred_language, referral_code,
                       created_at::text AS created_at`,
            [actor.userId, cleanName, phoneResult.value, cleanLang]
          );
          if (upd.rows.length === 0) {
            return { status: 403, code: 'ACCOUNT_INACTIVE', message: 'Account is not active.' } as const;
          }
          const r = upd.rows[0];
          return {
            status: 200,
            data: {
              id: r.id,
              publicUserId: r.public_user_id,
              email: r.email,
              fullName: r.full_name,
              phone: r.phone,
              twoFactorEnabled: r.totp_enabled,
              accountStatus: r.account_status,
              kycStatus: r.kyc_status,
              preferredLanguage: r.preferred_language,
              referralCode: r.referral_code,
              createdAt: r.created_at,
            },
          } as const;
        });

        if ('code' in outcome) {
          res.status(outcome.status).json({ ok: false, code: outcome.code, message: outcome.message });
          return;
        }
        res.json({ ok: true, message: 'Account profile saved.', data: outcome.data });
      } catch (err) {
        const mapped = classifyPgError(err);
        if (mapped) {
          res.status(mapped.status).json({ ok: false, code: mapped.code, message: mapped.message });
          return;
        }
        throw err;
      }
    })
  );

  const verifyUserPassword = async (email: string, password: string): Promise<boolean> => {
    if (options?.verifyPasswordFn) {
      return options.verifyPasswordFn(email, password);
    }
    const authClient = getSupabaseAuthClient();
    const adminClient = getSupabaseAdminClient();
    if (!authClient || !adminClient) {
      throw new Error('Supabase Auth clients are not configured.');
    }
    const verify = await authClient.auth.signInWithPassword({ email, password });
    const tempToken = verify.data?.session?.access_token;
    if (tempToken) {
      try {
        await adminClient.auth.admin.signOut(tempToken, 'local');
      } catch {
        // Best-effort cleanup of temporary verification session
      }
    }
    return Boolean(!verify.error && verify.data?.user);
  };

  router.post(
    '/account/2fa',
    auth,
    asyncHandler(async (_req, res) => {
      res.status(410).json({
        ok: false,
        code: 'DEPRECATED_ENDPOINT',
        message:
          'Direct boolean 2FA toggling is disabled. Use /api/account/2fa/setup and /api/account/2fa/verify to enroll an authenticator app.',
      });
    })
  );

  router.post(
    '/account/2fa/setup',
    auth,
    asyncHandler(async (req, res) => {
      const actor = req.auth!;
      const secret = generateTotpSecret();
      const encryptedPending = encryptTotpSecret(secret, options?.totpEncryptionKey);

      const outcome = await runInTx(async (client) => {
        await client.query('SELECT public.acquire_user_account_lock($1)', [actor.userId]);
        const profRes = await client.query<{
          email: string;
          account_status: AccountStatus;
          totp_enabled: boolean;
        }>(
          `SELECT email, account_status, totp_enabled
           FROM public.profiles
           WHERE id = $1
           FOR UPDATE`,
          [actor.userId]
        );
        const profile = profRes.rows[0];
        if (!profile || profile.account_status !== 'active') {
          return { status: 403, code: 'ACCOUNT_INACTIVE', message: 'Account is not active.' } as const;
        }
        if (profile.totp_enabled) {
          return {
            status: 409,
            code: 'TOTP_ALREADY_ENABLED',
            message: 'Authenticator app 2FA is already active. Disable it first before reconfiguring.',
          } as const;
        }

        await client.query(
          `UPDATE public.profiles
           SET totp_pending_secret_encrypted = $2,
               updated_at = NOW()
           WHERE id = $1`,
          [actor.userId, encryptedPending]
        );

        return { status: 200, email: profile.email } as const;
      });

      if ('code' in outcome) {
        res.status(outcome.status).json({ ok: false, code: outcome.code, message: outcome.message });
        return;
      }

      const otpauthUri = buildOtpAuthUri({
        email: outcome.email,
        secret,
        issuer: 'Zoomex',
      });
      const qrCodeDataUrl = await generateTotpQrDataUrl(otpauthUri);

      res.json({
        ok: true,
        message: 'Scan the QR code with your authenticator app and enter a 6-digit code to activate 2FA.',
        data: {
          manualEntryKey: secret,
          otpauthUri,
          qrCodeDataUrl,
        },
      });
    })
  );

  router.post(
    '/account/2fa/verify',
    auth,
    asyncHandler(async (req, res) => {
      const actor = req.auth!;
      const { code } = req.body ?? {};
      const cleanCode = typeof code === 'string' ? code.trim() : '';
      if (!/^\d{6}$/.test(cleanCode)) {
        res.status(400).json({
          ok: false,
          code: 'VALIDATION_ERROR',
          message: 'Enter a valid 6-digit authenticator verification code.',
        });
        return;
      }

      const outcome = await runInTx(async (client) => {
        await client.query('SELECT public.acquire_user_account_lock($1)', [actor.userId]);
        const profRes = await client.query<{
          email: string;
          full_name: string;
          account_status: AccountStatus;
          totp_enabled: boolean;
          totp_pending_secret_encrypted: string | null;
        }>(
          `SELECT email, full_name, account_status, totp_enabled, totp_pending_secret_encrypted
           FROM public.profiles
           WHERE id = $1
           FOR UPDATE`,
          [actor.userId]
        );
        const profile = profRes.rows[0];
        if (!profile || profile.account_status !== 'active') {
          return { status: 403, code: 'ACCOUNT_INACTIVE', message: 'Account is not active.' } as const;
        }
        if (profile.totp_enabled) {
          return {
            status: 409,
            code: 'TOTP_ALREADY_ENABLED',
            message: 'Authenticator app 2FA is already enabled on this account.',
          } as const;
        }
        if (!profile.totp_pending_secret_encrypted) {
          return {
            status: 400,
            code: 'TOTP_SETUP_NOT_STARTED',
            message: 'Generate an authenticator setup QR code first before verifying.',
          } as const;
        }

        const check = verifyTotpCode({
          encryptedSecret: profile.totp_pending_secret_encrypted,
          code: cleanCode,
          explicitKey: options?.totpEncryptionKey,
        });
        if (!check.valid || check.matchedStep === null) {
          return {
            status: 400,
            code: 'INVALID_TOTP_CODE',
            message: 'Invalid authenticator code. Confirm your device clock is synchronized and try again.',
          } as const;
        }

        await client.query(
          `UPDATE public.profiles
           SET totp_enabled = TRUE,
               totp_secret_encrypted = totp_pending_secret_encrypted,
               totp_pending_secret_encrypted = NULL,
               totp_last_used_step = $2,
               updated_at = NOW()
           WHERE id = $1`,
          [actor.userId, check.matchedStep]
        );

        await client.query(
          `INSERT INTO public.notifications (user_id, title, message, category)
           VALUES ($1, 'Authenticator App 2FA Enabled', 'Optional authenticator app protection is now active for withdrawal verification.', 'Account')`,
          [actor.userId]
        );

        return {
          status: 200,
          email: profile.email,
          fullName: profile.full_name,
        } as const;
      });

      if ('code' in outcome) {
        res.status(outcome.status).json({ ok: false, code: outcome.code, message: outcome.message });
        return;
      }

      void sendTransactionalEmailBestEffort('totp_enabled', () =>
        sendTotpSecurityAlertEmail(
          {
            to: outcome.email,
            fullName: outcome.fullName,
            enabled: true,
          },
          options?.sendEmailFn
        )
      );

      res.json({
        ok: true,
        message: 'Authenticator app two-factor authentication enabled.',
        data: { twoFactorEnabled: true },
      });
    })
  );

  router.post(
    '/account/2fa/disable',
    auth,
    asyncHandler(async (req, res) => {
      const actor = req.auth!;
      const { currentPassword, code } = req.body ?? {};
      const cleanCode = typeof code === 'string' ? code.trim() : '';

      if (typeof currentPassword !== 'string' || !currentPassword || !/^\d{6}$/.test(cleanCode)) {
        res.status(400).json({
          ok: false,
          code: 'VALIDATION_ERROR',
          message: 'Your current password and a valid 6-digit authenticator code are required to disable 2FA.',
        });
        return;
      }

      const preOutcome = await runInTx(async (client) => {
        const profRes = await client.query<{
          email: string;
          account_status: AccountStatus;
          totp_enabled: boolean;
          totp_secret_encrypted: string | null;
        }>(
          `SELECT email, account_status, totp_enabled, totp_secret_encrypted
           FROM public.profiles
           WHERE id = $1
           LIMIT 1`,
          [actor.userId]
        );
        const profile = profRes.rows[0];
        if (!profile || profile.account_status !== 'active') {
          return { status: 403, code: 'ACCOUNT_INACTIVE', message: 'Account is not active.' } as const;
        }
        if (!profile.totp_enabled || !profile.totp_secret_encrypted) {
          return {
            status: 400,
            code: 'TOTP_NOT_ENABLED',
            message: 'Authenticator app 2FA is not currently enabled on this account.',
          } as const;
        }
        return { status: 200, email: profile.email } as const;
      });

      if ('code' in preOutcome) {
        res.status(preOutcome.status).json({
          ok: false,
          code: preOutcome.code,
          message: preOutcome.message,
        });
        return;
      }

      const passwordValid = await verifyUserPassword(preOutcome.email, currentPassword);
      if (!passwordValid) {
        res.status(401).json({
          ok: false,
          code: 'INVALID_CURRENT_PASSWORD',
          message: 'Current password is incorrect.',
        });
        return;
      }

      const outcome = await runInTx(async (client) => {
        await client.query('SELECT public.acquire_user_account_lock($1)', [actor.userId]);
        const profRes = await client.query<{
          email: string;
          full_name: string;
          account_status: AccountStatus;
          totp_enabled: boolean;
          totp_secret_encrypted: string | null;
          totp_last_used_step: string | number | null;
        }>(
          `SELECT email, full_name, account_status, totp_enabled, totp_secret_encrypted, totp_last_used_step
           FROM public.profiles
           WHERE id = $1
           FOR UPDATE`,
          [actor.userId]
        );
        const profile = profRes.rows[0];
        if (!profile || profile.account_status !== 'active') {
          return { status: 403, code: 'ACCOUNT_INACTIVE', message: 'Account is not active.' } as const;
        }
        if (!profile.totp_enabled || !profile.totp_secret_encrypted) {
          return {
            status: 400,
            code: 'TOTP_NOT_ENABLED',
            message: 'Authenticator app 2FA is not currently enabled on this account.',
          } as const;
        }

        const check = verifyTotpCode({
          encryptedSecret: profile.totp_secret_encrypted,
          code: cleanCode,
          lastUsedStep: profile.totp_last_used_step,
          explicitKey: options?.totpEncryptionKey,
        });
        if (!check.valid || check.matchedStep === null) {
          return {
            status: 400,
            code: 'INVALID_TOTP_CODE',
            message:
              check.reason === 'replayed'
                ? 'This authenticator code has already been used. Wait for the next 30-second code.'
                : 'Invalid authenticator code.',
          } as const;
        }

        await client.query(
          `UPDATE public.profiles
           SET totp_enabled = FALSE,
               totp_secret_encrypted = NULL,
               totp_pending_secret_encrypted = NULL,
               totp_last_used_step = $2,
               updated_at = NOW()
           WHERE id = $1`,
          [actor.userId, check.matchedStep]
        );

        await client.query(
          `INSERT INTO public.notifications (user_id, title, message, category)
           VALUES ($1, 'Authenticator App 2FA Disabled', 'Optional authenticator app protection was disabled on your account.', 'Account')`,
          [actor.userId]
        );

        return {
          status: 200,
          email: profile.email,
          fullName: profile.full_name,
        } as const;
      });

      if ('code' in outcome) {
        res.status(outcome.status).json({ ok: false, code: outcome.code, message: outcome.message });
        return;
      }

      void sendTransactionalEmailBestEffort('totp_disabled', () =>
        sendTotpSecurityAlertEmail(
          {
            to: outcome.email,
            fullName: outcome.fullName,
            enabled: false,
          },
          options?.sendEmailFn
        )
      );

      res.json({
        ok: true,
        message: 'Authenticator app two-factor authentication disabled.',
        data: { twoFactorEnabled: false },
      });
    })
  );

  router.get(
    '/kyc',
    auth,
    asyncHandler(async (req, res) => {
      const rows = await runInTx(async (client) => {
        const result = await client.query(
          `SELECT id, user_id, provider_name, provider_applicant_id, full_name, country,
                  document_type, sanctions_status, liveness_passed, status, rejection_reason,
                  reviewed_by, reviewed_at::text AS reviewed_at, submitted_at::text AS submitted_at
           FROM public.kyc_submissions
           WHERE user_id = $1
           ORDER BY submitted_at DESC`,
          [req.auth!.userId]
        );
        return result.rows.map(mapKycRow);
      });
      res.json({ ok: true, data: rows });
    })
  );

  router.post(
    '/kyc',
    auth,
    asyncHandler(async (req, res) => {
      const actor = req.auth!;
      const { fullName, country, documentType, documentNumber } = req.body ?? {};
      const cleanName = typeof fullName === 'string' ? fullName.trim() : '';
      const cleanCountry = typeof country === 'string' ? country.trim() : '';
      const cleanDocType = typeof documentType === 'string' ? documentType.trim() : '';
      const cleanDocNumber = typeof documentNumber === 'string' ? documentNumber.trim() : '';

      if (
        cleanName.length < 2 ||
        cleanCountry.length < 2 ||
        !['National ID', 'Passport', 'Driver License'].includes(cleanDocType) ||
        cleanDocNumber.length < 4
      ) {
        res.status(400).json({
          ok: false,
          code: 'VALIDATION_ERROR',
          message: 'Full name, country, valid document type, and document number (min 4 chars) are required.',
        });
        return;
      }

      const docHash = crypto
        .createHash('sha256')
        .update(`${actor.userId}:${cleanDocType}:${cleanDocNumber}`)
        .digest('hex');
      const last4Mask = `last4:${cleanDocNumber.slice(-4)}`;

        const outcome = await runInTx(async (client) => {
        await client.query('SELECT public.acquire_user_account_lock($1)', [actor.userId]);
        const profRes = await client.query<{
          account_status: AccountStatus;
          email: string;
          full_name: string;
        }>(
          `SELECT account_status, email, full_name FROM public.profiles WHERE id = $1 FOR KEY SHARE`,
          [actor.userId]
        );
        if (!profRes.rows[0] || profRes.rows[0].account_status !== 'active') {
          return { status: 403, code: 'ACCOUNT_INACTIVE', message: 'Account is not active.' } as const;
        }

        const existingPending = await client.query(
          `SELECT id FROM public.kyc_submissions WHERE user_id = $1 AND status = 'pending' LIMIT 1`,
          [actor.userId]
        );
        if (existingPending.rows.length > 0) {
          return {
            status: 409,
            code: 'KYC_PENDING',
            message: 'You already have a pending KYC verification submission under review.',
          } as const;
        }

        const kycId = crypto.randomUUID();
        const ins = await client.query(
          `INSERT INTO public.kyc_submissions (
             id, user_id, provider_name, provider_applicant_id, full_name, country,
             document_type, document_number_hash, sanctions_status, liveness_passed, status
           ) VALUES (
             $1, $2, 'Compliance Review Desk', $3, $4, $5,
             $6, $7, 'pending', FALSE, 'pending'
           )
           RETURNING id, user_id, provider_name, provider_applicant_id, full_name, country,
                     document_type, sanctions_status, liveness_passed, status, rejection_reason,
                     reviewed_by, reviewed_at::text AS reviewed_at, submitted_at::text AS submitted_at`,
          [kycId, actor.userId, last4Mask, cleanName, cleanCountry, cleanDocType, docHash]
        );

        await client.query(
          `UPDATE public.profiles SET kyc_status = 'pending' WHERE id = $1`,
          [actor.userId]
        );

        await client.query(
          `INSERT INTO public.notifications (user_id, title, message, category)
           VALUES ($1, 'KYC Documents Submitted', 'Your identity verification submission is queued for compliance review.', 'KYC')`,
          [actor.userId]
        );

        return {
          status: 201,
          data: mapKycRow(ins.rows[0]),
          recipientEmail: profRes.rows[0].email,
          recipientName: profRes.rows[0].full_name,
        } as const;
      });

      if ('code' in outcome) {
        res.status(outcome.status).json({ ok: false, code: outcome.code, message: outcome.message });
        return;
      }

      void sendTransactionalEmailBestEffort('kyc_submitted', () =>
        sendKycStatusEmail(
          {
            to: outcome.recipientEmail || actor.email,
            fullName: outcome.recipientName || actor.fullName,
            status: 'submitted',
          },
          options?.sendEmailFn
        )
      );

      res.status(201).json({
        ok: true,
        message: 'Identity verification submitted for compliance review.',
        data: outcome.data,
      });
    })
  );

  router.patch(
    '/notifications/:id/read',
    auth,
    asyncHandler(async (req, res) => {
      const notifId = req.params.id;
      if (!UUID_REGEX.test(notifId)) {
        res.status(404).json({ ok: false, code: 'NOT_FOUND', message: 'Notification not found.' });
        return;
      }

      const updated = await runInTx(async (client) => {
        const resUpd = await client.query(
          `UPDATE public.notifications
           SET is_read = TRUE, read_at = COALESCE(read_at, NOW())
           WHERE id = $1 AND user_id = $2
           RETURNING id, campaign_id, user_id, title, message, category, is_read,
                     read_at::text AS read_at, created_at::text AS created_at`,
          [notifId, req.auth!.userId]
        );
        return resUpd.rows[0] ? mapNotificationRow(resUpd.rows[0]) : null;
      });

      if (!updated) {
        res.status(404).json({ ok: false, code: 'NOT_FOUND', message: 'Notification not found.' });
        return;
      }
      res.json({ ok: true, data: updated });
    })
  );

  router.post(
    '/notifications/read-all',
    auth,
    asyncHandler(async (req, res) => {
      const count = await runInTx(async (client) => {
        const upd = await client.query(
          `UPDATE public.notifications
           SET is_read = TRUE, read_at = COALESCE(read_at, NOW())
           WHERE user_id = $1 AND is_read = FALSE`,
          [req.auth!.userId]
        );
        return upd.rowCount ?? 0;
      });
      res.json({ ok: true, data: { updatedCount: count } });
    })
  );

  // ───────────────────────────────────────────────────────────────────────────
  // Admin Bootstrap & Operations
  // ───────────────────────────────────────────────────────────────────────────

  router.get(
    '/admin/bootstrap',
    auth,
    requireAdmin,
    asyncHandler(async (_req, res) => {
      const data = await runInTx(async (client) => {
        const [msRes, kycRes, reconRes, campRes] = await Promise.all([
          client.query(
            `SELECT provider_name, provider_status, refresh_interval_seconds, updated_at::text AS last_synced_at
             FROM public.market_settings
             WHERE id = 1
             LIMIT 1`
          ),
          client.query(
            `SELECT id, user_id, provider_name, provider_applicant_id, full_name, country,
                    document_type, sanctions_status, liveness_passed, status, rejection_reason,
                    reviewed_by, reviewed_at::text AS reviewed_at, submitted_at::text AS submitted_at
             FROM public.kyc_submissions
             ORDER BY submitted_at DESC
             LIMIT 300`
          ),
          client.query(
            `SELECT id, scope, asset_symbol, expected_total::text AS expected_total,
                    observed_total::text AS observed_total, discrepancy::text AS discrepancy,
                    status, details, created_at::text AS created_at
             FROM public.reconciliation_runs
             ORDER BY created_at DESC
             LIMIT 100`
          ),
          client.query(
            `SELECT id, title, message, category, recipient_type, filter_summary,
                    recipient_count, created_by, created_at::text AS created_at
             FROM public.notification_campaigns
             ORDER BY created_at DESC
             LIMIT 100`
          ),
        ]);

        return {
          marketSettings: msRes.rows[0] ? mapMarketSettingsRow(msRes.rows[0]) : null,
          kycSubmissions: kycRes.rows.map(mapKycRow),
          reconciliationRuns: reconRes.rows.map(mapReconciliationRow),
          notificationCampaigns: campRes.rows.map(mapCampaignRow),
        };
      });

      res.json({ ok: true, data });
    })
  );

  router.get(
    '/admin/kyc',
    auth,
    requireAdmin,
    asyncHandler(async (req, res) => {
      const statusParam =
        typeof req.query.status === 'string' ? req.query.status.trim().toLowerCase() : '';
      if (
        statusParam &&
        statusParam !== 'all' &&
        statusParam !== 'pending' &&
        statusParam !== 'approved' &&
        statusParam !== 'rejected'
      ) {
        res.status(400).json({
          ok: false,
          code: 'VALIDATION_ERROR',
          message: 'status filter must be pending, approved, or rejected.',
        });
        return;
      }

      const rows = await runInTx(async (client) => {
        const hasStatusFilter = Boolean(statusParam && statusParam !== 'all');
        const result = await client.query(
          `SELECT id, user_id, provider_name, provider_applicant_id, full_name, country,
                  document_type, sanctions_status, liveness_passed, status, rejection_reason,
                  reviewed_by, reviewed_at::text AS reviewed_at, submitted_at::text AS submitted_at
           FROM public.kyc_submissions
           ${hasStatusFilter ? 'WHERE status = $1' : ''}
           ORDER BY submitted_at DESC
           LIMIT 300`,
          hasStatusFilter ? [statusParam] : []
        );
        return result.rows.map(mapKycRow);
      });

      res.json({ ok: true, data: rows });
    })
  );

  router.post(
    '/admin/adjustments',
    auth,
    requireAdmin,
    asyncHandler(async (req, res) => {
      const actor = req.auth!;
      const { userId, assetSymbol, direction, amount, reasonCode, note } = req.body ?? {};
      const cleanedUserId = typeof userId === 'string' ? userId.trim() : '';
      const cleanedAsset = typeof assetSymbol === 'string' ? assetSymbol.trim().toUpperCase() : '';
      const cleanedReason = typeof reasonCode === 'string' ? reasonCode.trim() : '';
      const cleanedNote = typeof note === 'string' ? note.trim() : '';

      if (!UUID_REGEX.test(cleanedUserId)) {
        res.status(400).json({ ok: false, code: 'VALIDATION_ERROR', message: 'Valid customer userId is required.' });
        return;
      }
      if (!cleanedAsset) {
        res.status(400).json({ ok: false, code: 'VALIDATION_ERROR', message: 'assetSymbol is required.' });
        return;
      }
      if (direction !== 'credit' && direction !== 'debit') {
        res.status(400).json({ ok: false, code: 'VALIDATION_ERROR', message: 'direction must be credit or debit.' });
        return;
      }
      if (!cleanedReason || cleanedNote.length < 4) {
        res.status(400).json({
          ok: false,
          code: 'VALIDATION_ERROR',
          message: 'Reason code and clear administrative note (min 4 chars) are required.',
        });
        return;
      }

      let amountScaled: bigint;
      try {
        amountScaled = parseToScaled(amount);
      } catch {
        res.status(400).json({ ok: false, code: 'VALIDATION_ERROR', message: 'Valid positive amount is required.' });
        return;
      }
      if (amountScaled <= 0n) {
        res.status(400).json({ ok: false, code: 'VALIDATION_ERROR', message: 'Amount must be greater than zero.' });
        return;
      }

      try {
        const outcome = await runInTx(async (client) => {
          await client.query('SELECT public.acquire_user_account_lock($1)', [cleanedUserId]);

          const profRes = await client.query<{
            id: string;
            public_user_id: string;
            account_status: AccountStatus;
          }>(
            `SELECT id, public_user_id, account_status
             FROM public.profiles
             WHERE id = $1
             FOR KEY SHARE`,
            [cleanedUserId]
          );
          const customer = profRes.rows[0];
          if (!customer) {
            return { status: 404, code: 'NOT_FOUND', message: 'Customer account not found.' } as const;
          }
          if (customer.account_status === 'closed') {
            return {
              status: 409,
              code: 'ACCOUNT_CLOSED',
              message: 'Cannot post ledger adjustments to a closed account.',
            } as const;
          }

          const assetRes = await client.query<{ symbol: string }>(
            `SELECT symbol FROM public.assets WHERE UPPER(symbol) = $1 LIMIT 1`,
            [cleanedAsset]
          );
          const assetRow = assetRes.rows[0];
          if (!assetRow) {
            return { status: 400, code: 'VALIDATION_ERROR', message: `Unsupported asset ${cleanedAsset}.` } as const;
          }

          await client.query(
            `INSERT INTO public.wallet_balances (user_id, asset_symbol, available, reserved)
             VALUES ($1, $2, 0, 0)
             ON CONFLICT (user_id, asset_symbol) DO NOTHING`,
            [cleanedUserId, assetRow.symbol]
          );

          const balRes = await client.query<{ available: string }>(
            `SELECT available::text AS available
             FROM public.wallet_balances
             WHERE user_id = $1 AND asset_symbol = $2
             FOR UPDATE`,
            [cleanedUserId, assetRow.symbol]
          );

          const prevAvail = parseToScaled(balRes.rows[0].available);
          const roundedDelta = roundScaled(amountScaled, 18);
          const nextAvail =
            direction === 'credit'
              ? addScaled(prevAvail, roundedDelta)
              : subScaled(prevAvail, roundedDelta);

          if (nextAvail < 0n) {
            return {
              status: 400,
              code: 'INSUFFICIENT_BALANCE',
              message: `Insufficient available ${assetRow.symbol} balance for debit adjustment.`,
            } as const;
          }

          const signedDelta = direction === 'credit' ? roundedDelta : -roundedDelta;
          const nextAvailStr = scaledToFixed(nextAvail, 18);
          const signedDeltaStr = scaledToFixed(signedDelta, 18);

          await client.query(
            `UPDATE public.wallet_balances
             SET available = $3, updated_at = NOW()
             WHERE user_id = $1 AND asset_symbol = $2`,
            [cleanedUserId, assetRow.symbol, nextAvailStr]
          );

          const adjId = crypto.randomUUID();
          const txType = cleanedReason === 'REVERSAL' ? 'reversal' : 'adjustment';
          const summary = `Admin ${direction} of ${scaledToFixed(roundedDelta, 8)} ${assetRow.symbol} (${cleanedReason}): ${cleanedNote}`;

          const txRes = await client.query(
            `INSERT INTO public.ledger_transactions (
               user_id, type, reference_id, idempotency_key, source_account, reason_code, summary
             ) VALUES ($1, $2, $3, $4, 'internal_admin_ops', $5, $6)
             RETURNING id, user_id, type, reference_id, idempotency_key, source_account,
                       reason_code, reversal_of_tx_id, summary, created_at::text AS created_at`,
            [cleanedUserId, txType, adjId, `adj-${adjId}`, cleanedReason, summary]
          );
          const txRow = mapLedgerTxRow(txRes.rows[0]);

          const entryRes = await client.query(
            `INSERT INTO public.ledger_entries (
               transaction_id, user_id, asset_symbol, bucket, delta_amount, balance_after, entry_role
             ) VALUES ($1, $2, $3, 'available', $4, $5, $6)
             RETURNING id, transaction_id, user_id, asset_symbol, bucket,
                       delta_amount::text AS delta_amount, balance_after::text AS balance_after,
                       entry_role, created_at::text AS created_at`,
            [
              txRow.id,
              cleanedUserId,
              assetRow.symbol,
              signedDeltaStr,
              nextAvailStr,
              direction === 'credit' ? 'admin_credit' : 'admin_debit',
            ]
          );
          const entryRow = mapLedgerEntryRow(entryRes.rows[0]);

          await client.query(
            `INSERT INTO public.admin_audit_logs (
               admin_user_id, admin_label, action, affected_user_id, affected_public_user_id,
               record_type, record_id, details
             ) VALUES ($1, $2, $3, $4, $5, 'ledger_transactions', $6, $7)`,
            [
              actor.userId,
              `${actor.fullName} (${actor.role})`,
              direction === 'credit' ? 'LEDGER_ADJUSTMENT_CREDIT' : 'LEDGER_ADJUSTMENT_DEBIT',
              cleanedUserId,
              customer.public_user_id,
              txRow.id,
              summary,
            ]
          );

          await client.query(
            `INSERT INTO public.notifications (user_id, title, message, category)
             VALUES ($1, $2, $3, 'Account')`,
            [
              cleanedUserId,
              `Account Balance ${direction === 'credit' ? 'Credited' : 'Adjusted'} (${assetRow.symbol})`,
              `${scaledToFixed(roundedDelta, 8)} ${assetRow.symbol} (${cleanedReason}). ${cleanedNote}`,
            ]
          );

          return {
            status: 201,
            data: {
              transaction: txRow,
              entry: entryRow,
              availableAfter: Number(nextAvailStr),
            },
          } as const;
        });

        if ('code' in outcome) {
          res.status(outcome.status).json({ ok: false, code: outcome.code, message: outcome.message });
          return;
        }
        res.status(201).json({
          ok: true,
          message: 'Ledger adjustment posted and audited.',
          data: outcome.data,
        });
      } catch (err) {
        const mapped = classifyPgError(err);
        if (mapped) {
          res.status(mapped.status).json({ ok: false, code: mapped.code, message: mapped.message });
          return;
        }
        throw err;
      }
    })
  );

  router.post(
    '/admin/inventory/adjust',
    auth,
    requireAdmin,
    asyncHandler(async (req, res) => {
      const actor = req.auth!;
      const { assetSymbol, direction, amount, note, tradingEnabled, minThreshold } = req.body ?? {};
      const cleanedAsset = typeof assetSymbol === 'string' ? assetSymbol.trim().toUpperCase() : '';
      const cleanedNote = typeof note === 'string' ? note.trim() : '';

      if (!cleanedAsset || !cleanedNote || cleanedNote.length < 3) {
        res.status(400).json({
          ok: false,
          code: 'VALIDATION_ERROR',
          message: 'assetSymbol and administrative note (min 3 chars) are required.',
        });
        return;
      }

      if (direction !== 'credit' && direction !== 'debit' && direction !== 'config_only') {
        res.status(400).json({
          ok: false,
          code: 'VALIDATION_ERROR',
          message: 'direction must be credit, debit, or config_only.',
        });
        return;
      }

      let amountScaled = 0n;
      if (direction !== 'config_only') {
        try {
          amountScaled = parseToScaled(amount);
        } catch {
          res.status(400).json({ ok: false, code: 'VALIDATION_ERROR', message: 'Valid amount is required.' });
          return;
        }
        if (amountScaled <= 0n) {
          res.status(400).json({ ok: false, code: 'VALIDATION_ERROR', message: 'Amount must be greater than zero.' });
          return;
        }
      }

      try {
        const outcome = await runInTx(async (client) => {
          const assetRes = await client.query<{ symbol: string }>(
            `SELECT symbol FROM public.assets WHERE UPPER(symbol) = $1 LIMIT 1`,
            [cleanedAsset]
          );
          const assetRow = assetRes.rows[0];
          if (!assetRow) {
            return { status: 400, code: 'VALIDATION_ERROR', message: `Unknown asset ${cleanedAsset}.` } as const;
          }

          await client.query(
            `INSERT INTO public.company_inventory (asset_symbol, available_amount, reserved_amount, committed_amount, min_threshold, trading_enabled)
             VALUES ($1, 0, 0, 0, 0, TRUE)
             ON CONFLICT (asset_symbol) DO NOTHING`,
            [assetRow.symbol]
          );

          const invRes = await client.query<{
            id: string;
            available_amount: string;
            min_threshold: string;
            trading_enabled: boolean;
          }>(
            `SELECT id, available_amount::text AS available_amount, min_threshold::text AS min_threshold, trading_enabled
             FROM public.company_inventory
             WHERE asset_symbol = $1
             FOR UPDATE`,
            [assetRow.symbol]
          );
          const current = invRes.rows[0];
          const prevAvail = parseToScaled(current.available_amount);
          const roundedDelta = roundScaled(amountScaled, 18);

          let nextAvail = prevAvail;
          if (direction === 'credit') {
            nextAvail = addScaled(prevAvail, roundedDelta);
          } else if (direction === 'debit') {
            nextAvail = subScaled(prevAvail, roundedDelta);
          }

          if (nextAvail < 0n) {
            return {
              status: 400,
              code: 'INSUFFICIENT_INVENTORY',
              message: `Insufficient company inventory available for ${assetRow.symbol} debit.`,
            } as const;
          }

          const nextEnabled =
            typeof tradingEnabled === 'boolean' ? tradingEnabled : current.trading_enabled;
          const nextThreshold =
            minThreshold !== undefined && minThreshold !== null && Number.isFinite(Number(minThreshold)) && Number(minThreshold) >= 0
              ? Number(minThreshold)
              : Number(current.min_threshold);

          const nextAvailStr = scaledToFixed(nextAvail, 18);
          const updatedInv = await client.query(
            `UPDATE public.company_inventory
             SET available_amount = $2,
                 min_threshold = $3,
                 trading_enabled = $4,
                 updated_at = NOW()
             WHERE asset_symbol = $1
             RETURNING *`,
            [assetRow.symbol, nextAvailStr, nextThreshold, nextEnabled]
          );

          if (direction !== 'config_only') {
            const signedDelta = direction === 'credit' ? roundedDelta : -roundedDelta;
            await client.query(
              `INSERT INTO public.inventory_movements (
                 asset_symbol, movement_type, bucket, delta_amount, balance_after,
                 idempotency_key, summary, created_by
               ) VALUES ($1, $2, 'available', $3, $4, $5, $6, $7)`,
              [
                assetRow.symbol,
                direction === 'credit' ? 'funding_credit' : 'reconciliation_adjustment',
                scaledToFixed(signedDelta, 18),
                nextAvailStr,
                `inv-adj-${crypto.randomUUID()}`,
                `Admin inventory ${direction} (${assetRow.symbol}): ${cleanedNote}`,
                actor.userId,
              ]
            );
          }

          await client.query(
            `INSERT INTO public.admin_audit_logs (
               admin_user_id, admin_label, action, record_type, record_id, details
             ) VALUES ($1, $2, 'COMPANY_INVENTORY_UPDATED', 'company_inventory', $3, $4)`,
            [
              actor.userId,
              `${actor.fullName} (${actor.role})`,
              assetRow.symbol,
              `Company inventory ${assetRow.symbol}: ${direction} ${direction !== 'config_only' ? scaledToFixed(roundedDelta, 8) : ''} (tradingEnabled=${nextEnabled}, minThreshold=${nextThreshold}). Note: ${cleanedNote}`,
            ]
          );

          return { status: 200, data: mapInventoryRow(updatedInv.rows[0]) } as const;
        });

        if ('code' in outcome) {
          res.status(outcome.status).json({ ok: false, code: outcome.code, message: outcome.message });
          return;
        }
        res.json({ ok: true, message: 'Company inventory updated.', data: outcome.data });
      } catch (err) {
        const mapped = classifyPgError(err);
        if (mapped) {
          res.status(mapped.status).json({ ok: false, code: mapped.code, message: mapped.message });
          return;
        }
        throw err;
      }
    })
  );

  router.patch(
    '/admin/assets/:id',
    auth,
    requireAdmin,
    asyncHandler(async (req, res) => {
      const actor = req.auth!;
      const assetId = req.params.id;
      if (!UUID_REGEX.test(assetId)) {
        res.status(404).json({ ok: false, code: 'NOT_FOUND', message: 'Asset not found.' });
        return;
      }

      const { isEnabled, name, description, decimals, sortOrder } = req.body ?? {};
      const outcome = await runInTx(async (client) => {
        const existingRes = await client.query(`SELECT * FROM public.assets WHERE id = $1 FOR UPDATE`, [assetId]);
        const cur = existingRes.rows[0];
        if (!cur) return null;

        const nextEnabled = typeof isEnabled === 'boolean' ? isEnabled : Boolean(cur.is_enabled);
        const nextName = typeof name === 'string' && name.trim() ? name.trim() : String(cur.name);
        const nextDesc = typeof description === 'string' && description.trim() ? description.trim() : String(cur.description);
        const nextDecimals =
          typeof decimals === 'number' && Number.isInteger(decimals) && decimals >= 0 && decimals <= 18
            ? decimals
            : Number(cur.decimals);
        const nextSort =
          typeof sortOrder === 'number' && Number.isInteger(sortOrder) ? sortOrder : Number(cur.sort_order);

        const upd = await client.query(
          `UPDATE public.assets
           SET is_enabled = $2, name = $3, description = $4, decimals = $5, sort_order = $6
           WHERE id = $1
           RETURNING *`,
          [assetId, nextEnabled, nextName, nextDesc, nextDecimals, nextSort]
        );
        const mapped = mapAssetRow(upd.rows[0]);

        await client.query(
          `INSERT INTO public.admin_audit_logs (
             admin_user_id, admin_label, action, record_type, record_id, details
           ) VALUES ($1, $2, 'ASSET_UPDATED', 'assets', $3, $4)`,
          [
            actor.userId,
            `${actor.fullName} (${actor.role})`,
            mapped.symbol,
            `Updated asset ${mapped.symbol}: enabled=${mapped.isEnabled}, decimals=${mapped.decimals}`,
          ]
        );
        return mapped;
      });

      if (!outcome) {
        res.status(404).json({ ok: false, code: 'NOT_FOUND', message: 'Asset not found.' });
        return;
      }
      res.json({ ok: true, message: `${outcome.symbol} asset configuration saved.`, data: outcome });
    })
  );

  router.patch(
    '/admin/pairs/:id',
    auth,
    requireAdmin,
    asyncHandler(async (req, res) => {
      const actor = req.auth!;
      const pairId = req.params.id;
      if (!UUID_REGEX.test(pairId)) {
        res.status(404).json({ ok: false, code: 'NOT_FOUND', message: 'Trading pair not found.' });
        return;
      }

      const {
        isEnabled,
        feeRate,
        minOrderUsdt,
        maxOrderUsdt,
        buySpreadBps,
        sellSpreadBps,
        buyEnabled,
        sellEnabled,
      } = req.body ?? {};

      const outcome = await runInTx(async (client) => {
        const curRes = await client.query(`SELECT * FROM public.trading_pairs WHERE id = $1 FOR UPDATE`, [pairId]);
        const cur = curRes.rows[0];
        if (!cur) return null;

        const nextEnabled = typeof isEnabled === 'boolean' ? isEnabled : Boolean(cur.is_enabled);
        const nextFee =
          typeof feeRate === 'number' && Number.isFinite(feeRate) && feeRate >= 0 && feeRate <= 0.1
            ? feeRate
            : Number(cur.fee_rate);
        const nextMin =
          typeof minOrderUsdt === 'number' && Number.isFinite(minOrderUsdt) && minOrderUsdt > 0
            ? minOrderUsdt
            : Number(cur.min_order_usdt);
        const nextMax =
          typeof maxOrderUsdt === 'number' && Number.isFinite(maxOrderUsdt) && maxOrderUsdt >= nextMin
            ? maxOrderUsdt
            : Number(cur.max_order_usdt ?? 250000);
        const nextBuySpread =
          typeof buySpreadBps === 'number' && Number.isInteger(buySpreadBps) && buySpreadBps >= 0 && buySpreadBps <= 2000
            ? buySpreadBps
            : Number(cur.buy_spread_bps ?? 50);
        const nextSellSpread =
          typeof sellSpreadBps === 'number' && Number.isInteger(sellSpreadBps) && sellSpreadBps >= 0 && sellSpreadBps <= 2000
            ? sellSpreadBps
            : Number(cur.sell_spread_bps ?? 50);
        const nextBuyEnabled = typeof buyEnabled === 'boolean' ? buyEnabled : Boolean(cur.buy_enabled ?? true);
        const nextSellEnabled = typeof sellEnabled === 'boolean' ? sellEnabled : Boolean(cur.sell_enabled ?? true);

        const upd = await client.query(
          `UPDATE public.trading_pairs
           SET is_enabled = $2,
               fee_rate = $3,
               min_order_usdt = $4,
               max_order_usdt = $5,
               buy_spread_bps = $6,
               sell_spread_bps = $7,
               buy_enabled = $8,
               sell_enabled = $9
           WHERE id = $1
           RETURNING *`,
          [
            pairId,
            nextEnabled,
            nextFee,
            nextMin,
            nextMax,
            nextBuySpread,
            nextSellSpread,
            nextBuyEnabled,
            nextSellEnabled,
          ]
        );
        const mapped = mapPairRow(upd.rows[0]);

        await client.query(
          `INSERT INTO public.admin_audit_logs (
             admin_user_id, admin_label, action, record_type, record_id, details
           ) VALUES ($1, $2, 'PAIR_UPDATED', 'trading_pairs', $3, $4)`,
          [
            actor.userId,
            `${actor.fullName} (${actor.role})`,
            mapped.symbol,
            `Updated pair ${mapped.symbol}: enabled=${mapped.isEnabled}, fee=${(mapped.feeRate * 100).toFixed(2)}%, min=${mapped.minOrderUsdt} USDT`,
          ]
        );
        return mapped;
      });

      if (!outcome) {
        res.status(404).json({ ok: false, code: 'NOT_FOUND', message: 'Trading pair not found.' });
        return;
      }
      res.json({ ok: true, message: `${outcome.symbol} trading pair updated.`, data: outcome });
    })
  );

  router.patch(
    '/admin/networks/:id',
    auth,
    requireAdmin,
    asyncHandler(async (req, res) => {
      const actor = req.auth!;
      const netId = req.params.id;
      if (!UUID_REGEX.test(netId)) {
        res.status(404).json({ ok: false, code: 'NOT_FOUND', message: 'Network not found.' });
        return;
      }

      const {
        isDepositEnabled,
        isWithdrawalEnabled,
        requiredConfirmations,
        minDeposit,
        minWithdrawal,
        networkFee,
        platformFee,
      } = req.body ?? {};

      const outcome = await runInTx(async (client) => {
        const curRes = await client.query(`SELECT * FROM public.networks WHERE id = $1 FOR UPDATE`, [netId]);
        const cur = curRes.rows[0];
        if (!cur) return null;

        const nextDep = typeof isDepositEnabled === 'boolean' ? isDepositEnabled : Boolean(cur.is_deposit_enabled);
        const nextWd = typeof isWithdrawalEnabled === 'boolean' ? isWithdrawalEnabled : Boolean(cur.is_withdrawal_enabled);
        const nextConf =
          typeof requiredConfirmations === 'number' && Number.isInteger(requiredConfirmations) && requiredConfirmations > 0
            ? requiredConfirmations
            : Number(cur.required_confirmations);
        const nextMinDep =
          typeof minDeposit === 'number' && Number.isFinite(minDeposit) && minDeposit >= 0
            ? minDeposit
            : Number(cur.min_deposit);
        const nextMinWd =
          typeof minWithdrawal === 'number' && Number.isFinite(minWithdrawal) && minWithdrawal >= 0
            ? minWithdrawal
            : Number(cur.min_withdrawal);
        const nextNetFee =
          typeof networkFee === 'number' && Number.isFinite(networkFee) && networkFee >= 0
            ? networkFee
            : Number(cur.network_fee);
        const nextPlatFee =
          typeof platformFee === 'number' && Number.isFinite(platformFee) && platformFee >= 0
            ? platformFee
            : Number(cur.platform_fee);

        const upd = await client.query(
          `UPDATE public.networks
           SET is_deposit_enabled = $2,
               is_withdrawal_enabled = $3,
               required_confirmations = $4,
               min_deposit = $5,
               min_withdrawal = $6,
               network_fee = $7,
               platform_fee = $8,
               updated_at = NOW()
           WHERE id = $1
           RETURNING *`,
          [netId, nextDep, nextWd, nextConf, nextMinDep, nextMinWd, nextNetFee, nextPlatFee]
        );
        const mapped = mapNetworkRow(upd.rows[0]);

        await client.query(
          `INSERT INTO public.admin_audit_logs (
             admin_user_id, admin_label, action, record_type, record_id, details
           ) VALUES ($1, $2, 'NETWORK_CONFIG_UPDATED', 'networks', $3, $4)`,
          [
            actor.userId,
            `${actor.fullName} (${actor.role})`,
            mapped.code,
            `Updated network ${mapped.code} (${mapped.assetSymbol}): deposits=${mapped.isDepositEnabled}, withdrawals=${mapped.isWithdrawalEnabled}, fee=${mapped.networkFee}`,
          ]
        );
        return mapped;
      });

      if (!outcome) {
        res.status(404).json({ ok: false, code: 'NOT_FOUND', message: 'Network not found.' });
        return;
      }
      res.json({ ok: true, message: `${outcome.code} network settings saved.`, data: outcome });
    })
  );

  router.patch(
    '/admin/market-settings',
    auth,
    requireAdmin,
    asyncHandler(async (req, res) => {
      const actor = req.auth!;
      const { providerName, providerStatus, refreshIntervalSeconds } = req.body ?? {};
      const cleanStatus =
        providerStatus === 'live' || providerStatus === 'delayed' || providerStatus === 'unavailable'
          ? providerStatus
          : undefined;
      const cleanInterval =
        typeof refreshIntervalSeconds === 'number' && Number.isInteger(refreshIntervalSeconds)
          ? Math.max(5, Math.min(300, refreshIntervalSeconds))
          : undefined;

      const updated = await runInTx(async (client) => {
        const curRes = await client.query(`SELECT * FROM public.market_settings WHERE id = 1 FOR UPDATE`);
        const cur = curRes.rows[0] ?? {
          provider_name: 'Kraken Public Market Feed',
          provider_status: 'live',
          refresh_interval_seconds: 15,
        };
        const upd = await client.query(
          `UPDATE public.market_settings
           SET provider_name = $1,
               provider_status = $2,
               refresh_interval_seconds = $3,
               updated_by = $4,
               updated_at = NOW()
           WHERE id = 1
           RETURNING provider_name, provider_status, refresh_interval_seconds, updated_at::text AS last_synced_at`,
          [
            typeof providerName === 'string' && providerName.trim() ? providerName.trim() : cur.provider_name,
            cleanStatus ?? cur.provider_status,
            cleanInterval ?? cur.refresh_interval_seconds,
            actor.userId,
          ]
        );
        const mapped = mapMarketSettingsRow(upd.rows[0]);

        await client.query(
          `INSERT INTO public.admin_audit_logs (
             admin_user_id, admin_label, action, record_type, record_id, details
           ) VALUES ($1, $2, 'MARKET_SETTINGS_UPDATED', 'market_settings', '1', $3)`,
          [
            actor.userId,
            `${actor.fullName} (${actor.role})`,
            `Updated market settings: provider=${mapped.providerName}, status=${mapped.providerStatus}, refresh=${mapped.refreshIntervalSeconds}s`,
          ]
        );
        return mapped;
      });

      res.json({ ok: true, message: 'Market settings saved.', data: updated });
    })
  );

  router.patch(
    '/admin/customers/:id/status',
    auth,
    requireAdmin,
    asyncHandler(async (req, res) => {
      const actor = req.auth!;
      const targetId = req.params.id;
      if (!UUID_REGEX.test(targetId)) {
        res.status(404).json({ ok: false, code: 'NOT_FOUND', message: 'Customer not found.' });
        return;
      }

      const { accountStatus } = req.body ?? {};
      if (accountStatus !== 'active' && accountStatus !== 'suspended' && accountStatus !== 'closed') {
        res.status(400).json({
          ok: false,
          code: 'VALIDATION_ERROR',
          message: 'accountStatus must be active, suspended, or closed.',
        });
        return;
      }

      if (targetId === actor.userId && accountStatus !== 'active') {
        res.status(400).json({
          ok: false,
          code: 'SELF_MODIFICATION_FORBIDDEN',
          message: 'You cannot suspend or close your own active administrator account.',
        });
        return;
      }

      try {
        const outcome = await runInTx(async (client) => {
          await client.query('SELECT public.acquire_user_account_lock($1)', [targetId]);
          const custRes = await client.query<{
            id: string;
            public_user_id: string;
            email: string;
            full_name: string;
            account_status: AccountStatus;
          }>(
            `SELECT id, public_user_id, email, full_name, account_status
             FROM public.profiles
             WHERE id = $1
             FOR UPDATE`,
            [targetId]
          );
          const customer = custRes.rows[0];
          if (!customer) {
            return { status: 404, code: 'NOT_FOUND', message: 'Customer account not found.' } as const;
          }

          if (customer.account_status === 'closed' && accountStatus !== 'closed') {
            return {
              status: 409,
              code: 'ACCOUNT_CLOSED',
              message: 'Closed customer accounts cannot be reopened.',
            } as const;
          }

          if (accountStatus === 'closed') {
            await client.query('SELECT public.close_customer_account($1, FALSE)', [targetId]);
          } else {
            await client.query(
              `UPDATE public.profiles SET account_status = $2 WHERE id = $1`,
              [targetId, accountStatus]
            );
          }

          await client.query(
            `INSERT INTO public.admin_audit_logs (
               admin_user_id, admin_label, action, affected_user_id, affected_public_user_id,
               record_type, record_id, details
             ) VALUES ($1, $2, 'CUSTOMER_STATUS_UPDATED', $3, $4, 'profiles', $3, $5)`,
            [
              actor.userId,
              `${actor.fullName} (${actor.role})`,
              targetId,
              customer.public_user_id,
              `Changed account status from ${customer.account_status} to ${accountStatus}.`,
            ]
          );

          if (accountStatus !== 'closed') {
            await client.query(
              `INSERT INTO public.notifications (user_id, title, message, category)
               VALUES ($1, $2, $3, 'Account')`,
              [
                targetId,
                accountStatus === 'suspended' ? 'Account Suspended' : 'Account Reactivated',
                accountStatus === 'suspended'
                  ? 'Your account has been suspended by platform administration.'
                  : 'Your account status has been restored to active.',
              ]
            );
          }

          return {
            status: 200,
            accountStatus,
            recipientEmail: customer.email,
            recipientName: customer.full_name,
          } as const;
        });

        if ('code' in outcome) {
          res.status(outcome.status).json({ ok: false, code: outcome.code, message: outcome.message });
          return;
        }

        if (outcome.recipientEmail) {
          void sendTransactionalEmailBestEffort('account_status_changed', () =>
            sendAccountStatusEmail(
              {
                to: outcome.recipientEmail,
                fullName: outcome.recipientName,
                status: outcome.accountStatus,
              },
              options?.sendEmailFn
            )
          );
        }

        res.json({
          ok: true,
          message: `Account status updated to ${outcome.accountStatus}.`,
          data: { userId: targetId, accountStatus: outcome.accountStatus },
        });
      } catch (err) {
        const mapped = classifyPgError(err);
        if (mapped) {
          res.status(mapped.status).json({ ok: false, code: mapped.code, message: mapped.message });
          return;
        }
        throw err;
      }
    })
  );

  router.post(
    '/admin/kyc/:id/review',
    auth,
    requireAdmin,
    asyncHandler(async (req, res) => {
      const actor = req.auth!;
      const kycId = req.params.id;
      if (!UUID_REGEX.test(kycId)) {
        res.status(404).json({ ok: false, code: 'NOT_FOUND', message: 'KYC submission not found.' });
        return;
      }

      const { decision, reason } = req.body ?? {};
      if (decision !== 'approved' && decision !== 'rejected') {
        res.status(400).json({ ok: false, code: 'VALIDATION_ERROR', message: 'decision must be approved or rejected.' });
        return;
      }
      const cleanReason = typeof reason === 'string' ? reason.trim() : '';
      if (decision === 'rejected' && cleanReason.length < 3) {
        res.status(400).json({
          ok: false,
          code: 'VALIDATION_ERROR',
          message: 'Please provide a rejection reason (minimum 3 characters).',
        });
        return;
      }

      const outcome = await runInTx(async (client) => {
        const kycRes = await client.query(
          `SELECT * FROM public.kyc_submissions WHERE id = $1 FOR UPDATE`,
          [kycId]
        );
        const row = kycRes.rows[0];
        if (!row) {
          return { status: 404, code: 'NOT_FOUND', message: 'KYC submission not found.' } as const;
        }
        if (row.status !== 'pending') {
          return {
            status: 409,
            code: 'INVALID_TRANSITION',
            message: 'KYC submission has already been reviewed.',
          } as const;
        }

        if (decision === 'approved' && row.sanctions_status === 'match') {
          return {
            status: 409,
            code: 'SANCTIONS_MATCH',
            message: 'KYC submission cannot be approved while sanctions status is match.',
          } as const;
        }

        const ownerId = String(row.user_id);
        await client.query('SELECT public.acquire_user_account_lock($1)', [ownerId]);

        const profRes = await client.query<{
          public_user_id: string;
          email: string;
          full_name: string;
        }>(
          `SELECT public_user_id, email, full_name FROM public.profiles WHERE id = $1 FOR UPDATE`,
          [ownerId]
        );

        const updKyc = await client.query(
          `UPDATE public.kyc_submissions
           SET status = $2,
               rejection_reason = $3,
               reviewed_by = $4,
               reviewed_at = NOW()
           WHERE id = $1
           RETURNING *`,
          [kycId, decision, decision === 'rejected' ? cleanReason : null, actor.userId]
        );

        await client.query(`UPDATE public.profiles SET kyc_status = $2 WHERE id = $1`, [ownerId, decision]);

        await client.query(
          `INSERT INTO public.admin_audit_logs (
             admin_user_id, admin_label, action, affected_user_id, affected_public_user_id,
             record_type, record_id, details
           ) VALUES ($1, $2, $3, $4, $5, 'kyc_submissions', $6, $7)`,
          [
            actor.userId,
            `${actor.fullName} (${actor.role})`,
            decision === 'approved' ? 'KYC_APPROVED' : 'KYC_REJECTED',
            ownerId,
            profRes.rows[0]?.public_user_id ?? null,
            kycId,
            decision === 'approved'
              ? 'Approved manual KYC verification review.'
              : `Rejected KYC verification: ${cleanReason}`,
          ]
        );

        await client.query(
          `INSERT INTO public.notifications (user_id, title, message, category)
           VALUES ($1, $2, $3, 'KYC')`,
          [
            ownerId,
            decision === 'approved' ? 'Identity Verification Approved' : 'Identity Verification Rejected',
            decision === 'approved'
              ? 'Your identity verification is approved. Withdrawal submissions are now enabled.'
              : `Your identity verification could not be approved. Reason: ${cleanReason}`,
          ]
        );

        return {
          status: 200,
          data: mapKycRow(updKyc.rows[0]),
          recipientEmail: profRes.rows[0]?.email ?? null,
          recipientName: profRes.rows[0]?.full_name ?? null,
        } as const;
      });

      if ('code' in outcome) {
        res.status(outcome.status).json({ ok: false, code: outcome.code, message: outcome.message });
        return;
      }

      if (outcome.recipientEmail) {
        void sendTransactionalEmailBestEffort(`kyc_${decision}`, () =>
          sendKycStatusEmail(
            {
              to: outcome.recipientEmail!,
              fullName: outcome.recipientName,
              status: decision,
              reason: decision === 'rejected' ? cleanReason : null,
            },
            options?.sendEmailFn
          )
        );
      }

      res.json({ ok: true, message: `KYC ${decision}.`, data: outcome.data });
    })
  );

  router.post(
    '/admin/notifications',
    auth,
    requireAdmin,
    asyncHandler(async (req, res) => {
      const actor = req.auth!;
      const { title, message, category, recipientType, kycFilter, statusFilter, individualUserId } = req.body ?? {};
      const cleanTitle = typeof title === 'string' ? title.trim() : '';
      const cleanMsg = typeof message === 'string' ? message.trim() : '';
      const validCategories = ['Account', 'Deposit', 'Withdrawal', 'KYC', 'Market', 'Trade', 'Referral', 'Compliance', 'Notice'];
      const cleanCategory = typeof category === 'string' && validCategories.includes(category) ? category : 'Notice';

      if (!cleanTitle || !cleanMsg) {
        res.status(400).json({ ok: false, code: 'VALIDATION_ERROR', message: 'Title and message are required.' });
        return;
      }
      if (recipientType !== 'everyone' && recipientType !== 'selected_group' && recipientType !== 'individual') {
        res.status(400).json({ ok: false, code: 'VALIDATION_ERROR', message: 'Valid recipientType is required.' });
        return;
      }
      if (recipientType === 'individual' && !UUID_REGEX.test(String(individualUserId ?? ''))) {
        res.status(400).json({ ok: false, code: 'VALIDATION_ERROR', message: 'Valid individualUserId is required.' });
        return;
      }

      const outcome = await runInTx(async (client) => {
        const recipientsRes = await client.query<{
          id: string;
          email: string | null;
          full_name: string | null;
          kyc_status: KycStatus;
          account_status: AccountStatus;
          role: AppRole | null;
        }>(
          `SELECT p.id, p.email, p.full_name, p.kyc_status, p.account_status, ur.role
           FROM public.profiles p
           LEFT JOIN public.user_roles ur ON ur.user_id = p.id`
        );

        const targets = recipientsRes.rows.filter((r) => {
          if (r.role && r.role !== 'customer') return false;
          if (r.account_status === 'closed') return false;
          if (recipientType === 'everyone') return true;
          if (recipientType === 'individual') return r.id === individualUserId;
          const kycOk = !kycFilter || kycFilter === 'all' || r.kyc_status === kycFilter;
          const statusOk = !statusFilter || statusFilter === 'all' || r.account_status === statusFilter;
          return kycOk && statusOk;
        });

        const uniqueTargetsById = new Map<string, { email: string | null; fullName: string | null }>();
        for (const t of targets) {
          if (!uniqueTargetsById.has(t.id)) {
            uniqueTargetsById.set(t.id, { email: t.email, fullName: t.full_name });
          }
        }
        const uniqueTargetIds = Array.from(uniqueTargetsById.keys());
        const filterSummary =
          recipientType === 'everyone'
            ? 'All customers'
            : recipientType === 'individual'
              ? `Customer ${individualUserId}`
              : `KYC: ${kycFilter ?? 'all'} · Status: ${statusFilter ?? 'all'}`;

        const campRes = await client.query(
          `INSERT INTO public.notification_campaigns (
             title, message, category, recipient_type, filter_summary, recipient_count, created_by
           ) VALUES ($1, $2, $3, $4, $5, $6, $7)
           RETURNING *`,
          [cleanTitle, cleanMsg, cleanCategory, recipientType, filterSummary, uniqueTargetIds.length, actor.userId]
        );
        const campaign = mapCampaignRow(campRes.rows[0]);

        if (uniqueTargetIds.length > 0) {
          await client.query(
            `INSERT INTO public.notifications (campaign_id, user_id, title, message, category)
             SELECT $1, uid, $2, $3, $4
             FROM UNNEST($5::uuid[]) AS uid`,
            [campaign.id, cleanTitle, cleanMsg, cleanCategory, uniqueTargetIds]
          );
        }

        await client.query(
          `INSERT INTO public.admin_audit_logs (
             admin_user_id, admin_label, action, record_type, record_id, details
           ) VALUES ($1, $2, 'NOTIFICATION_CAMPAIGN_SENT', 'notification_campaigns', $3, $4)`,
          [
            actor.userId,
            `${actor.fullName} (${actor.role})`,
            campaign.id,
            `Sent campaign "${campaign.title}" (${campaign.category}) to ${campaign.recipientCount} customers.`,
          ]
        );

        return {
          campaign,
          recipients: Array.from(uniqueTargetsById.values()).filter(
            (r): r is { email: string; fullName: string | null } => Boolean(r.email)
          ),
        };
      });

      if (outcome.recipients.length > 0) {
        void Promise.allSettled(
          outcome.recipients.map((r) =>
            sendTransactionalEmailBestEffort('admin_notification_campaign', () =>
              sendAdminNotificationEmail(
                {
                  to: r.email,
                  fullName: r.fullName,
                  title: cleanTitle,
                  message: cleanMsg,
                  category: cleanCategory,
                },
                options?.sendEmailFn
              )
            )
          )
        );
      }

      res.status(201).json({
        ok: true,
        message: `Delivered notification to ${outcome.campaign.recipientCount} customer(s).`,
        data: outcome.campaign,
      });
    })
  );

  router.patch(
    '/admin/roles/:userId',
    auth,
    requireAdmin,
    asyncHandler(async (req, res) => {
      const actor = req.auth!;
      const targetUserId = req.params.userId;
      if (!UUID_REGEX.test(targetUserId)) {
        res.status(404).json({ ok: false, code: 'NOT_FOUND', message: 'User not found.' });
        return;
      }

      const { role } = req.body ?? {};
      const validRoles: AppRole[] = ['customer', 'super_admin', 'operations_admin', 'finance_admin', 'compliance_admin'];
      if (typeof role !== 'string' || !validRoles.includes(role as AppRole)) {
        res.status(400).json({ ok: false, code: 'VALIDATION_ERROR', message: 'Valid role is required.' });
        return;
      }
      if (targetUserId === actor.userId && !isAdminRole(role as AppRole)) {
        res.status(400).json({
          ok: false,
          code: 'SELF_DEMOTION_FORBIDDEN',
          message: 'Administrators cannot demote their own account to customer.',
        });
        return;
      }

      const outcome = await runInTx(async (client) => {
        const profRes = await client.query<{ public_user_id: string; email: string }>(
          `SELECT public_user_id, email FROM public.profiles WHERE id = $1 LIMIT 1`,
          [targetUserId]
        );
        if (profRes.rows.length === 0) return null;

        await client.query(`DELETE FROM public.user_roles WHERE user_id = $1`, [targetUserId]);
        const ins = await client.query<{
          id: string;
          user_id: string;
          role: AppRole;
          assigned_by: string | null;
          created_at: string;
        }>(
          `INSERT INTO public.user_roles (user_id, role, assigned_by)
           VALUES ($1, $2, $3)
           RETURNING id, user_id, role, assigned_by, created_at::text AS created_at`,
          [targetUserId, role, actor.userId]
        );

        await client.query(
          `INSERT INTO public.admin_audit_logs (
             admin_user_id, admin_label, action, affected_user_id, affected_public_user_id,
             record_type, record_id, details
           ) VALUES ($1, $2, 'ADMIN_ROLE_UPDATED', $3, $4, 'user_roles', $5, $6)`,
          [
            actor.userId,
            `${actor.fullName} (${actor.role})`,
            targetUserId,
            profRes.rows[0].public_user_id,
            ins.rows[0].id,
            `Updated role for ${profRes.rows[0].email} to ${role}.`,
          ]
        );

        return {
          id: ins.rows[0].id,
          userId: ins.rows[0].user_id,
          role: ins.rows[0].role,
          assignedBy: ins.rows[0].assigned_by ?? actor.userId,
          createdAt: ins.rows[0].created_at,
        };
      });

      if (!outcome) {
        res.status(404).json({ ok: false, code: 'NOT_FOUND', message: 'User profile not found.' });
        return;
      }
      res.json({ ok: true, message: `Role updated to ${outcome.role}.`, data: outcome });
    })
  );

  // Real SQL reconciliation comparing customer wallet_balances vs ledger_entries and company_inventory vs inventory_movements
  router.post(
    '/admin/reconcile',
    auth,
    requireAdmin,
    asyncHandler(async (req, res) => {
      const actor = req.auth!;
      const runs = await runInTx(async (client) => {
        const [wbRes, leRes, invRes, movRes] = await Promise.all([
          client.query<{ total: string }>(
            `SELECT COALESCE(SUM(available + reserved), 0)::text AS total
             FROM public.wallet_balances`
          ),
          client.query<{ total: string }>(
            `SELECT COALESCE(SUM(delta_amount), 0)::text AS total
             FROM public.ledger_entries
             WHERE bucket IN ('available', 'reserved')`
          ),
          client.query<{ total: string }>(
            `SELECT COALESCE(SUM(available_amount + reserved_amount + committed_amount), 0)::text AS total
             FROM public.company_inventory`
          ),
          client.query<{ total: string }>(
            `SELECT COALESCE(SUM(delta_amount), 0)::text AS total
             FROM public.inventory_movements`
          ),
        ]);

        const expectedLedger = parseToScaled(leRes.rows[0]?.total ?? '0');
        const observedWallet = parseToScaled(wbRes.rows[0]?.total ?? '0');
        const ledgerDiff = subScaled(observedWallet, expectedLedger);
        const ledgerAbsDiff = ledgerDiff < 0n ? -ledgerDiff : ledgerDiff;
        const ledgerMatched = ledgerAbsDiff <= 10n ** 10n; // tolerance 1e-8 units

        const expectedMovements = parseToScaled(movRes.rows[0]?.total ?? '0');
        const observedInventory = parseToScaled(invRes.rows[0]?.total ?? '0');
        const invDiff = subScaled(observedInventory, expectedMovements);
        const invAbsDiff = invDiff < 0n ? -invDiff : invDiff;
        const invMatched = invAbsDiff <= 10n ** 10n;

        const r1 = await client.query(
          `INSERT INTO public.reconciliation_runs (
             scope, asset_symbol, expected_total, observed_total, discrepancy, status, details
           ) VALUES ($1, NULL, $2, $3, $4, $5, $6)
           RETURNING id, scope, asset_symbol, expected_total::text AS expected_total,
                     observed_total::text AS observed_total, discrepancy::text AS discrepancy,
                     status, details, created_at::text AS created_at`,
          [
            'ledger_vs_balances',
            scaledToFixed(expectedLedger, 8),
            scaledToFixed(observedWallet, 8),
            scaledToFixed(ledgerDiff, 8),
            ledgerMatched ? 'matched' : 'mismatch',
            ledgerMatched
              ? 'All customer available and reserved wallet balances reconcile cleanly against immutable ledger entries.'
              : `Discrepancy detected between wallet_balances and ledger_entries (${scaledToFixed(ledgerDiff, 8)} units).`,
          ]
        );

        const r2 = await client.query(
          `INSERT INTO public.reconciliation_runs (
             scope, asset_symbol, expected_total, observed_total, discrepancy, status, details
           ) VALUES ($1, NULL, $2, $3, $4, $5, $6)
           RETURNING id, scope, asset_symbol, expected_total::text AS expected_total,
                     observed_total::text AS observed_total, discrepancy::text AS discrepancy,
                     status, details, created_at::text AS created_at`,
          [
            'company_inventory_vs_movements',
            scaledToFixed(expectedMovements, 8),
            scaledToFixed(observedInventory, 8),
            scaledToFixed(invDiff, 8),
            invMatched ? 'matched' : 'mismatch',
            invMatched
              ? 'Company inventory totals reconcile cleanly against immutable inventory movements.'
              : `Discrepancy detected between company_inventory and inventory_movements (${scaledToFixed(invDiff, 8)} units).`,
          ]
        );

        const insertedRuns = [mapReconciliationRow(r1.rows[0]), mapReconciliationRow(r2.rows[0])];

        await client.query(
          `INSERT INTO public.admin_audit_logs (
             admin_user_id, admin_label, action, record_type, record_id, details
           ) VALUES ($1, $2, 'RECONCILIATION_RUN', 'reconciliation_runs', $3, $4)`,
          [
            actor.userId,
            `${actor.fullName} (${actor.role})`,
            insertedRuns[0].id,
            `Executed SQL reconciliation: ledger_vs_balances=${insertedRuns[0].status}, company_inventory_vs_movements=${insertedRuns[1].status}.`,
          ]
        );

        return insertedRuns;
      });

      res.status(201).json({
        ok: true,
        message: 'Database balance and inventory reconciliation complete.',
        data: runs,
      });
    })
  );

  return router;
}

export default createAdminOpsRouter();
