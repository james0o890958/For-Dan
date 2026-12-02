import crypto from 'node:crypto';
import { Router, type RequestHandler } from 'express';
import type { Pool, PoolClient } from 'pg';
import { withTransaction } from '../db';
import { requireAuth, requireRole } from '../middleware/auth';
import { asyncHandler } from '../middleware/security';
import {
  getAssetUsdtLivePrice,
  getVerifiedLivePrice,
  type UnavailableLivePriceResult,
  type VerifiedLivePriceResult,
} from '../services/marketFeed';
import {
  addScaled,
  applyBpsScaled,
  divScaled,
  mulScaled,
  parseToScaled,
  roundScaled,
  scaledToFixed,
  scaledToNumber,
  subScaled,
} from '../../src/utils/decimalMath';
import type {
  AccountStatus,
  CompanyInventoryItem,
  ConversionRecord,
  PriceQuoteRecord,
  SpotOrder,
  Trade,
  TradeSide,
} from '../../src/types/domain';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type LivePairPriceFn = (
  pairSymbol: string,
  options?: { maxAgeSeconds?: number; preferDbPrice?: boolean }
) => Promise<VerifiedLivePriceResult | UnavailableLivePriceResult>;

export type LiveAssetUsdtPriceFn = (
  assetSymbol: string,
  options?: { maxAgeSeconds?: number; preferDbPrice?: boolean }
) => Promise<VerifiedLivePriceResult | UnavailableLivePriceResult>;

export interface TradingRouterOptions {
  pool?: Pool;
  authMiddleware?: RequestHandler;
  preferDbPrice?: boolean;
  getLivePriceFn?: LivePairPriceFn;
  getAssetUsdtPriceFn?: LiveAssetUsdtPriceFn;
}

const toIso = (val: unknown): string => {
  if (val === null || val === undefined) return '';
  if (val instanceof Date) return val.toISOString();
  return String(val);
};

function mapSpotOrderRow(row: Record<string, unknown>): SpotOrder {
  return {
    id: String(row.id),
    userId: String(row.user_id),
    pairSymbol: String(row.pair_symbol),
    side: String(row.side) as TradeSide,
    orderType: row.order_type === 'LIMIT' ? 'LIMIT' : 'MARKET',
    limitPrice: null,
    requestedAmount: Number(row.requested_amount),
    reservedAsset: String(row.reserved_asset),
    reservedAmount: Number(row.reserved_amount),
    filledBaseQty: Number(row.filled_base_qty),
    filledQuoteAmount: Number(row.filled_quote_amount),
    feeUsdt: Number(row.fee_usdt),
    venueName: row.venue_name ? String(row.venue_name) : null,
    venueOrderId: row.venue_order_id ? String(row.venue_order_id) : null,
    status: String(row.status) as SpotOrder['status'],
    rejectReason: row.reject_reason ? String(row.reject_reason) : null,
    idempotencyKey: String(row.idempotency_key),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

function mapTradeRow(row: Record<string, unknown>): Trade {
  return {
    id: String(row.id),
    orderId: String(row.order_id),
    userId: String(row.user_id),
    pairSymbol: String(row.pair_symbol),
    side: String(row.side) as TradeSide,
    baseAsset: String(row.base_asset),
    quoteAsset: String(row.quote_asset),
    executedPrice: Number(row.executed_price),
    baseQuantity: Number(row.base_quantity),
    quoteAmount: Number(row.quote_amount),
    feeUsdt: Number(row.fee_usdt),
    totalUsdt: Number(row.total_usdt),
    venueTradeId: row.venue_trade_id ? String(row.venue_trade_id) : '',
    createdAt: toIso(row.created_at),
  };
}

function mapConversionRow(row: Record<string, unknown>): ConversionRecord {
  return {
    id: String(row.id),
    userId: String(row.user_id),
    fromAsset: String(row.from_asset),
    toAsset: String(row.to_asset),
    fromAmount: Number(row.from_amount),
    toAmount: Number(row.to_amount),
    rawRate: Number(row.raw_rate),
    executionRate: Number(row.execution_rate),
    spreadBps: Number(row.spread_bps),
    feeAsset: String(row.fee_asset),
    feeAmount: Number(row.fee_amount),
    quoteId: row.quote_id ? String(row.quote_id) : null,
    idempotencyKey: String(row.idempotency_key),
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

function classifyPgError(err: unknown): { status: number; code: string; message: string } | null {
  if (!err || typeof err !== 'object') return null;
  const e = err as { code?: string; message?: string; constraint?: string };
  const msg = e.message ?? 'Database operation failed.';
  if (e.code === '23505') {
    return { status: 409, code: 'CONFLICT', message: 'Duplicate request conflict (idempotency guard).' };
  }
  if (e.code === '23503') {
    return { status: 400, code: 'VALIDATION_ERROR', message: 'Referenced asset or trading pair not found.' };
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

export function createTradingRouter(options?: TradingRouterOptions): Router {
  const router = Router();
  const auth = options?.authMiddleware ?? requireAuth;
  const preferDbPrice = options?.preferDbPrice ?? false;
  const getLivePrice: LivePairPriceFn =
    options?.getLivePriceFn ??
    ((sym, opts) => getVerifiedLivePrice(sym, { preferDbPrice, ...opts }));
  const getAssetUsdtPrice: LiveAssetUsdtPriceFn =
    options?.getAssetUsdtPriceFn ??
    ((asset, opts) =>
      asset.trim().toUpperCase() === 'USDT'
        ? Promise.resolve({
            ok: true,
            pairSymbol: 'USDT/USDT',
            price: 1,
            priceText: '1',
            sourceName: 'Settlement Peg (USDT)',
            fetchedAt: new Date().toISOString(),
          })
        : options?.getLivePriceFn
          ? options.getLivePriceFn(`${asset.trim().toUpperCase()}/USDT`, opts)
          : getAssetUsdtLivePrice(asset, { preferDbPrice, ...opts }));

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

  // Customer: list own spot orders
  router.get(
    '/trading/orders',
    auth,
    asyncHandler(async (req, res) => {
      const userId = req.auth!.userId;
      const rows = await runInTx(async (client) => {
        const result = await client.query(
          `SELECT * FROM public.spot_orders WHERE user_id = $1 ORDER BY created_at DESC LIMIT 200`,
          [userId]
        );
        return result.rows.map(mapSpotOrderRow);
      });
      res.json({ ok: true, data: rows });
    })
  );

  // Customer: list own spot trades
  router.get(
    '/trading/trades',
    auth,
    asyncHandler(async (req, res) => {
      const userId = req.auth!.userId;
      const rows = await runInTx(async (client) => {
        const result = await client.query(
          `SELECT * FROM public.trades WHERE user_id = $1 ORDER BY created_at DESC LIMIT 200`,
          [userId]
        );
        return result.rows.map(mapTradeRow);
      });
      res.json({ ok: true, data: rows });
    })
  );

  // Customer: list own conversions
  router.get(
    '/trading/conversions',
    auth,
    asyncHandler(async (req, res) => {
      const userId = req.auth!.userId;
      const rows = await runInTx(async (client) => {
        const result = await client.query(
          `SELECT * FROM public.conversions WHERE user_id = $1 ORDER BY created_at DESC LIMIT 200`,
          [userId]
        );
        return result.rows.map(mapConversionRow);
      });
      res.json({ ok: true, data: rows });
    })
  );

  // Admin: list company inventory & trading records
  router.get(
    '/admin/inventory',
    auth,
    requireRole('super_admin', 'finance_admin', 'operations_admin', 'compliance_admin'),
    asyncHandler(async (_req, res) => {
      const data = await runInTx(async (client) => {
        const [invRes, movRes] = await Promise.all([
          client.query(
            `SELECT id, asset_symbol, available_amount::text AS available_amount,
                    reserved_amount::text AS reserved_amount, committed_amount::text AS committed_amount,
                    min_threshold::text AS min_threshold, trading_enabled, updated_at::text AS updated_at
             FROM public.company_inventory
             ORDER BY asset_symbol ASC`
          ),
          client.query(
            `SELECT id, asset_symbol, movement_type, bucket, delta_amount::text AS delta_amount,
                    balance_after::text AS balance_after, summary, created_by, created_at::text AS created_at
             FROM public.inventory_movements
             ORDER BY created_at DESC
             LIMIT 150`
          ),
        ]);
        return {
          inventory: invRes.rows.map(mapInventoryRow),
          movements: movRes.rows.map((m) => ({
            id: String(m.id),
            assetSymbol: String(m.asset_symbol),
            movementType: String(m.movement_type),
            bucket: String(m.bucket),
            deltaAmount: Number(m.delta_amount),
            balanceAfter: Number(m.balance_after),
            summary: String(m.summary),
            createdBy: m.created_by ? String(m.created_by) : null,
            createdAt: toIso(m.created_at),
          })),
        };
      });
      res.json({ ok: true, data });
    })
  );

  router.get(
    '/admin/trading/summary',
    auth,
    requireRole('super_admin', 'finance_admin', 'operations_admin', 'compliance_admin'),
    asyncHandler(async (_req, res) => {
      const data = await runInTx(async (client) => {
        const [ordersRes, tradesRes, convRes] = await Promise.all([
          client.query(`SELECT * FROM public.spot_orders ORDER BY created_at DESC LIMIT 200`),
          client.query(`SELECT * FROM public.trades ORDER BY created_at DESC LIMIT 200`),
          client.query(`SELECT * FROM public.conversions ORDER BY created_at DESC LIMIT 200`),
        ]);
        return {
          spotOrders: ordersRes.rows.map(mapSpotOrderRow),
          trades: tradesRes.rows.map(mapTradeRow),
          conversions: convRes.rows.map(mapConversionRow),
        };
      });
      res.json({ ok: true, data });
    })
  );

  // Customer: generate short-lived server-locked quote for buy, sell, or convert
  router.post(
    '/trading/quote',
    auth,
    asyncHandler(async (req, res) => {
      const actor = req.auth!;
      const { kind, pairSymbol, fromAsset, toAsset, amount } = req.body ?? {};
      const quoteKind = kind === 'buy' || kind === 'sell' || kind === 'convert' ? kind : null;

      let parsedAmountScaled: bigint;
      try {
        if (amount === undefined || amount === null || amount === '') {
          throw new Error('Empty amount');
        }
        parsedAmountScaled = parseToScaled(typeof amount === 'number' || typeof amount === 'string' ? amount : String(amount));
        if (parsedAmountScaled <= 0n) throw new Error('Non-positive amount');
      } catch {
        res.status(400).json({
          ok: false,
          code: 'VALIDATION_ERROR',
          message: 'Enter a valid positive amount.',
        });
        return;
      }

      if (!quoteKind) {
        res.status(400).json({
          ok: false,
          code: 'VALIDATION_ERROR',
          message: 'quote kind must be buy, sell, or convert.',
        });
        return;
      }

      if (quoteKind === 'buy' || quoteKind === 'sell') {
        const cleanedPair = typeof pairSymbol === 'string' ? pairSymbol.trim().toUpperCase() : '';
        if (!cleanedPair) {
          res.status(400).json({
            ok: false,
            code: 'VALIDATION_ERROR',
            message: 'pairSymbol is required for buy and sell quotes.',
          });
          return;
        }

        const setup = await runInTx(async (client) => {
          const [profRes, pairRes] = await Promise.all([
            client.query<{ account_status: AccountStatus }>(
              `SELECT account_status FROM public.profiles WHERE id = $1 LIMIT 1`,
              [actor.userId]
            ),
            client.query<{
              symbol: string;
              base_asset: string;
              quote_asset: string;
              fee_rate: string;
              min_order_usdt: string;
              max_order_usdt: string;
              buy_spread_bps: number;
              sell_spread_bps: number;
              max_price_age_seconds: number;
              quote_ttl_seconds: number;
              is_enabled: boolean;
              buy_enabled: boolean;
              sell_enabled: boolean;
            }>(
              `SELECT symbol, base_asset, quote_asset, fee_rate::text AS fee_rate,
                      min_order_usdt::text AS min_order_usdt, max_order_usdt::text AS max_order_usdt,
                      buy_spread_bps, sell_spread_bps, max_price_age_seconds, quote_ttl_seconds,
                      is_enabled, buy_enabled, sell_enabled
               FROM public.trading_pairs
               WHERE UPPER(symbol) = $1
               LIMIT 1`,
              [cleanedPair]
            ),
          ]);

          const profile = profRes.rows[0];
          const pair = pairRes.rows[0];
          if (!profile || profile.account_status !== 'active') {
            return {
              errorStatus: 403,
              errorCode: 'ACCOUNT_INACTIVE',
              errorMessage: 'Active account is required to request trading quotes.',
            } as const;
          }
          if (!pair || !pair.is_enabled) {
            return {
              errorStatus: 400,
              errorCode: 'PAIR_DISABLED',
              errorMessage: `Trading pair ${cleanedPair} is not enabled.`,
            } as const;
          }
          if (quoteKind === 'buy' && !pair.buy_enabled) {
            return {
              errorStatus: 400,
              errorCode: 'SIDE_DISABLED',
              errorMessage: `Buy orders for ${pair.symbol} are currently disabled.`,
            } as const;
          }
          if (quoteKind === 'sell' && !pair.sell_enabled) {
            return {
              errorStatus: 400,
              errorCode: 'SIDE_DISABLED',
              errorMessage: `Sell orders for ${pair.symbol} are currently disabled.`,
            } as const;
          }

          const [assetsRes, balRes, invRes] = await Promise.all([
            client.query<{ symbol: string; decimals: number; is_enabled: boolean }>(
              `SELECT symbol, decimals, is_enabled FROM public.assets WHERE symbol = ANY($1::varchar[])`,
              [[pair.base_asset, pair.quote_asset]]
            ),
            client.query<{ asset_symbol: string; available: string }>(
              `SELECT asset_symbol, available::text AS available
               FROM public.wallet_balances
               WHERE user_id = $1 AND asset_symbol = ANY($2::varchar[])`,
              [actor.userId, [pair.base_asset, pair.quote_asset]]
            ),
            client.query<{ asset_symbol: string; available_amount: string; trading_enabled: boolean }>(
              `SELECT asset_symbol, available_amount::text AS available_amount, trading_enabled
               FROM public.company_inventory
               WHERE asset_symbol = ANY($1::varchar[])`,
              [[pair.base_asset, pair.quote_asset]]
            ),
          ]);

          return {
            pair,
            assets: assetsRes.rows,
            balances: balRes.rows,
            inventory: invRes.rows,
          } as const;
        });

        if ('errorStatus' in setup && setup.errorStatus) {
          res.status(setup.errorStatus).json({
            ok: false,
            code: setup.errorCode,
            message: setup.errorMessage,
          });
          return;
        }

        if (!('pair' in setup)) return;
        const { pair, assets, balances, inventory } = setup;
        const baseAssetMeta = assets.find((a) => a.symbol === pair.base_asset);
        const quoteAssetMeta = assets.find((a) => a.symbol === pair.quote_asset);
        if (!baseAssetMeta?.is_enabled || !quoteAssetMeta?.is_enabled) {
          res.status(400).json({
            ok: false,
            code: 'ASSET_DISABLED',
            message: `Both ${pair.base_asset} and ${pair.quote_asset} must be enabled to trade ${pair.symbol}.`,
          });
          return;
        }

        const live = await getLivePrice(pair.symbol, {
          maxAgeSeconds: pair.max_price_age_seconds,
          preferDbPrice,
        });
        if (!live.ok) {
          res.status(503).json({
            ok: false,
            code: live.code,
            message: live.message,
          });
          return;
        }

        const rawPriceScaled = parseToScaled(live.priceText || live.price);
        const spreadBps = quoteKind === 'buy' ? pair.buy_spread_bps : pair.sell_spread_bps;
        const execPriceScaled = applyBpsScaled(
          rawPriceScaled,
          spreadBps,
          quoteKind === 'buy' ? 'markup' : 'markdown'
        );
        const feeRateScaled = parseToScaled(pair.fee_rate);
        const minUsdtScaled = parseToScaled(pair.min_order_usdt);
        const maxUsdtScaled = parseToScaled(pair.max_order_usdt);

        const spendAsset = quoteKind === 'buy' ? pair.quote_asset : pair.base_asset;
        const receiveAsset = quoteKind === 'buy' ? pair.base_asset : pair.quote_asset;

        let feeUsdtScaled: bigint;
        let receiveAmountScaled: bigint;
        let quoteValueUsdtScaled: bigint;

        if (quoteKind === 'buy') {
          quoteValueUsdtScaled = roundScaled(parsedAmountScaled, 8);
          feeUsdtScaled = roundScaled(mulScaled(quoteValueUsdtScaled, feeRateScaled), 8);
          const netUsdtScaled = subScaled(quoteValueUsdtScaled, feeUsdtScaled);
          if (netUsdtScaled <= 0n) {
            res.status(400).json({ ok: false, code: 'VALIDATION_ERROR', message: 'Order amount too small after fees.' });
            return;
          }
          receiveAmountScaled = roundScaled(
            divScaled(netUsdtScaled, execPriceScaled),
            baseAssetMeta.decimals
          );
        } else {
          const baseSoldScaled = roundScaled(parsedAmountScaled, baseAssetMeta.decimals);
          quoteValueUsdtScaled = roundScaled(mulScaled(baseSoldScaled, execPriceScaled), 8);
          feeUsdtScaled = roundScaled(mulScaled(quoteValueUsdtScaled, feeRateScaled), 8);
          receiveAmountScaled = roundScaled(
            subScaled(quoteValueUsdtScaled, feeUsdtScaled),
            quoteAssetMeta.decimals
          );
        }

        if (receiveAmountScaled <= 0n) {
          res.status(400).json({
            ok: false,
            code: 'VALIDATION_ERROR',
            message: 'Calculated receive amount is too small.',
          });
          return;
        }

        if (quoteValueUsdtScaled < minUsdtScaled) {
          res.status(400).json({
            ok: false,
            code: 'MIN_ORDER_NOT_MET',
            message: `Minimum order value for ${pair.symbol} is ${pair.min_order_usdt} USDT.`,
          });
          return;
        }
        if (quoteValueUsdtScaled > maxUsdtScaled) {
          res.status(400).json({
            ok: false,
            code: 'MAX_ORDER_EXCEEDED',
            message: `Maximum order value for ${pair.symbol} is ${pair.max_order_usdt} USDT.`,
          });
          return;
        }

        const custBalRow = balances.find((b) => b.asset_symbol === spendAsset);
        const custAvailScaled = parseToScaled(custBalRow?.available ?? '0');
        if (custAvailScaled < parsedAmountScaled) {
          res.status(400).json({
            ok: false,
            code: 'INSUFFICIENT_BALANCE',
            message: `Insufficient available ${spendAsset} balance.`,
          });
          return;
        }

        const invOutRow = inventory.find((i) => i.asset_symbol === receiveAsset);
        const invAvailScaled = parseToScaled(invOutRow?.available_amount ?? '0');
        if (!invOutRow?.trading_enabled || invAvailScaled < receiveAmountScaled) {
          res.status(409).json({
            ok: false,
            code: 'INSUFFICIENT_COMPANY_INVENTORY',
            message: `Insufficient platform inventory for ${receiveAsset}. Please try a smaller amount or contact support.`,
          });
          return;
        }

        const quoteId = crypto.randomUUID();
        const ttlSeconds = Math.max(5, Math.min(60, pair.quote_ttl_seconds || 15));
        const inserted = await runInTx(async (client) => {
          const qRes = await client.query<{
            id: string;
            expires_at: string;
            created_at: string;
          }>(
            `INSERT INTO public.price_quotes (
               id, user_id, quote_kind, pair_symbol, side, from_asset, to_asset,
               raw_market_price, customer_execution_price, spread_bps, fee_rate,
               source_name, status, expires_at
             ) VALUES (
               $1, $2, 'spot', $3, $4, $5, $6,
               $7, $8, $9, $10,
               $11, 'ACTIVE', NOW() + ($12 || ' seconds')::interval
             )
             RETURNING id, expires_at::text AS expires_at, created_at::text AS created_at`,
            [
              quoteId,
              actor.userId,
              pair.symbol,
              quoteKind,
              spendAsset,
              receiveAsset,
              scaledToFixed(rawPriceScaled, 18),
              scaledToFixed(execPriceScaled, 18),
              spreadBps,
              pair.fee_rate,
              live.sourceName,
              String(ttlSeconds),
            ]
          );
          return qRes.rows[0];
        });

        const quotePayload: PriceQuoteRecord = {
          id: inserted.id,
          userId: actor.userId,
          quoteKind: 'spot',
          pairSymbol: pair.symbol,
          side: quoteKind,
          fromAsset: spendAsset,
          toAsset: receiveAsset,
          fromAmount: scaledToNumber(parsedAmountScaled, 8),
          estimatedToAmount: scaledToNumber(receiveAmountScaled, 8),
          rawMarketPrice: scaledToNumber(rawPriceScaled, 8),
          executionRate: scaledToNumber(execPriceScaled, 8),
          spreadBps,
          feeRate: Number(pair.fee_rate),
          feeAsset: pair.quote_asset,
          estimatedFeeAmount: scaledToNumber(feeUsdtScaled, 8),
          sourceName: live.sourceName,
          status: 'ACTIVE',
          expiresAt: toIso(inserted.expires_at),
          createdAt: toIso(inserted.created_at),
        };

        res.status(201).json({ ok: true, data: quotePayload });
        return;
      }

      // CONVERT quote: any enabled asset -> any other enabled asset
      const cleanedFrom = typeof fromAsset === 'string' ? fromAsset.trim().toUpperCase() : '';
      const cleanedTo = typeof toAsset === 'string' ? toAsset.trim().toUpperCase() : '';
      if (!cleanedFrom || !cleanedTo || cleanedFrom === cleanedTo) {
        res.status(400).json({
          ok: false,
          code: 'VALIDATION_ERROR',
          message: 'Select two distinct supported assets to convert.',
        });
        return;
      }

      const convSetup = await runInTx(async (client) => {
        const [profRes, assetsRes, pairsRes, balRes, invRes] = await Promise.all([
          client.query<{ account_status: AccountStatus }>(
            `SELECT account_status FROM public.profiles WHERE id = $1 LIMIT 1`,
            [actor.userId]
          ),
          client.query<{ symbol: string; decimals: number; is_enabled: boolean }>(
            `SELECT symbol, decimals, is_enabled FROM public.assets WHERE symbol = ANY($1::varchar[])`,
            [[cleanedFrom, cleanedTo]]
          ),
          client.query<{
            symbol: string;
            fee_rate: string;
            buy_spread_bps: number;
            sell_spread_bps: number;
            max_price_age_seconds: number;
            quote_ttl_seconds: number;
            is_enabled: boolean;
          }>(
            `SELECT symbol, fee_rate::text AS fee_rate, buy_spread_bps, sell_spread_bps,
                    max_price_age_seconds, quote_ttl_seconds, is_enabled
             FROM public.trading_pairs
             WHERE base_asset = ANY($1::varchar[]) AND quote_asset = 'USDT'`,
            [[cleanedFrom, cleanedTo]]
          ),
          client.query<{ asset_symbol: string; available: string }>(
            `SELECT asset_symbol, available::text AS available
             FROM public.wallet_balances
             WHERE user_id = $1 AND asset_symbol = $2`,
            [actor.userId, cleanedFrom]
          ),
          client.query<{ asset_symbol: string; available_amount: string; trading_enabled: boolean }>(
            `SELECT asset_symbol, available_amount::text AS available_amount, trading_enabled
             FROM public.company_inventory
             WHERE asset_symbol = $1`,
            [cleanedTo]
          ),
        ]);
        return {
          profile: profRes.rows[0],
          assets: assetsRes.rows,
          pairs: pairsRes.rows,
          balance: balRes.rows[0],
          inventoryOut: invRes.rows[0],
        };
      });

      if (!convSetup.profile || convSetup.profile.account_status !== 'active') {
        res.status(403).json({
          ok: false,
          code: 'ACCOUNT_INACTIVE',
          message: 'Active account is required to convert assets.',
        });
        return;
      }

      const fromMeta = convSetup.assets.find((a) => a.symbol === cleanedFrom);
      const toMeta = convSetup.assets.find((a) => a.symbol === cleanedTo);
      if (!fromMeta?.is_enabled || !toMeta?.is_enabled) {
        res.status(400).json({
          ok: false,
          code: 'ASSET_DISABLED',
          message: `Both ${cleanedFrom} and ${cleanedTo} must be enabled for conversions.`,
        });
        return;
      }

      const fromPair = convSetup.pairs.find((p) => p.symbol === `${cleanedFrom}/USDT`);
      const toPair = convSetup.pairs.find((p) => p.symbol === `${cleanedTo}/USDT`);
      const maxAge = Math.min(
        fromPair?.max_price_age_seconds ?? 30,
        toPair?.max_price_age_seconds ?? 30
      );

      const [fromLive, toLive] = await Promise.all([
        getAssetUsdtPrice(cleanedFrom, { maxAgeSeconds: maxAge, preferDbPrice }),
        getAssetUsdtPrice(cleanedTo, { maxAgeSeconds: maxAge, preferDbPrice }),
      ]);

      if (!fromLive.ok) {
        res.status(503).json({ ok: false, code: fromLive.code, message: fromLive.message });
        return;
      }
      if (!toLive.ok) {
        res.status(503).json({ ok: false, code: toLive.code, message: toLive.message });
        return;
      }

      const fromUsdtScaled = parseToScaled(fromLive.priceText || fromLive.price);
      const toUsdtScaled = parseToScaled(toLive.priceText || toLive.price);
      const rawRateScaled = divScaled(fromUsdtScaled, toUsdtScaled);

      const spreadBps = Math.max(
        fromPair?.sell_spread_bps ?? 35,
        toPair?.buy_spread_bps ?? 35
      );
      const feeRateStr = toPair?.fee_rate ?? fromPair?.fee_rate ?? '0.001';
      const feeRateScaled = parseToScaled(feeRateStr);
      const execRateScaled = applyBpsScaled(rawRateScaled, spreadBps, 'markdown');

      const fromAmountRounded = roundScaled(parsedAmountScaled, fromMeta.decimals);
      const usdEquivalentScaled = mulScaled(fromAmountRounded, fromUsdtScaled);
      if (usdEquivalentScaled < parseToScaled('1')) {
        res.status(400).json({
          ok: false,
          code: 'MIN_ORDER_NOT_MET',
          message: 'Minimum conversion value is 1.00 USDT equivalent.',
        });
        return;
      }
      if (usdEquivalentScaled > parseToScaled('250000')) {
        res.status(400).json({
          ok: false,
          code: 'MAX_ORDER_EXCEEDED',
          message: 'Maximum single conversion value is 250,000 USDT equivalent.',
        });
        return;
      }

      const grossToScaled = mulScaled(fromAmountRounded, execRateScaled);
      const feeAmountScaled = roundScaled(mulScaled(grossToScaled, feeRateScaled), toMeta.decimals);
      const toAmountScaled = roundScaled(subScaled(grossToScaled, feeAmountScaled), toMeta.decimals);
      if (toAmountScaled <= 0n) {
        res.status(400).json({
          ok: false,
          code: 'VALIDATION_ERROR',
          message: 'Converted output amount is too small after fees.',
        });
        return;
      }

      const custFromAvail = parseToScaled(convSetup.balance?.available ?? '0');
      if (custFromAvail < fromAmountRounded) {
        res.status(400).json({
          ok: false,
          code: 'INSUFFICIENT_BALANCE',
          message: `Insufficient available ${cleanedFrom} balance.`,
        });
        return;
      }

      const invToAvail = parseToScaled(convSetup.inventoryOut?.available_amount ?? '0');
      if (!convSetup.inventoryOut?.trading_enabled || invToAvail < toAmountScaled) {
        res.status(409).json({
          ok: false,
          code: 'INSUFFICIENT_COMPANY_INVENTORY',
          message: `Insufficient platform inventory for ${cleanedTo}. Try a smaller conversion amount.`,
        });
        return;
      }

      const quoteId = crypto.randomUUID();
      const ttlSeconds = Math.max(
        5,
        Math.min(60, Math.min(fromPair?.quote_ttl_seconds ?? 15, toPair?.quote_ttl_seconds ?? 15))
      );
      const referencePairSymbol = toPair?.symbol ?? fromPair?.symbol ?? null;

      const inserted = await runInTx(async (client) => {
        const qRes = await client.query<{
          id: string;
          expires_at: string;
          created_at: string;
        }>(
          `INSERT INTO public.price_quotes (
             id, user_id, quote_kind, pair_symbol, side, from_asset, to_asset,
             raw_market_price, customer_execution_price, spread_bps, fee_rate,
             source_name, status, expires_at
           ) VALUES (
             $1, $2, 'convert', $3, 'convert', $4, $5,
             $6, $7, $8, $9,
             $10, 'ACTIVE', NOW() + ($11 || ' seconds')::interval
           )
           RETURNING id, expires_at::text AS expires_at, created_at::text AS created_at`,
          [
            quoteId,
            actor.userId,
            referencePairSymbol,
            cleanedFrom,
            cleanedTo,
            scaledToFixed(rawRateScaled, 18),
            scaledToFixed(execRateScaled, 18),
            spreadBps,
            feeRateStr,
            'Kraken Spot Market Feed',
            String(ttlSeconds),
          ]
        );
        return qRes.rows[0];
      });

      const quotePayload: PriceQuoteRecord = {
        id: inserted.id,
        userId: actor.userId,
        quoteKind: 'convert',
        pairSymbol: `${cleanedFrom}/${cleanedTo}`,
        side: 'convert',
        fromAsset: cleanedFrom,
        toAsset: cleanedTo,
        fromAmount: scaledToNumber(fromAmountRounded, fromMeta.decimals),
        estimatedToAmount: scaledToNumber(toAmountScaled, toMeta.decimals),
        rawMarketPrice: scaledToNumber(rawRateScaled, 8),
        executionRate: scaledToNumber(execRateScaled, 8),
        spreadBps,
        feeRate: Number(feeRateStr),
        feeAsset: cleanedTo,
        estimatedFeeAmount: scaledToNumber(feeAmountScaled, toMeta.decimals),
        sourceName: 'Kraken Spot Market Feed',
        status: 'ACTIVE',
        expiresAt: toIso(inserted.expires_at),
        createdAt: toIso(inserted.created_at),
      };

      res.status(201).json({ ok: true, data: quotePayload });
    })
  );

  // Customer: execute an instant trade or conversion atomically from a locked server quote
  router.post(
    '/trading/execute',
    auth,
    asyncHandler(async (req, res) => {
      const actor = req.auth!;
      const { quoteId, amount, idempotencyKey } = req.body ?? {};
      const cleanedQuoteId = typeof quoteId === 'string' ? quoteId.trim() : '';
      const cleanedIdempotency =
        typeof idempotencyKey === 'string' && idempotencyKey.trim()
          ? idempotencyKey.trim()
          : '';

      if (!UUID_REGEX.test(cleanedQuoteId)) {
        res.status(400).json({ ok: false, code: 'VALIDATION_ERROR', message: 'Valid quoteId is required.' });
        return;
      }
      if (!cleanedIdempotency) {
        res.status(400).json({ ok: false, code: 'VALIDATION_ERROR', message: 'idempotencyKey is required.' });
        return;
      }

      let amountScaled: bigint;
      try {
        if (amount === undefined || amount === null || amount === '') throw new Error('empty');
        amountScaled = parseToScaled(typeof amount === 'number' || typeof amount === 'string' ? amount : String(amount));
        if (amountScaled <= 0n) throw new Error('non-positive');
      } catch {
        res.status(400).json({ ok: false, code: 'VALIDATION_ERROR', message: 'Valid positive amount is required.' });
        return;
      }

      try {
        const outcome = await runInTx(async (client) => {
          await client.query('SELECT public.acquire_user_account_lock($1)', [actor.userId]);

          // Idempotency replay checks before quote consumption
          const [existingSpot, existingConv] = await Promise.all([
            client.query(`SELECT * FROM public.spot_orders WHERE idempotency_key = $1 LIMIT 1`, [
              cleanedIdempotency,
            ]),
            client.query(`SELECT * FROM public.conversions WHERE idempotency_key = $1 LIMIT 1`, [
              cleanedIdempotency,
            ]),
          ]);

          if (existingSpot.rows.length > 0) {
            const ord = mapSpotOrderRow(existingSpot.rows[0]);
            if (ord.userId !== actor.userId) {
              return { status: 409, code: 'CONFLICT', message: 'Idempotency key belongs to another account.' } as const;
            }
            const tradeRes = await client.query(
              `SELECT * FROM public.trades WHERE order_id = $1 LIMIT 1`,
              [ord.id]
            );
            return {
              status: 200,
              data: {
                kind: 'spot' as const,
                idempotentReplay: true,
                order: ord,
                trade: tradeRes.rows[0] ? mapTradeRow(tradeRes.rows[0]) : null,
              },
            } as const;
          }

          if (existingConv.rows.length > 0) {
            const conv = mapConversionRow(existingConv.rows[0]);
            if (conv.userId !== actor.userId) {
              return { status: 409, code: 'CONFLICT', message: 'Idempotency key belongs to another account.' } as const;
            }
            return {
              status: 200,
              data: {
                kind: 'convert' as const,
                idempotentReplay: true,
                conversion: conv,
              },
            } as const;
          }

          const profRes = await client.query<{ account_status: AccountStatus }>(
            `SELECT account_status FROM public.profiles WHERE id = $1 FOR KEY SHARE`,
            [actor.userId]
          );
          const profile = profRes.rows[0];
          if (!profile || profile.account_status !== 'active') {
            return {
              status: 403,
              code: 'ACCOUNT_INACTIVE',
              message: `Account is ${profile?.account_status ?? 'inactive'}. Trading is disabled.`,
            } as const;
          }

          // Atomically consume an ACTIVE, non-expired quote belonging to this user
          const consumeRes = await client.query<{
            id: string;
            user_id: string;
            quote_kind: 'spot' | 'convert';
            pair_symbol: string | null;
            side: 'buy' | 'sell' | 'convert';
            from_asset: string | null;
            to_asset: string | null;
            raw_market_price: string;
            customer_execution_price: string;
            spread_bps: number;
            fee_rate: string;
            source_name: string;
          }>(
            `UPDATE public.price_quotes
             SET status = 'CONSUMED'
             WHERE id = $1
               AND user_id = $2
               AND status = 'ACTIVE'
               AND expires_at > NOW()
             RETURNING id, user_id, quote_kind, pair_symbol, side, from_asset, to_asset,
                       raw_market_price::text AS raw_market_price,
                       customer_execution_price::text AS customer_execution_price,
                       spread_bps, fee_rate::text AS fee_rate, source_name`,
            [cleanedQuoteId, actor.userId]
          );

          if (consumeRes.rows.length === 0) {
            const inspectRes = await client.query<{ status: string; expires_at: string }>(
              `SELECT status, expires_at::text AS expires_at
               FROM public.price_quotes
               WHERE id = $1 AND user_id = $2
               LIMIT 1`,
              [cleanedQuoteId, actor.userId]
            );
            const q = inspectRes.rows[0];
            if (!q) {
              return { status: 404, code: 'QUOTE_NOT_FOUND', message: 'Quote not found.' } as const;
            }
            if (q.status === 'CONSUMED') {
              return {
                status: 409,
                code: 'QUOTE_ALREADY_USED',
                message: 'Quote has already been executed. Request a fresh quote.',
              } as const;
            }
            await client.query(
              `UPDATE public.price_quotes SET status = 'EXPIRED' WHERE id = $1 AND status = 'ACTIVE'`,
              [cleanedQuoteId]
            );
            return {
              status: 409,
              code: 'QUOTE_EXPIRED',
              message: 'Quote expired before execution. Request a fresh quote.',
            } as const;
          }

          const quote = consumeRes.rows[0];
          const isConvert = quote.quote_kind === 'convert' || quote.side === 'convert';

          if (!isConvert) {
            const pairRes = await client.query<{
              symbol: string;
              base_asset: string;
              quote_asset: string;
              min_order_usdt: string;
              max_order_usdt: string;
              is_enabled: boolean;
              buy_enabled: boolean;
              sell_enabled: boolean;
            }>(
              `SELECT symbol, base_asset, quote_asset, min_order_usdt::text AS min_order_usdt,
                      max_order_usdt::text AS max_order_usdt, is_enabled, buy_enabled, sell_enabled
               FROM public.trading_pairs
               WHERE symbol = $1
               LIMIT 1`,
              [quote.pair_symbol]
            );
            const pair = pairRes.rows[0];
            if (!pair || !pair.is_enabled) {
              return { status: 400, code: 'PAIR_DISABLED', message: 'Trading pair is disabled.' } as const;
            }
            if (quote.side === 'buy' && !pair.buy_enabled) {
              return { status: 400, code: 'SIDE_DISABLED', message: `Buying ${pair.symbol} is disabled.` } as const;
            }
            if (quote.side === 'sell' && !pair.sell_enabled) {
              return { status: 400, code: 'SIDE_DISABLED', message: `Selling ${pair.symbol} is disabled.` } as const;
            }

            const assetSymbols = [pair.base_asset, pair.quote_asset].sort();
            const [assetsRes, balRes, invRes] = await Promise.all([
              client.query<{ symbol: string; decimals: number; is_enabled: boolean }>(
                `SELECT symbol, decimals, is_enabled
                 FROM public.assets
                 WHERE symbol = ANY($1::varchar[])
                 ORDER BY symbol ASC`,
                [assetSymbols]
              ),
              client.query<{
                id: string;
                asset_symbol: string;
                available: string;
                reserved: string;
              }>(
                `SELECT id, asset_symbol, available::text AS available, reserved::text AS reserved
                 FROM public.wallet_balances
                 WHERE user_id = $1 AND asset_symbol = ANY($2::varchar[])
                 ORDER BY asset_symbol ASC
                 FOR UPDATE`,
                [actor.userId, assetSymbols]
              ),
              client.query<{
                id: string;
                asset_symbol: string;
                available_amount: string;
                trading_enabled: boolean;
              }>(
                `SELECT id, asset_symbol, available_amount::text AS available_amount, trading_enabled
                 FROM public.company_inventory
                 WHERE asset_symbol = ANY($1::varchar[])
                 ORDER BY asset_symbol ASC
                 FOR UPDATE`,
                [assetSymbols]
              ),
            ]);

            const baseMeta = assetsRes.rows.find((a) => a.symbol === pair.base_asset);
            const quoteMeta = assetsRes.rows.find((a) => a.symbol === pair.quote_asset);
            if (!baseMeta?.is_enabled || !quoteMeta?.is_enabled) {
              return { status: 400, code: 'ASSET_DISABLED', message: 'One or more assets are disabled.' } as const;
            }

            const rawPriceScaled = parseToScaled(quote.raw_market_price);
            const execPriceScaled = parseToScaled(quote.customer_execution_price);
            const feeRateScaled = parseToScaled(quote.fee_rate);

            const spendAsset = quote.side === 'buy' ? pair.quote_asset : pair.base_asset;
            const receiveAsset = quote.side === 'buy' ? pair.base_asset : pair.quote_asset;

            let debitCustomerScaled: bigint;
            let creditCustomerScaled: bigint;
            let baseQtyScaled: bigint;
            let quoteAmountScaled: bigint;
            let feeUsdtScaled: bigint;
            let totalUsdtScaled: bigint;
            let spreadUsdtScaled: bigint;

            if (quote.side === 'buy') {
              const grossUsdt = roundScaled(amountScaled, 8);
              feeUsdtScaled = roundScaled(mulScaled(grossUsdt, feeRateScaled), 8);
              const netForAsset = subScaled(grossUsdt, feeUsdtScaled);
              if (netForAsset <= 0n) {
                return { status: 400, code: 'VALIDATION_ERROR', message: 'Amount too small after fee.' } as const;
              }
              baseQtyScaled = roundScaled(divScaled(netForAsset, execPriceScaled), baseMeta.decimals);
              debitCustomerScaled = grossUsdt;
              creditCustomerScaled = baseQtyScaled;
              quoteAmountScaled = netForAsset;
              totalUsdtScaled = grossUsdt;
              const priceDiff = execPriceScaled > rawPriceScaled ? subScaled(execPriceScaled, rawPriceScaled) : 0n;
              spreadUsdtScaled = roundScaled(mulScaled(baseQtyScaled, priceDiff), 8);
            } else {
              baseQtyScaled = roundScaled(amountScaled, baseMeta.decimals);
              const grossUsdt = roundScaled(mulScaled(baseQtyScaled, execPriceScaled), 8);
              feeUsdtScaled = roundScaled(mulScaled(grossUsdt, feeRateScaled), 8);
              const netUsdt = roundScaled(subScaled(grossUsdt, feeUsdtScaled), quoteMeta.decimals);
              debitCustomerScaled = baseQtyScaled;
              creditCustomerScaled = netUsdt;
              quoteAmountScaled = grossUsdt;
              totalUsdtScaled = netUsdt;
              const priceDiff = rawPriceScaled > execPriceScaled ? subScaled(rawPriceScaled, execPriceScaled) : 0n;
              spreadUsdtScaled = roundScaled(mulScaled(baseQtyScaled, priceDiff), 8);
            }

            if (creditCustomerScaled <= 0n || debitCustomerScaled <= 0n) {
              return { status: 400, code: 'VALIDATION_ERROR', message: 'Resulting trade quantity is zero.' } as const;
            }

            const orderValueUsdt = quote.side === 'buy' ? totalUsdtScaled : quoteAmountScaled;
            if (orderValueUsdt < parseToScaled(pair.min_order_usdt)) {
              return {
                status: 400,
                code: 'MIN_ORDER_NOT_MET',
                message: `Minimum order value for ${pair.symbol} is ${pair.min_order_usdt} USDT.`,
              } as const;
            }
            if (orderValueUsdt > parseToScaled(pair.max_order_usdt)) {
              return {
                status: 400,
                code: 'MAX_ORDER_EXCEEDED',
                message: `Maximum order value for ${pair.symbol} is ${pair.max_order_usdt} USDT.`,
              } as const;
            }

            const spendBalRow = balRes.rows.find((b) => b.asset_symbol === spendAsset);
            const recBalRow = balRes.rows.find((b) => b.asset_symbol === receiveAsset);
            const spendAvailBefore = parseToScaled(spendBalRow?.available ?? '0');
            const recAvailBefore = parseToScaled(recBalRow?.available ?? '0');

            if (spendAvailBefore < debitCustomerScaled) {
              return {
                status: 400,
                code: 'INSUFFICIENT_BALANCE',
                message: `Insufficient available ${spendAsset} balance.`,
              } as const;
            }

            const invOutRow = invRes.rows.find((i) => i.asset_symbol === receiveAsset);
            const invInRow = invRes.rows.find((i) => i.asset_symbol === spendAsset);
            const invOutBefore = parseToScaled(invOutRow?.available_amount ?? '0');
            const invInBefore = parseToScaled(invInRow?.available_amount ?? '0');

            if (!invOutRow?.trading_enabled || invOutBefore < creditCustomerScaled) {
              return {
                status: 409,
                code: 'INSUFFICIENT_COMPANY_INVENTORY',
                message: `Insufficient company inventory for ${receiveAsset}.`,
              } as const;
            }

            const spendAvailAfter = subScaled(spendAvailBefore, debitCustomerScaled);
            const recAvailAfter = addScaled(recAvailBefore, creditCustomerScaled);
            const invOutAfter = subScaled(invOutBefore, creditCustomerScaled);
            const invInAfter = addScaled(invInBefore, debitCustomerScaled);

            // Update customer wallet balances (sorted order already locked)
            for (const item of [
              { asset: spendAsset, nextAvail: spendAvailAfter, existing: spendBalRow },
              { asset: receiveAsset, nextAvail: recAvailAfter, existing: recBalRow },
            ].sort((a, b) => a.asset.localeCompare(b.asset))) {
              if (item.existing) {
                await client.query(
                  `UPDATE public.wallet_balances SET available = $1, updated_at = NOW() WHERE id = $2`,
                  [scaledToFixed(item.nextAvail, 18), item.existing.id]
                );
              } else {
                await client.query(
                  `INSERT INTO public.wallet_balances (user_id, asset_symbol, available, reserved)
                   VALUES ($1, $2, $3, 0)`,
                  [actor.userId, item.asset, scaledToFixed(item.nextAvail, 18)]
                );
              }
            }

            // Update company inventory (sorted order)
            for (const invUpd of [
              { asset: spendAsset, nextAvail: invInAfter },
              { asset: receiveAsset, nextAvail: invOutAfter },
            ].sort((a, b) => a.asset.localeCompare(b.asset))) {
              await client.query(
                `INSERT INTO public.company_inventory (asset_symbol, available_amount, reserved_amount, committed_amount, trading_enabled)
                 VALUES ($1, $2, 0, 0, TRUE)
                 ON CONFLICT (asset_symbol) DO UPDATE SET
                   available_amount = $2,
                   updated_at = NOW()`,
                [invUpd.asset, scaledToFixed(invUpd.nextAvail, 18)]
              );
            }

            const orderId = crypto.randomUUID();
            const tradeId = crypto.randomUUID();
            const txId = crypto.randomUUID();

            const ordRes = await client.query(
              `INSERT INTO public.spot_orders (
                 id, user_id, pair_symbol, side, order_type, requested_amount,
                 reserved_asset, reserved_amount, filled_base_qty, filled_quote_amount,
                 fee_usdt, venue_name, venue_order_id, status, idempotency_key,
                 execution_model, quote_id, raw_market_price, spread_bps, spread_usdt
               ) VALUES (
                 $1, $2, $3, $4, 'MARKET', $5,
                 $6, $7, $8, $9,
                 $10, 'Internal Company Desk', $11, 'FILLED', $12,
                 'COMPANY_INVENTORY', $13, $14, $15, $16
               )
               RETURNING *`,
              [
                orderId,
                actor.userId,
                pair.symbol,
                quote.side,
                scaledToFixed(debitCustomerScaled, 18),
                spendAsset,
                scaledToFixed(debitCustomerScaled, 18),
                scaledToFixed(baseQtyScaled, 18),
                scaledToFixed(quoteAmountScaled, 18),
                scaledToFixed(feeUsdtScaled, 18),
                orderId,
                cleanedIdempotency,
                quote.id,
                scaledToFixed(rawPriceScaled, 18),
                quote.spread_bps,
                scaledToFixed(spreadUsdtScaled, 18),
              ]
            );

            const trRes = await client.query(
              `INSERT INTO public.trades (
                 id, order_id, user_id, pair_symbol, side, base_asset, quote_asset,
                 executed_price, base_quantity, quote_amount, fee_usdt, total_usdt,
                 venue_trade_id, execution_model, quote_id, raw_market_price, spread_bps, spread_usdt
               ) VALUES (
                 $1, $2, $3, $4, $5, $6, $7,
                 $8, $9, $10, $11, $12,
                 $13, 'COMPANY_INVENTORY', $14, $15, $16, $17
               )
               RETURNING *`,
              [
                tradeId,
                orderId,
                actor.userId,
                pair.symbol,
                quote.side,
                pair.base_asset,
                pair.quote_asset,
                scaledToFixed(execPriceScaled, 18),
                scaledToFixed(baseQtyScaled, 18),
                scaledToFixed(quoteAmountScaled, 18),
                scaledToFixed(feeUsdtScaled, 18),
                scaledToFixed(totalUsdtScaled, 18),
                tradeId,
                quote.id,
                scaledToFixed(rawPriceScaled, 18),
                quote.spread_bps,
                scaledToFixed(spreadUsdtScaled, 18),
              ]
            );

            await client.query(
              `INSERT INTO public.inventory_movements (
                 asset_symbol, movement_type, bucket, delta_amount, balance_after,
                 trade_id, idempotency_key, summary, created_by
               ) VALUES
               ($1, 'trade_acquire', 'available', $2, $3, $4, $5, $6, $7),
               ($8, 'trade_debit', 'available', $9, $10, $4, $11, $12, $7)`,
              [
                spendAsset,
                scaledToFixed(debitCustomerScaled, 18),
                scaledToFixed(invInAfter, 18),
                tradeId,
                `inv-acq-${tradeId}`,
                `Acquired ${scaledToFixed(debitCustomerScaled, 8)} ${spendAsset} from ${pair.symbol} ${quote.side}`,
                actor.userId,
                receiveAsset,
                scaledToFixed(-creditCustomerScaled, 18),
                scaledToFixed(invOutAfter, 18),
                `inv-deb-${tradeId}`,
                `Dispatched ${scaledToFixed(creditCustomerScaled, 8)} ${receiveAsset} for ${pair.symbol} ${quote.side}`,
              ]
            );

            await client.query(
              `INSERT INTO public.ledger_transactions (
                 id, user_id, type, reference_id, idempotency_key, source_account, reason_code, summary
               ) VALUES ($1, $2, $3, $4, $5, 'company_inventory_desk', $6, $7)`,
              [
                txId,
                actor.userId,
                quote.side === 'buy' ? 'spot_buy' : 'spot_sell',
                tradeId,
                cleanedIdempotency,
                quote.side === 'buy' ? 'INSTANT_BUY' : 'INSTANT_SELL',
                `${quote.side === 'buy' ? 'Bought' : 'Sold'} ${scaledToFixed(baseQtyScaled, 8)} ${pair.base_asset} on ${pair.symbol} @ ${scaledToFixed(execPriceScaled, 4)} USDT`,
              ]
            );

            await client.query(
              `INSERT INTO public.ledger_entries (
                 transaction_id, user_id, asset_symbol, bucket, delta_amount, balance_after, entry_role
               ) VALUES
               ($1, $2, $3, 'available', $4, $5, $6),
               ($1, $2, $7, 'available', $8, $9, $10)`,
              [
                txId,
                actor.userId,
                spendAsset,
                scaledToFixed(-debitCustomerScaled, 18),
                scaledToFixed(spendAvailAfter, 18),
                quote.side === 'buy' ? 'spot_buy_debit_quote' : 'spot_sell_debit_base',
                receiveAsset,
                scaledToFixed(creditCustomerScaled, 18),
                scaledToFixed(recAvailAfter, 18),
                quote.side === 'buy' ? 'spot_buy_credit_base' : 'spot_sell_credit_quote',
              ]
            );

            await client.query(
              `INSERT INTO public.notifications (user_id, title, message, category)
               VALUES ($1, $2, $3, 'Trade')`,
              [
                actor.userId,
                `${quote.side === 'buy' ? 'Buy' : 'Sell'} Executed (${pair.symbol})`,
                `${quote.side === 'buy' ? 'Purchased' : 'Sold'} ${scaledToFixed(baseQtyScaled, 8)} ${pair.base_asset} at ${scaledToFixed(execPriceScaled, 4)} ${pair.quote_asset}.`,
              ]
            );

            return {
              status: 201,
              data: {
                kind: 'spot' as const,
                idempotentReplay: false,
                order: mapSpotOrderRow(ordRes.rows[0]),
                trade: mapTradeRow(trRes.rows[0]),
              },
            } as const;
          }

          // CONVERT Execution
          const fromAsset = quote.from_asset ?? '';
          const toAsset = quote.to_asset ?? '';
          if (!fromAsset || !toAsset || fromAsset === toAsset) {
            return { status: 400, code: 'VALIDATION_ERROR', message: 'Invalid conversion quote assets.' } as const;
          }

          const assetSymbols = [fromAsset, toAsset].sort();
          const [assetsRes, balRes, invRes] = await Promise.all([
            client.query<{ symbol: string; decimals: number; is_enabled: boolean }>(
              `SELECT symbol, decimals, is_enabled
               FROM public.assets
               WHERE symbol = ANY($1::varchar[])
               ORDER BY symbol ASC`,
              [assetSymbols]
            ),
            client.query<{ id: string; asset_symbol: string; available: string }>(
              `SELECT id, asset_symbol, available::text AS available
               FROM public.wallet_balances
               WHERE user_id = $1 AND asset_symbol = ANY($2::varchar[])
               ORDER BY asset_symbol ASC
               FOR UPDATE`,
              [actor.userId, assetSymbols]
            ),
            client.query<{ id: string; asset_symbol: string; available_amount: string; trading_enabled: boolean }>(
              `SELECT id, asset_symbol, available_amount::text AS available_amount, trading_enabled
               FROM public.company_inventory
               WHERE asset_symbol = ANY($1::varchar[])
               ORDER BY asset_symbol ASC
               FOR UPDATE`,
              [assetSymbols]
            ),
          ]);

          const fromMeta = assetsRes.rows.find((a) => a.symbol === fromAsset);
          const toMeta = assetsRes.rows.find((a) => a.symbol === toAsset);
          if (!fromMeta?.is_enabled || !toMeta?.is_enabled) {
            return { status: 400, code: 'ASSET_DISABLED', message: 'One or more conversion assets are disabled.' } as const;
          }

          const rawRateScaled = parseToScaled(quote.raw_market_price);
          const execRateScaled = parseToScaled(quote.customer_execution_price);
          const feeRateScaled = parseToScaled(quote.fee_rate);

          const fromAmountRounded = roundScaled(amountScaled, fromMeta.decimals);
          const grossToScaled = mulScaled(fromAmountRounded, execRateScaled);
          const feeAmountScaled = roundScaled(mulScaled(grossToScaled, feeRateScaled), toMeta.decimals);
          const toAmountScaled = roundScaled(subScaled(grossToScaled, feeAmountScaled), toMeta.decimals);

          if (fromAmountRounded <= 0n || toAmountScaled <= 0n) {
            return { status: 400, code: 'VALIDATION_ERROR', message: 'Conversion amount is too small.' } as const;
          }

          const fromBalRow = balRes.rows.find((b) => b.asset_symbol === fromAsset);
          const toBalRow = balRes.rows.find((b) => b.asset_symbol === toAsset);
          const fromBalBefore = parseToScaled(fromBalRow?.available ?? '0');
          const toBalBefore = parseToScaled(toBalRow?.available ?? '0');

          if (fromBalBefore < fromAmountRounded) {
            return {
              status: 400,
              code: 'INSUFFICIENT_BALANCE',
              message: `Insufficient available ${fromAsset} balance.`,
            } as const;
          }

          const invOutRow = invRes.rows.find((i) => i.asset_symbol === toAsset);
          const invInRow = invRes.rows.find((i) => i.asset_symbol === fromAsset);
          const invOutBefore = parseToScaled(invOutRow?.available_amount ?? '0');
          const invInBefore = parseToScaled(invInRow?.available_amount ?? '0');

          if (!invOutRow?.trading_enabled || invOutBefore < toAmountScaled) {
            return {
              status: 409,
              code: 'INSUFFICIENT_COMPANY_INVENTORY',
              message: `Insufficient company inventory for ${toAsset}.`,
            } as const;
          }

          const fromBalAfter = subScaled(fromBalBefore, fromAmountRounded);
          const toBalAfter = addScaled(toBalBefore, toAmountScaled);
          const invInAfter = addScaled(invInBefore, fromAmountRounded);
          const invOutAfter = subScaled(invOutBefore, toAmountScaled);

          for (const item of [
            { asset: fromAsset, nextAvail: fromBalAfter, existing: fromBalRow },
            { asset: toAsset, nextAvail: toBalAfter, existing: toBalRow },
          ].sort((a, b) => a.asset.localeCompare(b.asset))) {
            if (item.existing) {
              await client.query(
                `UPDATE public.wallet_balances SET available = $1, updated_at = NOW() WHERE id = $2`,
                [scaledToFixed(item.nextAvail, 18), item.existing.id]
              );
            } else {
              await client.query(
                `INSERT INTO public.wallet_balances (user_id, asset_symbol, available, reserved)
                 VALUES ($1, $2, $3, 0)`,
                [actor.userId, item.asset, scaledToFixed(item.nextAvail, 18)]
              );
            }
          }

          for (const invUpd of [
            { asset: fromAsset, nextAvail: invInAfter },
            { asset: toAsset, nextAvail: invOutAfter },
          ].sort((a, b) => a.asset.localeCompare(b.asset))) {
            await client.query(
              `INSERT INTO public.company_inventory (asset_symbol, available_amount, reserved_amount, committed_amount, trading_enabled)
               VALUES ($1, $2, 0, 0, TRUE)
               ON CONFLICT (asset_symbol) DO UPDATE SET
                 available_amount = $2,
                 updated_at = NOW()`,
              [invUpd.asset, scaledToFixed(invUpd.nextAvail, 18)]
            );
          }

          const conversionId = crypto.randomUUID();
          const txId = crypto.randomUUID();

          const convRes = await client.query(
            `INSERT INTO public.conversions (
               id, user_id, from_asset, to_asset, from_amount, to_amount,
               raw_rate, execution_rate, spread_bps, fee_asset, fee_amount,
               quote_id, idempotency_key
             ) VALUES (
               $1, $2, $3, $4, $5, $6,
               $7, $8, $9, $10, $11,
               $12, $13
             )
             RETURNING *`,
            [
              conversionId,
              actor.userId,
              fromAsset,
              toAsset,
              scaledToFixed(fromAmountRounded, 18),
              scaledToFixed(toAmountScaled, 18),
              scaledToFixed(rawRateScaled, 18),
              scaledToFixed(execRateScaled, 18),
              quote.spread_bps,
              toAsset,
              scaledToFixed(feeAmountScaled, 18),
              quote.id,
              cleanedIdempotency,
            ]
          );

          await client.query(
            `INSERT INTO public.inventory_movements (
               asset_symbol, movement_type, bucket, delta_amount, balance_after,
               idempotency_key, summary, created_by
             ) VALUES
             ($1, 'trade_acquire', 'available', $2, $3, $4, $5, $6),
             ($7, 'trade_debit', 'available', $8, $9, $10, $11, $6)`,
            [
              fromAsset,
              scaledToFixed(fromAmountRounded, 18),
              scaledToFixed(invInAfter, 18),
              `inv-conv-acq-${conversionId}`,
              `Convert ${conversionId}: acquired ${scaledToFixed(fromAmountRounded, 8)} ${fromAsset}`,
              actor.userId,
              toAsset,
              scaledToFixed(-toAmountScaled, 18),
              scaledToFixed(invOutAfter, 18),
              `inv-conv-deb-${conversionId}`,
              `Convert ${conversionId}: dispatched ${scaledToFixed(toAmountScaled, 8)} ${toAsset}`,
            ]
          );

          await client.query(
            `INSERT INTO public.ledger_transactions (
               id, user_id, type, reference_id, idempotency_key, source_account, reason_code, summary
             ) VALUES ($1, $2, 'crypto_convert', $3, $4, 'company_inventory_desk', 'INSTANT_CONVERT', $5)`,
            [
              txId,
              actor.userId,
              conversionId,
              cleanedIdempotency,
              `Converted ${scaledToFixed(fromAmountRounded, 8)} ${fromAsset} to ${scaledToFixed(toAmountScaled, 8)} ${toAsset}`,
            ]
          );

          await client.query(
            `INSERT INTO public.ledger_entries (
               transaction_id, user_id, asset_symbol, bucket, delta_amount, balance_after, entry_role
             ) VALUES
             ($1, $2, $3, 'available', $4, $5, 'convert_debit_source'),
             ($1, $2, $6, 'available', $7, $8, 'convert_credit_target')`,
            [
              txId,
              actor.userId,
              fromAsset,
              scaledToFixed(-fromAmountRounded, 18),
              scaledToFixed(fromBalAfter, 18),
              toAsset,
              scaledToFixed(toAmountScaled, 18),
              scaledToFixed(toBalAfter, 18),
            ]
          );

          await client.query(
            `INSERT INTO public.notifications (user_id, title, message, category)
             VALUES ($1, $2, $3, 'Trade')`,
            [
              actor.userId,
              `Conversion Completed (${fromAsset} → ${toAsset})`,
              `Converted ${scaledToFixed(fromAmountRounded, 8)} ${fromAsset} into ${scaledToFixed(toAmountScaled, 8)} ${toAsset}.`,
            ]
          );

          return {
            status: 201,
            data: {
              kind: 'convert' as const,
              idempotentReplay: false,
              conversion: mapConversionRow(convRes.rows[0]),
            },
          } as const;
        });

        if ('code' in outcome) {
          res.status(outcome.status).json({ ok: false, code: outcome.code, message: outcome.message });
          return;
        }
        res.status(outcome.status).json({ ok: true, data: outcome.data });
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

export default createTradingRouter();
