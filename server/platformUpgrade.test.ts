import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import express, { type RequestHandler } from 'express';
import type { Pool } from 'pg';
import {
  addScaled,
  applyBpsScaled,
  divScaled,
  mulScaled,
  parseToScaled,
  roundHalfUpDiv,
  scaledToFixed,
  scaledToNumber,
  scaledToString,
  subScaled,
} from '../src/utils/decimalMath';
import {
  buildKrakenPairCatalog,
  clearMarketFeedCache,
  fetchAllKrakenTickers,
  resolveKrakenPair,
} from './services/marketFeed';
import {
  evaluateReferralAntiAbuse,
  generateCandidateReferralCode,
  normalizeReferralCodeInput,
} from './routes/referrals';
import { createTradingRouter } from './routes/trading';
import { createWithdrawalsRouter } from './routes/withdrawals';
import { computeTotpCode, encryptTotpSecret } from './services/totp';
import type { AccountStatus, AppRole, KycStatus } from '../src/types/domain';

async function withRouterServer(
  router: express.Router,
  fn: (baseUrl: string) => Promise<void>
): Promise<void> {
  const app = express();
  app.use(express.json());
  app.use('/api', router);
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  try {
    await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve()))
    );
  }
}

test('decimalMath fixed-point arithmetic prevents IEEE-754 drift and preserves 18-decimal precision', () => {
  const a = parseToScaled('0.1');
  const b = parseToScaled('0.2');
  assert.equal(scaledToString(addScaled(a, b)), '0.3');
  assert.equal(scaledToNumber(subScaled(parseToScaled('0.3'), parseToScaled('0.1')), 8), 0.2);

  // High-precision crypto multiplication & division + half-up rounding
  const btcQty = parseToScaled('0.012345678901234567');
  const btcPrice = parseToScaled('95432.125');
  const quoteVal = mulScaled(btcQty, btcPrice);
  assert.equal(scaledToFixed(quoteVal, 8), '1178.17437211');

  const roundTripQty = divScaled(quoteVal, btcPrice);
  assert.equal(scaledToFixed(roundTripQty, 12), '0.012345678901');

  // Scientific notation & basis-point markup/markdown
  const tiny = parseToScaled(1e-7);
  assert.equal(scaledToString(tiny), '0.0000001');
  assert.equal(
    scaledToFixed(applyBpsScaled(parseToScaled('10000'), 35, 'markup'), 2),
    '10035.00'
  );
  assert.equal(
    scaledToFixed(applyBpsScaled(parseToScaled('10000'), 35, 'markdown'), 2),
    '9965.00'
  );

  // Division by zero rejects cleanly
  assert.throws(() => divScaled(parseToScaled(1), 0n), /Division by zero/);
  assert.throws(() => roundHalfUpDiv(1n, 0n), /Division by zero/);
});

test('Kraken AssetPairs discovery resolves BTC/ETH/SOL pairs cleanly and isolates per-pair failures', async () => {
  clearMarketFeedCache();

  const sampleAssetPairs = {
    XXBTZUSDT: {
      altname: 'XBTUSDT',
      wsname: 'XBT/USDT',
      base: 'XXBT',
      quote: 'USDT',
      status: 'online',
    },
    XETHZUSDT: {
      altname: 'ETHUSDT',
      wsname: 'ETH/USDT',
      base: 'XETH',
      quote: 'USDT',
      status: 'online',
    },
    SOLUSDT: {
      altname: 'SOLUSDT',
      wsname: 'SOL/USDT',
      base: 'SOL',
      quote: 'USDT',
      status: 'online',
    },
    'XXBTZUSDT.d': {
      altname: 'XBTUSDT.d',
      wsname: 'XBT/USDT',
      base: 'XXBT',
      quote: 'USDT',
      status: 'online',
    },
    OFFLINEUSDT: {
      altname: 'OFFUSDT',
      wsname: 'OFF/USDT',
      base: 'OFF',
      quote: 'USDT',
      status: 'cancel_only',
    },
  };

  const catalog = buildKrakenPairCatalog(sampleAssetPairs);
  assert.equal(catalog.has('BTC/USDT'), true);
  assert.equal(catalog.get('BTC/USDT')?.krakenKey, 'XXBTZUSDT');
  assert.equal(catalog.has('ETH/USDT'), true);
  assert.equal(catalog.has('SOL/USDT'), true);
  assert.equal(catalog.has('OFF/USDT'), false);

  const mockFetch: typeof fetch = async (input) => {
    const url = typeof input === 'string' ? input : input.toString();
    if (url.includes('/AssetPairs')) {
      return new Response(JSON.stringify({ error: [], result: sampleAssetPairs }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.includes('/Ticker?pair=XXBTZUSDT')) {
      return new Response(
        JSON.stringify({
          error: [],
          result: {
            XXBTZUSDT: {
              c: ['96500.50', '0.1'],
              o: '95000.00',
              h: ['97000.00', '97000.00'],
              l: ['94500.00', '94500.00'],
              v: ['1200.5', '2500.25'],
            },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url.includes('/Ticker?pair=XETHZUSDT')) {
      // Simulate single-pair Kraken error while BTC continues succeeding
      return new Response(
        JSON.stringify({ error: ['EQuery:Unknown asset pair'] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url.includes('/Ticker?pair=SOLUSDT')) {
      return new Response(
        JSON.stringify({
          error: [],
          result: {
            SOLUSDT: {
              c: ['215.40', '1.0'],
              o: '210.00',
              h: ['220.00', '220.00'],
              l: ['208.00', '208.00'],
              v: ['10000', '18500'],
            },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    return new Response(JSON.stringify({ error: ['Not found'] }), { status: 404 });
  };

  const btcResolved = await resolveKrakenPair('BTC/USDT', mockFetch);
  assert.equal(btcResolved.status, 'ok');
  if (btcResolved.status === 'ok') {
    assert.equal(btcResolved.pair.krakenKey, 'XXBTZUSDT');
  }

  const unsupported = await resolveKrakenPair('BNB/USDT', mockFetch);
  assert.equal(unsupported.status, 'unsupported');

  const snapshot = await fetchAllKrakenTickers({
    pairs: ['BTC/USDT', 'ETH/USDT', 'BNB/USDT', 'SOL/USDT'],
    fetchFn: mockFetch,
    skipDb: true,
  });

  assert.equal(snapshot.dataStatus, 'live');
  const bySymbol = new Map(snapshot.tickers.map((t) => [t.symbol, t]));
  assert.equal(bySymbol.get('BTC/USDT')?.dataStatus, 'live');
  assert.equal(bySymbol.get('BTC/USDT')?.price, 96500.5);
  assert.equal(bySymbol.get('SOL/USDT')?.dataStatus, 'live');
  assert.equal(bySymbol.get('SOL/USDT')?.price, 215.4);
  assert.equal(bySymbol.get('ETH/USDT')?.dataStatus, 'unavailable');
  assert.equal(bySymbol.get('BNB/USDT')?.dataStatus, 'unavailable');
  assert.equal(bySymbol.get('BNB/USDT')?.price, 0);
});

test('Referral helpers normalize codes, generate FD- codes, and enforce anti-abuse thresholds', () => {
  const generated = generateCandidateReferralCode();
  assert.match(generated, /^FD-[A-F0-9]{8}$/);
  assert.equal(normalizeReferralCodeInput('  fd-12ab34cd '), 'FD-12AB34CD');
  assert.equal(normalizeReferralCodeInput(null), '');

  const clean = evaluateReferralAntiAbuse({
    inviterAccountStatus: 'active',
    inviterMatchedSameIp24h: false,
    sameIpRegistrations1h: 1,
    sameIpReferrals24h: 0,
  });
  assert.equal(clean.flagged, false);
  assert.equal(clean.reason, null);

  const flaggedSameIp = evaluateReferralAntiAbuse({
    inviterAccountStatus: 'active',
    inviterMatchedSameIp24h: true,
    sameIpRegistrations1h: 1,
    sameIpReferrals24h: 0,
  });
  assert.equal(flaggedSameIp.flagged, true);
  assert.match(flaggedSameIp.reason ?? '', /same IP within 24 hours/);

  const flaggedVelocity = evaluateReferralAntiAbuse({
    inviterAccountStatus: 'active',
    inviterMatchedSameIp24h: false,
    sameIpRegistrations1h: 3,
    sameIpReferrals24h: 2,
  });
  assert.equal(flaggedVelocity.flagged, true);
  assert.match(flaggedVelocity.reason ?? '', /velocity/);
  assert.match(flaggedVelocity.reason ?? '', /Repeated referred signups/);
});

test('Trading router allows unverified KYC buy/sell/convert quote & atomic execution with idempotency', async () => {
  const customerId = '11111111-1111-4111-8111-111111111111';

  const state = {
    profile: {
      id: customerId,
      account_status: 'active' as AccountStatus,
      kyc_status: 'not_submitted' as KycStatus,
    },
    assets: [
      { symbol: 'USDT', decimals: 6, is_enabled: true },
      { symbol: 'BTC', decimals: 8, is_enabled: true },
      { symbol: 'ETH', decimals: 8, is_enabled: true },
    ],
    pairs: [
      {
        symbol: 'BTC/USDT',
        base_asset: 'BTC',
        quote_asset: 'USDT',
        fee_rate: '0.001',
        min_order_usdt: '10',
        max_order_usdt: '250000',
        buy_spread_bps: 25,
        sell_spread_bps: 25,
        max_price_age_seconds: 120,
        quote_ttl_seconds: 30,
        is_enabled: true,
        buy_enabled: true,
        sell_enabled: true,
      },
      {
        symbol: 'ETH/USDT',
        base_asset: 'ETH',
        quote_asset: 'USDT',
        fee_rate: '0.001',
        min_order_usdt: '10',
        max_order_usdt: '250000',
        buy_spread_bps: 25,
        sell_spread_bps: 25,
        max_price_age_seconds: 120,
        quote_ttl_seconds: 30,
        is_enabled: true,
        buy_enabled: true,
        sell_enabled: true,
      },
    ],
    balances: new Map<string, { id: string; available: string; reserved: string }>([
      ['USDT', { id: 'wb-usdt', available: '5000', reserved: '0' }],
      ['BTC', { id: 'wb-btc', available: '0.5', reserved: '0' }],
    ]),
    inventory: new Map<
      string,
      { id: string; available_amount: string; trading_enabled: boolean }
    >([
      ['USDT', { id: 'inv-usdt', available_amount: '100000', trading_enabled: true }],
      ['BTC', { id: 'inv-btc', available_amount: '5', trading_enabled: true }],
      ['ETH', { id: 'inv-eth', available_amount: '25', trading_enabled: true }],
    ]),
    quotes: new Map<string, Record<string, unknown>>(),
    spotOrders: [] as Array<Record<string, unknown>>,
    trades: [] as Array<Record<string, unknown>>,
    conversions: [] as Array<Record<string, unknown>>,
    ledgerTxCount: 0,
    invMovementCount: 0,
    idempotencyRecords: [] as Array<{
      scope: string;
      actor_id: string;
      idempotency_key: string;
      request_hash: string;
      response_status: number;
      response_body: Record<string, unknown>;
    }>,
  };

  const mockClient = {
    async query(sql: string, params: unknown[] = []) {
      const s = sql.replace(/\s+/g, ' ').trim();
      if (s === 'BEGIN' || s === 'COMMIT' || s === 'ROLLBACK') {
        return { rows: [], rowCount: 0 };
      }
      if (s.includes('acquire_user_account_lock') || s.includes('pg_advisory_xact_lock')) {
        return { rows: [{ acquire_user_account_lock: null }], rowCount: 1 };
      }
      if (s.includes('FROM public.payment_idempotency_records')) {
        const found = state.idempotencyRecords.find(
          (r) => r.scope === params[0] && r.idempotency_key === params[1]
        );
        return { rows: found ? [found] : [], rowCount: found ? 1 : 0 };
      }
      if (s.startsWith('INSERT INTO public.payment_idempotency_records')) {
        state.idempotencyRecords.push({
          scope: String(params[0]),
          actor_id: String(params[1]),
          idempotency_key: String(params[2]),
          request_hash: String(params[3]),
          response_status: Number(params[4]),
          response_body: JSON.parse(String(params[5])),
        });
        return { rows: [], rowCount: 1 };
      }
      if (s.startsWith('SELECT account_status FROM public.profiles')) {
        return { rows: [state.profile], rowCount: 1 };
      }
      if (s.includes('FROM public.trading_pairs WHERE UPPER(symbol)')) {
        const sym = String(params[0] ?? '').toUpperCase();
        const found = state.pairs.find((p) => p.symbol === sym);
        return { rows: found ? [found] : [], rowCount: found ? 1 : 0 };
      }
      if (s.includes('FROM public.trading_pairs WHERE symbol = $1')) {
        const sym = String(params[0] ?? '').toUpperCase();
        const found = state.pairs.find((p) => p.symbol === sym);
        return { rows: found ? [found] : [], rowCount: found ? 1 : 0 };
      }
      if (
        s.includes('FROM public.trading_pairs WHERE (base_asset = ANY') ||
        s.includes('FROM public.trading_pairs WHERE base_asset = ANY')
      ) {
        const syms = (params[0] as string[]) ?? [];
        const rows = state.pairs.filter(
          (p) =>
            (syms.includes(p.base_asset) && p.quote_asset === 'USDT') ||
            (syms.includes(p.base_asset) && syms.includes(p.quote_asset))
        );
        return { rows, rowCount: rows.length };
      }
      if (s.includes('FROM public.trading_pairs') && s.includes('LIMIT 1')) {
        const a1 = String(params[0] ?? '').toUpperCase();
        const a2 = String(params[1] ?? '').toUpperCase();
        const found = state.pairs.find((p) => p.base_asset === a1 && p.quote_asset === a2);
        return { rows: found ? [found] : [], rowCount: found ? 1 : 0 };
      }
      if (s.includes('FROM public.assets WHERE symbol = ANY')) {
        const syms = (params[0] as string[]) ?? [];
        const rows = state.assets.filter((a) => syms.includes(a.symbol));
        return { rows, rowCount: rows.length };
      }
      if (s.includes('FROM public.wallet_balances WHERE user_id = $1 AND asset_symbol = ANY')) {
        const syms = (params[1] as string[]) ?? [];
        const rows = syms
          .filter((sym) => state.balances.has(sym))
          .map((sym) => {
            const b = state.balances.get(sym)!;
            return { id: b.id, asset_symbol: sym, available: b.available, reserved: b.reserved };
          });
        return { rows, rowCount: rows.length };
      }
      if (s.includes('FROM public.wallet_balances WHERE user_id = $1 AND asset_symbol = $2')) {
        const sym = String(params[1] ?? '');
        const b = state.balances.get(sym);
        return { rows: b ? [{ id: b.id, available: b.available, reserved: b.reserved }] : [], rowCount: b ? 1 : 0 };
      }
      if (s.includes('FROM public.company_inventory WHERE asset_symbol = ANY')) {
        const syms = (params[0] as string[]) ?? [];
        const rows = syms
          .filter((sym) => state.inventory.has(sym))
          .map((sym) => {
            const r = state.inventory.get(sym)!;
            return { asset_symbol: sym, ...r };
          });
        return { rows, rowCount: rows.length };
      }
      if (s.includes('FROM public.company_inventory WHERE asset_symbol = $1')) {
        const sym = String(params[0] ?? '');
        const r = state.inventory.get(sym);
        return { rows: r ? [{ asset_symbol: sym, ...r }] : [], rowCount: r ? 1 : 0 };
      }
      if (s.startsWith('INSERT INTO public.company_inventory (')) {
        const sym = String(params[0] ?? '');
        const nextAvail = String(params[1] ?? '0');
        const cur = state.inventory.get(sym) ?? { id: `inv-${sym}`, available_amount: '0', trading_enabled: true };
        state.inventory.set(sym, { ...cur, available_amount: nextAvail });
        return { rows: [], rowCount: 1 };
      }
      if (s.startsWith('INSERT INTO public.price_quotes')) {
        const [id, userId] = params;
        const isConvert = s.includes(`'convert'`);
        const record: Record<string, unknown> = isConvert
          ? {
              id,
              user_id: userId,
              quote_kind: 'convert',
              pair_symbol: params[2],
              side: 'convert',
              from_asset: params[3],
              to_asset: params[4],
              requested_amount: params[5],
              quoted_receive_amount: params[6],
              quoted_fee_amount: params[7],
              quoted_usd_equivalent: params[8],
              raw_market_price: params[9],
              customer_execution_price: params[10],
              spread_bps: params[11],
              fee_rate: params[12],
              source_name: params[13],
              status: 'ACTIVE',
              expires_at: new Date(Date.now() + 60_000).toISOString(),
              created_at: new Date().toISOString(),
            }
          : {
              id,
              user_id: userId,
              quote_kind: 'spot',
              pair_symbol: params[2],
              side: params[3],
              from_asset: params[4],
              to_asset: params[5],
              requested_amount: params[6],
              quoted_receive_amount: params[7],
              quoted_fee_amount: params[8],
              quoted_usd_equivalent: params[9],
              raw_market_price: params[10],
              customer_execution_price: params[11],
              spread_bps: params[12],
              fee_rate: params[13],
              source_name: params[14],
              status: 'ACTIVE',
              expires_at: new Date(Date.now() + 60_000).toISOString(),
              created_at: new Date().toISOString(),
            };
        state.quotes.set(String(id), record);
        return { rows: [record], rowCount: 1 };
      }
      if (s.startsWith('SELECT * FROM public.spot_orders WHERE idempotency_key')) {
        const key = String(params[0] ?? '');
        const found = state.spotOrders.find((o) => o.idempotency_key === key);
        return { rows: found ? [found] : [], rowCount: found ? 1 : 0 };
      }
      if (s.startsWith('SELECT * FROM public.conversions WHERE idempotency_key')) {
        const key = String(params[0] ?? '');
        const found = state.conversions.find((c) => c.idempotency_key === key);
        return { rows: found ? [found] : [], rowCount: found ? 1 : 0 };
      }
      if (s.startsWith(`SELECT * FROM public.trades WHERE order_id`)) {
        const ordId = String(params[0] ?? '');
        const found = state.trades.find((t) => t.order_id === ordId);
        return { rows: found ? [found] : [], rowCount: found ? 1 : 0 };
      }
      if (s.includes('FROM public.price_quotes WHERE id = $1 AND user_id = $2 FOR UPDATE')) {
        const qId = String(params[0] ?? '');
        const uId = String(params[1] ?? '');
        const q = state.quotes.get(qId);
        if (!q || q.user_id !== uId) {
          return { rows: [], rowCount: 0 };
        }
        return {
          rows: [
            {
              ...q,
              is_expired: new Date(String(q.expires_at)).getTime() <= Date.now(),
            },
          ],
          rowCount: 1,
        };
      }
      if (s.startsWith(`UPDATE public.price_quotes SET status = 'CONSUMED'`)) {
        const qId = String(params[0] ?? '');
        const q = state.quotes.get(qId);
        if (!q || q.status !== 'ACTIVE' || new Date(String(q.expires_at)).getTime() <= Date.now()) {
          return { rows: [], rowCount: 0 };
        }
        q.status = 'CONSUMED';
        return { rows: [q], rowCount: 1 };
      }
      if (s.startsWith(`UPDATE public.price_quotes SET status = 'EXPIRED'`)) {
        const qId = String(params[0] ?? '');
        const q = state.quotes.get(qId);
        if (q && q.status === 'ACTIVE') q.status = 'EXPIRED';
        return { rows: [], rowCount: q ? 1 : 0 };
      }
      if (s.startsWith('SELECT status, expires_at::text')) {
        const q = state.quotes.get(String(params[0] ?? ''));
        return { rows: q ? [{ status: q.status, expires_at: q.expires_at }] : [], rowCount: q ? 1 : 0 };
      }
      if (s.startsWith('UPDATE public.wallet_balances SET available = $1')) {
        const nextAvail = String(params[0] ?? '0');
        const id = String(params[1] ?? '');
        for (const [sym, b] of state.balances.entries()) {
          if (b.id === id) {
            state.balances.set(sym, { ...b, available: nextAvail });
          }
        }
        return { rows: [], rowCount: 1 };
      }
      if (s.startsWith('INSERT INTO public.wallet_balances')) {
        const sym = String(params[1] ?? '');
        state.balances.set(sym, { id: `wb-${sym}`, available: String(params[2] ?? '0'), reserved: '0' });
        return { rows: [], rowCount: 1 };
      }
      if (s.startsWith('UPDATE public.company_inventory SET available_amount = $1')) {
        const nextAvail = String(params[0] ?? '0');
        const sym = String(params[1] ?? '');
        const cur = state.inventory.get(sym)!;
        state.inventory.set(sym, { ...cur, available_amount: nextAvail });
        return { rows: [], rowCount: 1 };
      }
      if (s.startsWith('INSERT INTO public.spot_orders')) {
        const row = {
          id: params[0],
          user_id: params[1],
          pair_symbol: params[2],
          side: params[3],
          order_type: 'MARKET',
          requested_amount: params[4],
          reserved_asset: params[5],
          reserved_amount: params[6],
          filled_base_qty: params[7],
          filled_quote_amount: params[8],
          fee_usdt: params[9],
          venue_name: params[10],
          venue_order_id: params[10],
          status: 'FILLED',
          reject_reason: null,
          idempotency_key: params[11],
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        };
        state.spotOrders.push(row);
        return { rows: [row], rowCount: 1 };
      }
      if (s.startsWith('INSERT INTO public.trades')) {
        const row = {
          id: params[0],
          order_id: params[1],
          user_id: params[2],
          pair_symbol: params[3],
          side: params[4],
          base_asset: params[5],
          quote_asset: params[6],
          executed_price: params[7],
          base_quantity: params[8],
          quote_amount: params[9],
          fee_usdt: params[10],
          total_usdt: params[11],
          venue_trade_id: params[12],
          created_at: new Date().toISOString(),
        };
        state.trades.push(row);
        return { rows: [row], rowCount: 1 };
      }
      if (s.startsWith('INSERT INTO public.conversions')) {
        const row = {
          id: params[0],
          user_id: params[1],
          from_asset: params[2],
          to_asset: params[3],
          from_amount: params[4],
          to_amount: params[5],
          raw_rate: params[6],
          execution_rate: params[7],
          spread_bps: params[8],
          fee_asset: params[9],
          fee_amount: params[10],
          quote_id: params[11],
          idempotency_key: params[12],
          created_at: new Date().toISOString(),
        };
        state.conversions.push(row);
        return { rows: [row], rowCount: 1 };
      }
      if (s.startsWith('INSERT INTO public.ledger_transactions')) {
        state.ledgerTxCount += 1;
        return { rows: [], rowCount: 1 };
      }
      if (s.startsWith('INSERT INTO public.ledger_entries')) {
        return { rows: [], rowCount: 1 };
      }
      if (
        s.startsWith('INSERT INTO public.company_inventory_movements') ||
        s.startsWith('INSERT INTO public.inventory_movements')
      ) {
        state.invMovementCount += 1;
        return { rows: [], rowCount: 1 };
      }
      if (s.startsWith('INSERT INTO public.notifications')) {
        return { rows: [], rowCount: 1 };
      }
      throw new Error(`Unhandled SQL in mock trading client: ${s}`);
    },
    release() {},
  };

  const mockPool = {
    async connect() {
      return mockClient;
    },
  } as unknown as Pool;

  const authMiddleware: RequestHandler = (req, _res, next) => {
    req.auth = {
      userId: customerId,
      role: 'customer' as AppRole,
      publicUserId: '6087700501',
      email: 'unverified@example.com',
      fullName: 'Unverified Buyer',
      phone: null,
      twoFactorEnabled: false,
      accountStatus: 'active',
      kycStatus: 'not_submitted',
      preferredLanguage: 'English',
      createdAt: '2026-01-01T00:00:00.000Z',
      accessToken: 'test-token',
    };
    next();
  };

  const router = createTradingRouter({
    pool: mockPool,
    authMiddleware,
    getLivePriceFn: async (sym) => ({
      ok: true,
      pairSymbol: sym,
      price: sym.startsWith('ETH') ? 3200 : 100000,
      priceText: sym.startsWith('ETH') ? '3200' : '100000',
      sourceName: 'Kraken Spot Market Feed',
      fetchedAt: new Date().toISOString(),
    }),
    getAssetUsdtPriceFn: async (asset) => ({
      ok: true,
      pairSymbol: `${asset}/USDT`,
      price: asset === 'ETH' ? 3200 : asset === 'BTC' ? 100000 : 1,
      priceText: asset === 'ETH' ? '3200' : asset === 'BTC' ? '100000' : '1',
      sourceName: 'Kraken Spot Market Feed',
      fetchedAt: new Date().toISOString(),
    }),
  });

  await withRouterServer(router, async (baseUrl) => {
    // 1. Unverified KYC user requests a BUY quote
    const quoteRes = await fetch(`${baseUrl}/api/trading/quote`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'buy', pairSymbol: 'BTC/USDT', amount: 1000 }),
    });
    assert.equal(quoteRes.status, 201);
    const quoteBody = (await quoteRes.json()) as {
      ok: boolean;
      data: { id: string; side: string; estimatedToAmount: number };
    };
    assert.equal(quoteBody.ok, true);
    assert.equal(quoteBody.data.side, 'buy');
    assert.ok(quoteBody.data.estimatedToAmount > 0);

    // 2. Execute the quote atomically
    const execRes = await fetch(`${baseUrl}/api/trading/execute`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        quoteId: quoteBody.data.id,
        amount: 1000,
        idempotencyKey: 'exec-buy-1',
      }),
    });
    assert.equal(execRes.status, 201);
    const execBody = (await execRes.json()) as {
      ok: boolean;
      data: { kind: string; idempotentReplay: boolean; order: { status: string } };
    };
    assert.equal(execBody.ok, true);
    assert.equal(execBody.data.idempotentReplay, false);
    assert.equal(execBody.data.order.status, 'FILLED');

    // Verify customer balance & company inventory updated
    assert.equal(state.balances.get('USDT')?.available, '4000.000000000000000000');
    assert.equal(Number(state.inventory.get('USDT')?.available_amount), 101000);
    assert.ok(Number(state.balances.get('BTC')?.available) > 0.5);
    assert.ok(Number(state.inventory.get('BTC')?.available_amount) < 5);

    // 3. Idempotent replay returns 200 without modifying balances again
    const replayRes = await fetch(`${baseUrl}/api/trading/execute`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        quoteId: quoteBody.data.id,
        amount: 1000,
        idempotencyKey: 'exec-buy-1',
      }),
    });
    assert.equal(replayRes.status, 200);
    const replayBody = (await replayRes.json()) as {
      ok: boolean;
      data: { idempotentReplay: boolean };
    };
    assert.equal(replayBody.data.idempotentReplay, true);
    assert.equal(state.balances.get('USDT')?.available, '4000.000000000000000000');

    // 4. Convert quote (BTC -> ETH) + atomic execution works cleanly
    const convQuoteRes = await fetch(`${baseUrl}/api/trading/quote`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'convert', fromAsset: 'BTC', toAsset: 'ETH', amount: 0.1 }),
    });
    assert.equal(convQuoteRes.status, 201);
    const convQuoteBody = (await convQuoteRes.json()) as {
      ok: boolean;
      data: { id: string; quoteKind: string; estimatedToAmount: number };
    };
    assert.equal(convQuoteBody.data.quoteKind, 'convert');
    assert.ok(convQuoteBody.data.estimatedToAmount > 3);

    const convExecRes = await fetch(`${baseUrl}/api/trading/execute`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        quoteId: convQuoteBody.data.id,
        amount: 0.1,
        idempotencyKey: 'exec-conv-1',
      }),
    });
    assert.equal(convExecRes.status, 201);
    const convExecBody = (await convExecRes.json()) as {
      ok: boolean;
      data: { kind: string; conversion: { fromAsset: string; toAsset: string } };
    };
    assert.equal(convExecBody.data.kind, 'convert');
    assert.equal(convExecBody.data.conversion.toAsset, 'ETH');
    assert.ok(Number(state.balances.get('ETH')?.available) > 3);
  });
});

test('Withdrawals router enforces KYC + genuine TOTP / optional password verification and allows customer cancel without fake txHash', async () => {
  const userId = '22222222-2222-4222-8222-222222222222';
  const totpKey = 'platform-upgrade-test-totp-key-32bytes!';
  const rawSecret = 'JBSWY3DPEHPK3PXP';
  const encryptedSecret = encryptTotpSecret(rawSecret, totpKey);
  const state = {
    kycStatus: 'not_submitted' as KycStatus,
    totpEnabled: false,
    totpSecretEncrypted: null as string | null,
    totpLastUsedStep: null as number | null,
    walletAvailable: '1000',
    walletReserved: '0',
    invAvailable: '5000',
    withdrawals: new Map<string, Record<string, unknown>>(),
    idempotencyRecords: [] as Array<{
      scope: string;
      actor_id: string;
      idempotency_key: string;
      request_hash: string;
      response_status: number;
      response_body: Record<string, unknown>;
    }>,
  };

  const mockClient = {
    async query(sql: string, params: unknown[] = []) {
      const s = sql.replace(/\s+/g, ' ').trim();
      if (s === 'BEGIN' || s === 'COMMIT' || s === 'ROLLBACK') {
        return { rows: [], rowCount: 0 };
      }
      if (s.includes('acquire_user_account_lock') || s.includes('pg_advisory_xact_lock')) {
        return { rows: [{ acquire_user_account_lock: null }], rowCount: 1 };
      }
      if (s.includes('FROM public.payment_idempotency_records')) {
        const found = state.idempotencyRecords.find(
          (r) => r.scope === params[0] && r.idempotency_key === params[1]
        );
        return { rows: found ? [found] : [], rowCount: found ? 1 : 0 };
      }
      if (s.startsWith('INSERT INTO public.payment_idempotency_records')) {
        state.idempotencyRecords.push({
          scope: String(params[0]),
          actor_id: String(params[1]),
          idempotency_key: String(params[2]),
          request_hash: String(params[3]),
          response_status: Number(params[4]),
          response_body: JSON.parse(String(params[5])),
        });
        return { rows: [], rowCount: 1 };
      }
      if (s.startsWith('SELECT * FROM public.withdrawals WHERE idempotency_key')) {
        const key = String(params[0] ?? '');
        const found = Array.from(state.withdrawals.values()).find((w) => w.idempotency_key === key);
        return { rows: found ? [found] : [], rowCount: found ? 1 : 0 };
      }
      if (s.startsWith('SELECT email, account_status, kyc_status, totp_enabled')) {
        return {
          rows: [
            {
              email: 'wd@example.com',
              account_status: 'active',
              kyc_status: state.kycStatus,
              totp_enabled: state.totpEnabled,
              totp_secret_encrypted: state.totpSecretEncrypted,
              totp_last_used_step: state.totpLastUsedStep,
            },
          ],
          rowCount: 1,
        };
      }
      if (s.startsWith('UPDATE public.profiles SET totp_last_used_step')) {
        state.totpLastUsedStep = Number(params[1]);
        return { rows: [], rowCount: 1 };
      }
      if (s.includes('FROM public.networks')) {
        return {
          rows: [
            {
              code: 'TRC-20',
              asset_symbol: 'USDT',
              required_confirmations: 20,
              min_withdrawal: '20',
              network_fee: '1',
              platform_fee: '0.5',
              address_regex: '^T[1-9A-HJ-NP-Za-km-z]{33}$',
              memo_required: false,
              is_withdrawal_enabled: true,
            },
          ],
          rowCount: 1,
        };
      }
      if (s.includes('FROM public.wallet_balances WHERE user_id = $1 AND asset_symbol = $2')) {
        return {
          rows: [{ id: 'wb-wd', available: state.walletAvailable, reserved: state.walletReserved }],
          rowCount: 1,
        };
      }
      if (s.startsWith('UPDATE public.wallet_balances SET available = $1, reserved = $2')) {
        state.walletAvailable = String(params[0] ?? '0');
        state.walletReserved = String(params[1] ?? '0');
        return { rows: [], rowCount: 1 };
      }
      if (s.startsWith('UPDATE public.wallet_balances SET available = $1, updated_at = NOW()')) {
        state.walletAvailable = String(params[0] ?? '0');
        return { rows: [], rowCount: 1 };
      }
      if (s.includes('FROM public.company_inventory WHERE asset_symbol = $1')) {
        return {
          rows: [{ id: 'inv-usdt', available_amount: state.invAvailable, trading_enabled: true }],
          rowCount: 1,
        };
      }
      if (s.startsWith('UPDATE public.company_inventory SET available_amount = $1')) {
        state.invAvailable = String(params[0] ?? '0');
        return { rows: [], rowCount: 1 };
      }
      if (s.startsWith('INSERT INTO public.withdrawals')) {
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
          two_factor_verified: Boolean(params[10]),
          risk_level: params[11],
          kyt_status: 'passed',
          required_approvals: 1,
          custody_tx_id: null,
          tx_hash: null,
          confirmations: 0,
          required_confirmations: params[12],
          status: 'COMPLETED',
          failure_reason: null,
          rejection_reason: null,
          idempotency_key: params[13],
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        };
        state.withdrawals.set(String(row.id), row);
        return { rows: [row], rowCount: 1 };
      }
      if (s.startsWith('SELECT * FROM public.withdrawals WHERE id = $1')) {
        const w = state.withdrawals.get(String(params[0] ?? ''));
        return { rows: w ? [w] : [], rowCount: w ? 1 : 0 };
      }
      if (s.startsWith('SELECT email, full_name FROM public.profiles')) {
        return { rows: [{ email: 'wd@example.com', full_name: 'Withdrawal User' }], rowCount: 1 };
      }
      if (s.startsWith(`UPDATE public.withdrawals SET status = 'CANCELLED'`)) {
        const w = state.withdrawals.get(String(params[0] ?? ''));
        if (w) {
          w.status = 'CANCELLED';
          w.rejection_reason = 'Cancelled by customer prior to settlement';
          w.updated_at = new Date().toISOString();
        }
        return { rows: w ? [w] : [], rowCount: w ? 1 : 0 };
      }
      if (
        s.startsWith('SELECT wa.withdrawal_id') ||
        s.startsWith('INSERT INTO public.inventory_movements') ||
        s.startsWith('INSERT INTO public.ledger_transactions') ||
        s.startsWith('INSERT INTO public.ledger_entries') ||
        s.startsWith('INSERT INTO public.notifications')
      ) {
        return { rows: [], rowCount: 0 };
      }
      throw new Error(`Unhandled SQL in mock withdrawal client: ${s}`);
    },
    release() {},
  };

  const mockPool = {
    async connect() {
      return mockClient;
    },
  } as unknown as Pool;

  const authMiddleware: RequestHandler = (req, _res, next) => {
    req.auth = {
      userId,
      role: 'customer' as AppRole,
      publicUserId: '6087700599',
      email: 'wd@example.com',
      fullName: 'Withdrawal User',
      phone: null,
      twoFactorEnabled: state.totpEnabled,
      accountStatus: 'active',
      kycStatus: state.kycStatus,
      preferredLanguage: 'English',
      createdAt: '2026-01-01T00:00:00.000Z',
      accessToken: 'test-token',
    };
    next();
  };

  const router = createWithdrawalsRouter({
    pool: mockPool,
    authMiddleware,
    totpEncryptionKey: totpKey,
    verifyPasswordFn: async (_email, pwd) => pwd === 'CorrectPass123!',
    getAssetUsdtPriceFn: async () => ({
      ok: true,
      pairSymbol: 'USDT/USDT',
      price: 1,
      priceText: '1',
      sourceName: 'Settlement Peg (USDT)',
      fetchedAt: new Date().toISOString(),
    }),
  });

  await withRouterServer(router, async (baseUrl) => {
    // 1. Unverified KYC blocked on withdrawal
    const blockedRes = await fetch(`${baseUrl}/api/withdrawals`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        assetSymbol: 'USDT',
        networkCode: 'TRC-20',
        destinationAddress: 'T9yD14Nj9j7xAB4dbGeiX9h8unkKHxuWwb',
        grossAmount: 100,
        currentPassword: 'CorrectPass123!',
        idempotencyKey: 'wd-blocked-1',
      }),
    });
    assert.equal(blockedRes.status, 403);

    // 2. Approved KYC + genuine TOTP enabled succeeds -> COMPLETED immediately, debits available & inventory without reserving
    state.kycStatus = 'approved';
    state.totpEnabled = true;
    state.totpSecretEncrypted = encryptedSecret;
    const validTotpCode = computeTotpCode(rawSecret, Math.floor(Date.now() / 1000 / 30));

    const createRes = await fetch(`${baseUrl}/api/withdrawals`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        assetSymbol: 'USDT',
        networkCode: 'TRC-20',
        destinationAddress: 'T9yD14Nj9j7xAB4dbGeiX9h8unkKHxuWwb',
        grossAmount: 100,
        twoFactorCode: validTotpCode,
        idempotencyKey: 'wd-test-1',
      }),
    });
    assert.equal(createRes.status, 201);
    const created = (await createRes.json()) as {
      ok: boolean;
      data: { id: string; status: string; txHash: string | null; netAmount: number };
    };
    assert.equal(created.data.status, 'COMPLETED');
    assert.equal(created.data.txHash, null);
    assert.equal(created.data.netAmount, 98.5);
    assert.equal(Number(state.walletAvailable), 900);
    assert.equal(Number(state.walletReserved), 0);
    assert.equal(Number(state.invAvailable), 4900);

    // 3. Completed withdrawal cannot be cancelled
    const cancelRes = await fetch(`${baseUrl}/api/withdrawals/${created.data.id}/cancel`, {
      method: 'POST',
      headers: { 'Idempotency-Key': 'wd-cancel-1' },
    });
    assert.equal(cancelRes.status, 409);
    assert.equal(Number(state.walletAvailable), 900);
    assert.equal(Number(state.walletReserved), 0);
  });
});
