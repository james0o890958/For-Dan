import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import crypto from 'node:crypto';
import express, { type RequestHandler } from 'express';
import type { Pool } from 'pg';
import { createAdminOpsRouter } from './routes/adminOps';
import { createPurchaseOrdersRouter } from './routes/purchaseOrders';
import { createTradingRouter } from './routes/trading';
import { parseToScaled, scaledToFixed } from '../src/utils/decimalMath';
import type { AccountStatus, AppRole, KycStatus } from '../src/types/domain';

interface AuthActor {
  userId: string;
  email: string;
  fullName: string;
  role: AppRole;
  accountStatus: AccountStatus;
  kycStatus: KycStatus;
}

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

function makeActorAuth(getActor: () => AuthActor): RequestHandler {
  return (req, _res, next) => {
    const actor = getActor();
    req.auth = {
      ...actor,
      publicUserId: `USR-${actor.userId.slice(0, 6).toUpperCase()}`,
      phone: null,
      twoFactorEnabled: false,
      preferredLanguage: 'en',
      referralCode: null,
      createdAt: '2026-12-08T00:00:00.000Z',
      accessToken: 'test-token',
    };
    next();
  };
}

// ---------------------------------------------------------------------------
// Controls 1 & 2: Admin Ledger Adjustments & Company Inventory Adjustments
// ---------------------------------------------------------------------------
test('Phase 1 Controls 1 & 2: Admin wallet credits require maker-checker approval, verified funding/reversal, and enforce idempotency', async () => {
  const adminA: AuthActor = {
    userId: '11111111-1111-4111-8111-111111111111',
    email: 'admin.a@exchange.local',
    fullName: 'Admin A',
    role: 'finance_admin',
    accountStatus: 'active',
    kycStatus: 'approved',
  };
  const adminB: AuthActor = {
    userId: '22222222-2222-4222-8222-222222222222',
    email: 'admin.b@exchange.local',
    fullName: 'Admin B',
    role: 'operations_admin',
    accountStatus: 'active',
    kycStatus: 'approved',
  };
  const customerId = '33333333-3333-4333-8333-333333333333';
  const priorDebitTxId = '44444444-4444-4444-8444-444444444444';
  const walletId = '55555555-5555-4555-8555-555555555555';

  let currentActor: AuthActor = adminA;

  const state = {
    profiles: [
      { id: customerId, public_user_id: 'USR-CUST-1', account_status: 'active' as AccountStatus },
    ],
    assets: [{ symbol: 'USDT' }, { symbol: 'BTC' }],
    networks: [
      { code: 'BTC-MAINNET', asset_symbol: 'BTC', address_regex: '', memo_required: false },
      { code: 'USDT-ERC20', asset_symbol: 'USDT', address_regex: '', memo_required: false },
    ],
    walletBalances: [
      { id: 'wb-1', user_id: customerId, asset_symbol: 'USDT', available: '100.000000000000000000', reserved: '0' },
      { id: 'wb-2', user_id: customerId, asset_symbol: 'BTC', available: '0.000000000000000000', reserved: '0' },
    ],
    companyInventory: [
      {
        id: 'inv-btc',
        asset_symbol: 'BTC',
        available_amount: '1.000000000000000000',
        reserved_amount: '0',
        committed_amount: '0',
        min_threshold: '0.1',
        trading_enabled: true,
        updated_at: '2026-12-08T00:00:00.000Z',
      },
      {
        id: 'inv-usdt',
        asset_symbol: 'USDT',
        available_amount: '5000.000000000000000000',
        reserved_amount: '0',
        committed_amount: '0',
        min_threshold: '100',
        trading_enabled: true,
        updated_at: '2026-12-08T00:00:00.000Z',
      },
    ],
    treasuryWallets: [
      {
        id: walletId,
        asset_symbol: 'BTC',
        network_code: 'BTC-MAINNET',
        wallet_label: 'BTC Hot Treasury',
        wallet_tier: 'hot',
        public_address: 'bc1qtreasury001',
        is_active: true,
      },
    ],
    treasuryFunding: [] as Array<Record<string, unknown>>,
    approvalRequests: [] as Array<Record<string, unknown>>,
    reconciliationRuns: [] as Array<Record<string, unknown>>,
    inventoryMovements: [] as Array<Record<string, unknown>>,
    ledgerTransactions: [
      {
        id: priorDebitTxId,
        user_id: customerId,
        type: 'withdrawal',
        reference_id: 'wd-001',
        idempotency_key: 'wd-orig-1',
        source_account: 'withdrawal_hold',
        reason_code: 'WITHDRAWAL',
        reversal_of_tx_id: null,
        summary: 'Customer withdrawal debit',
        created_at: '2026-12-08T00:00:00.000Z',
      },
    ] as Array<Record<string, unknown>>,
    ledgerEntries: [
      {
        id: 'le-orig-1',
        transaction_id: priorDebitTxId,
        user_id: customerId,
        asset_symbol: 'USDT',
        bucket: 'available',
        delta_amount: '-250.000000000000000000',
        balance_after: '100.000000000000000000',
        entry_role: 'withdrawal_debit',
        created_at: '2026-12-08T00:00:00.000Z',
      },
    ] as Array<Record<string, unknown>>,
    auditLogs: [] as Array<Record<string, unknown>>,
    notifications: [] as Array<Record<string, unknown>>,
    idempotencyRecords: [] as Array<{
      scope: string;
      actor_id: string;
      idempotency_key: string;
      request_hash: string;
      response_status: number;
      response_body: Record<string, unknown>;
    }>,
  };

  const mockPool = {
    async connect() {
      return {
        async query(sql: string, params: unknown[] = []) {
          const s = sql.replace(/\s+/g, ' ').trim();
          if (s === 'BEGIN' || s === 'COMMIT' || s === 'ROLLBACK') return { rows: [], rowCount: 0 };
          if (s.includes('acquire_user_account_lock') || s.includes('pg_advisory_xact_lock')) {
            return { rows: [{ ok: true }], rowCount: 1 };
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

          if (s.startsWith('SELECT * FROM public.approval_requests WHERE idempotency_key = $1')) {
            const found = state.approvalRequests.find((a) => a.idempotency_key === params[0]);
            return { rows: found ? [found] : [], rowCount: found ? 1 : 0 };
          }
          if (s.startsWith('SELECT * FROM public.approval_requests WHERE id = $1')) {
            const found = state.approvalRequests.find((a) => a.id === params[0]);
            return { rows: found ? [found] : [], rowCount: found ? 1 : 0 };
          }
          if (s.startsWith('SELECT account_status FROM public.profiles WHERE id = $1')) {
            const found = state.profiles.find((p) => p.id === params[0]);
            return { rows: found ? [found] : [], rowCount: found ? 1 : 0 };
          }
          if (s.startsWith('SELECT id, public_user_id, account_status FROM public.profiles WHERE id = $1')) {
            const found = state.profiles.find((p) => p.id === params[0]);
            return { rows: found ? [found] : [], rowCount: found ? 1 : 0 };
          }
          if (s.startsWith('SELECT symbol FROM public.assets WHERE UPPER(symbol) = $1')) {
            const found = state.assets.find((a) => a.symbol === String(params[0]).toUpperCase());
            return { rows: found ? [found] : [], rowCount: found ? 1 : 0 };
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
              created_at: new Date().toISOString(),
            };
            state.approvalRequests.push(row);
            return { rows: [row], rowCount: 1 };
          }
          if (s.startsWith('UPDATE public.approval_requests SET status = $2, approved_by = $3')) {
            const found = state.approvalRequests.find((a) => a.id === params[0]);
            if (!found) return { rows: [], rowCount: 0 };
            found.status = params[1];
            found.approved_by = params[2];
            found.rejected_by = params[3];
            found.cancelled_by = params[4];
            found.decision_note = params[5];
            return { rows: [found], rowCount: 1 };
          }
          if (s.startsWith("UPDATE public.approval_requests SET status = 'EXECUTED'")) {
            const found = state.approvalRequests.find((a) => a.id === params[0] && a.status === 'APPROVED');
            if (!found) return { rows: [], rowCount: 0 };
            found.status = 'EXECUTED';
            found.executed_by = params[1];
            return { rows: [found], rowCount: 1 };
          }

          // Treasury funding
          if (s.startsWith('SELECT * FROM public.treasury_funding_records WHERE idempotency_key = $1')) {
            const found = state.treasuryFunding.find((f) => f.idempotency_key === params[0]);
            return { rows: found ? [found] : [], rowCount: found ? 1 : 0 };
          }
          if (s.startsWith('SELECT id, asset_symbol, network_code, is_active FROM public.treasury_wallets WHERE id = $1')) {
            const found = state.treasuryWallets.find((w) => w.id === params[0]);
            return { rows: found ? [found] : [], rowCount: found ? 1 : 0 };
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
          if (s.startsWith('SELECT * FROM public.treasury_funding_records WHERE id = $1')) {
            const found = state.treasuryFunding.find((f) => f.id === params[0]);
            return { rows: found ? [found] : [], rowCount: found ? 1 : 0 };
          }
          if (s.startsWith('SELECT id, treasury_wallet_id, asset_symbol, direction, amount::text')) {
            const found = state.treasuryFunding.find((f) => f.id === params[0]);
            return { rows: found ? [found] : [], rowCount: found ? 1 : 0 };
          }
          if (s.startsWith('SELECT id, asset_symbol, direction, amount::text')) {
            const found = state.treasuryFunding.find((f) => f.id === params[0]);
            return { rows: found ? [found] : [], rowCount: found ? 1 : 0 };
          }
          if (s.startsWith('UPDATE public.treasury_funding_records SET status = $2')) {
            const found = state.treasuryFunding.find((f) => f.id === params[0]);
            if (!found) return { rows: [], rowCount: 0 };
            found.status = params[1];
            found.approved_by = params[2];
            found.confirmed_by = params[3];
            found.rejected_by = params[4];
            found.decision_note = params[5];
            found.tx_hash = params[6];
            return { rows: [found], rowCount: 1 };
          }

          // Ledger transactions & entries
          if (s.includes('FROM public.ledger_transactions WHERE idempotency_key = $1')) {
            const found = state.ledgerTransactions.find((t) => t.idempotency_key === params[0]);
            return { rows: found ? [found] : [], rowCount: found ? 1 : 0 };
          }
          if (s.includes('FROM public.ledger_entries WHERE transaction_id = $1')) {
            const found = state.ledgerEntries.find((e) => e.transaction_id === params[0]);
            return { rows: found ? [found] : [], rowCount: found ? 1 : 0 };
          }
          if (s.includes('FROM public.ledger_transactions lt JOIN public.ledger_entries le ON le.transaction_id = lt.id')) {
            const tx = state.ledgerTransactions.find((t) => t.id === params[0] && t.user_id === params[1]);
            const entry = tx
              ? state.ledgerEntries.find((e) => e.transaction_id === tx.id && e.asset_symbol === params[2])
              : undefined;
            if (!tx || !entry) return { rows: [], rowCount: 0 };
            return {
              rows: [{ id: tx.id, type: tx.type, asset_symbol: entry.asset_symbol, delta_amount: entry.delta_amount }],
              rowCount: 1,
            };
          }
          if (s.startsWith('SELECT id FROM public.ledger_transactions WHERE reversal_of_tx_id = $1')) {
            const found = state.ledgerTransactions.find((t) => t.reversal_of_tx_id === params[0]);
            return { rows: found ? [{ id: found.id }] : [], rowCount: found ? 1 : 0 };
          }
          if (s.startsWith('SELECT id FROM public.ledger_transactions WHERE source_account = $1')) {
            const found = state.ledgerTransactions.find((t) => t.source_account === params[0]);
            return { rows: found ? [{ id: found.id }] : [], rowCount: found ? 1 : 0 };
          }
          if (s.startsWith('INSERT INTO public.ledger_transactions')) {
            const row = {
              id: crypto.randomUUID(),
              user_id: params[0],
              type: params[1],
              reference_id: params[2],
              idempotency_key: params[3],
              source_account: params[4],
              reason_code: params[5],
              reversal_of_tx_id: params[6],
              summary: params[7],
              created_at: new Date().toISOString(),
            };
            state.ledgerTransactions.push(row);
            return { rows: [row], rowCount: 1 };
          }
          if (s.startsWith('INSERT INTO public.ledger_entries')) {
            const row = {
              id: crypto.randomUUID(),
              transaction_id: params[0],
              user_id: params[1],
              asset_symbol: params[2],
              bucket: 'available',
              delta_amount: params[3],
              balance_after: params[4],
              entry_role: params[5],
              created_at: new Date().toISOString(),
            };
            state.ledgerEntries.push(row);
            return { rows: [row], rowCount: 1 };
          }

          // Wallet balances
          if (s.startsWith('INSERT INTO public.wallet_balances (user_id, asset_symbol, available, reserved)')) {
            const ex = state.walletBalances.find(
              (b) => b.user_id === params[0] && b.asset_symbol === params[1]
            );
            if (!ex) {
              state.walletBalances.push({
                id: crypto.randomUUID(),
                user_id: String(params[0]),
                asset_symbol: String(params[1]),
                available: '0',
                reserved: '0',
              });
            }
            return { rows: [], rowCount: 1 };
          }
          if (s.startsWith('SELECT available::text AS available FROM public.wallet_balances WHERE user_id = $1 AND asset_symbol = $2')) {
            const ex = state.walletBalances.find(
              (b) => b.user_id === params[0] && b.asset_symbol === params[1]
            );
            return { rows: ex ? [{ available: ex.available }] : [], rowCount: ex ? 1 : 0 };
          }
          if (s.startsWith('UPDATE public.wallet_balances SET available = $3')) {
            const ex = state.walletBalances.find(
              (b) => b.user_id === params[0] && b.asset_symbol === params[1]
            );
            if (ex) ex.available = String(params[2]);
            return { rows: [], rowCount: ex ? 1 : 0 };
          }

          // Company inventory & movements
          if (s.includes('FROM public.inventory_movements WHERE idempotency_key = $1')) {
            const found = state.inventoryMovements.find((m) => m.idempotency_key === params[0]);
            return { rows: found ? [found] : [], rowCount: found ? 1 : 0 };
          }
          if (s.includes('FROM public.inventory_movements WHERE funding_record_id = $1')) {
            const found = state.inventoryMovements.find((m) => m.funding_record_id === params[0]);
            return { rows: found ? [{ id: found.id }] : [], rowCount: found ? 1 : 0 };
          }
          if (s.startsWith('INSERT INTO public.company_inventory')) {
            const ex = state.companyInventory.find((i) => i.asset_symbol === params[0]);
            if (!ex) {
              state.companyInventory.push({
                id: crypto.randomUUID(),
                asset_symbol: String(params[0]),
                available_amount: '0',
                reserved_amount: '0',
                committed_amount: '0',
                min_threshold: '0',
                trading_enabled: true,
                updated_at: new Date().toISOString(),
              });
            }
            return { rows: [], rowCount: 1 };
          }
          if (s.includes('FROM public.company_inventory WHERE asset_symbol = $1')) {
            const ex = state.companyInventory.find((i) => i.asset_symbol === params[0]);
            return { rows: ex ? [ex] : [], rowCount: ex ? 1 : 0 };
          }
          if (s.startsWith('UPDATE public.company_inventory SET available_amount = $2, min_threshold = $3')) {
            const ex = state.companyInventory.find((i) => i.asset_symbol === params[0]);
            if (!ex) return { rows: [], rowCount: 0 };
            ex.available_amount = String(params[1]);
            ex.min_threshold = String(params[2]);
            ex.trading_enabled = Boolean(params[3]);
            return { rows: [ex], rowCount: 1 };
          }
          if (s.startsWith('UPDATE public.company_inventory SET available_amount = $2')) {
            const ex = state.companyInventory.find((i) => i.asset_symbol === params[0]);
            if (ex) ex.available_amount = String(params[1]);
            return { rows: ex ? [ex] : [], rowCount: ex ? 1 : 0 };
          }
          if (s.startsWith('INSERT INTO public.inventory_movements') && s.includes("movement_type, bucket, delta_amount, balance_after, idempotency_key")) {
            const row = {
              id: crypto.randomUUID(),
              asset_symbol: params[0],
              movement_type: 'trade_debit',
              delta_amount: params[1],
              balance_after: params[2],
              idempotency_key: params[3],
              summary: params[4],
            };
            state.inventoryMovements.push(row);
            return { rows: [row], rowCount: 1 };
          }
          if (s.startsWith('INSERT INTO public.inventory_movements')) {
            const row = {
              id: crypto.randomUUID(),
              asset_symbol: params[0],
              movement_type: params[1],
              delta_amount: params[2],
              balance_after: params[3],
              treasury_wallet_id: params[4],
              funding_record_id: params[5],
              blockchain_tx_hash: params[6],
              idempotency_key: params[7],
              summary: params[8],
              created_by: params[9],
            };
            state.inventoryMovements.push(row);
            return { rows: [row], rowCount: 1 };
          }

          if (s.startsWith('SELECT id, asset_symbol, status FROM public.reconciliation_runs')) {
            const found = state.reconciliationRuns.find((r) => r.id === params[0]);
            return { rows: found ? [found] : [], rowCount: found ? 1 : 0 };
          }
          if (s.startsWith('INSERT INTO public.admin_audit_logs')) {
            state.auditLogs.push({ sql: s, params });
            return { rows: [], rowCount: 1 };
          }
          if (s.startsWith('INSERT INTO public.notifications')) {
            state.notifications.push({ params });
            return { rows: [], rowCount: 1 };
          }

          throw new Error(`Unexpected SQL in Control 1/2 test: ${s}`);
        },
        release() {},
      };
    },
  } as unknown as Pool;

  const router = createAdminOpsRouter({
    pool: mockPool,
    authMiddleware: makeActorAuth(() => currentActor),
  });

  await withRouterServer(router, async (baseUrl) => {
    // 1a. Missing idempotencyKey must be rejected (400 VALIDATION_ERROR)
    const missingIdemRes = await fetch(`${baseUrl}/api/admin/adjustments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        userId: customerId,
        assetSymbol: 'USDT',
        direction: 'credit',
        amount: 250,
        reasonCode: 'REVERSAL',
        note: 'Missing idempotency key test',
      }),
    });
    assert.equal(missingIdemRes.status, 400);

    // 1b. Admin customer credit exceeding available company inventory must fail cleanly (409 INSUFFICIENT_COMPANY_INVENTORY)
    const overInvRes = await fetch(`${baseUrl}/api/admin/adjustments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'adj-over-inv-1' },
      body: JSON.stringify({
        userId: customerId,
        assetSymbol: 'USDT',
        direction: 'credit',
        amount: 6000, // Company USDT inventory is 5000
        reasonCode: 'SUPPORT_CREDIT',
        note: 'Exceeds company USDT inventory',
      }),
    });
    assert.equal(overInvRes.status, 409);
    assert.equal(((await overInvRes.json()) as { code: string }).code, 'INSUFFICIENT_COMPANY_INVENTORY');
    assert.equal(Number(state.walletBalances[0].available), 100);
    assert.equal(Number(state.companyInventory[1].available_amount), 5000);
    assert.equal(state.inventoryMovements.length, 0);

    // 1c. Disabled company inventory (trading_enabled = false) must also block customer credit
    state.companyInventory[1].trading_enabled = false;
    const disabledInvRes = await fetch(`${baseUrl}/api/admin/adjustments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'adj-disabled-inv-1' },
      body: JSON.stringify({
        userId: customerId,
        assetSymbol: 'USDT',
        direction: 'credit',
        amount: 250,
        reasonCode: 'WITHDRAWAL_REVERSAL',
        note: 'Paused USDT inventory test',
      }),
    });
    assert.equal(disabledInvRes.status, 409);
    assert.equal(((await disabledInvRes.json()) as { code: string }).code, 'INSUFFICIENT_COMPANY_INVENTORY');
    state.companyInventory[1].trading_enabled = true;

    // 1d. Ordinary inventory-backed admin customer credit succeeds WITHOUT approvalRequestId/fundingRecordId,
    // atomically debiting company_inventory and crediting customer wallet_balances
    const execRes = await fetch(`${baseUrl}/api/admin/adjustments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        userId: customerId,
        assetSymbol: 'USDT',
        direction: 'credit',
        amount: 250,
        reasonCode: 'WITHDRAWAL_REVERSAL',
        note: 'Reverse failed withdrawal',
        idempotencyKey: 'adj-exec-1',
        reversalOfTxId: priorDebitTxId,
      }),
    });
    assert.equal(execRes.status, 201);
    const execBody = (await execRes.json()) as { data: { availableAfter: number; idempotentReplay: boolean } };
    assert.equal(execBody.data.availableAfter, 350);
    assert.equal(execBody.data.idempotentReplay, false);
    assert.equal(Number(state.walletBalances[0].available), 350);
    assert.equal(Number(state.companyInventory[1].available_amount), 4750);
    assert.equal(state.inventoryMovements.length, 1);
    assert.equal(state.inventoryMovements[0].movement_type, 'trade_debit');
    assert.equal(Number(state.inventoryMovements[0].delta_amount), -250);

    // 1e. Idempotent retry with same idempotencyKey & payload returns 200 replay without double-crediting or double-debiting
    const replayRes = await fetch(`${baseUrl}/api/admin/adjustments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        userId: customerId,
        assetSymbol: 'USDT',
        direction: 'credit',
        amount: 250,
        reasonCode: 'WITHDRAWAL_REVERSAL',
        note: 'Reverse failed withdrawal',
        idempotencyKey: 'adj-exec-1',
        reversalOfTxId: priorDebitTxId,
      }),
    });
    assert.equal(replayRes.status, 200);
    assert.equal(((await replayRes.json()) as { data: { idempotentReplay: boolean } }).data.idempotentReplay, true);
    assert.equal(Number(state.walletBalances[0].available), 350);
    assert.equal(Number(state.companyInventory[1].available_amount), 4750);

    // 1f. Reusing same idempotencyKey with a DIFFERENT amount must fail with 409 CONFLICT
    const conflictRes = await fetch(`${baseUrl}/api/admin/adjustments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        userId: customerId,
        assetSymbol: 'USDT',
        direction: 'credit',
        amount: 500,
        reasonCode: 'WITHDRAWAL_REVERSAL',
        note: 'Reverse failed withdrawal',
        idempotencyKey: 'adj-exec-1',
        reversalOfTxId: priorDebitTxId,
      }),
    });
    assert.equal(conflictRes.status, 409);

    // 1g. Reversing the same transaction again under a new idempotency key fails with ALREADY_REVERSED (409)
    const dupRevExec = await fetch(`${baseUrl}/api/admin/adjustments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        userId: customerId,
        assetSymbol: 'USDT',
        direction: 'credit',
        amount: 250,
        reasonCode: 'WITHDRAWAL_REVERSAL',
        note: 'Duplicate reversal attempt',
        idempotencyKey: 'adj-exec-dup-rev',
        reversalOfTxId: priorDebitTxId,
      }),
    });
    assert.equal(dupRevExec.status, 409);
    assert.equal(((await dupRevExec.json()) as { code: string }).code, 'ALREADY_REVERSED');

    // 2a. Control 2: Arbitrary inventory credit without approval fails (403)
    const invNoAppRes = await fetch(`${baseUrl}/api/admin/inventory/adjust`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        assetSymbol: 'BTC',
        direction: 'credit',
        amount: 2,
        note: 'Arbitrary inventory credit',
        idempotencyKey: 'inv-no-app-1',
      }),
    });
    assert.equal(invNoAppRes.status, 403);
    assert.equal(((await invNoAppRes.json()) as { code: string }).code, 'APPROVAL_REQUIRED');

    // 2b. config_only inventory update works without approval (and enforces idempotencyKey)
    const cfgRes = await fetch(`${baseUrl}/api/admin/inventory/adjust`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        assetSymbol: 'BTC',
        direction: 'config_only',
        note: 'Raise BTC minimum threshold',
        minThreshold: 0.25,
        idempotencyKey: 'inv-cfg-1',
      }),
    });
    assert.equal(cfgRes.status, 200);
    assert.equal(Number(state.companyInventory[0].min_threshold), 0.25);

    // 2c. Full Treasury Funding -> Confirmed -> Approved Inventory Credit -> Idempotency -> Reuse Rejection
    currentActor = adminA;
    const tfCreateRes = await fetch(`${baseUrl}/api/admin/treasury/funding`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        treasuryWalletId: walletId,
        direction: 'fund_inventory',
        amount: 2,
        note: 'Hot wallet BTC topup',
        idempotencyKey: 'tf-btc-1',
      }),
    });
    assert.equal(tfCreateRes.status, 201);
    const fundingId = ((await tfCreateRes.json()) as { data: { id: string } }).data.id;

    currentActor = adminB;
    const tfApprove = await fetch(`${baseUrl}/api/admin/treasury/funding/${fundingId}/decision`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'tf-dec-approve-1' },
      body: JSON.stringify({ decision: 'APPROVED', note: 'Approved BTC treasury topup' }),
    });
    assert.equal(tfApprove.status, 200);
    const tfConfirm = await fetch(`${baseUrl}/api/admin/treasury/funding/${fundingId}/decision`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'tf-dec-confirm-1' },
      body: JSON.stringify({
        decision: 'CONFIRMED',
        txHash: 'btc_onchain_tx_0123456789abcdef',
      }),
    });
    assert.equal(tfConfirm.status, 200);

    currentActor = adminA;
    const invAppRes = await fetch(`${baseUrl}/api/admin/approvals`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        requestType: 'inventory_adjustment',
        reasonCode: 'TREASURY_TOPUP',
        summary: 'Credit BTC inventory from confirmed treasury funding',
        idempotencyKey: 'inv-app-btc-1',
        payload: {
          assetSymbol: 'BTC',
          direction: 'credit',
          amount: 2,
          fundingRecordId: fundingId,
        },
      }),
    });
    assert.equal(invAppRes.status, 201);
    const invAppId = ((await invAppRes.json()) as { data: { id: string } }).data.id;

    currentActor = adminB;
    await fetch(`${baseUrl}/api/admin/approvals/${invAppId}/decision`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'inv-app-dec-1' },
      body: JSON.stringify({ decision: 'APPROVED', note: 'Verified confirmed treasury funding tx' }),
    });

    const invExecRes = await fetch(`${baseUrl}/api/admin/inventory/adjust`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        assetSymbol: 'BTC',
        direction: 'credit',
        amount: 2,
        note: 'Credit BTC desk inventory from treasury topup',
        idempotencyKey: 'inv-exec-btc-1',
        approvalRequestId: invAppId,
        fundingRecordId: fundingId,
      }),
    });
    assert.equal(invExecRes.status, 200);
    assert.equal(Number(state.companyInventory[0].available_amount), 3);
    assert.equal(state.inventoryMovements.length, 2);
    assert.equal(state.inventoryMovements[1].movement_type, 'funding_credit');

    // Idempotent retry on inventory adjustment returns 200 replay without double-crediting
    const invReplayRes = await fetch(`${baseUrl}/api/admin/inventory/adjust`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        assetSymbol: 'BTC',
        direction: 'credit',
        amount: 2,
        note: 'Credit BTC desk inventory from treasury topup',
        idempotencyKey: 'inv-exec-btc-1',
        approvalRequestId: invAppId,
        fundingRecordId: fundingId,
      }),
    });
    assert.equal(invReplayRes.status, 200);
    assert.equal(((await invReplayRes.json()) as { data: { idempotentReplay: boolean } }).data.idempotentReplay, true);
    assert.equal(Number(state.companyInventory[0].available_amount), 3);

    // Reusing the already-consumed fundingRecordId for a second inventory credit must fail (409)
    currentActor = adminA;
    const reuseAppRes = await fetch(`${baseUrl}/api/admin/approvals`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        requestType: 'inventory_adjustment',
        reasonCode: 'TREASURY_TOPUP',
        summary: 'Reuse treasury funding record attempt',
        idempotencyKey: 'inv-app-btc-reuse',
        payload: {
          assetSymbol: 'BTC',
          direction: 'credit',
          amount: 2,
          fundingRecordId: fundingId,
        },
      }),
    });
    const reuseAppId = ((await reuseAppRes.json()) as { data: { id: string } }).data.id;
    currentActor = adminB;
    await fetch(`${baseUrl}/api/admin/approvals/${reuseAppId}/decision`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'inv-app-dec-reuse-1' },
      body: JSON.stringify({ decision: 'APPROVED', note: 'Testing funding reuse block' }),
    });
    const reuseExecRes = await fetch(`${baseUrl}/api/admin/inventory/adjust`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        assetSymbol: 'BTC',
        direction: 'credit',
        amount: 2,
        note: 'Reuse funding attempt',
        idempotencyKey: 'inv-exec-btc-reuse',
        approvalRequestId: reuseAppId,
        fundingRecordId: fundingId,
      }),
    });
    assert.equal(reuseExecRes.status, 409);
    assert.equal(((await reuseExecRes.json()) as { code: string }).code, 'FUNDING_ALREADY_CONSUMED');
  });
});

// ---------------------------------------------------------------------------
// Control 3: Purchase Order Fulfilment PG Atomic Inventory Check & Debit
// ---------------------------------------------------------------------------
test('Phase 1 Control 3: Purchase order fulfilment rejects insufficient inventory or amount override and atomically debits company inventory', async () => {
  const adminActor: AuthActor = {
    userId: '22222222-2222-4222-8222-222222222222',
    email: 'admin@exchange.local',
    fullName: 'Ops Admin',
    role: 'operations_admin',
    accountStatus: 'active',
    kycStatus: 'approved',
  };
  const customerId = '33333333-3333-4333-8333-333333333333';
  const orderId = '66666666-6666-4666-8666-666666666666';

  const orderRow = {
    id: orderId,
    order_ref: 'MPO-PHASE1-001',
    user_id: customerId,
    pair_symbol: 'BTC/USDT',
    base_asset: 'BTC',
    quote_asset: 'USDT',
    order_type: 'MARKET',
    requested_quote_amount: '500',
    limit_price: null,
    reference_price: '50000',
    fee_rate: '0.001',
    estimated_fee_usdt: '0.5',
    estimated_crypto_amount: '0.00999',
    total_payment_amount: '500',
    payment_asset: 'USDT',
    receiving_network: 'USDT-TRC20',
    receiving_address_id: '77777777-7777-4777-8777-777777777777',
    receiving_address: 'T9yD14Nj9j7xAB4dbGeiX9h8unkKHxuWwb',
    receiving_memo_or_tag: null,
    payment_tx_hash: 'trc20_verified_tx_0123456789',
    actual_amount_sent: '500',
    payment_note: 'Paid exact 500 USDT',
    payment_submitted_at: '2026-12-08T00:05:00.000Z',
    status: 'APPROVED',
    tx_hash_checked: true,
    address_matched: true,
    network_matched: true,
    amount_verified: true,
    duplicate_clear: true,
    final_crypto_amount: null as string | null,
    final_fee_usdt: null as string | null,
    admin_remark: null as string | null,
    rejection_reason: null,
    reviewed_by: adminActor.userId,
    reviewed_at: '2026-12-08T00:06:00.000Z',
    fulfilled_by: null as string | null,
    fulfilled_at: null as string | null,
    ledger_tx_id: null as string | null,
    version: 3,
    created_at: '2026-12-08T00:00:00.000Z',
    updated_at: '2026-12-08T00:06:00.000Z',
  };

  let btcInvAvail = '0.001000000000000000'; // Insufficient for 0.00999 BTC
  const walletBalances: Array<{ id: string; user_id: string; asset_symbol: string; available: string; reserved: string; updated_at: string }> = [];
  const inventoryMovements: Array<Record<string, unknown>> = [];
  const ledgerTxs: Array<Record<string, unknown>> = [];
  const idempotencyRecords: Array<{
    scope: string;
    actor_id: string;
    idempotency_key: string;
    request_hash: string;
    response_status: number;
    response_body: Record<string, unknown>;
  }> = [];

  const mockPool = {
    async connect() {
      return {
        async query(sql: string, params: unknown[] = []) {
          const s = sql.replace(/\s+/g, ' ').trim();
          if (s === 'BEGIN' || s === 'COMMIT' || s === 'ROLLBACK') return { rows: [], rowCount: 0 };
          if (s.includes('acquire_user_account_lock') || s.includes('pg_advisory_xact_lock')) {
            return { rows: [{ ok: true }], rowCount: 1 };
          }
          if (s.includes('FROM public.payment_idempotency_records')) {
            const found = idempotencyRecords.find(
              (r) => r.scope === params[0] && r.idempotency_key === params[1]
            );
            return { rows: found ? [found] : [], rowCount: found ? 1 : 0 };
          }
          if (s.startsWith('INSERT INTO public.payment_idempotency_records')) {
            idempotencyRecords.push({
              scope: String(params[0]),
              actor_id: String(params[1]),
              idempotency_key: String(params[2]),
              request_hash: String(params[3]),
              response_status: Number(params[4]),
              response_body: JSON.parse(String(params[5])),
            });
            return { rows: [], rowCount: 1 };
          }

          if (s.startsWith('SELECT user_id FROM public.manual_purchase_orders WHERE id = $1')) {
            return { rows: [{ user_id: orderRow.user_id }], rowCount: 1 };
          }
          if (s.startsWith('SELECT * FROM public.manual_purchase_orders WHERE id = $1')) {
            return { rows: [{ ...orderRow }], rowCount: 1 };
          }
          if (s.includes('FROM public.manual_purchase_order_events')) {
            return { rows: [], rowCount: 0 };
          }
          if (s.startsWith('SELECT account_status FROM public.profiles WHERE id = $1')) {
            return { rows: [{ account_status: 'active' }], rowCount: 1 };
          }
          if (s.includes('FROM public.wallet_balances WHERE user_id = $1 AND asset_symbol = $2')) {
            const ex = walletBalances.find((b) => b.user_id === params[0] && b.asset_symbol === params[1]);
            return { rows: ex ? [ex] : [], rowCount: ex ? 1 : 0 };
          }
          if (s.includes('FROM public.company_inventory WHERE asset_symbol = $1')) {
            return {
              rows: [
                {
                  id: 'inv-btc-mpo',
                  asset_symbol: 'BTC',
                  available_amount: btcInvAvail,
                  reserved_amount: '0',
                  committed_amount: '0',
                  min_threshold: '0.005',
                  trading_enabled: true,
                  updated_at: new Date().toISOString(),
                },
              ],
              rowCount: 1,
            };
          }
          if (s.startsWith('SELECT id FROM public.ledger_transactions WHERE idempotency_key = $1')) {
            const found = ledgerTxs.find((t) => t.idempotency_key === params[0]);
            return { rows: found ? [{ id: found.id }] : [], rowCount: found ? 1 : 0 };
          }
          if (s.startsWith('SELECT EXISTS(')) {
            return { rows: [{ dup: false }], rowCount: 1 };
          }
          if (s.startsWith('UPDATE public.company_inventory SET available_amount = $1')) {
            btcInvAvail = String(params[0]);
            return { rows: [], rowCount: 1 };
          }
          if (s.startsWith('INSERT INTO public.inventory_movements')) {
            inventoryMovements.push({
              asset_symbol: params[0],
              delta_amount: params[1],
              balance_after: params[2],
              idempotency_key: params[3],
              summary: params[4],
            });
            return { rows: [{ id: crypto.randomUUID() }], rowCount: 1 };
          }
          if (s.startsWith('INSERT INTO public.wallet_balances')) {
            walletBalances.push({
              id: String(params[0]),
              user_id: String(params[1]),
              asset_symbol: String(params[2]),
              available: String(params[3]),
              reserved: String(params[4]),
              updated_at: String(params[5]),
            });
            return { rows: [], rowCount: 1 };
          }
          if (s.startsWith('INSERT INTO public.ledger_transactions')) {
            ledgerTxs.push({ id: params[0], idempotency_key: params[4] });
            return { rows: [], rowCount: 1 };
          }
          if (s.startsWith('INSERT INTO public.ledger_entries')) return { rows: [], rowCount: 1 };
          if (s.startsWith("UPDATE public.manual_purchase_orders SET status = 'COMPLETED'")) {
            orderRow.status = 'COMPLETED';
            orderRow.final_crypto_amount = String(params[1]);
            orderRow.final_fee_usdt = String(params[2]);
            orderRow.admin_remark = params[3] ? String(params[3]) : null;
            orderRow.fulfilled_by = String(params[4]);
            orderRow.fulfilled_at = String(params[5]);
            orderRow.ledger_tx_id = String(params[6]);
            orderRow.version = Number(params[7]);
            return { rows: [{ id: orderRow.id }], rowCount: 1 };
          }
          if (s.startsWith('INSERT INTO public.manual_purchase_order_events')) return { rows: [], rowCount: 1 };
          if (s.startsWith('INSERT INTO public.admin_audit_logs')) return { rows: [], rowCount: 1 };
          if (s.startsWith('INSERT INTO public.notifications')) return { rows: [], rowCount: 1 };

          throw new Error(`Unexpected SQL in Control 3 test: ${s}`);
        },
        release() {},
      };
    },
  } as unknown as Pool;

  const router = createPurchaseOrdersRouter({
    pool: mockPool,
    authMiddleware: makeActorAuth(() => adminActor),
  });

  await withRouterServer(router, async (baseUrl) => {
    // 3a. Insufficient company inventory -> 409 INSUFFICIENT_COMPANY_INVENTORY
    const lowInvRes = await fetch(`${baseUrl}/api/admin/purchase-orders/${orderId}/fulfil`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'mpo-c3-lowinv' },
      body: JSON.stringify({ expectedVersion: 3 }),
    });
    assert.equal(lowInvRes.status, 409);
    assert.equal(((await lowInvRes.json()) as { code: string }).code, 'INSUFFICIENT_COMPANY_INVENTORY');
    assert.equal(orderRow.status, 'APPROVED');
    assert.equal(inventoryMovements.length, 0);

    // 3b. Replenish inventory, then attempt arbitrary finalCryptoAmount override -> 400
    btcInvAvail = '0.500000000000000000';
    const overrideRes = await fetch(`${baseUrl}/api/admin/purchase-orders/${orderId}/fulfil`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'mpo-c3-override' },
      body: JSON.stringify({ finalCryptoAmount: 0.25, expectedVersion: 3 }),
    });
    assert.equal(overrideRes.status, 400);
    assert.equal(orderRow.status, 'APPROVED');
    assert.equal(inventoryMovements.length, 0);

    // 3c. Valid fulfilment debits company inventory atomically & credits customer wallet
    const okRes = await fetch(`${baseUrl}/api/admin/purchase-orders/${orderId}/fulfil`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'mpo-c3-ok' },
      body: JSON.stringify({ expectedVersion: 3 }),
    });
    assert.equal(okRes.status, 200);
    assert.equal(orderRow.status, 'COMPLETED');
    assert.equal(parseToScaled(btcInvAvail), parseToScaled('0.49001'));
    assert.equal(inventoryMovements.length, 1);
    assert.equal(walletBalances.length, 1);
    assert.equal(Number(walletBalances[0].available), 0.00999);

    // 3d. Replaying exact same fulfilment key returns 200 replay without double-crediting
    const replayFulfil = await fetch(`${baseUrl}/api/admin/purchase-orders/${orderId}/fulfil`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'mpo-c3-ok' },
      body: JSON.stringify({ expectedVersion: 3 }),
    });
    assert.equal(replayFulfil.status, 200);
    assert.equal(((await replayFulfil.json()) as { idempotentReplay?: boolean }).idempotentReplay, true);
    assert.equal(parseToScaled(btcInvAvail), parseToScaled('0.49001'));
  });
});

// ---------------------------------------------------------------------------
// Controls 4, 5, 6: Quote Amount Binding, Convert Limits/Pairs, Deferred Consumption
// ---------------------------------------------------------------------------
test('Phase 1 Controls 4, 5, 6: Trading quotes bind amounts, Convert enforces limits & pairs on execute, and failed validations do not consume quotes', async () => {
  const customerActor: AuthActor = {
    userId: '88888888-8888-4888-8888-888888888888',
    email: 'trader@exchange.local',
    fullName: 'Trader One',
    role: 'customer',
    accountStatus: 'active',
    kycStatus: 'approved',
  };

  const state = {
    balances: {
      USDT: '500000.000000000000000000',
      BTC: '5.000000000000000000',
      ETH: '10.000000000000000000',
    } as Record<string, string>,
    inventory: {
      USDT: { available: '1000000.000000000000000000', enabled: true },
      BTC: { available: '2.000000000000000000', enabled: true },
      ETH: { available: '50.000000000000000000', enabled: true },
    } as Record<string, { available: string; enabled: boolean }>,
    pairs: [
      {
        id: 'pair-btc',
        symbol: 'BTC/USDT',
        base_asset: 'BTC',
        quote_asset: 'USDT',
        min_order_usdt: '10',
        max_order_usdt: '100000',
        fee_rate: '0.001',
        buy_spread_bps: 35,
        sell_spread_bps: 35,
        max_price_age_seconds: 30,
        quote_ttl_seconds: 15,
        is_enabled: true,
        buy_enabled: true,
        sell_enabled: true,
      },
      {
        id: 'pair-eth',
        symbol: 'ETH/USDT',
        base_asset: 'ETH',
        quote_asset: 'USDT',
        min_order_usdt: '10',
        max_order_usdt: '100000',
        fee_rate: '0.001',
        buy_spread_bps: 35,
        sell_spread_bps: 35,
        max_price_age_seconds: 30,
        quote_ttl_seconds: 15,
        is_enabled: true,
        buy_enabled: true,
        sell_enabled: true,
      },
    ],
    quotes: [] as Array<Record<string, unknown>>,
    spotOrders: [] as Array<Record<string, unknown>>,
    trades: [] as Array<Record<string, unknown>>,
    conversions: [] as Array<Record<string, unknown>>,
    idempotencyRecords: [] as Array<{
      scope: string;
      actor_id: string;
      idempotency_key: string;
      request_hash: string;
      response_status: number;
      response_body: Record<string, unknown>;
    }>,
  };

  const mockPool = {
    async connect() {
      return {
        async query(sql: string, params: unknown[] = []) {
          const s = sql.replace(/\s+/g, ' ').trim();
          if (s === 'BEGIN' || s === 'COMMIT' || s === 'ROLLBACK') return { rows: [], rowCount: 0 };
          if (s.includes('acquire_user_account_lock') || s.includes('pg_advisory_xact_lock')) {
            return { rows: [{ ok: true }], rowCount: 1 };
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

          if (s.includes('FROM public.profiles')) {
            return { rows: [{ account_status: customerActor.accountStatus }], rowCount: 1 };
          }
          if (
            s.includes('FROM public.trading_pairs WHERE symbol = $1') ||
            s.includes('FROM public.trading_pairs WHERE UPPER(symbol) = $1')
          ) {
            const found = state.pairs.find((p) => p.symbol.toUpperCase() === String(params[0]).toUpperCase());
            return { rows: found ? [found] : [], rowCount: found ? 1 : 0 };
          }
          if (s.includes('FROM public.trading_pairs WHERE (base_asset = ANY($1::varchar[])')) {
            const syms = params[0] as string[];
            const rows = state.pairs.filter(
              (p) =>
                (syms.includes(p.base_asset) && p.quote_asset === 'USDT') ||
                (syms.includes(p.base_asset) && syms.includes(p.quote_asset))
            );
            return { rows, rowCount: rows.length };
          }
          if (s.includes('FROM public.assets')) {
            const syms = (params[0] as string[]) ?? ['BTC', 'ETH', 'USDT'];
            const all = [
              { symbol: 'BTC', decimals: 8, is_enabled: true },
              { symbol: 'ETH', decimals: 8, is_enabled: true },
              { symbol: 'USDT', decimals: 6, is_enabled: true },
            ];
            return { rows: all.filter((a) => syms.includes(a.symbol)), rowCount: 1 };
          }
          if (s.includes('FROM public.wallet_balances WHERE user_id = $1 AND asset_symbol = ANY($2')) {
            const syms = params[1] as string[];
            const rows = syms.map((sym) => ({
              id: `wb-${sym}`,
              asset_symbol: sym,
              available: state.balances[sym] ?? '0',
              reserved: '0',
            }));
            return { rows, rowCount: rows.length };
          }
          if (s.includes('FROM public.wallet_balances WHERE user_id = $1 AND asset_symbol = $2')) {
            const sym = String(params[1]);
            return {
              rows: [{ asset_symbol: sym, available: state.balances[sym] ?? '0' }],
              rowCount: 1,
            };
          }
          if (s.includes('FROM public.company_inventory WHERE asset_symbol = ANY($1')) {
            const syms = params[0] as string[];
            const rows = syms.map((sym) => ({
              id: `inv-${sym}`,
              asset_symbol: sym,
              available_amount: state.inventory[sym]?.available ?? '0',
              trading_enabled: state.inventory[sym]?.enabled ?? false,
            }));
            return { rows, rowCount: rows.length };
          }
          if (s.includes('FROM public.company_inventory WHERE asset_symbol = $1')) {
            const sym = String(params[0]);
            return {
              rows: [
                {
                  asset_symbol: sym,
                  available_amount: state.inventory[sym]?.available ?? '0',
                  trading_enabled: state.inventory[sym]?.enabled ?? false,
                },
              ],
              rowCount: 1,
            };
          }

          if (s.startsWith('INSERT INTO public.price_quotes')) {
            const isSpot = s.includes("'spot'");
            const now = Date.now();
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
              expires_at: new Date(now + 15000).toISOString(),
              created_at: new Date(now).toISOString(),
              is_expired: false,
            };
            state.quotes.push(row);
            return { rows: [row], rowCount: 1 };
          }
          if (s.includes('FROM public.price_quotes WHERE id = $1 AND user_id = $2 FOR UPDATE')) {
            const q = state.quotes.find((item) => item.id === params[0] && item.user_id === params[1]);
            return { rows: q ? [{ ...q }] : [], rowCount: q ? 1 : 0 };
          }
          if (s.startsWith("UPDATE public.price_quotes SET status = 'CONSUMED' WHERE id = $1 AND status = 'ACTIVE'")) {
            const q = state.quotes.find((item) => item.id === params[0] && item.status === 'ACTIVE');
            if (!q) return { rows: [], rowCount: 0 };
            q.status = 'CONSUMED';
            return { rows: [{ id: q.id }], rowCount: 1 };
          }

          if (s.includes('FROM public.spot_orders WHERE idempotency_key = $1')) {
            const found = state.spotOrders.find((o) => o.idempotency_key === params[0]);
            return { rows: found ? [found] : [], rowCount: found ? 1 : 0 };
          }
          if (s.includes('FROM public.conversions WHERE idempotency_key = $1')) {
            const found = state.conversions.find((c) => c.idempotency_key === params[0]);
            return { rows: found ? [found] : [], rowCount: found ? 1 : 0 };
          }
          if (s.includes('FROM public.trades WHERE order_id = $1')) {
            const found = state.trades.find((t) => t.order_id === params[0]);
            return { rows: found ? [found] : [], rowCount: found ? 1 : 0 };
          }
          if (s.startsWith('UPDATE public.wallet_balances SET available = $1')) {
            const sym = String(params[1]).replace('wb-', '');
            state.balances[sym] = String(params[0]);
            return { rows: [], rowCount: 1 };
          }
          if (s.startsWith('INSERT INTO public.company_inventory')) {
            const sym = String(params[0]);
            state.inventory[sym] = { available: String(params[1]), enabled: true };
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
              venue_name: 'Internal Company Desk',
              venue_order_id: params[10],
              status: 'FILLED',
              idempotency_key: params[11],
              execution_model: 'COMPANY_INVENTORY',
              quote_id: params[12],
              raw_market_price: params[13],
              spread_bps: params[14],
              spread_usdt: params[15],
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
              venue_name: 'Internal Company Desk',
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
          if (
            s.startsWith('INSERT INTO public.inventory_movements') ||
            s.startsWith('INSERT INTO public.ledger_transactions') ||
            s.startsWith('INSERT INTO public.ledger_entries') ||
            s.startsWith('INSERT INTO public.notifications')
          ) {
            return { rows: [], rowCount: 1 };
          }

          throw new Error(`Unexpected SQL in Control 4/5/6 test: ${s}`);
        },
        release() {},
      };
    },
  } as unknown as Pool;

  const router = createTradingRouter({
    pool: mockPool,
    authMiddleware: makeActorAuth(() => customerActor),
    getLivePriceFn: async (symbol) => ({
      ok: true,
      pairSymbol: symbol,
      price: symbol === 'BTC/USDT' ? 50000 : 2500,
      priceText: symbol === 'BTC/USDT' ? '50000' : '2500',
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
  });

  await withRouterServer(router, async (baseUrl) => {
    // 4a. Spot quote for 500 USDT BTC buy
    const spotQuoteRes = await fetch(`${baseUrl}/api/trading/quote`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'buy', pairSymbol: 'BTC/USDT', amount: 500 }),
    });
    assert.equal(spotQuoteRes.status, 201);
    const spotQuoteId = ((await spotQuoteRes.json()) as { data: { id: string } }).data.id;

    // Attempt to execute with different amount (600 instead of 500) -> 400 QUOTE_AMOUNT_MISMATCH
    const mismatchRes = await fetch(`${baseUrl}/api/trading/execute`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        quoteId: spotQuoteId,
        amount: 600,
        idempotencyKey: 'exec-mismatch-1',
      }),
    });
    assert.equal(mismatchRes.status, 400);
    assert.equal(((await mismatchRes.json()) as { code: string }).code, 'QUOTE_AMOUNT_MISMATCH');
    assert.equal(state.quotes.find((q) => q.id === spotQuoteId)?.status, 'ACTIVE');

    // Control 6: Drain BTC inventory after quote; execute fails with 409, quote MUST stay ACTIVE
    state.inventory.BTC.available = '0.000100000000000000';
    const failInvRes = await fetch(`${baseUrl}/api/trading/execute`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        quoteId: spotQuoteId,
        amount: 500,
        idempotencyKey: 'exec-low-inv-1',
      }),
    });
    assert.equal(failInvRes.status, 409);
    assert.equal(((await failInvRes.json()) as { code: string }).code, 'INSUFFICIENT_COMPANY_INVENTORY');
    assert.equal(state.quotes.find((q) => q.id === spotQuoteId)?.status, 'ACTIVE');

    // Replenish inventory and execute with exact bound amount -> 201 and quote becomes CONSUMED
    state.inventory.BTC.available = '2.000000000000000000';
    const okExecRes = await fetch(`${baseUrl}/api/trading/execute`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        quoteId: spotQuoteId,
        amount: 500,
        idempotencyKey: 'exec-spot-ok-1',
      }),
    });
    assert.equal(okExecRes.status, 201);
    assert.equal(state.quotes.find((q) => q.id === spotQuoteId)?.status, 'CONSUMED');

    // Reusing consumed quote with a new idempotency key fails with QUOTE_ALREADY_USED
    const reuseQuoteRes = await fetch(`${baseUrl}/api/trading/execute`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        quoteId: spotQuoteId,
        amount: 500,
        idempotencyKey: 'exec-spot-reuse',
      }),
    });
    assert.equal(reuseQuoteRes.status, 409);
    assert.equal(((await reuseQuoteRes.json()) as { code: string }).code, 'QUOTE_ALREADY_USED');

    // 5a. Convert quote rejects disabled pair
    state.pairs[1].is_enabled = false;
    const disabledPairQuote = await fetch(`${baseUrl}/api/trading/quote`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'convert', fromAsset: 'BTC', toAsset: 'ETH', amount: 0.1 }),
    });
    assert.equal(disabledPairQuote.status, 400);
    assert.equal(((await disabledPairQuote.json()) as { code: string }).code, 'PAIR_DISABLED');
    state.pairs[1].is_enabled = true;

    // 5b. Create valid Convert quote, then disable pair before execution -> 400 PAIR_DISABLED & quote remains ACTIVE
    const convQuoteRes = await fetch(`${baseUrl}/api/trading/quote`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'convert', fromAsset: 'BTC', toAsset: 'ETH', amount: 0.1 }),
    });
    assert.equal(convQuoteRes.status, 201);
    const convQuoteId = ((await convQuoteRes.json()) as { data: { id: string } }).data.id;

    state.pairs[1].buy_enabled = false;
    const convDisabledExec = await fetch(`${baseUrl}/api/trading/execute`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ quoteId: convQuoteId, amount: 0.1, idempotencyKey: 'exec-conv-side-off' }),
    });
    assert.equal(convDisabledExec.status, 400);
    assert.equal(((await convDisabledExec.json()) as { code: string }).code, 'SIDE_DISABLED');
    assert.equal(state.quotes.find((q) => q.id === convQuoteId)?.status, 'ACTIVE');
    state.pairs[1].buy_enabled = true;

    // 5c. Enforce max conversion limit during /execute (even if a forged/legacy quote row exceeds 250,000 USDT)
    const overLimitQuoteId = crypto.randomUUID();
    state.quotes.push({
      id: overLimitQuoteId,
      user_id: customerActor.userId,
      quote_kind: 'convert',
      pair_symbol: 'BTC/USDT',
      side: 'convert',
      from_asset: 'BTC',
      to_asset: 'ETH',
      requested_amount: scaledToFixed(parseToScaled('10'), 18),
      quoted_receive_amount: null,
      quoted_fee_amount: null,
      quoted_usd_equivalent: scaledToFixed(parseToScaled('500000'), 18),
      raw_market_price: '20',
      customer_execution_price: '19.93',
      spread_bps: 35,
      fee_rate: '0.001',
      source_name: 'Kraken Spot Market Feed',
      status: 'ACTIVE',
      expires_at: new Date(Date.now() + 15000).toISOString(),
      is_expired: false,
    });
    const maxExecRes = await fetch(`${baseUrl}/api/trading/execute`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ quoteId: overLimitQuoteId, amount: 10, idempotencyKey: 'exec-conv-overmax' }),
    });
    assert.equal(maxExecRes.status, 400);
    assert.equal(((await maxExecRes.json()) as { code: string }).code, 'MAX_ORDER_EXCEEDED');
    assert.equal(state.quotes.find((q) => q.id === overLimitQuoteId)?.status, 'ACTIVE');

    // 5d. Valid Convert execution succeeds & consumes quote
    const convOkRes = await fetch(`${baseUrl}/api/trading/execute`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ quoteId: convQuoteId, amount: 0.1, idempotencyKey: 'exec-conv-ok-1' }),
    });
    assert.equal(convOkRes.status, 201);
    assert.equal(state.quotes.find((q) => q.id === convQuoteId)?.status, 'CONSUMED');
  });
});
