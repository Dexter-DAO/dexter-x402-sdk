/**
 * Dual-rail tab seller: ONE middleware advertising BOTH payment rails in a
 * single standard x402 v2 402 challenge —
 *
 *   scheme 'tab'   — agents open an Account Tab and stream vouchers
 *   scheme 'exact' — one-shot buyers (and catalog verifiers, which cannot
 *                    open tabs) pay per request
 *
 * Compose as the ONLY payment middleware on the route:
 *
 *   app.get('/paid/x', tabOrExactMiddleware({ ... }), handler);
 *
 * In the handler: `(req as X402Request).x402` set -> the request was paid
 * via exact (respond normally); otherwise `requireTab(req)` -> tab rail
 * (charge via openSse meter).
 *
 * SECURITY: the exact rail passes requirements EXPLICITLY to verify/settle
 * (built from OUR configured amount). X402Server's no-requirements fallback
 * rebuilds them from the BUYER'S header amount on cache miss — an
 * underpayment hole this middleware must never take (pinned in dual.test.ts).
 */
import type { RequestHandler } from 'express';
import { PublicKey } from '@solana/web3.js';

import { createX402Server, type X402Server } from '../../server/x402-server';
import type { X402Request } from '../../server/middleware';
import { encodeBase64Json } from '../../utils';
import { tabMiddleware, TAB_VOUCHER_HEADER, type TabMiddlewareConfig } from './middleware';
import type { TabMiddlewareOptions } from './types';
import { buildTabAccept, resolveTabAcceptBasis } from './challenge';
import type { HumanAmount, TabNetworkId } from '../types';

export interface TabOrExactConfig {
  /** A `@solana/kit` RPC for the tab rail's Tab reads. */
  rpc: TabMiddlewareConfig['rpc'];
  /** The seller's standing offer address (advertised in the tab entry). */
  offer: string;
  /** The seller's billing key: signs the tab rail's bills. */
  billingKey: TabMiddlewareConfig['billingKey'];
  /** Pays the tab rail's bill fees. */
  feePayer: TabMiddlewareConfig['feePayer'];
  /** Lands the tab rail's bills. */
  /** Required: `send: createTabSender({ rpc, feePayer })` from `@dexterai/account/tabs`. */
  send: TabMiddlewareConfig['send'];
  /** Seller address: the tab rail's principal and the exact rail's payTo. */
  sellerPubkey: string | PublicKey;
  network: TabNetworkId;
  /** Price per request, human units — identical on both rails. */
  perUnit: HumanAmount;
  /** Facilitator for the exact rail only. A Tab has no facilitator step. */
  facilitatorUrl?: string;
  description?: string;
  /** Durable seller-owned tab ledger. Required by production safety modes. */
  ledger?: TabMiddlewareOptions['ledger'];
  /** See TabMiddlewareOptions. Explicit outside exact test/development NODE_ENV. */
  ledgerSafetyMode?: TabMiddlewareOptions['ledgerSafetyMode'];
  /** Maximum stream lease duration before crash takeover is permitted. */
  leaseTtlMs?: TabMiddlewareOptions['leaseTtlMs'];
  /** The tab rail's billing dial, forwarded to `tabMiddleware` (see `TabMiddlewareOptions.lockCadence`). */
  lockCadence?: TabMiddlewareOptions['lockCadence'];
}

export function tabOrExactMiddleware(config: TabOrExactConfig): RequestHandler {
  const basis = resolveTabAcceptBasis('tabOrExactMiddleware', config);
  const { caip2, payTo, amountAtomic } = basis;

  // The tab entry is built locally (no facilitator); the exact server builds,
  // verifies and settles the exact rail, always with explicit requirements
  // (see file header).
  const exactServer: X402Server = createX402Server({
    payTo,
    network: caip2,
    scheme: 'exact',
    facilitatorUrl: config.facilitatorUrl,
  });
  const tabRail = tabMiddleware({
    rpc: config.rpc,
    sellerPubkey: payTo,
    offer: config.offer,
    billingKey: config.billingKey,
    feePayer: config.feePayer,
    send: config.send,
    network: config.network,
    perUnit: config.perUnit,
    ledger: config.ledger,
    ledgerSafetyMode: config.ledgerSafetyMode,
    leaseTtlMs: config.leaseTtlMs,
    lockCadence: config.lockCadence,
  });

  return async (req, res, next) => {
    // Rail 1: tab voucher -> the proven tab middleware owns it end-to-end.
    if (req.headers[TAB_VOUCHER_HEADER]) return tabRail(req, res, next);

    const resourceUrl = `${req.protocol}://${req.get('host')}${req.originalUrl}`;

    // Rail 2: exact payment -> verify + settle inline, explicit requirements.
    const paymentSignature = req.headers['payment-signature'] as string | undefined;
    if (paymentSignature) {
      // Building the accept can hit the facilitator (/supported, cached after
      // first success). That failing is the SAME transient condition the
      // challenge path maps to 503 — a paying buyer must not get a 500 for a
      // cold-start facilitator blip.
      let accept;
      try {
        accept = await exactServer.getPaymentAccept({
          amountAtomic,
          resourceUrl,
          description: config.description,
        });
      } catch (err) {
        const detail = (err as { message?: string })?.message ?? String(err);
        res
          .status(503)
          .set({ 'Retry-After': '5' })
          .json({ error: 'challenge_unavailable', detail });
        return;
      }
      try {
        const verify = await exactServer.verifyPayment(paymentSignature, accept);
        if (!verify.isValid) {
          res.status(402).json({
            error: 'Payment verification failed',
            reason: verify.invalidReason,
          });
          return;
        }
        const settle = await exactServer.settlePayment(paymentSignature, accept);
        if (!settle.success) {
          res.status(402).json({
            error: 'Payment settlement failed',
            reason: settle.errorReason,
          });
          return;
        }
        (req as X402Request).x402 = {
          transaction: settle.transaction!,
          payer: verify.payer ?? '',
          network: settle.network || caip2,
        };
        res.setHeader('PAYMENT-RESPONSE', encodeBase64Json({
          success: true,
          transaction: settle.transaction!,
          network: settle.network || caip2,
          payer: verify.payer ?? '',
        }));
        return next();
      } catch {
        res.status(500).json({ error: 'Payment processing error' });
        return;
      }
    }

    // Rail 0: no payment at all -> ONE merged challenge, tab listed FIRST.
    // The body carries `accepts` too (unlike tabChallengeMiddleware's `{}`):
    // catalog ingestion reads bodies, not just headers.
    try {
      const exactReqs = await exactServer.buildRequirements({
        amountAtomic,
        resourceUrl,
        description: config.description,
      });
      const merged = { ...exactReqs, accepts: [buildTabAccept(basis), ...exactReqs.accepts] };
      res
        .set({ 'PAYMENT-REQUIRED': encodeBase64Json(merged) })
        .status(402)
        .json({ error: 'Payment required', accepts: merged.accepts, resource: merged.resource });
    } catch (err) {
      // Transient (facilitator unreachable while building the exact entry):
      // 503 + Retry-After, same contract as tabChallengeMiddleware.
      const detail = (err as { message?: string })?.message ?? String(err);
      res
        .status(503)
        .set({ 'Retry-After': '5' })
        .json({ error: 'challenge_unavailable', detail });
    }
  };
}
