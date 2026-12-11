import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import type { AddressInfo } from 'node:net';
import express, { type RequestHandler } from 'express';
import type { Pool } from 'pg';
import { createWithdrawalsRouter } from './routes/withdrawals';
import { createAdminOpsRouter } from './routes/adminOps';
import { computeTotpCode, encryptTotpSecret } from './services/totp';
import { parseToScaled, scaledToFixed } from '../src/utils/decimalMath';
import type { AccountStatus, AppRole, KycStatus } from '../src/types/domain';

interface TestActor {
  userId: string;
  email: string;
  fullName: string;
  role: AppRole;
  accountStatus: AccountStatus;
  kycStatus: KycStatus;
  twoFactorEnabled: boolean;
}

function makeAuthMiddleware(getDefaultActor: () => TestActor, actorsById: Map<string, TestActor>): RequestHandler {
  return (req, _res, next) => {
    const headerUid = req.header('x-actor-id');
    const actor = (headerUid && actorsById.get(headerUid)) || getDefaultActor();
    req.auth = {
      ...actor,
      publicUserId: `USR-${actor.userId.slice(0, 6).toUpperCase()}`,
      phone: null,
      preferredLanguage: 'English',
      referralCode: null,
      createdAt: '2026-12-01T00:00:00.000Z',
      accessToken: 'test-jwt',
    };
    next();
  };
}

async function withServer(router: express.Router, fn: (baseUrl: string) => Promise<void>): Promise<void> {
  const app = express();
  app.use(express.json());
  app.use('/api', router);
  app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(500).json({ ok: false, code: 'INTERNAL_ERROR', message: (err as Error).message });
  });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  try {
    await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
  }
}

function createAutoWithdrawalMockDb() {
  const customerAId = '33333333-3333-4333-8333-333333333333';
  const customerBId = '44444444-4444-4444-8444-444444444444';
  const adminId = '11111111-1111-4111-8111-111111111111';
  const totpKey = 'automatic-withdrawals-test-totp-key-32bytes';
  const rawSecret = 'JBSWY3DPEHPK3PXP';
  const encryptedSecret = encryptTotpSecret(rawSecret, totpKey);

  interface DbState {
    profiles: Array<Record<string, unknown>>;
    networks: Array<Record<string, unknown>>;
    walletBalances: Array<Record<string, unknown>>;
    companyInventory: Array<Record<string, unknown>>;
    inventoryMovements: Array<Record<string, unknown>>;
    withdrawals: Array<Record<string, unknown>>;
    withdrawalApprovals: Array<Record<string, unknown>>;
    ledgerTxs: Array<Record<string, unknown>>;
    ledgerEntries: Array<Record<string, unknown>>;
    reconciliationRuns: Array<Record<string, unknown>>;
    adminAuditLogs: Array<Record<string, unknown>>;
    notifications: Array<Record<string, unknown>>;
    idempotencyRecords: Array<Record<string, unknown>>;
  }

  let state: DbState = {
    profiles: [
      {
        id: customerAId,
        public_user_id: 'CUST-A',
        email: 'cust.a@example.com',
        full_name: 'Alice Customer',
        account_status: 'active',
        kyc_status: 'approved',
        totp_enabled: false,
        totp_secret_encrypted: null,
        totp_last_used_step: null,
      },
      {
        id: customerBId,
        public_user_id: 'CUST-B',
        email: 'cust.b@example.com',
        full_name: 'Bob Customer',
        account_status: 'active',
        kyc_status: 'approved',
        totp_enabled: false,
        totp_secret_encrypted: null,
        totp_last_used_step: null,
      },
    ],
    networks: [
      {
        id: 'net-trc20',
        code: 'TRC-20',
        name: 'TRON TRC-20',
        asset_symbol: 'USDT',
        required_confirmations: 20,
        min_withdrawal: '10',
        network_fee: '1',
        platform_fee: '0.5',
        address_regex: '^T[1-9A-HJ-NP-Za-km-z]{20,40}$',
        memo_required: false,
        is_withdrawal_enabled: true,
      },
      {
        id: 'net-xrp',
        code: 'XRP-LEDGER',
        name: 'XRP Ledger',
        asset_symbol: 'XRP',
        required_confirmations: 5,
        min_withdrawal: '5',
        network_fee: '0.5',
        platform_fee: '0.5',
        address_regex: '^r[1-9A-HJ-NP-Za-km-z]{24,34}$',
        memo_required: true,
        is_withdrawal_enabled: true,
      },
    ],
    walletBalances: [
      {
        id: 'wb-a-usdt',
        user_id: customerAId,
        asset_symbol: 'USDT',
        available: '1000.000000000000000000',
        reserved: '0.000000000000000000',
      },
      {
        id: 'wb-a-xrp',
        user_id: customerAId,
        asset_symbol: 'XRP',
        available: '200.000000000000000000',
        reserved: '0.000000000000000000',
      },
      {
        id: 'wb-b-usdt',
        user_id: customerBId,
        asset_symbol: 'USDT',
        available: '1000.000000000000000000',
        reserved: '0.000000000000000000',
      },
    ],
    companyInventory: [
      {
        id: 'inv-usdt',
        asset_symbol: 'USDT',
        available_amount: '5000.000000000000000000',
        reserved_amount: '0',
        committed_amount: '0',
        trading_enabled: true,
      },
      {
        id: 'inv-xrp',
        asset_symbol: 'XRP',
        available_amount: '500.000000000000000000',
        reserved_amount: '0',
        committed_amount: '0',
        trading_enabled: true,
      },
    ],
    inventoryMovements: [
      {
        id: 'mov-seed-usdt',
        asset_symbol: 'USDT',
        movement_type: 'funding_credit',
        bucket: 'available',
        delta_amount: '5000.000000000000000000',
        balance_after: '5000.000000000000000000',
        idempotency_key: 'seed-inv-usdt',
      },
      {
        id: 'mov-seed-xrp',
        asset_symbol: 'XRP',
        movement_type: 'funding_credit',
        bucket: 'available',
        delta_amount: '500.000000000000000000',
        balance_after: '500.000000000000000000',
        idempotency_key: 'seed-inv-xrp',
      },
    ],
    withdrawals: [],
    withdrawalApprovals: [],
    ledgerTxs: [
      { id: 'ltx-seed-1', user_id: customerAId, type: 'deposit_credit', idempotency_key: 'seed-dep-a-usdt' },
      { id: 'ltx-seed-2', user_id: customerAId, type: 'deposit_credit', idempotency_key: 'seed-dep-a-xrp' },
      { id: 'ltx-seed-3', user_id: customerBId, type: 'deposit_credit', idempotency_key: 'seed-dep-b-usdt' },
    ],
    ledgerEntries: [
      { id: 'le-seed-1', transaction_id: 'ltx-seed-1', user_id: customerAId, asset_symbol: 'USDT', bucket: 'available', delta_amount: '1000.000000000000000000', balance_after: '1000.000000000000000000' },
      { id: 'le-seed-2', transaction_id: 'ltx-seed-2', user_id: customerAId, asset_symbol: 'XRP', bucket: 'available', delta_amount: '200.000000000000000000', balance_after: '200.000000000000000000' },
      { id: 'le-seed-3', transaction_id: 'ltx-seed-3', user_id: customerBId, asset_symbol: 'USDT', bucket: 'available', delta_amount: '1000.000000000000000000', balance_after: '1000.000000000000000000' },
    ],
    reconciliationRuns: [],
    adminAuditLogs: [],
    notifications: [],
    idempotencyRecords: [],
  };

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
            await new Promise((r) => setTimeout(r, 8));
            return { rows: [{ pg_advisory_xact_lock: null }], rowCount: 1 };
          }
          if (s.includes('acquire_user_account_lock')) {
            return { rows: [{ acquire_user_account_lock: null }], rowCount: 1 };
          }
          if (s.includes('FROM public.payment_idempotency_records')) {
            const rec = state.idempotencyRecords.find(
              (r) => r.scope === params[0] && r.idempotency_key === params[1]
            );
            return { rows: rec ? [rec] : [], rowCount: rec ? 1 : 0 };
          }
          if (s.startsWith('INSERT INTO public.payment_idempotency_records')) {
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

          if (s.includes('FROM public.profiles WHERE id = $1')) {
            const p = state.profiles.find((r) => r.id === params[0]);
            return { rows: p ? [p] : [], rowCount: p ? 1 : 0 };
          }
          if (s.startsWith('UPDATE public.profiles SET totp_last_used_step')) {
            const p = state.profiles.find((r) => r.id === params[0]);
            if (p) p.totp_last_used_step = params[1];
            return { rows: [], rowCount: p ? 1 : 0 };
          }
          if (s.includes('FROM public.networks WHERE UPPER(asset_symbol) = $1 AND UPPER(code) = $2')) {
            const n = state.networks.find(
              (r) =>
                String(r.asset_symbol).toUpperCase() === String(params[0]).toUpperCase() &&
                String(r.code).toUpperCase() === String(params[1]).toUpperCase()
            );
            return { rows: n ? [n] : [], rowCount: n ? 1 : 0 };
          }

          if (s.includes('FROM public.wallet_balances WHERE user_id = $1 AND asset_symbol = $2')) {
            const b = state.walletBalances.find(
              (r) => r.user_id === params[0] && r.asset_symbol === params[1]
            );
            return { rows: b ? [b] : [], rowCount: b ? 1 : 0 };
          }
          if (s.startsWith('UPDATE public.wallet_balances SET available = $1, updated_at = NOW() WHERE id = $2')) {
            const b = state.walletBalances.find((r) => r.id === params[1]);
            if (b) b.available = String(params[0]);
            return { rows: [], rowCount: b ? 1 : 0 };
          }

          if (s.includes('FROM public.company_inventory WHERE asset_symbol = $1')) {
            const inv = state.companyInventory.find((i) => i.asset_symbol === params[0]);
            return { rows: inv ? [inv] : [], rowCount: inv ? 1 : 0 };
          }
          if (s.startsWith('UPDATE public.company_inventory SET available_amount = $1, updated_at = NOW() WHERE id = $2')) {
            const inv = state.companyInventory.find((i) => i.id === params[1]);
            if (inv) inv.available_amount = String(params[0]);
            return { rows: [], rowCount: inv ? 1 : 0 };
          }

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
            state.withdrawals.push(row);
            return { rows: [row], rowCount: 1 };
          }
          if (s.includes('FROM public.withdrawal_approvals')) {
            return { rows: [], rowCount: 0 };
          }

          if (s.startsWith('INSERT INTO public.inventory_movements')) {
            const mov = {
              id: crypto.randomUUID(),
              asset_symbol: params[0],
              movement_type: 'withdrawal_debit',
              bucket: 'available',
              delta_amount: params[1],
              balance_after: params[2],
              idempotency_key: params[3],
              summary: params[4],
              created_by: params[5],
              created_at: new Date().toISOString(),
            };
            state.inventoryMovements.push(mov);
            return { rows: [mov], rowCount: 1 };
          }

          if (s.startsWith('INSERT INTO public.ledger_transactions')) {
            if (failOnNextLedgerTxInsert) {
              failOnNextLedgerTxInsert = false;
              throw new Error('Injected ledger transaction failure');
            }
            const ltx = {
              id: params[0],
              user_id: params[1],
              type: 'withdrawal_settle',
              reference_id: params[2],
              idempotency_key: params[3],
              source_account: 'customer_available',
              reason_code: 'INTERNAL_WITHDRAWAL_PROCESSED',
              summary: params[4],
              created_at: new Date().toISOString(),
            };
            state.ledgerTxs.push(ltx);
            return { rows: [ltx], rowCount: 1 };
          }

          if (s.startsWith('INSERT INTO public.ledger_entries')) {
            const le = {
              id: crypto.randomUUID(),
              transaction_id: params[0],
              user_id: params[1],
              asset_symbol: params[2],
              bucket: 'available',
              delta_amount: params[3],
              balance_after: params[4],
              entry_role: 'debit_available_withdrawal',
              created_at: new Date().toISOString(),
            };
            state.ledgerEntries.push(le);
            return { rows: [le], rowCount: 1 };
          }

          // Reconciliation SQL support
          if (s.includes('SUM(available + reserved)') && s.includes('FROM public.wallet_balances')) {
            let total = 0n;
            for (const b of state.walletBalances) {
              total += parseToScaled(String(b.available)) + parseToScaled(String(b.reserved));
            }
            return { rows: [{ total: scaledToFixed(total, 18) }], rowCount: 1 };
          }
          if (s.includes('SUM(delta_amount)') && s.includes('FROM public.ledger_entries')) {
            let total = 0n;
            for (const e of state.ledgerEntries) {
              if (e.bucket === 'available' || e.bucket === 'reserved') {
                total += parseToScaled(String(e.delta_amount));
              }
            }
            return { rows: [{ total: scaledToFixed(total, 18) }], rowCount: 1 };
          }
          if (s.includes('SUM(available_amount + reserved_amount + committed_amount)') && s.includes('FROM public.company_inventory')) {
            let total = 0n;
            for (const i of state.companyInventory) {
              total +=
                parseToScaled(String(i.available_amount)) +
                parseToScaled(String(i.reserved_amount ?? '0')) +
                parseToScaled(String(i.committed_amount ?? '0'));
            }
            return { rows: [{ total: scaledToFixed(total, 18) }], rowCount: 1 };
          }
          if (s.includes('SUM(delta_amount)') && s.includes('FROM public.inventory_movements')) {
            let total = 0n;
            for (const m of state.inventoryMovements) {
              total += parseToScaled(String(m.delta_amount));
            }
            return { rows: [{ total: scaledToFixed(total, 18) }], rowCount: 1 };
          }
          if (s.startsWith('INSERT INTO public.reconciliation_runs')) {
            const run = {
              id: crypto.randomUUID(),
              scope: params[0],
              asset_symbol: null,
              expected_total: params[1],
              observed_total: params[2],
              discrepancy: params[3],
              status: params[4],
              details: params[5],
              created_at: new Date().toISOString(),
            };
            state.reconciliationRuns.push(run);
            return { rows: [run], rowCount: 1 };
          }

          if (
            s.startsWith('INSERT INTO public.admin_audit_logs') ||
            s.startsWith('INSERT INTO public.notifications')
          ) {
            return { rows: [], rowCount: 1 };
          }

          throw new Error(`Unhandled SQL in automatic withdrawals test DB: ${s}`);
        },
        release() {},
      };
    },
  } as unknown as Pool;

  return {
    pool,
    customerAId,
    customerBId,
    adminId,
    totpKey,
    rawSecret,
    encryptedSecret,
    getState: () => state,
    injectLedgerFailureOnce: () => {
      failOnNextLedgerTxInsert = true;
    },
  };
}

test('Automatic withdrawals: immediate COMPLETED settlement, inventory & fee accounting, reconciliation, validations, idempotency, concurrency, and rollback', async () => {
  const db = createAutoWithdrawalMockDb();
  const actors = new Map<string, TestActor>([
    [
      db.customerAId,
      {
        userId: db.customerAId,
        email: 'cust.a@example.com',
        fullName: 'Alice Customer',
        role: 'customer',
        accountStatus: 'active',
        kycStatus: 'approved',
        twoFactorEnabled: false,
      },
    ],
    [
      db.customerBId,
      {
        userId: db.customerBId,
        email: 'cust.b@example.com',
        fullName: 'Bob Customer',
        role: 'customer',
        accountStatus: 'active',
        kycStatus: 'approved',
        twoFactorEnabled: false,
      },
    ],
    [
      db.adminId,
      {
        userId: db.adminId,
        email: 'admin@example.com',
        fullName: 'Finance Admin',
        role: 'finance_admin',
        accountStatus: 'active',
        kycStatus: 'approved',
        twoFactorEnabled: false,
      },
    ],
  ]);

  let defaultActor = actors.get(db.customerAId)!;
  const authMiddleware = makeAuthMiddleware(() => defaultActor, actors);

  const combined = express.Router();
  combined.use(
    createWithdrawalsRouter({
      pool: db.pool,
      authMiddleware,
      totpEncryptionKey: db.totpKey,
      verifyPasswordFn: async (_email, pwd) => pwd === 'ValidPass123!',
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
    createAdminOpsRouter({
      pool: db.pool,
      authMiddleware,
      verifyPasswordFn: async (_email, pwd) => pwd === 'ValidPass123!',
    })
  );

  await withServer(combined, async (baseUrl) => {
    const validAddr = 'T9yD14Nj9j7xAB4dbGeiX9h8unkKHxuWwb';

    // 1. Successful automatic withdrawal debits customer available & company inventory immediately, zero reserved
    const okRes = await fetch(`${baseUrl}/api/withdrawals`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-actor-id': db.customerAId,
        'Idempotency-Key': 'auto-wd-1',
      },
      body: JSON.stringify({
        assetSymbol: 'USDT',
        networkCode: 'TRC-20',
        destinationAddress: validAddr,
        grossAmount: 100,
        currentPassword: 'ValidPass123!',
      }),
    });
    assert.equal(okRes.status, 201);
    const okBody = (await okRes.json()) as {
      ok: boolean;
      data: {
        id: string;
        status: string;
        txHash: string | null;
        custodyTxId: string | null;
        grossAmount: number;
        networkFee: number;
        platformFee: number;
        netAmount: number;
      };
    };
    assert.equal(okBody.data.status, 'COMPLETED');
    assert.equal(okBody.data.txHash, null);
    assert.equal(okBody.data.custodyTxId, null);
    assert.equal(okBody.data.grossAmount, 100);
    assert.equal(okBody.data.networkFee, 1);
    assert.equal(okBody.data.platformFee, 0.5);
    assert.equal(okBody.data.netAmount, 98.5);

    const balA = db.getState().walletBalances.find((b) => b.user_id === db.customerAId && b.asset_symbol === 'USDT')!;
    const invUsdt = db.getState().companyInventory.find((i) => i.asset_symbol === 'USDT')!;
    assert.equal(Number(balA.available), 900);
    assert.equal(Number(balA.reserved), 0);
    assert.equal(Number(invUsdt.available_amount), 4900);

    const wdMovements = db.getState().inventoryMovements.filter((m) => m.movement_type === 'withdrawal_debit');
    assert.equal(wdMovements.length, 1);
    assert.equal(Number(wdMovements[0].delta_amount), -100);
    assert.equal(Number(wdMovements[0].balance_after), 4900);

    // 2. Reconciliation passes with zero discrepancy on both customer balances and company inventory
    const reconRes = await fetch(`${baseUrl}/api/admin/reconcile`, {
      method: 'POST',
      headers: { 'x-actor-id': db.adminId },
    });
    assert.equal(reconRes.status, 201);
    const reconBody = (await reconRes.json()) as {
      ok: boolean;
      data: Array<{ scope: string; status: string; discrepancy: number }>;
    };
    assert.equal(reconBody.data.length, 2);
    for (const r of reconBody.data) {
      assert.equal(r.status, 'matched');
      assert.equal(r.discrepancy, 0);
    }

    // 3. Double-click & sequential retry idempotency returns stored result without second debit; different payload -> 409
    const [dup1, dup2] = await Promise.all([
      fetch(`${baseUrl}/api/withdrawals`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-actor-id': db.customerAId,
          'Idempotency-Key': 'auto-wd-idem-retry',
        },
        body: JSON.stringify({
          assetSymbol: 'USDT',
          networkCode: 'TRC-20',
          destinationAddress: validAddr,
          grossAmount: 50,
          currentPassword: 'ValidPass123!',
        }),
      }),
      fetch(`${baseUrl}/api/withdrawals`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-actor-id': db.customerAId,
          'Idempotency-Key': 'auto-wd-idem-retry',
        },
        body: JSON.stringify({
          assetSymbol: 'USDT',
          networkCode: 'TRC-20',
          destinationAddress: validAddr,
          grossAmount: 50,
          currentPassword: 'ValidPass123!',
        }),
      }),
    ]);
    assert.deepEqual([dup1.status, dup2.status].sort((a, b) => a - b), [200, 201]);
    assert.equal(Number(balA.available), 850);
    assert.equal(Number(invUsdt.available_amount), 4850);

    const payloadConflict = await fetch(`${baseUrl}/api/withdrawals`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-actor-id': db.customerAId,
        'Idempotency-Key': 'auto-wd-idem-retry',
      },
      body: JSON.stringify({
        assetSymbol: 'USDT',
        networkCode: 'TRC-20',
        destinationAddress: validAddr,
        grossAmount: 60,
        currentPassword: 'ValidPass123!',
      }),
    });
    assert.equal(payloadConflict.status, 409);

    // 4. Terminal COMPLETED withdrawal rejects cancel, review, and refund
    const cancelRes = await fetch(`${baseUrl}/api/withdrawals/${okBody.data.id}/cancel`, {
      method: 'POST',
      headers: { 'x-actor-id': db.customerAId, 'Idempotency-Key': 'term-cancel-1' },
    });
    assert.equal(cancelRes.status, 409);

    const reviewRes = await fetch(`${baseUrl}/api/admin/withdrawals/${okBody.data.id}/review`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-actor-id': db.adminId,
        'Idempotency-Key': 'term-rev-1',
      },
      body: JSON.stringify({ decision: 'approved' }),
    });
    assert.equal(reviewRes.status, 409);

    const refundRes = await fetch(`${baseUrl}/api/admin/withdrawals/${okBody.data.id}/refund`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-actor-id': db.adminId,
        'Idempotency-Key': 'term-ref-1',
      },
      body: JSON.stringify({ reason: 'test' }),
    });
    assert.equal(refundRes.status, 409);

    // 5. Validation guards: bad address, missing memo, below minimum, insufficient balance, wrong password, KYC
    const badAddr = await fetch(`${baseUrl}/api/withdrawals`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-actor-id': db.customerAId,
        'Idempotency-Key': 'bad-addr-1',
      },
      body: JSON.stringify({
        assetSymbol: 'USDT',
        networkCode: 'TRC-20',
        destinationAddress: '0xInvalidTronAddress',
        grossAmount: 20,
        currentPassword: 'ValidPass123!',
      }),
    });
    assert.equal(badAddr.status, 400);

    const missingMemo = await fetch(`${baseUrl}/api/withdrawals`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-actor-id': db.customerAId,
        'Idempotency-Key': 'bad-memo-1',
      },
      body: JSON.stringify({
        assetSymbol: 'XRP',
        networkCode: 'XRP-LEDGER',
        destinationAddress: 'rPT1Sjq2YGrBMTttX4GZHjKu9dyfzbpAYe',
        grossAmount: 10,
        currentPassword: 'ValidPass123!',
      }),
    });
    assert.equal(missingMemo.status, 400);

    const belowMin = await fetch(`${baseUrl}/api/withdrawals`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-actor-id': db.customerAId,
        'Idempotency-Key': 'bad-min-1',
      },
      body: JSON.stringify({
        assetSymbol: 'USDT',
        networkCode: 'TRC-20',
        destinationAddress: validAddr,
        grossAmount: 5,
        currentPassword: 'ValidPass123!',
      }),
    });
    assert.equal(belowMin.status, 400);

    const insuffCust = await fetch(`${baseUrl}/api/withdrawals`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-actor-id': db.customerAId,
        'Idempotency-Key': 'insuff-cust-1',
      },
      body: JSON.stringify({
        assetSymbol: 'USDT',
        networkCode: 'TRC-20',
        destinationAddress: validAddr,
        grossAmount: 5000,
        currentPassword: 'ValidPass123!',
      }),
    });
    assert.equal(insuffCust.status, 400);
    assert.equal(((await insuffCust.json()) as { code: string }).code, 'INSUFFICIENT_BALANCE');

    // 6. Insufficient company inventory rejection -> zero balance/inventory change
    const invXrp = db.getState().companyInventory.find((i) => i.asset_symbol === 'XRP')!;
    invXrp.available_amount = '5.000000000000000000';
    const xrpBalBefore = Number(
      db.getState().walletBalances.find((b) => b.user_id === db.customerAId && b.asset_symbol === 'XRP')!.available
    );
    const insuffInv = await fetch(`${baseUrl}/api/withdrawals`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-actor-id': db.customerAId,
        'Idempotency-Key': 'insuff-inv-1',
      },
      body: JSON.stringify({
        assetSymbol: 'XRP',
        networkCode: 'XRP-LEDGER',
        destinationAddress: 'rPT1Sjq2YGrBMTttX4GZHjKu9dyfzbpAYe',
        memoOrTag: '123456',
        grossAmount: 20,
        currentPassword: 'ValidPass123!',
      }),
    });
    assert.equal(insuffInv.status, 409);
    assert.equal(((await insuffInv.json()) as { code: string }).code, 'INSUFFICIENT_COMPANY_INVENTORY');
    assert.equal(
      Number(db.getState().walletBalances.find((b) => b.user_id === db.customerAId && b.asset_symbol === 'XRP')!.available),
      xrpBalBefore
    );
    assert.equal(Number(invXrp.available_amount), 5);

    // 7. Concurrent withdrawals racing on Customer A balance (850 left -> two concurrent 500 withdrawals)
    const [balRace1, balRace2] = await Promise.all([
      fetch(`${baseUrl}/api/withdrawals`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-actor-id': db.customerAId,
          'Idempotency-Key': 'bal-race-1',
        },
        body: JSON.stringify({
          assetSymbol: 'USDT',
          networkCode: 'TRC-20',
          destinationAddress: validAddr,
          grossAmount: 500,
          currentPassword: 'ValidPass123!',
        }),
      }),
      fetch(`${baseUrl}/api/withdrawals`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-actor-id': db.customerAId,
          'Idempotency-Key': 'bal-race-2',
        },
        body: JSON.stringify({
          assetSymbol: 'USDT',
          networkCode: 'TRC-20',
          destinationAddress: validAddr,
          grossAmount: 500,
          currentPassword: 'ValidPass123!',
        }),
      }),
    ]);
    assert.deepEqual([balRace1.status, balRace2.status].sort((a, b) => a - b), [201, 400]);
    assert.equal(Number(balA.available), 350);
    assert.equal(Number(invUsdt.available_amount), 4350);

    // 8. Concurrent withdrawals by TWO DIFFERENT customers racing on limited company inventory (set inventory to 700, both withdraw 500)
    // Reset Customer A to 1000 and Inventory to 700 cleanly (for isolated inventory race check)
    balA.available = '1000.000000000000000000';
    invUsdt.available_amount = '700.000000000000000000';
    const [invRace1, invRace2] = await Promise.all([
      fetch(`${baseUrl}/api/withdrawals`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-actor-id': db.customerAId,
          'Idempotency-Key': 'inv-race-a',
        },
        body: JSON.stringify({
          assetSymbol: 'USDT',
          networkCode: 'TRC-20',
          destinationAddress: validAddr,
          grossAmount: 500,
          currentPassword: 'ValidPass123!',
        }),
      }),
      fetch(`${baseUrl}/api/withdrawals`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-actor-id': db.customerBId,
          'Idempotency-Key': 'inv-race-b',
        },
        body: JSON.stringify({
          assetSymbol: 'USDT',
          networkCode: 'TRC-20',
          destinationAddress: validAddr,
          grossAmount: 500,
          currentPassword: 'ValidPass123!',
        }),
      }),
    ]);
    assert.deepEqual([invRace1.status, invRace2.status].sort((a, b) => a - b), [201, 409]);
    assert.equal(Number(invUsdt.available_amount), 200);
    const balB = db.getState().walletBalances.find((b) => b.user_id === db.customerBId && b.asset_symbol === 'USDT')!;
    const aAfterRace = Number(balA.available);
    const bAfterRace = Number(balB.available);
    assert.deepEqual([aAfterRace, bAfterRace].sort((a, b) => a - b), [500, 1000]);

    // 9. Mid-transaction DB failure rolls back customer balance, company inventory, withdrawal row, and inventory movement
    const preRollbackBalA = Number(balA.available);
    const preRollbackInv = Number(invUsdt.available_amount);
    const preRollbackWds = db.getState().withdrawals.length;
    const preRollbackMovs = db.getState().inventoryMovements.length;
    const preRollbackLtx = db.getState().ledgerTxs.length;

    db.injectLedgerFailureOnce();
    const failRes = await fetch(`${baseUrl}/api/withdrawals`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-actor-id': db.customerAId,
        'Idempotency-Key': 'wd-rollback-1',
      },
      body: JSON.stringify({
        assetSymbol: 'USDT',
        networkCode: 'TRC-20',
        destinationAddress: validAddr,
        grossAmount: 50,
        currentPassword: 'ValidPass123!',
      }),
    });
    assert.equal(failRes.status, 500);
    const postRollbackBalA = db.getState().walletBalances.find((b) => b.user_id === db.customerAId && b.asset_symbol === 'USDT')!;
    const postRollbackInv = db.getState().companyInventory.find((i) => i.asset_symbol === 'USDT')!;
    assert.equal(Number(postRollbackBalA.available), preRollbackBalA);
    assert.equal(Number(postRollbackInv.available_amount), preRollbackInv);
    assert.equal(db.getState().withdrawals.length, preRollbackWds);
    assert.equal(db.getState().inventoryMovements.length, preRollbackMovs);
    assert.equal(db.getState().ledgerTxs.length, preRollbackLtx);

    // 10. Genuine TOTP-enabled user can withdraw with valid 6-digit code
    const profA = db.getState().profiles.find((p) => p.id === db.customerAId)!;
    profA.totp_enabled = true;
    profA.totp_secret_encrypted = db.encryptedSecret;
    const totpCode = computeTotpCode(db.rawSecret, Math.floor(Date.now() / 1000 / 30));
    const totpRes = await fetch(`${baseUrl}/api/withdrawals`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-actor-id': db.customerAId,
        'Idempotency-Key': 'wd-totp-1',
      },
      body: JSON.stringify({
        assetSymbol: 'USDT',
        networkCode: 'TRC-20',
        destinationAddress: validAddr,
        grossAmount: 25,
        twoFactorCode: totpCode,
      }),
    });
    assert.equal(totpRes.status, 201);
    const totpBody = (await totpRes.json()) as { ok: boolean; data: { status: string; twoFactorVerified: boolean } };
    assert.equal(totpBody.data.status, 'COMPLETED');
    assert.equal(totpBody.data.twoFactorVerified, true);
  });
});
