/**
 * The slice of `@dexterai/account/tabs` that `@dexterai/x402/tab` uses.
 *
 * An x402 Tab is a ClaimsCore Running Tab on the Dexter Account. The buyer's
 * operator signs one commit under the seller's standing offer, the operator
 * key signs cumulative tallies (the vouchers), and the seller's own billing
 * key bills them on chain. No facilitator signs or sends any Tab step.
 *
 * `@dexterai/account/tabs` is not published yet. This file declares the ruled
 * surface (TABS-API.md Part 2 plus the CREDIT SEAT 2 ruling of Nov 30, 2026)
 * as types only, and loads the real module lazily behind one function. Every
 * detail the documents do not spell out (field names inside records, error
 * shapes, amount encodings) carries a `KIT-SHAPE:` comment so it can be
 * reconciled against the kit when it lands.
 *
 * x402 depends on `@dexterai/account` as an OPTIONAL peer. Nothing in the
 * `exact` scheme, `./wire` or any other entry touches this module.
 */

import type { AtomicAmount } from './amounts';

/** The module x402 loads. Named once so the error and the loader agree. */
export const ACCOUNT_TABS_MODULE = '@dexterai/account/tabs';

// ── Values the kit passes around ────────────────────────────────────────

/** A base58 Solana address (the kit's branded `Address`). */
export type TabAddress = string;

/**
 * A `@solana/kit` RPC (`Rpc<SolanaRpcApi>`). x402 does not depend on
 * `@solana/kit`; it hands this object to the kit untouched.
 */
export type TabsRpc = object;

/**
 * A `@solana/kit` `TransactionSigner`. x402 reads only its address and hands
 * the signer to the kit, which embeds it in the instructions it prepares.
 */
export interface TabSigner {
  readonly address: TabAddress;
}

/** A `@solana/kit` `Instruction`, opaque to x402. */
export type TabInstruction = object;

/**
 * The kit's `NumberStore`: allocates the commit's order number once per
 * intent. Opaque to x402.
 */
export type TabNumberStore = object;

/** Whether the key that signs a Tab's vouchers can still be billed against. */
export type VoucherKeyStatus = 'live' | 'stopping' | 'stopped';

// ── Vouchers (the program's tallies) ────────────────────────────────────

/**
 * What a voucher commits to. The kit is the source of this type; x402 keeps
 * the name.
 *
 * KIT-SHAPE: the kit's amounts are bigint base units. x402's wire and ledger
 * carry them as canonical decimal strings, as `VoucherPayload` always has. If
 * the kit's own type uses bigint/bytes, the conversion lives in this file's
 * loader and nowhere else.
 */
export interface VoucherPayload {
  /** The Tab's address (base58). */
  channelId: string;
  /** What `quantities` cost at the Tab's prices, atomic units. */
  cumulativeAmount: AtomicAmount;
  /** Strictly increasing per Tab. */
  sequenceNumber: number;
  /**
   * One cumulative count per meter of the Tab's price list, in the list's
   * order. An amount-only Tab has one meter, so this is `[cumulativeAmount]`.
   * KIT-SHAPE: decimal strings (see above).
   */
  quantities: AtomicAmount[];
  /** Unix seconds after which the voucher may not be billed; 0 for none. */
  notAfter: number;
  /** 32 bytes the seller defines, hex. KIT-SHAPE: hex here, bytes in the kit. */
  reference: string;
}

/** A voucher signed by the Tab's voucher key (Ed25519 over `DEXTER:TALLY:1`). */
export interface SignedVoucher {
  payload: VoucherPayload;
  /** The key that signs this Tab's vouchers (the buyer operator's key). */
  voucherKey: Uint8Array;
  /** Ed25519 signature over the tally digest. */
  signature: Uint8Array;
}

// ── Records the readers return ──────────────────────────────────────────

/**
 * One meter of a price list: a unit priced as a fraction of base units.
 * KIT-SHAPE: field names. The generated `Meter` has `id`; the price and
 * maximum field names are assumed.
 */
export interface TabMeter {
  id: Uint8Array;
  priceNumerator: bigint;
  priceDenominator: bigint;
  maxQuantity: bigint;
}

/**
 * The kit's `TabState` (from `readTab`). x402 names it `AccountTabState`
 * because x402's own `TabState` (the buyer handle's state in human units)
 * keeps its name; x402 never exports this type under the kit's name.
 *
 * KIT-SHAPE: every field name past the four kept ones (`isOpen`, `spent`,
 * `remaining`, `expiresInSec`). Part 2 lists the facts; the ruling adds the
 * voucher key's status and the last moment a held voucher can be billed.
 */
export interface AccountTabState {
  /** The Tab's address. */
  address: TabAddress;
  isOpen: boolean;
  /** The captured total, base units. */
  spent: bigint;
  remaining: bigint;
  expiresInSec: number;
  /** Unix seconds. */
  expiresAt: bigint;
  /** Unix seconds a requested close takes effect, if any. */
  closeAt: bigint | null;
  finalBilled: boolean;
  /** The Tab's cap, base units. */
  cap: bigint;
  /** The seller's principal. */
  seller: TabAddress;
  payee: TabAddress;
  offer: TabAddress;
  offerVersion: number;
  /** The Tab's price list, in the list's order. */
  prices: readonly TabMeter[];
  tariffHash: Uint8Array;
  /** The billed tally: its quantities, its price and its sequence number. */
  frontier: { quantities: readonly bigint[]; price: bigint; sequenceNumber: number };
  /** The key whose vouchers this Tab counts. */
  voucherKey: Uint8Array;
  voucherKeyStatus: VoucherKeyStatus;
  /**
   * Unix seconds: the last moment a voucher signed by `voucherKey` can still
   * be billed, by the program's rule. Null while the key is live with no
   * stop in sight.
   */
  lastBillableAt: bigint | null;
  billingAuthority: TabAddress;
  payWithinSeconds: number;
  lateWindowSeconds: number;
  /** The seller's fee rate on this Tab, basis points. */
  sellerFeeBps: number;
}

/**
 * The standing offer, its sealed price list and its billing authority.
 * KIT-SHAPE: field names past those Part 2 lists by meaning.
 */
export interface TabOfferRecord {
  address: TabAddress;
  seller: TabAddress;
  id: bigint;
  version: number;
  expiresAt: bigint;
  paused: boolean;
  priceList: {
    address: TabAddress;
    meters: readonly TabMeter[];
    tariffHash: Uint8Array;
    keepUntil: bigint;
  };
  billingAuthority: { address: TabAddress; key: TabAddress; generation: number };
  /** The seller's fee rate, basis points (from its seller-rate record). */
  sellerFeeBps: number;
  /** Smallest and largest cap a buyer may commit, base units. */
  minimumCap: bigint;
  maximumCap: bigint;
  /** Shortest and longest life a buyer may commit, seconds. */
  minimumLifeSeconds: number;
  maximumLifeSeconds: number;
}

// ── The buyer's commit ──────────────────────────────────────────────────

/** The lender side of a Tab paid on credit. Opaque to x402. KIT-SHAPE. */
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
  /** Ruled: defaults to `'own'`; replaces the proposal's `lender` input. */
  funding: TabFunding;
  /** KIT-SHAPE: optional; the kit is assumed to default to an in-memory store. */
  numbers?: TabNumberStore;
  payer: TabSigner;
}

/** The lines the buyer's approval screen shows (ruled: the SDK's lines). */
export interface TabOpenReview {
  /** KIT-SHAPE: plain lines (cap, expiry, the seller's rate, the hold line). */
  lines: readonly string[];
}

export interface PreparedOpenTab {
  status: 'prepared';
  /**
   * KIT-SHAPE: one transaction's instructions (Part 2). Finding 2 (A18) may
   * turn this into several transactions with grow steps first.
   */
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

/**
 * Ruled: when the buyer's own line does not exist yet, the answer is a typed
 * "needs setup" with the steps, never an error about a missing facility.
 * KIT-SHAPE: the status string and the step shape.
 */
export interface OpenTabNeedsSetup {
  status: 'needs-setup';
  steps: readonly { kind: string; description: string }[];
}

export type OpenTabPreparation = PreparedOpenTab | RecordedOpenTab | OpenTabNeedsSetup;

// ── Billing and the end ─────────────────────────────────────────────────

export interface PrepareBillTabInput {
  tab: TabAddress;
  voucher: SignedVoucher;
  billingKey: TabSigner;
  payer: TabSigner;
  /** The seller's close: the Tab ends with this bill. */
  finalBill?: boolean;
  collect?: boolean;
}

export interface PreparedTabBill {
  instructions: readonly TabInstruction[];
  /** KIT-SHAPE: `segment` is an address, `price` and `increase` base units. */
  step: { segment: TabAddress; price: bigint; increase: bigint };
  tab: TabAddress;
}

/** KIT-SHAPE: Part 2 does not name `prepareEndTab`'s return; assumed instructions. */
export interface PreparedTabStep {
  instructions: readonly TabInstruction[];
}

// ── The kit surface x402 calls ──────────────────────────────────────────

export interface AccountTabsKit {
  /**
   * The one fixed meter id every amount-only price list uses (ruled: one
   * documented id, exported by the kit). KIT-SHAPE: the constant's name.
   */
  readonly AMOUNT_ONLY_METER_ID: Uint8Array;

  readTab(rpc: TabsRpc, tab: TabAddress): Promise<AccountTabState>;
  readTabOffer(rpc: TabsRpc, offer: TabAddress): Promise<TabOfferRecord>;
  /** `'recorded'` once the frontier is at or past the voucher. Settles a lost reply. */
  readTabBill(rpc: TabsRpc, tab: TabAddress, voucher: SignedVoucher): Promise<'recorded' | 'unobserved'>;
  /**
   * Refuses a Tab that is not this seller's or not under its offer.
   * KIT-SHAPE: throws on refusal; `billingAuthority` treated as optional.
   */
  checkTabForSeller(
    state: AccountTabState,
    expected: { seller: TabAddress; offer: TabAddress; billingAuthority?: TabAddress },
  ): void;

  /**
   * Signs the next tally. Given `cumulativeAmount` on an amount-only Tab, the
   * kit fills `quantities` with `[cumulativeAmount]`.
   * KIT-SHAPE: async (a signer signs asynchronously); takes either form.
   */
  signTabVoucher(input: {
    tab: AccountTabState;
    signer: TabSigner;
    cumulativeAmount: bigint;
    sequenceNumber: number;
    notAfter?: bigint;
    reference?: Uint8Array;
  }): Promise<SignedVoucher>;

  /**
   * Checks the signature, the key, the forward rule against the chain's
   * frontier and `lastAccepted`, quantities, the cap, `notAfter`, the
   * sequence, and (ruled) refuses a voucher from a key past its last billable
   * moment. KIT-SHAPE: throws an `Error` carrying a string `code` on refusal.
   */
  verifyTabVoucher(
    tab: AccountTabState,
    voucher: SignedVoucher,
    lastAccepted?: SignedVoucher,
  ): { cumulativeAmount: bigint; increment: bigint };

  prepareOpenTab(rpc: TabsRpc, input: PrepareOpenTabInput): Promise<OpenTabPreparation>;
  prepareBillTab(rpc: TabsRpc, input: PrepareBillTabInput): Promise<PreparedTabBill>;
  /** Anyone may send it after expiry, once a close took effect, or when the limit is used. */
  prepareEndTab(rpc: TabsRpc, input: { tab: TabAddress; payer: TabSigner }): Promise<PreparedTabStep>;
}

// ── Sending ─────────────────────────────────────────────────────────────

/** What a transaction x402 lands does, for logs and for the sender's policy. */
export type TabTransactionPurpose = 'open-tab' | 'bill-tab' | 'final-bill' | 'end-tab';

/**
 * Lands one transaction and resolves with its signature once confirmed.
 *
 * The kit prepares instructions and never signs or sends; the signers it was
 * given are embedded in the instructions. The caller owns sending (blockhash,
 * priority fee, retries, confirmation), so x402 takes it as this one function.
 * A thrown error means "not known to have landed": x402 then reads the chain
 * (`readTabBill`) before treating a bill as unsent.
 */
export type TabTransactionSender = (transaction: {
  rpc: TabsRpc;
  instructions: readonly TabInstruction[];
  feePayer: TabSigner;
  purpose: TabTransactionPurpose;
}) => Promise<string>;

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
let loadedKit: Promise<AccountTabsKit> | null = null;

/**
 * The one place x402 loads `@dexterai/account/tabs`. The specifier is held in
 * a variable so neither TypeScript nor the bundler resolves the optional peer
 * at build time.
 */
export function loadAccountTabs(): Promise<AccountTabsKit> {
  if (injectedKit) return Promise.resolve(injectedKit);
  if (!loadedKit) {
    const specifier: string = ACCOUNT_TABS_MODULE;
    loadedKit = (import(/* @vite-ignore */ specifier) as Promise<AccountTabsKit>).catch(
      (error: unknown) => {
        loadedKit = null;
        throw new AccountTabsUnavailableError(error);
      },
    );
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

// ── Small helpers shared by the buyer and the seller ────────────────────

export function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index += 1) {
    difference |= left[index] ^ right[index];
  }
  return difference === 0;
}

/**
 * True when a price list is the amount-only list: one meter, the kit's fixed
 * amount-only id, one base unit at price 1/1. x402's vouchers are amounts,
 * so these are the Tabs x402 opens and serves.
 */
export function isAmountOnlyPriceList(
  kit: Pick<AccountTabsKit, 'AMOUNT_ONLY_METER_ID'>,
  meters: readonly TabMeter[],
): boolean {
  if (meters.length !== 1) return false;
  const [meter] = meters;
  return sameBytes(meter.id, kit.AMOUNT_ONLY_METER_ID)
    && meter.priceNumerator === 1n
    && meter.priceDenominator === 1n;
}

/** The string `code` a kit refusal carries, if any. */
export function kitRefusalCode(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : undefined;
}
