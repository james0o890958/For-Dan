import crypto from 'node:crypto';
import type { Request } from 'express';
import type { PoolClient } from 'pg';

export type PaymentIdempotencyScope =
  | 'admin_adjustment'
  | 'admin_inventory_adjust'
  | 'treasury_funding_create'
  | 'treasury_funding_decision'
  | 'approval_request_create'
  | 'approval_request_decision'
  | 'deposit_submit'
  | 'deposit_confirm_finality'
  | 'deposit_review'
  | 'withdrawal_submit'
  | 'withdrawal_cancel'
  | 'withdrawal_review'
  | 'withdrawal_refund'
  | 'trading_execute'
  | 'purchase_order_create'
  | 'purchase_order_payment'
  | 'purchase_order_cancel'
  | 'purchase_order_review'
  | 'purchase_order_fulfil'
  | 'referral_decision';

export interface ExtractIdempotencyResult {
  ok: true;
  key: string;
}

export interface ExtractIdempotencyError {
  ok: false;
  status: number;
  code: 'VALIDATION_ERROR' | 'CONFLICT';
  message: string;
}

export function extractIdempotencyKey(
  req: Request,
  options?: { required?: boolean; minLength?: number; maxLength?: number }
): ExtractIdempotencyResult | ExtractIdempotencyError | null {
  const required = options?.required ?? true;
  const minLength = options?.minLength ?? 4;
  const maxLength = options?.maxLength ?? 128;

  const headerRaw = typeof req.header === 'function' ? req.header('idempotency-key') : undefined;
  const bodyRaw =
    req.body && typeof req.body === 'object' && 'idempotencyKey' in req.body
      ? (req.body as Record<string, unknown>).idempotencyKey
      : undefined;

  const headerKey = typeof headerRaw === 'string' ? headerRaw.trim() : '';
  const bodyKey = typeof bodyRaw === 'string' ? bodyRaw.trim() : '';

  if (headerKey && bodyKey && headerKey !== bodyKey) {
    return {
      ok: false,
      status: 409,
      code: 'CONFLICT',
      message: 'Idempotency-Key header does not match body idempotencyKey.',
    };
  }

  const key = headerKey || bodyKey;
  if (!key) {
    if (!required) return null;
    return {
      ok: false,
      status: 400,
      code: 'VALIDATION_ERROR',
      message: `idempotencyKey (min ${minLength} chars) is required for this financial operation.`,
    };
  }

  if (key.length < minLength || key.length > maxLength || /[\u0000-\u001F\u007F]/.test(key)) {
    return {
      ok: false,
      status: 400,
      code: 'VALIDATION_ERROR',
      message: `idempotencyKey must be between ${minLength} and ${maxLength} printable characters.`,
    };
  }

  return { ok: true, key };
}

function canonicalizeValue(value: unknown): unknown {
  if (value === undefined) return null;
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : String(value);
  }
  if (typeof value === 'bigint') {
    return value.toString();
  }
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeValue(item));
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (typeof value === 'object') {
    const sorted: Record<string, unknown> = {};
    const keys = Object.keys(value as Record<string, unknown>).sort();
    for (const k of keys) {
      const val = (value as Record<string, unknown>)[k];
      if (val !== undefined) {
        sorted[k] = canonicalizeValue(val);
      }
    }
    return sorted;
  }
  return String(value);
}

export function computeIdempotencyHash(
  scope: PaymentIdempotencyScope,
  actorId: string,
  payload: unknown
): string {
  const canonical = JSON.stringify({
    scope,
    actorId,
    payload: canonicalizeValue(payload),
  });
  return crypto.createHash('sha256').update(canonical).digest('hex');
}

function attachReplayFlag(body: Record<string, unknown>): Record<string, unknown> {
  const next: Record<string, unknown> = {
    ...body,
    idempotentReplay: true,
  };
  if (body.data && typeof body.data === 'object' && !Array.isArray(body.data)) {
    next.data = {
      ...(body.data as Record<string, unknown>),
      idempotentReplay: true,
    };
  }
  return next;
}

export type IdempotentExecutionOutcome<T extends { status: number }> =
  | {
      kind: 'replay';
      status: number;
      body: Record<string, unknown>;
    }
  | {
      kind: 'conflict';
      status: 409;
      code: 'CONFLICT';
      message: string;
    }
  | {
      kind: 'fresh';
      result: T;
    };

export async function executeWithIdempotency<
  T extends { status: number; responseBody?: Record<string, unknown> },
>(params: {
  client: PoolClient;
  scope: PaymentIdempotencyScope;
  actorId: string;
  idempotencyKey: string;
  payload: unknown;
  conflictMessage?: string;
  run: () => Promise<T>;
}): Promise<IdempotentExecutionOutcome<T>> {
  const { client, scope, actorId, idempotencyKey, payload, conflictMessage, run } = params;
  const requestHash = computeIdempotencyHash(scope, actorId, payload);

  await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [
    `idem:${scope}:${idempotencyKey}`,
  ]);

  const existingRes = await client.query<{
    actor_id: string;
    request_hash: string;
    response_status: number;
    response_body: Record<string, unknown>;
  }>(
    `SELECT actor_id, request_hash, response_status, response_body
     FROM public.payment_idempotency_records
     WHERE scope = $1 AND idempotency_key = $2
     LIMIT 1`,
    [scope, idempotencyKey]
  );

  if (existingRes.rows.length > 0) {
    const existing = existingRes.rows[0];
    if (String(existing.actor_id) !== actorId) {
      return {
        kind: 'conflict',
        status: 409,
        code: 'CONFLICT',
        message: conflictMessage ?? 'Idempotency key belongs to another account.',
      };
    }
    if (String(existing.request_hash) !== requestHash) {
      return {
        kind: 'conflict',
        status: 409,
        code: 'CONFLICT',
        message:
          conflictMessage ??
          'Idempotency key was already used with different request parameters.',
      };
    }
    const storedBody =
      existing.response_body && typeof existing.response_body === 'object'
        ? existing.response_body
        : { ok: true };
    return {
      kind: 'replay',
      status: 200,
      body: attachReplayFlag(storedBody),
    };
  }

  const result = await run();

  if (result.status >= 200 && result.status < 300 && result.responseBody) {
    await client.query(
      `INSERT INTO public.payment_idempotency_records (
         scope, actor_id, idempotency_key, request_hash, response_status, response_body
       ) VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
      [
        scope,
        actorId,
        idempotencyKey,
        requestHash,
        result.status,
        JSON.stringify(result.responseBody),
      ]
    );
  }

  return { kind: 'fresh', result };
}
