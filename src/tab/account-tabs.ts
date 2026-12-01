/**
 * The slice of `@dexterai/account/tabs` that `@dexterai/x402/tab` uses.
 *
 * An x402 Tab is a ClaimsCore Running Tab on the Dexter Account. The buyer's
 * operator signs one commit under the seller's standing offer, the Tab's
 * voucher key (today the operator key) signs cumulative tallies (the
 * vouchers), and the seller's own billing key bills them on chain. No
 * facilitator signs or sends any Tab step.
 *
 * `@dexterai/account/tabs` is not published yet. This file declares the kit
 * surface x402 calls, as types only, matching the kit source at
 * dexter-account `feat/kit-tabs-20261130` b648b7d0 (`tab-vouchers.ts`,
 * `tab-state.ts`, `tab-readers.ts`, `tab-bill.ts`, `tab-sender.ts`,
 * `tab-api.ts`, `tabs.ts`) and TABS-API.md. Every shape here matches that
 * source, except what carries a `KIT-SHAPE:` comment: the close-request
 * signing pair of ruling 9, whose signatures have not arrived yet. The
 * seller's end (ruling 8) matches its exported types at wip/kit-tabs-seller
 * f9f834b1. The real module loads lazily
 * behind {@link loadAccountTabs}, which also converts, in one place, between
 * the kit's bigint voucher and x402's wire voucher (decimal strings, hex).
 *
 * x402 depends on `@dexterai/account` as an OPTIONAL peer, and stays free of
 * `@solana/kit`: kit objects (RPC, signers, instructions) pass through opaque.
 */

import bs58 from 'bs58';

import type { AtomicAmount } from './amounts';

/** The module x402 loads. Named once so the error and the loader agree. */
export const ACCOUNT_TABS_MODULE = '@dexterai/account/tabs';

// ── Values the kit passes around (opaque to x402) ───────────────────────

/** A base58 Solana address (the kit's branded `Address`). */
export type TabAddress = string;

/** A `@solana/kit` RPC the kit's readers accept (the kit's `TabsRpc`). */
export type TabsRpc = object;

/**
 * A `@solana/kit` signer. The operator key that signs vouchers must be a
 * `MessagePartialSigner` (a `KeyPairSigner` is one); a signer that pays or
 * bills is a `TransactionSigner`. x402 reads only `address`.
 */
export interface TabSigner {
  readonly address: TabAddress;
}

/** A `@solana/kit` `Instruction`. */
export type TabInstruction = object;

/**
 * The kit's `NumberStore`: allocates the commit's order number once per
 * intent and persists it. It must be durable: it is what stops a crash
 * between preparing and landing a commit from opening a second Tab.
 */
export type TabNumberStore = object;

/**
 * The voucher key's standing on a Tab. Until lane 6's retired-key path lands
 * the kit never reports `'stopping'`: a stop leaves no grace, and the key goes
 * straight to `'stopped'`.
 */
export type VoucherKeyStatus = 'live' | 'stopping' | 'stopped';

/**
 * The fixed meter id of the amount-only price list: the UTF-8 text
 * `DEXTER:TAB-AMOUNT:1` followed by zeros, 32 bytes. The kit exports it as
 * `TAB_AMOUNT_METER_ID`; this copy lets x402 name the value without loading
 * the kit.
 */
export const TAB_AMOUNT_METER_ID: Uint8Array = (() => {
  const id = new Uint8Array(32);
  id.set(new TextEncoder().encode('DEXTER:TAB-AMOUNT:1'));
  return id;
})();

// ── The kit's vouchers (tab-vouchers.ts) ────────────────────────────────

/** The kit's `VoucherPayload`: bigint base units, a 32-byte reference. */
export interface KitVoucherPayload {
  channelId: TabAddress;
  cumulativeAmount: bigint;
  sequenceNumber: bigint;
  quantities: readonly bigint[];
  /** Cluster time; 0n for none. */
  notAfter: bigint;
  reference: Uint8Array;
}

/** The kit's `SignedVoucher`. */
export interface KitSignedVoucher {
  payload: KitVoucherPayload;
  voucherKey: TabAddress;
  signature: Uint8Array;
}

// ── x402's voucher (the wire and ledger form) ───────────────────────────

/**
 * What a voucher commits to, in x402's wire form: the kit's `VoucherPayload`
 * with amounts as canonical decimal strings, the sequence and `notAfter` as
 * numbers and `reference` as hex. The loader converts to and from the kit's
 * bigint form.
 */
export interface VoucherPayload {
  /** The Tab's address (base58). */
  channelId: string;
  /** What `quantities` cost at the Tab's prices, atomic units. */
  cumulativeAmount: AtomicAmount;
  /** Strictly increasing per Tab. */
  sequenceNumber: number;
  /** One cumulative count per meter; `[cumulativeAmount]` on an amount-only Tab. */
  quantities: AtomicAmount[];
  /** Unix seconds after which the voucher may not be billed; 0 for none. */
  notAfter: number;
  /** 32 bytes the seller defines, hex. */
  reference: string;
}

/** A voucher signed by the Tab's voucher key (Ed25519 over `DEXTER:TALLY:1`). */
export interface SignedVoucher {
  payload: VoucherPayload;
  /** The key that signs this Tab's vouchers, as an address (base58). */
  voucherKey: TabAddress;
  /** Ed25519 signature over the tally digest, 64 bytes. */
  signature: Uint8Array;
}

// ── The kit's records (tab-state.ts, TABS-API.md) ───────────────────────

/** One meter's price without its id, as the Tab's tally book holds it (the generated `MeterPrice`). */
export interface TabMeterPrice {
  numerator: bigint;
  denominator: bigint;
  maxUnits: bigint;
}

/** A price-list meter (the generated `Meter`). */
export interface TabMeter extends TabMeterPrice {
  id: Uint8Array;
}

/**
 * The kit's `TabState` (from `readTab`), as in `tab-state.ts`. x402 names it
 * `AccountTabState` because x402's own `TabState` (the buyer handle's state in
 * human units) keeps its name; x402 never exports this type.
 */
export interface AccountTabState {
  /** The Tab's address: x402's `channelId`. */
  channelId: TabAddress;
  tallyBook: TabAddress;
  /** Whether a voucher can bill now. */
  isOpen: boolean;
  /** What the Tab's bills have captured. */
  spent: bigint;
  remaining: bigint;
  expiresInSec: number;
  cap: bigint;
  expiresAt: bigint;
  /** When a close takes effect; 0n for none. */
  closeAt: bigint;
  finalBilled: boolean;
  voucherKey: TabAddress;
  voucherKeyStatus: VoucherKeyStatus;
  /** The last second a voucher signed by `voucherKey` can still be billed (the Tab's expiry at the latest). */
  billableUntil: bigint;
  /** For a `stopping` key, the highest voucher price that still bills. Always undefined until lane 6. */
  billableUpToAmount?: bigint;
  closeRequested: boolean;
  closeMark: bigint;
  /** The first second anyone may send `end_running_tab`; 0n when the Tab ended by its final bill. */
  endSendableAt: bigint;
  buyer: TabAddress;
  permission: TabAddress;
  operator: TabAddress;
  order: bigint;
  openedAt: bigint;
  seller: TabAddress;
  payee: TabAddress;
  sellerFeeBps: number;
  offer: TabAddress;
  offerVersion: number;
  billingAuthority: TabAddress;
  genesisHash: Uint8Array;
  tariffHash: Uint8Array;
  prices: readonly TabMeterPrice[];
  frontier: { quantities: readonly bigint[]; price: bigint; sequenceNumber: bigint };
  segment: number;
  /** The generated `CycleTerms`; opaque to x402. */
  cycle: object;
  payWithinSeconds: number;
  lateWindowSeconds: number;
  graceSeconds: number;
  /** The Tab's effective tail: the most it lets go unbilled past a stop. */
  tail: bigint;
  /** Cluster time of the read. */
  readAt: bigint;
  /**
   * The Tab ended and owes nothing more, with no settlement hold in force:
   * its closes can run now and return every deposit (`prepareCloseTab` is
   * empty until then).
   */
  settled: boolean;
}

/**
 * The standing offer, its sealed price list and its billing authority
 * (`tab-readers.ts`). `terms` (the generated `OfferTerms`) is opaque here.
 */
export interface TabOfferRecord {
  address: TabAddress;
  seller: TabAddress;
  /** The offer's 32-byte id. */
  id: Uint8Array;
  version: number;
  hash: Uint8Array;
  expiresAt: bigint;
  paused: boolean;
  terms: object;
  priceList: {
    address: TabAddress;
    meters: readonly TabMeter[];
    tariffHash: Uint8Array;
    keepUntil: bigint;
    longestOrder: bigint;
  };
  billingAuthority: { address: TabAddress; key: TabAddress; generation: bigint };
  sellerFeeBps: number;
  minimumCap: bigint;
  maximumCap: bigint;
  minimumLifeSeconds: number;
  maximumLifeSeconds: number;
  graceSeconds: number;
  /** The offer's tail; a Tab carries the smaller of this and the buyer's ceiling. */
  tail: bigint;
}

// ── The buyer's commit ──────────────────────────────────────────────────

/** The lender side of a Tab paid on credit. Opaque to x402. */
export type TabLender = object;

/** Paying from the buyer's own cash (the default) or on a named lender's line. */
export type TabFunding = 'own' | { lender: TabLender };

export interface PrepareOpenTabInput {
  principal: TabAddress;
  actor: TabAddress;
  mandate: TabAddress;
  operatorKey: TabSigner;
  offer: TabAddress;
  cap: bigint;
  expiresAt: bigint;
  /** `'own'` when omitted. */
  funding?: TabFunding;
  /** Required and durable. */
  numbers: TabNumberStore;
  payer: TabSigner;
}

/** The text the buyer's approval screen shows (the kit's `TabReview`). */
export interface TabOpenReview {
  cap: string;
  expiry: string;
  sellerRate: string;
  hold: string;
  lines: readonly string[];
}

/** The seller's one-approval setup steps (`prepareSellerTabSetup`). */
export type SellerTabSetupStepName = 'receiving-custody' | 'billing-key' | 'price-list' | 'offer';

/** The buyer's own-line setup steps (a `needs-setup` answer). */
export type BuyerTabSetupStepName = 'own-facility' | 'own-line' | 'own-terms';

/** One setup step (the kit's `TabSetupStep`). */
export interface TabSetupStep<Name extends string = SellerTabSetupStepName | BuyerTabSetupStepName> {
  step: Name;
  /** What the step does, in words a person can act on. */
  statement: string;
  instructions: readonly TabInstruction[];
}

export interface PreparedOpenTab {
  status: 'prepared';
  /** Transactions to land first, in order (a long price list grows the tally book first). */
  before?: readonly (readonly TabInstruction[])[];
  instructions: readonly TabInstruction[];
  tab: TabAddress;
  tallyBook: TabAddress;
  order: bigint;
  signers: readonly TabSigner[];
  review: TabOpenReview;
}

/** That order number already committed; the Tab exists. */
export interface RecordedOpenTab {
  status: 'recorded';
  tab: TabAddress;
}

/** The buyer's own line does not exist yet: the steps, never an error about a facility. */
export interface OpenTabNeedsSetup {
  status: 'needs-setup';
  steps: readonly TabSetupStep<BuyerTabSetupStepName>[];
}

export type OpenTabPreparation = PreparedOpenTab | RecordedOpenTab | OpenTabNeedsSetup;

// ── Billing, the end and the closes ─────────────────────────────────────

export interface PrepareBillTabInput {
  tab: TabAddress;
  voucher: KitSignedVoucher;
  billingKey: TabSigner;
  payer: TabSigner;
  /**
   * The seller's close: the Tab ends with this bill. Like every bill it must be
   * forward of the billed frontier and move the price (`TallyNotForward`,
   * `TallyPriceUnmoved`), so a seller with nothing unbilled cannot final-bill.
   */
  finalBill?: boolean;
  serviceWithoutPool?: boolean;
}

export interface PreparedTabBill {
  instructions: readonly TabInstruction[];
  /** `segment` is the segment's number. */
  step: { segment: number; price: bigint; increase: bigint };
  /** The Tab's state the bill was prepared from. */
  tab: AccountTabState;
}

export interface PreparedTabStep {
  instructions: readonly TabInstruction[];
}

/**
 * Who ends a Running Tab on the seller's side (the kit's `TabSellerEnder`):
 * the billing key, the seller principal's native owner, or its passkey owner.
 */
export type TabSellerEnder = { billingKey: TabSigner } | { owner: TabSigner } | { passkey: object };

/** The kit's `PrepareEndTabBySellerInput`. */
export interface PrepareEndTabBySellerInput {
  tab: TabAddress;
  /** Pays the fees. The end creates nothing. */
  payer: TabSigner;
  by: TabSellerEnder;
  /** The seller's latest voucher; billed FIRST (not final) when past the billed frontier. */
  voucher?: KitSignedVoucher;
  /** Bills `voucher` when `by` isn't `{ billingKey }`. */
  billingKey?: TabSigner;
  serviceWithoutPool?: boolean;
  abortSignal?: AbortSignal;
}

/** The kit's `PreparedEndTabBySeller`. */
export type PreparedEndTabBySeller =
  | { status: 'prepared'; path: 'billing-key' | 'owner'; transactions: readonly (readonly TabInstruction[])[];
      bill?: PreparedTabBill['step']; tab: AccountTabState }
  | { status: 'approval'; path: 'passkey'; before: readonly (readonly TabInstruction[])[]; preparation: object;
      bill?: PreparedTabBill['step']; tab: AccountTabState }
  | { status: 'ended'; tab: AccountTabState };

/** Who asks to close (the kit's `TabCloseRequester`). */
export type TabCloseRequester = { operator: TabSigner } | { owner: TabSigner } | { passkey: object };

/** The kit's `PreparedRequestTabClose` (tab-api.ts). */
export type PreparedRequestTabClose =
  | { status: 'prepared'; path: 'operator' | 'owner'; instructions: readonly TabInstruction[]; closeAt: bigint; closeMark: bigint; tab: AccountTabState }
  | { status: 'approval'; path: 'passkey'; preparation: object; closeAt: bigint; closeMark: bigint; tab: AccountTabState }
  | { status: 'requested'; closeAt: bigint; closeMark: bigint; tab: AccountTabState };

// ── The kit surface x402 calls ──────────────────────────────────────────

/** `@dexterai/account/tabs` as the kit exports it (bigint vouchers). */
export interface AccountTabsKit {
  readonly TAB_AMOUNT_METER_ID: Uint8Array;
  readonly TAB_AMOUNT_METER: Readonly<TabMeter>;
  /** Whether a Tab (or an offer's price list) is amount-only, by its tariff hash. */
  isAmountOnlyTab(tab: { tariffHash: Uint8Array }): boolean;

  /** `undefined` when no Tab is there (never committed, or closed after it ended). */
  readTab(rpc: TabsRpc, tab: TabAddress, options?: { abortSignal?: AbortSignal }): Promise<AccountTabState | undefined>;
  /** Throws `TAB_OFFER_NOT_FOUND` when no offer is there. */
  readTabOffer(rpc: TabsRpc, offer: TabAddress): Promise<TabOfferRecord>;
  /** `'recorded'` once the frontier covers the voucher. */
  readTabBill(rpc: TabsRpc, tab: TabAddress, voucher: KitSignedVoucher): Promise<'recorded' | 'unobserved'>;
  /** Throws a coded refusal; `billingAuthority`, if given, must equal the Tab's. */
  checkTabForSeller(
    state: AccountTabState,
    expected: { seller: TabAddress; offer: TabAddress; billingAuthority?: TabAddress },
  ): void;

  /** Give `cumulativeAmount` (amount-only Tab) or `quantities`, never both. */
  signTabVoucher(input: {
    tab: AccountTabState;
    signer: TabSigner;
    quantities?: readonly bigint[];
    cumulativeAmount?: bigint;
    sequenceNumber: bigint;
    notAfter?: bigint;
    reference?: Uint8Array;
  }): Promise<KitSignedVoucher>;
  /** Async (WebCrypto Ed25519). `now`: cluster seconds, the wall clock by default. */
  verifyTabVoucher(
    tab: AccountTabState,
    voucher: KitSignedVoucher,
    lastAccepted?: KitSignedVoucher,
    now?: bigint,
  ): Promise<{ cumulativeAmount: bigint; increment: bigint }>;

  prepareOpenTab(rpc: TabsRpc, input: PrepareOpenTabInput): Promise<OpenTabPreparation>;
  prepareBillTab(rpc: TabsRpc, input: PrepareBillTabInput): Promise<PreparedTabBill>;
  /** Call once `readTab` reports `endSendableAt` reached. */
  prepareEndTab(rpc: TabsRpc, input: { tab: TabAddress; payer: TabSigner; serviceWithoutPool?: boolean }): Promise<PreparedTabStep>;
  /**
   * The closes of an ended Tab, in order, as one set of instructions; empty
   * until the Tab is `settled` (and once it is gone). The closes create
   * nothing, so there is no payer: every deposit returns to the payer
   * recorded for it, and the transaction's fee payer pays only the fee.
   */
  prepareCloseTab(rpc: TabsRpc, input: { tab: TabAddress }): Promise<PreparedTabStep>;
  /**
   * The seller's end of a Running Tab (CREDIT SEAT 2, ruling 8): the seller
   * may end its Tab at any time, with no grace. A voucher past the billed
   * frontier is billed first (not final), then the Tab ends; with nothing
   * unbilled it is just the end. `transactions` land in order; `'ended'`
   * means nothing to send. Refusals: `TAB_NOT_RUNNING_TAB`,
   * `TAB_NOT_THIS_SELLER`, `TAB_BILLING_KEY_REQUIRED`.
   *
   * Optional: the types are exported from the kit's `./tabs`, the body and
   * the program instruction (`end_running_tab_by_seller`) are not on a served
   * build yet. x402 uses it only when the loaded module exports it.
   */
  prepareEndTabBySeller?(rpc: TabsRpc, input: PrepareEndTabBySellerInput): Promise<PreparedEndTabBySeller>;
  /**
   * Sign the buyer's close request for a Tab it signed no voucher on (CREDIT
   * SEAT 2, ruling 9). The signer is the Tab operator's current key, the key
   * the program accepts for the buyer's on-chain close request; not the
   * voucher key, which on a meter- or witness-counted Tab is the counter's.
   * The message is a tag, the network (the CAIP-2 string the payment names)
   * and the Tab's address, and nothing else. There is deliberately no
   * timestamp and no freshness window: a Tab's address is never reused, so a
   * replay can only repeat the buyer's own request. Nobody should add a
   * freshness number.
   *
   * KIT-SHAPE: ACCOUNT PROGRAMS is adding it beside the voucher functions;
   * the input names, the async return and the 64-byte signature are guesses
   * until its signature arrives. Optional: x402 uses it only when the loaded
   * module exports it.
   */
  signTabCloseRequest?(input: { tab: TabAddress; network: string; signer: TabSigner }): Promise<Uint8Array>;
  /**
   * Verify a close request against the Tab: the signature must be the Tab
   * operator's current key (`state.operator`) over the tag, `network` and the
   * Tab's address. Throws a coded refusal.
   *
   * KIT-SHAPE: the input names, the async return and the refusal shape are
   * guesses until its signature arrives. Optional, feature-detected.
   */
  verifyTabCloseRequest?(state: AccountTabState, input: { network: string; signature: Uint8Array }): Promise<void>;
  /**
   * The buyer's on-chain close request (`request_tab_close`). Declared for a
   * later kit version and UNUSED by x402: the instruction exists only on
   * `wip/buyer-close-20261130`, not on integration or any served validator.
   */
  prepareRequestTabClose?(rpc: TabsRpc, input: {
    tab: TabAddress;
    payer: TabSigner;
    by: TabCloseRequester;
    abortSignal?: AbortSignal;
  }): Promise<PreparedRequestTabClose>;

}

/**
 * The refusal codes of the kit's ready sender (`createTabSender`). Each
 * means "not known to have landed": a caller that may have landed something
 * reads the chain before treating it as unsent (for a bill, `readTabBill`).
 * - `TAB_SEND_REFUSED`: the node refused it before it ran (preflight included).
 * - `TAB_SEND_FAILED`: it ran and failed.
 * - `TAB_SEND_EXPIRED`: its blockhash expired without it being seen.
 */
export type TabSendRefusalCode = 'TAB_SEND_REFUSED' | 'TAB_SEND_FAILED' | 'TAB_SEND_EXPIRED';

// ── Sending ─────────────────────────────────────────────────────────────

/** What a transaction x402 lands does, for logs and the sender's policy. */
export type TabTransactionPurpose = 'open-tab' | 'bill-tab' | 'final-bill' | 'seller-end' | 'end-tab' | 'close-tab';

/**
 * Lands one transaction and resolves with its signature once confirmed: the
 * kit's `TabSender`. Required on both sides, and nobody writes one (CREDIT
 * SEAT 2, ruling 4): pass `send: createTabSender({ rpc, feePayer })` from
 * `@dexterai/account/tabs`, with the same fee payer you give x402. It signs
 * with that fee payer and every signer the instructions carry. A thrown
 * error, `TAB_SEND_REFUSED` / `TAB_SEND_FAILED` / `TAB_SEND_EXPIRED`
 * included, means "not known to have landed": x402 then reads the chain
 * (`readTabBill`) before treating a bill as unsent.
 */
export type TabTransactionSender = (transaction: {
  instructions: readonly TabInstruction[];
  purpose?: TabTransactionPurpose | (string & {});
}) => Promise<string>;

/** The error x402 throws when a Tab call is given no `send`. */
export const MISSING_TAB_SENDER =
  'send is required: pass send: createTabSender({ rpc, feePayer }) from @dexterai/account/tabs ' +
  '(the kit\'s ready sender; nobody writes one)';

/** Refuse a missing or non-function `send`, pointing at `createTabSender`. */
export function requireTabSender(send: unknown): TabTransactionSender {
  if (typeof send !== 'function') throw new TypeError(MISSING_TAB_SENDER);
  return send as TabTransactionSender;
}

// ── Conversion between x402's wire voucher and the kit's ────────────────

const CANONICAL_ATOMIC = /^(0|[1-9][0-9]*)$/;

function atomicToBigint(value: string, field: string): bigint {
  if (typeof value !== 'string' || !CANONICAL_ATOMIC.test(value)) {
    throw Object.assign(new Error(`voucher ${field} must be a canonical atomic amount`), { code: 'TAB_VOUCHER_WIRE' });
  }
  return BigInt(value);
}

function bigintToSafeNumber(value: bigint, field: string): number {
  if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw Object.assign(new Error(`voucher ${field} is outside the safe integer range`), { code: 'TAB_VOUCHER_WIRE' });
  }
  return Number(value);
}

function hexToBytes32(hex: string): Uint8Array {
  if (typeof hex !== 'string' || !/^[0-9a-f]{64}$/.test(hex)) {
    throw Object.assign(new Error('voucher reference must be 32 bytes of lowercase hex'), { code: 'TAB_VOUCHER_WIRE' });
  }
  return Uint8Array.from(hex.match(/../g)!, (byte) => parseInt(byte, 16));
}

function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (const byte of bytes) out += byte.toString(16).padStart(2, '0');
  return out;
}

/** x402 wire voucher to the kit's. */
export function toKitVoucher(voucher: SignedVoucher): KitSignedVoucher {
  const p = voucher.payload;
  return {
    payload: {
      channelId: p.channelId,
      cumulativeAmount: atomicToBigint(p.cumulativeAmount, 'cumulativeAmount'),
      sequenceNumber: BigInt(p.sequenceNumber),
      quantities: p.quantities.map((q) => atomicToBigint(q, 'quantities')),
      notAfter: BigInt(p.notAfter),
      reference: hexToBytes32(p.reference),
    },
    voucherKey: voucher.voucherKey,
    signature: Uint8Array.from(voucher.signature),
  };
}

/** The kit's voucher to x402's wire voucher. */
export function fromKitVoucher(voucher: KitSignedVoucher): SignedVoucher {
  const p = voucher.payload;
  return {
    payload: {
      channelId: p.channelId,
      cumulativeAmount: p.cumulativeAmount.toString(),
      sequenceNumber: bigintToSafeNumber(p.sequenceNumber, 'sequenceNumber'),
      quantities: p.quantities.map((q) => q.toString()),
      notAfter: bigintToSafeNumber(p.notAfter, 'notAfter'),
      reference: bytesToHex(p.reference),
    },
    voucherKey: voucher.voucherKey,
    signature: Uint8Array.from(voucher.signature),
  };
}

/** The 32 public-key bytes of an address (what the deprecated `sessionPublicKey` returns). */
export function addressBytes(address: TabAddress): Uint8Array {
  const bytes = bs58.decode(address);
  if (bytes.length !== 32) throw new Error(`not a 32-byte address: ${address}`);
  return bytes;
}

/**
 * The kit as x402 calls it: the same functions, with vouchers in x402's wire
 * form. The only place the two voucher forms meet.
 */
export interface TabsKit extends Omit<AccountTabsKit, 'readTabBill' | 'signTabVoucher' | 'verifyTabVoucher' | 'prepareBillTab' | 'prepareEndTabBySeller' | 'signTabCloseRequest' | 'verifyTabCloseRequest'> {
  /** Present only when the loaded kit exports it (feature detection). */
  signTabCloseRequest?(input: { tab: TabAddress; network: string; signer: TabSigner }): Promise<Uint8Array>;
  /** Present only when the loaded kit exports it (feature detection). */
  verifyTabCloseRequest?(state: AccountTabState, input: { network: string; signature: Uint8Array }): Promise<void>;
  /** Present only when the loaded kit exports it (feature detection, never a version check). */
  prepareEndTabBySeller?(
    rpc: TabsRpc,
    input: Omit<PrepareEndTabBySellerInput, 'voucher'> & { voucher?: SignedVoucher },
  ): Promise<PreparedEndTabBySeller>;
  readTabBill(rpc: TabsRpc, tab: TabAddress, voucher: SignedVoucher): Promise<'recorded' | 'unobserved'>;
  signTabVoucher(input: {
    tab: AccountTabState;
    signer: TabSigner;
    cumulativeAmount: bigint;
    sequenceNumber: number;
  }): Promise<SignedVoucher>;
  verifyTabVoucher(
    tab: AccountTabState,
    voucher: SignedVoucher,
    lastAccepted?: SignedVoucher,
  ): Promise<{ cumulativeAmount: bigint; increment: bigint }>;
  prepareBillTab(rpc: TabsRpc, input: Omit<PrepareBillTabInput, 'voucher'> & { voucher: SignedVoucher }): Promise<PreparedTabBill>;
}

function adapt(kit: AccountTabsKit): TabsKit {
  const endBySeller = typeof kit.prepareEndTabBySeller === 'function' ? kit.prepareEndTabBySeller.bind(kit) : undefined;
  const signClose = typeof kit.signTabCloseRequest === 'function' ? kit.signTabCloseRequest.bind(kit) : undefined;
  const verifyClose = typeof kit.verifyTabCloseRequest === 'function' ? kit.verifyTabCloseRequest.bind(kit) : undefined;
  return {
    ...(signClose ? { signTabCloseRequest: signClose } : {}),
    ...(verifyClose ? { verifyTabCloseRequest: verifyClose } : {}),
    ...(endBySeller
      ? {
          prepareEndTabBySeller: (rpc: TabsRpc, input: Omit<PrepareEndTabBySellerInput, 'voucher'> & { voucher?: SignedVoucher }) => {
            const { voucher, ...rest } = input;
            return endBySeller(rpc, { ...rest, ...(voucher ? { voucher: toKitVoucher(voucher) } : {}) });
          },
        }
      : {}),
    TAB_AMOUNT_METER_ID: kit.TAB_AMOUNT_METER_ID,
    TAB_AMOUNT_METER: kit.TAB_AMOUNT_METER,
    isAmountOnlyTab: (tab) => kit.isAmountOnlyTab(tab),
    readTab: (rpc, tab, options) => kit.readTab(rpc, tab, options),
    readTabOffer: (rpc, offer) => kit.readTabOffer(rpc, offer),
    readTabBill: (rpc, tab, voucher) => kit.readTabBill(rpc, tab, toKitVoucher(voucher)),
    checkTabForSeller: (state, expected) => kit.checkTabForSeller(state, expected),
    signTabVoucher: async (input) => fromKitVoucher(await kit.signTabVoucher({
      tab: input.tab,
      signer: input.signer,
      cumulativeAmount: input.cumulativeAmount,
      sequenceNumber: BigInt(input.sequenceNumber),
    })),
    verifyTabVoucher: (tab, voucher, lastAccepted) => kit.verifyTabVoucher(
      tab,
      toKitVoucher(voucher),
      lastAccepted ? toKitVoucher(lastAccepted) : undefined,
    ),
    prepareOpenTab: (rpc, input) => kit.prepareOpenTab(rpc, input),
    prepareBillTab: (rpc, input) => kit.prepareBillTab(rpc, { ...input, voucher: toKitVoucher(input.voucher) }),
    prepareEndTab: (rpc, input) => kit.prepareEndTab(rpc, input),
    prepareCloseTab: (rpc, input) => kit.prepareCloseTab(rpc, input),
  };
}

// ── Loading ─────────────────────────────────────────────────────────────

/** Thrown when a Tab call runs without `@dexterai/account` installed. */
export class AccountTabsUnavailableError extends Error {
  readonly code = 'account_tabs_unavailable';

  constructor(cause?: unknown) {
    super(
      `${ACCOUNT_TABS_MODULE} is not installed. x402 Tabs run on the Dexter Account: ` +
        'install @dexterai/account (an optional peer of @dexterai/x402) to use ' +
        '@dexterai/x402/tab or @dexterai/x402/tab/seller',
    );
    this.name = 'AccountTabsUnavailableError';
    if (cause !== undefined) (this as { cause?: unknown }).cause = cause;
  }
}

let injectedKit: AccountTabsKit | null = null;
let loadedKit: Promise<TabsKit> | null = null;

/**
 * The one place x402 loads `@dexterai/account/tabs`. The specifier is held in
 * a variable so neither TypeScript nor the bundler resolves the optional peer
 * at build time.
 */
export function loadAccountTabs(): Promise<TabsKit> {
  if (injectedKit) return Promise.resolve(adapt(injectedKit));
  if (!loadedKit) {
    const specifier: string = ACCOUNT_TABS_MODULE;
    loadedKit = (import(/* @vite-ignore */ specifier) as Promise<AccountTabsKit>).then(adapt, (error: unknown) => {
      loadedKit = null;
      throw new AccountTabsUnavailableError(error);
    });
  }
  return loadedKit;
}

/**
 * @internal Tests only: replace the kit with an in-memory fake, or pass null
 * to go back to the real module. Not exported from any package entry.
 */
export function setAccountTabsKitForTests(kit: AccountTabsKit | null): void {
  injectedKit = kit;
  loadedKit = null;
}

/** The string `code` a kit refusal carries (the kit's refusals set `code` equal to the message). */
export function kitRefusalCode(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : undefined;
}
