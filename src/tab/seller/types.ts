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
  /** The key that signs this Tab's vouchers (the buyer operator's key). */
  readonly voucherKey: Uint8Array;
  /** @deprecated Use `voucherKey`; returns the same bytes. */
  readonly sessionPublicKey: Uint8Array;
  /**
   * Whether `voucherKey` can still be billed against, as read from chain for
   * this request. `stopping` means the buyer's owner stopped the key: the
   * middleware has already billed this voucher, and vouchers stop being
   * billable at `lastBillableAt`.
   */
  readonly voucherKeyStatus: VoucherKeyStatus;
  /** Unix seconds: the last moment a voucher held on this Tab can be billed; null while the key is live. */
  readonly lastBillableAt: number | null;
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
   * The seller's billing dial. The middleware bills the latest stored voucher
   * on chain (`bill_tally`, signed by `billingKey`) when the delivered amount
   * not yet billed reaches `thresholdAtomic`, and again when each response
   * ends if `onClose` is on. Billing is best-effort and never blocks or fails
   * a response: a missed bill only widens what the seller has delivered but
   * not yet billed, and the next delivery retries. A bill whose reply was lost
   * is settled by reading the chain (`readTabBill`), never sent twice blind.
   *
   * The Tab-ending final bill is separate: it is sent when the buyer asks for
   * it (`x-tab-close`). Defaults: `{ thresholdAtomic: humanToAtomic('0.10'),
   * onClose: true }`.
   */
  lockCadence?: { thresholdAtomic?: string; onClose?: boolean };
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
      | 'voucher_refused'
      | 'channel_busy',
    detail?: string,
  ) {
    super(`Invalid voucher: ${reason}${detail ? ` (${detail})` : ''}`);
    this.name = 'InvalidVoucherError';
  }
}
