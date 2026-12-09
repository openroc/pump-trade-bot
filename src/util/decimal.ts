/**
 * Decimal <-> base-unit conversion without floating point error.
 *
 * All monetary values cross the CLI/config boundary as decimal strings and
 * are converted to base units with exact integer arithmetic.
 */

export function parseUnits(value: string | number, decimals: number): bigint {
  const str = typeof value === 'number' ? value.toString() : value.trim();
  if (!/^\d*(\.\d*)?$/.test(str) || str === '' || str === '.') {
    throw new Error(`invalid decimal amount: "${str}"`);
  }
  const neg = str.startsWith('-');
  const body = neg ? str.slice(1) : str;
  const [intPart = '0', fracPart = ''] = body.split('.');
  if (fracPart.length > decimals) {
    throw new Error(`amount "${str}" has more than ${decimals} decimals`);
  }
  const padded = fracPart.padEnd(decimals, '0');
  const units = BigInt((intPart || '0') + padded);
  return neg ? -units : units;
}

export function formatUnits(value: bigint, decimals: number): string {
  const neg = value < 0n;
  const abs = neg ? -value : value;
  const base = 10n ** BigInt(decimals);
  const int = abs / base;
  const frac = (abs % base).toString().padStart(decimals, '0').replace(/0+$/, '');
  return `${neg ? '-' : ''}${int}${frac ? '.' + frac : ''}`;
}

/** Basis-point math helpers (10000 bps = 100%). */
export function applySlippageFloor(amount: bigint, slippageBps: number): bigint {
  const bps = BigInt(Math.max(0, Math.round(slippageBps)));
  if (bps >= 10_000n) return 0n;
  const numerator = amount * (10000n - bps);
  return numerator / 10000n;
}

export function applySlippageCeiling(amount: bigint, slippageBps: number): bigint {
  const bps = BigInt(Math.max(0, Math.round(slippageBps)));
  const numerator = amount * (10000n + bps);
  return numerator / 10000n;
}

export function bpsOf(part: bigint, whole: bigint): number {
  if (whole === 0n) return 0;
  return Number((part * 10000n) / whole);
}
