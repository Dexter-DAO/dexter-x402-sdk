/**
 * Step-3a URL resolution: given ONLY a URL, discover the tab counterparty
 * and the seller's standing offer from the resource's own standard x402 v2
 * 402 challenge. Both always come off the wire, never from the caller.
 * Everything else about the offer (price list, limits, life, fee, billing
 * authority) is read from chain with the kit's `readTabOffer`.
 */
import { PublicKey } from '@solana/web3.js';
import { parseV2Challenge } from '../payment/v2-challenge';

export interface TabOffer {
  /** Seller principal (base58) read from the challenge's payTo. */
  payTo: string;
  /** The seller's standing offer address (base58), from the tab entry's `extra.offer`. */
  offer: string;
  /** Atomic per-request amount the seller quoted (maxAmountRequired). */
  amountAtomic: string;
  asset: string;
  /** CAIP-2 network from the challenge (x402 v2 form). */
  networkCaip2: string;
  /** Preserved verbatim from accepts[].extra for policy-aware callers. */
  voucherHeader?: string;
  termsVersion?: string;
  acceptanceRule?: string;
  resourceUrl?: string;
}

export type TabOfferResult =
  | { kind: 'offer'; offer: TabOffer }
  /** The resource answered without demanding payment. `response` is the
   *  LIVE probe response — the caller owns consuming (or cancelling) its
   *  body, same contract as payAndFetch's unpaid branch. */
  | { kind: 'free'; response: Response }
  | { kind: 'no_tab'; schemesOffered: string[] }
  | { kind: 'error'; detail: string };

/**
 * Probe a URL and resolve its tab payment offer. Sends the caller's
 * method/headers (and a string body, mirroring payAndFetch's probe rules)
 * WITHOUT any payment attached; a paying caller follows up via
 * payUrlWithTab. Never throws for an expected failure.
 */
export async function resolveTabOffer(
  url: string,
  init: RequestInit = {},
  fetchImpl: typeof fetch = fetch,
): Promise<TabOfferResult> {
  const probeInit: RequestInit = {
    method: init.method ?? 'GET',
    headers: init.headers,
  };
  if (typeof init.body === 'string') probeInit.body = init.body;

  let res: Response;
  try {
    res = await fetchImpl(url, probeInit);
  } catch (err: unknown) {
    const e = err as { message?: string };
    return { kind: 'error', detail: `probe failed: ${e?.message ?? String(err)}` };
  }

  if (res.status !== 402) {
    if (res.ok) return { kind: 'free', response: res };
    return { kind: 'error', detail: `probe returned HTTP ${res.status}` };
  }

  const challenge = await parseV2Challenge(res);
  if (!challenge) {
    return {
      kind: 'error',
      detail: 'the 402 carries no x402 v2 PAYMENT-REQUIRED challenge',
    };
  }

  // Pick-first selection, matching v2-strategy's option picking: the FIRST
  // svm tab option wins. Sellers list options in preference order; a caller
  // that needs to compare amounts across options reads the challenge itself.
  const tabOption = challenge.options.find(
    (o) => o.scheme === 'tab' && o.network.family === 'svm',
  );
  if (!tabOption) {
    return { kind: 'no_tab', schemesOffered: challenge.options.map((o) => o.scheme) };
  }

  try {
    new PublicKey(tabOption.payTo); // reject before anything opens a tab to it
  } catch {
    return {
      kind: 'error',
      detail: `tab option payTo is not a valid Solana pubkey: "${tabOption.payTo}"`,
    };
  }
  const offerAddress = tabOption.extra?.offer;
  if (typeof offerAddress !== 'string') {
    return {
      kind: 'error',
      detail: 'tab option carries no standing offer address (extra.offer); the seller runs a pre-Account Tab',
    };
  }
  try {
    new PublicKey(offerAddress);
  } catch {
    return {
      kind: 'error',
      detail: `tab option extra.offer is not a valid Solana address: "${offerAddress}"`,
    };
  }

  return {
    kind: 'offer',
    offer: {
      payTo: tabOption.payTo,
      offer: offerAddress,
      amountAtomic: tabOption.amount,
      asset: tabOption.asset,
      networkCaip2: tabOption.network.caip2,
      ...(typeof tabOption.extra?.voucherHeader === 'string'
        ? { voucherHeader: tabOption.extra.voucherHeader }
        : {}),
      ...(typeof tabOption.extra?.termsVersion === 'string'
        ? { termsVersion: tabOption.extra.termsVersion }
        : {}),
      ...(typeof tabOption.extra?.acceptanceRule === 'string'
        ? { acceptanceRule: tabOption.extra.acceptanceRule }
        : {}),
      resourceUrl: challenge.resourceUrl,
    },
  };
}
