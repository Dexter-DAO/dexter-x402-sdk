/**
 * Step-3a buyer orchestration: pay a URL through a Tab with zero seller
 * knowledge. Resolution + lifecycle only: composes resolveTabOffer, openTab
 * and payAndFetch.
 *
 * The caller owns close(): Tabs spread billing across requests, so this
 * function never closes the Tab it returns, including when payment fails
 * after the Tab opened (tab is non-null there).
 *
 * Request count: two unpaid requests precede the paid one (resolveTabOffer's
 * probe, then payAndFetch's own). Sellers see the extra probes as ordinary
 * 402s.
 */
import type {
  Tab,
  HumanAmount,
  OpenTabOptions,
} from './types';
import type { PayResult } from '../payment/types';
import { payAndFetch } from '../payment';
import { openTab, humanToAtomic, TabImpl } from './tab';
import { resolveTabOffer } from './resolve';

export interface PayUrlWithTabOptions {
  /** The buyer's principal, operator, permission and operator key. */
  account: OpenTabOptions['account'];
  /** A `@solana/kit` RPC for the kit's reads. */
  rpc: OpenTabOptions['rpc'];
  /** Required: `send: createTabSender({ rpc, feePayer })` from `@dexterai/account/tabs`. */
  send: OpenTabOptions['send'];
  /** Max single-voucher spend (human units). Quotes above this are refused. */
  perUnitCap: HumanAmount;
  /** The cap of a Tab this call opens (human units). */
  totalCap: HumanAmount;
  sessionDuration?: number;
  /** `'own'` (default) or `{ lender }`. Forwarded to openTab. */
  funding?: OpenTabOptions['funding'];
  feePayer?: OpenTabOptions['feePayer'];
  /** Durable order-number store, forwarded to openTab (required; never in-memory). */
  numbers: OpenTabOptions['numbers'];
  /**
   * Open-Tab registry keyed by seller principal. Pass the same Map across
   * calls to reuse one open Tab per seller. Newly opened Tabs are added.
   */
  tabs?: Map<string, Tab>;
}

export interface PayUrlWithTabResult {
  result: PayResult;
  /** The tab used — caller owns close(). Null when nothing was paid. */
  tab: Tab | null;
}

export async function payUrlWithTab(
  url: string,
  init: RequestInit = {},
  opts: PayUrlWithTabOptions,
): Promise<PayUrlWithTabResult> {
  const resolved = await resolveTabOffer(url, init);

  if (resolved.kind === 'free') {
    return { result: { ok: true, paid: false, response: resolved.response }, tab: null };
  }
  if (resolved.kind === 'no_tab') {
    return {
      result: {
        ok: false,
        reason: 'no_payment_options',
        detail: `no tab option offered (schemes: ${resolved.schemesOffered.join(', ')})`,
      },
      tab: null,
    };
  }
  if (resolved.kind === 'error') {
    return { result: { ok: false, reason: 'error', detail: resolved.detail }, tab: null };
  }
  const { offer } = resolved;

  // Refuse before any chain action when the seller quotes above the
  // caller's per-request authorization.
  const perUnitCapAtomic = BigInt(humanToAtomic(opts.perUnitCap));
  if (BigInt(offer.amountAtomic) > perUnitCapAtomic) {
    return {
      result: {
        ok: false,
        reason: 'budget_exceeded',
        detail: `seller quotes ${offer.amountAtomic} atomic; perUnitCap allows ${perUnitCapAtomic}`,
      },
      tab: null,
    };
  }

  // One Tab per seller: reuse an open one, else open under the seller's
  // standing offer from the 402. A Tab opened for this URL asks this URL for
  // its final bill at close().
  let tab = opts.tabs?.get(offer.payTo);
  if (!tab || !tab.state.isOpen) {
    tab = await openTab({
      account: opts.account,
      rpc: opts.rpc,
      send: opts.send,
      network: 'solana:mainnet',
      seller: offer.payTo,
      offer: offer.offer,
      perUnitCap: opts.perUnitCap,
      totalCap: opts.totalCap,
      sessionDuration: opts.sessionDuration,
      funding: opts.funding,
      feePayer: opts.feePayer,
      numbers: opts.numbers,
      closeUrl: url,
    });
    opts.tabs?.set(offer.payTo, tab);
  } else if (tab instanceof TabImpl) {
    tab.noteSellerUrl(url);
  }

  // Empty WalletSet is deliberate: the tab path needs no wallet, and a tab
  // that can't pay must FAIL here, never silently fall back to 'exact'.
  // Known legibility gap: an EXHAUSTED reused tab surfaces as
  // 'no_payment_options' ("got: tab") because signNextVoucher's refusal
  // falls through to the wallet-less generic path. Check tab.state.remaining
  // when recovering.
  const result = await payAndFetch(url, init, {}, { tab });
  return { result, tab };
}
