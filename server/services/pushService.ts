import crypto from 'node:crypto';
import { sendNotification } from 'web-push';
import type { Pool } from 'pg';
import { getEnvConfig } from '../config';
import { getDbPool } from '../db';
import { getHostDomainConfigFromEnv } from '../hostname';

export interface PushNotificationPayload {
  title: string;
  body: string;
  url?: string;
}

export interface ServerVapidConfig {
  publicKey: string;
  privateKey: string;
  subject: string;
}

export interface PushSendStats {
  sent: number;
  deleted: number;
  failed: number;
  skipped?: 'vapid_not_configured' | 'db_not_configured' | 'no_subscriptions';
}

export type PushTransportSendFn = (
  subscription: {
    endpoint: string;
    keys: {
      p256dh: string;
      auth: string;
    };
  },
  payload: string,
  options: {
    vapidDetails: {
      subject: string;
      publicKey: string;
      privateKey: string;
    };
    TTL?: number;
    timeout?: number;
  }
) => Promise<unknown>;

export type SendPushToUserFn = (
  userId: string,
  payload: PushNotificationPayload
) => Promise<PushSendStats>;

const ALLOWED_INTERNAL_PREFIXES = [
  '/notifications',
  '/wallet',
  '/wallets',
  '/deposit',
  '/withdraw',
  '/transactions',
  '/trade',
  '/markets',
  '/portfolio',
  '/kyc',
  '/referrals',
  '/settings',
  '/overview',
  '/dashboard',
  '/admin',
] as const;

const DEFAULT_PUSH_URL = '/notifications';

function isAllowedAppPath(pathname: string): boolean {
  if (!pathname.startsWith('/') || pathname.startsWith('//')) return false;
  return ALLOWED_INTERNAL_PREFIXES.some(
    (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`)
  );
}

/**
 * Validates and constrains push notification click URLs strictly to permitted
 * internal Zoomex routes or configured Zoomex origins.
 */
export function validatePushNotificationUrl(rawUrl?: string | null): string {
  if (typeof rawUrl !== 'string') return DEFAULT_PUSH_URL;
  const trimmed = rawUrl.trim();
  if (!trimmed || /[\r\n\0\\]/.test(trimmed)) return DEFAULT_PUSH_URL;

  if (trimmed.startsWith('/')) {
    if (trimmed.startsWith('//')) return DEFAULT_PUSH_URL;
    try {
      const parsed = new URL(trimmed, 'https://zoomex.local');
      if (parsed.origin !== 'https://zoomex.local') return DEFAULT_PUSH_URL;
      if (!isAllowedAppPath(parsed.pathname)) return DEFAULT_PUSH_URL;
      return `${parsed.pathname}${parsed.search}${parsed.hash}`;
    } catch {
      return DEFAULT_PUSH_URL;
    }
  }

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return DEFAULT_PUSH_URL;
    }

    const env = getEnvConfig();
    const hostConfig = getHostDomainConfigFromEnv();
    const allowedOrigins = new Set<string>([
      hostConfig.mainOrigin.toLowerCase(),
      hostConfig.adminOrigin.toLowerCase(),
    ]);
    if (env.appUrl) {
      allowedOrigins.add(env.appUrl.toLowerCase());
    }

    if (!allowedOrigins.has(parsed.origin.toLowerCase())) {
      return DEFAULT_PUSH_URL;
    }
    if (!isAllowedAppPath(parsed.pathname)) {
      return DEFAULT_PUSH_URL;
    }
    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return DEFAULT_PUSH_URL;
  }
}

export function isValidVapidSubject(subject: string | null | undefined): boolean {
  if (!subject) return false;
  const trimmed = subject.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('mailto:')) {
    return /^mailto:[^\s@]+@[^\s@]+\.[^\s@]+$/i.test(trimmed);
  }
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export function isValidVapidPublicKey(rawKey: unknown): boolean {
  if (typeof rawKey !== 'string') return false;
  const trimmed = rawKey.trim();
  if (!trimmed || /[\r\n\0\s]/.test(trimmed)) return false;
  if (!/^[A-Za-z0-9_-]+=*$/.test(trimmed)) return false;

  try {
    const padding = '='.repeat((4 - (trimmed.length % 4)) % 4);
    const base64 = (trimmed + padding).replace(/-/g, '+').replace(/_/g, '/');
    let bytes: Uint8Array;
    if (typeof Buffer !== 'undefined') {
      bytes = new Uint8Array(Buffer.from(base64, 'base64'));
    } else if (typeof atob === 'function') {
      const binary = atob(base64);
      bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i);
      }
    } else {
      return false;
    }

    if (bytes.length !== 65 || bytes[0] !== 0x04) {
      return false;
    }

    // Cryptographic curve point validation for P-256 (secp256r1)
    if (typeof crypto !== 'undefined' && typeof crypto.createPublicKey === 'function') {
      try {
        const pubKeyObj = crypto.createPublicKey({
          key: Buffer.concat([
            Buffer.from([
              0x30, 0x59, 0x30, 0x13, 0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d,
              0x02, 0x01, 0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01,
              0x07, 0x03, 0x42, 0x00,
            ]),
            Buffer.from(bytes),
          ]),
          format: 'der',
          type: 'spki',
        });
        if (
          pubKeyObj.asymmetricKeyType !== 'ec' ||
          !['prime256v1', 'secp256r1'].includes(
            (pubKeyObj.asymmetricKeyDetails as { namedCurve?: string })?.namedCurve ?? ''
          )
        ) {
          return false;
        }
      } catch {
        return false;
      }
    }

    return true;
  } catch {
    return false;
  }
}

export function getServerVapidConfig(): ServerVapidConfig | null {
  const env = getEnvConfig();
  if (
    !env.vapidPublicKey ||
    !env.vapidPrivateKey ||
    !isValidVapidPublicKey(env.vapidPublicKey) ||
    !isValidVapidSubject(env.vapidSubject)
  ) {
    return null;
  }

  // Securely verify that vapidPublicKey matches vapidPrivateKey
  try {
    const pvtBytes = Buffer.from(
      (env.vapidPrivateKey + '='.repeat((4 - (env.vapidPrivateKey.length % 4)) % 4))
        .replace(/-/g, '+')
        .replace(/_/g, '/'),
      'base64'
    );
    const pvtKeyObj = crypto.createPrivateKey({
      key: pvtBytes,
      format: 'der',
      type: 'pkcs8',
    });
    const derivedPubKeyObj = crypto.createPublicKey(pvtKeyObj);
    const derivedPubKeyDer = derivedPubKeyObj.export({ format: 'der', type: 'spki' });
    const derivedRaw = derivedPubKeyDer.subarray(derivedPubKeyDer.length - 65);
    const configuredRaw = Buffer.from(
      (env.vapidPublicKey + '='.repeat((4 - (env.vapidPublicKey.length % 4)) % 4))
        .replace(/-/g, '+')
        .replace(/_/g, '/'),
      'base64'
    );
    if (!derivedRaw.equals(configuredRaw)) {
      console.warn('VAPID public key does not match private key.');
      return null;
    }
  } catch {
    return null;
  }

  return {
    publicKey: env.vapidPublicKey,
    privateKey: env.vapidPrivateKey,
    subject: env.vapidSubject!,
  };
}

function sanitizePushText(value: unknown, fallback: string, maxLength: number): string {
  if (typeof value !== 'string') return fallback;
  const cleaned = value.replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
  if (!cleaned) return fallback;
  return cleaned.length > maxLength ? `${cleaned.slice(0, maxLength - 1)}…` : cleaned;
}

const defaultSendNotification: PushTransportSendFn = (subscription, payload, options) =>
  sendNotification(subscription, payload, options);

export async function sendPushToUser(
  userId: string,
  input: PushNotificationPayload,
  deps?: {
    pool?: Pool | null;
    sendNotificationFn?: PushTransportSendFn;
    vapidConfig?: ServerVapidConfig | null;
  }
): Promise<PushSendStats> {
  const stats: PushSendStats = { sent: 0, deleted: 0, failed: 0 };

  try {
    if (!userId || typeof userId !== 'string') {
      return stats;
    }

    const vapidConfig =
      deps?.vapidConfig !== undefined ? deps.vapidConfig : getServerVapidConfig();
    if (!vapidConfig) {
      return { ...stats, skipped: 'vapid_not_configured' };
    }

    const pool = deps?.pool !== undefined ? deps.pool : getDbPool();
    if (!pool) {
      return { ...stats, skipped: 'db_not_configured' };
    }

    const subRes = await pool.query<{
      id: string;
      endpoint: string;
      p256dh: string;
      auth: string;
    }>(
      `SELECT id, endpoint, p256dh, auth
       FROM public.push_subscriptions
       WHERE user_id = $1
       ORDER BY created_at DESC`,
      [userId]
    );

    if (subRes.rows.length === 0) {
      return { ...stats, skipped: 'no_subscriptions' };
    }

    const serializedPayload = JSON.stringify({
      title: sanitizePushText(input.title, 'Zoomex Notification', 100),
      body: sanitizePushText(input.body, 'You have a new account update.', 180),
      url: validatePushNotificationUrl(input.url),
    });

    const sendFn = deps?.sendNotificationFn ?? defaultSendNotification;

    await Promise.allSettled(
      subRes.rows.map(async (row) => {
        try {
          await sendFn(
            {
              endpoint: row.endpoint,
              keys: {
                p256dh: row.p256dh,
                auth: row.auth,
              },
            },
            serializedPayload,
            {
              vapidDetails: {
                subject: vapidConfig.subject,
                publicKey: vapidConfig.publicKey,
                privateKey: vapidConfig.privateKey,
              },
              TTL: 3600,
              timeout: 8000,
            }
          );

          stats.sent += 1;
          try {
            await pool.query(
              `UPDATE public.push_subscriptions
               SET last_success_at = NOW()
               WHERE id = $1 AND user_id = $2`,
              [row.id, userId]
            );
          } catch (tsErr) {
            console.warn('Failed to update push subscription timestamp:', {
              subscriptionId: row.id,
              reason: tsErr instanceof Error ? tsErr.message : 'database_error',
            });
          }
        } catch (err) {
          const statusCode =
            err && typeof err === 'object' && 'statusCode' in err
              ? Number((err as { statusCode?: unknown }).statusCode)
              : null;

          if (statusCode === 404 || statusCode === 410) {
            stats.deleted += 1;
            try {
              await pool.query(
                `DELETE FROM public.push_subscriptions
                 WHERE id = $1 AND user_id = $2`,
                [row.id, userId]
              );
            } catch (delErr) {
              console.warn('Failed to delete expired push subscription:', {
                subscriptionId: row.id,
                statusCode,
                reason: delErr instanceof Error ? delErr.message : 'database_error',
              });
            }
            return;
          }

          stats.failed += 1;
          // Log only safe diagnostics; never log VAPID keys, auth secrets, p256dh, or endpoint URLs.
          console.warn('Web Push delivery error:', {
            userId,
            subscriptionId: row.id,
            statusCode: Number.isFinite(statusCode) ? statusCode : null,
            reason: err instanceof Error ? err.message : 'delivery_failed',
          });
        }
      })
    );

    return stats;
  } catch (err) {
    console.warn('Web Push dispatch error:', {
      userId,
      reason: err instanceof Error ? err.message : 'unexpected_error',
    });
    return stats;
  }
}

export function dispatchPushPostCommit(
  userId: string,
  payload: PushNotificationPayload,
  sendPushFn?: SendPushToUserFn
): void {
  const sender = sendPushFn ?? ((uid, msg) => sendPushToUser(uid, msg));
  void Promise.resolve()
    .then(() => sender(userId, payload))
    .catch((err) => {
      console.warn('Isolated post-commit push failure:', {
        userId,
        reason: err instanceof Error ? err.message : 'unknown_error',
      });
    });
}
