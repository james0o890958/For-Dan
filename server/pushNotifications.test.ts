import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { RequestHandler } from 'express';
import type { Pool } from 'pg';
import { createApiApp } from './app';
import { createPushRouterWithLimiters, MAX_PUSH_DEVICES_PER_USER } from './routes/push';
import {
  sendPushToUser,
  validatePushNotificationUrl,
  type PushNotificationPayload,
} from './services/pushService';
import type { AccountStatus, AppRole, KycStatus } from '../src/types/domain';

interface TestActor {
  userId: string;
  publicUserId: string;
  email: string;
  fullName: string;
  phone: string | null;
  preferredLanguage: string;
  createdAt: string;
  accessToken: string;
  role: AppRole;
  accountStatus: AccountStatus;
  kycStatus: KycStatus;
  twoFactorEnabled: boolean;
}

interface PushSubRow {
  id: string;
  user_id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  user_agent_summary: string | null;
  created_at: string;
  last_success_at: string | null;
}

const USER_A_ID = '11111111-1111-4111-8111-111111111111';
const USER_B_ID = '22222222-2222-4222-8222-222222222222';
const ADMIN_ID = '99999999-9999-4999-8999-999999999999';

const SAMPLE_P256DH = Buffer.alloc(65, 7).toString('base64url');
const SAMPLE_AUTH = Buffer.alloc(16, 9).toString('base64url');
const SAMPLE_P256DH_2 = Buffer.alloc(65, 11).toString('base64url');
const SAMPLE_AUTH_2 = Buffer.alloc(16, 13).toString('base64url');

function createTestSubscription(n: number) {
  return {
    endpoint: `https://fcm.googleapis.com/fcm/send/device-${n}`,
    keys: {
      p256dh: SAMPLE_P256DH,
      auth: SAMPLE_AUTH,
    },
  };
}

function createMockPushPool(options?: { failCommit?: boolean }) {
  const advisoryQueues = new Map<string, Promise<void>>();

  const state = {
    subscriptions: [] as PushSubRow[],
    acquireUserAccountLockCalls: 0,
    txTimeline: [] as string[],
    profiles: [
      {
        id: USER_A_ID,
        public_user_id: '100001',
        email: 'usera@example.com',
        full_name: 'User Alpha',
        account_status: 'active',
        kyc_status: 'approved',
      },
      {
        id: USER_B_ID,
        public_user_id: '100002',
        email: 'userb@example.com',
        full_name: 'User Beta',
        account_status: 'active',
        kyc_status: 'approved',
      },
    ],
    assets: [
      { symbol: 'USDT', is_enabled: true },
    ],
    networks: [
      {
        id: 'net-trc20',
        code: 'TRC-20',
        name: 'TRON (TRC-20)',
        asset_symbol: 'USDT',
        is_deposit_enabled: true,
        is_withdrawal_enabled: true,
        address_regex: '^T[1-9A-HJ-NP-Za-km-z]{33}$',
        memo_required: false,
      },
    ],
    depositAddresses: [] as Array<Record<string, unknown>>,
    depositAddressRequests: [] as Array<Record<string, unknown>>,
    notifications: [] as Array<Record<string, unknown>>,
    adminAuditLogs: [] as Array<Record<string, unknown>>,
  };

  async function runQuery(
    sql: string,
    params: unknown[],
    txCtx?: {
      pendingSubscriptions?: PushSubRow[];
      released?: boolean;
      releaseQueue?: () => void;
    }
  ) {
    const s = sql.replace(/\s+/g, ' ').trim();

    if (s === 'BEGIN') {
      state.txTimeline.push('BEGIN');
      if (txCtx) {
        txCtx.pendingSubscriptions = state.subscriptions.map((r) => ({ ...r }));
      }
      return { rows: [], rowCount: 0 };
    }

    if (s === 'COMMIT') {
      if (options?.failCommit) {
        throw new Error('SIMULATED_COMMIT_FAILURE');
      }
      if (txCtx?.pendingSubscriptions) {
        state.subscriptions = txCtx.pendingSubscriptions;
      }
      state.txTimeline.push('COMMIT');
      txCtx?.releaseQueue?.();
      return { rows: [], rowCount: 0 };
    }

    if (s === 'ROLLBACK') {
      state.txTimeline.push('ROLLBACK');
      txCtx?.releaseQueue?.();
      return { rows: [], rowCount: 0 };
    }

    if (/acquire_user_account_lock/i.test(s)) {
      state.acquireUserAccountLockCalls += 1;
      return { rows: [{ acquire_user_account_lock: '' }], rowCount: 1 };
    }

    if (/SELECT pg_advisory_xact_lock\(/i.test(s)) {
      const lockKey = String(params[0]);
      if (txCtx) {
        const prev = advisoryQueues.get(lockKey) ?? Promise.resolve();
        let resolveMine!: () => void;
        const mine = new Promise<void>((resolve) => {
          resolveMine = resolve;
        });
        advisoryQueues.set(lockKey, mine);
        await prev;
        txCtx.releaseQueue = () => {
          if (!txCtx.released) {
            txCtx.released = true;
            resolveMine();
          }
        };
        // Re-snapshot after acquiring transaction advisory lock
        txCtx.pendingSubscriptions = state.subscriptions.map((r) => ({ ...r }));
      }
      return { rows: [{ pg_advisory_xact_lock: '' }], rowCount: 1 };
    }

    const subs = txCtx?.pendingSubscriptions ?? state.subscriptions;

    if (/SELECT id, user_id FROM public\.push_subscriptions WHERE endpoint = \$1/i.test(s)) {
      const endpoint = String(params[0]);
      const found = subs.find((r) => r.endpoint === endpoint);
      return { rows: found ? [{ id: found.id, user_id: found.user_id }] : [], rowCount: found ? 1 : 0 };
    }

    if (/SELECT id, endpoint, p256dh, auth FROM public\.push_subscriptions WHERE user_id = \$1/i.test(s)) {
      const userId = String(params[0]);
      const rows = subs.filter((r) => r.user_id === userId);
      return { rows: rows.map((r) => ({ ...r })), rowCount: rows.length };
    }

    if (/SELECT COUNT\(\*\)::int AS cnt FROM public\.push_subscriptions WHERE user_id = \$1/i.test(s)) {
      const userId = String(params[0]);
      const cnt = subs.filter((r) => r.user_id === userId).length;
      return { rows: [{ cnt }], rowCount: 1 };
    }

    if (/UPDATE public\.push_subscriptions SET p256dh = \$1/i.test(s)) {
      const [p256dh, auth, ua, id, userId] = params;
      const target = subs.find((r) => r.id === id && r.user_id === userId);
      if (target) {
        target.p256dh = String(p256dh);
        target.auth = String(auth);
        target.user_agent_summary = ua ? String(ua) : null;
      }
      return { rows: [], rowCount: target ? 1 : 0 };
    }

    if (/INSERT INTO public\.push_subscriptions/i.test(s)) {
      const [id, userId, endpoint, p256dh, auth, ua] = params;
      const existing = subs.find((r) => r.endpoint === String(endpoint));
      if (existing) {
        if (existing.user_id !== String(userId)) {
          return { rows: [], rowCount: 0 };
        }
        existing.p256dh = String(p256dh);
        existing.auth = String(auth);
        existing.user_agent_summary = ua ? String(ua) : null;
        return { rows: [{ id: existing.id }], rowCount: 1 };
      }
      const row: PushSubRow = {
        id: String(id),
        user_id: String(userId),
        endpoint: String(endpoint),
        p256dh: String(p256dh),
        auth: String(auth),
        user_agent_summary: ua ? String(ua) : null,
        created_at: new Date().toISOString(),
        last_success_at: null,
      };
      subs.push(row);
      return { rows: [{ id: row.id }], rowCount: 1 };
    }

    if (/UPDATE public\.push_subscriptions SET last_success_at = NOW\(\) WHERE id = \$1 AND user_id = \$2/i.test(s)) {
      const [id, userId] = params;
      const target = subs.find((r) => r.id === id && r.user_id === userId);
      if (target) {
        target.last_success_at = new Date().toISOString();
      }
      return { rows: [], rowCount: target ? 1 : 0 };
    }

    if (/DELETE FROM public\.push_subscriptions WHERE endpoint = \$1 AND user_id = \$2/i.test(s)) {
      const [endpoint, userId] = params;
      const idx = subs.findIndex((r) => r.endpoint === String(endpoint) && r.user_id === String(userId));
      if (idx === -1) return { rows: [], rowCount: 0 };
      const [removed] = subs.splice(idx, 1);
      return { rows: [{ id: removed.id }], rowCount: 1 };
    }

    if (/DELETE FROM public\.push_subscriptions WHERE id = \$1 AND user_id = \$2/i.test(s)) {
      const [id, userId] = params;
      const idx = subs.findIndex((r) => r.id === String(id) && r.user_id === String(userId));
      if (idx === -1) return { rows: [], rowCount: 0 };
      subs.splice(idx, 1);
      return { rows: [], rowCount: 1 };
    }

    // Minimal deposit address request & auth lookup support for commit/rollback & resilience tests
    if (/FROM public\.profiles WHERE id = \$1/i.test(s)) {
      const found = state.profiles.find((p) => p.id === params[0]);
      return { rows: found ? [found] : [], rowCount: found ? 1 : 0 };
    }
    if (/FROM public\.profiles WHERE LOWER\(email\) = LOWER\(\$1\)/i.test(s)) {
      const email = String(params[0]).toLowerCase();
      const found = state.profiles.find((p) => String(p.email).toLowerCase() === email);
      return { rows: found ? [found] : [], rowCount: found ? 1 : 0 };
    }
    if (/FROM public\.networks WHERE UPPER\(asset_symbol\) = \$1 AND UPPER\(code\) = \$2/i.test(s)) {
      const found = state.networks.find(
        (n) =>
          String(n.asset_symbol).toUpperCase() === String(params[0]).toUpperCase() &&
          String(n.code).toUpperCase() === String(params[1]).toUpperCase()
      );
      return { rows: found ? [found] : [], rowCount: found ? 1 : 0 };
    }
    if (/FROM public\.deposit_addresses WHERE user_id = \$1/i.test(s)) {
      return { rows: [], rowCount: 0 };
    }
    if (/FROM public\.deposit_address_requests WHERE user_id = \$1/i.test(s)) {
      return { rows: [], rowCount: 0 };
    }
    if (/INSERT INTO public\.deposit_address_requests/i.test(s)) {
      const row = {
        id: crypto.randomUUID(),
        user_id: String(params[0]),
        asset_symbol: String(params[1]),
        network_code: String(params[2]),
        status: 'PENDING',
        assigned_address_id: null,
        fulfilled_by: null,
        fulfilled_at: null,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      };
      state.depositAddressRequests.push(row);
      return { rows: [row], rowCount: 1 };
    }
    if (/FROM public\.user_roles/i.test(s) && /WHERE ur\.role IN/i.test(s)) {
      return { rows: [{ user_id: ADMIN_ID }], rowCount: 1 };
    }
    if (/INSERT INTO public\.notifications/i.test(s)) {
      const row = {
        id: crypto.randomUUID(),
        campaign_id: null,
        user_id: params[0],
        title: params[1],
        message: params[2],
        category: 'Deposit',
        is_read: false,
        read_at: null,
        created_at: new Date().toISOString(),
      };
      state.notifications.push(row);
      return { rows: [row], rowCount: 1 };
    }
    if (/INSERT INTO public\.admin_audit_logs/i.test(s)) {
      state.adminAuditLogs.push({ id: crypto.randomUUID() });
      return { rows: [], rowCount: 1 };
    }

    throw new Error(`Unhandled SQL in mock push pool: ${s}`);
  }

  const pool = {
    query: (sql: string, params: unknown[] = []) => runQuery(sql, params),
    connect: async () => {
      const txCtx: {
        pendingSubscriptions?: PushSubRow[];
        released?: boolean;
        releaseQueue?: () => void;
      } = {};
      return {
        query: (sql: string, params: unknown[] = []) => runQuery(sql, params, txCtx),
        release: () => {
          txCtx.releaseQueue?.();
        },
      };
    },
  };

  return { pool: pool as unknown as Pool, state };
}

function makeActors(): Record<string, TestActor> {
  return {
    userA: {
      userId: USER_A_ID,
      publicUserId: '100001',
      email: 'usera@example.com',
      fullName: 'User Alpha',
      phone: null,
      preferredLanguage: 'English',
      createdAt: '2026-12-01T00:00:00.000Z',
      accessToken: 'test-token-user-a',
      role: 'customer',
      accountStatus: 'active',
      kycStatus: 'approved',
      twoFactorEnabled: false,
    },
    userB: {
      userId: USER_B_ID,
      publicUserId: '100002',
      email: 'userb@example.com',
      fullName: 'User Beta',
      phone: null,
      preferredLanguage: 'English',
      createdAt: '2026-12-01T00:00:00.000Z',
      accessToken: 'test-token-user-b',
      role: 'customer',
      accountStatus: 'active',
      kycStatus: 'approved',
      twoFactorEnabled: false,
    },
    admin: {
      userId: ADMIN_ID,
      publicUserId: '900001',
      email: 'ops@admin.example.com',
      fullName: 'Ops Admin',
      phone: null,
      preferredLanguage: 'English',
      createdAt: '2026-12-01T00:00:00.000Z',
      accessToken: 'test-token-admin',
      role: 'operations_admin',
      accountStatus: 'active',
      kycStatus: 'approved',
      twoFactorEnabled: false,
    },
  };
}

function createAuthHeaderMiddleware(actors: Record<string, TestActor>): RequestHandler {
  return (req, res, next) => {
    const key = req.header('x-test-actor');
    if (!key || !actors[key]) {
      res.status(401).json({ ok: false, code: 'UNAUTHORIZED', message: 'Authentication required.' });
      return;
    }
    req.auth = actors[key];
    next();
  };
}

async function withServer(
  app: ReturnType<typeof createApiApp>,
  fn: (baseUrl: string) => Promise<void>
) {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  try {
    await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test('1 & 2: Push routes require auth and bind subscription ownership strictly to req.auth', async () => {
  const { pool, state } = createMockPushPool();
  const actors = makeActors();
  const pushMounted = createPushRouterWithLimiters({
    pool,
    authMiddleware: createAuthHeaderMiddleware(actors),
    getVapidPublicKey: () => 'BEl6TestPublicKeyValue',
  });
  const app = createApiApp({
    pool,
    authMiddleware: createAuthHeaderMiddleware(actors),
    pushRouter: pushMounted.router,
  });

  await withServer(app, async (baseUrl) => {
    const unauthKey = await fetch(`${baseUrl}/api/push/public-key`);
    assert.equal(unauthKey.status, 401);

    const unauthSub = await fetch(`${baseUrl}/api/push/subscribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ subscription: createTestSubscription(1) }),
    });
    assert.equal(unauthSub.status, 401);

    const unauthDel = await fetch(`${baseUrl}/api/push/subscribe`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ endpoint: createTestSubscription(1).endpoint }),
    });
    assert.equal(unauthDel.status, 401);

    // Even if req.body tries to spoof userId = USER_B_ID, server stores req.auth.userId (USER_A_ID)
    const spoofRes = await fetch(`${baseUrl}/api/push/subscribe`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-test-actor': 'userA',
      },
      body: JSON.stringify({
        userId: USER_B_ID,
        subscription: createTestSubscription(1),
      }),
    });
    assert.equal(spoofRes.status, 201);
    assert.equal(state.subscriptions.length, 1);
    assert.equal(state.subscriptions[0].user_id, USER_A_ID);
    // Must never acquire financial account lock
    assert.equal(state.acquireUserAccountLockCalls, 0);
  });
});

test('3 & 4: User A cannot delete User B subscription; same-user duplicate updates in place and cross-user duplicate rejects 409', async () => {
  const { pool, state } = createMockPushPool();
  const actors = makeActors();
  const pushMounted = createPushRouterWithLimiters({
    pool,
    authMiddleware: createAuthHeaderMiddleware(actors),
    getVapidPublicKey: () => 'BEl6TestPublicKeyValue',
  });
  const app = createApiApp({
    pool,
    authMiddleware: createAuthHeaderMiddleware(actors),
    pushRouter: pushMounted.router,
  });

  await withServer(app, async (baseUrl) => {
    const subB = createTestSubscription(10);
    const resB = await fetch(`${baseUrl}/api/push/subscribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-actor': 'userB' },
      body: JSON.stringify({ subscription: subB }),
    });
    assert.equal(resB.status, 201);

    // User A attempts to delete User B's endpoint
    const delA = await fetch(`${baseUrl}/api/push/subscribe`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json', 'x-test-actor': 'userA' },
      body: JSON.stringify({ endpoint: subB.endpoint }),
    });
    assert.equal(delA.status, 200);
    const delAJson = (await delA.json()) as { data: { removed: boolean } };
    assert.equal(delAJson.data.removed, false);
    assert.equal(state.subscriptions.length, 1);

    // User A attempts to register User B's endpoint
    const hijackA = await fetch(`${baseUrl}/api/push/subscribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-actor': 'userA' },
      body: JSON.stringify({ subscription: subB }),
    });
    assert.equal(hijackA.status, 409);
    const hijackJson = (await hijackA.json()) as { code: string };
    assert.equal(hijackJson.code, 'ENDPOINT_OWNED_BY_OTHER_USER');

    // User B re-subscribes same endpoint with rotated keys -> updates existing row in place
    const updatedB = await fetch(`${baseUrl}/api/push/subscribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-actor': 'userB' },
      body: JSON.stringify({
        subscription: {
          endpoint: subB.endpoint,
          keys: { p256dh: SAMPLE_P256DH_2, auth: SAMPLE_AUTH_2 },
        },
      }),
    });
    assert.equal(updatedB.status, 200);
    assert.equal(state.subscriptions.length, 1);
    assert.equal(state.subscriptions[0].p256dh, SAMPLE_P256DH_2);
    assert.equal(state.subscriptions[0].auth, SAMPLE_AUTH_2);
  });
});

test('5: Enforces 10-device limit per user cleanly including under concurrent requests without acquire_user_account_lock', async () => {
  const { pool, state } = createMockPushPool();
  const actors = makeActors();
  const pushMounted = createPushRouterWithLimiters({
    pool,
    authMiddleware: createAuthHeaderMiddleware(actors),
    getVapidPublicKey: () => 'BEl6TestPublicKeyValue',
    rateLimits: { subscribeMax: 50 },
  });
  const app = createApiApp({
    pool,
    authMiddleware: createAuthHeaderMiddleware(actors),
    pushRouter: pushMounted.router,
  });

  await withServer(app, async (baseUrl) => {
    for (let i = 1; i <= 9; i += 1) {
      const r = await fetch(`${baseUrl}/api/push/subscribe`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-test-actor': 'userA' },
        body: JSON.stringify({ subscription: createTestSubscription(i) }),
      });
      assert.equal(r.status, 201);
    }

    // Two concurrent requests racing for the 10th slot -> exactly 1 succeeds, 1 hits DEVICE_LIMIT_REACHED
    const [r10, r11] = await Promise.all([
      fetch(`${baseUrl}/api/push/subscribe`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-test-actor': 'userA' },
        body: JSON.stringify({ subscription: createTestSubscription(10) }),
      }),
      fetch(`${baseUrl}/api/push/subscribe`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-test-actor': 'userA' },
        body: JSON.stringify({ subscription: createTestSubscription(11) }),
      }),
    ]);

    const statuses = [r10.status, r11.status].sort((a, b) => a - b);
    assert.deepEqual(statuses, [201, 409]);
    assert.equal(state.subscriptions.length, MAX_PUSH_DEVICES_PER_USER);
    assert.equal(state.acquireUserAccountLockCalls, 0);
  });
});

test('6: Enforces rate limits across GET /public-key, POST /subscribe, and DELETE /subscribe', async () => {
  const { pool } = createMockPushPool();
  const actors = makeActors();
  const pushMounted = createPushRouterWithLimiters({
    pool,
    authMiddleware: createAuthHeaderMiddleware(actors),
    getVapidPublicKey: () => 'BEl6TestPublicKeyValue',
    rateLimits: { publicKeyMax: 2, subscribeMax: 2, unsubscribeMax: 2 },
  });
  const app = createApiApp({
    pool,
    authMiddleware: createAuthHeaderMiddleware(actors),
    pushRouter: pushMounted.router,
  });

  await withServer(app, async (baseUrl) => {
    // Public key rate limit
    assert.equal((await fetch(`${baseUrl}/api/push/public-key`, { headers: { 'x-test-actor': 'userA' } })).status, 200);
    assert.equal((await fetch(`${baseUrl}/api/push/public-key`, { headers: { 'x-test-actor': 'userA' } })).status, 200);
    assert.equal((await fetch(`${baseUrl}/api/push/public-key`, { headers: { 'x-test-actor': 'userA' } })).status, 429);

    // Subscribe rate limit
    for (let i = 0; i < 2; i += 1) {
      const r = await fetch(`${baseUrl}/api/push/subscribe`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-test-actor': 'userB' },
        body: JSON.stringify({ subscription: createTestSubscription(30 + i) }),
      });
      assert.equal(r.status, 201);
    }
    const rateLimitedSub = await fetch(`${baseUrl}/api/push/subscribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-actor': 'userB' },
      body: JSON.stringify({ subscription: createTestSubscription(35) }),
    });
    assert.equal(rateLimitedSub.status, 429);

    // Unsubscribe rate limit
    for (let i = 0; i < 2; i += 1) {
      const okDel = await fetch(`${baseUrl}/api/push/subscribe`, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json', 'x-test-actor': 'admin' },
        body: JSON.stringify({ endpoint: createTestSubscription(99).endpoint }),
      });
      assert.equal(okDel.status, 200);
    }
    const blockedDel = await fetch(`${baseUrl}/api/push/subscribe`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json', 'x-test-actor': 'admin' },
      body: JSON.stringify({ endpoint: createTestSubscription(99).endpoint }),
    });
    assert.equal(blockedDel.status, 429);
  });
});

test('7: Rejects invalid or unsafe push subscription endpoints and keys with 400', async () => {
  const { pool } = createMockPushPool();
  const actors = makeActors();
  const pushMounted = createPushRouterWithLimiters({
    pool,
    authMiddleware: createAuthHeaderMiddleware(actors),
    getVapidPublicKey: () => 'BEl6TestPublicKeyValue',
    rateLimits: { subscribeMax: 20 },
  });
  const app = createApiApp({
    pool,
    authMiddleware: createAuthHeaderMiddleware(actors),
    pushRouter: pushMounted.router,
  });

  await withServer(app, async (baseUrl) => {
    for (const invalidBody of [
      { subscription: { endpoint: 'http://push.example.com/1', keys: { p256dh: SAMPLE_P256DH, auth: SAMPLE_AUTH } } },
      { subscription: { endpoint: 'https://localhost/push/1', keys: { p256dh: SAMPLE_P256DH, auth: SAMPLE_AUTH } } },
      { subscription: { endpoint: 'https://127.0.0.1/push/1', keys: { p256dh: SAMPLE_P256DH, auth: SAMPLE_AUTH } } },
      { subscription: { endpoint: 'https://10.0.0.2/push/1', keys: { p256dh: SAMPLE_P256DH, auth: SAMPLE_AUTH } } },
      { subscription: { endpoint: 'https://fcm.googleapis.com/fcm/send/bad', keys: { p256dh: 'short', auth: 'short' } } },
    ]) {
      const badRes = await fetch(`${baseUrl}/api/push/subscribe`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-test-actor': 'userB' },
        body: JSON.stringify(invalidBody),
      });
      assert.equal(badRes.status, 400);
    }
  });
});

test('8 & 9: sendPushToUser updates last_success_at, deletes 404/410 subscriptions, continues remaining devices, and logs safely', async () => {
  const { pool, state } = createMockPushPool();
  const SECRET_ENDPOINT_1 = 'https://fcm.googleapis.com/fcm/send/secret-endpoint-gone-410';
  const SECRET_ENDPOINT_2 = 'https://fcm.googleapis.com/fcm/send/secret-endpoint-notfound-404';
  const SECRET_ENDPOINT_3 = 'https://fcm.googleapis.com/fcm/send/secret-endpoint-error-500';
  const SECRET_ENDPOINT_4 = 'https://fcm.googleapis.com/fcm/send/secret-endpoint-healthy-201';
  const TEST_PRIVATE_KEY = 'TEST_PRIVATE_VAPID_SECRET_DO_NOT_LOG';

  state.subscriptions.push(
    {
      id: 'sub-410',
      user_id: USER_A_ID,
      endpoint: SECRET_ENDPOINT_1,
      p256dh: SAMPLE_P256DH,
      auth: SAMPLE_AUTH,
      user_agent_summary: 'Chrome',
      created_at: '2026-12-01T00:00:00.000Z',
      last_success_at: null,
    },
    {
      id: 'sub-404',
      user_id: USER_A_ID,
      endpoint: SECRET_ENDPOINT_2,
      p256dh: SAMPLE_P256DH,
      auth: SAMPLE_AUTH,
      user_agent_summary: 'Firefox',
      created_at: '2026-12-01T00:00:00.000Z',
      last_success_at: null,
    },
    {
      id: 'sub-500',
      user_id: USER_A_ID,
      endpoint: SECRET_ENDPOINT_3,
      p256dh: SAMPLE_P256DH,
      auth: SAMPLE_AUTH,
      user_agent_summary: 'Edge',
      created_at: '2026-12-01T00:00:00.000Z',
      last_success_at: null,
    },
    {
      id: 'sub-ok',
      user_id: USER_A_ID,
      endpoint: SECRET_ENDPOINT_4,
      p256dh: SAMPLE_P256DH,
      auth: SAMPLE_AUTH,
      user_agent_summary: 'Safari',
      created_at: '2026-12-01T00:00:00.000Z',
      last_success_at: null,
    }
  );

  const warnedLogs: string[] = [];
  const origWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    warnedLogs.push(args.map((a) => JSON.stringify(a)).join(' '));
  };

  try {
    const stats = await sendPushToUser(
      USER_A_ID,
      {
        title: 'Deposit Credited',
        body: 'Your deposit was credited.',
        url: '/wallet',
      },
      {
        pool,
        vapidConfig: {
          publicKey: 'BEl6TestPublicKeyValue',
          privateKey: TEST_PRIVATE_KEY,
          subject: 'mailto:support@zoomex.example',
        },
        sendNotificationFn: async (sub) => {
          if (sub.endpoint === SECRET_ENDPOINT_1) {
            throw Object.assign(new Error('Gone'), { statusCode: 410 });
          }
          if (sub.endpoint === SECRET_ENDPOINT_2) {
            throw Object.assign(new Error('Not Found'), { statusCode: 404 });
          }
          if (sub.endpoint === SECRET_ENDPOINT_3) {
            throw Object.assign(new Error('Upstream Error'), { statusCode: 500 });
          }
          return { statusCode: 201 };
        },
      }
    );

    assert.equal(stats.sent, 1);
    assert.equal(stats.deleted, 2);
    assert.equal(stats.failed, 1);

    const remainingIds = state.subscriptions.map((s) => s.id).sort();
    assert.deepEqual(remainingIds, ['sub-500', 'sub-ok']);
    const healthy = state.subscriptions.find((s) => s.id === 'sub-ok');
    assert.ok(healthy?.last_success_at, 'Healthy device must get last_success_at updated');

    const logText = warnedLogs.join('\n');
    assert.doesNotMatch(logText, new RegExp(TEST_PRIVATE_KEY));
    assert.doesNotMatch(logText, new RegExp(SAMPLE_P256DH));
    assert.doesNotMatch(logText, new RegExp(SAMPLE_AUTH));
    assert.doesNotMatch(logText, /secret-endpoint-/);
  } finally {
    console.warn = origWarn;
  }
});

test('10 & 11: Push runs strictly post-commit (0 pushes on rollback) and push failures never break core endpoints', async () => {
  const pushCalls: Array<{ userId: string; payload: PushNotificationPayload; commitSeenBeforePush: boolean }> = [];

  // 11a: Failed commit / rollback -> zero pushes dispatched
  const failingSetup = createMockPushPool({ failCommit: true });
  const failingApp = createApiApp({
    pool: failingSetup.pool,
    authMiddleware: createAuthHeaderMiddleware(makeActors()),
    sendPushFn: async (userId, payload) => {
      pushCalls.push({ userId, payload, commitSeenBeforePush: false });
      return { sent: 1, deleted: 0, failed: 0 };
    },
  });

  await withServer(failingApp, async (baseUrl) => {
    const res = await fetch(`${baseUrl}/api/deposits/address-requests`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-actor': 'userA' },
      body: JSON.stringify({ assetSymbol: 'USDT', networkCode: 'TRC-20' }),
    });
    assert.equal(res.status, 500);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(pushCalls.length, 0);
  });

  // 11b & 10: Committed tx triggers push strictly AFTER COMMIT, and push rejection never breaks HTTP 201 response
  const okSetup = createMockPushPool({ failCommit: false });
  const okApp = createApiApp({
    pool: okSetup.pool,
    authMiddleware: createAuthHeaderMiddleware(makeActors()),
    sendPushFn: async (userId, payload) => {
      pushCalls.push({
        userId,
        payload,
        commitSeenBeforePush: okSetup.state.txTimeline.includes('COMMIT'),
      });
      throw new Error('PUSH_TRANSPORT_DOWN');
    },
  });

  await withServer(okApp, async (baseUrl) => {
    const res = await fetch(`${baseUrl}/api/deposits/address-requests`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-actor': 'userA' },
      body: JSON.stringify({ assetSymbol: 'USDT', networkCode: 'TRC-20' }),
    });
    assert.equal(res.status, 201);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(pushCalls.length, 1);
    assert.equal(pushCalls[0].userId, ADMIN_ID);
    assert.equal(pushCalls[0].commitSeenBeforePush, true);
  });
});

test('11c: Auth email/login routes never trigger push notifications', async () => {
  const { pool } = createMockPushPool();
  const pushCalls: PushNotificationPayload[] = [];
  const app = createApiApp({
    pool,
    sendPushFn: async (_userId, payload) => {
      pushCalls.push(payload);
      return { sent: 1, deleted: 0, failed: 0 };
    },
    authRouterOptions: {
      pool,
      authService: {
        isBackendReady: () => true,
        lookupEmailByPhone: async () => null,
      },
    },
  });

  await withServer(app, async (baseUrl) => {
    const res = await fetch(`${baseUrl}/api/auth/recover`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier: 'unknown@example.com' }),
    });
    assert.equal(res.status, 200);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(pushCalls.length, 0);
  });
});

test('12: validatePushNotificationUrl restricts click targets to Zoomex routes/origins and falls back safely', () => {
  assert.equal(validatePushNotificationUrl('/wallet'), '/wallet');
  assert.equal(validatePushNotificationUrl('/notifications?tab=unread'), '/notifications?tab=unread');
  assert.equal(validatePushNotificationUrl('/transactions'), '/transactions');
  assert.equal(validatePushNotificationUrl('https://evil.example.com/phish'), '/notifications');
  assert.equal(validatePushNotificationUrl('//evil.example.com/phish'), '/notifications');
  assert.equal(validatePushNotificationUrl('javascript:alert(1)'), '/notifications');
  assert.equal(validatePushNotificationUrl('/unknown-external-path'), '/notifications');
});
