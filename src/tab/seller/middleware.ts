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
 *   - It bills on chain itself with the seller's billing key: before the
 *     route runs when a voucher would leave `billBeforeDeliveryAtomic` or
 *     more unbilled, at the `lockCadence` threshold as work is delivered and
 *     again when each response ends (bills that never end the Tab), and at
 *     once when the Tab's voucher key is stopping. No facilitator is
 *     involved.
 *   - A request carrying `x-tab-close: final-bill` is the buyer asking the
 *     seller to close: the middleware answers it instead of running the route,
 *     whatever `lockCadence.onClose` says: with the final bill when a voucher
 *     past the billed frontier is held, otherwise `nothing_to_bill` (the
 *     program refuses a final bill that does not move forward).
 *   - Once a Tab it serves is settled (ended, collected, nothing owed, no
 *     hold), it sends the closes (`prepareCloseTab`), the seller's fee payer
 *     paying only the transaction fee; every deposit returns to its recorded
 *     payer. A keeper is only the backstop.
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
import { TAB_CHANNEL_HEADER, TAB_CLOSE_HEADER, TAB_CLOSE_REQUEST, TAB_CLOSE_SIGNATURE_HEADER } from '../tab';
import { tabNetworkCaip2 } from '../network';
import {
  addressBytes,
  kitRefusalCode,
  requireTabSender,
  loadAccountTabs,
  type TabsKit,
  type AccountTabState,
  type SignedVoucher,
  type TabSigner,
  type TabsRpc,
  type TabTransactionSender,
  type VoucherKeyStatus,
} from '../account-tabs';
import { MalformedVoucherError, deserializeSignedVoucher, isCanonicalAddress, sameVoucher } from '../voucher-codec';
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
  /** Pays the bills' and closes' transaction fees. */
  feePayer: TabSigner;
  /**
   * Required. Lands a prepared transaction and returns its signature:
   * `send: createTabSender({ rpc, feePayer })` from `@dexterai/account/tabs`,
   * with the same `feePayer`. Nobody writes one.
   */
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
  voucherKey: string;
  voucherKeyStatus: VoucherKeyStatus;
  billableUntil: number;
  cumulativeAtomic: bigint;
  deliveredBaselineAtomic: bigint;
}

export class SellerTabImpl implements SellerTab {
  readonly channelId: string;
  readonly network: TabMiddlewareOptions['network'];
  readonly voucherKey: string;
  readonly voucherKeyStatus: VoucherKeyStatus;
  readonly billableUntil: number;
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
    this.billableUntil = facts.billableUntil;
    this.cumulativeAtomic = facts.cumulativeAtomic;
    this.deliveredBaselineAtomic = facts.deliveredBaselineAtomic;
  }

  /** @deprecated Use `voucherKey`; the voucher key's 32 public-key bytes. */
  get sessionPublicKey(): Uint8Array {
    return addressBytes(this.voucherKey);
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

/** Map a kit refusal code (tab-vouchers.ts) to the middleware's 402 reason. */
function refusalReason(code: string | undefined): InvalidVoucherError['reason'] {
  switch (code) {
    case 'TAB_VOUCHER_SIGNATURE':
    case 'TAB_VOUCHER_KEY':
    case 'TAB_VOUCHER_CHANNEL':
    case 'TAB_VOUCHER_AMOUNT':
    case 'TAB_VOUCHER_METER_COUNT':
    case 'TAB_VOUCHER_QUANTITIES':
      return 'signature_invalid';
    case 'TAB_VOUCHER_NOT_FORWARD':
    case 'TAB_VOUCHER_SEQUENCE':
    case 'TAB_VOUCHER_PRICE_UNMOVED':
      return 'non_monotonic';
    case 'TAB_VOUCHER_OVER_CAP':
    case 'TAB_VOUCHER_METER_MAXIMUM':
      return 'cap_exceeded';
    case 'TAB_VOUCHER_KEY_STOPPED':
    case 'TAB_VOUCHER_PAST_BILLABLE':
      return 'voucher_key_stopped';
    case 'TAB_VOUCHER_NOT_AFTER':
      return 'tab_expired';
    case 'TAB_CLOSED':
      return 'tab_closed';
    default:
      return 'voucher_refused';
  }
}

function nowUnix(): number {
  return Math.floor(Date.now() / 1000);
}

/**
 * Refuse a voucher whose key can no longer be billed against. The kit's
 * verifier refuses these too; this check keeps the refusal typed and cheap
 * before anything else runs.
 */
function assertKeyBillable(state: AccountTabState, cumulative: bigint): void {
  if (state.voucherKeyStatus === 'stopped') {
    throw new InvalidVoucherError('voucher_key_stopped', 'the Tab\'s voucher key is stopped');
  }
  if (BigInt(nowUnix()) > state.billableUntil) {
    throw new InvalidVoucherError(
      'voucher_key_stopped',
      `the Tab's voucher key stopped being billable at ${state.billableUntil}`,
    );
  }
  if (
    state.voucherKeyStatus === 'stopping'
    && (state.billableUpToAmount === undefined || cumulative > state.billableUpToAmount)
  ) {
    throw new InvalidVoucherError(
      'voucher_key_stopped',
      `the Tab's voucher key is stopping; vouchers above ${state.billableUpToAmount ?? 0n} cannot be billed`,
    );
  }
}

/** Read the voucher's Tab and check it is this seller's, under this offer. */
async function readSellersTab(
  kit: TabsKit,
  config: TabMiddlewareConfig,
  seller: string,
  channelId: string,
): Promise<AccountTabState> {
  let state: AccountTabState | undefined;
  try {
    state = await kit.readTab(config.rpc, channelId);
  } catch (error) {
    // A kit refusal (TAB_NOT_RUNNING_TAB, a wrong layout) is the buyer's;
    // anything else (an RPC outage) is the seller's and goes to next(err).
    if (kitRefusalCode(error) !== undefined) {
      throw new InvalidVoucherError('voucher_refused', (error as Error).message);
    }
    throw error;
  }
  if (!state) {
    throw new InvalidVoucherError('voucher_refused', `no Tab at ${channelId} (never opened, or closed after it ended)`);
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
async function verifyVoucher(
  kit: TabsKit,
  state: AccountTabState,
  voucher: SignedVoucher,
  lastAccepted: SignedVoucher | null,
  maxPerVoucherAtomic: bigint,
): Promise<{ cumulative: bigint; increment: bigint }> {
  // The key's standing first: a stopped key also reads as !isOpen, and the
  // seller should see why.
  assertKeyBillable(state, BigInt(voucher.payload.cumulativeAmount));
  if (!state.isOpen || state.finalBilled) {
    throw new InvalidVoucherError('tab_closed', `Tab ${state.channelId} is closed`);
  }
  if (BigInt(nowUnix()) > state.expiresAt) {
    throw new InvalidVoucherError('tab_expired', `Tab ${state.channelId} expired at ${state.expiresAt}`);
  }
  try {
    await kit.verifyTabVoucher(state, voucher, lastAccepted ?? undefined);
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
  if (!config.rpc || !config.billingKey || !config.feePayer) {
    throw new Error('tabMiddleware needs rpc, billingKey and feePayer');
  }
  const send = requireTabSender(config.send);

  const maxPerVoucherAtomic = config.maxPerVoucherAtomic
    ? BigInt(config.maxPerVoucherAtomic)
    : BigInt(humanToAtomic(config.perUnit)) * 100n;

  const cadence: BillingCadence = {
    thresholdAtomic: config.lockCadence?.thresholdAtomic ?? humanToAtomic('0.10'),
    onClose: config.lockCadence?.onClose ?? true,
  };
  const billBeforeDeliveryAtomic = BigInt(config.billBeforeDeliveryAtomic ?? humanToAtomic('0.10'));
  if (billBeforeDeliveryAtomic <= 0n) {
    throw new Error('billBeforeDeliveryAtomic must be > 0');
  }

  const billing: BillingContext = {
    rpc: config.rpc,
    send,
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

  /**
   * Check a voucherless close request's signature (ruling 9). Returns the
   * refusal to answer with, or null when the request may proceed. A kit that
   * can end the Tab but cannot verify the signature refuses: an unverified
   * request must never end a Tab. A kit with neither only answers
   * `nothing_to_bill`, which changes nothing, so the signature need only be
   * present and well formed there.
   */
  const checkCloseSignature = async (
    kit: TabsKit,
    state: AccountTabState,
    header: unknown,
  ): Promise<{ status: number; body: Record<string, unknown> } | null> => {
    const invalid = (detail: string, code?: string) => ({
      status: 401,
      body: { error: 'close_signature_invalid', ...(code ? { code } : {}), detail },
    });
    let signature: Uint8Array | null = null;
    if (typeof header === 'string' && /^[A-Za-z0-9+/]+={0,2}$/.test(header)) {
      const bytes = new Uint8Array(Buffer.from(header, 'base64'));
      if (bytes.length === 64) signature = bytes;
    }
    if (!signature) {
      return invalid(
        `a close request without a voucher must carry ${TAB_CLOSE_SIGNATURE_HEADER}: the Tab operator's ` +
          'signature (64 bytes, base64) over the tag, the network and the Tab\'s address',
      );
    }
    if (kit.verifyTabCloseRequest) {
      try {
        await kit.verifyTabCloseRequest(state, { network: tabNetworkCaip2(config.network), signature });
      } catch (error) {
        const code = kitRefusalCode(error);
        if (code === undefined) throw error;
        return invalid(`the close request's signature is not the Tab operator's for this Tab and network: ${code}`, code);
      }
      return null;
    }
    if (kit.prepareEndTabBySeller) {
      return {
        status: 501,
        body: {
          error: 'close_signature_unverifiable',
          detail: 'this seller\'s kit can end a Tab but cannot verify a close request yet (verifyTabCloseRequest)',
        },
      };
    }
    return null;
  };

  /**
   * Once a Tab is `settled` (ended, collected, nothing owed, no hold in
   * force), send its closes. They create nothing: every deposit returns to
   * the payer recorded for it, and the seller's fee payer pays only the
   * transaction fee. Detached and best-effort: a failure here never fails the
   * request it rides behind, and a keeper is the backstop.
   */
  const closesSent = new Set<string>();
  const sendClosesIfDone = (kit: TabsKit, state: AccountTabState | undefined): void => {
    if (!state || !state.settled || closesSent.has(state.channelId)) return;
    closesSent.add(state.channelId);
    void (async () => {
      const closes = await kit.prepareCloseTab(config.rpc, { tab: state.channelId });
      if (closes.instructions.length === 0) {
        closesSent.delete(state.channelId);
        return;
      }
      await send({ instructions: closes.instructions, purpose: 'close-tab' });
      console.info(`[tab/seller] closes sent channel=${state.channelId.slice(0, 12)}…`);
    })().catch((error) => {
      closesSent.delete(state.channelId);
      console.error(
        `[tab/seller] closes FAILED channel=${state.channelId.slice(0, 12)}… ` +
          '(deposits not yet returned; retried the next time this Tab is seen, keeper is the backstop):',
        error,
      );
    });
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
      const isClose = req.headers[TAB_CLOSE_HEADER] === TAB_CLOSE_REQUEST;

      // A close request from a buyer that signed no voucher names its Tab in
      // x-tab-channel instead.
      if (isClose && !req.headers[TAB_VOUCHER_HEADER]) {
        const named = req.headers[TAB_CHANNEL_HEADER];
        if (!isCanonicalAddress(named)) {
          throw new InvalidVoucherError('signature_invalid', `a close request needs ${TAB_VOUCHER_HEADER} or ${TAB_CHANNEL_HEADER}`);
        }
        const kit = await loadAccountTabs();
        const state = await readSellersTab(kit, config, seller, named);
        assertResponseOpen();
        // Ruling 9: the request must be signed by the Tab operator's current
        // key (state.operator, not the voucher key) over the tag, the network
        // and the Tab's address. Verified before anything can end the Tab.
        const refusal = await checkCloseSignature(kit, state, req.headers[TAB_CLOSE_SIGNATURE_HEADER]);
        if (refusal) {
          res.status(refusal.status).json(refusal.body);
          return;
        }
        await handleCloseRequest(kit, state, null, named, res);
        return;
      }

      // 1. Decode the voucher and read its Tab.
      const voucher = decodeVoucherHeader(req.headers[TAB_VOUCHER_HEADER]);
      const channelId = voucher.payload.channelId;
      const kit = await loadAccountTabs();
      const state = await readSellersTab(kit, config, seller, channelId);
      assertResponseOpen();
      sendClosesIfDone(kit, state);

      if (isClose) {
        await handleCloseRequest(kit, state, voucher, channelId, res);
        return;
      }

      // 2. Verify against the chain and the durable last accepted voucher
      //    before taking the lease, so an invalid voucher cannot hold a
      //    channel's lease against its real buyer.
      const persisted = await ledger.get(channelId);
      await verifyVoucher(kit, state, voucher, persisted?.lastVoucher ?? null, maxPerVoucherAtomic);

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
        await verifyVoucher(kit, state, voucher, prior.lastVoucher, maxPerVoucherAtomic);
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

      // The Tab's effective tail (the smaller of the offer's tail and the
      // buyer's ceiling) bounds what may go unbilled: the middleware bills
      // when the unbilled amount reaches it, and thresholdAtomic and
      // billBeforeDeliveryAtomic are only earlier triggers. A tail of 0 is a
      // zero tail: every voucher is billed before delivery. Today's commits
      // admit only tail 0, so today every paid request bills on chain.
      const tail = state.tail;
      const atMostTail = (value: bigint): bigint => (tail < value ? tail : value);
      const requestCadence: BillingCadence = {
        ...cadence,
        thresholdAtomic: atMostTail(BigInt(cadence.thresholdAtomic)).toString(),
      };
      const upfrontAt = atMostTail(billBeforeDeliveryAtomic);

      // Bills are detached from delivery but must observe one another's
      // durable "last billed" mark: serialize this request's bills, and make
      // each re-read the ledger after the previous one persisted.
      let billTail: Promise<void> = Promise.resolve();
      const queueBill = (reason: BillReason): void => {
        const work = async () => {
          const latest = await ledger.get(channelId);
          if (!latest) return;
          const result = reason === 'threshold' || reason === 'response-end'
            ? await maybeBillTab(latest, channelId, billing, requestCadence, reason)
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

      // Each response's end bills (without ending the Tab) whatever the
      // threshold says is due, so a bill missed during delivery is retried
      // before the buyer goes quiet. Only the buyer's close request (or the
      // seller's own decision to end) sends the Tab-ending final bill.
      let responseEndBilled = false;
      const billOnResponseEnd = () => {
        if (responseEndBilled) return;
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

      // 5b. Bill before delivery when the unbilled amount would reach the
      //     Tab's tail (every voucher, with a zero tail) or
      //     billBeforeDeliveryAtomic. Until lane 6's stopping work lands, an
      //     owner revoking the buyer agent's permission makes every later bill
      //     fail at once. Nothing is persisted until the bill lands; a failed
      //     bill refuses the request.
      const priorBilled = BigInt(prior?.lastCrystallizedCumulativeAtomic ?? '0');
      let billedThrough = frontier > priorBilled ? frontier : priorBilled;
      const unbilled = cumulative - billedThrough;
      if (unbilled > 0n && unbilled >= upfrontAt) {
        const upfront = await billTabNow(
          { lastVoucher: voucher, deliveredCumulativeAtomic: deliveredBaselineAtomic.toString(), lastCrystallizedCumulativeAtomic: billedThrough.toString() },
          channelId,
          billing,
          'before-delivery',
        );
        if (!upfront.billed) {
          throw new InvalidVoucherError(
            'voucher_unbillable',
            `this voucher leaves ${cumulative - billedThrough} unbilled and could not be billed before delivery: ${upfront.error ?? 'not billed'}`,
          );
        }
        billedThrough = cumulative;
      }
      assertResponseOpen();

      await ledger.update(channelId, lease, (cur) => {
        const lastBilled = BigInt(cur?.lastCrystallizedCumulativeAtomic ?? '0');
        return {
          ...(cur ?? {}),
          lastVoucher: voucher,
          deliveredCumulativeAtomic: seedAtomic ?? (cur ? cur.deliveredCumulativeAtomic : '0'),
          lastCrystallizedCumulativeAtomic: (billedThrough > lastBilled ? billedThrough : lastBilled).toString(),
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
          billableUntil: Number(state.billableUntil),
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
     * The buyer asks the seller to close. The route does not run.
     *
     * With a kit that exports `prepareEndTabBySeller` (ruling 8), the seller
     * ends the Tab itself: the highest valid voucher past the billed frontier
     * is billed first (not final), then the Tab ends; with nothing unbilled it
     * is just the end. The answer is `{ closed: true, settleTx,
     * settledAmountAtomic }` either way.
     *
     * Without it, the seller can only send a final bill, which the program
     * refuses unless it is forward of the frontier and moves the price: with
     * a forward voucher it final-bills, otherwise it answers
     * `{ closed: false, reason: 'nothing_to_bill', endsAt, endSendableAt }`.
     *
     * A close request without a voucher (the buyer signed none) is honoured
     * only for a Tab with nothing billed and no voucher held: it carries no
     * buyer signature, so it may only end a Tab that was never used.
     */
    async function handleCloseRequest(
      kit: TabsKit,
      state: AccountTabState,
      presented: SignedVoucher | null,
      channelId: string,
      response: Response,
    ): Promise<void> {
      const sellerEnd = kit.prepareEndTabBySeller;
      if (state.finalBilled || (!sellerEnd && !state.isOpen)) {
        response.status(409).json({ error: 'tab_already_closed', detail: `Tab ${channelId} is closed` });
        return;
      }
      const lease = await ledger.tryAcquireLease(channelId, leaseTtlMs);
      if (!lease) {
        response.status(409).json({ error: 'channel_busy', detail: 'a stream is live on this Tab; retry the close' });
        return;
      }
      heldLease = { channelId, lease, releaseStarted: false };
      const frontier = state.frontier.price;
      const durable = (await ledger.get(channelId)) ?? null;

      if (!presented && (frontier > 0n || durable?.lastVoucher)) {
        await releaseHeldLease();
        response.status(409).json({
          error: 'voucher_required',
          detail: 'this Tab has been used; send the close request with your last voucher in x-tab-voucher',
        });
        return;
      }

      // The highest valid voucher past the billed frontier, if any.
      const pastFrontier = (v: SignedVoucher | null | undefined): v is SignedVoucher =>
        !!v && BigInt(v.payload.cumulativeAmount) > frontier;
      let billVoucher: SignedVoucher | null = pastFrontier(durable?.lastVoucher) ? durable!.lastVoucher : null;
      if (
        pastFrontier(presented)
        && (!durable?.lastVoucher || !sameVoucher(durable.lastVoucher, presented))
      ) {
        try {
          await verifyVoucher(kit, state, presented, durable?.lastVoucher ?? null, maxPerVoucherAtomic);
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

      if (sellerEnd) {
        await endBySeller(kit, sellerEnd, billVoucher, channelId, lease, response);
        return;
      }

      if (!billVoucher) {
        // Nothing unbilled: no final bill is possible, so none is sent.
        await releaseHeldLease();
        const iso = (unix: bigint) => new Date(Number(unix) * 1000).toISOString();
        response.status(200).json({
          closed: false,
          reason: 'nothing_to_bill',
          endsAt: iso(state.expiresAt),
          ...(state.endSendableAt !== 0n ? { endSendableAt: iso(state.endSendableAt) } : {}),
          detail:
            'Everything on this Tab is already billed, so there is no final bill to send. The Tab ends at its ' +
            'expiry; from endSendableAt anyone may end it on chain (end_running_tab).',
        });
        return;
      }
      const durableBilled = BigInt(durable?.lastCrystallizedCumulativeAtomic ?? '0');
      const entry: ChannelLedgerEntry = {
        ...(durable ?? { deliveredCumulativeAtomic: '0' }),
        lastVoucher: billVoucher,
        lastCrystallizedCumulativeAtomic: (durableBilled > frontier ? durableBilled : frontier).toString(),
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
      // The Tab has ended. Once it is settled, return the deposits.
      void kit.readTab(config.rpc, channelId)
        .then((after) => sendClosesIfDone(kit, after))
        .catch((error) => {
          console.error(`[tab/seller] post-close read FAILED channel=${channelId.slice(0, 12)}…:`, error);
        });
    }

    /**
     * Ruling 8: end the Tab with `prepareEndTabBySeller`, billing `voucher`
     * first when there is one, and send its transactions in order. A failed
     * send is settled by preparing again: `'ended'` means the end landed.
     */
    async function endBySeller(
      kit: TabsKit,
      prepareEnd: NonNullable<TabsKit['prepareEndTabBySeller']>,
      voucher: SignedVoucher | null,
      channelId: string,
      lease: ChannelLease,
      response: Response,
    ): Promise<void> {
      const input = {
        tab: channelId,
        payer: config.feePayer,
        by: { billingKey: config.billingKey },
        ...(voucher ? { voucher } : {}),
      };
      const refuse = async (status: number, error: string, detail: string, code?: string) => {
        await releaseHeldLease();
        response.status(status).json({ error, ...(code ? { code } : {}), detail });
      };
      let prepared;
      try {
        prepared = await prepareEnd(config.rpc, input);
      } catch (error) {
        const code = kitRefusalCode(error);
        if (code === undefined) throw error;
        await refuse(502, 'seller_end_refused', `the kit refused the seller's end: ${code}`, code);
        return;
      }
      let settleTx = '';
      let settled = prepared.tab.frontier.price;
      if (prepared.status === 'approval') {
        await refuse(502, 'seller_end_refused', 'the seller\'s end needs a passkey approval; tabMiddleware ends with its billing key');
        return;
      }
      if (prepared.status === 'prepared') {
        try {
          for (const instructions of prepared.transactions) {
            settleTx = await send({ instructions, purpose: 'seller-end' });
          }
        } catch (error) {
          // Not known to have landed: prepare again. 'ended' means it did.
          let again;
          try {
            again = await prepareEnd(config.rpc, input);
          } catch {
            again = undefined;
          }
          if (again?.status !== 'ended') {
            const code = kitRefusalCode(error);
            await refuse(502, 'seller_end_failed', `the seller's end did not land: ${(error as Error)?.message ?? error}`, code);
            return;
          }
          settleTx = '';
        }
        if (prepared.bill) settled = prepared.bill.price;
      }
      if (settled > prepared.tab.frontier.price) {
        await ledger.update(channelId, lease, advanceLastBilled(settled.toString()));
      }
      await releaseHeldLease();
      response.status(200).json({ closed: true, settleTx, settledAmountAtomic: settled.toString() });
      void kit.readTab(config.rpc, channelId)
        .then((after) => sendClosesIfDone(kit, after))
        .catch((error) => {
          console.error(`[tab/seller] post-end read FAILED channel=${channelId.slice(0, 12)}…:`, error);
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
