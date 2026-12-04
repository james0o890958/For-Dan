import crypto from 'node:crypto';
import QRCode from 'qrcode';
import { getEnvConfig } from '../config';

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const TOTP_STEP_SECONDS = 30;
const TOTP_DIGITS = 6;
const TOTP_ALLOWED_WINDOW_STEPS = 1;

let ephemeralDevTotpKey: Buffer | null = null;

function resolveTotpAesKey(explicitKey?: string): Buffer {
  if (explicitKey) {
    return crypto.createHash('sha256').update(explicitKey, 'utf8').digest();
  }

  const { totpEncryptionKey, supabaseServiceRoleKey, isProduction } = getEnvConfig();
  if (totpEncryptionKey) {
    if (/^[0-9a-f]{64}$/i.test(totpEncryptionKey)) {
      return Buffer.from(totpEncryptionKey, 'hex');
    }
    return crypto.createHash('sha256').update(totpEncryptionKey, 'utf8').digest();
  }

  if (supabaseServiceRoleKey) {
    return Buffer.from(
      crypto.hkdfSync(
        'sha256',
        Buffer.from(supabaseServiceRoleKey, 'utf8'),
        Buffer.from('zoomex-totp-salt-v1', 'utf8'),
        Buffer.from('totp-secret-encryption-key', 'utf8'),
        32
      )
    );
  }

  if (isProduction) {
    throw new Error(
      'TOTP encryption key is unavailable in production. Configure TOTP_ENCRYPTION_KEY.'
    );
  }

  if (!ephemeralDevTotpKey) {
    ephemeralDevTotpKey = crypto.randomBytes(32);
  }
  return ephemeralDevTotpKey;
}

export function encodeBase32(bytes: Buffer): string {
  let bits = 0;
  let value = 0;
  let output = '';

  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return output;
}

export function decodeBase32(base32Input: string): Buffer {
  const cleaned = base32Input.toUpperCase().replace(/=+$/g, '').replace(/[\s-]+/g, '');
  if (!cleaned || !/^[A-Z2-7]+$/.test(cleaned)) {
    throw new Error('Invalid Base32 TOTP secret.');
  }

  let bits = 0;
  let value = 0;
  const output: number[] = [];

  for (const char of cleaned) {
    const idx = BASE32_ALPHABET.indexOf(char);
    if (idx === -1) {
      throw new Error('Invalid Base32 character.');
    }
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      output.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }

  return Buffer.from(output);
}

export function generateTotpSecret(): string {
  return encodeBase32(crypto.randomBytes(20));
}

export function buildOtpAuthUri(params: {
  email: string;
  secret: string;
  issuer?: string;
}): string {
  const issuer = params.issuer ?? 'Zoomex';
  const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(params.email)}`;
  const search = new URLSearchParams({
    secret: params.secret,
    issuer,
    algorithm: 'SHA1',
    digits: String(TOTP_DIGITS),
    period: String(TOTP_STEP_SECONDS),
  });
  return `otpauth://totp/${label}?${search.toString()}`;
}

export async function generateTotpQrDataUrl(otpAuthUri: string): Promise<string> {
  return QRCode.toDataURL(otpAuthUri, {
    width: 220,
    margin: 2,
    errorCorrectionLevel: 'M',
  });
}

export function computeTotpCode(secretBase32: string, timeStep: number): string {
  const secretBytes = decodeBase32(secretBase32);
  const counterBuf = Buffer.alloc(8);
  counterBuf.writeBigUInt64BE(BigInt(timeStep), 0);

  const hmac = crypto.createHmac('sha1', secretBytes).update(counterBuf).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const binary =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);
  const otp = binary % 10 ** TOTP_DIGITS;
  return String(otp).padStart(TOTP_DIGITS, '0');
}

export function encryptTotpSecret(secretBase32: string, explicitKey?: string): string {
  const key = resolveTotpAesKey(explicitKey);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(secretBase32, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString('hex')}:${tag.toString('hex')}:${ciphertext.toString('hex')}`;
}

export function decryptTotpSecret(encryptedPayload: string, explicitKey?: string): string {
  const parts = encryptedPayload.split(':');
  if (parts.length !== 4 || parts[0] !== 'v1') {
    throw new Error('Unsupported encrypted TOTP secret payload.');
  }
  const key = resolveTotpAesKey(explicitKey);
  const iv = Buffer.from(parts[1], 'hex');
  const tag = Buffer.from(parts[2], 'hex');
  const ciphertext = Buffer.from(parts[3], 'hex');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return plaintext.toString('utf8');
}

export interface VerifyTotpResult {
  valid: boolean;
  matchedStep: number | null;
  reason?: 'invalid_format' | 'replayed' | 'mismatch';
}

export function verifyTotpCode(params: {
  encryptedSecret: string;
  code: string;
  lastUsedStep?: number | string | null;
  nowMs?: number;
  explicitKey?: string;
}): VerifyTotpResult {
  const cleanCode = typeof params.code === 'string' ? params.code.trim() : '';
  if (!/^\d{6}$/.test(cleanCode)) {
    return { valid: false, matchedStep: null, reason: 'invalid_format' };
  }

  const secretBase32 = decryptTotpSecret(params.encryptedSecret, params.explicitKey);
  const currentStep = Math.floor((params.nowMs ?? Date.now()) / 1000 / TOTP_STEP_SECONDS);
  const parsedLastUsed =
    params.lastUsedStep !== null && params.lastUsedStep !== undefined
      ? Number(params.lastUsedStep)
      : null;

  const candidateBuf = Buffer.from(cleanCode, 'utf8');
  let matchedStep: number | null = null;

  for (let offset = -TOTP_ALLOWED_WINDOW_STEPS; offset <= TOTP_ALLOWED_WINDOW_STEPS; offset += 1) {
    const step = currentStep + offset;
    if (step < 0) continue;
    const expected = computeTotpCode(secretBase32, step);
    const expectedBuf = Buffer.from(expected, 'utf8');
    if (
      candidateBuf.length === expectedBuf.length &&
      crypto.timingSafeEqual(candidateBuf, expectedBuf)
    ) {
      matchedStep = step;
      break;
    }
  }

  if (matchedStep === null) {
    return { valid: false, matchedStep: null, reason: 'mismatch' };
  }

  if (parsedLastUsed !== null && Number.isFinite(parsedLastUsed) && matchedStep <= parsedLastUsed) {
    return { valid: false, matchedStep: null, reason: 'replayed' };
  }

  return { valid: true, matchedStep };
}
