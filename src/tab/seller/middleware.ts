/**
 * Express middleware for accepting Tab vouchers.
 *
 * Wire shape:
 *   - The buyer sends each paid request with header `X-Tab-Voucher:
 *     <base64-json>`: the voucher payload (Tab address, cumulative amount,
 *     sequence, quantities, notAfter, reference), the voucher key and the
 *     signature.
 *   - For every voucher the middleware reads the Tab on chain (`readTab`),
 *     checks it is this seller's Tab under this seller's offer
 *     (`checkTabForSeller`), and verifies the voucher against it
 *     (`verifyTabVoucher`): signature, voucher key, forward rule, cap,
 *     `notAfter`, sequence, and the voucher key's last billable moment.
 *   - It then takes the channel's single-stream lease, persists the voucher
 *     in the ChannelLedger and puts a `SellerTab` on `req.tab`.
 *   - It bills on chain itself with the seller's billing key: at the
 *     `lockCadence` threshold, when each response ends, and at once when the
 *     Tab's voucher key is stopping. No facilitator is involved.
 *   - A request carrying `x-tab-close: final-bill` is the buyer asking the
 *     seller to close: the middleware sends the final bill and answers with
 *     its result instead of running the route.
 */

import type { Request, Response, NextFunction, RequestHandler } from 'express';
import { PublicKey } from '@solana/web3.js';

import type { HumanAmount, AtomicAmount } from '../types';
import type { SellerTab, TabMiddlewareOptions } from './types';
import { InvalidVoucherError } from './types';
import { ScopeViolationError } from './verify';
import {
  ChannelLeaseLostError,
  InMemoryChannelLedger,
  normalizeLeaseTtlMs,
  type ChannelLedger,
  type ChannelLedgerEntry,
  type ChannelLedgerUpdater,
  type ChannelLease,
} from './channel-ledger';
import { atomicToHuman, humanToAtomic } from '../amounts';
import { TAB_CLOSE_HEADER, TAB_CLOSE_REQUEST } from '../tab';
import {
  kitRefusalCode,
  loadAccountTabs,
  type AccountTabsKit,
  type AccountTabState,
  type SignedVoucher,
  type TabSigner,
  type TabsRpc,
  type TabTransactionSender,
  type VoucherKeyStatus,
} from '../account-tabs';
import { MalformedVoucherError, deserializeSignedVoucher, sameVoucher } from '../voucher-codec';
import { billTabNow, maybeBillTab, type BillingCadence, type BillingContext, type BillReason } from './billing';

// ── Augmented Express request type ─────────────────────────────────────

declare module 'express-serve-static-core' {
  interface Request {
    tab?: SellerTab;
  }
}

// ── Configuration ──────────────────────────────────────────────────────

export interface TabMiddlewareConfig extends TabMiddlewareOptions {
  /** A `@solana/kit` RPC: the middleware reads each voucher's Tab with it. */
  rpc: TabsRpc;
  /** The seller's principal address. Every Tab served must be this seller's. */
  sellerPubkey: string | PublicKey;
  /** The seller's standing offer address. Every Tab served must be under it. */
  offer: string;
  /** The seller's billing key: signs every bill. */
  billingKey: TabSigner;
  /** Pays the bills' transaction fees. */
  feePayer: TabSigner;
  /** Lands a prepared transaction and returns its signature. */
  send: TabTransactionSender;
}

/** Header the buyer sends with each paid request. Base64 JSON voucher envelope. */
export const TAB_VOUCHER_HEADER = 'x-tab-voucher';

class ResponseTerminatedError extends Error {
  constructor() {
    super('response terminated before tab admission completed');
    this.name = 'ResponseTerminatedError';
  }
}

function resolveLedgerSafetyMode(
  configured: TabMiddlewareOptions['ledgerSafetyMode'],
): NonNullable<TabMiddlewareOptions['ledgerSafetyMode']> {
  if (configured !== undefined) return configured;
  if (process.env.NODE_ENV === 'test' || process.env.NODE_ENV === 'development') {
    return 'development';
  }
  throw new Error(
    'tab seller ledgerSafetyMode must be explicit outside NODE_ENV=test/development; ' +
      'choose production-single-instance or production-multi-instance for deployment',
  );
}

function assertLedgerSafety(
  ledger: ChannelLedger,
  mode: NonNullable<TabMiddlewareOptions['ledgerSafetyMode']>,
): void {
  if (![
    'development',
    'production-single-instance',
    'production-multi-instance',
  ].includes(mode)) {
    throw new Error(`invalid tab seller ledgerSafetyMode: ${String(mode)}`);
  }
  const capabilities = ledger.capabilities;
  if (!capabilities || capabilities.conditionalWrites !== true) {
    throw new Error(
      'tab seller ledger must declare conditional owner-token/fence writes',
    );
  }
  if (mode !== 'development' && !capabilities.restartSafe) {
    throw new Error(
      `tab seller ${mode} requires restart-safe durable ledger state; ` +
        `${capabilities.adapter} is not restart-safe`,
    );
  }
  if (mode !== 'development' && !capabilities.canonicalChannelIds) {
    throw new Error(
      `tab seller ${mode} requires the legacy channel-id alias migration or an empty-store proof; ` +
        `${capabilities.adapter} has no canonical channel-id cutover acknowledgement`,
    );
  }
  if (mode === 'production-multi-instance' && !capabilities.multiInstanceSafe) {
    throw new Error(
      `tab seller production-multi-instance requires cross-process atomic fencing; ` +
        `${capabilities.adapter} is single-instance only`,
    );
  }
}

// ── SellerTab implementation ───────────────────────────────────────────

export interface SellerTabFacts {
  channelId: string;
  network: TabMiddlewareOptions['network'];
  voucherKey: Uint8Array;
  voucherKeyStatus: VoucherKeyStatus;
  lastBillableAt: number | null;
  cumulativeAtomic: bigint;
  deliveredBaselineAtomic: bigint;
}

export class SellerTabImpl implements SellerTab {
  readonly channelId: string;
  readonly network: TabMiddlewareOptions['network'];
  readonly voucherKey: Uint8Array;
  readonly voucherKeyStatus: VoucherKeyStatus;
  readonly lastBillableAt: number | null;
  private cumulativeAtomic: bigint;
  private readonly deliveredBaselineAtomic: bigint;

  constructor(
    facts: SellerTabFacts,
    private readonly recordDeliveredImpl: (incrementAtomic: string) => Promise<void>,
    private readonly chargeImpl: (incrementHuman: HumanAmount) => Promise<void>,
  ) {
    this.channelId = facts.channelId;
    this.network = facts.network;
    this.voucherKey = facts.voucherKey;
    this.voucherKeyStatus = facts.voucherKeyStatus;
    this.lastBillableAt = facts.lastBillableAt;
    this.cumulativeAtomic = facts.cumulativeAtomic;
    this.deliveredBaselineAtomic = facts.deliveredBaselineAtomic;
  }

  /** @deprecated Use `voucherKey`; the same bytes. */
  get sessionPublicKey(): Uint8Array {
    return this.voucherKey;
  }

  cumulative(): HumanAmount {
    return atomicToHuman(this.cumulativeAtomic.toString());
  }

  deliveredCumulative(): HumanAmount {
    return atomicToHuman(this.deliveredBaselineAtomic.toString());
  }

  async recordDelivered(incrementAtomic: AtomicAmount): Promise<void> {
    return this.recordDeliveredImpl(incrementAtomic);
  }

  bumpCumulative(toAtomic: bigint): void {
    this.cumulativeAtomic = toAtomic;
  }

  async charge(incrementHuman: HumanAmount): Promise<void> {
    return this.chargeImpl(incrementHuman);
  }
}

// ── Voucher decoding and checking ──────────────────────────────────────

function decodeVoucherHeader(header: unknown): SignedVoucher {
  if (typeof header !== 'string' || header.length === 0) {
    throw new InvalidVoucherError('signature_invalid', `missing ${TAB_VOUCHER_HEADER} header`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(header, 'base64').toString('utf8'));
  } catch {
    throw new InvalidVoucherError('signature_invalid', 'malformed base64 JSON');
  }
  try {
    return deserializeSignedVoucher(parsed);
  } catch (error) {
    throw new InvalidVoucherError('signature_invalid', (error as Error).message);
  }
}

/** Map a kit refusal to the middleware's 402 reason. KIT-SHAPE: the codes. */
function refusalReason(code: string | undefined): InvalidVoucherError['reason'] {
  switch (code) {
    case 'signature_invalid':
    case 'wrong_key':
      return 'signature_invalid';
    case 'not_forward':
    case 'sequence':
      return 'non_monotonic';
    case 'above_cap':
    case 'quantity_above_max':
      return 'cap_exceeded';
    case 'key_stopped':
    case 'past_last_billable':
      return 'voucher_key_stopped';
    case 'not_after':
    case 'expired':
      return 'tab_expired';
    case 'wrong_seller':
    case 'wrong_offer':
      return 'wrong_counterparty';
    default:
      return 'voucher_refused';
  }
}

function nowUnix(): number {
  return Math.floor(Date.now() / 1000);
}

/** Unix seconds as a number, or null. */
function lastBillableUnix(state: AccountTabState): number | null {
  return state.lastBillableAt === null ? null : Number(state.lastBillableAt);
}

/**
 * Refuse a voucher whose key can no longer be billed against. The kit's
 * verifier refuses these too (ruled); this check keeps the refusal typed and
 * cheap before anything else runs.
 */
function assertKeyBillable(state: AccountTabState): void {
  if (state.voucherKeyStatus === 'stopped') {
    throw new InvalidVoucherError('voucher_key_stopped', 'the Tab\'s voucher key is stopped');
  }
  const last = lastBillableUnix(state);
  if (last !== null && nowUnix() >= last) {
    throw new InvalidVoucherError(
      'voucher_key_stopped',
      `the Tab's voucher key stopped being billable at ${last}`,
    );
  }
}

/** Read the voucher's Tab and check it is this seller's, under this offer. */
async function readSellersTab(
  kit: AccountTabsKit,
  config: TabMiddlewareConfig,
  seller: string,
  channelId: string,
): Promise<AccountTabState> {
  let state: AccountTabState;
  try {
    state = await kit.readTab(config.rpc, channelId);
  } catch (error) {
    // A kit refusal (no such Tab, wrong owner, wrong layout) is the buyer's;
    // anything else (an RPC outage) is the seller's and goes to next(err).
    if (kitRefusalCode(error) !== undefined) {
      throw new InvalidVoucherError('voucher_refused', (error as Error).message);
    }
    throw error;
  }
  try {
    kit.checkTabForSeller(state, { seller, offer: config.offer });
  } catch (error) {
    throw new InvalidVoucherError('wrong_counterparty', (error as Error).message);
  }
  return state;
}

/**
 * Verify a voucher against the Tab, the seller's last accepted voucher and
 * the per-voucher limit. Returns the cumulative and the increment over the
 * higher of the chain's billed frontier and the last accepted voucher.
 */
function verifyVoucher(
  kit: AccountTabsKit,
  state: AccountTabState,
  voucher: SignedVoucher,
  lastAccepted: SignedVoucher | null,
  maxPerVoucherAtomic: bigint,
): { cumulative: bigint; increment: bigint } {
  if (!state.isOpen || state.finalBilled) {
    throw new InvalidVoucherError('tab_closed', `Tab ${state.address} is closed`);
  }
  if (BigInt(nowUnix()) >= state.expiresAt) {
    throw new InvalidVoucherError('tab_expired', `Tab ${state.address} expired at ${state.expiresAt}`);
  }
  assertKeyBillable(state);
  try {
    kit.verifyTabVoucher(state, voucher, lastAccepted ?? undefined);
  } catch (error) {
    throw new InvalidVoucherError(refusalReason(kitRefusalCode(error)), (error as Error).message);
  }
  const cumulative = BigInt(voucher.payload.cumulativeAmount);
  let baseline = state.frontier.price;
  if (lastAccepted) {
    const accepted = BigInt(lastAccepted.payload.cumulativeAmount);
    if (accepted > baseline) baseline = accepted;
    if (
      cumulative < accepted
      || (cumulative === accepted && voucher.payload.sequenceNumber <= lastAccepted.payload.sequenceNumber)
    ) {
      throw new InvalidVoucherError(
        'non_monotonic',
        `voucher ${cumulative}/#${voucher.payload.sequenceNumber} is not forward of the last accepted ` +
          `${accepted}/#${lastAccepted.payload.sequenceNumber}`,
      );
    }
  }
  if (cumulative < baseline) {
    throw new InvalidVoucherError('non_monotonic', `cumulative ${cumulative} is below the billed frontier ${baseline}`);
  }
  const increment = cumulative - baseline;
  if (increment > maxPerVoucherAtomic) {
    throw new ScopeViolationError(
      'cumulative_exceeds_cap',
      `single voucher increment ${increment} exceeds maxPerVoucherAtomic ${maxPerVoucherAtomic}`,
    );
  }
  return { cumulative, increment };
}

// ── The middleware ─────────────────────────────────────────────────────

export function tabMiddleware(config: TabMiddlewareConfig): RequestHandler {
  const ledger: ChannelLedger = config.ledger ?? new InMemoryChannelLedger();
  const ledgerSafetyMode = resolveLedgerSafetyMode(config.ledgerSafetyMode);
  // Construction-time fail-closed gate. A production typo cannot silently
  // turn durable seller revenue state into an in-memory ledger.
  assertLedgerSafety(ledger, ledgerSafetyMode);
  const leaseTtlMs = normalizeLeaseTtlMs(config.leaseTtlMs ?? 300_000);
  const seller = (
    typeof config.sellerPubkey === 'string'
      ? new PublicKey(config.sellerPubkey)
      : config.sellerPubkey
  ).toBase58();
  new PublicKey(config.offer); // validate at construction, not per request
  if (!config.rpc || !config.billingKey || !config.feePayer || typeof config.send !== 'function') {
    throw new Error('tabMiddleware needs rpc, billingKey, feePayer and send');
  }

  const maxPerVoucherAtomic = config.maxPerVoucherAtomic
    ? BigInt(config.maxPerVoucherAtomic)
    : BigInt(humanToAtomic(config.perUnit)) * 100n;

  const cadence: BillingCadence = {
    thresholdAtomic: config.lockCadence?.thresholdAtomic ?? humanToAtomic('0.10'),
    onClose: config.lockCadence?.onClose ?? true,
  };
  const billing: BillingContext = {
    rpc: config.rpc,
    send: config.send,
    billingKey: config.billingKey,
    feePayer: config.feePayer,
  };

  /** Persist a landed bill's cumulative as "last billed" (monotonic). */
  const advanceLastBilled = (billedCumulative: string): ChannelLedgerUpdater => (cur) => {
    if (!cur) throw new Error('channel ledger entry missing while recording a bill');
    const current = BigInt(cur.lastCrystallizedCumulativeAtomic ?? '0');
    return {
      ...cur,
      lastCrystallizedCumulativeAtomic:
        current >= BigInt(billedCumulative) ? current.toString() : billedCumulative,
    };
  };

  return async (req: Request, res: Response, next: NextFunction) => {
    let heldLease: {
      channelId: string;
      lease: ChannelLease;
      releaseStarted: boolean;
    } | null = null;
    let leaseHeartbeat: ReturnType<typeof setInterval> | null = null;
    let leaseRenewal: Promise<void> | null = null;
    let leaseFailure: Error | null = null;
    let responseTerminated = false;
    let assertLeaseActive = async (): Promise<void> => {
      if (leaseFailure) throw leaseFailure;
    };

    const releaseHeldLease = async (): Promise<void> => {
      if (!heldLease || heldLease.releaseStarted) return;
      const held = heldLease;
      held.releaseStarted = true;
      if (leaseHeartbeat) {
        clearInterval(leaseHeartbeat);
        leaseHeartbeat = null;
      }
      if (leaseRenewal) {
        await leaseRenewal.catch(() => undefined);
      }
      try {
        await ledger.releaseLease(held.channelId, heldLease?.lease ?? held.lease);
      } catch (error) {
        // Allow the response error path to retry once. Store failures surface
        // loudly; no in-memory release/fallback is attempted.
        held.releaseStarted = false;
        throw error;
      }
    };
    const onResponseTerminated = () => {
      if (responseTerminated) return;
      responseTerminated = true;
      setImmediate(() => {
        void releaseHeldLease().catch((error) => {
          console.error('[tab/seller] failed to release channel lease on response termination:', error);
        });
      });
    };
    const assertResponseOpen = () => {
      if (responseTerminated) throw new ResponseTerminatedError();
    };
    // Register before any chain read. A close event is one-shot; waiting until
    // after the read can miss it and leave a later-acquired heartbeat renewing
    // a dead request forever.
    res.on('close', onResponseTerminated);
    res.on('finish', onResponseTerminated);
    try {
      // 1. Decode the voucher and read its Tab.
      const voucher = decodeVoucherHeader(req.headers[TAB_VOUCHER_HEADER]);
      const channelId = voucher.payload.channelId;
      const kit = await loadAccountTabs();
      const state = await readSellersTab(kit, config, seller, channelId);
      assertResponseOpen();

      if (req.headers[TAB_CLOSE_HEADER] === TAB_CLOSE_REQUEST) {
        await handleCloseRequest(kit, state, voucher, channelId, res);
        return;
      }

      // 2. Verify against the chain and the durable last accepted voucher
      //    before taking the lease, so an invalid voucher cannot hold a
      //    channel's lease against its real buyer.
      const persisted = await ledger.get(channelId);
      verifyVoucher(kit, state, voucher, persisted?.lastVoucher ?? null, maxPerVoucherAtomic);

      // 3. One live stream per channel: acquire the lease or reject. Closes
      //    the concurrent-same-channel over-delivery rug.
      assertResponseOpen();
      const lease = await ledger.tryAcquireLease(channelId, leaseTtlMs);
      if (!lease) {
        throw new InvalidVoucherError(
          'channel_busy',
          'another stream is live on this channel; tabs serve one stream at a time',
        );
      }
      heldLease = { channelId, lease, releaseStarted: false };
      assertResponseOpen();

      // A live stream may outlast one TTL. Renew the exact owner token + fence
      // every third of the lease window. A renewal failure fails this request
      // closed and destroys the response; every charged chunk is already
      // write-ahead persisted before delivery.
      const heartbeatMs = Math.max(1, Math.floor(leaseTtlMs / 3));
      const renewHeldLease = async (): Promise<void> => {
        if (leaseFailure) throw leaseFailure;
        if (!heldLease || heldLease.releaseStarted) {
          throw new ChannelLeaseLostError(channelId);
        }
        if (leaseRenewal) return leaseRenewal;
        leaseRenewal = (async () => {
          const renewed = await ledger.renewLease(channelId, heldLease!.lease, leaseTtlMs);
          if (heldLease && !heldLease.releaseStarted) heldLease.lease = renewed;
        })()
          .catch((error: unknown) => {
            const failure = error instanceof Error ? error : new Error(String(error));
            leaseFailure = failure;
            console.error(
              `[tab/seller] channel lease renewal FAILED channel=${channelId.slice(0, 12)}…; ` +
                'stream terminated before further delivery:',
              failure,
            );
            if (typeof (res as any).destroy === 'function') {
              (res as any).destroy(failure);
            }
            throw failure;
          })
          .finally(() => {
            leaseRenewal = null;
          });
        return leaseRenewal;
      };
      assertLeaseActive = async (): Promise<void> => {
        if (leaseFailure) throw leaseFailure;
        if (!heldLease || heldLease.releaseStarted) {
          throw new ChannelLeaseLostError(channelId);
        }
        if (heldLease.lease.heldUntilUnixMs - Date.now() <= heartbeatMs) {
          await renewHeldLease();
        }
      };
      leaseHeartbeat = setInterval(() => {
        void renewHeldLease().catch(() => {
          // renewHeldLease records/logs the terminal failure exactly once.
        });
      }, heartbeatMs);
      (leaseHeartbeat as any).unref?.();

      // 4. Ownership is now exclusive. Another process may have accepted a
      //    newer voucher while the chain read was in flight: re-verify against
      //    the durable last voucher before any mutation.
      const prior = await ledger.get(channelId);
      assertResponseOpen();
      if (prior?.lastVoucher && (!persisted?.lastVoucher || !sameVoucher(prior.lastVoucher, persisted.lastVoucher))) {
        verifyVoucher(kit, state, voucher, prior.lastVoucher, maxPerVoucherAtomic);
      }
      const cumulative = BigInt(voucher.payload.cumulativeAmount);

      const persistBackgroundMutation = async (
        updater: ChannelLedgerUpdater,
      ): Promise<ChannelLedgerEntry> => {
        try {
          return await ledger.update(channelId, lease, updater);
        } catch (error) {
          if (!(error instanceof ChannelLeaseLostError)) throw error;
          // A detached bill can finish after the response released its stream
          // lease. Reacquire a short fenced lease only if the channel is idle;
          // never write through another request's ownership.
          const maintenanceLease = await ledger.tryAcquireLease(
            channelId,
            Math.min(leaseTtlMs, 15_000),
          );
          if (!maintenanceLease) throw error;
          try {
            return await ledger.update(channelId, maintenanceLease, updater);
          } finally {
            await ledger.releaseLease(channelId, maintenanceLease);
          }
        }
      };

      // Bills are detached from delivery but must observe one another's
      // durable "last billed" mark: serialize this request's bills, and make
      // each re-read the ledger after the previous one persisted.
      let billTail: Promise<void> = Promise.resolve();
      const queueBill = (reason: BillReason): void => {
        const work = async () => {
          const latest = await ledger.get(channelId);
          if (!latest) return;
          const result = reason === 'threshold'
            ? await maybeBillTab(latest, channelId, billing, cadence)
            : await billTabNow(latest, channelId, billing, reason);
          if (result.billed && result.billedCumulativeAtomic !== undefined) {
            await persistBackgroundMutation(advanceLastBilled(result.billedCumulativeAtomic));
          }
        };
        billTail = billTail.then(work, work).catch((err) => {
          console.error(
            `[tab/seller] billing CRASHED channel=${channelId.slice(0, 12)}… reason=${reason} ` +
              '(not billed; retries at the next delivery or response end):',
            err,
          );
        });
      };

      let responseEndBilled = false;
      const billOnResponseEnd = () => {
        if (!cadence.onClose || responseEndBilled) return;
        responseEndBilled = true;
        queueBill('response-end');
      };
      res.on('close', billOnResponseEnd);
      res.on('finish', billOnResponseEnd);

      // 5. Persist the accepted voucher without touching delivered (each meter
      //    charge advances delivered before its chunk is sent). The Tab's
      //    billed frontier is already captured, so it is not deliverable
      //    budget: seed delivered and "last billed" up to it.
      const priorDelivered = BigInt(prior?.deliveredCumulativeAtomic ?? '0');
      const frontier = state.frontier.price;
      const seedAtomic = frontier > priorDelivered ? frontier.toString() : null;
      if (seedAtomic !== null && prior) {
        console.info(
          `[tab/seller] channel ${channelId.slice(0, 12)}… resumed: seeding delivered baseline from ` +
            `the Tab's billed frontier ${seedAtomic} (that span is already billed)`,
        );
      }
      const deliveredBaselineAtomic = seedAtomic !== null ? frontier : priorDelivered;
      await ledger.update(channelId, lease, (cur) => {
        const lastBilled = BigInt(cur?.lastCrystallizedCumulativeAtomic ?? '0');
        return {
          ...(cur ?? {}),
          lastVoucher: voucher,
          deliveredCumulativeAtomic: seedAtomic ?? (cur ? cur.deliveredCumulativeAtomic : '0'),
          lastCrystallizedCumulativeAtomic: (frontier > lastBilled ? frontier : lastBilled).toString(),
        };
      });
      assertResponseOpen();

      // The buyer's owner stopped the voucher key: bill now, while vouchers
      // signed by it are still billable.
      if (state.voucherKeyStatus === 'stopping') {
        queueBill('key-stopping');
      }

      // 6. Attach the SellerTab.
      const tab = new SellerTabImpl(
        {
          channelId,
          network: config.network,
          voucherKey: voucher.voucherKey,
          voucherKeyStatus: state.voucherKeyStatus,
          lastBillableAt: lastBillableUnix(state),
          cumulativeAtomic: cumulative,
          deliveredBaselineAtomic,
        },
        // recordDelivered: the meter calls this for each write-ahead chunk
        // before service, under this request's exact owner token + fence. A
        // post-takeover writer fails closed.
        async (incrementAtomic: string) => {
          await assertLeaseActive();
          await ledger.update(channelId, lease, (cur) => {
            if (!cur?.lastVoucher || !sameVoucher(cur.lastVoucher, voucher)) {
              throw new InvalidVoucherError(
                'non_monotonic',
                'durable voucher changed before delivery accounting',
              );
            }
            const base = BigInt(cur.deliveredCumulativeAtomic);
            const inc = BigInt(incrementAtomic);
            const nextDelivered = inc > 0n ? base + inc : base; // monotonic
            const signedCumulative = BigInt(cur.lastVoucher.payload.cumulativeAmount);
            if (nextDelivered > signedCumulative) {
              throw new ScopeViolationError(
                'cumulative_exceeds_cap',
                `durable delivered cumulative ${nextDelivered} exceeds signed cumulative ${signedCumulative}`,
              );
            }
            return { ...cur, deliveredCumulativeAtomic: nextDelivered.toString() };
          });
          // Threshold billing, detached: a slow or failed bill never blocks
          // or rejects the already-durable delivery charge.
          queueBill('threshold');
        },
        async (_inc) => {
          throw new Error(
            'SellerTab.charge() is not driven by the route handler; the buyer ' +
              'presents a fresh voucher per request. Use openSse(res, tab) for the ' +
              'metered-stream pattern.',
          );
        },
      );
      req.tab = tab;
      next();
    } catch (err) {
      if (heldLease && !heldLease.releaseStarted) {
        await releaseHeldLease().catch((releaseError) => {
          console.error('[tab/seller] failed to release channel lease after request error:', releaseError);
        });
      }
      if (err instanceof ResponseTerminatedError) return;
      if (
        err instanceof InvalidVoucherError
        || err instanceof ScopeViolationError
        || err instanceof MalformedVoucherError
      ) {
        res.status(402).json({
          error: 'invalid_voucher',
          reason: (err as { reason?: string }).reason ?? 'signature_invalid',
          detail: err.message,
        });
        return;
      }
      next(err);
    }

    /**
     * The buyer asks the seller to close: send the final bill for the highest
     * valid voucher (the presented one, or the durable last voucher) and
     * answer with its result. The route does not run.
     */
    async function handleCloseRequest(
      kit: AccountTabsKit,
      state: AccountTabState,
      presented: SignedVoucher,
      channelId: string,
      response: Response,
    ): Promise<void> {
      if (!state.isOpen || state.finalBilled) {
        response.status(409).json({ error: 'tab_already_closed', detail: `Tab ${channelId} is closed` });
        return;
      }
      const lease = await ledger.tryAcquireLease(channelId, leaseTtlMs);
      if (!lease) {
        response.status(409).json({ error: 'channel_busy', detail: 'a stream is live on this Tab; retry the close' });
        return;
      }
      heldLease = { channelId, lease, releaseStarted: false };
      const durable = (await ledger.get(channelId)) ?? null;
      let billVoucher: SignedVoucher | null = durable?.lastVoucher ?? null;
      if (!billVoucher || !sameVoucher(billVoucher, presented)) {
        try {
          verifyVoucher(kit, state, presented, billVoucher, maxPerVoucherAtomic);
          billVoucher = presented;
          await ledger.update(channelId, lease, (cur) => ({
            ...(cur ?? { deliveredCumulativeAtomic: '0' }),
            lastVoucher: presented,
          }));
        } catch (error) {
          if (!billVoucher) throw error;
          // The presented voucher is not valid on its own; bill the durable one.
        }
      }
      const entry: ChannelLedgerEntry = {
        ...(durable ?? { deliveredCumulativeAtomic: '0' }),
        lastVoucher: billVoucher,
      };
      const result = await billTabNow(entry, channelId, billing, 'final');
      if (!result.billed || result.billedCumulativeAtomic === undefined) {
        await releaseHeldLease();
        response.status(502).json({ error: 'final_bill_failed', detail: result.error ?? 'not billed' });
        return;
      }
      await ledger.update(channelId, lease, advanceLastBilled(result.billedCumulativeAtomic));
      await releaseHeldLease();
      response.status(200).json({
        closed: true,
        settleTx: result.signature ?? '',
        settledAmountAtomic: result.billedCumulativeAtomic,
      });
    }
  };
}

/** Pull the SellerTab off a request. Throws if the middleware didn't run. */
export function requireTab(req: Request): SellerTab {
  if (!req.tab) {
    throw new Error('req.tab is missing — did tabMiddleware run on this route?');
  }
  return req.tab;
}
