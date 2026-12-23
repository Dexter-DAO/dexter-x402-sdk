/**
 * One JSON shape for a SignedVoucher everywhere x402 writes it down: the
 * `X-Tab-Voucher` header, the seller's ChannelLedger and the deprecated
 * VoucherStore. The voucher key is an address (base58), the signature and
 * reference are hex, and amounts are canonical decimal strings.
 */

import bs58 from 'bs58';

import type { SignedVoucher, VoucherPayload } from './account-tabs';

export interface SerializedSignedVoucher {
  payload: VoucherPayload;
  /** The voucher key's address (base58). */
  voucherKey: string;
  /** 64-byte Ed25519 signature, hex. */
  signature: string;
}

/** Thrown by {@link deserializeSignedVoucher} for any malformed field. */
export class MalformedVoucherError extends Error {
  constructor(detail: string) {
    super(`malformed voucher: ${detail}`);
    this.name = 'MalformedVoucherError';
  }
}

const CANONICAL_ATOMIC = /^(0|[1-9][0-9]*)$/;

export function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (const byte of bytes) out += byte.toString(16).padStart(2, '0');
  return out;
}

export function hexToBytes(hex: unknown, expectedLength?: number, field = 'bytes'): Uint8Array {
  if (typeof hex !== 'string' || hex.length % 2 !== 0 || !/^[0-9a-f]*$/.test(hex)) {
    throw new MalformedVoucherError(`${field} must be lowercase hex`);
  }
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i += 1) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  if (expectedLength !== undefined && out.length !== expectedLength) {
    throw new MalformedVoucherError(`${field} must be ${expectedLength} bytes, got ${out.length}`);
  }
  return out;
}

/** True when `value` is the one canonical base58 spelling of a 32-byte address. */
export function isCanonicalAddress(value: unknown): value is string {
  if (typeof value !== 'string' || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(value)) return false;
  try {
    const decoded = bs58.decode(value);
    return decoded.length === 32 && bs58.encode(decoded) === value;
  } catch {
    return false;
  }
}

function readAddress(raw: unknown): string {
  if (!isCanonicalAddress(raw)) {
    throw new MalformedVoucherError('voucherKey must be an address (canonical base58)');
  }
  return raw;
}

function readPayload(raw: unknown): VoucherPayload {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new MalformedVoucherError('payload must be an object');
  }
  const p = raw as Record<string, unknown>;
  if (!isCanonicalAddress(p.channelId)) {
    throw new MalformedVoucherError('payload.channelId must be a Tab address (canonical base58)');
  }
  if (typeof p.cumulativeAmount !== 'string' || !CANONICAL_ATOMIC.test(p.cumulativeAmount)) {
    throw new MalformedVoucherError('payload.cumulativeAmount must be a canonical atomic amount');
  }
  if (!Number.isSafeInteger(p.sequenceNumber) || (p.sequenceNumber as number) < 1) {
    throw new MalformedVoucherError('payload.sequenceNumber must be a positive integer');
  }
  if (
    !Array.isArray(p.quantities)
    || p.quantities.length === 0
    || !p.quantities.every((q) => typeof q === 'string' && CANONICAL_ATOMIC.test(q))
  ) {
    throw new MalformedVoucherError('payload.quantities must be canonical atomic amounts');
  }
  if (!Number.isSafeInteger(p.notAfter) || (p.notAfter as number) < 0) {
    throw new MalformedVoucherError('payload.notAfter must be a non-negative integer');
  }
  hexToBytes(p.reference, 32, 'payload.reference');
  return {
    channelId: p.channelId,
    cumulativeAmount: p.cumulativeAmount,
    sequenceNumber: p.sequenceNumber as number,
    quantities: [...(p.quantities as string[])],
    notAfter: p.notAfter as number,
    reference: p.reference as string,
  };
}

export function serializeSignedVoucher(voucher: SignedVoucher): SerializedSignedVoucher {
  return {
    payload: {
      channelId: voucher.payload.channelId,
      cumulativeAmount: voucher.payload.cumulativeAmount,
      sequenceNumber: voucher.payload.sequenceNumber,
      quantities: [...voucher.payload.quantities],
      notAfter: voucher.payload.notAfter,
      reference: voucher.payload.reference,
    },
    voucherKey: voucher.voucherKey,
    signature: bytesToHex(voucher.signature),
  };
}

/** Parse and shape-check a serialized voucher (untrusted input is fine). */
export function deserializeSignedVoucher(raw: unknown): SignedVoucher {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new MalformedVoucherError('voucher must be an object');
  }
  const v = raw as Record<string, unknown>;
  return {
    payload: readPayload(v.payload),
    voucherKey: readAddress(v.voucherKey),
    signature: hexToBytes(v.signature, 64, 'signature'),
  };
}

/** Same voucher, byte for byte. */
export function sameVoucher(left: SignedVoucher, right: SignedVoucher): boolean {
  return JSON.stringify(serializeSignedVoucher(left)) === JSON.stringify(serializeSignedVoucher(right));
}
