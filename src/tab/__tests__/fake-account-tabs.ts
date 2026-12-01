/**
 * An in-memory fake of the `@dexterai/account/tabs` surface x402 uses, in the
 * kit's own shapes (bigint vouchers, Address voucher keys, `readTab` returning
 * undefined, async verify, refusals as Errors whose code equals the message).
 * Vouchers are real Ed25519 signatures over a stand-in digest; "transactions"
 * are instruction objects whose `apply` changes the fake chain when the fake
 * sender lands them.
 */
import nacl from 'tweetnacl';
import bs58 from 'bs58';
import { randomBytes } from 'node:crypto';

import type {
  AccountTabsKit,
  AccountTabState,
  KitSignedVoucher,
  PrepareOpenTabInput,
  TabMeter,
  TabOfferRecord,
  TabSigner,
  TabTransactionSender,
  VoucherKeyStatus,
} from '../account-tabs';
import { setAccountTabsKitForTests, TAB_AMOUNT_METER_ID } from '../account-tabs';

export { TAB_AMOUNT_METER_ID };

const U64_MAX = (1n << 64n) - 1n;
export const TAB_AMOUNT_METER: TabMeter = { id: TAB_AMOUNT_METER_ID, numerator: 1n, denominator: 1n, maxUnits: U64_MAX };
/** Stand-in for the amount-only tariff hash the kit compares. */
export const AMOUNT_TARIFF_HASH = new Uint8Array(32).fill(0x5c);

export function randomAddress(): string {
  return bs58.encode(randomBytes(32));
}

export interface FakeSigner extends TabSigner {
  publicKey: Uint8Array;
  secretKey: Uint8Array;
}

export function fakeSigner(): FakeSigner {
  const pair = nacl.sign.keyPair();
  return { address: bs58.encode(pair.publicKey), publicKey: pair.publicKey, secretKey: pair.secretKey };
}

/** A durable-store stand-in (the kit's NumberStore is opaque to x402). */
export const fakeNumbers = (): object => ({ kind: 'durable-number-store' });

interface FakeInstruction {
  kind: 'open' | 'bill' | 'final-bill' | 'end' | 'seller-end' | 'close';
  apply(): void;
}

function refusal(code: string): Error {
  return Object.assign(new Error(code), { code });
}

function digest(voucher: KitSignedVoucher): Uint8Array {
  const p = voucher.payload;
  return new TextEncoder().encode(
    `DEXTER:TALLY:1|${p.channelId}|${p.sequenceNumber}|${p.notAfter}|${Buffer.from(p.reference).toString('hex')}|${p.quantities.join(',')}`,
  );
}

export interface FakeKitOptions {
  /** Answer prepareOpenTab with needs-setup. */
  needsSetup?: boolean;
  /** A final bill also settles the Tab (collected, nothing owed), so prepareCloseTab returns the closes. */
  settleOnFinalBill?: boolean;
  /** prepareCloseTab throws. */
  failCloses?: boolean;
  /**
   * Export prepareEndTabBySeller (ruling 8), as a newer kit does; with
   * `refuse`, it throws that coded refusal. Absent: today's kit, without it.
   */
  sellerEnd?: true | { refuse: 'TAB_NOT_RUNNING_TAB' | 'TAB_NOT_THIS_SELLER' | 'TAB_BILLING_KEY_REQUIRED' };
  /** Export signTabCloseRequest / verifyTabCloseRequest (ruling 9), as a newer kit does. */
  closeRequests?: boolean;
}

/** The stand-in close-request message: a tag, the network and the Tab's address (no timestamp). */
export function closeRequestMessage(network: string, tab: string): Uint8Array {
  return new TextEncoder().encode(`DEXTER:TAB-CLOSE-REQUEST:1|${network}|${tab}`);
}

export function createFakeKit(options: FakeKitOptions = {}) {
  const tabs = new Map<string, AccountTabState>();
  /** Coded refusals the next sends throw (the kit sender's codes); `landed` applies the instructions first. */
  const sendRefusals: { code: string; landed: boolean }[] = [];
  const offers = new Map<string, TabOfferRecord>();
  const calls: { method: string; input?: unknown }[] = [];
  const sent: { purpose: string; kinds: string[] }[] = [];
  const senders: { feePayer: TabSigner }[] = [];

  const nowSec = () => BigInt(Math.floor(Date.now() / 1000));

  const clone = (state: AccountTabState): AccountTabState => ({
    ...state,
    expiresInSec: Math.max(0, Number(state.expiresAt - nowSec())),
    remaining: state.cap - state.spent,
    readAt: nowSec(),
    frontier: { ...state.frontier, quantities: [...state.frontier.quantities] },
  });

  function addOffer(seller: string, tariffHash: Uint8Array = AMOUNT_TARIFF_HASH, paused = false): string {
    const address = randomAddress();
    offers.set(address, {
      address,
      seller,
      id: new Uint8Array(32).fill(1),
      version: 1,
      hash: new Uint8Array(32),
      expiresAt: 1n << 40n,
      paused,
      terms: {},
      priceList: { address: randomAddress(), meters: [TAB_AMOUNT_METER], tariffHash, keepUntil: 1n << 40n, longestOrder: 86_400n },
      billingAuthority: { address: randomAddress(), key: randomAddress(), generation: 1n },
      sellerFeeBps: 100,
      minimumCap: 1n,
      maximumCap: 1_000_000_000n,
      minimumLifeSeconds: 60,
      maximumLifeSeconds: 86_400,
      graceSeconds: 0,
      tail: 0n,
    });
    return address;
  }

  function newTab(input: {
    address: string;
    seller: string;
    offer: string;
    voucherKey: string;
    cap: bigint;
    expiresAt: bigint;
    frontier: { price: bigint; sequenceNumber: bigint };
    tail?: bigint;
    /** The operator's current key; the voucher key on an agent-counter Tab. */
    operator?: string;
  }): AccountTabState {
    return {
      channelId: input.address,
      tallyBook: randomAddress(),
      isOpen: true,
      spent: input.frontier.price,
      remaining: input.cap - input.frontier.price,
      expiresInSec: 0,
      cap: input.cap,
      expiresAt: input.expiresAt,
      closeAt: 0n,
      finalBilled: false,
      voucherKey: input.voucherKey,
      voucherKeyStatus: 'live',
      billableUntil: input.expiresAt,
      closeRequested: false,
      closeMark: 0n,
      endSendableAt: input.expiresAt + 1n,
      buyer: randomAddress(),
      permission: randomAddress(),
      operator: input.operator ?? input.voucherKey,
      order: 1n,
      openedAt: nowSec(),
      seller: input.seller,
      payee: input.seller,
      sellerFeeBps: 100,
      offer: input.offer,
      offerVersion: 1,
      billingAuthority: randomAddress(),
      genesisHash: new Uint8Array(32),
      tariffHash: offers.get(input.offer)?.priceList.tariffHash ?? AMOUNT_TARIFF_HASH,
      prices: [{ numerator: 1n, denominator: 1n, maxUnits: U64_MAX }],
      frontier: { quantities: [input.frontier.price], price: input.frontier.price, sequenceNumber: input.frontier.sequenceNumber },
      segment: 0,
      cycle: {},
      payWithinSeconds: 0,
      lateWindowSeconds: 0,
      graceSeconds: 0,
      tail: input.tail ?? 0n,
      readAt: nowSec(),
      settled: false,
    };
  }

  /** Put an open Tab straight on the fake chain (seller-side tests). */
  function addTab(input: {
    seller: string;
    offer: string;
    voucherKey: string;
    cap?: bigint;
    lifeSeconds?: number;
    frontier?: { price: bigint; sequenceNumber: number };
    tail?: bigint;
    /** A meter- or witness-counted Tab has an operator key other than its voucher key. */
    operator?: string;
  }): string {
    const address = randomAddress();
    const frontier = input.frontier ?? { price: 0n, sequenceNumber: 0 };
    tabs.set(address, newTab({
      address,
      seller: input.seller,
      offer: input.offer,
      voucherKey: input.voucherKey,
      cap: input.cap ?? 10_000_000n,
      expiresAt: nowSec() + BigInt(input.lifeSeconds ?? 3600),
      frontier: { price: frontier.price, sequenceNumber: BigInt(frontier.sequenceNumber) },
      ...(input.tail !== undefined ? { tail: input.tail } : {}),
      ...(input.operator !== undefined ? { operator: input.operator } : {}),
    }));
    return address;
  }

  function setKeyStatus(tab: string, status: VoucherKeyStatus, billableUntil: bigint, billableUpToAmount?: bigint): void {
    const state = tabs.get(tab)!;
    state.voucherKeyStatus = status;
    state.billableUntil = billableUntil;
    if (billableUpToAmount === undefined) delete state.billableUpToAmount;
    else state.billableUpToAmount = billableUpToAmount;
    if (status === 'stopped') state.isOpen = false;
  }

  function applyBill(tab: string, voucher: KitSignedVoucher, final: boolean): void {
    const state = tabs.get(tab)!;
    if (state.voucherKeyStatus === 'stopped') throw refusal('TAB_VOUCHER_KEY_STOPPED');
    const cumulative = voucher.payload.cumulativeAmount;
    if (cumulative < state.frontier.price || (!final && cumulative === state.frontier.price)) {
      throw refusal('TAB_VOUCHER_NOT_FORWARD');
    }
    state.frontier = { quantities: [cumulative], price: cumulative, sequenceNumber: voucher.payload.sequenceNumber };
    state.spent = cumulative;
    if (final) {
      state.finalBilled = true;
      state.isOpen = false;
      state.endSendableAt = 0n;
      if (options.settleOnFinalBill) state.settled = true;
    }
  }

  const kit: AccountTabsKit = {
    TAB_AMOUNT_METER_ID,
    TAB_AMOUNT_METER,
    isAmountOnlyTab: (tab) => Buffer.from(tab.tariffHash).equals(Buffer.from(AMOUNT_TARIFF_HASH)),

    async readTab(_rpc, tab) {
      calls.push({ method: 'readTab', input: tab });
      const state = tabs.get(tab);
      return state ? clone(state) : undefined;
    },

    async readTabOffer(_rpc, offer) {
      calls.push({ method: 'readTabOffer', input: offer });
      const record = offers.get(offer);
      if (!record) throw refusal('TAB_OFFER_NOT_FOUND');
      return record;
    },

    async readTabBill(_rpc, tab, voucher) {
      calls.push({ method: 'readTabBill', input: tab });
      const state = tabs.get(tab)!;
      return state.frontier.price >= voucher.payload.cumulativeAmount ? 'recorded' : 'unobserved';
    },

    checkTabForSeller(state, expected) {
      if (state.seller !== expected.seller) throw refusal('TAB_NOT_SELLERS');
      if (state.offer !== expected.offer) throw refusal('TAB_NOT_UNDER_OFFER');
    },

    async signTabVoucher(input) {
      calls.push({ method: 'signTabVoucher', input });
      const signer = input.signer as FakeSigner;
      if (signer.address !== input.tab.voucherKey) throw refusal('TAB_VOUCHER_KEY');
      if (input.quantities !== undefined && input.cumulativeAmount !== undefined) throw refusal('TAB_VOUCHER_QUANTITIES_OR_AMOUNT');
      if (input.cumulativeAmount === undefined) throw refusal('TAB_VOUCHER_QUANTITIES_OR_AMOUNT');
      if (!kit.isAmountOnlyTab(input.tab)) throw refusal('TAB_VOUCHER_NOT_AMOUNT_ONLY');
      const unsigned: KitSignedVoucher = {
        payload: {
          channelId: input.tab.channelId,
          cumulativeAmount: input.cumulativeAmount,
          sequenceNumber: input.sequenceNumber,
          quantities: [input.cumulativeAmount],
          notAfter: input.notAfter ?? 0n,
          reference: input.reference ?? new Uint8Array(32),
        },
        voucherKey: signer.address,
        signature: new Uint8Array(64),
      };
      return { ...unsigned, signature: nacl.sign.detached(digest(unsigned), signer.secretKey) };
    },

    async verifyTabVoucher(tab, voucher, lastAccepted, now = nowSec()) {
      calls.push({ method: 'verifyTabVoucher', input: voucher });
      const p = voucher.payload;
      if (p.channelId !== tab.channelId) throw refusal('TAB_VOUCHER_CHANNEL');
      if (voucher.voucherKey !== tab.voucherKey) throw refusal('TAB_VOUCHER_KEY');
      if (tab.voucherKeyStatus === 'stopped') throw refusal('TAB_VOUCHER_KEY_STOPPED');
      if (now > tab.billableUntil) throw refusal('TAB_VOUCHER_PAST_BILLABLE');
      if (tab.finalBilled || now > tab.expiresAt) throw refusal('TAB_CLOSED');
      if (p.quantities.length !== 1 || p.quantities[0] !== p.cumulativeAmount) throw refusal('TAB_VOUCHER_AMOUNT');
      if (p.cumulativeAmount <= tab.frontier.price) throw refusal('TAB_VOUCHER_NOT_FORWARD');
      if (p.cumulativeAmount > tab.cap) throw refusal('TAB_VOUCHER_OVER_CAP');
      if (tab.voucherKeyStatus === 'stopping'
        && (tab.billableUpToAmount === undefined || p.cumulativeAmount > tab.billableUpToAmount)) {
        throw refusal('TAB_VOUCHER_PAST_BILLABLE');
      }
      let before = tab.frontier.price;
      if (lastAccepted) {
        if (p.sequenceNumber <= lastAccepted.payload.sequenceNumber) throw refusal('TAB_VOUCHER_SEQUENCE');
        if (lastAccepted.payload.cumulativeAmount > tab.frontier.price) {
          if (p.cumulativeAmount <= lastAccepted.payload.cumulativeAmount) throw refusal('TAB_VOUCHER_NOT_FORWARD');
          before = lastAccepted.payload.cumulativeAmount;
        }
      }
      if (!nacl.sign.detached.verify(digest(voucher), voucher.signature, bs58.decode(voucher.voucherKey))) {
        throw refusal('TAB_VOUCHER_SIGNATURE');
      }
      return { cumulativeAmount: p.cumulativeAmount, increment: p.cumulativeAmount - before };
    },

    async prepareOpenTab(_rpc, input: PrepareOpenTabInput) {
      calls.push({ method: 'prepareOpenTab', input });
      if (options.needsSetup) {
        return {
          status: 'needs-setup',
          steps: [{ step: 'own-line', statement: 'Open your own spending line in the Dexter app', instructions: [] }],
        };
      }
      const offer = offers.get(input.offer)!;
      const address = randomAddress();
      const instruction: FakeInstruction = {
        kind: 'open',
        apply: () => {
          tabs.set(address, newTab({
            address,
            seller: offer.seller,
            offer: offer.address,
            voucherKey: input.operatorKey.address,
            cap: input.cap,
            expiresAt: input.expiresAt,
            frontier: { price: 0n, sequenceNumber: 0n },
          }));
        },
      };
      return {
        status: 'prepared',
        instructions: [instruction],
        tab: address,
        tallyBook: randomAddress(),
        order: 1n,
        signers: [input.operatorKey, input.payer],
        review: { cap: 'Up to $0.05 on this Tab', expiry: 'Ends soon', sellerRate: 'The seller pays Dexter 1.00% of what it bills', hold: 'Unsecured', lines: [] },
      };
    },

    async prepareBillTab(_rpc, input) {
      calls.push({ method: 'prepareBillTab', input });
      const final = input.finalBill === true;
      const instruction: FakeInstruction = {
        kind: final ? 'final-bill' : 'bill',
        apply: () => applyBill(input.tab, input.voucher, final),
      };
      return {
        instructions: [instruction],
        step: { segment: 0, price: input.voucher.payload.cumulativeAmount, increase: 0n },
        tab: clone(tabs.get(input.tab)!),
      };
    },

    async prepareEndTab(_rpc, input) {
      calls.push({ method: 'prepareEndTab', input });
      const instruction: FakeInstruction = {
        kind: 'end',
        apply: () => {
          const state = tabs.get(input.tab)!;
          if (nowSec() < state.endSendableAt) throw refusal('TAB_END_NOT_SENDABLE');
          state.isOpen = false;
        },
      };
      return { instructions: [instruction] };
    },

    async prepareCloseTab(_rpc, input) {
      calls.push({ method: 'prepareCloseTab', input });
      if (options.failCloses) throw new Error('close preparation failed (simulated)');
      const state = tabs.get(input.tab);
      if (!state || !state.settled) return { instructions: [] };
      const linkClose: FakeInstruction = { kind: 'close', apply: () => undefined };
      const tabClose: FakeInstruction = { kind: 'close', apply: () => { tabs.delete(input.tab); } };
      return { instructions: [linkClose, tabClose] };
    },

  };

  if (options.closeRequests) {
    kit.signTabCloseRequest = async (input) => {
      calls.push({ method: 'signTabCloseRequest', input });
      return nacl.sign.detached(closeRequestMessage(input.network, input.tab), (input.signer as FakeSigner).secretKey);
    };
    kit.verifyTabCloseRequest = async (state, input) => {
      calls.push({ method: 'verifyTabCloseRequest', input });
      // Against the operator's key, never the voucher key.
      if (!nacl.sign.detached.verify(closeRequestMessage(input.network, state.channelId), input.signature, bs58.decode(state.operator))) {
        throw refusal('TAB_CLOSE_REQUEST_SIGNATURE');
      }
    };
  }

  // A newer kit exports the seller's end; today's does not (feature detection).
  const sellerEnded = new Set<string>();
  if (options.sellerEnd) {
    const sellerEnd = options.sellerEnd;
    kit.prepareEndTabBySeller = async (_rpc, input) => {
      calls.push({ method: 'prepareEndTabBySeller', input });
      if (typeof sellerEnd === 'object') throw refusal(sellerEnd.refuse);
      const state = tabs.get(input.tab)!;
      if (sellerEnded.has(input.tab) || state.finalBilled) return { status: 'ended', tab: clone(state) };
      const transactions: FakeInstruction[][] = [];
      let bill: { segment: number; price: bigint; increase: bigint } | undefined;
      const voucher = input.voucher;
      if (voucher && voucher.payload.cumulativeAmount > state.frontier.price) {
        if (!('billingKey' in input.by) && !input.billingKey) throw refusal('TAB_BILLING_KEY_REQUIRED');
        const increase = voucher.payload.cumulativeAmount - state.frontier.price;
        transactions.push([{ kind: 'bill', apply: () => applyBill(input.tab, voucher, false) }]);
        bill = { segment: 0, price: voucher.payload.cumulativeAmount, increase };
      }
      transactions.push([{
        kind: 'seller-end',
        apply: () => {
          const current = tabs.get(input.tab)!;
          current.isOpen = false;
          current.endSendableAt = 0n;
          sellerEnded.add(input.tab);
        },
      }]);
      return { status: 'prepared', path: 'billing-key', transactions, ...(bill ? { bill } : {}), tab: clone(state) };
    };
  }

  let signatureCounter = 0;
  const feePayers: { purpose: string; feePayer: TabSigner }[] = [];
  /**
   * Stand-in for the kit's exported `createTabSender({ rpc, feePayer })`: the
   * sender the caller builds and passes as `send`. It signs with `feePayer`.
   */
  const createTabSender = (input: { rpc: object; feePayer: TabSigner }): TabTransactionSender => {
    senders.push({ feePayer: input.feePayer });
    return async ({ instructions, purpose }) => {
      const label = purpose ?? 'unlabelled';
      feePayers.push({ purpose: label, feePayer: input.feePayer });
      const kinds = (instructions as FakeInstruction[]).map((i) => i.kind);
      const refusalNow = sendRefusals.shift();
      if (refusalNow) {
        if (refusalNow.landed) for (const instruction of instructions as FakeInstruction[]) instruction.apply();
        throw Object.assign(new Error(refusalNow.code), { code: refusalNow.code, signature: `sig-refused-${refusalNow.code}` });
      }
      for (const instruction of instructions as FakeInstruction[]) instruction.apply();
      sent.push({ purpose: label, kinds });
      signatureCounter += 1;
      return `sig-${label}-${signatureCounter}`;
    };
  };
  /** A ready sender with a default fee payer, for tests that don't look at fees. */
  const send = createTabSender({ rpc: {}, feePayer: { address: '11111111111111111111111111111111' } });
  senders.length = 0;

  return {
    kit,
    send,
    createTabSender,
    tabs,
    offers,
    sendRefusals,
    sellerEnded,
    feePayers,
    calls,
    sent,
    senders,
    addOffer,
    addTab,
    setKeyStatus,
    install() {
      setAccountTabsKitForTests(kit);
    },
  };
}

export type FakeKit = ReturnType<typeof createFakeKit>;

export function uninstallFakeKit(): void {
  setAccountTabsKitForTests(null);
}
