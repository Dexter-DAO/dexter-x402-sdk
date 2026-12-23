/**
 * Step-3b pre-flight resolution: resolve a URL to its Tab offer terms without
 * paying. Built on resolveTabOffer (the standard-402 read); adds the
 * human-denominated price and the Tab's settlement descriptor so a directory,
 * a consent UI or a decide-before-call agent can show what a Tab to this URL
 * means before any chain action.
 *
 * One network round-trip per URL (the 402 probe). The rest of the offer
 * (price list, limits, life, the seller's fee rate, billing authority) is on
 * chain: read it with `readTabOffer(rpc, terms.offer)` from
 * `@dexterai/account/tabs`.
 *
 * Pass a caller-owned `cache` Map to browse many URLs cheaply; the caller
 * decides when entries go stale.
 */
import { resolveTabOffer, type TabOffer } from './resolve';
import { atomicToHuman } from './amounts';
import { USDC_MINT } from '../constants';

/**
 * What a 402's tab entry offers, in human terms. Named `TabOfferTerms` so it
 * never collides with the program's `TabTerms` (a Tab's committed terms),
 * which `@dexterai/account/tabs` exports under that name.
 */
export interface TabOfferTerms {
  /** Seller principal (base58), read off the wire, never caller-supplied. */
  counterparty: string;
  /** The seller's standing offer address (base58), read off the wire. */
  offer: string;
  /**
   * Per-request price the seller quoted. `human` is USDC-denominated
   * (6 decimals), guaranteed by the USDC-only guard in resolveTabTerms; a
   * non-USDC tab offer resolves to kind 'error'. `atomic` is authoritative.
   */
  perRequest: { atomic: string; human: string };
  asset: string;
  network: { caip2: string };
  scheme: 'tab';
  /**
   * How a Dexter Tab settles. These are properties of a Running Tab, not
   * seller settings: the buyer's cap is held when the Tab is opened, the
   * seller bills on chain at its own cadence with its own billing key, and
   * money moves when a bill is collected. Funds never pass through Dexter.
   */
  settlement: {
    custody: 'non-custodial';
    capHeld: 'at-open';
    billing: 'seller-cadence';
    moneyMoves: 'at-collection';
  };
  /**
   * A Running Tab always sits under a credit line. Paying from one's own cash
   * (the buyer's own line, no interest) is the default; a lender's line is the
   * explicit other case, with the lender's consent from its standing terms.
   */
  credit: { underCreditLine: true; defaultFunding: 'own' };
  resourceUrl?: string;
}

/**
 * @deprecated Renamed to {@link TabOfferTerms}. `@dexterai/account/tabs`
 * exports a different `TabTerms` (a Tab's committed terms); x402 never
 * re-exports that one, so this alias cannot be confused with it.
 */
export type TabTerms = TabOfferTerms;

export type TabTermsResult =
  | { kind: 'terms'; terms: TabOfferTerms }
  /** Resource answered without demanding payment; caller owns the live body. */
  | { kind: 'free'; response: Response }
  | { kind: 'no_tab'; schemesOffered: string[] }
  | { kind: 'error'; detail: string };

export interface ResolveTabTermsOptions {
  /** Caller-owned cache keyed by URL. Only 'terms' results are cached. */
  cache?: Map<string, TabOfferTerms>;
  fetchImpl?: typeof fetch;
}

function offerToTerms(offer: TabOffer): TabOfferTerms {
  return {
    counterparty: offer.payTo,
    offer: offer.offer,
    perRequest: { atomic: offer.amountAtomic, human: atomicToHuman(offer.amountAtomic) },
    asset: offer.asset,
    network: { caip2: offer.networkCaip2 },
    scheme: 'tab',
    settlement: {
      custody: 'non-custodial',
      capHeld: 'at-open',
      billing: 'seller-cadence',
      moneyMoves: 'at-collection',
    },
    credit: { underCreditLine: true, defaultFunding: 'own' },
    ...(offer.resourceUrl !== undefined ? { resourceUrl: offer.resourceUrl } : {}),
  };
}

/**
 * Resolve a URL's Tab offer terms without paying. Never throws for expected
 * failures (same contract as resolveTabOffer).
 */
export async function resolveTabTerms(
  url: string,
  init: RequestInit = {},
  opts: ResolveTabTermsOptions = {},
): Promise<TabTermsResult> {
  const cached = opts.cache?.get(url);
  if (cached) return { kind: 'terms', terms: cached };

  const result = await resolveTabOffer(url, init, opts.fetchImpl ?? fetch);
  if (result.kind !== 'offer') return result;

  // Terms are for humans (consent UIs, directories): a 9-decimal asset
  // rendered with USDC's 6 decimals would misprice by 1000x. The Tab settles
  // USDC only today, so anything else is refused rather than mis-rendered.
  if (result.offer.asset !== USDC_MINT) {
    return {
      kind: 'error',
      detail: `tab offer asset is not USDC ("${result.offer.asset}"); refusing to render a human price`,
    };
  }

  const terms = offerToTerms(result.offer);
  opts.cache?.set(url, terms);
  return { kind: 'terms', terms };
}
