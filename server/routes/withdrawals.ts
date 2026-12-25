import crypto from 'node:crypto';
import { Router, type RequestHandler } from 'express';
import type { Pool, PoolClient } from 'pg';
import { withTransaction } from '../db';
import { requireAdmin, requireAuth } from '../middleware/auth';
import { asyncHandler } from '../middleware/security';
import { executeWithIdempotency, extractIdempotencyKey } from '../services/idempotency';
import { getSupabaseAdminClient, getSupabaseAuthClient } from '../supabase';
import { verifyTotpCode } from '../services/totp';
import { dispatchPushPostCommit, type SendPushToUserFn } from '../services/pushService';
import {
  getAssetUsdtLivePrice,
  type UnavailableLivePriceResult,
  type VerifiedLivePriceResult,
} from '../services/marketFeed';
import { assessWithdrawalRisk } from '../../src/utils/exchangeEngine';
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
  KycStatus,
  KytStatus,
  RiskLevel,
  WithdrawalApproval,
  WithdrawalRequest,
  WithdrawalStatus,
} from '../../src/types/domain';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface WithdrawalsRouterOptions {
  pool?: Pool;
  authMiddleware?: RequestHandler;
  preferDbPrice?: boolean;
  totpEncryptionKey?: string;
  sendPushFn?: SendPushToUserFn;
  verifyPasswordFn?: (email: string, password: string) => Promise<boolean>;
  getAssetUsdtPriceFn?: (
    assetSymbol: string,
    options?: { maxAgeSeconds?: number; preferDbPrice?: boolean }
  ) => Promise<VerifiedLivePriceResult | UnavailableLivePriceResult>;
}

const toIso = (val: unknown): string => {
  if (val === null || val === undefined) return '';
  if (val instanceof Date) return val.toISOString();
  return String(val);
};

function mapWithdrawalRow(
  row: Record<string, unknown>,
  approvals: WithdrawalApproval[] = []
): WithdrawalRequest {
  return {
    id: String(row.id),
    userId: String(row.user_id),
    assetSymbol: String(row.asset_symbol),
    networkCode: String(row.network_code),
    destinationAddress: String(row.destination_address),
    memoOrTag: row.memo_or_tag ? String(row.memo_or_tag) : null,
    grossAmount: Number(row.gross_amount),
    networkFee: Number(row.network_fee),
    platformFee: Number(row.platform_fee),
    netAmount: Number(row.net_amount),
    twoFactorVerified: Boolean(row.two_factor_verified),
    riskLevel: String(row.risk_level) as RiskLevel,
    kytStatus: String(row.kyt_status) as KytStatus,
    requiredApprovals: Number(row.required_approvals) === 2 ? 2 : 1,
    approvals,
    custodyTxId: row.custody_tx_id ? String(row.custody_tx_id) : null,
    txHash: row.tx_hash ? String(row.tx_hash) : null,
    confirmations: Number(row.confirmations ?? 0),
    requiredConfirmations: Number(row.required_confirmations ?? 1),
    status: String(row.status) as WithdrawalStatus,
    failureReason: row.failure_reason ? String(row.failure_reason) : null,
    rejectionReason: row.rejection_reason ? String(row.rejection_reason) : null,
    idempotencyKey: String(row.idempotency_key),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

function classifyPgError(err: unknown): { status: number; code: string; message: string } | null {
  if (!err || typeof err !== 'object') return null;
  const e = err as { code?: string; message?: string };
  const msg = e.message ?? 'Database operation failed.';
  if (e.code === '23505') {
    return { status: 409, code: 'CONFLICT', message: 'Duplicate withdrawal or approval conflict.' };
  }
  if (e.code === '22P02') {
    return { status: 400, code: 'VALIDATION_ERROR', message: 'Malformed identifier format.' };
  }
  if (e.code === 'P0001') {
    const isConflict = /closed|suspended|immutable|terminal|cannot create/i.test(msg);
    return {
      status: isConflict ? 409 : 400,
      code: isConflict ? 'CONFLICT' : 'VALIDATION_ERROR',
      message: msg,
    };
  }
  return null;
}

export function createWithdrawalsRouter(options?: WithdrawalsRouterOptions): Router {
  const router = Router();
  const auth = options?.authMiddleware ?? requireAuth;
  const preferDbPrice = options?.preferDbPrice ?? false;
  const getAssetUsdtPrice =
    options?.getAssetUsdtPriceFn ??
    ((asset: string, opts?: { maxAgeSeconds?: number; preferDbPrice?: boolean }) =>
      getAssetUsdtLivePrice(asset, { preferDbPrice, ...opts }));

  const verifyUserPassword = async (email: string, password: string): Promise<boolean> => {
    if (options?.verifyPasswordFn) {
      return options.verifyPasswordFn(email, password);
    }
    const authClient = getSupabaseAuthClient();
    const adminClient = getSupabaseAdminClient();
    if (!authClient || !adminClient) {
      return false;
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

  async function loadApprovalsMap(client: PoolClient, withdrawalIds: string[]) {
    const map = new Map<string, WithdrawalApproval[]>();
    if (withdrawalIds.length === 0) return map;

    const res = await client.query<{
      withdrawal_id: string;
      admin_user_id: string;
      decision: 'approved' | 'rejected';
      note: string | null;
      created_at: string;
      admin_name: string | null;
      admin_role: AppRole | null;
    }>(
      `SELECT wa.withdrawal_id, wa.admin_user_id, wa.decision, wa.note,
              wa.created_at::text AS created_at,
              p.full_name AS admin_name,
              ur.role AS admin_role
       FROM public.withdrawal_approvals wa
       LEFT JOIN public.profiles p ON p.id = wa.admin_user_id
       LEFT JOIN public.user_roles ur ON ur.user_id = wa.admin_user_id
       WHERE wa.withdrawal_id = ANY($1::uuid[])
       ORDER BY wa.created_at ASC`,
      [withdrawalIds]
    );

    for (const r of res.rows) {
      const list = map.get(r.withdrawal_id) ?? [];
      list.push({
        adminUserId: r.admin_user_id,
        adminLabel: r.admin_name || 'Administrator',
        role: r.admin_role || 'finance_admin',
        decision: r.decision,
        note: r.note ?? '',
        createdAt: toIso(r.created_at),
      });
      map.set(r.withdrawal_id, list);
    }
    return map;
  }

  // Customer: list own withdrawals
  router.get(
    '/withdrawals',
    auth,
    asyncHandler(async (req, res) => {
      const userId = req.auth!.userId;
      const rows = await runInTx(async (client) => {
        const wdRes = await client.query(
          `SELECT * FROM public.withdrawals WHERE user_id = $1 ORDER BY created_at DESC LIMIT 200`,
          [userId]
        );
        const ids = wdRes.rows.map((r) => String(r.id));
        const approvalsMap = await loadApprovalsMap(client, ids);
        return wdRes.rows.map((r) => mapWithdrawalRow(r, approvalsMap.get(String(r.id)) ?? []));
      });
      res.json({ ok: true, data: rows });
    })
  );

  // Customer: submit withdrawal request (canonical & legacy path aliases)
  const submitWithdrawalHandler = asyncHandler(async (req, res) => {
    const actor = req.auth!;
    const {
      assetSymbol,
      networkCode,
      destinationAddress,
      memoOrTag,
      grossAmount,
      amount,
      twoFactorCode,
      currentPassword,
      idempotencyKey,
    } = req.body ?? {};

    const cleanedAsset = typeof assetSymbol === 'string' ? assetSymbol.trim().toUpperCase() : '';
    const cleanedNet = typeof networkCode === 'string' ? networkCode.trim().toUpperCase() : '';
    const cleanedAddr = typeof destinationAddress === 'string' ? destinationAddress.trim() : '';
    const cleanedMemo = typeof memoOrTag === 'string' && memoOrTag.trim() ? memoOrTag.trim() : null;
    const cleaned2fa = typeof twoFactorCode === 'string' ? twoFactorCode.trim() : '';
    const cleanedPassword = typeof currentPassword === 'string' ? currentPassword : '';
    const rawAmount = grossAmount !== undefined ? grossAmount : amount;

    if (!cleanedAsset || !cleanedNet || !cleanedAddr) {
      res.status(400).json({
        ok: false,
        code: 'VALIDATION_ERROR',
        message: 'assetSymbol, networkCode, and destinationAddress are required.',
      });
      return;
    }

    let grossScaled: bigint;
    try {
      if (rawAmount === undefined || rawAmount === null || rawAmount === '') throw new Error('empty');
      grossScaled = parseToScaled(typeof rawAmount === 'number' || typeof rawAmount === 'string' ? rawAmount : String(rawAmount));
      if (grossScaled <= 0n) throw new Error('non-positive');
    } catch {
      res.status(400).json({
        ok: false,
        code: 'VALIDATION_ERROR',
        message: 'Enter a valid positive withdrawal amount.',
      });
      return;
    }

    const idem = extractIdempotencyKey(req);
    if (!idem || !idem.ok) {
      res.status(idem?.status ?? 400).json({
        ok: false,
        code: idem?.code ?? 'VALIDATION_ERROR',
        message: idem?.message ?? 'idempotencyKey is required.',
      });
      return;
    }
    const cleanedIdem = idem.key;

    // Best-effort live USDT valuation for risk telemetry on the withdrawal record
    let estimatedUsdtPrice = cleanedAsset === 'USDT' ? 1 : 0;
    let priceUnavailableForRisk = false;
    if (cleanedAsset !== 'USDT') {
      const live = await getAssetUsdtPrice(cleanedAsset, { maxAgeSeconds: 120, preferDbPrice });
      if (live.ok) {
        estimatedUsdtPrice = live.price;
      } else {
        priceUnavailableForRisk = true;
      }
    }

    try {
      const idemOutcome = await runInTx(async (client) => {
        return executeWithIdempotency({
          client,
          scope: 'withdrawal_submit',
          actorId: actor.userId,
          idempotencyKey: cleanedIdem,
          payload: {
            assetSymbol: cleanedAsset,
            networkCode: cleanedNet,
            destinationAddress: cleanedAddr,
            memoOrTag: cleanedMemo,
            grossAmount: scaledToFixed(roundScaled(grossScaled, 8), 8),
          },
          run: async () => {
            await client.query('SELECT public.acquire_user_account_lock($1)', [actor.userId]);

            const existingRes = await client.query(
              `SELECT * FROM public.withdrawals WHERE idempotency_key = $1 LIMIT 1`,
              [cleanedIdem]
            );
            if (existingRes.rows.length > 0) {
              const existing = existingRes.rows[0];
              if (String(existing.user_id) !== actor.userId) {
                return { status: 409, code: 'CONFLICT', message: 'Idempotency key belongs to another account.' } as const;
              }
              const approvalsMap = await loadApprovalsMap(client, [String(existing.id)]);
              const wdData = mapWithdrawalRow(existing, approvalsMap.get(String(existing.id)) ?? []);
              return {
                status: 200,
                data: wdData,
                responseBody: { ok: true, data: wdData },
              } as const;
            }

            const [profRes, netRes] = await Promise.all([
              client.query<{
                email: string;
                account_status: AccountStatus;
                kyc_status: KycStatus;
                totp_enabled: boolean;
                totp_secret_encrypted: string | null;
                totp_last_used_step: string | number | null;
              }>(
                `SELECT email, account_status, kyc_status, totp_enabled,
                        totp_secret_encrypted, totp_last_used_step
                 FROM public.profiles
                 WHERE id = $1
                 FOR UPDATE`,
                [actor.userId]
              ),
              client.query<{
                code: string;
                asset_symbol: string;
                required_confirmations: number;
                min_withdrawal: string;
                network_fee: string;
                platform_fee: string;
                address_regex: string;
                memo_required: boolean;
                is_withdrawal_enabled: boolean;
              }>(
                `SELECT code, asset_symbol, required_confirmations,
                        min_withdrawal::text AS min_withdrawal,
                        network_fee::text AS network_fee,
                        platform_fee::text AS platform_fee,
                        address_regex, memo_required, is_withdrawal_enabled
                 FROM public.networks
                 WHERE UPPER(asset_symbol) = $1 AND UPPER(code) = $2
                 LIMIT 1`,
                [cleanedAsset, cleanedNet]
              ),
            ]);

            const profile = profRes.rows[0];
            if (!profile || profile.account_status !== 'active') {
              return {
                status: 403,
                code: 'ACCOUNT_INACTIVE',
                message: `Account is ${profile?.account_status ?? 'inactive'}. Withdrawals are disabled.`,
              } as const;
            }
            if (profile.kyc_status !== 'approved') {
              return {
                status: 403,
                code: 'KYC_REQUIRED',
                message: 'Approved KYC verification is required before withdrawing funds.',
              } as const;
            }

            const hasGenuineTotp = Boolean(profile.totp_enabled && profile.totp_secret_encrypted);
            let twoFactorVerified = false;
            let matchedTotpStep: number | null = null;

            if (hasGenuineTotp) {
              if (!/^\d{6}$/.test(cleaned2fa)) {
                return {
                  status: 400,
                  code: 'VALIDATION_ERROR',
                  message: 'Enter a valid 6-digit authenticator code.',
                } as const;
              }
              const check = verifyTotpCode({
                encryptedSecret: profile.totp_secret_encrypted!,
                code: cleaned2fa,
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
                      : 'Invalid authenticator verification code.',
                } as const;
              }
              twoFactorVerified = true;
              matchedTotpStep = check.matchedStep;
            } else {
              if (!cleanedPassword) {
                return {
                  status: 400,
                  code: 'PASSWORD_CONFIRMATION_REQUIRED',
                  message: 'Enter your account password to confirm this withdrawal request.',
                } as const;
              }
              const passwordValid = await verifyUserPassword(
                profile.email || actor.email,
                cleanedPassword
              );
              if (!passwordValid) {
                return {
                  status: 401,
                  code: 'INVALID_CURRENT_PASSWORD',
                  message: 'Account password confirmation is incorrect.',
                } as const;
              }
              twoFactorVerified = false;
            }

            const net = netRes.rows[0];
            if (!net || !net.is_withdrawal_enabled) {
              return {
                status: 400,
                code: 'NETWORK_DISABLED',
                message: `Withdrawals on ${cleanedAsset} (${cleanedNet}) are currently unavailable.`,
              } as const;
            }

            if (/\s/.test(cleanedAddr)) {
              return {
                status: 400,
                code: 'VALIDATION_ERROR',
                message: `Destination address cannot contain whitespace.`,
              } as const;
            }

            if (net.address_regex) {
              try {
                const regex = new RegExp(net.address_regex);
                if (!regex.test(cleanedAddr)) {
                  return {
                    status: 400,
                    code: 'VALIDATION_ERROR',
                    message: `Destination address does not match ${net.code} format.`,
                  } as const;
                }
              } catch {
                // Ignore malformed regex in DB
              }
            }

            if (net.memo_required && !cleanedMemo) {
              return {
                status: 400,
                code: 'VALIDATION_ERROR',
                message: `Destination tag/memo is required for ${net.code}.`,
              } as const;
            }

            const roundedGross = roundScaled(grossScaled, 8);
            const minWdScaled = parseToScaled(net.min_withdrawal);
            if (roundedGross < minWdScaled) {
              return {
                status: 400,
                code: 'VALIDATION_ERROR',
                message: `Minimum withdrawal on ${net.code} is ${net.min_withdrawal} ${net.asset_symbol}.`,
              } as const;
            }

            const netFeeScaled = parseToScaled(net.network_fee);
            const platFeeScaled = parseToScaled(net.platform_fee);
            const totalFeesScaled = addScaled(netFeeScaled, platFeeScaled);
            const netAmountScaled = roundScaled(subScaled(roundedGross, totalFeesScaled), 8);
            if (netAmountScaled <= 0n) {
              return {
                status: 400,
                code: 'VALIDATION_ERROR',
                message: 'Withdrawal amount must exceed applicable network and platform fees.',
              } as const;
            }

            const balRes = await client.query<{
              id: string;
              available: string;
              reserved: string;
            }>(
              `SELECT id, available::text AS available, reserved::text AS reserved
               FROM public.wallet_balances
               WHERE user_id = $1 AND asset_symbol = $2
               FOR UPDATE`,
              [actor.userId, net.asset_symbol]
            );
            const balRow = balRes.rows[0];
            const availBefore = parseToScaled(balRow?.available ?? '0');

            if (!balRow || availBefore < roundedGross) {
              return {
                status: 400,
                code: 'INSUFFICIENT_BALANCE',
                message: `Insufficient available ${net.asset_symbol} balance.`,
              } as const;
            }

            const invRes = await client.query<{
              id: string;
              available_amount: string;
              trading_enabled: boolean;
            }>(
              `SELECT id, available_amount::text AS available_amount, trading_enabled
               FROM public.company_inventory
               WHERE asset_symbol = $1
               FOR UPDATE`,
              [net.asset_symbol]
            );
            const invRow = invRes.rows[0];
            const invAvailBefore = parseToScaled(invRow?.available_amount ?? '0');

            if (!invRow || invAvailBefore < roundedGross) {
              return {
                status: 409,
                code: 'INSUFFICIENT_COMPANY_INVENTORY',
                message: `Insufficient company inventory for ${net.asset_symbol}. Available inventory is ${scaledToFixed(invAvailBefore, 8)} ${net.asset_symbol}.`,
              } as const;
            }

            const availAfter = subScaled(availBefore, roundedGross);
            const invAvailAfter = subScaled(invAvailBefore, roundedGross);

            await client.query(
              `UPDATE public.wallet_balances
               SET available = $1, updated_at = NOW()
               WHERE id = $2`,
              [scaledToFixed(availAfter, 18), balRow.id]
            );

            await client.query(
              `UPDATE public.company_inventory
               SET available_amount = $1, updated_at = NOW()
               WHERE id = $2`,
              [scaledToFixed(invAvailAfter, 18), invRow.id]
            );

            if (matchedTotpStep !== null) {
              await client.query(
                `UPDATE public.profiles SET totp_last_used_step = $2, updated_at = NOW() WHERE id = $1`,
                [actor.userId, matchedTotpStep]
              );
            }

            const risk = priceUnavailableForRisk
              ? ({ riskLevel: 'medium' as RiskLevel, requiredApprovals: 1 as const })
              : assessWithdrawalRisk({
                  assetSymbol: net.asset_symbol,
                  grossAmount: Number(scaledToFixed(roundedGross, 8)),
                  estimatedUsdtPrice,
                  twoFactorVerified,
                });

            const wdId = crypto.randomUUID();
            const txId = crypto.randomUUID();

            const wdInsert = await client.query(
              `INSERT INTO public.withdrawals (
                 id, user_id, asset_symbol, network_code, destination_address, memo_or_tag,
                 gross_amount, network_fee, platform_fee, net_amount, two_factor_verified,
                 risk_level, kyt_status, required_approvals, confirmations, required_confirmations,
                 status, idempotency_key
               ) VALUES (
                 $1, $2, $3, $4, $5, $6,
                 $7, $8, $9, $10, $11,
                 $12, 'passed', 1, 0, $13,
                 'COMPLETED', $14
               )
               RETURNING *`,
              [
                wdId,
                actor.userId,
                net.asset_symbol,
                net.code,
                cleanedAddr,
                cleanedMemo,
                scaledToFixed(roundedGross, 18),
                scaledToFixed(netFeeScaled, 18),
                scaledToFixed(platFeeScaled, 18),
                scaledToFixed(netAmountScaled, 18),
                twoFactorVerified,
                risk.riskLevel,
                net.required_confirmations,
                cleanedIdem,
              ]
            );

            await client.query(
              `INSERT INTO public.inventory_movements (
                 asset_symbol, movement_type, bucket, delta_amount, balance_after,
                 idempotency_key, summary, created_by
               ) VALUES ($1, 'withdrawal_debit', 'available', $2, $3, $4, $5, $6)`,
              [
                net.asset_symbol,
                scaledToFixed(-roundedGross, 18),
                scaledToFixed(invAvailAfter, 18),
                `wd-inv-${wdId}`,
                `Internal withdrawal ${wdId}: debited ${scaledToFixed(roundedGross, 8)} ${net.asset_symbol} (${net.code}) from available company inventory`,
                actor.userId,
              ]
            );

            await client.query(
              `INSERT INTO public.ledger_transactions (
                 id, user_id, type, reference_id, idempotency_key, source_account, reason_code, summary
               ) VALUES ($1, $2, 'withdrawal_settle', $3, $4, 'customer_available', 'INTERNAL_WITHDRAWAL_PROCESSED', $5)`,
              [
                txId,
                actor.userId,
                wdId,
                `wd-settle-${wdId}`,
                `Withdrawal processed internally: ${scaledToFixed(netAmountScaled, 8)} ${net.asset_symbol} net + ${scaledToFixed(netFeeScaled, 8)} network fee + ${scaledToFixed(platFeeScaled, 8)} platform fee (gross ${scaledToFixed(roundedGross, 8)} ${net.asset_symbol}, ${net.code})`,
              ]
            );

            await client.query(
              `INSERT INTO public.ledger_entries (
                 transaction_id, user_id, asset_symbol, bucket, delta_amount, balance_after, entry_role
               ) VALUES ($1, $2, $3, 'available', $4, $5, 'debit_available_withdrawal')`,
              [
                txId,
                actor.userId,
                net.asset_symbol,
                scaledToFixed(-roundedGross, 18),
                scaledToFixed(availAfter, 18),
              ]
            );

            await client.query(
              `INSERT INTO public.notifications (user_id, title, message, category)
               VALUES ($1, $2, $3, 'Withdrawal')`,
              [
                actor.userId,
                `Withdrawal Approved (${net.asset_symbol})`,
                `Your withdrawal of ${scaledToFixed(roundedGross, 8)} ${net.asset_symbol} (${net.code}) has been approved internally. Your account balance has been updated.`,
              ]
            );

            const createdWd = mapWithdrawalRow(wdInsert.rows[0], []);
            return {
              status: 201,
              data: createdWd,
              responseBody: { ok: true, data: createdWd },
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

      dispatchPushPostCommit(
        actor.userId,
        {
          title: 'Withdrawal Processed',
          body: 'Your withdrawal was processed.',
          url: '/transactions',
        },
        options?.sendPushFn
      );

      res.status(outcome.status).json({ ok: true, data: outcome.data });
    } catch (err) {
      const mapped = classifyPgError(err);
      if (mapped) {
        res.status(mapped.status).json({ ok: false, code: mapped.code, message: mapped.message });
        return;
      }
      throw err;
    }
  });

  router.post('/withdrawals', auth, submitWithdrawalHandler);
  router.post('/withdrawals/request', auth, submitWithdrawalHandler);

  // Customer: cancel own pending withdrawal and restore reserve -> available
  router.post(
    '/withdrawals/:id/cancel',
    auth,
    asyncHandler(async (req, res) => {
      const actor = req.auth!;
      const wdId = req.params.id;
      if (!UUID_REGEX.test(wdId)) {
        res.status(404).json({ ok: false, code: 'NOT_FOUND', message: 'Withdrawal record not found.' });
        return;
      }
      const idem = extractIdempotencyKey(req);
      if (!idem || !idem.ok) {
        res.status(idem?.status ?? 400).json({
          ok: false,
          code: idem?.code ?? 'VALIDATION_ERROR',
          message: idem?.message ?? 'idempotencyKey is required.',
        });
        return;
      }

      try {
        const idemOutcome = await runInTx(async (client) => {
          return executeWithIdempotency({
            client,
            scope: 'withdrawal_cancel',
            actorId: actor.userId,
            idempotencyKey: idem.key,
            payload: { withdrawalId: wdId },
            run: async () => {
              await client.query('SELECT public.acquire_user_account_lock($1)', [actor.userId]);

              const wdRes = await client.query(
                `SELECT * FROM public.withdrawals WHERE id = $1 AND user_id = $2 FOR UPDATE`,
                [wdId, actor.userId]
              );
          const wd = wdRes.rows[0];
          if (!wd) {
            return { status: 404, code: 'NOT_FOUND', message: 'Withdrawal record not found.' } as const;
          }
          const status = String(wd.status) as WithdrawalStatus;
          if (status !== 'REQUESTED' && status !== 'RISK_REVIEW' && status !== 'PENDING_ADMIN_APPROVAL') {
            return {
              status: 409,
              code: 'INVALID_TRANSITION',
              message: `Withdrawal cannot be cancelled in status ${status}.`,
            } as const;
          }

          const balRes = await client.query<{
            id: string;
            available: string;
            reserved: string;
          }>(
            `SELECT id, available::text AS available, reserved::text AS reserved
             FROM public.wallet_balances
             WHERE user_id = $1 AND asset_symbol = $2
             FOR UPDATE`,
            [actor.userId, String(wd.asset_symbol)]
          );
          const bal = balRes.rows[0];
          const grossScaled = parseToScaled(String(wd.gross_amount));
          const availBefore = parseToScaled(bal?.available ?? '0');
          const reservedBefore = parseToScaled(bal?.reserved ?? '0');

          if (!bal || reservedBefore < grossScaled) {
            return {
              status: 409,
              code: 'INSUFFICIENT_RESERVED',
              message: 'Reserved balance is insufficient to release withdrawal.',
            } as const;
          }

          const availAfter = addScaled(availBefore, grossScaled);
          const reservedAfter = subScaled(reservedBefore, grossScaled);

          await client.query(
            `UPDATE public.wallet_balances SET available = $1, reserved = $2, updated_at = NOW() WHERE id = $3`,
            [scaledToFixed(availAfter, 18), scaledToFixed(reservedAfter, 18), bal.id]
          );

          const updatedWd = await client.query(
            `UPDATE public.withdrawals
             SET status = 'CANCELLED', updated_at = NOW()
             WHERE id = $1
             RETURNING *`,
            [wdId]
          );

          const txId = crypto.randomUUID();
          await client.query(
            `INSERT INTO public.ledger_transactions (
               id, user_id, type, reference_id, idempotency_key, source_account, reason_code, summary
             ) VALUES ($1, $2, 'withdrawal_release', $3, $4, 'customer_reserved', 'CANCELLED', $5)`,
            [
              txId,
              actor.userId,
              wdId,
              `wd-cancelled-${wdId}`,
              `Withdrawal cancelled: ${scaledToFixed(grossScaled, 8)} ${wd.asset_symbol} returned to available balance`,
            ]
          );

          await client.query(
            `INSERT INTO public.ledger_entries (
               transaction_id, user_id, asset_symbol, bucket, delta_amount, balance_after, entry_role
             ) VALUES
             ($1, $2, $3, 'reserved', $4, $5, 'release_withdrawal_reserve'),
             ($1, $2, $3, 'available', $6, $7, 'restore_available_balance')`,
            [
              txId,
              actor.userId,
              String(wd.asset_symbol),
              scaledToFixed(-grossScaled, 18),
              scaledToFixed(reservedAfter, 18),
              scaledToFixed(grossScaled, 18),
              scaledToFixed(availAfter, 18),
            ]
          );

              const approvalsMap = await loadApprovalsMap(client, [wdId]);
              const cancelledWd = mapWithdrawalRow(updatedWd.rows[0], approvalsMap.get(wdId) ?? []);
              return {
                status: 200,
                data: cancelledWd,
                responseBody: { ok: true, data: cancelledWd },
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
        res.json({ ok: true, data: outcome.data });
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

  // Admin: list all withdrawals
  router.get(
    '/admin/withdrawals',
    auth,
    requireAdmin,
    asyncHandler(async (_req, res) => {
      const rows = await runInTx(async (client) => {
        const wdRes = await client.query(
          `SELECT * FROM public.withdrawals ORDER BY created_at DESC LIMIT 300`
        );
        const ids = wdRes.rows.map((r) => String(r.id));
        const approvalsMap = await loadApprovalsMap(client, ids);
        return wdRes.rows.map((r) => mapWithdrawalRow(r, approvalsMap.get(String(r.id)) ?? []));
      });
      res.json({ ok: true, data: rows });
    })
  );

  // Admin: approve (single-admin review for PENDING_ADMIN_APPROVAL) or reject withdrawal
  router.post(
    '/admin/withdrawals/:id/review',
    auth,
    requireAdmin,
    asyncHandler(async (req, res) => {
      const actor = req.auth!;
      const wdId = req.params.id;
      if (!UUID_REGEX.test(wdId)) {
        res.status(404).json({ ok: false, code: 'NOT_FOUND', message: 'Withdrawal record not found.' });
        return;
      }

      const { decision, note } = req.body ?? {};
      const normalizedDecision =
        decision === 'approve'
          ? 'approved'
          : decision === 'reject'
            ? 'rejected'
            : decision === 'approved' || decision === 'rejected'
              ? decision
              : null;

      if (!normalizedDecision) {
        res.status(400).json({
          ok: false,
          code: 'VALIDATION_ERROR',
          message: 'decision must be approved or rejected.',
        });
        return;
      }

      const cleanedNote = typeof note === 'string' ? note.trim() : '';
      if (normalizedDecision === 'rejected' && !cleanedNote) {
        res.status(400).json({
          ok: false,
          code: 'VALIDATION_ERROR',
          message: 'A rejection reason is required.',
        });
        return;
      }

      const idem = extractIdempotencyKey(req);
      if (!idem || !idem.ok) {
        res.status(idem?.status ?? 400).json({
          ok: false,
          code: idem?.code ?? 'VALIDATION_ERROR',
          message: idem?.message ?? 'idempotencyKey is required.',
        });
        return;
      }

      try {
        const idemOutcome = await runInTx(async (client) => {
          return executeWithIdempotency({
            client,
            scope: 'withdrawal_review',
            actorId: actor.userId,
            idempotencyKey: idem.key,
            payload: { withdrawalId: wdId, decision: normalizedDecision, note: cleanedNote },
            run: async () => {
              const preRes = await client.query<{ user_id: string }>(
                `SELECT user_id FROM public.withdrawals WHERE id = $1`,
                [wdId]
              );
              if (preRes.rows.length === 0) {
                return { status: 404, code: 'NOT_FOUND', message: 'Withdrawal record not found.' } as const;
              }
              const ownerUserId = String(preRes.rows[0].user_id);

          await client.query('SELECT public.acquire_user_account_lock($1)', [ownerUserId]);

          const wdRes = await client.query(
            `SELECT * FROM public.withdrawals WHERE id = $1 FOR UPDATE`,
            [wdId]
          );
          const wd = wdRes.rows[0];
          if (String(wd.status) !== 'PENDING_ADMIN_APPROVAL') {
            return {
              status: 409,
              code: 'INVALID_TRANSITION',
              message: `Withdrawal cannot be reviewed in status ${wd.status}.`,
            } as const;
          }

          const existingApp = await client.query<{ decision: string }>(
            `SELECT decision FROM public.withdrawal_approvals WHERE withdrawal_id = $1 AND admin_user_id = $2 LIMIT 1`,
            [wdId, actor.userId]
          );
          const hasPriorApprovalByActor = existingApp.rows.length > 0;
          const priorActorDecision = hasPriorApprovalByActor
            ? String(existingApp.rows[0].decision)
            : null;
          const legacyRequiredApprovals = Number(wd.required_approvals);
          const isLegacyDualControl = legacyRequiredApprovals > 1;
          const isTwoFactorVerified = Boolean(wd.two_factor_verified);
          const riskLevel = String(wd.risk_level ?? 'high');
          const singleAdminReviewContext = [
            `risk_level=${riskLevel}`,
            `two_factor_verified=${isTwoFactorVerified}`,
            `legacy_required_approvals=${legacyRequiredApprovals}`,
            ...(isLegacyDualControl ? ['single_admin_override=true'] : []),
            ...(hasPriorApprovalByActor
              ? [`prior_approval_by_same_admin=true`, `prior_decision=${priorActorDecision}`]
              : []),
            ...(!isTwoFactorVerified
              ? ['security_note=2FA not verified; single-admin review replaced legacy dual control']
              : []),
          ].join(', ');

          const profRes = await client.query<{ public_user_id: string; account_status: AccountStatus }>(
            `SELECT public_user_id, account_status FROM public.profiles WHERE id = $1 FOR KEY SHARE`,
            [ownerUserId]
          );
          const customer = profRes.rows[0];

          // Preserve any existing approval row (UNIQUE (withdrawal_id, admin_user_id)); record re-review in append-only admin_audit_logs
          if (!hasPriorApprovalByActor) {
            await client.query(
              `INSERT INTO public.withdrawal_approvals (withdrawal_id, admin_user_id, decision, note)
               VALUES ($1, $2, $3, $4)`,
              [wdId, actor.userId, normalizedDecision, cleanedNote || 'Approved for external settlement']
            );
          }

          if (normalizedDecision === 'rejected') {
            const balRes = await client.query<{ id: string; available: string; reserved: string }>(
              `SELECT id, available::text AS available, reserved::text AS reserved
               FROM public.wallet_balances
               WHERE user_id = $1 AND asset_symbol = $2
               FOR UPDATE`,
              [ownerUserId, String(wd.asset_symbol)]
            );
            const bal = balRes.rows[0];
            const grossScaled = parseToScaled(String(wd.gross_amount));
            const availBefore = parseToScaled(bal?.available ?? '0');
            const reservedBefore = parseToScaled(bal?.reserved ?? '0');

            if (!bal || reservedBefore < grossScaled) {
              return {
                status: 409,
                code: 'INSUFFICIENT_RESERVED',
                message: 'Reserved balance missing for withdrawal release.',
              } as const;
            }

            const availAfter = addScaled(availBefore, grossScaled);
            const reservedAfter = subScaled(reservedBefore, grossScaled);

            await client.query(
              `UPDATE public.wallet_balances SET available = $1, reserved = $2, updated_at = NOW() WHERE id = $3`,
              [scaledToFixed(availAfter, 18), scaledToFixed(reservedAfter, 18), bal.id]
            );

            const updatedWd = await client.query(
              `UPDATE public.withdrawals
               SET status = 'REJECTED', rejection_reason = $2, updated_at = NOW()
               WHERE id = $1
               RETURNING *`,
              [wdId, cleanedNote]
            );

            const txId = crypto.randomUUID();
            await client.query(
              `INSERT INTO public.ledger_transactions (
                 id, user_id, type, reference_id, idempotency_key, source_account, reason_code, summary
               ) VALUES ($1, $2, 'withdrawal_release', $3, $4, 'customer_reserved', 'REJECTED', $5)`,
              [
                txId,
                ownerUserId,
                wdId,
                `wd-rejected-${wdId}`,
                `Withdrawal rejected: ${scaledToFixed(grossScaled, 8)} ${wd.asset_symbol} returned to available (${cleanedNote})`,
              ]
            );

            await client.query(
              `INSERT INTO public.ledger_entries (
                 transaction_id, user_id, asset_symbol, bucket, delta_amount, balance_after, entry_role
               ) VALUES
               ($1, $2, $3, 'reserved', $4, $5, 'release_withdrawal_reserve'),
               ($1, $2, $3, 'available', $6, $7, 'restore_available_balance')`,
              [
                txId,
                ownerUserId,
                String(wd.asset_symbol),
                scaledToFixed(-grossScaled, 18),
                scaledToFixed(reservedAfter, 18),
                scaledToFixed(grossScaled, 18),
                scaledToFixed(availAfter, 18),
              ]
            );

            await client.query(
              `INSERT INTO public.admin_audit_logs (
                 admin_user_id, admin_label, action, affected_user_id, affected_public_user_id,
                 record_type, record_id, details
               ) VALUES ($1, $2, 'WITHDRAWAL_REJECTED', $3, $4, 'withdrawals', $5, $6)`,
              [
                actor.userId,
                `${actor.fullName} (${actor.role})`,
                ownerUserId,
                customer?.public_user_id ?? null,
                wdId,
                `Rejected withdrawal of ${wd.gross_amount} ${wd.asset_symbol}. Reason: ${cleanedNote}. (${singleAdminReviewContext})`,
              ]
            );

            await client.query(
              `INSERT INTO public.notifications (user_id, title, message, category)
               VALUES ($1, $2, $3, 'Withdrawal')`,
              [
                ownerUserId,
                `Withdrawal Rejected (${wd.asset_symbol})`,
                `Your withdrawal request for ${wd.gross_amount} ${wd.asset_symbol} was rejected and reserved funds were restored. Reason: ${cleanedNote}`,
              ]
            );

            const approvalsMap = await loadApprovalsMap(client, [wdId]);
            const rejectedWd = mapWithdrawalRow(updatedWd.rows[0], approvalsMap.get(wdId) ?? []);
            return {
              status: 200,
              data: rejectedWd,
              responseBody: { ok: true, data: rejectedWd },
            } as const;
          }

          // Single-admin review for PENDING_ADMIN_APPROVAL (including legacy required_approvals = 2); never fabricate txHash or COMPLETED
          const countRes = await client.query<{ cnt: string }>(
            `SELECT COUNT(*)::text AS cnt
             FROM public.withdrawal_approvals
             WHERE withdrawal_id = $1 AND decision = 'approved'`,
            [wdId]
          );
          const approvedCount = Number(countRes.rows[0]?.cnt ?? 0);
          const effectiveRequiredApprovals = 1;
          const nextStatus: WithdrawalStatus =
            approvedCount >= effectiveRequiredApprovals ? 'APPROVED' : 'PENDING_ADMIN_APPROVAL';

          const updatedWd = await client.query(
            `UPDATE public.withdrawals
             SET status = $2, updated_at = NOW()
             WHERE id = $1
             RETURNING *`,
            [wdId, nextStatus]
          );

          await client.query(
            `INSERT INTO public.admin_audit_logs (
               admin_user_id, admin_label, action, affected_user_id, affected_public_user_id,
               record_type, record_id, details
             ) VALUES ($1, $2, $3, $4, $5, 'withdrawals', $6, $7)`,
            [
              actor.userId,
              `${actor.fullName} (${actor.role})`,
              nextStatus === 'APPROVED' ? 'WITHDRAWAL_APPROVED' : 'WITHDRAWAL_PARTIAL_APPROVAL',
              ownerUserId,
              customer?.public_user_id ?? null,
              wdId,
              `Recorded approval for ${wd.gross_amount} ${wd.asset_symbol} withdrawal (status: ${nextStatus}). (${singleAdminReviewContext})`,
            ]
          );

          if (nextStatus === 'APPROVED') {
            await client.query(
              `INSERT INTO public.notifications (user_id, title, message, category)
               VALUES ($1, $2, $3, 'Withdrawal')`,
              [
                ownerUserId,
                `Withdrawal Approved (${wd.asset_symbol})`,
                `Your withdrawal for ${wd.net_amount} ${wd.asset_symbol} (${wd.network_code}) is approved and awaiting external settlement by platform operations.`,
              ]
            );
          }

          const approvalsMap = await loadApprovalsMap(client, [wdId]);
          const reviewedWd = mapWithdrawalRow(updatedWd.rows[0], approvalsMap.get(wdId) ?? []);
          return {
            status: 200,
            data: reviewedWd,
            responseBody: { ok: true, data: reviewedWd },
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

        if (outcome.data.status === 'REJECTED') {
          dispatchPushPostCommit(
            outcome.data.userId,
            {
              title: 'Withdrawal Rejected',
              body: 'Your withdrawal request was rejected.',
              url: '/notifications',
            },
            options?.sendPushFn
          );
        } else if (outcome.data.status === 'APPROVED') {
          dispatchPushPostCommit(
            outcome.data.userId,
            {
              title: 'Withdrawal Approved',
              body: 'Your withdrawal was approved.',
              url: '/transactions',
            },
            options?.sendPushFn
          );
        }

        res.json({ ok: true, data: outcome.data });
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

  // Admin: refund an approved/processing/failed withdrawal back to customer available balance
  router.post(
    '/admin/withdrawals/:id/refund',
    auth,
    requireAdmin,
    asyncHandler(async (req, res) => {
      const actor = req.auth!;
      const wdId = req.params.id;
      if (!UUID_REGEX.test(wdId)) {
        res.status(404).json({ ok: false, code: 'NOT_FOUND', message: 'Withdrawal record not found.' });
        return;
      }

      const reason =
        typeof req.body?.reason === 'string' && req.body.reason.trim()
          ? req.body.reason.trim()
          : 'Returned to customer available balance by finance administration';

      const idem = extractIdempotencyKey(req);
      if (!idem || !idem.ok) {
        res.status(idem?.status ?? 400).json({
          ok: false,
          code: idem?.code ?? 'VALIDATION_ERROR',
          message: idem?.message ?? 'idempotencyKey is required.',
        });
        return;
      }

      try {
        const idemOutcome = await runInTx(async (client) => {
          return executeWithIdempotency({
            client,
            scope: 'withdrawal_refund',
            actorId: actor.userId,
            idempotencyKey: idem.key,
            payload: { withdrawalId: wdId, reason },
            run: async () => {
              const preRes = await client.query<{ user_id: string }>(
                `SELECT user_id FROM public.withdrawals WHERE id = $1`,
                [wdId]
              );
              if (preRes.rows.length === 0) {
                return { status: 404, code: 'NOT_FOUND', message: 'Withdrawal record not found.' } as const;
              }
              const ownerUserId = String(preRes.rows[0].user_id);

          await client.query('SELECT public.acquire_user_account_lock($1)', [ownerUserId]);

          const wdRes = await client.query(
            `SELECT * FROM public.withdrawals WHERE id = $1 FOR UPDATE`,
            [wdId]
          );
          const wd = wdRes.rows[0];
          const status = String(wd.status) as WithdrawalStatus;
          if (status !== 'APPROVED' && status !== 'PROCESSING' && status !== 'FAILED') {
            return {
              status: 409,
              code: 'INVALID_TRANSITION',
              message: `Cannot refund withdrawal in status ${status}.`,
            } as const;
          }

          const profRes = await client.query<{ public_user_id: string }>(
            `SELECT public_user_id FROM public.profiles WHERE id = $1 FOR KEY SHARE`,
            [ownerUserId]
          );
          const customer = profRes.rows[0];

          const balRes = await client.query<{ id: string; available: string; reserved: string }>(
            `SELECT id, available::text AS available, reserved::text AS reserved
             FROM public.wallet_balances
             WHERE user_id = $1 AND asset_symbol = $2
             FOR UPDATE`,
            [ownerUserId, String(wd.asset_symbol)]
          );
          const bal = balRes.rows[0];
          const grossScaled = parseToScaled(String(wd.gross_amount));
          const availBefore = parseToScaled(bal?.available ?? '0');
          const reservedBefore = parseToScaled(bal?.reserved ?? '0');

          if (!bal || reservedBefore < grossScaled) {
            return {
              status: 409,
              code: 'INSUFFICIENT_RESERVED',
              message: 'Reserved balance is missing for refund.',
            } as const;
          }

          const availAfter = addScaled(availBefore, grossScaled);
          const reservedAfter = subScaled(reservedBefore, grossScaled);

          await client.query(
            `UPDATE public.wallet_balances SET available = $1, reserved = $2, updated_at = NOW() WHERE id = $3`,
            [scaledToFixed(availAfter, 18), scaledToFixed(reservedAfter, 18), bal.id]
          );

          const updatedWd = await client.query(
            `UPDATE public.withdrawals
             SET status = 'REFUNDED', failure_reason = $2, updated_at = NOW()
             WHERE id = $1
             RETURNING *`,
            [wdId, reason]
          );

          const txId = crypto.randomUUID();
          await client.query(
            `INSERT INTO public.ledger_transactions (
               id, user_id, type, reference_id, idempotency_key, source_account, reason_code, summary
             ) VALUES ($1, $2, 'withdrawal_refund', $3, $4, 'customer_reserved', 'REFUNDED', $5)`,
            [
              txId,
              ownerUserId,
              wdId,
              `wd-refunded-${wdId}`,
              `Withdrawal refunded: ${scaledToFixed(grossScaled, 8)} ${wd.asset_symbol} returned to available (${reason})`,
            ]
          );

          await client.query(
            `INSERT INTO public.ledger_entries (
               transaction_id, user_id, asset_symbol, bucket, delta_amount, balance_after, entry_role
             ) VALUES
             ($1, $2, $3, 'reserved', $4, $5, 'release_withdrawal_reserve'),
             ($1, $2, $3, 'available', $6, $7, 'restore_available_balance')`,
            [
              txId,
              ownerUserId,
              String(wd.asset_symbol),
              scaledToFixed(-grossScaled, 18),
              scaledToFixed(reservedAfter, 18),
              scaledToFixed(grossScaled, 18),
              scaledToFixed(availAfter, 18),
            ]
          );

          await client.query(
            `INSERT INTO public.admin_audit_logs (
               admin_user_id, admin_label, action, affected_user_id, affected_public_user_id,
               record_type, record_id, details
             ) VALUES ($1, $2, 'WITHDRAWAL_REFUNDED', $3, $4, 'withdrawals', $5, $6)`,
            [
              actor.userId,
              `${actor.fullName} (${actor.role})`,
              ownerUserId,
              customer?.public_user_id ?? null,
              wdId,
              `Refunded withdrawal ${wd.gross_amount} ${wd.asset_symbol}. Reason: ${reason}`,
            ]
          );

          await client.query(
            `INSERT INTO public.notifications (user_id, title, message, category)
             VALUES ($1, $2, $3, 'Withdrawal')`,
            [
              ownerUserId,
              `Withdrawal Refunded (${wd.asset_symbol})`,
              `Your reserved withdrawal funds (${wd.gross_amount} ${wd.asset_symbol}) have been refunded to your available balance. Reason: ${reason}`,
            ]
          );

          const approvalsMap = await loadApprovalsMap(client, [wdId]);
          const refundedWd = mapWithdrawalRow(updatedWd.rows[0], approvalsMap.get(wdId) ?? []);
          return {
            status: 200,
            data: refundedWd,
            responseBody: { ok: true, data: refundedWd },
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

        dispatchPushPostCommit(
          outcome.data.userId,
          {
            title: 'Withdrawal Refunded',
            body: 'Your withdrawal was refunded to your available balance.',
            url: '/wallet',
          },
          options?.sendPushFn
        );

        res.json({ ok: true, data: outcome.data });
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

  return router;
}

export default createWithdrawalsRouter();
