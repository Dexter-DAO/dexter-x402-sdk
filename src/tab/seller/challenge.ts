/**
 * The discovery half of a Tab seller: answer voucher-less requests with a
 * standard x402 v2 402 challenge advertising scheme 'tab', so a stranger's
 * agent can resolve the seller and its standing offer off the wire. Compose
 * BEFORE tabMiddleware:
 *
 *   app.get('/paid/x',
 *     tabChallengeMiddleware({ sellerPubkey, offer, network, perUnit }),
 *     tabMiddleware({ ... }),
 *     handler);
 *
 * Requests carrying x-tab-voucher fall through to tabMiddleware untouched.
 * The tab entry carries the seller's principal as `payTo` and its standing
 * offer address as `extra.offer`; everything else about the offer (price
 * list, limits, life, fee, billing authority) the buyer reads from chain. No
 * facilitator is consulted: a Tab has no facilitator step.
 *
 * The challenge emits the CAIP-2 network form (x402 v2); the SDK-internal
 * 'solana:mainnet' alias is not standard and buyers drop it.
 */
import type { RequestHandler } from 'express';
import { PublicKey } from '@solana/web3.js';

import { SOLANA_MAINNET_NETWORK, USDC_MINT } from '../../constants';
import { encodeBase64Json } from '../../utils';
import type { PaymentAccept, PaymentRequired } from '../../types';
import { TAB_VOUCHER_HEADER } from './middleware';
import { humanToAtomic, USDC_DECIMALS } from '../amounts';
import {
  HOSTED_TAB_ACCEPTANCE_RULE,
  HOSTED_TAB_TERMS_VERSION,
  HOSTED_TAB_VOUCHER_HEADER,
} from '../hosted-terms';
import type { HumanAmount, TabNetworkId } from '../types';

export interface TabChallengeConfig {
  /** The seller's principal, advertised as `payTo`. */
  sellerPubkey: string | PublicKey;
  /** The seller's standing offer address, advertised as `extra.offer`. */
  offer: string;
  /** Tab network id ('solana:mainnet'); mapped to CAIP-2 on the wire. */
  network: TabNetworkId;
  /** Per-request price in human units; advertised as the amount. */
  perUnit: HumanAmount;
  description?: string;
}

const NETWORK_TO_CAIP2: Partial<Record<TabNetworkId, string>> = {
  'solana:mainnet': SOLANA_MAINNET_NETWORK,
};

/** @internal Validated pieces of a tab entry, resolved once at construction. */
export interface TabAcceptBasis {
  caip2: string;
  payTo: string;
  offer: string;
  amountAtomic: string;
}

/** @internal Resolve and validate a tab seller's challenge inputs. */
export function resolveTabAcceptBasis(
  name: string,
  config: Pick<TabChallengeConfig, 'sellerPubkey' | 'offer' | 'network' | 'perUnit'>,
): TabAcceptBasis {
  const caip2 = NETWORK_TO_CAIP2[config.network];
  if (!caip2) {
    throw new Error(`${name}: unsupported network "${config.network}"`);
  }
  const payTo =
    typeof config.sellerPubkey === 'string'
      ? config.sellerPubkey
      : config.sellerPubkey.toBase58();
  new PublicKey(payTo); // validate at construction, not per request
  new PublicKey(config.offer);
  return { caip2, payTo, offer: config.offer, amountAtomic: humanToAtomic(config.perUnit) };
}

/** @internal The tab entry of a 402. */
export function buildTabAccept(basis: TabAcceptBasis): PaymentAccept {
  return {
    scheme: 'tab',
    network: basis.caip2,
    amount: basis.amountAtomic,
    maxAmountRequired: basis.amountAtomic,
    asset: USDC_MINT,
    payTo: basis.payTo,
    maxTimeoutSeconds: 60,
    extra: {
      offer: basis.offer,
      decimals: USDC_DECIMALS,
      voucherHeader: HOSTED_TAB_VOUCHER_HEADER,
      termsVersion: HOSTED_TAB_TERMS_VERSION,
      acceptanceRule: HOSTED_TAB_ACCEPTANCE_RULE,
    },
  };
}

export function tabChallengeMiddleware(config: TabChallengeConfig): RequestHandler {
  const basis = resolveTabAcceptBasis('tabChallengeMiddleware', config);

  return (req, res, next) => {
    if (req.headers[TAB_VOUCHER_HEADER]) return next();
    const requirements: PaymentRequired = {
      x402Version: 2,
      resource: {
        url: `${req.protocol}://${req.get('host')}${req.originalUrl}`,
        description: config.description,
        mimeType: 'application/json',
      },
      accepts: [buildTabAccept(basis)],
      error: 'Payment required',
    };
    res.set({ 'PAYMENT-REQUIRED': encodeBase64Json(requirements) }).status(402).json({});
  };
}
