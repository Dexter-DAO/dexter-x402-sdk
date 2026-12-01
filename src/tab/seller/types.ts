/**
 * @dexterai/x402/tab/seller: types for the seller side of a Tab.
 *
 * The middleware checks each voucher against the Tab on chain
 * (`readTab` + `verifyTabVoucher` from `@dexterai/account/tabs`) and bills
 * accepted vouchers on chain with the seller's own billing key. Voucher
 * accumulation is internal; the seller's mental model is "charge for what I
 * serve."
 */

import type {
  AtomicAmount,
  HumanAmount,
  SignedVoucher,
  TabNetworkId,
  VoucherKeyStatus,
} from '../types';
import type { ChannelLedger } from './channel-ledger';

/**
 * Legacy voucher-only persistence surface.
 * @deprecated Superseded by fenced ChannelLedger, which also durably accounts
 * delivered cumulative service before each send.
 */
export interface VoucherStore {
  get(channelId: string): Promise<SignedVoucher | null>;
  set(channelId: string, voucher: SignedVoucher): Promise<void>;
  delete(channelId: string): Promise<void>;
}

/**
 * Tab handle injected by `tabMiddleware` onto the Express request. The route
 * handler reads it to drive a metered stream.
 */
export interface SellerTab {
  /** The Tab's address (base58). */
  readonly channelId: string;
  readonly network: TabNetworkId;
  /** The key that signs this Tab's vouchers (the buyer operator's key), as an address (base58). */
  readonly voucherKey: string;
  /** @deprecated Use `voucherKey`. The voucher key's 32 public-key bytes. */
  readonly sessionPublicKey: Uint8Array;
  /**
   * Whether `voucherKey` can still be billed against, as read from chain for
   * this request. `stopping` means the buyer's owner stopped the key: the
   * middleware has already billed this voucher, and vouchers stop being
   * billable at `billableUntil`. Until lane 6's stopping work lands the kit
   * never reports `stopping`: a stop takes effect at once.
   */
  readonly voucherKeyStatus: VoucherKeyStatus;
  /** Unix seconds: the last second a voucher held on this Tab can be billed (the Tab's expiry at the latest). */
  readonly billableUntil: number;
  /** Cumulative human amount already accepted via vouchers. */
  cumulative(): HumanAmount;
  /**
   * Accept a fresh voucher from the buyer that bumps the cumulative amount
   * by `incrementHuman`. Throws if the voucher signature, scope, or
   * monotonicity check fails. The middleware persists on success.
   */
  charge(incrementHuman: HumanAmount): Promise<void>;
  /**
   * Off-chain cumulative (human amount) the meter has DELIVERED on this
   * channel across ALL requests, read from the ChannelLedger at request start.
   * The meter's per-request budget is `cumulative() − deliveredCumulative()`.
   */
  deliveredCumulative(): HumanAmount;
  /**
   * Write-ahead reserve `incrementAtomic` in the channel's durable delivered
   * total before the corresponding chunk may be sent. Monotonic; a
   * non-positive increment is a no-op. Conservative ambiguity (persisted but
   * process dies before send) is safe; service may never precede accounting.
   */
  recordDelivered(incrementAtomic: AtomicAmount): Promise<void>;
}

/** Options for `tabMiddleware`. */
export interface TabMiddlewareOptions {
  /** Charge unit denomination (human amount per delivered unit). */
  perUnit: HumanAmount;
  /** Which network the seller accepts. */
  network: TabNetworkId;
  /**
   * Durable per-channel state (latest voucher + delivered cumulative).
   * Default: in-memory (loses state on restart). Pass a FileChannelLedger or
   * your own ChannelLedger for restart-safe revenue + resumeTab support.
   * Production safety modes reject adapters whose declared capabilities do
   * not match the deployment topology or whose historical channel case
   * aliases have not been migrated; configured store errors always propagate
   * and never fall back to memory.
   */
  ledger?: ChannelLedger;
  /**
   * Ledger safety contract. Required explicitly unless `NODE_ENV` is exactly
   * `test` or `development`, where it defaults to `development`. An unset or
   * misspelled deployment environment never silently enables memory/File
   * state in production.
   *
   * - development: permits the in-memory adapter for local/test use.
   * - production-single-instance: requires restart-safe durable state and a
   *   canonical channel-ID cutover acknowledgement.
   * - production-multi-instance: additionally requires cross-process atomic
   *   fencing (for example RedisChannelLedger).
   */
  ledgerSafetyMode?:
    | 'development'
    | 'production-single-instance'
    | 'production-multi-instance';
  /**
   * Max single-stream duration before a crashed holder's lease auto-expires.
   * Must be an integer from 3 through 2147483647 milliseconds. Default
   * 300000 (5 min). Live middleware renews it every third of this interval.
   */
  leaseTtlMs?: number;
  /**
   * Hard cap on a single voucher's incremental amount. Protects the seller's
   * middleware from accepting a buyer trying to slip in a giant single
   * voucher. Default: 100x `perUnit`.
   */
  maxPerVoucherAtomic?: AtomicAmount;
  /**
   * The seller's billing dial.
   *
   * - `thresholdAtomic`: bill the latest stored voucher on chain
   *   (`bill_tally`, signed by `billingKey`) when the delivered amount not yet
   *   billed reaches it, checked as work is delivered and again when each
   *   response ends. These bills never end the Tab. Best-effort and detached:
   *   a failed bill never blocks or fails a response, and the next delivery
   *   or response end retries. A bill whose reply was lost is settled by
   *   reading the chain (`readTabBill`), never sent twice blind.
   * - `onClose`: means "when the Tab is closed". A buyer's close request
   *   (`x-tab-close`) is always answered with the Tab-ending final bill,
   *   whatever this says, so the buyer's cap is never left held. `onClose:
   *   true` additionally sends the final bill when the seller's own code ends
   *   the Tab; `onClose: false` turns only that seller-initiated final bill
   *   off. x402 has no seller-initiated end call yet (no `SellerTab` end or
   *   close method), so today this option has no effect.
   *
   * Defaults: `{ thresholdAtomic: humanToAtomic('0.10'), onClose: true }`.
   */
  lockCadence?: { thresholdAtomic?: string; onClose?: boolean };
  /**
   * Bill before delivering anything large. When a voucher would leave at
   * least this much (atomic, cumulative minus what is already billed)
   * unbilled, the middleware bills it on chain and waits for the bill to land
   * before the route runs; if the bill fails, the request is refused with
   * `402 voucher_unbillable` and nothing is delivered.
   *
   * Today unbilled work is at risk: until lane 6's stopping work lands, an
   * owner who revokes the buyer agent's permission makes every later bill
   * fail at once, with no grace. Default: `humanToAtomic('0.10')`. Lower it
   * to bound that risk further, at the cost of one on-chain bill per request
   * above it.
   */
  billBeforeDeliveryAtomic?: AtomicAmount;
}

/**
 * Options for `openSse` — the Express response → SSE stream helper. Returns
 * a meter the route handler drives.
 */
export interface OpenSseOptions {
  tab: SellerTab;
  /** Per-chunk human amount; default = the middleware's perUnit. */
  perUnit?: HumanAmount;
}

/**
 * Meter returned by `openSse`. The route handler calls `charge()` before
 * delivering each chunk and `send()` to actually push the chunk; `end()`
 * closes the SSE stream without settling.
 */
export interface SseMeter {
  charge(units?: number): Promise<void>;
  send(chunk: string | Uint8Array): void;
  end(): Promise<void>;
}

/** Errors thrown by the seller middleware on bad vouchers. */
export class InvalidVoucherError extends Error {
  constructor(
    public readonly reason:
      | 'signature_invalid'
      | 'cap_exceeded'
      | 'tab_expired'
      | 'tab_closed'
      | 'wrong_counterparty'
      | 'non_monotonic'
      | 'voucher_key_stopped'
      | 'voucher_unbillable'
      | 'voucher_refused'
      | 'channel_busy',
    detail?: string,
  ) {
    super(`Invalid voucher: ${reason}${detail ? ` (${detail})` : ''}`);
    this.name = 'InvalidVoucherError';
  }
}
