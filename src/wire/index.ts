/**
 * @dexterai/x402/wire: the x402 wire format only.
 *
 * Parse a seller's 402, encode an exact payment header around a transaction the
 * caller built and signed, and decode the settlement receipt. No wallets,
 * adapters, sessions, vouchers or Tab code, and no `@dexterai/vault` import:
 * `@dexterai/account/commerce` builds the transaction itself and uses this entry
 * only for the bytes on the wire.
 *
 * Header formats match what this package's client sends today:
 * - v2: `PAYMENT-SIGNATURE` = base64(JSON { x402Version, resource?, accepted, payload, extensions? })
 * - v1: `X-PAYMENT` = base64(JSON { x402Version: 1, scheme, network, payload })
 */
import { toNetworkRef } from '../payment/network-map';

export type { SettlementProbe } from '../adapters/types';

/** One payment option a seller accepts, normalized across x402 v1 and v2. */
export interface WireAccept {
  scheme: string;
  /** CAIP-2 network id, e.g. `solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp`. */
  network: string;
  /** The network name exactly as the seller wrote it (bare for v1, CAIP-2 for v2). */
  advertisedNetwork: string;
  family: 'svm' | 'evm';
  /** Atomic amount as a decimal string (`amount`, or v1 `maxAmountRequired`). */
  amount: string;
  asset: string;
  payTo: string;
  maxTimeoutSeconds?: number;
  /** Seller extras, including `feePayer` and any `features`, passed through unchanged. */
  extra?: Record<string, unknown>;
  /** The seller's original accepts entry, which a v2 payment echoes back as `accepted`. */
  raw: Record<string, unknown>;
}

export interface WirePaymentRequired {
  x402Version: 1 | 2;
  /**
   * Whole options on networks this package knows. An option on an unknown network, with an
   * empty scheme, payTo or asset, or with an amount that is not digits above zero is dropped,
   * never half-parsed. May be empty when the seller offered nothing usable.
   */
  accepts: WireAccept[];
  /** v2 `resource` object or v1 per-option `resource` string, as the seller sent it. */
  resource?: unknown;
  extensions?: Record<string, unknown>;
  /** The decoded challenge object. */
  raw: Record<string, unknown>;
}

export interface WirePaymentResponse {
  success?: boolean;
  /** The settlement transaction signature. */
  transaction?: string;
  payer?: string;
  network?: string;
  errorReason?: string;
  /** Every decoded field, unchanged. */
  raw: Record<string, unknown>;
}

export class X402WireError extends Error {
  readonly code: 'unsupported_scheme' | 'unsupported_network' | 'invalid_payload';
  constructor(code: X402WireError['code'], message: string) {
    super(message);
    this.name = 'X402WireError';
    this.code = code;
  }
}

const MAX_HEADER_BYTES = 16_384;

function base64ToUtf8(value: string): string {
  const padded = value.replace(/-/g, '+').replace(/_/g, '/');
  const normalized = padded + '='.repeat((4 - (padded.length % 4 || 4)) % 4);
  if (typeof Buffer !== 'undefined') return Buffer.from(normalized, 'base64').toString('utf8');
  const binary = atob(normalized);
  return new TextDecoder().decode(Uint8Array.from(binary, (c) => c.charCodeAt(0)));
}

function utf8ToBase64(value: string): string {
  if (typeof Buffer !== 'undefined') return Buffer.from(value, 'utf8').toString('base64');
  let binary = '';
  for (const byte of new TextEncoder().encode(value)) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function decodeJsonHeader(raw: string): Record<string, unknown> | undefined {
  if (!raw || raw.length > MAX_HEADER_BYTES) return undefined;
  try {
    const text = raw.trimStart().startsWith('{') ? raw : base64ToUtf8(raw.trim());
    const value: unknown = JSON.parse(text);
    return value && typeof value === 'object' && !Array.isArray(value)
      ? value as Record<string, unknown> : undefined;
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** A non-empty string after trimming, or undefined. Objects and numbers are never coerced. */
function nonEmpty(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined;
}

/** A decimal string of digits above zero, or undefined. */
function positiveAtomic(value: unknown): string | undefined {
  if (typeof value !== 'string' || !/^[0-9]+$/.test(value)) return undefined;
  return BigInt(value) > 0n ? value : undefined;
}

/**
 * Keep only options that are whole: a known network, a non-empty scheme, payTo
 * and asset, and an atomic amount of digits above zero. Anything else is
 * dropped, never half-parsed or filled with a default. v2 `amount` wins; v1
 * `maxAmountRequired` is read only when `amount` is absent.
 */
function toAccepts(entries: unknown[]): WireAccept[] {
  const out: WireAccept[] = [];
  for (const entry of entries) {
    if (!isRecord(entry)) continue;
    const advertised = nonEmpty(entry.network);
    const ref = advertised ? toNetworkRef(advertised) : undefined;
    if (!advertised || !ref) continue;
    const scheme = nonEmpty(entry.scheme);
    const asset = nonEmpty(entry.asset);
    const payTo = nonEmpty(entry.payTo);
    const amount = positiveAtomic(entry.amount !== undefined ? entry.amount : entry.maxAmountRequired);
    if (!scheme || !asset || !payTo || !amount) continue;
    out.push({
      scheme,
      network: ref.caip2,
      advertisedNetwork: advertised,
      family: ref.family,
      amount,
      asset,
      payTo,
      maxTimeoutSeconds: typeof entry.maxTimeoutSeconds === 'number' ? entry.maxTimeoutSeconds : undefined,
      extra: isRecord(entry.extra) ? entry.extra : undefined,
      raw: entry,
    });
  }
  return out;
}

function headerValue(headers: Headers | Record<string, string | undefined>, name: string): string | undefined {
  if (typeof (headers as Headers).get === 'function') return (headers as Headers).get(name) ?? undefined;
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers as Record<string, string | undefined>)) {
    if (key.toLowerCase() === lower && typeof value === 'string') return value;
  }
  return undefined;
}

export type PaymentRequiredInput =
  | Response
  | { headers?: Headers | Record<string, string | undefined>; body?: unknown };

/**
 * Read a seller's 402: the v2 `PAYMENT-REQUIRED` header first, otherwise the v1
 * JSON body. Returns null when neither carries an x402 challenge. A Response's
 * body is read from a clone, so the caller can still read it.
 */
export async function parsePaymentRequired(input: PaymentRequiredInput): Promise<WirePaymentRequired | null> {
  const isResponse = typeof Response !== 'undefined' && input instanceof Response;
  const headers = isResponse ? (input as Response).headers : (input as { headers?: Headers | Record<string, string | undefined> }).headers;
  const v2Header = headers ? headerValue(headers, 'payment-required') : undefined;
  if (v2Header) {
    const decoded = decodeJsonHeader(v2Header);
    if (!decoded || !Array.isArray(decoded.accepts)) return null;
    return {
      x402Version: 2,
      accepts: toAccepts(decoded.accepts),
      resource: decoded.resource,
      extensions: isRecord(decoded.extensions) ? decoded.extensions : undefined,
      raw: decoded,
    };
  }
  let body: unknown = isResponse ? undefined : (input as { body?: unknown }).body;
  if (isResponse) {
    try { body = await (input as Response).clone().json(); } catch { return null; }
  } else if (typeof body === 'string') {
    try { body = JSON.parse(body); } catch { return null; }
  }
  if (!isRecord(body) || !Array.isArray(body.accepts) || body.accepts.length === 0) return null;
  const firstResource = isRecord(body.accepts[0]) ? body.accepts[0].resource : undefined;
  return { x402Version: 1, accepts: toAccepts(body.accepts), resource: firstResource, raw: body };
}

export interface EncodePaymentPayloadInput {
  x402Version: 1 | 2;
  /** The option being paid, as returned by parsePaymentRequired. */
  accepted: WireAccept;
  /** The base64 Solana transaction, built and partially signed by the caller. */
  payload: { transaction: string };
  /** v2 only: the challenge's resource, echoed back. */
  resource?: unknown;
  /** v2 only: extension responses to include. */
  extensions?: Record<string, unknown>;
}

/**
 * Encode the request header that carries an exact Solana payment. Other
 * schemes and networks are a typed error, never a fallback.
 */
export function encodePaymentPayload(input: EncodePaymentPayloadInput): { header: 'PAYMENT-SIGNATURE' | 'X-PAYMENT'; value: string } {
  const { accepted, payload } = input;
  if (accepted.scheme !== 'exact') {
    throw new X402WireError('unsupported_scheme', `Only the exact scheme is encoded here, not ${accepted.scheme}.`);
  }
  if (accepted.family !== 'svm') {
    throw new X402WireError('unsupported_network', `Only Solana exact payments are encoded here, not ${accepted.network}.`);
  }
  if (!payload || typeof payload.transaction !== 'string' || payload.transaction.length === 0
    || !/^[A-Za-z0-9+/]+={0,2}$/.test(payload.transaction)) {
    throw new X402WireError('invalid_payload', 'payload.transaction must be a non-empty base64 transaction.');
  }
  if (input.x402Version === 1) {
    return {
      header: 'X-PAYMENT',
      value: utf8ToBase64(JSON.stringify({
        x402Version: 1,
        scheme: accepted.scheme,
        network: accepted.advertisedNetwork,
        payload: { transaction: payload.transaction },
      })),
    };
  }
  const signature: Record<string, unknown> = {
    x402Version: 2,
    resource: input.resource,
    accepted: accepted.raw,
    payload: { transaction: payload.transaction },
  };
  if (input.extensions) signature.extensions = input.extensions;
  return { header: 'PAYMENT-SIGNATURE', value: utf8ToBase64(JSON.stringify(signature)) };
}

/**
 * Decode the facilitator's settlement receipt from `PAYMENT-RESPONSE` (v2) or
 * `X-PAYMENT-RESPONSE` (v1). Returns undefined when absent or unreadable. A
 * receipt is the seller's claim; confirm settlement on chain before relying on it.
 */
export function decodePaymentResponse(headers: Headers | Record<string, string | undefined>): WirePaymentResponse | undefined {
  const raw = headerValue(headers, 'payment-response') ?? headerValue(headers, 'x-payment-response');
  if (!raw) return undefined;
  const decoded = decodeJsonHeader(raw);
  if (!decoded) return undefined;
  const str = (value: unknown) => (typeof value === 'string' ? value : undefined);
  return {
    success: typeof decoded.success === 'boolean' ? decoded.success : undefined,
    transaction: str(decoded.transaction),
    payer: str(decoded.payer),
    network: str(decoded.network),
    errorReason: str(decoded.errorReason),
    raw: decoded,
  };
}
