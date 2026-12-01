/**
 * An in-memory fake of the `@dexterai/account/tabs` surface x402 uses
 * (see ../account-tabs.ts). Vouchers are real Ed25519 signatures over a
 * stand-in digest; "transactions" are instruction objects whose `apply`
 * changes the fake chain when the fake sender lands them.
 */
import nacl from 'tweetnacl';
import bs58 from 'bs58';
import { randomBytes } from 'node:crypto';

import type {
  AccountTabsKit,
  AccountTabState,
  PrepareOpenTabInput,
  SignedVoucher,
  TabMeter,
  TabOfferRecord,
  TabSigner,
  TabTransactionSender,
  VoucherKeyStatus,
} from '../account-tabs';
import { setAccountTabsKitForTests } from '../account-tabs';
import { bytesToHex } from '../voucher-codec';

export const AMOUNT_ONLY_METER_ID = new Uint8Array(16).fill(0xa1);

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

export const amountOnlyMeters = (): TabMeter[] => [
  { id: AMOUNT_ONLY_METER_ID, priceNumerator: 1n, priceDenominator: 1n, maxQuantity: 1n << 62n },
];

interface FakeInstruction {
  kind: 'open' | 'bill' | 'final-bill' | 'end';
  apply(): void;
}

class KitRefusal extends Error {
  constructor(public readonly code: string, detail: string) {
    super(`${code}: ${detail}`);
  }
}

function digest(voucher: SignedVoucher): Uint8Array {
  const p = voucher.payload;
  return new TextEncoder().encode(
    `DEXTER:TALLY:1|${p.channelId}|${p.sequenceNumber}|${p.notAfter}|${p.reference}|${p.quantities.join(',')}`,
  );
}

export interface FakeKitOptions {
  /** Answer prepareOpenTab with needs-setup. */
  needsSetup?: boolean;
  /** Make the next N sends throw after (or before) applying. */
  failSends?: { count: number; afterApply: boolean };
}

export function createFakeKit(options: FakeKitOptions = {}) {
  const tabs = new Map<string, AccountTabState>();
  const offers = new Map<string, TabOfferRecord>();
  const calls: { method: string; input?: unknown }[] = [];
  const sent: { purpose: string; kinds: string[] }[] = [];
  let failSends = options.failSends ? { ...options.failSends } : null;

  const clone = (state: AccountTabState): AccountTabState => ({
    ...state,
    expiresInSec: Math.max(0, Number(state.expiresAt) - Math.floor(Date.now() / 1000)),
    remaining: state.cap - state.spent,
    frontier: { ...state.frontier, quantities: [...state.frontier.quantities] },
  });

  function addOffer(seller: string, meters: TabMeter[] = amountOnlyMeters(), paused = false): string {
    const address = randomAddress();
    offers.set(address, {
      address,
      seller,
      id: 1n,
      version: 1,
      expiresAt: 1n << 40n,
      paused,
      priceList: { address: randomAddress(), meters, tariffHash: new Uint8Array(32), keepUntil: 1n << 40n },
      billingAuthority: { address: randomAddress(), key: randomAddress(), generation: 1 },
      sellerFeeBps: 100,
      minimumCap: 1n,
      maximumCap: 1_000_000_000n,
      minimumLifeSeconds: 60,
      maximumLifeSeconds: 86_400,
    });
    return address;
  }

  /** Put an open Tab straight on the fake chain (seller-side tests). */
  function addTab(input: {
    seller: string;
    offer: string;
    voucherKey: Uint8Array;
    cap?: bigint;
    lifeSeconds?: number;
    frontier?: { price: bigint; sequenceNumber: number };
  }): string {
    const address = randomAddress();
    const now = Math.floor(Date.now() / 1000);
    const frontier = input.frontier ?? { price: 0n, sequenceNumber: 0 };
    tabs.set(address, {
      address,
      isOpen: true,
      spent: frontier.price,
      remaining: (input.cap ?? 10_000_000n) - frontier.price,
      expiresInSec: input.lifeSeconds ?? 3600,
      expiresAt: BigInt(now + (input.lifeSeconds ?? 3600)),
      closeAt: null,
      finalBilled: false,
      cap: input.cap ?? 10_000_000n,
      seller: input.seller,
      payee: input.seller,
      offer: input.offer,
      offerVersion: 1,
      prices: offers.get(input.offer)?.priceList.meters ?? amountOnlyMeters(),
      tariffHash: new Uint8Array(32),
      frontier: { quantities: [frontier.price], price: frontier.price, sequenceNumber: frontier.sequenceNumber },
      voucherKey: input.voucherKey,
      voucherKeyStatus: 'live',
      lastBillableAt: null,
      billingAuthority: randomAddress(),
      payWithinSeconds: 0,
      lateWindowSeconds: 0,
      sellerFeeBps: 100,
    });
    return address;
  }

  function setKeyStatus(tab: string, status: VoucherKeyStatus, lastBillableAt: bigint | null): void {
    const state = tabs.get(tab)!;
    state.voucherKeyStatus = status;
    state.lastBillableAt = lastBillableAt;
  }

  function applyBill(tab: string, voucher: SignedVoucher, final: boolean): void {
    const state = tabs.get(tab)!;
    const cumulative = BigInt(voucher.payload.cumulativeAmount);
    if (cumulative < state.frontier.price || (!final && cumulative === state.frontier.price)) {
      throw new KitRefusal('not_forward', 'bill is not forward of the frontier');
    }
    state.frontier = { quantities: [cumulative], price: cumulative, sequenceNumber: voucher.payload.sequenceNumber };
    state.spent = cumulative;
    if (final) {
      state.finalBilled = true;
      state.isOpen = false;
    }
  }

  const kit: AccountTabsKit = {
    AMOUNT_ONLY_METER_ID,

    async readTab(_rpc, tab) {
      calls.push({ method: 'readTab', input: tab });
      const state = tabs.get(tab);
      if (!state) throw new KitRefusal('not_found', `no Tab at ${tab}`);
      return clone(state);
    },

    async readTabOffer(_rpc, offer) {
      calls.push({ method: 'readTabOffer', input: offer });
      const record = offers.get(offer);
      if (!record) throw new KitRefusal('not_found', `no offer at ${offer}`);
      return record;
    },

    async readTabBill(_rpc, tab, voucher) {
      calls.push({ method: 'readTabBill', input: tab });
      const state = tabs.get(tab)!;
      return state.frontier.price >= BigInt(voucher.payload.cumulativeAmount) ? 'recorded' : 'unobserved';
    },

    checkTabForSeller(state, expected) {
      if (state.seller !== expected.seller) throw new KitRefusal('wrong_seller', 'not this seller');
      if (state.offer !== expected.offer) throw new KitRefusal('wrong_offer', 'not under this offer');
    },

    async signTabVoucher(input) {
      calls.push({ method: 'signTabVoucher', input });
      const signer = input.signer as FakeSigner;
      const payload = {
        channelId: input.tab.address,
        cumulativeAmount: input.cumulativeAmount.toString(),
        sequenceNumber: input.sequenceNumber,
        // Amount-only: one meter at 1/1, so the quantity is the amount.
        quantities: [input.cumulativeAmount.toString()],
        notAfter: Number(input.notAfter ?? 0n),
        reference: bytesToHex(input.reference ?? new Uint8Array(32)),
      };
      const unsigned: SignedVoucher = { payload, voucherKey: signer.publicKey, signature: new Uint8Array(64) };
      return { ...unsigned, signature: nacl.sign.detached(digest(unsigned), signer.secretKey) };
    },

    verifyTabVoucher(tab, voucher, lastAccepted) {
      calls.push({ method: 'verifyTabVoucher', input: voucher });
      if (!nacl.sign.detached.verify(digest(voucher), voucher.signature, voucher.voucherKey)) {
        throw new KitRefusal('signature_invalid', 'Ed25519 verify failed');
      }
      if (bs58.encode(voucher.voucherKey) !== bs58.encode(tab.voucherKey)) {
        throw new KitRefusal('wrong_key', 'not the Tab\'s voucher key');
      }
      if (
        tab.voucherKeyStatus === 'stopped'
        || (tab.lastBillableAt !== null && BigInt(Math.floor(Date.now() / 1000)) >= tab.lastBillableAt)
      ) {
        throw new KitRefusal('key_stopped', 'voucher key past its last billable moment');
      }
      const cumulative = BigInt(voucher.payload.cumulativeAmount);
      if (voucher.payload.quantities.length !== 1 || voucher.payload.quantities[0] !== voucher.payload.cumulativeAmount) {
        throw new KitRefusal('price_mismatch', 'quantities do not price to the amount');
      }
      if (cumulative > tab.cap) throw new KitRefusal('above_cap', `${cumulative} > cap ${tab.cap}`);
      if (cumulative < tab.frontier.price || voucher.payload.sequenceNumber <= tab.frontier.sequenceNumber) {
        throw new KitRefusal('not_forward', 'not forward of the billed frontier');
      }
      if (lastAccepted && voucher.payload.sequenceNumber <= lastAccepted.payload.sequenceNumber
        && voucher.payload.cumulativeAmount !== lastAccepted.payload.cumulativeAmount) {
        throw new KitRefusal('sequence', 'sequence not after the last accepted');
      }
      const base = lastAccepted ? BigInt(lastAccepted.payload.cumulativeAmount) : tab.frontier.price;
      return { cumulativeAmount: cumulative, increment: cumulative - base };
    },

    async prepareOpenTab(_rpc, input: PrepareOpenTabInput) {
      calls.push({ method: 'prepareOpenTab', input });
      if (options.needsSetup) {
        return { status: 'needs-setup', steps: [{ kind: 'open-own-line', description: 'open your own spending line' }] };
      }
      const offer = offers.get(input.offer)!;
      const address = randomAddress();
      const instruction: FakeInstruction = {
        kind: 'open',
        apply: () => {
          tabs.set(address, {
            address,
            isOpen: true,
            spent: 0n,
            remaining: input.cap,
            expiresInSec: 0,
            expiresAt: input.expiresAt,
            closeAt: null,
            finalBilled: false,
            cap: input.cap,
            seller: offer.seller,
            payee: offer.seller,
            offer: offer.address,
            offerVersion: offer.version,
            prices: offer.priceList.meters,
            tariffHash: offer.priceList.tariffHash,
            frontier: { quantities: [0n], price: 0n, sequenceNumber: 0 },
            voucherKey: (input.operatorKey as FakeSigner).publicKey,
            voucherKeyStatus: 'live',
            lastBillableAt: null,
            billingAuthority: offer.billingAuthority.address,
            payWithinSeconds: 0,
            lateWindowSeconds: 0,
            sellerFeeBps: offer.sellerFeeBps,
          });
        },
      };
      return {
        status: 'prepared',
        instructions: [instruction],
        tab: address,
        tallyBook: randomAddress(),
        order: 1n,
        signers: [input.operatorKey, input.payer],
        review: { lines: ['Cap', 'Expiry', 'Seller rate 1%', 'Unsecured'] },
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
        step: { segment: randomAddress(), price: BigInt(input.voucher.payload.cumulativeAmount), increase: 0n },
        tab: input.tab,
      };
    },

    async prepareEndTab(_rpc, input) {
      calls.push({ method: 'prepareEndTab', input });
      const instruction: FakeInstruction = {
        kind: 'end',
        apply: () => {
          const state = tabs.get(input.tab)!;
          if (BigInt(Math.floor(Date.now() / 1000)) < state.expiresAt) {
            throw new KitRefusal('not_ended', 'Tab has not expired');
          }
          state.isOpen = false;
        },
      };
      return { instructions: [instruction] };
    },
  };

  let signatureCounter = 0;
  const send: TabTransactionSender = async ({ instructions, purpose }) => {
    const kinds = (instructions as FakeInstruction[]).map((i) => i.kind);
    if (failSends && failSends.count > 0) {
      failSends.count -= 1;
      if (failSends.afterApply) for (const instruction of instructions as FakeInstruction[]) instruction.apply();
      throw new Error('send failed (simulated lost reply)');
    }
    for (const instruction of instructions as FakeInstruction[]) instruction.apply();
    sent.push({ purpose, kinds });
    signatureCounter += 1;
    return `sig-${purpose}-${signatureCounter}`;
  };

  return {
    kit,
    send,
    tabs,
    offers,
    calls,
    sent,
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
