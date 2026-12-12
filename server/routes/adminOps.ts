import crypto from 'node:crypto';
import { Router, type RequestHandler } from 'express';
import type { Pool, PoolClient } from 'pg';
import { withTransaction } from '../db';
import { isAdminRole, requireAdmin, requireAuth } from '../middleware/auth';
import { asyncHandler } from '../middleware/security';
import { normalizePhoneNumber } from '../services/phone';
import { executeWithIdempotency, extractIdempotencyKey } from '../services/idempotency';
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
import { dispatchPushPostCommit, type SendPushToUserFn } from '../services/pushService';
import {
  addScaled,
  parseToScaled,
  roundScaled,
  scaledToFixed,
  subScaled,
} from '../../src/utils/decimalMath';
import {
  validateApprovalRequestTransition,
  validateTreasuryFundingTransition,
  type ApprovalRequestStatus,
  type ApprovalRequestType,
  type TreasuryFundingStatus,
} from '../treasuryApproval';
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
  sendPushFn?: SendPushToUserFn;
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

      dispatchPushPostCommit(
        actor.userId,
        {
          title: '2FA Enabled',
          body: 'Authenticator app protection is now enabled on your account.',
          url: '/settings',
        },
        options?.sendPushFn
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

      dispatchPushPostCommit(
        actor.userId,
        {
          title: '2FA Disabled',
          body: 'Authenticator app protection was disabled on your account.',
          url: '/settings',
        },
        options?.sendPushFn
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

      dispatchPushPostCommit(
        actor.userId,
        {
          title: 'KYC Submitted',
          body: 'Your identity verification submission is queued for review.',
          url: '/kyc',
        },
        options?.sendPushFn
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

  router.get(
    '/admin/approvals',
    auth,
    requireAdmin,
    asyncHandler(async (req, res) => {
      const statusFilter = typeof req.query.status === 'string' ? req.query.status.trim() : '';
      const typeFilter = typeof req.query.requestType === 'string' ? req.query.requestType.trim() : '';
      const rows = await runInTx(async (client) => {
        const clauses: string[] = [];
        const vals: unknown[] = [];
        if (statusFilter) {
          vals.push(statusFilter);
          clauses.push(`status = $${vals.length}`);
        }
        if (typeFilter) {
          vals.push(typeFilter);
          clauses.push(`request_type = $${vals.length}`);
        }
        const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
        const q = await client.query(
          `SELECT id, request_type, target_table, target_id, payload, reason_code, summary,
                  status, requested_by, approved_by, approved_at::text AS approved_at,
                  rejected_by, rejected_at::text AS rejected_at,
                  executed_by, executed_at::text AS executed_at,
                  cancelled_by, cancelled_at::text AS cancelled_at,
                  decision_note, idempotency_key,
                  created_at::text AS created_at, updated_at::text AS updated_at
           FROM public.approval_requests
           ${whereSql}
           ORDER BY created_at DESC
           LIMIT 200`,
          vals
        );
        return q.rows.map((r) => ({
          id: String(r.id),
          requestType: String(r.request_type) as ApprovalRequestType,
          targetTable: String(r.target_table),
          targetId: r.target_id ? String(r.target_id) : null,
          payload: r.payload,
          reasonCode: String(r.reason_code),
          summary: String(r.summary),
          status: String(r.status) as ApprovalRequestStatus,
          requestedBy: String(r.requested_by),
          approvedBy: r.approved_by ? String(r.approved_by) : null,
          approvedAt: r.approved_at ? toIso(r.approved_at) : null,
          rejectedBy: r.rejected_by ? String(r.rejected_by) : null,
          rejectedAt: r.rejected_at ? toIso(r.rejected_at) : null,
          executedBy: r.executed_by ? String(r.executed_by) : null,
          executedAt: r.executed_at ? toIso(r.executed_at) : null,
          cancelledBy: r.cancelled_by ? String(r.cancelled_by) : null,
          cancelledAt: r.cancelled_at ? toIso(r.cancelled_at) : null,
          decisionNote: r.decision_note ? String(r.decision_note) : null,
          idempotencyKey: String(r.idempotency_key),
          createdAt: toIso(r.created_at),
          updatedAt: toIso(r.updated_at),
        }));
      });
      res.json({ ok: true, data: rows });
    })
  );

  router.post(
    '/admin/approvals',
    auth,
    requireAdmin,
    asyncHandler(async (req, res) => {
      const actor = req.auth!;
      const idem = extractIdempotencyKey(req);
      if (!idem || !idem.ok) {
        res.status(idem?.status ?? 400).json({
          ok: false,
          code: idem?.code ?? 'VALIDATION_ERROR',
          message: idem?.message ?? 'idempotencyKey (min 4 chars) is required.',
        });
        return;
      }

      const { requestType, payload, reasonCode, summary } = req.body ?? {};
      const cleanedType =
        requestType === 'manual_balance_adjustment' || requestType === 'inventory_adjustment'
          ? (requestType as ApprovalRequestType)
          : null;
      const cleanedReason = typeof reasonCode === 'string' ? reasonCode.trim() : '';
      const cleanedSummary = typeof summary === 'string' ? summary.trim() : '';
      const cleanedIdem = idem.key;

      if (!cleanedType) {
        res.status(400).json({
          ok: false,
          code: 'VALIDATION_ERROR',
          message: 'requestType must be manual_balance_adjustment or inventory_adjustment.',
        });
        return;
      }
      if (!cleanedReason || cleanedSummary.length < 4) {
        res.status(400).json({
          ok: false,
          code: 'VALIDATION_ERROR',
          message: 'reasonCode and summary (min 4 chars) are required.',
        });
        return;
      }
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        res.status(400).json({ ok: false, code: 'VALIDATION_ERROR', message: 'Structured payload object is required.' });
        return;
      }

      const rawPayload = payload as Record<string, unknown>;
      let normalizedPayload: Record<string, unknown>;
      let targetTable: string;
      let targetId: string;

      if (cleanedType === 'manual_balance_adjustment') {
        const cleanedUserId = typeof rawPayload.userId === 'string' ? rawPayload.userId.trim() : '';
        const cleanedAsset = typeof rawPayload.assetSymbol === 'string' ? rawPayload.assetSymbol.trim().toUpperCase() : '';
        const direction = rawPayload.direction;
        if (!UUID_REGEX.test(cleanedUserId) || !cleanedAsset || (direction !== 'credit' && direction !== 'debit')) {
          res.status(400).json({
            ok: false,
            code: 'VALIDATION_ERROR',
            message: 'manual_balance_adjustment payload requires valid userId, assetSymbol, and direction.',
          });
          return;
        }
        let amtScaled: bigint;
        try {
          amtScaled = parseToScaled(rawPayload.amount as string | number);
        } catch {
          res.status(400).json({ ok: false, code: 'VALIDATION_ERROR', message: 'Valid positive amount is required.' });
          return;
        }
        if (amtScaled <= 0n) {
          res.status(400).json({ ok: false, code: 'VALIDATION_ERROR', message: 'Amount must be greater than zero.' });
          return;
        }
        const reversalOfTxId =
          typeof rawPayload.reversalOfTxId === 'string' && rawPayload.reversalOfTxId.trim()
            ? rawPayload.reversalOfTxId.trim()
            : undefined;
        const fundingRecordId =
          typeof rawPayload.fundingRecordId === 'string' && rawPayload.fundingRecordId.trim()
            ? rawPayload.fundingRecordId.trim()
            : undefined;
        const reconciliationRunId =
          typeof rawPayload.reconciliationRunId === 'string' && rawPayload.reconciliationRunId.trim()
            ? rawPayload.reconciliationRunId.trim()
            : undefined;
        const sourceAccount =
          typeof rawPayload.sourceAccount === 'string' && rawPayload.sourceAccount.trim()
            ? rawPayload.sourceAccount.trim()
            : undefined;

        if (reversalOfTxId && !UUID_REGEX.test(reversalOfTxId)) {
          res.status(400).json({ ok: false, code: 'VALIDATION_ERROR', message: 'reversalOfTxId must be a valid UUID.' });
          return;
        }
        if (fundingRecordId && !UUID_REGEX.test(fundingRecordId)) {
          res.status(400).json({ ok: false, code: 'VALIDATION_ERROR', message: 'fundingRecordId must be a valid UUID.' });
          return;
        }
        if (reconciliationRunId && !UUID_REGEX.test(reconciliationRunId)) {
          res.status(400).json({ ok: false, code: 'VALIDATION_ERROR', message: 'reconciliationRunId must be a valid UUID.' });
          return;
        }
        if (
          direction === 'credit' &&
          !reversalOfTxId &&
          !fundingRecordId &&
          !reconciliationRunId &&
          sourceAccount !== 'company_inventory_desk'
        ) {
          res.status(400).json({
            ok: false,
            code: 'UNVERIFIED_FUNDING_SOURCE',
            message:
              'Credit adjustment requests must reference a reversalOfTxId, confirmed fundingRecordId, reconciliationRunId, or sourceAccount="company_inventory_desk".',
          });
          return;
        }

        targetTable = 'wallet_balances';
        targetId = cleanedUserId;
        normalizedPayload = {
          userId: cleanedUserId,
          assetSymbol: cleanedAsset,
          direction,
          amount: scaledToFixed(roundScaled(amtScaled, 18), 18),
          ...(reversalOfTxId ? { reversalOfTxId } : {}),
          ...(fundingRecordId ? { fundingRecordId } : {}),
          ...(reconciliationRunId ? { reconciliationRunId } : {}),
          ...(sourceAccount ? { sourceAccount } : {}),
        };
      } else {
        const cleanedAsset = typeof rawPayload.assetSymbol === 'string' ? rawPayload.assetSymbol.trim().toUpperCase() : '';
        const direction = rawPayload.direction;
        if (!cleanedAsset || (direction !== 'credit' && direction !== 'debit')) {
          res.status(400).json({
            ok: false,
            code: 'VALIDATION_ERROR',
            message: 'inventory_adjustment payload requires assetSymbol and direction (credit or debit).',
          });
          return;
        }
        let amtScaled: bigint;
        try {
          amtScaled = parseToScaled(rawPayload.amount as string | number);
        } catch {
          res.status(400).json({ ok: false, code: 'VALIDATION_ERROR', message: 'Valid positive amount is required.' });
          return;
        }
        if (amtScaled <= 0n) {
          res.status(400).json({ ok: false, code: 'VALIDATION_ERROR', message: 'Amount must be greater than zero.' });
          return;
        }
        const fundingRecordId =
          typeof rawPayload.fundingRecordId === 'string' && rawPayload.fundingRecordId.trim()
            ? rawPayload.fundingRecordId.trim()
            : undefined;
        const reconciliationRunId =
          typeof rawPayload.reconciliationRunId === 'string' && rawPayload.reconciliationRunId.trim()
            ? rawPayload.reconciliationRunId.trim()
            : undefined;

        if (fundingRecordId && !UUID_REGEX.test(fundingRecordId)) {
          res.status(400).json({ ok: false, code: 'VALIDATION_ERROR', message: 'fundingRecordId must be a valid UUID.' });
          return;
        }
        if (reconciliationRunId && !UUID_REGEX.test(reconciliationRunId)) {
          res.status(400).json({ ok: false, code: 'VALIDATION_ERROR', message: 'reconciliationRunId must be a valid UUID.' });
          return;
        }
        if (direction === 'credit' && !fundingRecordId && !reconciliationRunId) {
          res.status(400).json({
            ok: false,
            code: 'UNVERIFIED_INVENTORY_FUNDING',
            message:
              'Company inventory credit requests require either a confirmed fundingRecordId or a mismatch reconciliationRunId.',
          });
          return;
        }

        targetTable = 'company_inventory';
        targetId = cleanedAsset;
        normalizedPayload = {
          assetSymbol: cleanedAsset,
          direction,
          amount: scaledToFixed(roundScaled(amtScaled, 18), 18),
          ...(fundingRecordId ? { fundingRecordId } : {}),
          ...(reconciliationRunId ? { reconciliationRunId } : {}),
        };
      }

      try {
        const idemOutcome = await runInTx((client) =>
          executeWithIdempotency({
            client,
            scope: 'approval_request_create',
            actorId: actor.userId,
            idempotencyKey: cleanedIdem,
            payload: {
              requestType: cleanedType,
              reasonCode: cleanedReason,
              summary: cleanedSummary,
              payload: normalizedPayload,
            },
            conflictMessage: 'Idempotency key already used for a different approval request.',
            run: async () => {
              const existingRes = await client.query(
                `SELECT * FROM public.approval_requests WHERE idempotency_key = $1 LIMIT 1`,
                [cleanedIdem]
              );
              if (existingRes.rows.length > 0) {
                const ex = existingRes.rows[0];
                if (
                  ex.request_type === cleanedType &&
                  ex.requested_by === actor.userId &&
                  JSON.stringify(ex.payload) === JSON.stringify(normalizedPayload)
                ) {
                  return {
                    status: 200,
                    responseBody: {
                      ok: true,
                      data: {
                        id: String(ex.id),
                        requestType: String(ex.request_type),
                        targetTable: String(ex.target_table),
                        targetId: ex.target_id ? String(ex.target_id) : null,
                        payload: ex.payload,
                        reasonCode: String(ex.reason_code),
                        summary: String(ex.summary),
                        status: String(ex.status),
                        requestedBy: String(ex.requested_by),
                        approvedBy: ex.approved_by ? String(ex.approved_by) : null,
                        executedBy: ex.executed_by ? String(ex.executed_by) : null,
                        decisionNote: ex.decision_note ? String(ex.decision_note) : null,
                        idempotencyKey: String(ex.idempotency_key),
                        createdAt: toIso(ex.created_at),
                        idempotentReplay: true,
                      },
                    },
                  } as const;
                }
                return {
                  status: 409,
                  code: 'CONFLICT',
                  message: 'Idempotency key already used for a different approval request.',
                } as const;
              }

              if (cleanedType === 'manual_balance_adjustment') {
                const pRes = await client.query<{ account_status: AccountStatus }>(
                  `SELECT account_status FROM public.profiles WHERE id = $1 FOR KEY SHARE`,
                  [targetId]
                );
                if (!pRes.rows[0]) {
                  return { status: 404, code: 'NOT_FOUND', message: 'Customer account not found.' } as const;
                }
                if (pRes.rows[0].account_status === 'closed') {
                  return { status: 409, code: 'ACCOUNT_CLOSED', message: 'Cannot request adjustment for closed account.' } as const;
                }
              }

              const assetRes = await client.query<{ symbol: string }>(
                `SELECT symbol FROM public.assets WHERE UPPER(symbol) = $1 LIMIT 1`,
                [normalizedPayload.assetSymbol]
              );
              if (!assetRes.rows[0]) {
                return { status: 400, code: 'VALIDATION_ERROR', message: `Unknown asset ${normalizedPayload.assetSymbol}.` } as const;
              }

              const ins = await client.query(
                `INSERT INTO public.approval_requests (
                   request_type, target_table, target_id, payload, reason_code, summary,
                   status, requested_by, idempotency_key
                 ) VALUES ($1, $2, $3, $4::jsonb, $5, $6, 'PENDING_SECOND_APPROVAL', $7, $8)
                 RETURNING *`,
                [
                  cleanedType,
                  targetTable,
                  targetId,
                  JSON.stringify(normalizedPayload),
                  cleanedReason,
                  cleanedSummary,
                  actor.userId,
                  cleanedIdem,
                ]
              );

              await client.query(
                `INSERT INTO public.admin_audit_logs (
                   admin_user_id, admin_label, action, affected_user_id, record_type, record_id, details
                 ) VALUES ($1, $2, 'APPROVAL_REQUEST_CREATED', $3, 'approval_requests', $4, $5)`,
                [
                  actor.userId,
                  `${actor.fullName} (${actor.role})`,
                  cleanedType === 'manual_balance_adjustment' ? targetId : null,
                  ins.rows[0].id,
                  `Requested ${cleanedType} (${cleanedReason}): ${cleanedSummary}`,
                ]
              );

              const r = ins.rows[0];
              return {
                status: 201,
                responseBody: {
                  ok: true,
                  data: {
                    id: String(r.id),
                    requestType: String(r.request_type),
                    targetTable: String(r.target_table),
                    targetId: r.target_id ? String(r.target_id) : null,
                    payload: r.payload,
                    reasonCode: String(r.reason_code),
                    summary: String(r.summary),
                    status: String(r.status),
                    requestedBy: String(r.requested_by),
                    approvedBy: r.approved_by ? String(r.approved_by) : null,
                    executedBy: r.executed_by ? String(r.executed_by) : null,
                    decisionNote: r.decision_note ? String(r.decision_note) : null,
                    idempotencyKey: String(r.idempotency_key),
                    createdAt: toIso(r.created_at),
                    idempotentReplay: false,
                  },
                },
              } as const;
            },
          })
        );

        if (idemOutcome.kind === 'conflict') {
          res.status(idemOutcome.status).json({ ok: false, code: idemOutcome.code, message: idemOutcome.message });
          return;
        }
        if (idemOutcome.kind === 'replay') {
          res.status(idemOutcome.status).json(idemOutcome.body);
          return;
        }
        const outcome = idemOutcome.result;
        if ('code' in outcome) {
          res.status(outcome.status).json({ ok: false, code: outcome.code, message: outcome.message });
          return;
        }
        res.status(outcome.status).json(outcome.responseBody);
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
    '/admin/approvals/:id/decision',
    auth,
    requireAdmin,
    asyncHandler(async (req, res) => {
      const actor = req.auth!;
      const approvalId = req.params.id;
      if (!UUID_REGEX.test(approvalId)) {
        res.status(404).json({ ok: false, code: 'NOT_FOUND', message: 'Approval request not found.' });
        return;
      }
      const idem = extractIdempotencyKey(req);
      if (!idem || !idem.ok) {
        res.status(idem?.status ?? 400).json({
          ok: false,
          code: idem?.code ?? 'VALIDATION_ERROR',
          message: idem?.message ?? 'idempotencyKey (min 4 chars) is required.',
        });
        return;
      }

      const { decision, note } = req.body ?? {};
      if (decision !== 'APPROVED' && decision !== 'REJECTED' && decision !== 'CANCELLED') {
        res.status(400).json({
          ok: false,
          code: 'VALIDATION_ERROR',
          message: 'decision must be APPROVED, REJECTED, or CANCELLED.',
        });
        return;
      }
      const cleanNote = typeof note === 'string' && note.trim() ? note.trim() : null;

      try {
        const idemOutcome = await runInTx((client) =>
          executeWithIdempotency({
            client,
            scope: 'approval_request_decision',
            actorId: actor.userId,
            idempotencyKey: idem.key,
            payload: { approvalId, decision, note: cleanNote },
            conflictMessage: 'Idempotency key was already used for a different approval decision.',
            run: async () => {
              const curRes = await client.query(
                `SELECT * FROM public.approval_requests WHERE id = $1 FOR UPDATE`,
                [approvalId]
              );
              const cur = curRes.rows[0];
              if (!cur) {
                return { status: 404, code: 'NOT_FOUND', message: 'Approval request not found.' } as const;
              }

              const previous = {
                id: String(cur.id),
                requestType: String(cur.request_type) as ApprovalRequestType,
                targetTable: String(cur.target_table),
                targetId: cur.target_id ? String(cur.target_id) : null,
                payload: cur.payload,
                reasonCode: String(cur.reason_code),
                summary: String(cur.summary),
                requestedBy: String(cur.requested_by),
                idempotencyKey: String(cur.idempotency_key),
                status: String(cur.status) as ApprovalRequestStatus,
                approvedBy: cur.approved_by ? String(cur.approved_by) : null,
                rejectedBy: cur.rejected_by ? String(cur.rejected_by) : null,
                executedBy: cur.executed_by ? String(cur.executed_by) : null,
                cancelledBy: cur.cancelled_by ? String(cur.cancelled_by) : null,
                decisionNote: cur.decision_note ? String(cur.decision_note) : null,
              };

              const next = {
                ...previous,
                status: decision as ApprovalRequestStatus,
                approvedBy: decision === 'APPROVED' ? actor.userId : previous.approvedBy,
                rejectedBy: decision === 'REJECTED' ? actor.userId : previous.rejectedBy,
                cancelledBy: decision === 'CANCELLED' ? actor.userId : previous.cancelledBy,
                decisionNote: cleanNote ?? previous.decisionNote,
              };

              const check = validateApprovalRequestTransition({
                previous,
                next,
                actorUserId: actor.userId,
                actorRole: actor.role,
                actorAccountStatus: actor.accountStatus,
              });
              if (!check.allowed) {
                const status =
                  check.code === 'SELF_APPROVAL_FORBIDDEN_FOR_REQUEST_TYPE' ||
                  check.code === 'SELF_APPROVAL_REQUIRES_SUPER_ADMIN' ||
                  check.code === 'UNAUTHORIZED_ROLE' ||
                  check.code === 'ACTOR_SUSPENDED' ||
                  check.code === 'CANCELLATION_FORBIDDEN'
                    ? 403
                    : check.code === 'DECISION_NOTE_REQUIRED'
                      ? 400
                      : 409;
                return { status, code: check.code, message: check.reason } as const;
              }

              const upd = await client.query(
                `UPDATE public.approval_requests
                 SET status = $2,
                     approved_by = $3,
                     approved_at = CASE WHEN $2 = 'APPROVED' THEN NOW() ELSE approved_at END,
                     rejected_by = $4,
                     rejected_at = CASE WHEN $2 = 'REJECTED' THEN NOW() ELSE rejected_at END,
                     cancelled_by = $5,
                     cancelled_at = CASE WHEN $2 = 'CANCELLED' THEN NOW() ELSE cancelled_at END,
                     decision_note = $6
                 WHERE id = $1
                 RETURNING *`,
                [
                  approvalId,
                  next.status,
                  next.approvedBy,
                  next.rejectedBy,
                  next.cancelledBy,
                  next.decisionNote,
                ]
              );

              await client.query(
                `INSERT INTO public.admin_audit_logs (
                   admin_user_id, admin_label, action, record_type, record_id, details
                 ) VALUES ($1, $2, $3, 'approval_requests', $4, $5)`,
                [
                  actor.userId,
                  `${actor.fullName} (${actor.role})`,
                  `APPROVAL_REQUEST_${next.status}`,
                  approvalId,
                  `${next.status} ${previous.requestType} (${previous.reasonCode})${cleanNote ? `: ${cleanNote}` : ''}`,
                ]
              );

              const r = upd.rows[0];
              return {
                status: 200,
                responseBody: {
                  ok: true,
                  data: {
                    id: String(r.id),
                    requestType: String(r.request_type),
                    status: String(r.status),
                    requestedBy: String(r.requested_by),
                    approvedBy: r.approved_by ? String(r.approved_by) : null,
                    rejectedBy: r.rejected_by ? String(r.rejected_by) : null,
                    executedBy: r.executed_by ? String(r.executed_by) : null,
                    cancelledBy: r.cancelled_by ? String(r.cancelled_by) : null,
                    decisionNote: r.decision_note ? String(r.decision_note) : null,
                  },
                },
              } as const;
            },
          })
        );

        if (idemOutcome.kind === 'conflict') {
          res.status(idemOutcome.status).json({ ok: false, code: idemOutcome.code, message: idemOutcome.message });
          return;
        }
        if (idemOutcome.kind === 'replay') {
          res.status(idemOutcome.status).json(idemOutcome.body);
          return;
        }
        const outcome = idemOutcome.result;
        if ('code' in outcome) {
          res.status(outcome.status).json({ ok: false, code: outcome.code, message: outcome.message });
          return;
        }
        res.status(outcome.status).json(outcome.responseBody);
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

  router.get(
    '/admin/treasury/wallets',
    auth,
    requireAdmin,
    asyncHandler(async (_req, res) => {
      const rows = await runInTx(async (client) => {
        const q = await client.query(
          `SELECT id, asset_symbol, network_code, wallet_label, wallet_tier,
                  public_address, memo_or_tag, custody_provider_ref,
                  last_observed_balance::text AS last_observed_balance,
                  last_synced_at::text AS last_synced_at,
                  is_active, created_at::text AS created_at, updated_at::text AS updated_at
           FROM public.treasury_wallets
           ORDER BY created_at DESC
           LIMIT 100`
        );
        return q.rows.map((r) => ({
          id: String(r.id),
          assetSymbol: String(r.asset_symbol),
          networkCode: String(r.network_code),
          walletLabel: String(r.wallet_label),
          walletTier: String(r.wallet_tier),
          publicAddress: String(r.public_address),
          memoOrTag: r.memo_or_tag ? String(r.memo_or_tag) : null,
          custodyProviderRef: r.custody_provider_ref ? String(r.custody_provider_ref) : null,
          isActive: Boolean(r.is_active),
          createdAt: toIso(r.created_at),
          updatedAt: toIso(r.updated_at),
        }));
      });
      res.json({ ok: true, data: rows });
    })
  );

  router.post(
    '/admin/treasury/wallets',
    auth,
    requireAdmin,
    asyncHandler(async (req, res) => {
      const actor = req.auth!;
      const { assetSymbol, networkCode, walletLabel, walletTier, publicAddress, memoOrTag, custodyProviderRef } =
        req.body ?? {};
      const cleanedAsset = typeof assetSymbol === 'string' ? assetSymbol.trim().toUpperCase() : '';
      const cleanedNet = typeof networkCode === 'string' ? networkCode.trim().toUpperCase() : '';
      const cleanedLabel = typeof walletLabel === 'string' ? walletLabel.trim() : '';
      const cleanedTier =
        walletTier === 'hot' || walletTier === 'warm' || walletTier === 'cold' || walletTier === 'settlement'
          ? walletTier
          : null;
      const cleanedAddr = typeof publicAddress === 'string' ? publicAddress.trim() : '';
      const cleanedMemo = typeof memoOrTag === 'string' && memoOrTag.trim() ? memoOrTag.trim() : null;
      const cleanedRef = typeof custodyProviderRef === 'string' && custodyProviderRef.trim() ? custodyProviderRef.trim() : null;

      if (!cleanedAsset || !cleanedNet || !cleanedLabel || !cleanedTier || !cleanedAddr) {
        res.status(400).json({
          ok: false,
          code: 'VALIDATION_ERROR',
          message: 'assetSymbol, networkCode, walletLabel, walletTier, and publicAddress are required.',
        });
        return;
      }

      try {
        const outcome = await runInTx(async (client) => {
          const netRes = await client.query<{
            code: string;
            asset_symbol: string;
            address_regex: string;
            memo_required: boolean;
          }>(
            `SELECT code, asset_symbol, address_regex, memo_required
             FROM public.networks
             WHERE UPPER(code) = $1
             LIMIT 1`,
            [cleanedNet]
          );
          const net = netRes.rows[0];
          if (!net || net.asset_symbol !== cleanedAsset) {
            return {
              status: 400,
              code: 'VALIDATION_ERROR',
              message: `Network ${cleanedNet} is not configured for ${cleanedAsset}.`,
            } as const;
          }
          if (net.memo_required && !cleanedMemo) {
            return {
              status: 400,
              code: 'VALIDATION_ERROR',
              message: `Memo/tag is required for ${net.code} treasury wallets.`,
            } as const;
          }
          if (net.address_regex) {
            const rx = new RegExp(net.address_regex);
            if (!rx.test(cleanedAddr)) {
              return {
                status: 400,
                code: 'VALIDATION_ERROR',
                message: `Address does not match ${net.code} format.`,
              } as const;
            }
          }

          const ins = await client.query(
            `INSERT INTO public.treasury_wallets (
               asset_symbol, network_code, wallet_label, wallet_tier, public_address, memo_or_tag, custody_provider_ref
             ) VALUES ($1, $2, $3, $4, $5, $6, $7)
             RETURNING *`,
            [cleanedAsset, net.code, cleanedLabel, cleanedTier, cleanedAddr, cleanedMemo, cleanedRef]
          );

          await client.query(
            `INSERT INTO public.admin_audit_logs (
               admin_user_id, admin_label, action, record_type, record_id, details
             ) VALUES ($1, $2, 'TREASURY_WALLET_REGISTERED', 'treasury_wallets', $3, $4)`,
            [
              actor.userId,
              `${actor.fullName} (${actor.role})`,
              ins.rows[0].id,
              `Registered ${cleanedTier} treasury wallet ${cleanedLabel} (${cleanedAsset} on ${net.code}).`,
            ]
          );

          return { status: 201, row: ins.rows[0] } as const;
        });

        if ('code' in outcome) {
          res.status(outcome.status).json({ ok: false, code: outcome.code, message: outcome.message });
          return;
        }
        const r = outcome.row;
        res.status(201).json({
          ok: true,
          data: {
            id: String(r.id),
            assetSymbol: String(r.asset_symbol),
            networkCode: String(r.network_code),
            walletLabel: String(r.wallet_label),
            walletTier: String(r.wallet_tier),
            publicAddress: String(r.public_address),
            memoOrTag: r.memo_or_tag ? String(r.memo_or_tag) : null,
            custodyProviderRef: r.custody_provider_ref ? String(r.custody_provider_ref) : null,
            isActive: Boolean(r.is_active),
          },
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

  router.get(
    '/admin/treasury/funding',
    auth,
    requireAdmin,
    asyncHandler(async (_req, res) => {
      const rows = await runInTx(async (client) => {
        const q = await client.query(
          `SELECT id, treasury_wallet_id, asset_symbol, network_code, direction,
                  amount::text AS amount, tx_hash, status, requested_by, approved_by,
                  approved_at::text AS approved_at, confirmed_by, confirmed_at::text AS confirmed_at,
                  rejected_by, rejected_at::text AS rejected_at, decision_note, note,
                  idempotency_key, created_at::text AS created_at, updated_at::text AS updated_at
           FROM public.treasury_funding_records
           ORDER BY created_at DESC
           LIMIT 200`
        );
        return q.rows.map((r) => ({
          id: String(r.id),
          treasuryWalletId: String(r.treasury_wallet_id),
          assetSymbol: String(r.asset_symbol),
          networkCode: String(r.network_code),
          direction: String(r.direction),
          amount: Number(r.amount),
          txHash: r.tx_hash ? String(r.tx_hash) : null,
          status: String(r.status) as TreasuryFundingStatus,
          requestedBy: String(r.requested_by),
          approvedBy: r.approved_by ? String(r.approved_by) : null,
          confirmedBy: r.confirmed_by ? String(r.confirmed_by) : null,
          rejectedBy: r.rejected_by ? String(r.rejected_by) : null,
          decisionNote: r.decision_note ? String(r.decision_note) : null,
          note: String(r.note),
          idempotencyKey: String(r.idempotency_key),
          createdAt: toIso(r.created_at),
          updatedAt: toIso(r.updated_at),
        }));
      });
      res.json({ ok: true, data: rows });
    })
  );

  router.post(
    '/admin/treasury/funding',
    auth,
    requireAdmin,
    asyncHandler(async (req, res) => {
      const actor = req.auth!;
      const idem = extractIdempotencyKey(req);
      if (!idem || !idem.ok) {
        res.status(idem?.status ?? 400).json({
          ok: false,
          code: idem?.code ?? 'VALIDATION_ERROR',
          message: idem?.message ?? 'idempotencyKey (min 4 chars) is required.',
        });
        return;
      }

      const { treasuryWalletId, direction, amount, txHash, note } = req.body ?? {};
      const cleanedWalletId = typeof treasuryWalletId === 'string' ? treasuryWalletId.trim() : '';
      const cleanedDir =
        direction === 'fund_inventory' || direction === 'withdraw_to_cold' || direction === 'rebalance'
          ? direction
          : null;
      const cleanedTxHash = typeof txHash === 'string' && txHash.trim() ? txHash.trim() : null;
      const cleanedNote = typeof note === 'string' ? note.trim() : '';
      const cleanedIdem = idem.key;

      if (!UUID_REGEX.test(cleanedWalletId) || !cleanedDir || cleanedNote.length < 4) {
        res.status(400).json({
          ok: false,
          code: 'VALIDATION_ERROR',
          message: 'Valid treasuryWalletId, direction, and note (min 4 chars) are required.',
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

      const roundedAmountStr = scaledToFixed(roundScaled(amountScaled, 18), 18);

      try {
        const idemOutcome = await runInTx((client) =>
          executeWithIdempotency({
            client,
            scope: 'treasury_funding_create',
            actorId: actor.userId,
            idempotencyKey: cleanedIdem,
            payload: {
              treasuryWalletId: cleanedWalletId,
              direction: cleanedDir,
              amount: roundedAmountStr,
              txHash: cleanedTxHash,
              note: cleanedNote,
            },
            conflictMessage: 'Idempotency key already used for a different treasury funding request.',
            run: async () => {
              const exRes = await client.query(
                `SELECT * FROM public.treasury_funding_records WHERE idempotency_key = $1 LIMIT 1`,
                [cleanedIdem]
              );
              if (exRes.rows.length > 0) {
                const ex = exRes.rows[0];
                if (
                  ex.treasury_wallet_id === cleanedWalletId &&
                  ex.direction === cleanedDir &&
                  parseToScaled(ex.amount) === roundScaled(amountScaled, 18)
                ) {
                  return {
                    status: 200,
                    responseBody: {
                      ok: true,
                      data: {
                        id: String(ex.id),
                        treasuryWalletId: String(ex.treasury_wallet_id),
                        assetSymbol: String(ex.asset_symbol),
                        networkCode: String(ex.network_code),
                        direction: String(ex.direction),
                        amount: Number(ex.amount),
                        txHash: ex.tx_hash ? String(ex.tx_hash) : null,
                        status: String(ex.status),
                        requestedBy: String(ex.requested_by),
                        note: String(ex.note),
                        idempotencyKey: String(ex.idempotency_key),
                        idempotentReplay: true,
                      },
                    },
                  } as const;
                }
                return {
                  status: 409,
                  code: 'CONFLICT',
                  message: 'Idempotency key already used for a different treasury funding request.',
                } as const;
              }

              const walRes = await client.query<{
                id: string;
                asset_symbol: string;
                network_code: string;
                is_active: boolean;
              }>(
                `SELECT id, asset_symbol, network_code, is_active
                 FROM public.treasury_wallets
                 WHERE id = $1
                 LIMIT 1`,
                [cleanedWalletId]
              );
              const wal = walRes.rows[0];
              if (!wal || !wal.is_active) {
                return { status: 400, code: 'VALIDATION_ERROR', message: 'Active treasury wallet not found.' } as const;
              }

              const ins = await client.query(
                `INSERT INTO public.treasury_funding_records (
                   treasury_wallet_id, asset_symbol, network_code, direction, amount, tx_hash,
                   status, requested_by, note, idempotency_key
                 ) VALUES ($1, $2, $3, $4, $5, $6, 'PENDING_APPROVAL', $7, $8, $9)
                 RETURNING *`,
                [
                  wal.id,
                  wal.asset_symbol,
                  wal.network_code,
                  cleanedDir,
                  roundedAmountStr,
                  cleanedTxHash,
                  actor.userId,
                  cleanedNote,
                  cleanedIdem,
                ]
              );

              await client.query(
                `INSERT INTO public.admin_audit_logs (
                   admin_user_id, admin_label, action, record_type, record_id, details
                 ) VALUES ($1, $2, 'TREASURY_FUNDING_REQUESTED', 'treasury_funding_records', $3, $4)`,
                [
                  actor.userId,
                  `${actor.fullName} (${actor.role})`,
                  ins.rows[0].id,
                  `Requested ${cleanedDir} ${scaledToFixed(roundScaled(amountScaled, 8), 8)} ${wal.asset_symbol} (${wal.network_code}).`,
                ]
              );

              const r = ins.rows[0];
              return {
                status: 201,
                responseBody: {
                  ok: true,
                  data: {
                    id: String(r.id),
                    treasuryWalletId: String(r.treasury_wallet_id),
                    assetSymbol: String(r.asset_symbol),
                    networkCode: String(r.network_code),
                    direction: String(r.direction),
                    amount: Number(r.amount),
                    txHash: r.tx_hash ? String(r.tx_hash) : null,
                    status: String(r.status),
                    requestedBy: String(r.requested_by),
                    note: String(r.note),
                    idempotencyKey: String(r.idempotency_key),
                    idempotentReplay: false,
                  },
                },
              } as const;
            },
          })
        );

        if (idemOutcome.kind === 'conflict') {
          res.status(idemOutcome.status).json({ ok: false, code: idemOutcome.code, message: idemOutcome.message });
          return;
        }
        if (idemOutcome.kind === 'replay') {
          res.status(idemOutcome.status).json(idemOutcome.body);
          return;
        }
        const outcome = idemOutcome.result;
        if ('code' in outcome) {
          res.status(outcome.status).json({ ok: false, code: outcome.code, message: outcome.message });
          return;
        }
        res.status(outcome.status).json(outcome.responseBody);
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
    '/admin/treasury/funding/:id/decision',
    auth,
    requireAdmin,
    asyncHandler(async (req, res) => {
      const actor = req.auth!;
      const fundingId = req.params.id;
      if (!UUID_REGEX.test(fundingId)) {
        res.status(404).json({ ok: false, code: 'NOT_FOUND', message: 'Treasury funding record not found.' });
        return;
      }
      const idem = extractIdempotencyKey(req);
      if (!idem || !idem.ok) {
        res.status(idem?.status ?? 400).json({
          ok: false,
          code: idem?.code ?? 'VALIDATION_ERROR',
          message: idem?.message ?? 'idempotencyKey (min 4 chars) is required.',
        });
        return;
      }

      const { decision, note, txHash } = req.body ?? {};
      if (decision !== 'APPROVED' && decision !== 'CONFIRMED' && decision !== 'REJECTED') {
        res.status(400).json({
          ok: false,
          code: 'VALIDATION_ERROR',
          message: 'decision must be APPROVED, CONFIRMED, or REJECTED.',
        });
        return;
      }
      const cleanNote = typeof note === 'string' && note.trim() ? note.trim() : null;
      const cleanTxHash = typeof txHash === 'string' && txHash.trim() ? txHash.trim() : null;

      try {
        const idemOutcome = await runInTx((client) =>
          executeWithIdempotency({
            client,
            scope: 'treasury_funding_decision',
            actorId: actor.userId,
            idempotencyKey: idem.key,
            payload: { fundingId, decision, note: cleanNote, txHash: cleanTxHash },
            conflictMessage: 'Idempotency key already used for a different treasury funding decision.',
            run: async () => {
              const curRes = await client.query(
                `SELECT * FROM public.treasury_funding_records WHERE id = $1 FOR UPDATE`,
                [fundingId]
              );
              const cur = curRes.rows[0];
              if (!cur) {
                return { status: 404, code: 'NOT_FOUND', message: 'Treasury funding record not found.' } as const;
              }

              const previous = {
                id: String(cur.id),
                treasuryWalletId: String(cur.treasury_wallet_id),
                assetSymbol: String(cur.asset_symbol),
                networkCode: String(cur.network_code),
                direction: String(cur.direction),
                amount: String(cur.amount),
                requestedBy: String(cur.requested_by),
                note: String(cur.note),
                idempotencyKey: String(cur.idempotency_key),
                status: String(cur.status) as TreasuryFundingStatus,
                approvedBy: cur.approved_by ? String(cur.approved_by) : null,
                rejectedBy: cur.rejected_by ? String(cur.rejected_by) : null,
                confirmedBy: cur.confirmed_by ? String(cur.confirmed_by) : null,
                decisionNote: cur.decision_note ? String(cur.decision_note) : null,
              };

              const resolvedTxHash = cleanTxHash ?? (cur.tx_hash ? String(cur.tx_hash) : null);
              if (decision === 'CONFIRMED' && (!resolvedTxHash || resolvedTxHash.length < 10)) {
                return {
                  status: 400,
                  code: 'TX_HASH_REQUIRED',
                  message: 'A verified settlement/blockchain transaction hash (min 10 chars) is required to confirm treasury funding.',
                } as const;
              }

              const next = {
                ...previous,
                status: decision as TreasuryFundingStatus,
                approvedBy: decision === 'APPROVED' ? actor.userId : previous.approvedBy,
                rejectedBy: decision === 'REJECTED' ? actor.userId : previous.rejectedBy,
                confirmedBy: decision === 'CONFIRMED' ? actor.userId : previous.confirmedBy,
                decisionNote: decision === 'CONFIRMED' ? previous.decisionNote : (cleanNote ?? previous.decisionNote),
              };

              const check = validateTreasuryFundingTransition({
                previous,
                next,
                actorUserId: actor.userId,
                actorRole: actor.role,
                actorAccountStatus: actor.accountStatus,
              });
              if (!check.allowed) {
                const status =
                  check.code === 'SELF_APPROVAL_REQUIRES_SUPER_ADMIN' ||
                  check.code === 'SELF_APPROVAL_FORBIDDEN_FOR_REQUEST_TYPE' ||
                  check.code === 'UNAUTHORIZED_ROLE' ||
                  check.code === 'ACTOR_SUSPENDED'
                    ? 403
                    : check.code === 'DECISION_NOTE_REQUIRED'
                      ? 400
                      : 409;
                return { status, code: check.code, message: check.reason } as const;
              }

              const upd = await client.query(
                `UPDATE public.treasury_funding_records
                 SET status = $2,
                     approved_by = $3,
                     approved_at = CASE WHEN $2 = 'APPROVED' THEN NOW() ELSE approved_at END,
                     confirmed_by = $4,
                     confirmed_at = CASE WHEN $2 = 'CONFIRMED' THEN NOW() ELSE confirmed_at END,
                     rejected_by = $5,
                     rejected_at = CASE WHEN $2 = 'REJECTED' THEN NOW() ELSE rejected_at END,
                     decision_note = $6,
                     tx_hash = $7
                 WHERE id = $1
                 RETURNING *`,
                [
                  fundingId,
                  next.status,
                  next.approvedBy,
                  next.confirmedBy,
                  next.rejectedBy,
                  next.decisionNote,
                  resolvedTxHash,
                ]
              );

              await client.query(
                `INSERT INTO public.admin_audit_logs (
                   admin_user_id, admin_label, action, record_type, record_id, details
                 ) VALUES ($1, $2, $3, 'treasury_funding_records', $4, $5)`,
                [
                  actor.userId,
                  `${actor.fullName} (${actor.role})`,
                  `TREASURY_FUNDING_${next.status}`,
                  fundingId,
                  `${next.status} treasury funding ${previous.assetSymbol} ${previous.amount}${resolvedTxHash ? ` (tx ${resolvedTxHash})` : ''}.`,
                ]
              );

              const r = upd.rows[0];
              return {
                status: 200,
                responseBody: {
                  ok: true,
                  data: {
                    id: String(r.id),
                    status: String(r.status),
                    assetSymbol: String(r.asset_symbol),
                    amount: Number(r.amount),
                    txHash: r.tx_hash ? String(r.tx_hash) : null,
                    approvedBy: r.approved_by ? String(r.approved_by) : null,
                    confirmedBy: r.confirmed_by ? String(r.confirmed_by) : null,
                    rejectedBy: r.rejected_by ? String(r.rejected_by) : null,
                    decisionNote: r.decision_note ? String(r.decision_note) : null,
                  },
                },
              } as const;
            },
          })
        );

        if (idemOutcome.kind === 'conflict') {
          res.status(idemOutcome.status).json({ ok: false, code: idemOutcome.code, message: idemOutcome.message });
          return;
        }
        if (idemOutcome.kind === 'replay') {
          res.status(idemOutcome.status).json(idemOutcome.body);
          return;
        }
        const outcome = idemOutcome.result;
        if ('code' in outcome) {
          res.status(outcome.status).json({ ok: false, code: outcome.code, message: outcome.message });
          return;
        }
        res.status(outcome.status).json(outcome.responseBody);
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
    '/admin/adjustments',
    auth,
    requireAdmin,
    asyncHandler(async (req, res) => {
      const actor = req.auth!;
      const idem = extractIdempotencyKey(req);
      if (!idem || !idem.ok) {
        res.status(idem?.status ?? 400).json({
          ok: false,
          code: idem?.code ?? 'VALIDATION_ERROR',
          message: idem?.message ?? 'idempotencyKey (min 4 chars) is required to prevent duplicate adjustments.',
        });
        return;
      }

      const {
        userId,
        assetSymbol,
        direction,
        amount,
        reasonCode,
        note,
        reversalOfTxId,
      } = req.body ?? {};
      const cleanedUserId = typeof userId === 'string' ? userId.trim() : '';
      const cleanedAsset = typeof assetSymbol === 'string' ? assetSymbol.trim().toUpperCase() : '';
      const cleanedReason = typeof reasonCode === 'string' ? reasonCode.trim() : '';
      const cleanedNote = typeof note === 'string' ? note.trim() : '';
      const cleanedIdempotency = idem.key;
      const bodyReversalId = typeof reversalOfTxId === 'string' && reversalOfTxId.trim() ? reversalOfTxId.trim() : '';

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
      if (bodyReversalId && !UUID_REGEX.test(bodyReversalId)) {
        res.status(400).json({ ok: false, code: 'VALIDATION_ERROR', message: 'reversalOfTxId must be a valid UUID.' });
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
      const roundedDelta = roundScaled(amountScaled, 18);
      const roundedAmountStr = scaledToFixed(roundedDelta, 18);

      try {
        const idemOutcome = await runInTx((client) =>
          executeWithIdempotency({
            client,
            scope: 'admin_adjustment',
            actorId: actor.userId,
            idempotencyKey: cleanedIdempotency,
            payload: {
              userId: cleanedUserId,
              assetSymbol: cleanedAsset,
              direction,
              amount: roundedAmountStr,
              reasonCode: cleanedReason,
              note: cleanedNote,
              ...(bodyReversalId ? { reversalOfTxId: bodyReversalId } : {}),
            },
            conflictMessage: 'Idempotency key was already used with different adjustment parameters.',
            run: async () => {
              await client.query('SELECT public.acquire_user_account_lock($1)', [cleanedUserId]);

              const existingTxRes = await client.query(
                `SELECT id, user_id, type, reference_id, idempotency_key, source_account,
                        reason_code, reversal_of_tx_id, summary, created_at::text AS created_at
                 FROM public.ledger_transactions
                 WHERE idempotency_key = $1
                 LIMIT 1`,
                [cleanedIdempotency]
              );
              if (existingTxRes.rows.length > 0) {
                const existingTx = existingTxRes.rows[0];
                if (existingTx.user_id !== cleanedUserId) {
                  return {
                    status: 409,
                    code: 'CONFLICT',
                    message: 'Idempotency key belongs to another customer adjustment.',
                  } as const;
                }
                const existingEntryRes = await client.query(
                  `SELECT id, transaction_id, user_id, asset_symbol, bucket,
                          delta_amount::text AS delta_amount, balance_after::text AS balance_after,
                          entry_role, created_at::text AS created_at
                   FROM public.ledger_entries
                   WHERE transaction_id = $1
                   LIMIT 1`,
                  [existingTx.id]
                );
                const existingEntry = existingEntryRes.rows[0];
                const expectedSignedDelta = direction === 'credit' ? roundedDelta : -roundedDelta;
                if (
                  existingEntry &&
                  String(existingEntry.asset_symbol).toUpperCase() === cleanedAsset &&
                  parseToScaled(existingEntry.delta_amount) === expectedSignedDelta
                ) {
                  return {
                    status: 200,
                    responseBody: {
                      ok: true,
                      message: 'Idempotent replay: ledger adjustment already recorded.',
                      data: {
                        idempotentReplay: true,
                        transaction: mapLedgerTxRow(existingTx),
                        entry: mapLedgerEntryRow(existingEntry),
                        availableAfter: Number(existingEntry.balance_after),
                      },
                    },
                  } as const;
                }
                return {
                  status: 409,
                  code: 'CONFLICT',
                  message: 'Idempotency key was already used with different adjustment parameters.',
                } as const;
              }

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

              let resolvedTxType: 'adjustment' | 'reversal' = 'adjustment';
              let resolvedSourceAccount =
                direction === 'credit' ? 'company_inventory_desk' : 'customer_wallet';
              let resolvedReversalOfTxId: string | null = null;

              if (bodyReversalId) {
                const origRes = await client.query<{
                  id: string;
                  type: string;
                  asset_symbol: string;
                  delta_amount: string;
                }>(
                  `SELECT lt.id, lt.type, le.asset_symbol, le.delta_amount::text AS delta_amount
                   FROM public.ledger_transactions lt
                   JOIN public.ledger_entries le ON le.transaction_id = lt.id
                   WHERE lt.id = $1 AND lt.user_id = $2 AND le.asset_symbol = $3
                   LIMIT 1`,
                  [bodyReversalId, cleanedUserId, assetRow.symbol]
                );
                const orig = origRes.rows[0];
                if (!orig) {
                  return {
                    status: 400,
                    code: 'INVALID_REVERSAL',
                    message: 'Referenced reversalOfTxId was not found for this customer and asset.',
                  } as const;
                }
                if (orig.type === 'reversal') {
                  return {
                    status: 409,
                    code: 'INVALID_REVERSAL',
                    message: 'Cannot post a reversal referencing another reversal transaction.',
                  } as const;
                }
                const origDeltaScaled = parseToScaled(orig.delta_amount);
                if (direction === 'credit') {
                  if (origDeltaScaled >= 0n || -origDeltaScaled < roundedDelta) {
                    return {
                      status: 400,
                      code: 'INVALID_REVERSAL',
                      message:
                        'Credit reversal must reference a prior customer debit transaction of at least the reversal amount.',
                    } as const;
                  }
                } else if (origDeltaScaled <= 0n || origDeltaScaled < roundedDelta) {
                  return {
                    status: 400,
                    code: 'INVALID_REVERSAL',
                    message:
                      'Debit reversal must reference an earlier customer credit of at least the debit amount.',
                  } as const;
                }
                const priorRev = await client.query(
                  `SELECT id FROM public.ledger_transactions WHERE reversal_of_tx_id = $1 LIMIT 1`,
                  [bodyReversalId]
                );
                if (priorRev.rows.length > 0) {
                  return {
                    status: 409,
                    code: 'ALREADY_REVERSED',
                    message: 'Referenced transaction has already been reversed.',
                  } as const;
                }
                resolvedTxType = 'reversal';
                resolvedReversalOfTxId = bodyReversalId;
                resolvedSourceAccount =
                  direction === 'credit' ? 'company_inventory_desk' : 'reversal_of_tx';
              }

              // Every customer balance credit MUST verify & atomically debit available company inventory
              if (direction === 'credit') {
                const invRes = await client.query<{
                  id: string;
                  available_amount: string;
                  trading_enabled: boolean;
                }>(
                  `SELECT id, available_amount::text AS available_amount, trading_enabled
                   FROM public.company_inventory
                   WHERE asset_symbol = $1
                   FOR UPDATE`,
                  [assetRow.symbol]
                );
                const inv = invRes.rows[0];
                const invAvailBefore = parseToScaled(inv?.available_amount ?? '0');
                if (!inv || !inv.trading_enabled || invAvailBefore < roundedDelta) {
                  return {
                    status: 409,
                    code: 'INSUFFICIENT_COMPANY_INVENTORY',
                    message: `Insufficient company inventory for ${assetRow.symbol}. Available inventory is ${scaledToFixed(invAvailBefore, 8)} ${assetRow.symbol}.`,
                  } as const;
                }
                const invAvailAfter = subScaled(invAvailBefore, roundedDelta);
                const invAvailAfterStr = scaledToFixed(invAvailAfter, 18);
                await client.query(
                  `UPDATE public.company_inventory SET available_amount = $2, updated_at = NOW() WHERE asset_symbol = $1`,
                  [assetRow.symbol, invAvailAfterStr]
                );
                await client.query(
                  `INSERT INTO public.inventory_movements (
                     asset_symbol, movement_type, bucket, delta_amount, balance_after,
                     idempotency_key, summary, created_by
                   ) VALUES ($1, 'trade_debit', 'available', $2, $3, $4, $5, $6)`,
                  [
                    assetRow.symbol,
                    scaledToFixed(-roundedDelta, 18),
                    invAvailAfterStr,
                    `adj-inv-${cleanedIdempotency}`,
                    `Customer ledger credit offset (${cleanedReason}, key ${cleanedIdempotency}): ${cleanedNote}`,
                    actor.userId,
                  ]
                );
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

              const referenceId = resolvedReversalOfTxId ?? crypto.randomUUID();
              const summary = `Admin ${direction} of ${scaledToFixed(roundedDelta, 8)} ${assetRow.symbol} (${cleanedReason}, source ${resolvedSourceAccount}): ${cleanedNote}`;

              const txRes = await client.query(
                `INSERT INTO public.ledger_transactions (
                   user_id, type, reference_id, idempotency_key, source_account, reason_code, reversal_of_tx_id, summary
                 ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
                 RETURNING id, user_id, type, reference_id, idempotency_key, source_account,
                           reason_code, reversal_of_tx_id, summary, created_at::text AS created_at`,
                [
                  cleanedUserId,
                  resolvedTxType,
                  referenceId,
                  cleanedIdempotency,
                  resolvedSourceAccount,
                  cleanedReason,
                  resolvedReversalOfTxId,
                  summary,
                ]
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
                pushUserId: cleanedUserId,
                pushDirection: direction,
                responseBody: {
                  ok: true,
                  message: 'Ledger adjustment posted and audited.',
                  data: {
                    idempotentReplay: false,
                    transaction: txRow,
                    entry: entryRow,
                    availableAfter: Number(nextAvailStr),
                  },
                },
              } as const;
            },
          })
        );

        if (idemOutcome.kind === 'conflict') {
          res.status(idemOutcome.status).json({ ok: false, code: idemOutcome.code, message: idemOutcome.message });
          return;
        }
        if (idemOutcome.kind === 'replay') {
          res.status(idemOutcome.status).json(idemOutcome.body);
          return;
        }
        const outcome = idemOutcome.result;
        if ('code' in outcome) {
          res.status(outcome.status).json({ ok: false, code: outcome.code, message: outcome.message });
          return;
        }
        if ('pushUserId' in outcome && outcome.pushUserId) {
          dispatchPushPostCommit(
            outcome.pushUserId,
            {
              title: 'Account Balance Updated',
              body:
                outcome.pushDirection === 'credit'
                  ? 'A credit adjustment was posted to your account.'
                  : 'A balance adjustment was posted to your account.',
              url: '/wallet',
            },
            options?.sendPushFn
          );
        }
        res.status(outcome.status).json(outcome.responseBody);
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
      const idem = extractIdempotencyKey(req);
      if (!idem || !idem.ok) {
        res.status(idem?.status ?? 400).json({
          ok: false,
          code: idem?.code ?? 'VALIDATION_ERROR',
          message: idem?.message ?? 'idempotencyKey (min 4 chars) is required for inventory operations.',
        });
        return;
      }

      const {
        assetSymbol,
        direction,
        amount,
        note,
        tradingEnabled,
        minThreshold,
        approvalRequestId,
        fundingRecordId,
        reconciliationRunId,
      } = req.body ?? {};
      const cleanedAsset = typeof assetSymbol === 'string' ? assetSymbol.trim().toUpperCase() : '';
      const cleanedNote = typeof note === 'string' ? note.trim() : '';
      const cleanedIdempotency = idem.key;
      const cleanedApprovalId = typeof approvalRequestId === 'string' ? approvalRequestId.trim() : '';
      const bodyFundingId = typeof fundingRecordId === 'string' && fundingRecordId.trim() ? fundingRecordId.trim() : '';
      const bodyReconId =
        typeof reconciliationRunId === 'string' && reconciliationRunId.trim() ? reconciliationRunId.trim() : '';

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
      let roundedDelta = 0n;
      if (direction !== 'config_only') {
        if (!UUID_REGEX.test(cleanedApprovalId)) {
          res.status(403).json({
            ok: false,
            code: 'APPROVAL_REQUIRED',
            message:
              'Company inventory balance adjustments require a maker-checker approved approvalRequestId.',
          });
          return;
        }
        if (bodyFundingId && !UUID_REGEX.test(bodyFundingId)) {
          res.status(400).json({ ok: false, code: 'VALIDATION_ERROR', message: 'fundingRecordId must be a valid UUID.' });
          return;
        }
        if (bodyReconId && !UUID_REGEX.test(bodyReconId)) {
          res.status(400).json({
            ok: false,
            code: 'VALIDATION_ERROR',
            message: 'reconciliationRunId must be a valid UUID.',
          });
          return;
        }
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
        roundedDelta = roundScaled(amountScaled, 18);
      }

      try {
        const idemOutcome = await runInTx((client) =>
          executeWithIdempotency({
            client,
            scope: 'admin_inventory_adjust',
            actorId: actor.userId,
            idempotencyKey: cleanedIdempotency,
            payload: {
              assetSymbol: cleanedAsset,
              direction,
              note: cleanedNote,
              ...(direction !== 'config_only'
                ? {
                    amount: scaledToFixed(roundedDelta, 18),
                    approvalRequestId: cleanedApprovalId,
                    ...(bodyFundingId ? { fundingRecordId: bodyFundingId } : {}),
                    ...(bodyReconId ? { reconciliationRunId: bodyReconId } : {}),
                  }
                : {}),
              ...(typeof tradingEnabled === 'boolean' ? { tradingEnabled } : {}),
              ...(minThreshold !== undefined && minThreshold !== null
                ? { minThreshold: Number(minThreshold) }
                : {}),
            },
            conflictMessage: 'Idempotency key already used for a different inventory adjustment.',
            run: async () => {
              const assetRes = await client.query<{ symbol: string }>(
                `SELECT symbol FROM public.assets WHERE UPPER(symbol) = $1 LIMIT 1`,
                [cleanedAsset]
              );
              const assetRow = assetRes.rows[0];
              if (!assetRow) {
                return { status: 400, code: 'VALIDATION_ERROR', message: `Unknown asset ${cleanedAsset}.` } as const;
              }

              if (direction !== 'config_only') {
                const existingMovRes = await client.query<{
                  id: string;
                  asset_symbol: string;
                  delta_amount: string;
                }>(
                  `SELECT id, asset_symbol, delta_amount::text AS delta_amount
                   FROM public.inventory_movements
                   WHERE idempotency_key = $1
                   LIMIT 1`,
                  [cleanedIdempotency]
                );
                if (existingMovRes.rows.length > 0) {
                  const exMov = existingMovRes.rows[0];
                  const expectedSigned = direction === 'credit' ? roundedDelta : -roundedDelta;
                  if (
                    exMov.asset_symbol === assetRow.symbol &&
                    parseToScaled(exMov.delta_amount) === expectedSigned
                  ) {
                    const curInvRes = await client.query(
                      `SELECT * FROM public.company_inventory WHERE asset_symbol = $1 LIMIT 1`,
                      [assetRow.symbol]
                    );
                    return {
                      status: 200,
                      responseBody: {
                        ok: true,
                        message: 'Idempotent replay: inventory movement already recorded.',
                        data: { ...mapInventoryRow(curInvRes.rows[0]), idempotentReplay: true },
                      },
                    } as const;
                  }
                  return {
                    status: 409,
                    code: 'CONFLICT',
                    message: 'Idempotency key already used for a different inventory movement.',
                  } as const;
                }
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

              let treasuryWalletId: string | null = null;
              let fundingRecordIdResolved: string | null = null;
              let blockchainTxHash: string | null = null;
              let movementType: 'funding_credit' | 'reconciliation_adjustment' = 'reconciliation_adjustment';

              if (direction !== 'config_only') {
                const appRes = await client.query(
                  `SELECT * FROM public.approval_requests WHERE id = $1 FOR UPDATE`,
                  [cleanedApprovalId]
                );
                const appRow = appRes.rows[0];
                if (!appRow) {
                  return { status: 404, code: 'APPROVAL_REQUEST_NOT_FOUND', message: 'Approval request not found.' } as const;
                }
                if (appRow.request_type !== 'inventory_adjustment' || appRow.target_table !== 'company_inventory') {
                  return {
                    status: 400,
                    code: 'APPROVAL_TYPE_MISMATCH',
                    message: 'Referenced approval request is not for inventory_adjustment.',
                  } as const;
                }
                if (appRow.status === 'EXECUTED') {
                  return {
                    status: 409,
                    code: 'APPROVAL_ALREADY_EXECUTED',
                    message: 'Inventory approval request has already been executed.',
                  } as const;
                }
                if (appRow.status !== 'APPROVED') {
                  return {
                    status: 409,
                    code: 'APPROVAL_REQUIRED',
                    message: `Approval request is ${appRow.status}; second-admin approval is required before execution.`,
                  } as const;
                }

                const appPayload = (appRow.payload ?? {}) as Record<string, unknown>;
                const approvedAmountScaled =
                  appPayload.amount !== undefined && appPayload.amount !== null
                    ? roundScaled(parseToScaled(appPayload.amount as string | number), 18)
                    : -1n;
                if (
                  String(appPayload.assetSymbol ?? '').toUpperCase() !== assetRow.symbol ||
                  appPayload.direction !== direction ||
                  approvedAmountScaled !== roundedDelta
                ) {
                  return {
                    status: 409,
                    code: 'APPROVAL_PAYLOAD_MISMATCH',
                    message: 'Inventory adjustment parameters do not match the approved maker-checker request.',
                  } as const;
                }

                const prevApproval = {
                  id: String(appRow.id),
                  requestType: String(appRow.request_type) as ApprovalRequestType,
                  targetTable: String(appRow.target_table),
                  targetId: appRow.target_id ? String(appRow.target_id) : null,
                  payload: appRow.payload,
                  reasonCode: String(appRow.reason_code),
                  summary: String(appRow.summary),
                  requestedBy: String(appRow.requested_by),
                  idempotencyKey: String(appRow.idempotency_key),
                  status: String(appRow.status) as ApprovalRequestStatus,
                  approvedBy: appRow.approved_by ? String(appRow.approved_by) : null,
                  rejectedBy: appRow.rejected_by ? String(appRow.rejected_by) : null,
                  executedBy: appRow.executed_by ? String(appRow.executed_by) : null,
                  cancelledBy: appRow.cancelled_by ? String(appRow.cancelled_by) : null,
                  decisionNote: appRow.decision_note ? String(appRow.decision_note) : null,
                };
                const transitionCheck = validateApprovalRequestTransition({
                  previous: prevApproval,
                  next: { ...prevApproval, status: 'EXECUTED', executedBy: actor.userId },
                  actorUserId: actor.userId,
                  actorRole: actor.role,
                  actorAccountStatus: actor.accountStatus,
                });
                if (!transitionCheck.allowed) {
                  return {
                    status:
                      transitionCheck.code === 'SELF_APPROVAL_FORBIDDEN_FOR_REQUEST_TYPE' ||
                      transitionCheck.code === 'UNAUTHORIZED_ROLE' ||
                      transitionCheck.code === 'ACTOR_SUSPENDED'
                        ? 403
                        : 409,
                    code: transitionCheck.code,
                    message: transitionCheck.reason,
                  } as const;
                }

                const payloadFundingId =
                  typeof appPayload.fundingRecordId === 'string' ? appPayload.fundingRecordId.trim() : '';
                const payloadReconId =
                  typeof appPayload.reconciliationRunId === 'string' ? appPayload.reconciliationRunId.trim() : '';
                if (
                  (bodyFundingId && payloadFundingId && bodyFundingId !== payloadFundingId) ||
                  (bodyReconId && payloadReconId && bodyReconId !== payloadReconId)
                ) {
                  return {
                    status: 409,
                    code: 'APPROVAL_PAYLOAD_MISMATCH',
                    message: 'Funding or reconciliation reference differs from the approved request.',
                  } as const;
                }
                const effectiveFundingId = payloadFundingId || bodyFundingId;
                const effectiveReconId = payloadReconId || bodyReconId;

                if (direction === 'credit') {
                  if (!effectiveFundingId && !effectiveReconId) {
                    return {
                      status: 400,
                      code: 'UNVERIFIED_INVENTORY_FUNDING',
                      message:
                        'Company inventory credits require either a confirmed treasury fundingRecordId or a mismatch reconciliationRunId.',
                    } as const;
                  }
                  if (effectiveFundingId && effectiveReconId) {
                    return {
                      status: 400,
                      code: 'VALIDATION_ERROR',
                      message: 'Specify either fundingRecordId or reconciliationRunId, not both.',
                    } as const;
                  }

                  if (effectiveFundingId) {
                    const frRes = await client.query<{
                      id: string;
                      treasury_wallet_id: string;
                      asset_symbol: string;
                      direction: string;
                      amount: string;
                      tx_hash: string | null;
                      status: TreasuryFundingStatus;
                    }>(
                      `SELECT id, treasury_wallet_id, asset_symbol, direction, amount::text AS amount, tx_hash, status
                       FROM public.treasury_funding_records
                       WHERE id = $1
                       FOR UPDATE`,
                      [effectiveFundingId]
                    );
                    const fr = frRes.rows[0];
                    if (!fr) {
                      return {
                        status: 404,
                        code: 'UNVERIFIED_INVENTORY_FUNDING',
                        message: 'Referenced treasury funding record not found.',
                      } as const;
                    }
                    if (fr.status !== 'CONFIRMED') {
                      return {
                        status: 409,
                        code: 'UNVERIFIED_INVENTORY_FUNDING',
                        message: `Treasury funding record must be CONFIRMED before crediting inventory (current: ${fr.status}).`,
                      } as const;
                    }
                    if (
                      fr.asset_symbol !== assetRow.symbol ||
                      (fr.direction !== 'fund_inventory' && fr.direction !== 'rebalance') ||
                      roundScaled(parseToScaled(fr.amount), 18) !== roundedDelta
                    ) {
                      return {
                        status: 400,
                        code: 'UNVERIFIED_INVENTORY_FUNDING',
                        message: 'Treasury funding record asset, direction, or amount does not match inventory credit.',
                      } as const;
                    }
                    if (!fr.tx_hash || !fr.tx_hash.trim()) {
                      return {
                        status: 400,
                        code: 'UNVERIFIED_INVENTORY_FUNDING',
                        message: 'Treasury funding record requires a verified tx_hash before inventory credit.',
                      } as const;
                    }
                    const [usedInv, usedLedger] = await Promise.all([
                      client.query(
                        `SELECT id FROM public.inventory_movements
                         WHERE funding_record_id = $1 AND movement_type = 'funding_credit' LIMIT 1`,
                        [effectiveFundingId]
                      ),
                      client.query(
                        `SELECT id FROM public.ledger_transactions WHERE source_account = $1 LIMIT 1`,
                        [`treasury_funding:${effectiveFundingId}`]
                      ),
                    ]);
                    if (usedInv.rows.length > 0 || usedLedger.rows.length > 0) {
                      return {
                        status: 409,
                        code: 'FUNDING_ALREADY_CONSUMED',
                        message: 'Treasury funding record has already been credited.',
                      } as const;
                    }

                    movementType = 'funding_credit';
                    treasuryWalletId = fr.treasury_wallet_id;
                    fundingRecordIdResolved = fr.id;
                    blockchainTxHash = fr.tx_hash;
                  } else {
                    const reconRes = await client.query<{
                      id: string;
                      asset_symbol: string | null;
                      status: string;
                    }>(
                      `SELECT id, asset_symbol, status FROM public.reconciliation_runs WHERE id = $1 LIMIT 1`,
                      [effectiveReconId]
                    );
                    const recon = reconRes.rows[0];
                    if (!recon || recon.status !== 'mismatch') {
                      return {
                        status: 400,
                        code: 'UNVERIFIED_INVENTORY_FUNDING',
                        message:
                          'Reconciliation inventory credit requires an existing reconciliation_runs record with status=mismatch.',
                      } as const;
                    }
                    if (recon.asset_symbol && recon.asset_symbol.toUpperCase() !== assetRow.symbol) {
                      return {
                        status: 400,
                        code: 'UNVERIFIED_INVENTORY_FUNDING',
                        message: `Reconciliation run asset (${recon.asset_symbol}) does not match ${assetRow.symbol}.`,
                      } as const;
                    }
                    movementType = 'reconciliation_adjustment';
                  }
                } else {
                  if (effectiveFundingId) {
                    const frRes = await client.query<{
                      id: string;
                      treasury_wallet_id: string;
                      asset_symbol: string;
                      direction: string;
                      amount: string;
                      tx_hash: string | null;
                      status: TreasuryFundingStatus;
                    }>(
                      `SELECT id, treasury_wallet_id, asset_symbol, direction, amount::text AS amount, tx_hash, status
                       FROM public.treasury_funding_records
                       WHERE id = $1
                       FOR UPDATE`,
                      [effectiveFundingId]
                    );
                    const fr = frRes.rows[0];
                    if (
                      !fr ||
                      fr.status !== 'CONFIRMED' ||
                      fr.asset_symbol !== assetRow.symbol ||
                      (fr.direction !== 'withdraw_to_cold' && fr.direction !== 'rebalance') ||
                      roundScaled(parseToScaled(fr.amount), 18) !== roundedDelta
                    ) {
                      return {
                        status: 400,
                        code: 'UNVERIFIED_INVENTORY_FUNDING',
                        message: 'Referenced treasury withdrawal/rebalance funding record is invalid or unconfirmed.',
                      } as const;
                    }
                    treasuryWalletId = fr.treasury_wallet_id;
                    fundingRecordIdResolved = fr.id;
                    blockchainTxHash = fr.tx_hash;
                  } else if (effectiveReconId) {
                    const reconRes = await client.query<{ id: string; status: string }>(
                      `SELECT id, status FROM public.reconciliation_runs WHERE id = $1 LIMIT 1`,
                      [effectiveReconId]
                    );
                    if (!reconRes.rows[0] || reconRes.rows[0].status !== 'mismatch') {
                      return {
                        status: 400,
                        code: 'UNVERIFIED_INVENTORY_FUNDING',
                        message: 'Referenced reconciliation run does not exist or is not in mismatch status.',
                      } as const;
                    }
                  }
                  movementType = 'reconciliation_adjustment';
                }

                const execUpd = await client.query(
                  `UPDATE public.approval_requests
                   SET status = 'EXECUTED',
                       executed_by = $2,
                       executed_at = NOW()
                   WHERE id = $1 AND status = 'APPROVED'`,
                  [cleanedApprovalId, actor.userId]
                );
                if (execUpd.rowCount !== 1) {
                  return {
                    status: 409,
                    code: 'APPROVAL_CONFLICT',
                    message: 'Approval request state changed concurrently.',
                  } as const;
                }
              }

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
                minThreshold !== undefined &&
                minThreshold !== null &&
                Number.isFinite(Number(minThreshold)) &&
                Number(minThreshold) >= 0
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
                     treasury_wallet_id, funding_record_id, blockchain_tx_hash,
                     idempotency_key, summary, created_by
                   ) VALUES ($1, $2, 'available', $3, $4, $5, $6, $7, $8, $9, $10)`,
                  [
                    assetRow.symbol,
                    movementType,
                    scaledToFixed(signedDelta, 18),
                    nextAvailStr,
                    treasuryWalletId,
                    fundingRecordIdResolved,
                    blockchainTxHash,
                    cleanedIdempotency,
                    `Admin inventory ${direction} (${assetRow.symbol}, approval ${cleanedApprovalId}): ${cleanedNote}`,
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
                  `Company inventory ${assetRow.symbol}: ${direction} ${
                    direction !== 'config_only'
                      ? `${scaledToFixed(roundedDelta, 8)} [approval=${cleanedApprovalId}${fundingRecordIdResolved ? `, funding=${fundingRecordIdResolved}` : ''}]`
                      : ''
                  } (tradingEnabled=${nextEnabled}, minThreshold=${nextThreshold}). Note: ${cleanedNote}`,
                ]
              );

              return {
                status: 200,
                responseBody: {
                  ok: true,
                  message: 'Company inventory updated.',
                  data: { ...mapInventoryRow(updatedInv.rows[0]), idempotentReplay: false },
                },
              } as const;
            },
          })
        );

        if (idemOutcome.kind === 'conflict') {
          res.status(idemOutcome.status).json({ ok: false, code: idemOutcome.code, message: idemOutcome.message });
          return;
        }
        if (idemOutcome.kind === 'replay') {
          res.status(idemOutcome.status).json(idemOutcome.body);
          return;
        }
        const outcome = idemOutcome.result;
        if ('code' in outcome) {
          res.status(outcome.status).json({ ok: false, code: outcome.code, message: outcome.message });
          return;
        }
        res.status(outcome.status).json(outcome.responseBody);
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

        if (outcome.accountStatus !== 'closed') {
          dispatchPushPostCommit(
            targetId,
            {
              title: outcome.accountStatus === 'suspended' ? 'Account Suspended' : 'Account Reactivated',
              body:
                outcome.accountStatus === 'suspended'
                  ? 'Your account status has been updated by administration.'
                  : 'Your account status has been restored to active.',
              url: '/notifications',
            },
            options?.sendPushFn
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
          pushUserId: ownerId,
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

      dispatchPushPostCommit(
        outcome.pushUserId,
        {
          title: decision === 'approved' ? 'Identity Verification Approved' : 'Identity Verification Rejected',
          body:
            decision === 'approved'
              ? 'Your identity verification was approved.'
              : 'Your identity verification could not be approved.',
          url: '/kyc',
        },
        options?.sendPushFn
      );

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
          targetUserIds: uniqueTargetIds,
          recipients: Array.from(uniqueTargetsById.values()).filter(
            (r): r is { email: string; fullName: string | null } => Boolean(r.email)
          ),
        };
      });

      if (outcome.targetUserIds.length > 0) {
        for (const uid of outcome.targetUserIds) {
          dispatchPushPostCommit(
            uid,
            {
              title: 'Zoomex Notification',
              body: 'You have a new platform notification.',
              url: '/notifications',
            },
            options?.sendPushFn
          );
        }
      }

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
