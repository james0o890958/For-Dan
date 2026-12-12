import crypto from 'node:crypto';
import net from 'node:net';
import { Router, type Request, type RequestHandler } from 'express';
import type { Pool, PoolClient } from 'pg';
import { withTransaction } from '../db';
import { requireAuth } from '../middleware/auth';
import {
  asyncHandler,
  createRateLimiter,
  getClientRateLimitIp,
  type RateLimiterInstance,
} from '../middleware/security';
import { getServerVapidConfig } from '../services/pushService';

export const MAX_PUSH_DEVICES_PER_USER = 10;

export const PUSH_RATE_LIMITS = {
  windowMs: 15 * 60 * 1000,
  publicKeyMax: 30,
  subscribeMax: 15,
  unsubscribeMax: 20,
} as const;

export interface PushRouterOptions {
  pool?: Pool;
  authMiddleware?: RequestHandler;
  getVapidPublicKey?: () => string | null;
  rateLimits?: {
    windowMs?: number;
    maxBuckets?: number;
    publicKeyMax?: number;
    subscribeMax?: number;
    unsubscribeMax?: number;
    now?: () => number;
  };
}

export interface PushRouterWithLimiters {
  router: Router;
  limiters: {
    publicKey: RateLimiterInstance;
    subscribe: RateLimiterInstance;
    unsubscribe: RateLimiterInstance;
  };
}

const BASE64URL_REGEX = /^[A-Za-z0-9_-]+=*$/;

function isBlockedPushHost(hostname: string): boolean {
  const lower = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!lower) return true;
  if (lower === 'localhost' || lower.endsWith('.localhost') || lower.endsWith('.local')) {
    return true;
  }

  const ipVersion = net.isIP(lower);
  if (ipVersion === 4) {
    const octets = lower.split('.').map((n) => Number.parseInt(n, 10));
    if (octets.length !== 4 || octets.some((n) => Number.isNaN(n))) return true;
    const [a, b] = octets;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }
  if (ipVersion === 6) {
    if (lower === '::1' || lower === '::' || lower.startsWith('fc') || lower.startsWith('fd') || lower.startsWith('fe80:')) {
      return true;
    }
    return false;
  }

  return false;
}

export function validatePushEndpoint(rawEndpoint: unknown): { ok: true; endpoint: string } | { ok: false; message: string } {
  if (typeof rawEndpoint !== 'string') {
    return { ok: false, message: 'A valid push subscription endpoint URL is required.' };
  }
  const trimmed = rawEndpoint.trim();
  if (!trimmed || trimmed.length > 2048 || /[\r\n\0\s]/.test(trimmed)) {
    return { ok: false, message: 'Push subscription endpoint format is invalid.' };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, message: 'Push subscription endpoint must be a valid URL.' };
  }

  if (parsed.protocol !== 'https:') {
    return { ok: false, message: 'Push subscription endpoint must use HTTPS.' };
  }

  if (isBlockedPushHost(parsed.hostname)) {
    return { ok: false, message: 'Push subscription endpoint host is not permitted.' };
  }

  return { ok: true, endpoint: parsed.toString() };
}

function decodeBase64UrlByteLength(raw: string): number | null {
  if (!BASE64URL_REGEX.test(raw)) return null;
  try {
    const normalized = raw.replace(/-/g, '+').replace(/_/g, '/');
    const padLength = (4 - (normalized.length % 4)) % 4;
    const buf = Buffer.from(`${normalized}${'='.repeat(padLength)}`, 'base64');
    return buf.length;
  } catch {
    return null;
  }
}

export function validatePushSubscriptionInput(body: unknown):
  | {
      ok: true;
      endpoint: string;
      p256dh: string;
      auth: string;
    }
  | { ok: false; message: string } {
  if (!body || typeof body !== 'object') {
    return { ok: false, message: 'Push subscription payload is required.' };
  }

  const candidate =
    'subscription' in body && body.subscription && typeof body.subscription === 'object'
      ? (body.subscription as Record<string, unknown>)
      : (body as Record<string, unknown>);

  const endpointCheck = validatePushEndpoint(candidate.endpoint);
  if (!endpointCheck.ok) {
    return endpointCheck;
  }

  const keys =
    candidate.keys && typeof candidate.keys === 'object'
      ? (candidate.keys as Record<string, unknown>)
      : null;

  if (!keys) {
    return { ok: false, message: 'Push subscription encryption keys are required.' };
  }

  const p256dh = typeof keys.p256dh === 'string' ? keys.p256dh.trim() : '';
  const auth = typeof keys.auth === 'string' ? keys.auth.trim() : '';

  const p256dhBytes = p256dh ? decodeBase64UrlByteLength(p256dh) : null;
  if (p256dhBytes === null || p256dhBytes < 32 || p256dhBytes > 128) {
    return { ok: false, message: 'Push subscription p256dh key is invalid.' };
  }

  const authBytes = auth ? decodeBase64UrlByteLength(auth) : null;
  if (authBytes === null || authBytes < 12 || authBytes > 64) {
    return { ok: false, message: 'Push subscription auth secret is invalid.' };
  }

  return {
    ok: true,
    endpoint: endpointCheck.endpoint,
    p256dh,
    auth,
  };
}

function summarizeUserAgent(req: Request): string | null {
  const ua = req.header('user-agent');
  if (!ua || typeof ua !== 'string') return null;
  const cleaned = ua.replace(/[\r\n\t]+/g, ' ').trim();
  if (!cleaned) return null;
  return cleaned.slice(0, 120);
}

function extractActorOrIpKeys(req: Request): string[] {
  const keys = [`ip:${getClientRateLimitIp(req)}`];
  if (req.auth?.userId) {
    keys.push(`uid:${req.auth.userId}`);
  }
  return keys;
}

export function createPushRouterWithLimiters(options?: PushRouterOptions): PushRouterWithLimiters {
  const router = Router();
  const auth = options?.authMiddleware ?? requireAuth;
  const windowMs = options?.rateLimits?.windowMs ?? PUSH_RATE_LIMITS.windowMs;
  const maxBuckets = options?.rateLimits?.maxBuckets;
  const now = options?.rateLimits?.now;

  const publicKeyLimiter = createRateLimiter({
    keyPrefix: 'push:public-key',
    windowMs,
    maxBuckets,
    maxRequests: options?.rateLimits?.publicKeyMax ?? PUSH_RATE_LIMITS.publicKeyMax,
    extractKeys: extractActorOrIpKeys,
    now,
  });

  const subscribeLimiter = createRateLimiter({
    keyPrefix: 'push:subscribe',
    windowMs,
    maxBuckets,
    maxRequests: options?.rateLimits?.subscribeMax ?? PUSH_RATE_LIMITS.subscribeMax,
    extractKeys: extractActorOrIpKeys,
    now,
  });

  const unsubscribeLimiter = createRateLimiter({
    keyPrefix: 'push:unsubscribe',
    windowMs,
    maxBuckets,
    maxRequests: options?.rateLimits?.unsubscribeMax ?? PUSH_RATE_LIMITS.unsubscribeMax,
    extractKeys: extractActorOrIpKeys,
    now,
  });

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
      try {
        await client.query('ROLLBACK');
      } catch {
        // Ignore rollback failure
      }
      throw err;
    } finally {
      client.release();
    }
  }

  router.get(
    '/push/public-key',
    auth,
    publicKeyLimiter.middleware,
    asyncHandler(async (_req, res) => {
      const publicKey =
        options?.getVapidPublicKey !== undefined
          ? options.getVapidPublicKey()
          : (getServerVapidConfig()?.publicKey ?? null);

      if (!publicKey) {
        res.status(503).json({
          ok: false,
          code: 'PUSH_NOT_CONFIGURED',
          message: 'Web Push notifications are not configured on the server.',
        });
        return;
      }

      res.json({
        ok: true,
        data: { publicKey },
      });
    })
  );

  router.post(
    '/push/subscribe',
    auth,
    subscribeLimiter.middleware,
    asyncHandler(async (req, res) => {
      const actor = req.auth!;
      const validated = validatePushSubscriptionInput(req.body);
      if (!validated.ok) {
        res.status(400).json({
          ok: false,
          code: 'VALIDATION_ERROR',
          message: validated.message,
        });
        return;
      }

      const userAgentSummary = summarizeUserAgent(req);

      const outcome = await runInTx(async (client) => {
        // Serialize concurrent push subscription mutations for the same user
        // without touching financial acquire_user_account_lock().
        await client.query('SELECT pg_advisory_xact_lock(747368, hashtext($1))', [actor.userId]);

        const existingRes = await client.query<{ id: string; user_id: string }>(
          `SELECT id, user_id
           FROM public.push_subscriptions
           WHERE endpoint = $1
           FOR UPDATE`,
          [validated.endpoint]
        );

        const existing = existingRes.rows[0];
        if (existing) {
          if (existing.user_id !== actor.userId) {
            return {
              status: 409,
              code: 'ENDPOINT_OWNED_BY_OTHER_USER',
              message: 'This push subscription endpoint is already registered to another account.',
            } as const;
          }

          await client.query(
            `UPDATE public.push_subscriptions
             SET p256dh = $1,
                 auth = $2,
                 user_agent_summary = $3
             WHERE id = $4 AND user_id = $5`,
            [validated.p256dh, validated.auth, userAgentSummary, existing.id, actor.userId]
          );

          const countRes = await client.query<{ cnt: number }>(
            `SELECT COUNT(*)::int AS cnt
             FROM public.push_subscriptions
             WHERE user_id = $1`,
            [actor.userId]
          );

          return {
            status: 200,
            id: existing.id,
            deviceCount: Number(countRes.rows[0]?.cnt ?? 1),
          } as const;
        }

        const countRes = await client.query<{ cnt: number }>(
          `SELECT COUNT(*)::int AS cnt
           FROM public.push_subscriptions
           WHERE user_id = $1`,
          [actor.userId]
        );
        const currentCount = Number(countRes.rows[0]?.cnt ?? 0);
        if (currentCount >= MAX_PUSH_DEVICES_PER_USER) {
          return {
            status: 409,
            code: 'DEVICE_LIMIT_REACHED',
            message: `Maximum of ${MAX_PUSH_DEVICES_PER_USER} registered notification devices reached for this account.`,
          } as const;
        }

        const subId = crypto.randomUUID();
        const insertRes = await client.query<{ id: string }>(
          `INSERT INTO public.push_subscriptions (
             id, user_id, endpoint, p256dh, auth, user_agent_summary
           ) VALUES ($1, $2, $3, $4, $5, $6)
           ON CONFLICT (endpoint) DO UPDATE
             SET p256dh = EXCLUDED.p256dh,
                 auth = EXCLUDED.auth,
                 user_agent_summary = EXCLUDED.user_agent_summary
             WHERE public.push_subscriptions.user_id = EXCLUDED.user_id
           RETURNING id`,
          [
            subId,
            actor.userId,
            validated.endpoint,
            validated.p256dh,
            validated.auth,
            userAgentSummary,
          ]
        );

        if (insertRes.rows.length === 0) {
          return {
            status: 409,
            code: 'ENDPOINT_OWNED_BY_OTHER_USER',
            message: 'This push subscription endpoint is already registered to another account.',
          } as const;
        }

        return {
          status: 201,
          id: String(insertRes.rows[0].id),
          deviceCount: currentCount + 1,
        } as const;
      });

      if ('code' in outcome) {
        res.status(outcome.status).json({
          ok: false,
          code: outcome.code,
          message: outcome.message,
        });
        return;
      }

      res.status(outcome.status).json({
        ok: true,
        data: {
          subscribed: true,
          id: outcome.id,
          deviceCount: outcome.deviceCount,
        },
      });
    })
  );

  router.delete(
    '/push/subscribe',
    auth,
    unsubscribeLimiter.middleware,
    asyncHandler(async (req, res) => {
      const actor = req.auth!;
      const endpointCheck = validatePushEndpoint(req.body?.endpoint);
      if (!endpointCheck.ok) {
        res.status(400).json({
          ok: false,
          code: 'VALIDATION_ERROR',
          message: endpointCheck.message,
        });
        return;
      }

      const removed = await runInTx(async (client) => {
        const delRes = await client.query<{ id: string }>(
          `DELETE FROM public.push_subscriptions
           WHERE endpoint = $1 AND user_id = $2
           RETURNING id`,
          [endpointCheck.endpoint, actor.userId]
        );
        return (delRes.rowCount ?? delRes.rows.length) > 0;
      });

      res.json({
        ok: true,
        data: { removed },
      });
    })
  );

  return {
    router,
    limiters: {
      publicKey: publicKeyLimiter,
      subscribe: subscribeLimiter,
      unsubscribe: unsubscribeLimiter,
    },
  };
}

export function createPushRouter(options?: PushRouterOptions): Router {
  return createPushRouterWithLimiters(options).router;
}

export default createPushRouter();
