/**
 * The `Tab` runtime: the live object returned by `openTab()`.
 *
 * A Tab is a ClaimsCore Running Tab on the Dexter Account. openTab() sends
 * one commit, signed by the buyer's operator under the seller's standing
 * offer; from then on the operator key signs cumulative vouchers (the
 * program's tallies) and the seller bills them on chain with its own billing
 * key. No facilitator signs or sends anything, and nothing is reserved per
 * voucher: the whole cap was held when the Tab opened.
 *
 * Owns: the Tab's address, the cumulative counter, the voucher sequence and
 * the last signed voucher. Exposes `stream()` for paid streamed requests and
 * `close()`.
 */

import { PublicKey } from '@solana/web3.js';

import type {
  Tab,
  TabState,
  TabCloseResult,
  TabNetworkId,
  AtomicAmount,
  OpenTabOptions,
  TabAccount,
} from './types';
import {
  TabClosedError,
  TabCloseDeferredError,
  TabLimitExceededError,
  TabNeedsSetupError,
  TabOfferNotUsableError,
  UnsupportedNetworkError,
} from './types';
import {
  loadAccountTabs,
  requireTabSender,
  type AccountTabState,
  type SignedVoucher,
  type TabSigner,
  type TabsRpc,
  type TabTransactionSender,
} from './account-tabs';
import { atomicToHuman, humanToAtomic } from './amounts';
import { serializeSignedVoucher } from './voucher-codec';
import { tabNetworkCaip2 } from './network';

export { atomicToHuman, humanToAtomic } from './amounts';

/** Default Tab life: 1 hour. */
const DEFAULT_SESSION_DURATION_SEC = 3600;

/** Header the buyer sends with each paid request. Base64 JSON voucher envelope. */
const VOUCHER_HEADER = 'X-Tab-Voucher';

/**
 * Header that turns a voucher-carrying request into the buyer's close
 * request: the seller sends its final bill and answers with the result
 * instead of serving the route. Its value is {@link TAB_CLOSE_REQUEST}.
 */
export const TAB_CLOSE_HEADER = 'x-tab-close';
export const TAB_CLOSE_REQUEST = 'final-bill';

/**
 * Names the Tab on a close request that carries no voucher (the buyer signed
 * none). The value is the Tab's address.
 */
export const TAB_CHANNEL_HEADER = 'x-tab-channel';

/**
 * Carries the Tab operator's signature (base64, 64 bytes) on a close request
 * that names its Tab in `x-tab-channel` (CREDIT SEAT 2, ruling 9). The
 * signed message is a tag, the network and the Tab's address, with no
 * timestamp: a Tab's address is never reused, so a replay only repeats the
 * same request.
 */
export const TAB_CLOSE_SIGNATURE_HEADER = 'x-tab-close-signature';

// ── The Tab runtime ────────────────────────────────────────────────────

interface TabInternals {
  rpc: TabsRpc;
  send: TabTransactionSender;
  account: TabAccount;
  feePayer: TabSigner;
  network: TabNetworkId;
  /** The seller's principal. */
  counterparty: string;
  /** The Tab as read from chain when this handle was built. */
  chain: AccountTabState;
  perUnitCapAtomic: bigint;
  totalCapAtomic: bigint;
  expiresAtUnix: number;
  closeUrl?: string;
}

class TabImpl implements Tab {
  readonly channelId: string;
  readonly voucherVersion = 1 as const;
  readonly network: TabNetworkId;
  readonly counterparty: string;

  private readonly internals: TabInternals;
  /** The odometer floor: the Tab's billed frontier when this handle was built
   *  (0 for a fresh Tab). Rollback of the first voucher reverts here. */
  private readonly initialCumulativeAtomic: bigint;
  private readonly initialSequenceNumber: number;
  private cumulativeAtomic: bigint;
  private sequenceNumber: number;
  private closed = false;
  /** Where close() asks the seller for its final bill. */
  private closeUrl: string | undefined;
  /**
   * Local single-flight gate for state-changing operations: two concurrent
   * sign calls must not both read the same sequence/cumulative.
   */
  private operationInFlight: 'voucher' | 'close' | 'rollback' | null = null;
  /** Most recent voucher signed; close() sends it with the close request. */
  private lastSignedVoucher: SignedVoucher | null = null;
  /** One level of history so `rollbackVoucher` can restore it. */
  private previousSignedVoucher: SignedVoucher | null = null;

  constructor(internals: TabInternals) {
    this.internals = internals;
    this.channelId = internals.chain.channelId;
    this.network = internals.network;
    this.counterparty = internals.counterparty;
    this.initialCumulativeAtomic = internals.chain.frontier.price;
    this.initialSequenceNumber = Number(internals.chain.frontier.sequenceNumber);
    this.cumulativeAtomic = this.initialCumulativeAtomic;
    this.sequenceNumber = this.initialSequenceNumber;
    this.closeUrl = internals.closeUrl;
  }

  get state(): TabState {
    const remaining = this.internals.totalCapAtomic - this.cumulativeAtomic;
    const nowSec = Math.floor(Date.now() / 1000);
    return {
      isOpen: !this.closed,
      spent: atomicToHuman(this.cumulativeAtomic.toString()),
      remaining: atomicToHuman((remaining > 0n ? remaining : 0n).toString()),
      expiresInSec: Math.max(0, this.internals.expiresAtUnix - nowSec),
    };
  }

  /** @internal Record a URL behind the seller's middleware for close(). */
  noteSellerUrl(url: string | URL | Request): void {
    if (this.internals.closeUrl) return;
    this.closeUrl = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
  }

  /**
   * Sign a voucher for the new cumulative amount. The seller verifies before
   * delivering; the SDK protects the buyer from over-signing (per-voucher
   * limit, cap, expiry).
   */
  async signNextVoucher(incrementAtomic: AtomicAmount): Promise<SignedVoucher> {
    this.beginOperation('voucher');
    try {
      return await this.signNextVoucherExclusive(incrementAtomic);
    } finally {
      this.endOperation('voucher');
    }
  }

  private async signNextVoucherExclusive(incrementAtomic: AtomicAmount): Promise<SignedVoucher> {
    if (this.closed) throw new TabClosedError(this.channelId);

    const increment = BigInt(incrementAtomic);
    if (increment <= 0n) {
      throw new Error(`voucher increment must be > 0, got ${incrementAtomic}`);
    }
    if (increment > this.internals.perUnitCapAtomic) {
      throw new TabLimitExceededError(
        'per_unit_cap',
        `single voucher increment ${increment} exceeds perUnitCap ${this.internals.perUnitCapAtomic}`,
      );
    }
    const nextCumulative = this.cumulativeAtomic + increment;
    if (nextCumulative > this.internals.totalCapAtomic) {
      throw new TabLimitExceededError(
        'total_cap',
        `cumulative ${nextCumulative} would exceed totalCap ${this.internals.totalCapAtomic}`,
      );
    }
    if (Math.floor(Date.now() / 1000) >= this.internals.expiresAtUnix) {
      throw new TabLimitExceededError('expired', `Tab expired at ${this.internals.expiresAtUnix}`);
    }

    // Compute into locals and commit only after the signature lands: a
    // signing failure must leave the counters untouched.
    const nextSequence = this.sequenceNumber + 1;
    const kit = await loadAccountTabs();
    const signed = await kit.signTabVoucher({
      tab: this.internals.chain,
      signer: this.internals.account.operatorKey,
      cumulativeAmount: nextCumulative,
      sequenceNumber: nextSequence,
    });

    // The kit owns the signature bytes, not the accounting identity. Refuse a
    // voucher other than the one asked for, or counters and claim diverge.
    if (
      signed.payload.channelId !== this.channelId
      || signed.payload.cumulativeAmount !== nextCumulative.toString()
      || signed.payload.sequenceNumber !== nextSequence
    ) {
      throw new Error('tab_signer_returned_unexpected_voucher');
    }

    this.previousSignedVoucher = this.lastSignedVoucher;
    this.lastSignedVoucher = signed;
    this.sequenceNumber = nextSequence;
    this.cumulativeAtomic = nextCumulative;
    return signed;
  }

  private beginOperation(operation: 'voucher' | 'close' | 'rollback'): void {
    if (this.operationInFlight !== null) {
      throw new Error(`tab_operation_in_flight: ${this.operationInFlight}`);
    }
    this.operationInFlight = operation;
  }

  private endOperation(operation: 'voucher' | 'close' | 'rollback'): void {
    if (this.operationInFlight !== operation) {
      throw new Error('tab_operation_gate_corrupted');
    }
    this.operationInFlight = null;
  }

  /**
   * INTERNAL, deliberately not on the public `Tab` interface.
   *
   * Roll back the most recent voucher after an honest seller refusal (the
   * seller answered a voucher-paid request with a fresh 402). payAndFetch
   * calls this before trying another rail, so the refused increment is not
   * also billed later. Only rolls back if `v` is still the last voucher;
   * only one level of history is kept.
   *
   * Trust model: a seller that keeps the refused voucher can still bill it.
   * Bills are ordered by the Tab's frontier, so at most one of the refused
   * and the re-signed voucher at the same cumulative is ever billed; the
   * exposure stays bounded by the Tab's cap.
   */
  rollbackVoucher(v: SignedVoucher): boolean {
    if (this.operationInFlight !== null) return false;
    this.beginOperation('rollback');
    try {
      return this.rollbackVoucherExclusive(v);
    } finally {
      this.endOperation('rollback');
    }
  }

  private rollbackVoucherExclusive(v: SignedVoucher): boolean {
    const last = this.lastSignedVoucher;
    if (
      !last
      || last.payload.sequenceNumber !== v.payload.sequenceNumber
      || last.payload.cumulativeAmount !== v.payload.cumulativeAmount
    ) {
      return false;
    }
    const prev = this.previousSignedVoucher;
    if (prev) {
      this.sequenceNumber = prev.payload.sequenceNumber;
      this.cumulativeAtomic = BigInt(prev.payload.cumulativeAmount);
      this.lastSignedVoucher = prev;
    } else if (last.payload.sequenceNumber === this.initialSequenceNumber + 1) {
      this.sequenceNumber = this.initialSequenceNumber;
      this.cumulativeAtomic = this.initialCumulativeAtomic;
      this.lastSignedVoucher = null;
    } else {
      return false;
    }
    this.previousSignedVoucher = null;
    return true;
  }

  /**
   * Streamed paid request: sign a voucher for `perUnitCap` more, send it as
   * `X-Tab-Voucher`, and yield each SSE `data:` chunk. Throws on a limit,
   * non-2xx response or missing body; never silently stalls.
   */
  async stream(input: string | URL | Request, init?: RequestInit): Promise<AsyncIterable<Uint8Array>> {
    if (this.closed) throw new TabClosedError(this.channelId);
    this.noteSellerUrl(input);

    const voucher = await this.signNextVoucher(this.internals.perUnitCapAtomic.toString());

    const headers = new Headers(init?.headers);
    headers.set(VOUCHER_HEADER, voucherToHeader(voucher));
    headers.set('Accept', 'text/event-stream');

    const response = await fetch(input, { ...init, headers });
    if (!response.ok) {
      const body = await response.text().catch(() => '');
      throw new Error(`tab.stream HTTP ${response.status}: ${body.slice(0, 500)}`);
    }
    if (!response.body) {
      throw new Error('tab.stream response has no body');
    }
    return decodeSseChunks(response.body);
  }

  /**
   * Close the Tab. The buyer cannot close a Tab on chain yet, so close() asks
   * the seller over HTTP to send its final bill, and otherwise the Tab ends at
   * its expiry. The on-chain buyer close comes in a later kit version.
   *
   * 1. Expired: end the Tab on chain (`prepareEndTab`, which anyone may send
   *    once `readTab` reports `endSendableAt` reached) and report what its
   *    bills captured.
   * 2. Otherwise POST a close request to the seller with `x-tab-close`,
   *    carrying the last voucher, or, when none was signed, the Tab's address
   *    in `x-tab-channel` signed by the Tab operator's key in
   *    `x-tab-close-signature` (ruling 9). What the seller can do depends on its kit:
   *    - with the seller's end (`prepareEndTabBySeller`, ruling 8) it bills
   *      anything unbilled first and ends the Tab, so close() succeeds even
   *      when nothing was signed or everything is already billed;
   *    - without it, the seller can only send a final bill, which must be
   *      forward of what the Tab already billed; with nothing unbilled it
   *      answers `nothing_to_bill` and the Tab ends at its expiry (anyone may
   *      end it on chain from `endSendableAt`).
   *
   * close() throws {@link TabCloseDeferredError}, and the handle stays open,
   * when the seller does not answer with a close (or, with a seller on a kit
   * without the seller's end, has nothing to bill): the cap stays held until
   * the Tab expires, and close() called after that ends it on chain.
   */
  async close(): Promise<TabCloseResult> {
    this.beginOperation('close');
    try {
      if (this.closed) throw new TabClosedError(this.channelId);
      const nowSec = Math.floor(Date.now() / 1000);

      if (nowSec >= this.internals.expiresAtUnix) {
        const result = await this.endAfterExpiry();
        this.closed = true;
        return result;
      }

      if (!this.closeUrl) {
        throw new TabCloseDeferredError(
          this.internals.expiresAtUnix,
          'no seller URL is known for this Tab; pass closeUrl to openTab',
        );
      }
      // With no voucher signed, the close request is signed instead, by the
      // Tab operator's key (ruling 9).
      let closeSignature: Uint8Array | null = null;
      if (!this.lastSignedVoucher) {
        const kit = await loadAccountTabs();
        if (!kit.signTabCloseRequest) {
          throw new TabCloseDeferredError(
            this.internals.expiresAtUnix,
            'this Tab has signed no voucher, and the installed kit cannot sign a close request yet (signTabCloseRequest)',
          );
        }
        closeSignature = await kit.signTabCloseRequest({
          tab: this.channelId,
          network: tabNetworkCaip2(this.network),
          signer: this.internals.account.operatorKey,
        });
      }
      const result = await requestSellerClose(
        this.closeUrl,
        this.lastSignedVoucher,
        this.channelId,
        closeSignature,
        this.internals.expiresAtUnix,
      );
      this.closed = true;
      return result;
    } finally {
      this.endOperation('close');
    }
  }

  private async endAfterExpiry(): Promise<TabCloseResult> {
    const kit = await loadAccountTabs();
    const { rpc, send, feePayer } = this.internals;
    const state = await kit.readTab(rpc, this.channelId);
    if (!state) throw new TabClosedError(this.channelId); // its closes already ran
    if (state.finalBilled) {
      // The seller's final bill already ended it.
      return { settledAmount: atomicToHuman(state.spent.toString()), settleTx: '', endedBy: 'seller-closed' };
    }
    const nowSec = BigInt(Math.floor(Date.now() / 1000));
    if (state.endSendableAt === 0n || nowSec < state.endSendableAt) {
      throw new TabCloseDeferredError(
        this.internals.expiresAtUnix,
        `the Tab cannot be ended on chain before ${state.endSendableAt}`,
      );
    }
    const prepared = await kit.prepareEndTab(rpc, { tab: this.channelId, payer: feePayer });
    const settleTx = await send({ instructions: prepared.instructions, purpose: 'end-tab' });
    const after = await kit.readTab(rpc, this.channelId);
    return {
      settledAmount: atomicToHuman((after ?? state).spent.toString()),
      settleTx,
      endedBy: 'end-after-expiry',
    };
  }
}

/**
 * Ask the seller to close the Tab (its final bill, or its end) and parse its
 * answer. Carries the last voucher, or the Tab's address when none was signed.
 */
async function requestSellerClose(
  closeUrl: string,
  voucher: SignedVoucher | null,
  channelId: string,
  closeSignature: Uint8Array | null,
  expiresAtUnix: number,
): Promise<TabCloseResult> {
  let response: Response;
  try {
    response = await fetch(closeUrl, {
      method: 'POST',
      headers: voucher
        ? { [VOUCHER_HEADER]: voucherToHeader(voucher), [TAB_CLOSE_HEADER]: TAB_CLOSE_REQUEST }
        : {
            [TAB_CHANNEL_HEADER]: channelId,
            [TAB_CLOSE_SIGNATURE_HEADER]: Buffer.from(closeSignature ?? new Uint8Array()).toString('base64'),
            [TAB_CLOSE_HEADER]: TAB_CLOSE_REQUEST,
          },
    });
  } catch (error) {
    throw new TabCloseDeferredError(expiresAtUnix, `close request failed: ${(error as Error)?.message ?? String(error)}`);
  }
  const text = await response.text().catch(() => '');
  if (!response.ok) {
    throw new TabCloseDeferredError(expiresAtUnix, `seller answered HTTP ${response.status}: ${text.slice(0, 300)}`);
  }
  let body: {
    closed?: unknown;
    reason?: unknown;
    endsAt?: unknown;
    settleTx?: unknown;
    settledAmountAtomic?: unknown;
    grossAmount?: unknown;
    feeAmount?: unknown;
    netAmount?: unknown;
  };
  try {
    body = JSON.parse(text);
  } catch {
    throw new TabCloseDeferredError(expiresAtUnix, 'seller answer is not JSON');
  }
  if (body?.closed === false && body.reason === 'nothing_to_bill') {
    throw new TabCloseDeferredError(
      expiresAtUnix,
      voucher
        ? 'the seller had nothing unbilled, so it sent no final bill; everything this Tab signed is already billed'
        : 'this Tab has signed no voucher, and the seller cannot end it yet (its kit has no seller end)',
    );
  }
  if (
    body?.closed !== true
    || typeof body.settleTx !== 'string'
    || typeof body.settledAmountAtomic !== 'string'
    || !/^\d+$/.test(body.settledAmountAtomic)
  ) {
    throw new TabCloseDeferredError(expiresAtUnix, `seller answer has no final bill: ${text.slice(0, 300)}`);
  }
  const result: TabCloseResult = {
    settledAmount: atomicToHuman(body.settledAmountAtomic),
    settleTx: body.settleTx,
    endedBy: 'seller-closed',
  };
  if (typeof body.grossAmount === 'string') result.grossAmount = body.grossAmount;
  if (typeof body.feeAmount === 'string') result.feeAmount = body.feeAmount;
  if (typeof body.netAmount === 'string') result.netAmount = body.netAmount;
  return result;
}

/**
 * Serialize a signed voucher to the `X-Tab-Voucher` header value: base64 JSON
 * with hex-encoded byte fields. This is the wire encoding the seller
 * middleware parses; `stream()` and payAndFetch both use it.
 */
export function voucherToHeader(signed: SignedVoucher): string {
  return Buffer.from(JSON.stringify(serializeSignedVoucher(signed)), 'utf8').toString('base64');
}

// ── openTab ────────────────────────────────────────────────────────────

/**
 * Open a Tab with a seller: read the seller's standing offer, prepare the
 * commit with the kit, land it, and return the handle. The operator key
 * signs the commit; nothing prompts per Tab (a passkey owner approved the
 * operator's permission once, when it was granted).
 *
 * Throws {@link TabNeedsSetupError} when the buyer's own line does not exist
 * yet (nothing was sent), and {@link TabOfferNotUsableError} when the offer is
 * not this seller's, is paused, or is not an amount-only price list.
 */
export async function openTab(options: OpenTabOptions): Promise<Tab> {
  if (options.network !== 'solana:mainnet') {
    throw new UnsupportedNetworkError(options.network);
  }
  const seller = requireAddress(options.seller, 'seller');
  const offer = requireAddress(options.offer, 'offer');

  const perUnitCapAtomic = BigInt(humanToAtomic(options.perUnitCap));
  const totalCapAtomic = BigInt(humanToAtomic(options.totalCap));
  if (perUnitCapAtomic <= 0n) throw new Error('perUnitCap must be > 0');
  if (totalCapAtomic < perUnitCapAtomic) throw new Error('totalCap must be >= perUnitCap');

  const durationSec = options.sessionDuration ?? DEFAULT_SESSION_DURATION_SEC;
  if (!Number.isSafeInteger(durationSec) || durationSec <= 0) {
    throw new Error('sessionDuration must be a positive integer number of seconds');
  }
  const expiresAtUnix = Math.floor(Date.now() / 1000) + durationSec;

  const send = requireTabSender(options.send);
  if (!options.numbers) {
    throw new Error('openTab needs numbers: a durable order-number store (never an in-memory one)');
  }
  const kit = await loadAccountTabs();
  const { rpc, account } = options;
  const feePayer = options.feePayer ?? account.operatorKey;

  // Refuse an offer this handle cannot serve before anything is sent.
  const offerRecord = await kit.readTabOffer(rpc, offer);
  if (offerRecord.seller !== seller) {
    throw new TabOfferNotUsableError('wrong_seller', `offer ${offer} belongs to ${offerRecord.seller}, not ${seller}`);
  }
  if (offerRecord.paused) {
    throw new TabOfferNotUsableError('paused', `offer ${offer} is paused`);
  }
  if (!kit.isAmountOnlyTab({ tariffHash: offerRecord.priceList.tariffHash })) {
    throw new TabOfferNotUsableError(
      'not_amount_only',
      'x402 vouchers are amounts; the offer must post the amount-only price list',
    );
  }

  const preparation = await kit.prepareOpenTab(rpc, {
    principal: account.principal,
    actor: account.operator,
    mandate: account.mandate,
    operatorKey: account.operatorKey,
    offer,
    cap: totalCapAtomic,
    expiresAt: BigInt(expiresAtUnix),
    funding: options.funding ?? 'own',
    numbers: options.numbers,
    payer: feePayer,
  });
  if (preparation.status === 'needs-setup') {
    throw new TabNeedsSetupError(preparation);
  }
  if (preparation.status === 'prepared') {
    // A long price list grows the tally book first: those transactions land
    // in order before the commit.
    for (const instructions of preparation.before ?? []) {
      await send({ instructions, purpose: 'open-tab' });
    }
    await send({ instructions: preparation.instructions, purpose: 'open-tab' });
  }

  const chain = await kit.readTab(rpc, preparation.tab);
  if (!chain) {
    throw new Error(`tab_open_readback_missing: no Tab at ${preparation.tab} after the commit`);
  }
  if (chain.seller !== seller || chain.offer !== offer) {
    throw new Error(`tab_open_readback_mismatch: Tab ${preparation.tab} is not under offer ${offer} of ${seller}`);
  }
  if (!chain.isOpen) {
    throw new TabClosedError(preparation.tab);
  }

  return new TabImpl({
    rpc,
    send,
    account,
    feePayer,
    network: options.network,
    counterparty: seller,
    chain,
    perUnitCapAtomic,
    totalCapAtomic: chain.cap < totalCapAtomic ? chain.cap : totalCapAtomic,
    expiresAtUnix: Number(chain.expiresAt),
    ...(options.closeUrl !== undefined ? { closeUrl: options.closeUrl } : {}),
  });
}

function requireAddress(value: string, field: string): string {
  try {
    new PublicKey(value);
    return value;
  } catch {
    throw new Error(`${field} must be a base58 Solana address, got "${value}"`);
  }
}

// ── SSE decoding ───────────────────────────────────────────────────────
//
// Server-Sent Events frame format: each event is a block of lines, blocks
// separated by a blank line. Only `data:` lines and `event: end` matter.

async function* decodeSseChunks(body: ReadableStream<Uint8Array>): AsyncIterable<Uint8Array> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      let boundary: number;
      while ((boundary = buffer.indexOf('\n\n')) !== -1) {
        const eventText = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        const parsed = parseSseEvent(eventText);
        if (parsed.eventName === 'end') return;
        if (parsed.data !== null) {
          // True inverse of the meter's escape (backslashes first, then
          // newlines): one left-to-right pass, so `\\n` decodes to a literal
          // backslash+n and `\n` to a real newline.
          const text = parsed.data.replace(/\\(\\|n)/g, (_, c: string) => (c === 'n' ? '\n' : '\\'));
          yield new TextEncoder().encode(text);
        }
      }
    }
  } finally {
    reader.releaseLock();
  }
}

function parseSseEvent(text: string): { eventName: string | null; data: string | null } {
  let eventName: string | null = null;
  const dataLines: string[] = [];
  for (const line of text.split('\n')) {
    if (line.startsWith('event:')) eventName = line.slice(6).trim();
    else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
  }
  return { eventName, data: dataLines.length ? dataLines.join('\n') : null };
}

export { TabImpl };
