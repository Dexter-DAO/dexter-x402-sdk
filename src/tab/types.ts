/**
 * @dexterai/x402/tab: the buyer-side type contract.
 *
 * A Tab is a Running Tab on the Dexter Account. The voucher types come from
 * `@dexterai/account/tabs` (declared in ./account-tabs until the kit ships);
 * the Tab handle, its options and its errors are x402's own.
 */

import type { AtomicAmount, HumanAmount, TabNetworkId } from './amounts';
import type {
  OpenTabNeedsSetup,
  SignedVoucher,
  TabAddress,
  TabFunding,
  TabNumberStore,
  TabSigner,
  TabsRpc,
  TabTransactionSender,
} from './account-tabs';

export type { AtomicAmount, HumanAmount, TabNetworkId } from './amounts';
export type {
  VoucherPayload,
  SignedVoucher,
  VoucherKeyStatus,
  TabAddress,
  TabsRpc,
  TabSigner,
  TabInstruction,
  TabNumberStore,
  TabLender,
  TabFunding,
  TabOpenReview,
  OpenTabNeedsSetup,
  TabTransactionSender,
  TabTransactionPurpose,
} from './account-tabs';
export { AccountTabsUnavailableError } from './account-tabs';

// ────────────────────────────────────────────────────────────────────────────
// The Tab handle returned by `openTab`.
// ────────────────────────────────────────────────────────────────────────────

/** Live state of a buyer's Tab. All amounts human units. */
export interface TabState {
  /** Whether the Tab is open and this handle can still sign vouchers. */
  isOpen: boolean;
  /** Cumulative amount this Tab has signed for (the Tab's odometer). */
  spent: HumanAmount;
  /** Headroom under the Tab's cap. */
  remaining: HumanAmount;
  /** Seconds until the Tab expires. */
  expiresInSec: number;
}

/**
 * The buyer's handle to an open Tab. The buyer drives one or more `stream()`
 * calls (or `payAndFetch` with `{ tab }`) against it, then `close()`.
 */
export interface Tab {
  /** The Tab's address on chain (base58). */
  readonly channelId: string;
  /**
   * Voucher version: the Account's tally message, `DEXTER:TALLY:1`. Nothing
   * is reserved per voucher (the whole cap was held at the commit), so a
   * voucher the seller refused can be rolled back locally like any
   * unreserved voucher.
   */
  readonly voucherVersion: 1;
  /** Which network the Tab lives on. */
  readonly network: TabNetworkId;
  /**
   * The seller's principal address. payAndFetch matches it against a
   * `tab`-scheme option's `payTo` before spending this Tab.
   */
  readonly counterparty: string;
  /** Live state, from this handle's own counters and the Tab's expiry. */
  readonly state: TabState;

  /**
   * Sign the next cumulative voucher for an increment, without sending any
   * request. payAndFetch uses it to pay a `tab`-scheme option. Throws
   * {@link TabLimitExceededError} past the per-voucher limit, the cap or the
   * expiry.
   */
  signNextVoucher(incrementAtomic: AtomicAmount): Promise<SignedVoucher>;

  /**
   * Streamed paid request: signs a voucher for `perUnitCap`, sends it in the
   * `X-Tab-Voucher` header and yields the seller's SSE chunks.
   */
  stream(input: string | URL | Request, init?: RequestInit): Promise<AsyncIterable<Uint8Array>>;

  /**
   * Close the Tab. The buyer cannot close a Tab on chain yet: close() asks the
   * seller over HTTP to send its final bill, and otherwise the Tab ends at its
   * expiry (after which close() ends it on chain itself). When the on-chain
   * buyer close (lane 6's `request_tab_close`) lands before mainnet, close()
   * also sends it, so a seller that ignores the request cannot hold the Tab
   * open.
   */
  close(): Promise<TabCloseResult>;
}

/** Result of `Tab.close()`. */
export interface TabCloseResult {
  /** Cumulative human amount the Tab's bills captured. */
  settledAmount: HumanAmount;
  /**
   * Signature of the last transaction the close landed: the seller's final
   * bill or end, or the end after expiry. Empty when the seller reports the
   * Tab already ended.
   */
  settleTx: string;
  /** How the Tab ended. */
  /** `'seller-closed'`: the seller's final bill or its end, on the buyer's request. */
  endedBy: 'seller-closed' | 'end-after-expiry';
  /** Atomic gross captured, when the seller reports ClaimsCore's collection. */
  grossAmount?: string;
  /** Atomic fee deducted, when the seller reports ClaimsCore's collection. */
  feeAmount?: string;
  /** Atomic amount the seller received, when reported. */
  netAmount?: string;
}

// ────────────────────────────────────────────────────────────────────────────
// Top-level entry-point options.
// ────────────────────────────────────────────────────────────────────────────

/** The buyer's side of the commit: who pays, and the key that signs. */
export interface TabAccount {
  /** The buyer's principal. */
  principal: TabAddress;
  /** The operator acting for the principal. */
  operator: TabAddress;
  /** The operator's permission (mandate) the commit runs under. */
  mandate: TabAddress;
  /** The operator's key: signs the commit and every voucher of the Tab. */
  operatorKey: TabSigner;
}

/** Options for `openTab`. */
export interface OpenTabOptions {
  /** The buyer's principal, operator, permission and operator key. */
  account: TabAccount;
  /** A `@solana/kit` RPC for the kit's reads. */
  rpc: TabsRpc;
  /**
   * Required. Lands the commit (and, after expiry, the end):
   * `send: createTabSender({ rpc, feePayer })` from `@dexterai/account/tabs`,
   * with the same fee payer as `feePayer` (the operator key when that is
   * omitted). Nobody writes one.
   */
  send: TabTransactionSender;
  /** Network the Tab lives on. `'solana:mainnet'`. */
  network: TabNetworkId;
  /** The seller's principal address (the 402's `payTo`). */
  seller: string;
  /** The seller's standing offer address (the 402's tab entry carries it). */
  offer: string;
  /** Largest single voucher increment this handle signs (a local check). */
  perUnitCap: HumanAmount;
  /** The Tab's cap: the most it can ever capture. */
  totalCap: HumanAmount;
  /** Seconds from now until the Tab expires. Default 3600. Must fit the offer's life. */
  sessionDuration?: number;
  /** `'own'` (default) pays from the buyer's own cash; `{ lender }` names a line. */
  funding?: TabFunding;
  /** Pays the commit's fees and deposits. Default: `account.operatorKey`. */
  feePayer?: TabSigner;
  /**
   * The kit's order-number store. Required, and it must be durable (a file or
   * database store, never an in-memory one): it is what stops a crash between
   * preparing and landing the commit from opening a second Tab on retry.
   */
  numbers: TabNumberStore;
  /**
   * A URL behind the seller's `tabMiddleware` that close() asks for the final
   * bill. Default: the last URL this handle streamed from or was opened for.
   */
  closeUrl?: string;
}

// ────────────────────────────────────────────────────────────────────────────
// Errors.
// ────────────────────────────────────────────────────────────────────────────

/** Thrown when the SDK is invoked against a chain it does not yet support. */
export class UnsupportedNetworkError extends Error {
  constructor(public readonly network: string) {
    super(`Network ${network} is not yet supported by @dexterai/x402/tab`);
    this.name = 'UnsupportedNetworkError';
  }
}

/** Thrown when the buyer tries to operate against a Tab that has been closed. */
export class TabClosedError extends Error {
  constructor(public readonly channelId: string) {
    super(`Tab ${channelId} is already closed`);
    this.name = 'TabClosedError';
  }
}

/** Thrown by signNextVoucher when a voucher would pass a limit. Nothing was signed. */
export class TabLimitExceededError extends Error {
  readonly code = 'tab_limit_exceeded';

  constructor(
    public readonly reason: 'per_unit_cap' | 'total_cap' | 'expired',
    detail?: string,
  ) {
    super(`Tab limit exceeded: ${reason}${detail ? ` (${detail})` : ''}`);
    this.name = 'TabLimitExceededError';
  }
}

/**
 * Thrown by openTab when the buyer's own line does not exist yet. `steps`
 * (and `setup`, the kit's whole typed "needs setup" answer) say what to do;
 * nothing was sent.
 */
export class TabNeedsSetupError extends Error {
  readonly code = 'tab_needs_setup';
  readonly steps: OpenTabNeedsSetup['steps'];

  constructor(public readonly setup: OpenTabNeedsSetup) {
    const steps = setup.steps.length > 0
      ? setup.steps.map((step, index) => `${index + 1}. ${step.statement}`).join(' ')
      : '1. Finish the account setup in the Dexter app.';
    super(
      'This account cannot open a Tab yet: paying from its own money needs a one-time setup. ' +
        `Do these steps, then open the Tab again: ${steps} Nothing was charged or sent.`,
    );
    this.name = 'TabNeedsSetupError';
    this.steps = setup.steps;
  }
}

/** Thrown by openTab, before anything is sent, when the offer cannot back this Tab. */
export class TabOfferNotUsableError extends Error {
  readonly code = 'tab_offer_not_usable';

  constructor(
    public readonly reason: 'wrong_seller' | 'paused' | 'not_amount_only',
    detail?: string,
  ) {
    super(`Tab offer not usable: ${reason}${detail ? ` (${detail})` : ''}`);
    this.name = 'TabOfferNotUsableError';
  }
}

/**
 * Thrown by close() when the Tab could not close now and has not expired.
 * With a seller whose kit has the seller's end (ruling 8), that means only
 * that the seller did not answer with a close. With a seller on a kit
 * without it, it also covers a seller with nothing to bill. The Tab stays
 * open and its cap stays held until `expiresAt`; call close() again after
 * that to end it on chain.
 */
export class TabCloseDeferredError extends Error {
  readonly code = 'tab_close_deferred';

  constructor(
    /** Unix seconds the Tab expires. */
    public readonly expiresAt: number,
    detail: string,
  ) {
    const at = new Date(expiresAt * 1000).toISOString();
    super(
      `The Tab could not close now (${detail}). Its cap stays held until the Tab expires at ${at}; ` +
        'call close() again after that time to end it on chain.',
    );
    this.name = 'TabCloseDeferredError';
  }
}
