/**
 * Amount types and the human/atomic conversions the Tab entries share.
 * These used to come from `@dexterai/vault/types`; the Tab no longer touches
 * the Vault, so they live here.
 */

/** Network a Tab runs on. `'solana:mainnet'` today. */
export type TabNetworkId = 'solana:mainnet' | (string & {});

/** Canonical non-negative integer string in base units. */
export type AtomicAmount = string;

/** Non-negative decimal string in token units (USDC: 6 decimals). */
export type HumanAmount = string;

/** USDC decimals. Every USDC mint the Tab runs on uses 6. */
export const USDC_DECIMALS = 6;

/**
 * Convert a human decimal string ("0.001") to an atomic-unit string ("1000")
 * for a 6-decimal token. Rejects negative, scientific, or malformed input.
 */
export function humanToAtomic(human: HumanAmount, decimals: number = USDC_DECIMALS): AtomicAmount {
  if (!/^\d+(\.\d+)?$/.test(human)) {
    throw new Error(`amount must be a non-negative decimal string, got "${human}"`);
  }
  const [whole, frac = ''] = human.split('.');
  if (frac.length > decimals) {
    throw new Error(`amount "${human}" has more than ${decimals} decimals`);
  }
  const padded = frac.padEnd(decimals, '0');
  const combined = `${whole}${padded}`.replace(/^0+(?=\d)/, '');
  return combined === '' ? '0' : combined;
}

export function atomicToHuman(atomic: AtomicAmount, decimals: number = USDC_DECIMALS): HumanAmount {
  if (!/^\d+$/.test(atomic)) {
    throw new Error(`atomic must be a non-negative integer string, got "${atomic}"`);
  }
  const padded = atomic.padStart(decimals + 1, '0');
  const whole = padded.slice(0, -decimals).replace(/^0+(?=\d)/, '') || '0';
  const frac = padded.slice(-decimals).replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : whole;
}
