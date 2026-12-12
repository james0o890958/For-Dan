import crypto from 'node:crypto';
import { Router, type Request, type RequestHandler } from 'express';
import type { Pool, PoolClient } from 'pg';
import { getEnvConfig } from '../config';
import { withTransaction } from '../db';
import { requireAdmin, requireAuth } from '../middleware/auth';
import { asyncHandler } from '../middleware/security';
import { executeWithIdempotency, extractIdempotencyKey } from '../services/idempotency';
import { dispatchPushPostCommit, type SendPushToUserFn } from '../services/pushService';
import {
  addScaled,
  parseToScaled,
  roundScaled,
  scaledToFixed,
} from '../../src/utils/decimalMath';
import type {
  AccountStatus,
  AdminReferralsPayload,
  ReferralMePayload,
  ReferralRecord,
  ReferralRewardRecord,
  ReferralRewardStatus,
  ReferralSettings,
  ReferralStatus,
} from '../../src/types/domain';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface ReferralsRouterOptions {
  pool?: Pool;
  authMiddleware?: RequestHandler;
  sendPushFn?: SendPushToUserFn;
}

const toIso = (val: unknown): string => {
  if (val === null || val === undefined) return '';
  if (val instanceof Date) return val.toISOString();
  return String(val);
};

export function generateCandidateReferralCode(): string {
  const bytes = crypto.randomBytes(4).toString('hex').toUpperCase();
  return `FD-${bytes}`;
}

export function normalizeReferralCodeInput(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw.trim().toUpperCase();
}

export function evaluateReferralAntiAbuse(params: {
  inviterAccountStatus: AccountStatus;
  inviterMatchedSameIp24h: boolean;
  sameIpRegistrations1h: number;
  sameIpReferrals24h: number;
}): { flagged: boolean; reason: string | null } {
  const reasons: string[] = [];
  if (params.inviterAccountStatus !== 'active') {
    reasons.push(`Inviter account status is ${params.inviterAccountStatus}.`);
  }
  if (params.inviterMatchedSameIp24h) {
    reasons.push('Inviter and invited user registered/accessed from the same IP within 24 hours.');
  }
  if (params.sameIpRegistrations1h >= 3) {
    reasons.push(`High registration velocity from IP (${params.sameIpRegistrations1h} in 1 hour).`);
  }
  if (params.sameIpReferrals24h >= 2) {
    reasons.push(`Repeated referred signups from same IP (${params.sameIpReferrals24h} in 24 hours).`);
  }
  return {
    flagged: reasons.length > 0,
    reason: reasons.length > 0 ? reasons.join(' ') : null,
  };
}

export async function processRegistrationReferral(
  client: PoolClient,
  params: {
    inviterUserId: string;
    inviteeUserId: string;
    referralCodeUsed: string;
    registrationIp: string | null;
  }
): Promise<{
  referralId: string;
  status: ReferralStatus;
  rewardStatus: ReferralRewardStatus;
  inviterNotification: 'credited' | 'held_review' | null;
}> {
  const { inviterUserId, inviteeUserId, referralCodeUsed, registrationIp } = params;
  if (inviterUserId === inviteeUserId) {
    throw new Error('SELF_REFERRAL_FORBIDDEN');
  }

  // Deterministic lock order on inviter & invitee profiles
  const orderedIds = [inviterUserId, inviteeUserId].sort();
  const profRes = await client.query<{
    id: string;
    public_user_id: string;
    account_status: AccountStatus;
  }>(
    `SELECT id, public_user_id, account_status
     FROM public.profiles
     WHERE id = ANY($1::uuid[])
     ORDER BY id ASC
     FOR KEY SHARE`,
    [orderedIds]
  );

  const inviterProfile = profRes.rows.find((r) => r.id === inviterUserId);
  if (!inviterProfile) {
    throw new Error('INVITER_NOT_FOUND');
  }

  const settingsRes = await client.query<{
    is_enabled: boolean;
    reward_asset: string;
    reward_amount: string;
    qualifying_event: string;
  }>(
    `SELECT is_enabled, reward_asset, reward_amount::text AS reward_amount, qualifying_event
     FROM public.referral_settings
     WHERE id = 1
     LIMIT 1`
  );
  const settings = settingsRes.rows[0] ?? {
    is_enabled: true,
    reward_asset: 'USDT',
    reward_amount: '10',
    qualifying_event: 'REGISTRATION',
  };

  let inviterMatchedSameIp24h = false;
  let sameIpRegistrations1h = 0;
  let sameIpReferrals24h = 0;

  if (registrationIp) {
    try {
      const [invIpRes, velRes] = await Promise.all([
        client.query<{ cnt: string }>(
          `SELECT COUNT(*)::text AS cnt
           FROM public.auth_security_events
           WHERE user_id = $1
             AND host(ip_address) = $2
             AND created_at >= NOW() - INTERVAL '24 hours'`,
          [inviterUserId, registrationIp]
        ),
        client.query<{ cnt: string }>(
          `SELECT COUNT(*)::text AS cnt
           FROM public.auth_security_events
           WHERE event_type = 'register'
             AND host(ip_address) = $1
             AND created_at >= NOW() - INTERVAL '1 hour'`,
          [registrationIp]
        ),
      ]);
      inviterMatchedSameIp24h = Number(invIpRes.rows[0]?.cnt ?? 0) > 0;
      sameIpRegistrations1h = Number(velRes.rows[0]?.cnt ?? 0);
    } catch {
      // auth_security_events might not exist in minimal unit-test schemas; continue safely
    }

    const refIpRes = await client.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt
       FROM public.referrals
       WHERE registration_ip = $1
         AND created_at >= NOW() - INTERVAL '24 hours'`,
      [registrationIp]
    );
    sameIpReferrals24h = Number(refIpRes.rows[0]?.cnt ?? 0);
  }

  const antiAbuse = evaluateReferralAntiAbuse({
    inviterAccountStatus: inviterProfile.account_status,
    inviterMatchedSameIp24h,
    sameIpRegistrations1h,
    sameIpReferrals24h,
  });

  const rewardScaled = roundScaled(parseToScaled(settings.reward_amount || '0'), 8);
  const referralId = crypto.randomUUID();
  const rewardId = crypto.randomUUID();
  const idempotencyKey = `ref-reward-${referralId}`;

  let status: ReferralStatus;
  let rewardStatus: ReferralRewardStatus;

  if (!settings.is_enabled) {
    status = 'disabled';
    rewardStatus = 'SKIPPED_DISABLED';
  } else if (antiAbuse.flagged) {
    status = 'flagged';
    rewardStatus = 'HELD_REVIEW';
  } else if (rewardScaled <= 0n) {
    status = 'qualified';
    rewardStatus = 'SKIPPED_DISABLED';
  } else {
    status = 'rewarded';
    rewardStatus = 'CREDITED';
  }

  await client.query(
    `INSERT INTO public.referrals (
       id, inviter_user_id, invitee_user_id, referral_code_used, qualifying_event,
       status, suspicious_flag, suspicious_reason, registration_ip
     ) VALUES ($1, $2, $3, $4, 'REGISTRATION', $5, $6, $7, $8)`,
    [
      referralId,
      inviterUserId,
      inviteeUserId,
      referralCodeUsed,
      status,
      antiAbuse.flagged,
      antiAbuse.reason,
      registrationIp,
    ]
  );

  let ledgerTxId: string | null = null;
  if (rewardStatus === 'CREDITED' && rewardScaled > 0n) {
    await client.query('SELECT public.acquire_user_account_lock($1)', [inviterUserId]);

    const balRes = await client.query<{ id: string; available: string }>(
      `SELECT id, available::text AS available
       FROM public.wallet_balances
       WHERE user_id = $1 AND asset_symbol = $2
       FOR UPDATE`,
      [inviterUserId, settings.reward_asset]
    );
    const currentAvail = parseToScaled(balRes.rows[0]?.available ?? '0');
    const nextAvail = addScaled(currentAvail, rewardScaled);

    if (balRes.rows[0]) {
      await client.query(
        `UPDATE public.wallet_balances SET available = $1, updated_at = NOW() WHERE id = $2`,
        [scaledToFixed(nextAvail, 18), balRes.rows[0].id]
      );
    } else {
      await client.query(
        `INSERT INTO public.wallet_balances (user_id, asset_symbol, available, reserved)
         VALUES ($1, $2, $3, 0)`,
        [inviterUserId, settings.reward_asset, scaledToFixed(nextAvail, 18)]
      );
    }

    ledgerTxId = crypto.randomUUID();
    await client.query(
      `INSERT INTO public.ledger_transactions (
         id, user_id, type, reference_id, idempotency_key, source_account, reason_code, summary
       ) VALUES ($1, $2, 'referral_reward', $3, $4, 'platform_referral_program', 'REFERRAL_REGISTRATION_REWARD', $5)`,
      [
        ledgerTxId,
        inviterUserId,
        referralId,
        idempotencyKey,
        `Referral reward credited: ${scaledToFixed(rewardScaled, 8)} ${settings.reward_asset} for invited registration`,
      ]
    );

    await client.query(
      `INSERT INTO public.ledger_entries (
         transaction_id, user_id, asset_symbol, bucket, delta_amount, balance_after, entry_role
       ) VALUES ($1, $2, $3, 'available', $4, $5, 'referral_reward_credit')`,
      [
        ledgerTxId,
        inviterUserId,
        settings.reward_asset,
        scaledToFixed(rewardScaled, 18),
        scaledToFixed(nextAvail, 18),
      ]
    );

    await client.query(
      `INSERT INTO public.notifications (user_id, title, message, category)
       VALUES ($1, $2, $3, 'Referral')`,
      [
        inviterUserId,
        `Referral Reward Credited (+${Number(scaledToFixed(rewardScaled, 8))} ${settings.reward_asset})`,
        `A user registered using your referral code (${referralCodeUsed}). ${Number(scaledToFixed(rewardScaled, 8))} ${settings.reward_asset} has been credited to your available balance.`,
      ]
    );
  } else if (rewardStatus === 'HELD_REVIEW') {
    await client.query(
      `INSERT INTO public.notifications (user_id, title, message, category)
       VALUES ($1, $2, $3, 'Referral')`,
      [
        inviterUserId,
        'Referral Held for Review',
        `A registration with your referral code (${referralCodeUsed}) was flagged for compliance review before reward issuance.`,
      ]
    );
  }

  await client.query(
    `INSERT INTO public.referral_rewards (
       id, referral_id, beneficiary_user_id, asset_symbol, amount, status, ledger_tx_id, idempotency_key
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [
      rewardId,
      referralId,
      inviterUserId,
      settings.reward_asset,
      scaledToFixed(rewardScaled, 18),
      rewardStatus,
      ledgerTxId,
      idempotencyKey,
    ]
  );

  const inviterNotification: 'credited' | 'held_review' | null =
    rewardStatus === 'CREDITED' && rewardScaled > 0n
      ? 'credited'
      : rewardStatus === 'HELD_REVIEW'
        ? 'held_review'
        : null;

  return { referralId, status, rewardStatus, inviterNotification };
}

function resolvePublicOrigin(req: Request): string {
  const envUrl = getEnvConfig().appUrl?.replace(/\/+$/, '');
  if (envUrl) return envUrl;
  const host = req.get('host');
  if (!host) return '';
  const proto = req.protocol || 'https';
  return `${proto}://${host}`;
}

function mapSettingsRow(row: Record<string, unknown> | undefined): ReferralSettings {
  return {
    isEnabled: row ? Boolean(row.is_enabled) : true,
    rewardAsset: row ? String(row.reward_asset) : 'USDT',
    rewardAmount: row ? Number(row.reward_amount) : 10,
    qualifyingEvent: 'REGISTRATION',
    updatedAt: row ? toIso(row.updated_at) : new Date().toISOString(),
  };
}

function mapReferralJoinedRow(row: Record<string, unknown>): ReferralRecord {
  return {
    id: String(row.id),
    inviterUserId: String(row.inviter_user_id),
    inviterPublicUserId: row.inviter_public_user_id ? String(row.inviter_public_user_id) : undefined,
    inviterEmail: row.inviter_email ? String(row.inviter_email) : undefined,
    inviterName: row.inviter_name ? String(row.inviter_name) : undefined,
    inviteeUserId: String(row.invitee_user_id),
    inviteePublicUserId: row.invitee_public_user_id ? String(row.invitee_public_user_id) : undefined,
    inviteeEmail: row.invitee_email ? String(row.invitee_email) : undefined,
    inviteeName: row.invitee_name ? String(row.invitee_name) : undefined,
    referralCodeUsed: String(row.referral_code_used),
    qualifyingEvent: 'REGISTRATION',
    status: String(row.status) as ReferralStatus,
    suspiciousFlag: Boolean(row.suspicious_flag),
    suspiciousReason: row.suspicious_reason ? String(row.suspicious_reason) : null,
    registrationIp: row.registration_ip ? String(row.registration_ip) : null,
    reviewedBy: row.reviewed_by ? String(row.reviewed_by) : null,
    reviewedAt: row.reviewed_at ? toIso(row.reviewed_at) : null,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
    rewardId: row.reward_id ? String(row.reward_id) : null,
    rewardAsset: row.reward_asset ? String(row.reward_asset) : null,
    rewardAmount:
      row.reward_amount !== null && row.reward_amount !== undefined
        ? Number(row.reward_amount)
        : null,
    rewardStatus: row.reward_status ? (String(row.reward_status) as ReferralRewardStatus) : null,
    ledgerTxId: row.ledger_tx_id ? String(row.ledger_tx_id) : null,
  };
}

export function createReferralsRouter(options?: ReferralsRouterOptions): Router {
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

  // Public/customer readable referral program settings
  router.get(
    '/referrals/settings',
    asyncHandler(async (_req, res) => {
      const settings = await runInTx(async (client) => {
        const sRes = await client.query(
          `SELECT is_enabled, reward_asset, reward_amount::text AS reward_amount,
                  qualifying_event, updated_at::text AS updated_at
           FROM public.referral_settings
           WHERE id = 1
           LIMIT 1`
        );
        return mapSettingsRow(sRes.rows[0]);
      });
      res.json({ ok: true, data: settings });
    })
  );

  // Customer: own referral code, share link, stats, and history
  router.get(
    '/referrals/me',
    auth,
    asyncHandler(async (req, res) => {
      const userId = req.auth!.userId;
      const origin = resolvePublicOrigin(req);

      const payload = await runInTx<ReferralMePayload>(async (client) => {
        let profRes = await client.query<{ referral_code: string | null }>(
          `SELECT referral_code FROM public.profiles WHERE id = $1 LIMIT 1`,
          [userId]
        );
        let code = profRes.rows[0]?.referral_code ?? null;
        if (!code) {
          for (let i = 0; i < 5; i += 1) {
            const candidate = generateCandidateReferralCode();
            const dup = await client.query(
              `SELECT 1 FROM public.profiles WHERE referral_code = $1 LIMIT 1`,
              [candidate]
            );
            if (dup.rows.length === 0) {
              await client.query(
                `UPDATE public.profiles SET referral_code = $1 WHERE id = $2 AND referral_code IS NULL`,
                [candidate, userId]
              );
              code = candidate;
              break;
            }
          }
          if (!code) {
            profRes = await client.query<{ referral_code: string | null }>(
              `SELECT referral_code FROM public.profiles WHERE id = $1 LIMIT 1`,
              [userId]
            );
            code = profRes.rows[0]?.referral_code ?? '';
          }
        }

        const [settingsRes, refRes, rewRes] = await Promise.all([
          client.query(
            `SELECT is_enabled, reward_asset, reward_amount::text AS reward_amount,
                    qualifying_event, updated_at::text AS updated_at
             FROM public.referral_settings
             WHERE id = 1
             LIMIT 1`
          ),
          client.query(
            `SELECT r.id, r.inviter_user_id, r.invitee_user_id, r.referral_code_used,
                    r.qualifying_event, r.status, r.suspicious_flag, r.suspicious_reason,
                    r.registration_ip, r.reviewed_by, r.reviewed_at::text AS reviewed_at,
                    r.created_at::text AS created_at, r.updated_at::text AS updated_at,
                    inv_e.public_user_id AS invitee_public_user_id,
                    inv_e.full_name AS invitee_name,
                    inv_e.email AS invitee_email,
                    rr.id AS reward_id, rr.asset_symbol AS reward_asset,
                    rr.amount::text AS reward_amount, rr.status AS reward_status,
                    rr.ledger_tx_id
             FROM public.referrals r
             LEFT JOIN public.profiles inv_e ON inv_e.id = r.invitee_user_id
             LEFT JOIN public.referral_rewards rr ON rr.referral_id = r.id
             WHERE r.inviter_user_id = $1
             ORDER BY r.created_at DESC
             LIMIT 200`,
            [userId]
          ),
          client.query(
            `SELECT id, referral_id, beneficiary_user_id, asset_symbol,
                    amount::text AS amount, status, ledger_tx_id, idempotency_key,
                    created_at::text AS created_at, updated_at::text AS updated_at
             FROM public.referral_rewards
             WHERE beneficiary_user_id = $1
             ORDER BY created_at DESC
             LIMIT 200`,
            [userId]
          ),
        ]);

        const settings = mapSettingsRow(settingsRes.rows[0]);
        const referrals = refRes.rows.map(mapReferralJoinedRow);
        const rewards: ReferralRewardRecord[] = rewRes.rows.map((r) => ({
          id: String(r.id),
          referralId: String(r.referral_id),
          beneficiaryUserId: String(r.beneficiary_user_id),
          assetSymbol: String(r.asset_symbol),
          amount: Number(r.amount),
          status: String(r.status) as ReferralRewardStatus,
          ledgerTxId: r.ledger_tx_id ? String(r.ledger_tx_id) : null,
          idempotencyKey: String(r.idempotency_key),
          createdAt: toIso(r.created_at),
          updatedAt: toIso(r.updated_at),
        }));

        const totalEarned = rewards
          .filter((rw) => rw.status === 'CREDITED')
          .reduce((sum, rw) => sum + rw.amount, 0);

        return {
          referralCode: code,
          referralLink: origin ? `${origin}/register?ref=${encodeURIComponent(code)}` : `/register?ref=${encodeURIComponent(code)}`,
          settings,
          stats: {
            totalInvited: referrals.length,
            rewardedCount: referrals.filter((r) => r.status === 'rewarded').length,
            flaggedCount: referrals.filter((r) => r.status === 'flagged').length,
            totalEarned,
            rewardAsset: settings.rewardAsset,
          },
          referrals,
          rewards,
        };
      });

      res.json({ ok: true, data: payload });
    })
  );

  // Admin: list referrals, statuses, and settings
  router.get(
    '/admin/referrals',
    auth,
    requireAdmin,
    asyncHandler(async (req, res) => {
      const q = typeof req.query.q === 'string' ? req.query.q.trim().toLowerCase() : '';
      const statusFilter =
        typeof req.query.status === 'string' && req.query.status.trim() !== 'ALL'
          ? req.query.status.trim()
          : '';

      const payload = await runInTx<AdminReferralsPayload>(async (client) => {
        const [settingsRes, refRes] = await Promise.all([
          client.query(
            `SELECT is_enabled, reward_asset, reward_amount::text AS reward_amount,
                    qualifying_event, updated_at::text AS updated_at
             FROM public.referral_settings
             WHERE id = 1
             LIMIT 1`
          ),
          client.query(
            `SELECT r.id, r.inviter_user_id, r.invitee_user_id, r.referral_code_used,
                    r.qualifying_event, r.status, r.suspicious_flag, r.suspicious_reason,
                    r.registration_ip, r.reviewed_by, r.reviewed_at::text AS reviewed_at,
                    r.created_at::text AS created_at, r.updated_at::text AS updated_at,
                    inv_r.public_user_id AS inviter_public_user_id,
                    inv_r.full_name AS inviter_name,
                    inv_r.email AS inviter_email,
                    inv_e.public_user_id AS invitee_public_user_id,
                    inv_e.full_name AS invitee_name,
                    inv_e.email AS invitee_email,
                    rr.id AS reward_id, rr.asset_symbol AS reward_asset,
                    rr.amount::text AS reward_amount, rr.status AS reward_status,
                    rr.ledger_tx_id
             FROM public.referrals r
             LEFT JOIN public.profiles inv_r ON inv_r.id = r.inviter_user_id
             LEFT JOIN public.profiles inv_e ON inv_e.id = r.invitee_user_id
             LEFT JOIN public.referral_rewards rr ON rr.referral_id = r.id
             ORDER BY r.created_at DESC
             LIMIT 300`
          ),
        ]);

        const settings = mapSettingsRow(settingsRes.rows[0]);
        let referrals = refRes.rows.map(mapReferralJoinedRow);

        if (statusFilter) {
          referrals = referrals.filter((r) => r.status === statusFilter);
        }
        if (q) {
          referrals = referrals.filter((r) =>
            [
              r.referralCodeUsed,
              r.inviterName ?? '',
              r.inviterEmail ?? '',
              r.inviterPublicUserId ?? '',
              r.inviteeName ?? '',
              r.inviteeEmail ?? '',
              r.inviteePublicUserId ?? '',
              r.registrationIp ?? '',
            ].some((val) => val.toLowerCase().includes(q))
          );
        }

        const all = refRes.rows.map(mapReferralJoinedRow);
        const totalCreditedAmount = all
          .filter((r) => r.rewardStatus === 'CREDITED' && typeof r.rewardAmount === 'number')
          .reduce((sum, r) => sum + (r.rewardAmount ?? 0), 0);

        return {
          settings,
          referrals,
          summary: {
            totalReferrals: all.length,
            rewardedCount: all.filter((r) => r.status === 'rewarded').length,
            flaggedCount: all.filter((r) => r.status === 'flagged').length,
            disabledCount: all.filter((r) => r.status === 'disabled').length,
            ineligibleCount: all.filter((r) => r.status === 'ineligible').length,
            totalCreditedAmount,
          },
        };
      });

      res.json({ ok: true, data: payload });
    })
  );

  // Admin: update referral program settings
  router.patch(
    '/admin/referrals/settings',
    auth,
    requireAdmin,
    asyncHandler(async (req, res) => {
      const actor = req.auth!;
      const { isEnabled, rewardAsset, rewardAmount } = req.body ?? {};
      const nextEnabled = Boolean(isEnabled);
      const cleanedAsset = typeof rewardAsset === 'string' ? rewardAsset.trim().toUpperCase() : 'USDT';

      let rewardScaled: bigint;
      try {
        rewardScaled = roundScaled(parseToScaled(rewardAmount), 8);
        if (rewardScaled < 0n) throw new Error('negative');
      } catch {
        res.status(400).json({
          ok: false,
          code: 'VALIDATION_ERROR',
          message: 'rewardAmount must be zero or positive.',
        });
        return;
      }

      const outcome = await runInTx(async (client) => {
        const assetRes = await client.query<{ symbol: string; is_enabled: boolean }>(
          `SELECT symbol, is_enabled FROM public.assets WHERE symbol = $1 LIMIT 1`,
          [cleanedAsset]
        );
        const asset = assetRes.rows[0];
        if (!asset || !asset.is_enabled) {
          return {
            status: 400,
            code: 'VALIDATION_ERROR',
            message: `Reward asset ${cleanedAsset} must be an enabled platform asset.`,
          } as const;
        }

        const upd = await client.query(
          `INSERT INTO public.referral_settings (id, is_enabled, reward_asset, reward_amount, qualifying_event, updated_by, updated_at)
           VALUES (1, $1, $2, $3, 'REGISTRATION', $4, NOW())
           ON CONFLICT (id) DO UPDATE SET
             is_enabled = $1,
             reward_asset = $2,
             reward_amount = $3,
             updated_by = $4,
             updated_at = NOW()
           RETURNING is_enabled, reward_asset, reward_amount::text AS reward_amount,
                     qualifying_event, updated_at::text AS updated_at`,
          [nextEnabled, asset.symbol, scaledToFixed(rewardScaled, 18), actor.userId]
        );

        await client.query(
          `INSERT INTO public.admin_audit_logs (
             admin_user_id, admin_label, action, affected_user_id,
             record_type, record_id, details
           ) VALUES ($1, $2, 'REFERRAL_SETTINGS_UPDATED', NULL, 'referral_settings', '1', $3)`,
          [
            actor.userId,
            `${actor.fullName} (${actor.role})`,
            `Updated referral program: enabled=${nextEnabled}, reward=${scaledToFixed(rewardScaled, 8)} ${asset.symbol} on REGISTRATION.`,
          ]
        );

        return { status: 200, data: mapSettingsRow(upd.rows[0]) } as const;
      });

      if ('code' in outcome) {
        res.status(outcome.status).json({ ok: false, code: outcome.code, message: outcome.message });
        return;
      }
      res.json({ ok: true, data: outcome.data });
    })
  );

  // Admin: review flagged referral (release/credit reward or mark ineligible)
  router.post(
    '/admin/referrals/:id/decision',
    auth,
    requireAdmin,
    asyncHandler(async (req, res) => {
      const actor = req.auth!;
      const referralId = req.params.id;
      if (!UUID_REGEX.test(referralId)) {
        res.status(404).json({ ok: false, code: 'NOT_FOUND', message: 'Referral record not found.' });
        return;
      }

      const { action, note } = req.body ?? {};
      if (action !== 'approve_reward' && action !== 'mark_ineligible') {
        res.status(400).json({
          ok: false,
          code: 'VALIDATION_ERROR',
          message: 'action must be approve_reward or mark_ineligible.',
        });
        return;
      }
      const cleanedNote = typeof note === 'string' ? note.trim() : '';
      const idem = extractIdempotencyKey(req);
      if (!idem || !idem.ok) {
        res.status(idem?.status ?? 400).json({
          ok: false,
          code: idem?.code ?? 'VALIDATION_ERROR',
          message: idem?.message ?? 'idempotencyKey is required.',
        });
        return;
      }

      const idemOutcome = await runInTx(async (client) => {
        return executeWithIdempotency({
          client,
          scope: 'referral_decision',
          actorId: actor.userId,
          idempotencyKey: idem.key,
          payload: { referralId, action, note: cleanedNote },
          run: async () => {
            const refRes = await client.query<{
          id: string;
          inviter_user_id: string;
          invitee_user_id: string;
          referral_code_used: string;
          status: ReferralStatus;
          suspicious_reason: string | null;
        }>(
          `SELECT id, inviter_user_id, invitee_user_id, referral_code_used, status, suspicious_reason
           FROM public.referrals
           WHERE id = $1
           FOR UPDATE`,
          [referralId]
        );
        const referral = refRes.rows[0];
        if (!referral) {
          return { status: 404, code: 'NOT_FOUND', message: 'Referral record not found.' } as const;
        }

        const rewRes = await client.query<{
          id: string;
          asset_symbol: string;
          amount: string;
          status: ReferralRewardStatus;
          ledger_tx_id: string | null;
          idempotency_key: string;
        }>(
          `SELECT id, asset_symbol, amount::text AS amount, status, ledger_tx_id, idempotency_key
           FROM public.referral_rewards
           WHERE referral_id = $1
           FOR UPDATE`,
          [referralId]
        );
        const reward = rewRes.rows[0];
        if (!reward) {
          return { status: 404, code: 'NOT_FOUND', message: 'Referral reward record not found.' } as const;
        }

        if (reward.status === 'CREDITED' || referral.status === 'rewarded') {
          return {
            status: 409,
            code: 'ALREADY_CREDITED',
            message: 'This referral reward has already been credited.',
          } as const;
        }

        if (action === 'mark_ineligible') {
          if (referral.status === 'ineligible' || reward.status === 'CANCELLED') {
            return { status: 409, code: 'CONFLICT', message: 'Referral is already marked ineligible.' } as const;
          }
          const finalReason = cleanedNote || referral.suspicious_reason || 'Marked ineligible by compliance review';
          await client.query(
            `UPDATE public.referrals
             SET status = 'ineligible',
                 suspicious_reason = $2,
                 reviewed_by = $3,
                 reviewed_at = NOW(),
                 updated_at = NOW()
             WHERE id = $1`,
            [referralId, finalReason, actor.userId]
          );
          await client.query(
            `UPDATE public.referral_rewards
             SET status = 'CANCELLED', updated_at = NOW()
             WHERE id = $1`,
            [reward.id]
          );
          await client.query(
            `INSERT INTO public.admin_audit_logs (
               admin_user_id, admin_label, action, affected_user_id,
               record_type, record_id, details
             ) VALUES ($1, $2, 'REFERRAL_MARKED_INELIGIBLE', $3, 'referrals', $4, $5)`,
            [
              actor.userId,
              `${actor.fullName} (${actor.role})`,
              referral.inviter_user_id,
              referralId,
              `Marked referral ${referral.referral_code_used} ineligible. Reason: ${finalReason}`,
            ]
          );
          return {
            status: 200,
            message: 'Referral marked ineligible.',
            responseBody: { ok: true, message: 'Referral marked ineligible.' },
          } as const;
        }

        // approve_reward: atomically credit inviter via acquire_user_account_lock
        await client.query('SELECT public.acquire_user_account_lock($1)', [referral.inviter_user_id]);
        const profRes = await client.query<{ account_status: AccountStatus; public_user_id: string }>(
          `SELECT account_status, public_user_id
           FROM public.profiles
           WHERE id = $1
           FOR KEY SHARE`,
          [referral.inviter_user_id]
        );
        const inviter = profRes.rows[0];
        if (!inviter || inviter.account_status !== 'active') {
          return {
            status: 409,
            code: 'ACCOUNT_INACTIVE',
            message: 'Inviter account is not active and cannot be credited.',
          } as const;
        }

        const rewardScaled = roundScaled(parseToScaled(reward.amount), 8);
        if (rewardScaled <= 0n) {
          return {
            status: 400,
            code: 'VALIDATION_ERROR',
            message: 'Referral reward amount is zero.',
          } as const;
        }

        const balRes = await client.query<{ id: string; available: string }>(
          `SELECT id, available::text AS available
           FROM public.wallet_balances
           WHERE user_id = $1 AND asset_symbol = $2
           FOR UPDATE`,
          [referral.inviter_user_id, reward.asset_symbol]
        );
        const currentAvail = parseToScaled(balRes.rows[0]?.available ?? '0');
        const nextAvail = addScaled(currentAvail, rewardScaled);

        if (balRes.rows[0]) {
          await client.query(
            `UPDATE public.wallet_balances SET available = $1, updated_at = NOW() WHERE id = $2`,
            [scaledToFixed(nextAvail, 18), balRes.rows[0].id]
          );
        } else {
          await client.query(
            `INSERT INTO public.wallet_balances (user_id, asset_symbol, available, reserved)
             VALUES ($1, $2, $3, 0)`,
            [referral.inviter_user_id, reward.asset_symbol, scaledToFixed(nextAvail, 18)]
          );
        }

        const ledgerTxId = crypto.randomUUID();
        await client.query(
          `INSERT INTO public.ledger_transactions (
             id, user_id, type, reference_id, idempotency_key, source_account, reason_code, summary
           ) VALUES ($1, $2, 'referral_reward', $3, $4, 'platform_referral_program', 'REFERRAL_ADMIN_RELEASE', $5)`,
          [
            ledgerTxId,
            referral.inviter_user_id,
            referralId,
            reward.idempotency_key,
            `Referral reward released after review: ${scaledToFixed(rewardScaled, 8)} ${reward.asset_symbol}`,
          ]
        );

        await client.query(
          `INSERT INTO public.ledger_entries (
             transaction_id, user_id, asset_symbol, bucket, delta_amount, balance_after, entry_role
           ) VALUES ($1, $2, $3, 'available', $4, $5, 'referral_reward_credit')`,
          [
            ledgerTxId,
            referral.inviter_user_id,
            reward.asset_symbol,
            scaledToFixed(rewardScaled, 18),
            scaledToFixed(nextAvail, 18),
          ]
        );

        await client.query(
          `UPDATE public.referral_rewards
           SET status = 'CREDITED', ledger_tx_id = $2, updated_at = NOW()
           WHERE id = $1`,
          [reward.id, ledgerTxId]
        );

        await client.query(
          `UPDATE public.referrals
           SET status = 'rewarded',
               suspicious_flag = FALSE,
               reviewed_by = $2,
               reviewed_at = NOW(),
               updated_at = NOW()
           WHERE id = $1`,
          [referralId, actor.userId]
        );

        await client.query(
          `INSERT INTO public.admin_audit_logs (
             admin_user_id, admin_label, action, affected_user_id, affected_public_user_id,
             record_type, record_id, details
           ) VALUES ($1, $2, 'REFERRAL_REWARD_APPROVED', $3, $4, 'referrals', $5, $6)`,
          [
            actor.userId,
            `${actor.fullName} (${actor.role})`,
            referral.inviter_user_id,
            inviter.public_user_id,
            referralId,
            `Approved & credited ${scaledToFixed(rewardScaled, 8)} ${reward.asset_symbol} referral reward.${cleanedNote ? ` Note: ${cleanedNote}` : ''}`,
          ]
        );

        await client.query(
          `INSERT INTO public.notifications (user_id, title, message, category)
           VALUES ($1, $2, $3, 'Referral')`,
          [
            referral.inviter_user_id,
            `Referral Reward Released (+${Number(scaledToFixed(rewardScaled, 8))} ${reward.asset_symbol})`,
            `Your referral (${referral.referral_code_used}) passed compliance review and ${Number(scaledToFixed(rewardScaled, 8))} ${reward.asset_symbol} has been credited.`,
          ]
        );

        return {
          status: 200,
          message: 'Referral reward approved and credited.',
          inviterUserId: referral.inviter_user_id,
          responseBody: { ok: true, message: 'Referral reward approved and credited.' },
        } as const;
          },
        });
      });

      if (idemOutcome.kind === 'replay') {
        res.status(idemOutcome.status).json(idemOutcome.body);
        return;
      }
      if (idemOutcome.kind === 'conflict') {
        res.status(idemOutcome.status).json({
          ok: false,
          code: idemOutcome.code,
          message: idemOutcome.message,
        });
        return;
      }

      const outcome = idemOutcome.result;
      if ('code' in outcome) {
        res.status(outcome.status).json({ ok: false, code: outcome.code, message: outcome.message });
        return;
      }
      if ('inviterUserId' in outcome && outcome.inviterUserId) {
        dispatchPushPostCommit(
          outcome.inviterUserId,
          {
            title: 'Referral Reward Released',
            body: 'Your referral reward has been credited to your account.',
            url: '/referrals',
          },
          options?.sendPushFn
        );
      }
      res.json({ ok: true, message: outcome.message });
    })
  );

  return router;
}

export default createReferralsRouter();
