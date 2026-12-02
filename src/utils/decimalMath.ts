/**
 * Exact 18-decimal fixed-point arithmetic using native BigInt.
 * Prevents IEEE-754 floating-point drift across balances, quotes, fees, spreads, and ledger entries.
 */

export const DECIMAL_PRECISION = 18;
export const SCALE = 10n ** 18n;
const BPS_DENOMINATOR = 10_000n;

function pow10(exp: number): bigint {
  return exp <= 0 ? 1n : 10n ** BigInt(exp);
}

function normalizeDecimalInput(value: string | number | bigint): string {
  if (typeof value === 'bigint') {
    return value.toString();
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new Error(`Invalid non-finite numeric value: ${value}`);
    }
    const raw = value.toString();
    if (!/[eE]/.test(raw)) return raw;
    return expandScientificNotation(raw);
  }
  const trimmed = value.trim();
  if (!trimmed) {
    throw new Error('Empty numeric string cannot be parsed.');
  }
  if (/[eE]/.test(trimmed)) {
    return expandScientificNotation(trimmed);
  }
  return trimmed;
}

function expandScientificNotation(raw: string): string {
  const match = raw.match(/^([+-]?)(\d+)(?:\.(\d*))?[eE]([+-]?\d+)$/);
  if (!match) {
    throw new Error(`Invalid numeric notation: ${raw}`);
  }
  const sign = match[1] === '-' ? '-' : '';
  const intPart = match[2];
  const fracPart = match[3] ?? '';
  const exp = Number.parseInt(match[4], 10);
  const digits = `${intPart}${fracPart}`;
  const decimalPos = intPart.length + exp;

  if (decimalPos <= 0) {
    return `${sign}0.${'0'.repeat(-decimalPos)}${digits}`;
  }
  if (decimalPos >= digits.length) {
    return `${sign}${digits}${'0'.repeat(decimalPos - digits.length)}`;
  }
  return `${sign}${digits.slice(0, decimalPos)}.${digits.slice(decimalPos)}`;
}

export function roundHalfUpDiv(numerator: bigint, denominator: bigint): bigint {
  if (denominator === 0n) {
    throw new Error('Division by zero in scaled decimal math.');
  }
  const sign = (numerator < 0n) !== (denominator < 0n) ? -1n : 1n;
  const absNum = numerator < 0n ? -numerator : numerator;
  const absDen = denominator < 0n ? -denominator : denominator;
  const quotient = (absNum + absDen / 2n) / absDen;
  return sign * quotient;
}

export function parseToScaled(value: string | number | bigint): bigint {
  if (typeof value === 'bigint') {
    return value * SCALE;
  }
  const normalized = normalizeDecimalInput(value);
  const match = normalized.match(/^([+-]?)(\d+)(?:\.(\d*))?$/);
  if (!match) {
    throw new Error(`Invalid decimal string: "${normalized}"`);
  }
  const negative = match[1] === '-';
  const intPart = BigInt(match[2] || '0');
  const fracRaw = match[3] ?? '';

  let fracScaled = 0n;
  let carry = 0n;
  if (fracRaw.length <= DECIMAL_PRECISION) {
    fracScaled = BigInt(fracRaw.padEnd(DECIMAL_PRECISION, '0'));
  } else {
    const kept = fracRaw.slice(0, DECIMAL_PRECISION);
    const nextDigit = Number(fracRaw[DECIMAL_PRECISION]);
    fracScaled = BigInt(kept);
    if (nextDigit >= 5) {
      fracScaled += 1n;
      if (fracScaled >= SCALE) {
        fracScaled -= SCALE;
        carry = 1n;
      }
    }
  }

  const magnitude = (intPart + carry) * SCALE + fracScaled;
  return negative && magnitude !== 0n ? -magnitude : magnitude;
}

export function roundScaled(scaled: bigint, decimals = 8): bigint {
  const clamped = Math.max(0, Math.min(DECIMAL_PRECISION, Math.trunc(decimals)));
  if (clamped === DECIMAL_PRECISION) return scaled;
  const factor = pow10(DECIMAL_PRECISION - clamped);
  return roundHalfUpDiv(scaled, factor) * factor;
}

export function scaledToString(scaled: bigint, maxDecimals = 18): string {
  const rounded = roundScaled(scaled, maxDecimals);
  if (rounded === 0n) return '0';
  const negative = rounded < 0n;
  const abs = negative ? -rounded : rounded;
  const whole = abs / SCALE;
  const frac = (abs % SCALE).toString().padStart(DECIMAL_PRECISION, '0');
  const trimmedFrac = frac.slice(0, Math.max(0, Math.min(DECIMAL_PRECISION, maxDecimals))).replace(/0+$/, '');
  const base = trimmedFrac.length > 0 ? `${whole.toString()}.${trimmedFrac}` : whole.toString();
  return negative ? `-${base}` : base;
}

export function scaledToFixed(scaled: bigint, decimals = 8): string {
  const clamped = Math.max(0, Math.min(DECIMAL_PRECISION, Math.trunc(decimals)));
  const rounded = roundScaled(scaled, clamped);
  const negative = rounded < 0n;
  const abs = negative ? -rounded : rounded;
  const whole = abs / SCALE;
  if (clamped === 0) {
    return `${negative && whole > 0n ? '-' : ''}${whole.toString()}`;
  }
  const frac = (abs % SCALE).toString().padStart(DECIMAL_PRECISION, '0').slice(0, clamped);
  return `${negative && (whole > 0n || BigInt(frac) > 0n) ? '-' : ''}${whole.toString()}.${frac}`;
}

export function scaledToNumber(scaled: bigint, decimals = 8): number {
  return Number(scaledToFixed(scaled, decimals));
}

export function addScaled(a: bigint, b: bigint): bigint {
  return a + b;
}

export function subScaled(a: bigint, b: bigint): bigint {
  return a - b;
}

export function mulScaled(a: bigint, b: bigint): bigint {
  return roundHalfUpDiv(a * b, SCALE);
}

export function divScaled(a: bigint, b: bigint): bigint {
  if (b === 0n) {
    throw new Error('Division by zero in scaled decimal math.');
  }
  return roundHalfUpDiv(a * SCALE, b);
}

export function applyBpsScaled(
  amountScaled: bigint,
  bps: number,
  direction: 'markup' | 'markdown'
): bigint {
  const bpsInt = BigInt(Math.max(0, Math.min(2000, Math.round(bps))));
  const multiplier = direction === 'markup' ? BPS_DENOMINATOR + bpsInt : BPS_DENOMINATOR - bpsInt;
  return roundHalfUpDiv(amountScaled * multiplier, BPS_DENOMINATOR);
}
