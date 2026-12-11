import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import type { AddressInfo } from 'node:net';
import express, { type RequestHandler } from 'express';
import type { Pool } from 'pg';
import { createAdminOpsRouter } from './routes/adminOps';
import { createDepositsRouter } from './routes/deposits';
import { createWithdrawalsRouter } from './routes/withdrawals';
import { createTradingRouter } from './routes/trading';
import { createPurchaseOrdersRouter } from './routes/purchaseOrders';
import { parseToScaled, scaledToFixed } from '../src/utils/decimalMath';
import type { AccountStatus, AppRole, KycStatus } from '../src/types/domain';

interface TestActor {
  userId: string;
  email: string;
  fullName: string;
  role: AppRole;
  accountStatus: AccountStatus;
  kycStatus: KycStatus;
}

function makeAuthMiddleware(getActor: () => TestActor): RequestHandler {
  return (req, _res, next) => {
    const headerUid = req.header('x-actor-id');
    const actor = getActor();
    const effective = headerUid ? { ...actor, userId: headerUid } : actor;
    req.auth = {
      ...effective,
      publicUserId: `USR-${effective.userId.slice(0, 6).toUpperCase()}`,
      phone: null,
      twoFactorEnabled: false,
      preferredLanguage: 'English',
      referralCode: null,
      createdAt: '2026-12-08T00:00:00.000Z',
      accessToken: 'test-jwt',
    };
    next();
  };
}

async function withServer(
  router: express.Router,
  fn: (baseUrl: string) => Promise<void>
): Promise<void> {
  const app = express();
  app.use(express.json());
  app.use('/api', router);
  app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    console.error('Server error:', err, (err as Error)?.stack);
    res.status(500).json({ ok: false, code: 'INTERNAL_ERROR', message: (err as Error).message });
  });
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

function createTransactionalMockDb() {
  const customerId = '33333333-3333-4333-8333-333333333333';
  const adminAId = '11111111-1111-4111-8111-111111111111';
  const adminBId = '22222222-2222-4222-8222-222222222222';
  const depositAddress = 'TCustomerDepositAddr12345678901234';
  const mpoReceivingAddrId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

  interface DbState {
    profiles: Array<Record<string, unknown>>;
    assets: Array<Record<string, unknown>>;
    networks: Array<Record<string, unknown>>;
    pairs: Array<Record<string, unknown>>;
    depositAddresses: Array<Record<string, unknown>>;
    walletBalances: Array<Record<string, unknown>>;
    companyInventory: Array<Record<string, unknown>>;
    inventoryMovements: Array<Record<string, unknown>>;
    deposits: Array<Record<string, unknown>>;
    withdrawals: Array<Record<string, unknown>>;
    withdrawalApprovals: Array<Record<string, unknown>>;
    quotes: Array<Record<string, unknown>>;
    spotOrders: Array<Record<string, unknown>>;
    trades: Array<Record<string, unknown>>;
    conversions: Array<Record<string, unknown>>;
    receivingAddresses: Array<Record<string, unknown>>;
    manualOrders: Array<Record<string, unknown>>;
    manualOrderEvents: Array<Record<string, unknown>>;
    ledgerTxs: Array<Record<string, unknown>>;
    ledgerEntries: Array<Record<string, unknown>>;
    treasuryWallets: Array<Record<string, unknown>>;
    treasuryFunding: Array<Record<string, unknown>>;
    approvalRequests: Array<Record<string, unknown>>;
    auditLogs: Array<Record<string, unknown>>;
    notifications: Array<Record<string, unknown>>;
    idempotencyRecords: Array<Record<string, unknown>>;
  }

  let state: DbState = {
    profiles: [
      {
        id: customerId,
        public_user_id: 'CUST-1001',
        email: 'customer@example.com',
        full_name: 'Alice Trader',
        phone: null,
        totp_enabled: false,
        totp_secret_encrypted: null,
        totp_last_used_step: null,
        account_status: 'active',
        kyc_status: 'approved',
        preferred_language: 'English',
        referral_code: null,
        created_at: '2026-12-01T00:00:00.000Z',
      },
    ],
    assets: [
      { id: 'ast-usdt', symbol: 'USDT', name: 'Tether USD', decimals: 6, is_enabled: true, sort_order: 1, badge_color: '#26a17b', description: 'Tether' },
      { id: 'ast-btc', symbol: 'BTC', name: 'Bitcoin', decimals: 8, is_enabled: true, sort_order: 2, badge_color: '#f7931a', description: 'Bitcoin' },
      { id: 'ast-eth', symbol: 'ETH', name: 'Ethereum', decimals: 8, is_enabled: true, sort_order: 3, badge_color: '#627eea', description: 'Ethereum' },
    ],
    networks: [
      {
        id: 'net-trc20',
        code: 'TRC-20',
        name: 'TRON TRC-20',
        asset_symbol: 'USDT',
        required_confirmations: 20,
        min_deposit: '10',
        min_withdrawal: '10',
        network_fee: '1',
        platform_fee: '0.5',
        address_regex: '^T[1-9A-HJ-NP-Za-km-z]{20,40}$',
        memo_required: false,
        is_deposit_enabled: true,
        is_withdrawal_enabled: true,
        updated_at: '2026-12-01T00:00:00.000Z',
      },
      {
        id: 'net-btc',
        code: 'BTC-MAINNET',
        name: 'Bitcoin',
        asset_symbol: 'BTC',
        required_confirmations: 3,
        min_deposit: '0.0005',
        min_withdrawal: '0.001',
        network_fee: '0.0001',
        platform_fee: '0',
        address_regex: '',
        memo_required: false,
        is_deposit_enabled: true,
        is_withdrawal_enabled: true,
        updated_at: '2026-12-01T00:00:00.000Z',
      },
    ],
    pairs: [
      {
        id: 'pair-btc',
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
        id: 'pair-eth',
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
    depositAddresses: [
      {
        id: 'da-1',
        user_id: customerId,
        asset_symbol: 'USDT',
        network_code: 'TRC-20',
        custody_vault_id: 'vault-1',
        address: depositAddress,
        memo_or_tag: null,
        is_active: true,
        created_at: '2026-12-01T00:00:00.000Z',
      },
    ],
    walletBalances: [
      {
        id: 'wb-usdt',
        user_id: customerId,
        asset_symbol: 'USDT',
        available: '20000.000000000000000000',
        reserved: '0.000000000000000000',
        updated_at: '2026-12-01T00:00:00.000Z',
      },
      {
        id: 'wb-btc',
        user_id: customerId,
        asset_symbol: 'BTC',
        available: '1.000000000000000000',
        reserved: '0.000000000000000000',
        updated_at: '2026-12-01T00:00:00.000Z',
      },
    ],
    companyInventory: [
      {
        id: 'inv-usdt',
        asset_symbol: 'USDT',
        available_amount: '50000.000000000000000000',
        reserved_amount: '0',
        committed_amount: '0',
        min_threshold: '100',
        trading_enabled: true,
        updated_at: '2026-12-01T00:00:00.000Z',
      },
      {
        id: 'inv-btc',
        asset_symbol: 'BTC',
        available_amount: '2.000000000000000000',
        reserved_amount: '0',
        committed_amount: '0',
        min_threshold: '0.05',
        trading_enabled: true,
        updated_at: '2026-12-01T00:00:00.000Z',
      },
      {
        id: 'inv-eth',
        asset_symbol: 'ETH',
        available_amount: '50.000000000000000000',
        reserved_amount: '0',
        committed_amount: '0',
        min_threshold: '0.5',
        trading_enabled: true,
        updated_at: '2026-12-01T00:00:00.000Z',
      },
    ],
    inventoryMovements: [],
    deposits: [],
    withdrawals: [],
    withdrawalApprovals: [],
    quotes: [],
    spotOrders: [],
    trades: [],
    conversions: [],
    receivingAddresses: [
      {
        id: mpoReceivingAddrId,
        asset_symbol: 'USDT',
        network_code: 'TRC-20',
        address: 'TQn9Y2khEsLJW1ChVWFMSMeRDow5KcbLSE',
        memo_or_tag: null,
        label: 'Treasury TRC-20',
        is_active: true,
        assigned_by: adminAId,
        assigned_by_label: 'Admin A',
        created_at: '2026-12-01T00:00:00.000Z',
        updated_at: '2026-12-01T00:00:00.000Z',
      },
    ],
    manualOrders: [],
    manualOrderEvents: [],
    ledgerTxs: [],
    ledgerEntries: [],
    treasuryWallets: [
      {
        id: '99999999-9999-4999-8999-999999999999',
        asset_symbol: 'BTC',
        network_code: 'BTC-MAINNET',
        wallet_label: 'Hot Vault',
        wallet_tier: 'hot',
        public_address: 'bc1qvault01',
        is_active: true,
      },
    ],
    treasuryFunding: [],
    approvalRequests: [],
    auditLogs: [],
    notifications: [],
    idempotencyRecords: [],
  };

  // Transaction serialization queue (simulating PostgreSQL row/advisory locks) + mid-tx fault injection
  let txMutex: Promise<void> = Promise.resolve();
  let failOnNextLedgerTxInsert = false;

  const cloneState = (src: DbState): DbState => JSON.parse(JSON.stringify(src)) as DbState;

  const pool = {
    async connect() {
      let inTx = false;
      let releaseMutex: (() => void) | null = null;
      let snapshot: DbState | null = null;

      return {
        async query(sql: string, params: unknown[] = []) {
          const s = sql.replace(/\s+/g, ' ').trim();

          if (s === 'BEGIN') {
            let prevResolve!: () => void;
            const prev = txMutex;
            txMutex = new Promise<void>((r) => {
              prevResolve = r;
            });
            await prev;
            inTx = true;
            releaseMutex = prevResolve;
            snapshot = cloneState(state);
            return { rows: [], rowCount: 0 };
          }
          if (s === 'COMMIT') {
            inTx = false;
            snapshot = null;
            releaseMutex?.();
            releaseMutex = null;
            return { rows: [], rowCount: 0 };
          }
          if (s === 'ROLLBACK') {
            if (inTx && snapshot) {
              state = snapshot;
            }
            inTx = false;
            snapshot = null;
            releaseMutex?.();
            releaseMutex = null;
            return { rows: [], rowCount: 0 };
          }

          if (s.includes('pg_advisory_xact_lock')) {
            // Artificial micro-delay exposes race windows if locking weren't serialized
            await new Promise((r) => setTimeout(r, 8));
            return { rows: [{ ok: true }], rowCount: 1 };
          }
          if (s.includes('acquire_user_account_lock')) {
            return { rows: [{ ok: true }], rowCount: 1 };
          }

          // Idempotency store
          if (s.includes('FROM public.payment_idempotency_records')) {
            const found = state.idempotencyRecords.find(
              (r) => r.scope === params[0] && r.idempotency_key === params[1]
            );
            return { rows: found ? [found] : [], rowCount: found ? 1 : 0 };
          }
          if (s.startsWith('INSERT INTO public.payment_idempotency_records')) {
            const dup = state.idempotencyRecords.find(
              (r) => r.scope === params[0] && r.idempotency_key === params[2]
            );
            if (dup) {
              const err = new Error('duplicate key value violates unique constraint') as Error & { code: string };
              err.code = '23505';
              throw err;
            }
            state.idempotencyRecords.push({
              scope: params[0],
              actor_id: params[1],
              idempotency_key: params[2],
              request_hash: params[3],
              response_status: params[4],
              response_body: JSON.parse(String(params[5])),
            });
            return { rows: [], rowCount: 1 };
          }

          // Profiles / Roles
          if (s.includes('FROM public.profiles WHERE id = $1')) {
            const p = state.profiles.find((r) => r.id === params[0]);
            return { rows: p ? [p] : [], rowCount: p ? 1 : 0 };
          }
          if (s.startsWith('UPDATE public.profiles SET totp_last_used_step')) {
            return { rows: [], rowCount: 1 };
          }

          // Catalog: assets, networks, pairs
          if (s.includes('FROM public.assets WHERE UPPER(symbol) = $1')) {
            const a = state.assets.find((r) => r.symbol === String(params[0]).toUpperCase());
            return { rows: a ? [a] : [], rowCount: a ? 1 : 0 };
          }
          if (s.includes('FROM public.assets WHERE') && s.includes('symbol IN')) {
            const rows = state.assets.filter((a) => params.includes(a.symbol));
            return { rows, rowCount: rows.length };
          }
          if (s.includes('FROM public.assets WHERE symbol = ANY')) {
            const syms = params[0] as string[];
            const rows = state.assets.filter((a) => syms.includes(String(a.symbol)));
            return { rows, rowCount: rows.length };
          }
          if (s.includes('FROM public.networks WHERE UPPER(asset_symbol) = $1 AND UPPER(code) = $2')) {
            const n = state.networks.find(
              (r) =>
                String(r.asset_symbol).toUpperCase() === String(params[0]).toUpperCase() &&
                String(r.code).toUpperCase() === String(params[1]).toUpperCase()
            );
            return { rows: n ? [n] : [], rowCount: n ? 1 : 0 };
          }
          if (s.includes('FROM public.networks WHERE UPPER(code) = $1')) {
            const n = state.networks.find(
              (r) => String(r.code).toUpperCase() === String(params[0]).toUpperCase()
            );
            return { rows: n ? [n] : [], rowCount: n ? 1 : 0 };
          }
          if (s.includes('FROM public.networks WHERE UPPER(asset_symbol) = UPPER($1) AND LOWER(code) = LOWER($2)')) {
            const n = state.networks.find(
              (r) =>
                String(r.asset_symbol).toUpperCase() === String(params[0]).toUpperCase() &&
                String(r.code).toLowerCase() === String(params[1]).toLowerCase()
            );
            return { rows: n ? [n] : [], rowCount: n ? 1 : 0 };
          }
          if (s.includes('FROM public.trading_pairs WHERE UPPER(symbol) = $1') || s.includes('FROM public.trading_pairs WHERE symbol = $1')) {
            const p = state.pairs.find((r) => String(r.symbol).toUpperCase() === String(params[0]).toUpperCase());
            return { rows: p ? [p] : [], rowCount: p ? 1 : 0 };
          }
          if (s.includes('FROM public.trading_pairs WHERE (base_asset = ANY') || s.includes('FROM public.trading_pairs WHERE base_asset = ANY')) {
            const syms = params[0] as string[];
            const rows = state.pairs.filter((p) => syms.includes(String(p.base_asset)));
            return { rows, rowCount: rows.length };
          }

          // Wallet balances
          if (s.startsWith('INSERT INTO public.wallet_balances (user_id, asset_symbol, available, reserved)')) {
            const ex = state.walletBalances.find(
              (b) => b.user_id === params[0] && b.asset_symbol === params[1]
            );
            if (!ex) {
              state.walletBalances.push({
                id: crypto.randomUUID(),
                user_id: params[0],
                asset_symbol: params[1],
                available: '0',
                reserved: '0',
                updated_at: new Date().toISOString(),
              });
            }
            return { rows: [], rowCount: 1 };
          }
          if (s.startsWith('INSERT INTO public.wallet_balances (id, user_id, asset_symbol, available, reserved, updated_at)')) {
            const ex = state.walletBalances.find((b) => b.user_id === params[1] && b.asset_symbol === params[2]);
            if (ex) {
              ex.available = String(params[3]);
              if (params[4] !== undefined) {
                ex.reserved = String(params[4]);
              }
            } else {
              state.walletBalances.push({
                id: params[0],
                user_id: params[1],
                asset_symbol: params[2],
                available: String(params[3]),
                reserved: params[4] !== undefined ? String(params[4]) : '0',
                updated_at: params[5],
              });
            }
            return { rows: [], rowCount: 1 };
          }
          if (s.startsWith('INSERT INTO public.wallet_balances (user_id, asset_symbol, available, reserved, updated_at)')) {
            const ex = state.walletBalances.find((b) => b.user_id === params[0] && b.asset_symbol === params[1]);
            if (ex) {
              ex.available = String(params[2]);
            } else {
              state.walletBalances.push({
                id: crypto.randomUUID(),
                user_id: params[0],
                asset_symbol: params[1],
                available: String(params[2]),
                reserved: '0',
                updated_at: new Date().toISOString(),
              });
            }
            return { rows: [], rowCount: 1 };
          }
          if (s.includes('FROM public.wallet_balances WHERE user_id = $1 AND asset_symbol = ANY')) {
            const syms = params[1] as string[];
            const rows = state.walletBalances.filter(
              (b) => b.user_id === params[0] && syms.includes(String(b.asset_symbol))
            );
            return { rows, rowCount: rows.length };
          }
          if (s.includes('FROM public.wallet_balances WHERE user_id = $1 AND asset_symbol = $2')) {
            const b = state.walletBalances.find(
              (r) => r.user_id === params[0] && r.asset_symbol === params[1]
            );
            console.log('WALLET QUERY:', s, params, 'FOUND:', b);
            return { rows: b ? [b] : [], rowCount: b ? 1 : 0 };
          }
          if (s.includes('FROM public.wallet_balances WHERE user_id = $1 FOR UPDATE')) {
            const rows = state.walletBalances.filter((b) => b.user_id === params[0]);
            return { rows, rowCount: rows.length };
          }
          if (s.startsWith('UPDATE public.wallet_balances SET available = $1, reserved = $2')) {
            const b = state.walletBalances.find((r) => r.id === params[2]);
            if (b) {
              b.available = String(params[0]);
              b.reserved = String(params[1]);
            }
            return { rows: [], rowCount: b ? 1 : 0 };
          }
          if (s.startsWith('UPDATE public.wallet_balances SET available = $1 WHERE id = $2') || s.startsWith('UPDATE public.wallet_balances SET available = $1, updated_at = NOW() WHERE id = $2')) {
            const b = state.walletBalances.find((r) => r.id === params[1]);
            if (b) b.available = String(params[0]);
            return { rows: [], rowCount: b ? 1 : 0 };
          }
          if (s.startsWith('UPDATE public.wallet_balances SET available = $3')) {
            const b = state.walletBalances.find(
              (r) => r.user_id === params[0] && r.asset_symbol === params[1]
            );
            if (b) b.available = String(params[2]);
            return { rows: [], rowCount: b ? 1 : 0 };
          }

          // Company inventory & movements
          if (s.startsWith('INSERT INTO public.company_inventory (asset_symbol, available_amount, trading_enabled, updated_at)')) {
            const inv = state.companyInventory.find((i) => i.asset_symbol === params[0]);
            if (inv) inv.available_amount = String(params[1]);
            return { rows: [], rowCount: 1 };
          }
          if (s.startsWith('INSERT INTO public.company_inventory')) {
            return { rows: [], rowCount: 1 };
          }
          if (s.includes('FROM public.company_inventory WHERE asset_symbol = ANY')) {
            const syms = params[0] as string[];
            const rows = state.companyInventory.filter((i) => syms.includes(String(i.asset_symbol)));
            return { rows, rowCount: rows.length };
          }
          if (s.includes('FROM public.company_inventory WHERE asset_symbol = $1')) {
            const inv = state.companyInventory.find((i) => i.asset_symbol === params[0]);
            return { rows: inv ? [inv] : [], rowCount: inv ? 1 : 0 };
          }
          if (s.startsWith('UPDATE public.company_inventory SET available_amount = $2, min_threshold = $3')) {
            const inv = state.companyInventory.find((i) => i.asset_symbol === params[0]);
            if (inv) {
              inv.available_amount = String(params[1]);
              inv.min_threshold = String(params[2]);
              inv.trading_enabled = Boolean(params[3]);
            }
            return { rows: inv ? [inv] : [], rowCount: inv ? 1 : 0 };
          }
          if (s.startsWith('UPDATE public.company_inventory SET available_amount = $2')) {
            const inv = state.companyInventory.find((i) => i.asset_symbol === params[0]);
            if (inv) inv.available_amount = String(params[1]);
            return { rows: inv ? [inv] : [], rowCount: inv ? 1 : 0 };
          }
          if (s.startsWith('UPDATE public.company_inventory SET available_amount = $1')) {
            const byId = state.companyInventory.find((i) => i.id === params[1]);
            const bySym = state.companyInventory.find((i) => i.asset_symbol === params[1]);
            const inv = byId ?? bySym;
            if (inv) inv.available_amount = String(params[0]);
            return { rows: [], rowCount: inv ? 1 : 0 };
          }
          if (s.includes('FROM public.inventory_movements WHERE idempotency_key = $1')) {
            const m = state.inventoryMovements.find((r) => r.idempotency_key === params[0]);
            return { rows: m ? [m] : [], rowCount: m ? 1 : 0 };
          }
          if (s.includes('FROM public.inventory_movements WHERE funding_record_id = $1')) {
            const m = state.inventoryMovements.find((r) => r.funding_record_id === params[0]);
            return { rows: m ? [m] : [], rowCount: m ? 1 : 0 };
          }
          if (s.startsWith('INSERT INTO public.inventory_movements') || s.startsWith('INSERT INTO public.company_inventory_movements')) {
            const rec = {
              sql: s,
              params,
              idempotency_key:
                params.find(
                  (p) =>
                    typeof p === 'string' &&
                    (p.startsWith('adj-inv-') ||
                      p.startsWith('inv-') ||
                      p.startsWith('mpo-inv-') ||
                      p.startsWith('wd-inv-'))
                ) ?? null,
            };
            state.inventoryMovements.push(rec);
            return { rows: [{ id: crypto.randomUUID() }], rowCount: 1 };
          }

          // Deposits
          if (s.includes('FROM public.deposit_addresses WHERE user_id = $1')) {
            const d = state.depositAddresses.find(
              (a) =>
                a.user_id === params[0] &&
                String(a.asset_symbol).toUpperCase() === String(params[1]).toUpperCase() &&
                String(a.network_code).toUpperCase() === String(params[2]).toUpperCase()
            );
            return { rows: d ? [d] : [], rowCount: d ? 1 : 0 };
          }
          if (s.includes('FROM public.deposits WHERE UPPER(network_code) = UPPER($1) AND LOWER(tx_hash) = LOWER($2)')) {
            const rows = state.deposits.filter(
              (d) =>
                String(d.network_code).toUpperCase() === String(params[0]).toUpperCase() &&
                String(d.tx_hash).toLowerCase() === String(params[1]).toLowerCase()
            );
            return { rows, rowCount: rows.length };
          }
          if (s.includes('FROM public.deposits WHERE id <> $1 AND UPPER(network_code)')) {
            const rows = state.deposits.filter(
              (d) =>
                d.id !== params[0] &&
                String(d.network_code).toUpperCase() === String(params[1]).toUpperCase() &&
                String(d.tx_hash).toLowerCase() === String(params[2]).toLowerCase() &&
                (d.status === 'APPROVED' || d.status === 'CREDITED')
            );
            return { rows, rowCount: rows.length };
          }
          if (s.startsWith('SELECT user_id FROM public.deposits WHERE id = $1')) {
            const d = state.deposits.find((r) => r.id === params[0]);
            return { rows: d ? [{ user_id: d.user_id }] : [], rowCount: d ? 1 : 0 };
          }
          if (s.startsWith('SELECT * FROM public.deposits WHERE id = $1')) {
            const d = state.deposits.find((r) => r.id === params[0]);
            return { rows: d ? [d] : [], rowCount: d ? 1 : 0 };
          }
          if (s.startsWith('INSERT INTO public.deposits')) {
            const row = {
              id: params[0],
              user_id: params[1],
              asset_symbol: params[2],
              network_code: params[3],
              deposit_address: params[4],
              memo_or_tag: params[5],
              tx_hash: params[6],
              log_index: 0,
              from_address: null,
              amount: params[7],
              confirmations: 0,
              required_confirmations: params[8],
              address_verified: true,
              network_verified: true,
              amount_verified: true,
              duplicate_checked: true,
              kyt_status: 'passed',
              kyt_risk_score: 5,
              status: 'PENDING_ADMIN_REVIEW',
              admin_note: null,
              reviewed_by: null,
              reviewed_at: null,
              credited_tx_id: null,
              idempotency_key: params[9],
              created_at: new Date().toISOString(),
              updated_at: new Date().toISOString(),
            };
            state.deposits.push(row);
            return { rows: [row], rowCount: 1 };
          }
          if (s.startsWith('UPDATE public.deposits SET confirmations = $2')) {
            const d = state.deposits.find((r) => r.id === params[0]);
            if (!d) return { rows: [], rowCount: 0 };
            d.confirmations = params[1];
            return { rows: [d], rowCount: 1 };
          }
          if (s.startsWith("UPDATE public.deposits SET status = 'CREDITED'")) {
            const d = state.deposits.find((r) => r.id === params[0]);
            if (!d) return { rows: [], rowCount: 0 };
            d.status = 'CREDITED';
            d.credited_tx_id = params[1];
            d.reviewed_by = params[2];
            d.admin_note = params[3];
            return { rows: [d], rowCount: 1 };
          }

          // Withdrawals
          if (s.startsWith('SELECT * FROM public.withdrawals WHERE idempotency_key = $1')) {
            const w = state.withdrawals.find((r) => r.idempotency_key === params[0]);
            return { rows: w ? [w] : [], rowCount: w ? 1 : 0 };
          }
          if (s.startsWith('SELECT user_id FROM public.withdrawals WHERE id = $1')) {
            const w = state.withdrawals.find((r) => r.id === params[0]);
            return { rows: w ? [{ user_id: w.user_id }] : [], rowCount: w ? 1 : 0 };
          }
          if (s.startsWith('SELECT * FROM public.withdrawals WHERE id = $1')) {
            const w = state.withdrawals.find((r) => r.id === params[0]);
            return { rows: w ? [w] : [], rowCount: w ? 1 : 0 };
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
              confirmations: 0,
              required_confirmations: params[12],
              status: 'COMPLETED',
              failure_reason: null,
              rejection_reason: null,
              idempotency_key: params[13],
              created_at: new Date().toISOString(),
              updated_at: new Date().toISOString(),
            };
            state.withdrawals.push(row);
            return { rows: [row], rowCount: 1 };
          }
          if (s.startsWith("UPDATE public.withdrawals SET status = 'CANCELLED'")) {
            const w = state.withdrawals.find((r) => r.id === params[0]);
            if (w) w.status = 'CANCELLED';
            return { rows: w ? [w] : [], rowCount: w ? 1 : 0 };
          }
          if (s.startsWith('UPDATE public.withdrawals SET status = $2')) {
            const w = state.withdrawals.find((r) => r.id === params[0]);
            if (w) w.status = params[1];
            return { rows: w ? [w] : [], rowCount: w ? 1 : 0 };
          }
          if (s.includes('FROM public.withdrawal_approvals')) {
            if (s.includes('COUNT(*)')) {
              const cnt = state.withdrawalApprovals.filter(
                (a) => a.withdrawal_id === params[0] && a.decision === 'approved'
              ).length;
              return { rows: [{ cnt: String(cnt) }], rowCount: 1 };
            }
            if (s.includes('WHERE withdrawal_id = ANY')) {
              const ids = params[0] as string[];
              const rows = state.withdrawalApprovals.filter((a) => ids.includes(String(a.withdrawal_id)));
              return { rows, rowCount: rows.length };
            }
            const ex = state.withdrawalApprovals.find(
              (a) => a.withdrawal_id === params[0] && a.admin_user_id === params[1]
            );
            return { rows: ex ? [ex] : [], rowCount: ex ? 1 : 0 };
          }
          if (s.startsWith('INSERT INTO public.withdrawal_approvals')) {
            state.withdrawalApprovals.push({
              withdrawal_id: params[0],
              admin_user_id: params[1],
              decision: params[2],
              note: params[3],
              created_at: new Date().toISOString(),
              admin_name: 'Admin',
              admin_role: 'finance_admin',
            });
            return { rows: [], rowCount: 1 };
          }

          // Treasury funding & approval requests
          if (s.startsWith('SELECT * FROM public.treasury_funding_records WHERE idempotency_key = $1')) {
            const f = state.treasuryFunding.find((r) => r.idempotency_key === params[0]);
            return { rows: f ? [f] : [], rowCount: f ? 1 : 0 };
          }
          if (s.startsWith('SELECT * FROM public.treasury_funding_records WHERE id = $1')) {
            const f = state.treasuryFunding.find((r) => r.id === params[0]);
            return { rows: f ? [f] : [], rowCount: f ? 1 : 0 };
          }
          if (s.includes('FROM public.treasury_funding_records WHERE id = $1')) {
            const f = state.treasuryFunding.find((r) => r.id === params[0]);
            return { rows: f ? [f] : [], rowCount: f ? 1 : 0 };
          }
          if (s.includes('FROM public.treasury_wallets WHERE id = $1')) {
            const w = state.treasuryWallets.find((r) => r.id === params[0]);
            return { rows: w ? [w] : [], rowCount: w ? 1 : 0 };
          }
          if (s.startsWith('INSERT INTO public.treasury_funding_records')) {
            const row = {
              id: crypto.randomUUID(),
              treasury_wallet_id: params[0],
              asset_symbol: params[1],
              network_code: params[2],
              direction: params[3],
              amount: params[4],
              tx_hash: params[5],
              status: 'PENDING_APPROVAL',
              requested_by: params[6],
              note: params[7],
              idempotency_key: params[8],
              approved_by: null,
              rejected_by: null,
              confirmed_by: null,
              decision_note: null,
            };
            state.treasuryFunding.push(row);
            return { rows: [row], rowCount: 1 };
          }
          if (s.startsWith('UPDATE public.treasury_funding_records SET status = $2')) {
            const f = state.treasuryFunding.find((r) => r.id === params[0]);
            if (f) {
              f.status = params[1];
              f.approved_by = params[2];
              f.confirmed_by = params[3];
              f.rejected_by = params[4];
              f.decision_note = params[5];
              f.tx_hash = params[6];
            }
            return { rows: f ? [f] : [], rowCount: f ? 1 : 0 };
          }
          if (s.startsWith('SELECT * FROM public.approval_requests WHERE idempotency_key = $1')) {
            const a = state.approvalRequests.find((r) => r.idempotency_key === params[0]);
            return { rows: a ? [a] : [], rowCount: a ? 1 : 0 };
          }
          if (s.startsWith('SELECT * FROM public.approval_requests WHERE id = $1')) {
            const a = state.approvalRequests.find((r) => r.id === params[0]);
            return { rows: a ? [a] : [], rowCount: a ? 1 : 0 };
          }
          if (s.startsWith('INSERT INTO public.approval_requests')) {
            const row = {
              id: crypto.randomUUID(),
              request_type: params[0],
              target_table: params[1],
              target_id: params[2],
              payload: JSON.parse(String(params[3])),
              reason_code: params[4],
              summary: params[5],
              status: 'PENDING_SECOND_APPROVAL',
              requested_by: params[6],
              idempotency_key: params[7],
              approved_by: null,
              rejected_by: null,
              executed_by: null,
              cancelled_by: null,
              decision_note: null,
            };
            state.approvalRequests.push(row);
            return { rows: [row], rowCount: 1 };
          }
          if (s.startsWith('UPDATE public.approval_requests SET status = $2')) {
            const a = state.approvalRequests.find((r) => r.id === params[0]);
            if (a) {
              a.status = params[1];
              a.approved_by = params[2];
              a.rejected_by = params[3];
              a.cancelled_by = params[4];
              a.decision_note = params[5];
            }
            return { rows: a ? [a] : [], rowCount: a ? 1 : 0 };
          }
          if (s.startsWith("UPDATE public.approval_requests SET status = 'EXECUTED'")) {
            const a = state.approvalRequests.find((r) => r.id === params[0]);
            if (a) a.status = 'EXECUTED';
            return { rows: a ? [a] : [], rowCount: a ? 1 : 0 };
          }

          // Quotes, Spot Orders, Trades, Conversions
          if (s.startsWith('INSERT INTO public.price_quotes')) {
            const isSpot = s.includes("'spot'");
            const row = {
              id: params[0],
              user_id: params[1],
              quote_kind: isSpot ? 'spot' : 'convert',
              pair_symbol: params[2],
              side: isSpot ? params[3] : 'convert',
              from_asset: isSpot ? params[4] : params[3],
              to_asset: isSpot ? params[5] : params[4],
              requested_amount: isSpot ? params[6] : params[5],
              quoted_receive_amount: isSpot ? params[7] : params[6],
              quoted_fee_amount: isSpot ? params[8] : params[7],
              quoted_usd_equivalent: isSpot ? params[9] : params[8],
              raw_market_price: isSpot ? params[10] : params[9],
              customer_execution_price: isSpot ? params[11] : params[10],
              spread_bps: isSpot ? params[12] : params[11],
              fee_rate: isSpot ? params[13] : params[12],
              source_name: isSpot ? params[14] : params[13],
              status: 'ACTIVE',
              expires_at: new Date(Date.now() + 30_000).toISOString(),
              created_at: new Date().toISOString(),
              is_expired: false,
            };
            state.quotes.push(row);
            return { rows: [row], rowCount: 1 };
          }
          if (s.includes('FROM public.price_quotes WHERE id = $1 AND user_id = $2 FOR UPDATE')) {
            const q = state.quotes.find((r) => r.id === params[0] && r.user_id === params[1]);
            return { rows: q ? [{ ...q }] : [], rowCount: q ? 1 : 0 };
          }
          if (s.startsWith("UPDATE public.price_quotes SET status = 'CONSUMED'")) {
            const q = state.quotes.find((r) => r.id === params[0] && r.status === 'ACTIVE');
            if (!q) return { rows: [], rowCount: 0 };
            q.status = 'CONSUMED';
            return { rows: [{ id: q.id }], rowCount: 1 };
          }
          if (s.includes('FROM public.spot_orders WHERE idempotency_key = $1')) {
            const o = state.spotOrders.find((r) => r.idempotency_key === params[0]);
            return { rows: o ? [o] : [], rowCount: o ? 1 : 0 };
          }
          if (s.includes('FROM public.conversions WHERE idempotency_key = $1')) {
            const c = state.conversions.find((r) => r.idempotency_key === params[0]);
            return { rows: c ? [c] : [], rowCount: c ? 1 : 0 };
          }
          if (s.includes('FROM public.trades WHERE order_id = $1')) {
            const t = state.trades.find((r) => r.order_id === params[0]);
            return { rows: t ? [t] : [], rowCount: t ? 1 : 0 };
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
              venue_name: 'Internal Company Desk',
              venue_order_id: params[10],
              status: 'FILLED',
              idempotency_key: params[11],
              quote_id: params[12],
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
              base_qty: params[5],
              quote_amount: params[6],
              execution_price: params[7],
              fee_usdt: params[8],
              venue_trade_id: params[9],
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
              fee_asset: params[6],
              fee_amount: params[7],
              rate: params[8],
              raw_market_rate: params[9],
              spread_bps: params[10],
              quote_id: params[11],
              status: 'COMPLETED',
              idempotency_key: params[12],
              created_at: new Date().toISOString(),
            };
            state.conversions.push(row);
            return { rows: [row], rowCount: 1 };
          }

          // Manual purchase orders
          if (s.includes('FROM public.receiving_addresses')) {
            return { rows: state.receivingAddresses, rowCount: state.receivingAddresses.length };
          }
          if (s.includes('FROM public.receiving_address_audit_logs')) {
            return { rows: [], rowCount: 0 };
          }
          if (s.includes('FROM public.manual_purchase_orders WHERE UPPER(receiving_network)')) {
            return { rows: [], rowCount: 0 };
          }
          if (s.includes('FROM public.manual_purchase_orders')) {
            if (s.startsWith('SELECT user_id FROM public.manual_purchase_orders WHERE id = $1')) {
              const o = state.manualOrders.find((r) => r.id === params[0]);
              return { rows: o ? [{ user_id: o.user_id }] : [], rowCount: o ? 1 : 0 };
            }
            if (s.includes('WHERE id = $1')) {
              const o = state.manualOrders.find((r) => r.id === params[0]);
              return { rows: o ? [{ ...o }] : [], rowCount: o ? 1 : 0 };
            }
            return { rows: [], rowCount: 0 };
          }
          if (s.includes('FROM public.manual_purchase_order_events')) {
            return { rows: [], rowCount: 0 };
          }
          if (s.startsWith('INSERT INTO public.manual_purchase_orders')) {
            const row = {
              id: params[0],
              order_ref: params[1],
              user_id: params[2],
              pair_symbol: params[3],
              base_asset: params[4],
              quote_asset: params[5],
              order_type: params[6],
              requested_quote_amount: params[7],
              limit_price: params[8],
              reference_price: params[9],
              fee_rate: params[10],
              estimated_fee_usdt: params[11],
              estimated_crypto_amount: params[12],
              total_payment_amount: params[13],
              payment_asset: params[14],
              receiving_network: params[15],
              receiving_address_id: params[16],
              receiving_address: params[17],
              receiving_memo_or_tag: params[18],
              status: params[19],
              idempotency_key: params[20],
              version: params[21],
              created_at: params[22],
              updated_at: params[23],
            };
            state.manualOrders.push(row);
            return { rows: [row], rowCount: 1 };
          }
          if (s.startsWith('UPDATE public.manual_purchase_orders')) {
            const o = state.manualOrders.find((r) => r.id === params[0]);
            if (!o) return { rows: [], rowCount: 0 };
            if (s.includes("SET status = 'COMPLETED'")) {
              if (o.status !== 'APPROVED') return { rows: [], rowCount: 0 };
              o.status = 'COMPLETED';
              o.final_crypto_amount = params[1];
              o.final_fee_usdt = params[2];
              o.admin_remark = params[3];
              o.fulfilled_by = params[4];
              o.fulfilled_at = params[5];
              o.credited_tx_id = params[6];
              o.version = params[7];
            } else {
              o.payment_tx_hash = params[1];
              o.actual_amount_sent = params[2];
              o.payment_note = params[3];
              o.payment_submitted_at = params[4];
              o.status = params[5];
              o.tx_hash_checked = params[6];
              o.address_matched = params[7];
              o.network_matched = params[8];
              o.amount_verified = params[9];
              o.duplicate_clear = params[10];
              o.rejection_reason = params[11];
              o.reviewed_by = params[12];
              o.reviewed_at = params[13];
              o.version = params[14];
              o.updated_at = params[15];
            }
            return { rows: [{ id: o.id }], rowCount: 1 };
          }
          if (s.startsWith('SELECT EXISTS(')) {
            return { rows: [{ dup: false }], rowCount: 1 };
          }

          // Ledger transactions & entries
          if (s.includes('FROM public.ledger_transactions WHERE idempotency_key = $1')) {
            const tx = state.ledgerTxs.find((t) => t.idempotency_key === params[0]);
            return { rows: tx ? [tx] : [], rowCount: tx ? 1 : 0 };
          }
          if (s.startsWith('INSERT INTO public.ledger_transactions')) {
            if (failOnNextLedgerTxInsert) {
              failOnNextLedgerTxInsert = false;
              throw new Error('Injected mid-transaction DB failure');
            }
            const tx = {
              id: s.includes('VALUES ($1') && params.length >= 8 ? params[0] : crypto.randomUUID(),
              user_id: params.length >= 8 && String(params[0]).length === 36 && String(params[1]).length === 36 ? params[1] : params[0],
              idempotency_key: params.find((p) => typeof p === 'string' && !p.includes(' ') && p.length >= 4 && p !== customerId && p !== adminAId && p !== adminBId) ?? crypto.randomUUID(),
              created_at: new Date().toISOString(),
              summary: params[params.length - 1],
            };
            state.ledgerTxs.push(tx);
            return { rows: [{ ...tx, type: 'adjustment', reference_id: 'ref', source_account: 'company_inventory_desk', reason_code: 'CORRECTION', reversal_of_tx_id: null }], rowCount: 1 };
          }
          if (s.startsWith('INSERT INTO public.ledger_entries')) {
            const row = { id: crypto.randomUUID(), sql: s, params, created_at: new Date().toISOString() };
            state.ledgerEntries.push(row);
            return { rows: [{ id: row.id, transaction_id: params[0], user_id: params[1], asset_symbol: params[2], bucket: 'available', delta_amount: params[3], balance_after: params[4], entry_role: params[5], created_at: row.created_at }], rowCount: 1 };
          }
          if (
            s.startsWith('INSERT INTO public.admin_audit_logs') ||
            s.startsWith('INSERT INTO public.notifications') ||
            s.startsWith('INSERT INTO public.manual_purchase_order_events')
          ) {
            return { rows: [], rowCount: 1 };
          }

          throw new Error(`Unhandled SQL in financial test DB: ${s}`);
        },
        release() {},
      };
    },
  } as unknown as Pool;

  return {
    pool,
    customerId,
    adminAId,
    adminBId,
    mpoReceivingAddrId,
    getState: () => state,
    injectLedgerFailureOnce: () => {
      failOnNextLedgerTxInsert = true;
    },
  };
}

test('Admin balance adjustments enforce available inventory, atomic rollback on failure, and concurrency-safe idempotency', async () => {
  const db = createTransactionalMockDb();
  let actor: TestActor = {
    userId: db.adminAId,
    email: 'admin.a@example.com',
    fullName: 'Finance Admin',
    role: 'finance_admin',
    accountStatus: 'active',
    kycStatus: 'approved',
  };

  const router = createAdminOpsRouter({ pool: db.pool, authMiddleware: makeAuthMiddleware(() => actor) });

  await withServer(router, async (baseUrl) => {
    const initialCustomerBtc = Number(
      db.getState().walletBalances.find((b) => b.asset_symbol === 'BTC')?.available
    );
    const initialInvBtc = Number(
      db.getState().companyInventory.find((i) => i.asset_symbol === 'BTC')?.available_amount
    );
    assert.equal(initialCustomerBtc, 1);
    assert.equal(initialInvBtc, 2);

    // 1. Insufficient inventory rejected with 409, zero balance/inventory change
    const tooLarge = await fetch(`${baseUrl}/api/admin/adjustments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'adj-too-large-1' },
      body: JSON.stringify({
        userId: db.customerId,
        assetSymbol: 'BTC',
        direction: 'credit',
        amount: 2.5,
        reasonCode: 'MANUAL_CREDIT',
        note: 'Exceeds available BTC',
      }),
    });
    assert.equal(tooLarge.status, 409);
    assert.equal(
      Number(db.getState().walletBalances.find((b) => b.asset_symbol === 'BTC')?.available),
      1
    );
    assert.equal(
      Number(db.getState().companyInventory.find((i) => i.asset_symbol === 'BTC')?.available_amount),
      2
    );

    // 2. Atomicity rollback: inject DB failure after inventory debit & wallet credit, before commit -> BOTH revert
    db.injectLedgerFailureOnce();
    const failTx = await fetch(`${baseUrl}/api/admin/adjustments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'adj-atomic-rollback-1' },
      body: JSON.stringify({
        userId: db.customerId,
        assetSymbol: 'BTC',
        direction: 'credit',
        amount: 0.5,
        reasonCode: 'MANUAL_CREDIT',
        note: 'Atomic rollback verification',
      }),
    });
    assert.equal(failTx.status, 500);
    assert.equal(
      Number(db.getState().walletBalances.find((b) => b.asset_symbol === 'BTC')?.available),
      1
    );
    assert.equal(
      Number(db.getState().companyInventory.find((i) => i.asset_symbol === 'BTC')?.available_amount),
      2
    );
    assert.equal(db.getState().inventoryMovements.length, 0);

    // 3. Concurrent duplicate admin credit (double-click / 3 simultaneous retries with same key) -> only 1 execution!
    const [r1, r2, r3] = await Promise.all(
      [1, 2, 3].map(() =>
        fetch(`${baseUrl}/api/admin/adjustments`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'adj-concurrent-btc-1' },
          body: JSON.stringify({
            userId: db.customerId,
            assetSymbol: 'BTC',
            direction: 'credit',
            amount: 0.5,
            reasonCode: 'MANUAL_CREDIT',
            note: 'Inventory-backed credit',
          }),
        })
      )
    );
    const statuses = [r1.status, r2.status, r3.status].sort((a, b) => a - b);
    assert.deepEqual(statuses, [200, 200, 201]);
    assert.equal(
      Number(db.getState().walletBalances.find((b) => b.asset_symbol === 'BTC')?.available),
      1.5
    );
    assert.equal(
      Number(db.getState().companyInventory.find((i) => i.asset_symbol === 'BTC')?.available_amount),
      1.5
    );
    assert.equal(db.getState().inventoryMovements.length, 1);

    // 4. Reusing same key with different amount or different admin actor -> 409 CONFLICT
    const mismatchPayload = await fetch(`${baseUrl}/api/admin/adjustments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'adj-concurrent-btc-1' },
      body: JSON.stringify({
        userId: db.customerId,
        assetSymbol: 'BTC',
        direction: 'credit',
        amount: 0.75,
        reasonCode: 'MANUAL_CREDIT',
        note: 'Inventory-backed credit',
      }),
    });
    assert.equal(mismatchPayload.status, 409);

    actor = { ...actor, userId: db.adminBId };
    const mismatchActor = await fetch(`${baseUrl}/api/admin/adjustments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'adj-concurrent-btc-1' },
      body: JSON.stringify({
        userId: db.customerId,
        assetSymbol: 'BTC',
        direction: 'credit',
        amount: 0.5,
        reasonCode: 'MANUAL_CREDIT',
        note: 'Inventory-backed credit',
      }),
    });
    assert.equal(mismatchActor.status, 409);
  });
});

test('Deposits, Withdrawals, Spot Buy/Sell, Convert, Treasury Funding, and Manual Purchase Orders enforce concurrency-safe idempotency across retries & double-clicks', async () => {
  const db = createTransactionalMockDb();
  let actor: TestActor = {
    userId: db.customerId,
    email: 'customer@example.com',
    fullName: 'Alice Trader',
    role: 'customer',
    accountStatus: 'active',
    kycStatus: 'approved',
  };

  const combined = express.Router();
  combined.use(createAdminOpsRouter({ pool: db.pool, authMiddleware: makeAuthMiddleware(() => actor) }));
  combined.use(
    createDepositsRouter({ pool: db.pool, authMiddleware: makeAuthMiddleware(() => actor) })
  );
  combined.use(
    createWithdrawalsRouter({
      pool: db.pool,
      authMiddleware: makeAuthMiddleware(() => actor),
      verifyPasswordFn: async () => true,
      getAssetUsdtPriceFn: async () => ({
        ok: true,
        pairSymbol: 'USDT/USDT',
        price: 1,
        priceText: '1',
        sourceName: 'Peg',
        fetchedAt: new Date().toISOString(),
      }),
    })
  );
  combined.use(
    createTradingRouter({
      pool: db.pool,
      authMiddleware: makeAuthMiddleware(() => actor),
      getLivePriceFn: async (sym) => ({
        ok: true,
        pairSymbol: sym,
        price: sym === 'BTC/USDT' ? 50000 : 2500,
        priceText: sym === 'BTC/USDT' ? '50000' : '2500',
        sourceName: 'Kraken Spot Market Feed',
        fetchedAt: new Date().toISOString(),
      }),
      getAssetUsdtPriceFn: async (asset) => ({
        ok: true,
        pairSymbol: `${asset}/USDT`,
        price: asset === 'USDT' ? 1 : asset === 'BTC' ? 50000 : 2500,
        priceText: asset === 'USDT' ? '1' : asset === 'BTC' ? '50000' : '2500',
        sourceName: 'Kraken Spot Market Feed',
        fetchedAt: new Date().toISOString(),
      }),
    })
  );
  combined.use(
    createPurchaseOrdersRouter({
      pool: db.pool,
      authMiddleware: makeAuthMiddleware(() => actor),
      preferDbPrice: false,
    })
  );

  await withServer(combined, async (baseUrl) => {
    // 1. Concurrent double-click on Deposit submission + sequential retry + payload mismatch
    const depPayload = {
      assetSymbol: 'USDT',
      networkCode: 'TRC-20',
      amount: 500,
      txHash: 'trc20_concurrent_deposit_hash_001',
    };
    const [dep1, dep2] = await Promise.all([
      fetch(`${baseUrl}/api/deposits`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'dep-submit-dup-1' },
        body: JSON.stringify(depPayload),
      }),
      fetch(`${baseUrl}/api/deposits`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'dep-submit-dup-1' },
        body: JSON.stringify(depPayload),
      }),
    ]);
    assert.deepEqual([dep1.status, dep2.status].sort((a, b) => a - b), [200, 201]);
    assert.equal(db.getState().deposits.length, 1);
    const depositId = String(db.getState().deposits[0].id);

    const depMismatch = await fetch(`${baseUrl}/api/deposits`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'dep-submit-dup-1' },
      body: JSON.stringify({ ...depPayload, amount: 900 }),
    });
    assert.equal(depMismatch.status, 409);

    // 2. Concurrent Admin Deposit finality & review approval credit -> only 1 wallet credit!
    actor = { ...actor, userId: db.adminAId, role: 'finance_admin', fullName: 'Admin A' };
    const [fin1, fin2] = await Promise.all([
      fetch(`${baseUrl}/api/admin/deposits/${depositId}/confirm-finality`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'dep-fin-dup-1' },
        body: JSON.stringify({ confirmations: 20 }),
      }),
      fetch(`${baseUrl}/api/admin/deposits/${depositId}/confirm-finality`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'dep-fin-dup-1' },
        body: JSON.stringify({ confirmations: 20 }),
      }),
    ]);
    assert.equal(fin1.status, 200);
    assert.equal(fin2.status, 200);

    const [rev1, rev2] = await Promise.all([
      fetch(`${baseUrl}/api/admin/deposits/${depositId}/review`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'dep-rev-dup-1' },
        body: JSON.stringify({ decision: 'approved', adminNote: 'On-chain finality confirmed' }),
      }),
      fetch(`${baseUrl}/api/admin/deposits/${depositId}/review`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'dep-rev-dup-1' },
        body: JSON.stringify({ decision: 'approved', adminNote: 'On-chain finality confirmed' }),
      }),
    ]);
    assert.equal(rev1.status, 200);
    assert.equal(rev2.status, 200);
    assert.equal(
      Number(db.getState().walletBalances.find((b) => b.asset_symbol === 'USDT')?.available),
      20500
    );

    // 3. Concurrent automatic withdrawal submit idempotency & inventory debit
    actor = { ...actor, userId: db.customerId, role: 'customer', fullName: 'Alice Trader' };
    const wdPayload = {
      assetSymbol: 'USDT',
      networkCode: 'TRC-20',
      destinationAddress: 'TQn9Y2khEsLJW1ChVWFMSMeRDow5KcbLSE',
      grossAmount: 500,
      currentPassword: 'Password123!',
    };
    const [wd1, wd2] = await Promise.all([
      fetch(`${baseUrl}/api/withdrawals`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'wd-sub-dup-1' },
        body: JSON.stringify(wdPayload),
      }),
      fetch(`${baseUrl}/api/withdrawals`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'wd-sub-dup-1' },
        body: JSON.stringify(wdPayload),
      }),
    ]);
    assert.deepEqual([wd1.status, wd2.status].sort((a, b) => a - b), [200, 201]);
    assert.equal(db.getState().withdrawals.length, 1);
    assert.equal(String(db.getState().withdrawals[0].status), 'COMPLETED');
    assert.equal(
      Number(db.getState().walletBalances.find((b) => b.asset_symbol === 'USDT')?.available),
      20000
    );
    assert.equal(
      Number(db.getState().walletBalances.find((b) => b.asset_symbol === 'USDT')?.reserved),
      0
    );
    assert.equal(
      Number(db.getState().companyInventory.find((i) => i.asset_symbol === 'USDT')?.available_amount),
      49500
    );
    const withdrawalId = String(db.getState().withdrawals[0].id);

    const wdConflict = await fetch(`${baseUrl}/api/withdrawals`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'wd-sub-dup-1' },
      body: JSON.stringify({ ...wdPayload, grossAmount: 600 }),
    });
    assert.equal(wdConflict.status, 409);

    const cancelCompleted = await fetch(`${baseUrl}/api/withdrawals/${withdrawalId}/cancel`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'wd-can-dup-1' },
    });
    assert.equal(cancelCompleted.status, 409);
    assert.equal(
      Number(db.getState().walletBalances.find((b) => b.asset_symbol === 'USDT')?.available),
      20000
    );

    // 4. Spot Buy, Spot Sell, and Convert concurrent duplicate execution + payload mismatch
    const spotBuyQuoteRes = await fetch(`${baseUrl}/api/trading/quote`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'buy', pairSymbol: 'BTC/USDT', amount: 500 }),
    });
    assert.equal(spotBuyQuoteRes.status, 201);
    const buyQuoteId = ((await spotBuyQuoteRes.json()) as { data: { id: string } }).data.id;

    const [buyExec1, buyExec2] = await Promise.all([
      fetch(`${baseUrl}/api/trading/execute`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'trade-buy-dup-1' },
        body: JSON.stringify({ quoteId: buyQuoteId, amount: 500 }),
      }),
      fetch(`${baseUrl}/api/trading/execute`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'trade-buy-dup-1' },
        body: JSON.stringify({ quoteId: buyQuoteId, amount: 500 }),
      }),
    ]);
    assert.deepEqual([buyExec1.status, buyExec2.status].sort((a, b) => a - b), [200, 201]);
    assert.equal(db.getState().spotOrders.length, 1);

    const spotSellQuoteRes = await fetch(`${baseUrl}/api/trading/quote`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'sell', pairSymbol: 'BTC/USDT', amount: 0.01 }),
    });
    assert.equal(spotSellQuoteRes.status, 201);
    const sellQuoteId = ((await spotSellQuoteRes.json()) as { data: { id: string } }).data.id;

    const [sellExec1, sellExec2] = await Promise.all([
      fetch(`${baseUrl}/api/trading/execute`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'trade-sell-dup-1' },
        body: JSON.stringify({ quoteId: sellQuoteId, amount: 0.01 }),
      }),
      fetch(`${baseUrl}/api/trading/execute`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'trade-sell-dup-1' },
        body: JSON.stringify({ quoteId: sellQuoteId, amount: 0.01 }),
      }),
    ]);
    assert.deepEqual([sellExec1.status, sellExec2.status].sort((a, b) => a - b), [200, 201]);
    assert.equal(db.getState().spotOrders.length, 2);

    const convQuoteRes = await fetch(`${baseUrl}/api/trading/quote`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'convert', fromAsset: 'BTC', toAsset: 'ETH', amount: 0.05 }),
    });
    assert.equal(convQuoteRes.status, 201);
    const convQuoteId = ((await convQuoteRes.json()) as { data: { id: string } }).data.id;

    const [convExec1, convExec2] = await Promise.all([
      fetch(`${baseUrl}/api/trading/execute`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'trade-conv-dup-1' },
        body: JSON.stringify({ quoteId: convQuoteId, amount: 0.05 }),
      }),
      fetch(`${baseUrl}/api/trading/execute`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'trade-conv-dup-1' },
        body: JSON.stringify({ quoteId: convQuoteId, amount: 0.05 }),
      }),
    ]);
    assert.deepEqual([convExec1.status, convExec2.status].sort((a, b) => a - b), [200, 201]);
    assert.equal(db.getState().conversions.length, 1);

    const tradeMismatch = await fetch(`${baseUrl}/api/trading/execute`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'trade-conv-dup-1' },
      body: JSON.stringify({ quoteId: convQuoteId, amount: 0.09 }),
    });
    assert.equal(tradeMismatch.status, 409);

    // 5. Inventory Funding concurrent request + concurrent approval & execution idempotency
    actor = { ...actor, userId: db.adminAId, role: 'finance_admin', fullName: 'Admin A' };
    const tfPayload = {
      treasuryWalletId: '99999999-9999-4999-8999-999999999999',
      direction: 'fund_inventory',
      amount: 1.5,
      note: 'Concurrent BTC funding',
    };
    const [tf1, tf2] = await Promise.all([
      fetch(`${baseUrl}/api/admin/treasury/funding`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'tf-conc-1' },
        body: JSON.stringify(tfPayload),
      }),
      fetch(`${baseUrl}/api/admin/treasury/funding`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'tf-conc-1' },
        body: JSON.stringify(tfPayload),
      }),
    ]);
    assert.deepEqual([tf1.status, tf2.status].sort((a, b) => a - b), [200, 201]);
    assert.equal(db.getState().treasuryFunding.length, 1);

    // 6. Manual purchase payment submission concurrent replay + different payload 409
    actor = { ...actor, userId: db.customerId, role: 'customer', fullName: 'Alice Trader' };
    const mpoCreate = await fetch(`${baseUrl}/api/purchase-orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'mpo-pg-create-1' },
      body: JSON.stringify({
        pairSymbol: 'BTC/USDT',
        side: 'buy',
        orderType: 'MARKET',
        requestedQuoteAmount: 1000,
        receivingAddressId: db.mpoReceivingAddrId,
      }),
    });
    assert.equal(mpoCreate.status, 201);
    const mpoId = ((await mpoCreate.json()) as { data: { id: string } }).data.id;

    const payPayload = { paymentTxHash: 'TRX_CONC_MPO_HASH_778899', actualAmountSent: 1000 };
    const [mp1, mp2] = await Promise.all([
      fetch(`${baseUrl}/api/purchase-orders/${mpoId}/payment`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'mpo-pg-pay-1' },
        body: JSON.stringify(payPayload),
      }),
      fetch(`${baseUrl}/api/purchase-orders/${mpoId}/payment`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'mpo-pg-pay-1' },
        body: JSON.stringify(payPayload),
      }),
    ]);
    assert.equal(mp1.status, 200);
    assert.equal(mp2.status, 200);

    const mpMismatch = await fetch(`${baseUrl}/api/purchase-orders/${mpoId}/payment`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'mpo-pg-pay-1' },
      body: JSON.stringify({ paymentTxHash: 'TRX_DIFFERENT_HASH_000', actualAmountSent: 1000 }),
    });
    assert.equal(mpMismatch.status, 409);
  });
});
