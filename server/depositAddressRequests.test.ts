import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { RequestHandler } from 'express';
import type { Pool } from 'pg';
import { createApiApp } from './app';
import { createRealtimeEventBus } from './services/realtimeEvents';
import type { AccountStatus, AppRole, KycStatus } from '../src/types/domain';

interface TestActor {
  userId: string;
  publicUserId: string;
  email: string;
  fullName: string;
  role: AppRole;
  accountStatus: AccountStatus;
  kycStatus: KycStatus;
  twoFactorEnabled: boolean;
}

const CUSTOMER_1_ID = '11111111-1111-4111-8111-111111111111';
const CUSTOMER_2_ID = '22222222-2222-4222-8222-222222222222';
const ADMIN_1_ID = '99999999-9999-4999-8999-999999999999';

function createMockAddressWorkflowPool() {
  const state = {
    profiles: [
      {
        id: CUSTOMER_1_ID,
        public_user_id: '100001',
        email: 'alice@example.com',
        full_name: 'Alice Customer',
        phone: null,
        totp_enabled: false,
        account_status: 'active',
        kyc_status: 'approved',
        preferred_language: 'English',
        referral_code: null,
        created_at: '2026-12-01T00:00:00.000Z',
      },
      {
        id: CUSTOMER_2_ID,
        public_user_id: '100002',
        email: 'bob@example.com',
        full_name: 'Bob Customer',
        phone: null,
        totp_enabled: false,
        account_status: 'active',
        kyc_status: 'approved',
        preferred_language: 'English',
        referral_code: null,
        created_at: '2026-12-01T00:00:00.000Z',
      },
      {
        id: ADMIN_1_ID,
        public_user_id: '900001',
        email: 'ops@admin.example.com',
        full_name: 'Ops Admin',
        phone: null,
        totp_enabled: false,
        account_status: 'active',
        kyc_status: 'approved',
        preferred_language: 'English',
        referral_code: null,
        created_at: '2026-12-01T00:00:00.000Z',
      },
    ] as Array<Record<string, unknown>>,
    userRoles: [
      { id: 'role-1', user_id: CUSTOMER_1_ID, role: 'customer', assigned_by: 'system', created_at: '2026-12-01T00:00:00.000Z' },
      { id: 'role-2', user_id: CUSTOMER_2_ID, role: 'customer', assigned_by: 'system', created_at: '2026-12-01T00:00:00.000Z' },
      { id: 'role-admin', user_id: ADMIN_1_ID, role: 'operations_admin', assigned_by: 'system', created_at: '2026-12-01T00:00:00.000Z' },
    ] as Array<Record<string, unknown>>,
    networks: [
      {
        id: 'net-btc',
        code: 'BTC',
        name: 'Bitcoin Network',
        asset_symbol: 'BTC',
        contract_address: null,
        required_confirmations: 3,
        min_deposit: '0.0005',
        min_withdrawal: '0.001',
        network_fee: '0.00015',
        platform_fee: '0',
        address_regex: '^(bc1|[13])[a-zA-HJ-NP-Z0-9]{25,62}$',
        memo_required: false,
        is_deposit_enabled: true,
        is_withdrawal_enabled: true,
        updated_at: '2026-12-01T00:00:00.000Z',
      },
      {
        id: 'net-usdt-trc20',
        code: 'TRC-20',
        name: 'TRON (TRC-20)',
        asset_symbol: 'USDT',
        contract_address: null,
        required_confirmations: 20,
        min_deposit: '10',
        min_withdrawal: '20',
        network_fee: '1',
        platform_fee: '0',
        address_regex: '^T[1-9A-HJ-NP-Za-km-z]{33}$',
        memo_required: false,
        is_deposit_enabled: true,
        is_withdrawal_enabled: true,
        updated_at: '2026-12-01T00:00:00.000Z',
      },
      {
        id: 'net-eth-disabled',
        code: 'ETH',
        name: 'Ethereum Mainnet',
        asset_symbol: 'ETH',
        contract_address: null,
        required_confirmations: 12,
        min_deposit: '0.01',
        min_withdrawal: '0.02',
        network_fee: '0.002',
        platform_fee: '0',
        address_regex: '^0x[a-fA-F0-9]{40}$',
        memo_required: false,
        is_deposit_enabled: false,
        is_withdrawal_enabled: true,
        updated_at: '2026-12-01T00:00:00.000Z',
      },
    ] as Array<Record<string, unknown>>,
    assets: [
      { id: 'ast-btc', symbol: 'BTC', name: 'Bitcoin', decimals: 8, is_enabled: true, sort_order: 1, badge_color: '#F7931A', description: 'Bitcoin' },
      { id: 'ast-usdt', symbol: 'USDT', name: 'Tether', decimals: 6, is_enabled: true, sort_order: 2, badge_color: '#26A17B', description: 'Tether' },
    ] as Array<Record<string, unknown>>,
    walletBalances: [
      { id: 'wb-1', user_id: CUSTOMER_1_ID, asset_symbol: 'USDT', available: '500', reserved: '0', updated_at: '2026-12-01T00:00:00.000Z' },
    ] as Array<Record<string, unknown>>,
    ledgerTransactions: [] as Array<Record<string, unknown>>,
    ledgerEntries: [] as Array<Record<string, unknown>>,
    depositAddresses: [] as Array<Record<string, unknown>>,
    depositAddressRequests: [] as Array<Record<string, unknown>>,
    notifications: [] as Array<Record<string, unknown>>,
    adminAuditLogs: [] as Array<Record<string, unknown>>,
  };

  const pool = {
    connect: async () => ({
      query: async (sql: string, params: unknown[] = []) => {
        const s = sql.replace(/\s+/g, ' ').trim();

        if (s === 'BEGIN' || s === 'COMMIT' || s === 'ROLLBACK') {
          return { rows: [], rowCount: 0 };
        }
        if (s.startsWith('SELECT public.acquire_user_account_lock(')) {
          return { rows: [{ acquire_user_account_lock: '' }], rowCount: 1 };
        }
        if (/FROM public\.profiles WHERE id = \$1/i.test(s)) {
          const id = String(params[0]);
          const row = state.profiles.find((p) => p.id === id);
          return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
        }
        if (/FROM public\.wallet_balances WHERE user_id = \$1/i.test(s)) {
          const rows = state.walletBalances.filter((b) => b.user_id === params[0]);
          return { rows, rowCount: rows.length };
        }
        if (/FROM public\.assets/i.test(s)) {
          return { rows: state.assets, rowCount: state.assets.length };
        }
        if (/FROM public\.trading_pairs/i.test(s)) {
          return { rows: [], rowCount: 0 };
        }
        if (/FROM public\.market_settings/i.test(s)) {
          return {
            rows: [
              {
                provider_name: 'Spot Market Feed',
                provider_status: 'live',
                refresh_interval_seconds: 10,
                last_synced_at: '2026-12-01T00:00:00.000Z',
              },
            ],
            rowCount: 1,
          };
        }
        if (/FROM public\.networks WHERE UPPER\(asset_symbol\) = \$1 AND UPPER\(code\) = \$2/i.test(s)) {
          const asset = String(params[0]).toUpperCase();
          const code = String(params[1]).toUpperCase();
          const row = state.networks.find(
            (n) => String(n.asset_symbol).toUpperCase() === asset && String(n.code).toUpperCase() === code
          );
          return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
        }
        if (/FROM public\.networks ORDER BY/i.test(s)) {
          return { rows: state.networks, rowCount: state.networks.length };
        }
        if (/FROM public\.deposit_addresses WHERE user_id = \$1 AND asset_symbol = \$2 AND network_code = \$3 AND is_active = TRUE/i.test(s)) {
          const rows = state.depositAddresses.filter(
            (d) =>
              d.user_id === params[0] &&
              d.asset_symbol === params[1] &&
              d.network_code === params[2] &&
              d.is_active === true
          );
          return { rows: rows.slice(0, 1), rowCount: Math.min(1, rows.length) };
        }
        if (/FROM public\.deposit_addresses WHERE user_id = \$1 AND is_active = TRUE/i.test(s)) {
          const rows = state.depositAddresses.filter((d) => d.user_id === params[0] && d.is_active === true);
          return { rows, rowCount: rows.length };
        }
        if (/FROM public\.deposit_address_requests WHERE user_id = \$1 AND asset_symbol = \$2 AND network_code = \$3 AND status = 'PENDING'/i.test(s)) {
          const rows = state.depositAddressRequests.filter(
            (r) =>
              r.user_id === params[0] &&
              r.asset_symbol === params[1] &&
              r.network_code === params[2] &&
              r.status === 'PENDING'
          );
          return { rows: rows.slice(0, 1), rowCount: Math.min(1, rows.length) };
        }
        if (/FROM public\.deposit_address_requests WHERE user_id = \$1/i.test(s)) {
          const rows = state.depositAddressRequests
            .filter((r) => r.user_id === params[0])
            .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
          return { rows, rowCount: rows.length };
        }
        if (/FROM public\.deposit_address_requests r LEFT JOIN public\.profiles p/i.test(s)) {
          const rows = state.depositAddressRequests
            .map((r): Record<string, unknown> => {
              const p = state.profiles.find((prof) => prof.id === r.user_id);
              return {
                ...r,
                customer_email: p?.email ?? null,
                customer_full_name: p?.full_name ?? null,
                customer_public_user_id: p?.public_user_id ?? null,
              };
            })
            .sort((a, b) => {
              if (a.status === 'PENDING' && b.status !== 'PENDING') return -1;
              if (a.status !== 'PENDING' && b.status === 'PENDING') return 1;
              return String(b.created_at).localeCompare(String(a.created_at));
            });
          return { rows, rowCount: rows.length };
        }
        if (/INSERT INTO public\.deposit_address_requests/i.test(s)) {
          const [id, userId, assetSymbol, networkCode] = params;
          const dup = state.depositAddressRequests.find(
            (r) =>
              r.user_id === userId &&
              r.asset_symbol === assetSymbol &&
              r.network_code === networkCode &&
              r.status === 'PENDING'
          );
          if (dup) {
            const err = new Error('duplicate key value violates unique constraint "uq_deposit_address_requests_pending"') as Error & {
              code: string;
              constraint: string;
            };
            err.code = '23505';
            err.constraint = 'uq_deposit_address_requests_pending';
            throw err;
          }
          const now = new Date().toISOString();
          const created = {
            id,
            user_id: userId,
            asset_symbol: assetSymbol,
            network_code: networkCode,
            status: 'PENDING',
            assigned_address_id: null,
            fulfilled_by: null,
            fulfilled_at: null,
            created_at: now,
            updated_at: now,
          };
          state.depositAddressRequests.push(created);
          return { rows: [created], rowCount: 1 };
        }
        if (/UPDATE public\.deposit_address_requests SET status = 'FULFILLED'/i.test(s)) {
          const [userId, assetSymbol, networkCode, assignedAddrId, fulfilledBy] = params;
          const now = new Date().toISOString();
          const updated: Array<Record<string, unknown>> = [];
          for (const reqRow of state.depositAddressRequests) {
            if (
              reqRow.user_id === userId &&
              reqRow.asset_symbol === assetSymbol &&
              reqRow.network_code === networkCode &&
              reqRow.status === 'PENDING'
            ) {
              reqRow.status = 'FULFILLED';
              reqRow.assigned_address_id = assignedAddrId;
              reqRow.fulfilled_by = fulfilledBy;
              reqRow.fulfilled_at = now;
              reqRow.updated_at = now;
              updated.push({ ...reqRow });
            }
          }
          return { rows: updated, rowCount: updated.length };
        }
        if (/INSERT INTO public\.deposit_addresses/i.test(s)) {
          const [id, userId, assetSymbol, networkCode, address, memoOrTag] = params;
          const now = new Date().toISOString();
          const existing = state.depositAddresses.find(
            (d) => d.user_id === userId && d.asset_symbol === assetSymbol && d.network_code === networkCode
          );
          if (existing) {
            existing.address = address;
            existing.memo_or_tag = memoOrTag;
            existing.is_active = true;
            return { rows: [{ ...existing }], rowCount: 1 };
          }
          const created = {
            id,
            user_id: userId,
            asset_symbol: assetSymbol,
            network_code: networkCode,
            custody_vault_id: 'vault-manual-admin',
            address,
            memo_or_tag: memoOrTag,
            is_active: true,
            created_at: now,
          };
          state.depositAddresses.push(created);
          return { rows: [created], rowCount: 1 };
        }
        if (/SELECT DISTINCT ur\.user_id FROM public\.user_roles ur/i.test(s)) {
          const admins = state.userRoles.filter((ur) => {
            const p = state.profiles.find((prof) => prof.id === ur.user_id);
            return ur.role !== 'customer' && p?.account_status === 'active';
          });
          return { rows: admins.map((a) => ({ user_id: a.user_id })), rowCount: admins.length };
        }
        if (/INSERT INTO public\.notifications/i.test(s)) {
          const [userId, title, message] = params;
          const now = new Date().toISOString();
          const notif = {
            id: crypto.randomUUID(),
            campaign_id: null,
            user_id: userId,
            title,
            message,
            category: 'Deposit',
            is_read: false,
            read_at: null,
            created_at: now,
          };
          state.notifications.push(notif);
          return { rows: [notif], rowCount: 1 };
        }
        if (/FROM public\.notifications WHERE user_id = \$1/i.test(s)) {
          const rows = state.notifications.filter((n) => n.user_id === params[0]);
          return { rows, rowCount: rows.length };
        }
        if (/INSERT INTO public\.admin_audit_logs/i.test(s)) {
          const [adminUserId, adminLabel, affectedUserId, affectedPublicUserId, recordId, details] = params;
          const entry = {
            id: crypto.randomUUID(),
            admin_user_id: adminUserId,
            admin_label: adminLabel,
            action: 'DEPOSIT_ADDRESS_ASSIGNED',
            affected_user_id: affectedUserId,
            affected_public_user_id: affectedPublicUserId,
            record_type: 'deposit_addresses',
            record_id: recordId,
            details,
            created_at: new Date().toISOString(),
          };
          state.adminAuditLogs.push(entry);
          return { rows: [entry], rowCount: 1 };
        }

        throw new Error(`Unhandled SQL in mock pool: ${s}`);
      },
      release: () => undefined,
    }),
  } as unknown as Pool;

  return { pool, state };
}

interface ParsedSseEvent {
  event: string;
  data: unknown;
}

class SseReader {
  private readonly controller = new AbortController();
  private readonly decoder = new TextDecoder();
  private buffer = '';
  public readonly events: ParsedSseEvent[] = [];
  private waiters: Array<() => void> = [];

  static async connect(url: string, headers: Record<string, string>): Promise<SseReader> {
    const reader = new SseReader();
    const res = await fetch(url, {
      headers,
      signal: reader.controller.signal,
    });
    assert.equal(res.status, 200, `Expected SSE 200 for ${url}, got ${res.status}`);
    assert.match(res.headers.get('content-type') ?? '', /text\/event-stream/i);
    assert.equal(res.headers.get('cache-control'), 'private, no-store');
    const streamReader = res.body!.getReader();

    void (async () => {
      try {
        while (true) {
          const { done, value } = await streamReader.read();
          if (done) break;
          reader.pushChunk(reader.decoder.decode(value, { stream: true }));
        }
      } catch {
        // Closed via abort()
      }
    })();

    await reader.waitForEvent((e) => e.event === 'ready');
    return reader;
  }

  private pushChunk(chunk: string): void {
    this.buffer += chunk;
    let idx: number;
    while ((idx = this.buffer.indexOf('\n\n')) !== -1) {
      const frame = this.buffer.slice(0, idx);
      this.buffer = this.buffer.slice(idx + 2);
      const lines = frame.split('\n').filter((l) => l && !l.startsWith(':'));
      let eventName = 'message';
      let dataLine = '';
      for (const line of lines) {
        if (line.startsWith('event:')) {
          eventName = line.slice(6).trim();
        } else if (line.startsWith('data:')) {
          dataLine += line.slice(5).trim();
        }
      }
      if (dataLine) {
        this.events.push({ event: eventName, data: JSON.parse(dataLine) });
        const pending = this.waiters.splice(0, this.waiters.length);
        for (const w of pending) w();
      }
    }
  }

  async waitForEvent(
    predicate: (ev: ParsedSseEvent) => boolean,
    timeoutMs = 2000
  ): Promise<ParsedSseEvent> {
    const existing = this.events.find(predicate);
    if (existing) return existing;

    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 50);
        this.waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
      const found = this.events.find(predicate);
      if (found) return found;
    }
    throw new Error(`Timed out waiting for SSE event. Seen: ${JSON.stringify(this.events)}`);
  }

  close(): void {
    this.controller.abort();
  }
}

test('Customer-to-admin deposit address request workflow: auth/RBAC, duplicate prevention, live SSE push, auto-fulfillment, and ledger isolation', async () => {
  const { pool, state } = createMockAddressWorkflowPool();
  const realtimeBus = createRealtimeEventBus();

  const actors = new Map<string, TestActor>([
    [
      'customer-1',
      {
        userId: CUSTOMER_1_ID,
        publicUserId: '100001',
        email: 'alice@example.com',
        fullName: 'Alice Customer',
        role: 'customer',
        accountStatus: 'active',
        kycStatus: 'approved',
        twoFactorEnabled: false,
      },
    ],
    [
      'customer-2',
      {
        userId: CUSTOMER_2_ID,
        publicUserId: '100002',
        email: 'bob@example.com',
        fullName: 'Bob Customer',
        role: 'customer',
        accountStatus: 'active',
        kycStatus: 'approved',
        twoFactorEnabled: false,
      },
    ],
    [
      'admin-1',
      {
        userId: ADMIN_1_ID,
        publicUserId: '900001',
        email: 'ops@admin.example.com',
        fullName: 'Ops Admin',
        role: 'operations_admin',
        accountStatus: 'active',
        kycStatus: 'approved',
        twoFactorEnabled: false,
      },
    ],
  ]);

  const authMiddleware: RequestHandler = (req, res, next) => {
    const actorKey = req.header('x-actor-id');
    if (!actorKey || actorKey === 'unauth') {
      res.status(401).json({ ok: false, code: 'UNAUTHENTICATED', message: 'Authentication required.' });
      return;
    }
    const actor = actors.get(actorKey);
    if (!actor) {
      res.status(401).json({ ok: false, code: 'UNAUTHENTICATED', message: 'Invalid actor.' });
      return;
    }
    req.auth = {
      ...actor,
      phone: null,
      preferredLanguage: 'English',
      referralCode: null,
      createdAt: '2026-12-01T00:00:00.000Z',
      accessToken: 'test-jwt',
    };
    next();
  };

  const app = createApiApp({
    pool,
    authMiddleware,
    realtimeBus,
    mainDomain: 'app.localhost',
    adminDomain: 'admin.localhost',
    mainOrigin: 'http://127.0.0.1',
    adminOrigin: 'http://127.0.0.1',
    isProduction: false,
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  let adminSse: SseReader | null = null;
  let customer1Sse: SseReader | null = null;
  let customer2Sse: SseReader | null = null;

  try {
    // 1. Auth & RBAC enforcement + hostname separation
    const unauthStream = await fetch(`${baseUrl}/api/events/stream`, {
      headers: { 'x-actor-id': 'unauth' },
    });
    assert.equal(unauthStream.status, 401);

    const unauthCreate = await fetch(`${baseUrl}/api/deposits/address-requests`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: baseUrl, 'x-actor-id': 'unauth' },
      body: JSON.stringify({ assetSymbol: 'BTC', networkCode: 'BTC' }),
    });
    assert.equal(unauthCreate.status, 401);

    const customerAdminList = await fetch(`${baseUrl}/api/admin/deposits/address-requests`, {
      headers: { 'x-actor-id': 'customer-1', 'x-forwarded-host': 'admin.localhost' },
    });
    assert.equal(customerAdminList.status, 403);

    const mainHostAdminList = await fetch(`${baseUrl}/api/admin/deposits/address-requests`, {
      headers: { 'x-actor-id': 'admin-1', 'x-forwarded-host': 'app.localhost' },
    });
    assert.equal(mainHostAdminList.status, 403);
    const mainHostJson = (await mainHostAdminList.json()) as { code?: string };
    assert.equal(mainHostJson.code, 'ADMIN_HOST_REQUIRED');

    // 2. Disabled or unsupported network is rejected
    const disabledNetRes = await fetch(`${baseUrl}/api/deposits/address-requests`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: baseUrl, 'x-actor-id': 'customer-1' },
      body: JSON.stringify({ assetSymbol: 'ETH', networkCode: 'ETH' }),
    });
    assert.equal(disabledNetRes.status, 400);

    // Connect live SSE streams for admin, customer-1, and customer-2
    adminSse = await SseReader.connect(`${baseUrl}/api/events/stream`, {
      'x-actor-id': 'admin-1',
      'x-forwarded-host': 'admin.localhost',
    });
    customer1Sse = await SseReader.connect(`${baseUrl}/api/events/stream`, {
      'x-actor-id': 'customer-1',
      'x-forwarded-host': 'app.localhost',
    });
    customer2Sse = await SseReader.connect(`${baseUrl}/api/events/stream`, {
      'x-actor-id': 'customer-2',
      'x-forwarded-host': 'app.localhost',
    });

    // 3. Customer-1 submits BTC / BTC address request
    const createRes = await fetch(`${baseUrl}/api/deposits/address-requests`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: baseUrl, 'x-actor-id': 'customer-1' },
      body: JSON.stringify({ assetSymbol: 'btc', networkCode: 'btc' }),
    });
    assert.equal(createRes.status, 201);
    const createJson = (await createRes.json()) as {
      ok: boolean;
      message: string;
      data: { id: string; userId: string; assetSymbol: string; networkCode: string; status: string };
    };
    assert.equal(createJson.ok, true);
    assert.equal(
      createJson.message,
      'Your deposit address request has been sent. We’ll notify you when your address is ready.'
    );
    assert.equal(createJson.data.status, 'PENDING');
    assert.equal(createJson.data.assetSymbol, 'BTC');
    assert.equal(createJson.data.networkCode, 'BTC');

    // Verify admin SSE receives request + admin notification live without refresh
    const adminReqEv = await adminSse.waitForEvent(
      (ev) => ev.event === 'deposit_address_request.created'
    );
    const adminReqPayload = adminReqEv.data as {
      request: { id: string; customerFullName: string; customerEmail: string; status: string };
    };
    assert.equal(adminReqPayload.request.id, createJson.data.id);
    assert.equal(adminReqPayload.request.customerFullName, 'Alice Customer');
    assert.equal(adminReqPayload.request.customerEmail, 'alice@example.com');
    assert.equal(adminReqPayload.request.status, 'PENDING');

    const adminNotifEv = await adminSse.waitForEvent((ev) => ev.event === 'notification.created');
    const adminNotif = (adminNotifEv.data as { notification: { userId: string; category: string } }).notification;
    assert.equal(adminNotif.userId, ADMIN_1_ID);
    assert.equal(adminNotif.category, 'Deposit');

    // Customer-2 must NOT receive customer-1's or admin's events
    assert.equal(
      customer2Sse.events.some((e) => e.event !== 'ready'),
      false
    );

    // 4. Prevent duplicate pending request for same customer + asset + network
    const dupRes = await fetch(`${baseUrl}/api/deposits/address-requests`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: baseUrl, 'x-actor-id': 'customer-1' },
      body: JSON.stringify({ assetSymbol: 'BTC', networkCode: 'BTC' }),
    });
    assert.equal(dupRes.status, 409);
    const dupJson = (await dupRes.json()) as { code?: string };
    assert.equal(dupJson.code, 'DUPLICATE_REQUEST');

    // Different asset/network (USDT / TRC-20) IS allowed
    const usdtReqRes = await fetch(`${baseUrl}/api/deposits/address-requests`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: baseUrl, 'x-actor-id': 'customer-1' },
      body: JSON.stringify({ assetSymbol: 'USDT', networkCode: 'TRC-20' }),
    });
    assert.equal(usdtReqRes.status, 201);

    // 5. Admin lists requests & Customer wallet summary includes customer requests
    const listAdminRes = await fetch(`${baseUrl}/api/admin/deposits/address-requests`, {
      headers: { 'x-actor-id': 'admin-1', 'x-forwarded-host': 'admin.localhost' },
    });
    assert.equal(listAdminRes.status, 200);
    const listAdminJson = (await listAdminRes.json()) as {
      ok: boolean;
      data: Array<{ id: string; customerEmail: string; customerFullName: string; assetSymbol: string; networkCode: string; status: string }>;
    };
    assert.equal(listAdminJson.data.length, 2);
    assert.equal(listAdminJson.data[0].customerEmail, 'alice@example.com');

    const walletSummaryRes = await fetch(`${baseUrl}/api/wallet/summary`, {
      headers: { 'x-actor-id': 'customer-1', 'x-forwarded-host': 'app.localhost' },
    });
    assert.equal(walletSummaryRes.status, 200);
    const summaryJson = (await walletSummaryRes.json()) as {
      data: { depositAddressRequests: Array<{ id: string }> };
    };
    assert.equal(summaryJson.data.depositAddressRequests.length, 2);

    // 6. Admin assigns BTC address -> marks matching BTC request FULFILLED, leaves USDT TRC-20 PENDING, notifies customer, pushes real-time SSE
    const assignRes = await fetch(`${baseUrl}/api/admin/deposits/addresses`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: 'http://admin.localhost',
        'x-actor-id': 'admin-1',
        'x-forwarded-host': 'admin.localhost',
      },
      body: JSON.stringify({
        userId: CUSTOMER_1_ID,
        assetSymbol: 'BTC',
        networkCode: 'BTC',
        address: 'bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh',
      }),
    });
    assert.equal(assignRes.status, 201);
    const assignJson = (await assignRes.json()) as {
      ok: boolean;
      data: { id: string; address: string; assetSymbol: string; networkCode: string };
      fulfilledRequest: { id: string; status: string; assignedAddressId: string };
    };
    assert.equal(assignJson.ok, true);
    assert.equal(assignJson.fulfilledRequest.id, createJson.data.id);
    assert.equal(assignJson.fulfilledRequest.status, 'FULFILLED');
    assert.equal(assignJson.fulfilledRequest.assignedAddressId, assignJson.data.id);

    // Verify customer-1 receives real-time deposit_address.assigned with exact notification
    const custAssignedEv = await customer1Sse.waitForEvent(
      (ev) => ev.event === 'deposit_address.assigned'
    );
    const assignedPayload = custAssignedEv.data as {
      depositAddress: { address: string; userId: string };
      fulfilledRequest: { id: string; status: string };
      notification: { title: string; userId: string; category: string };
    };
    assert.equal(assignedPayload.depositAddress.address, 'bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh');
    assert.equal(assignedPayload.depositAddress.userId, CUSTOMER_1_ID);
    assert.equal(assignedPayload.fulfilledRequest.status, 'FULFILLED');
    assert.equal(assignedPayload.notification.userId, CUSTOMER_1_ID);
    assert.equal(assignedPayload.notification.category, 'Deposit');
    assert.equal(assignedPayload.notification.title, 'Your BTC deposit address is ready.');

    // Verify customer-2 remained completely isolated
    assert.equal(
      customer2Sse.events.some((e) => e.event !== 'ready'),
      false
    );

    // Verify unrelated USDT TRC-20 request stayed PENDING
    const usdtReqRow = state.depositAddressRequests.find(
      (r) => r.user_id === CUSTOMER_1_ID && r.asset_symbol === 'USDT'
    );
    assert.equal(usdtReqRow?.status, 'PENDING');

    // 7. Subsequent request for already-assigned BTC / BTC is rejected with ALREADY_ASSIGNED
    const alreadyAssignedRes = await fetch(`${baseUrl}/api/deposits/address-requests`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: baseUrl, 'x-actor-id': 'customer-1' },
      body: JSON.stringify({ assetSymbol: 'BTC', networkCode: 'BTC' }),
    });
    assert.equal(alreadyAssignedRes.status, 409);
    const alreadyJson = (await alreadyAssignedRes.json()) as { code?: string };
    assert.equal(alreadyJson.code, 'ALREADY_ASSIGNED');

    // 8. Requesting/assigning NEVER credits wallet balances or creates ledger entries
    assert.equal(state.walletBalances[0].available, '500');
    assert.equal(state.ledgerTransactions.length, 0);
    assert.equal(state.ledgerEntries.length, 0);
  } finally {
    adminSse?.close();
    customer1Sse?.close();
    customer2Sse?.close();
    await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
  }
});
