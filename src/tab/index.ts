/**
 * @dexterai/x402/tab: metered payments on a Dexter Account Tab.
 *
 * Streaming peer of `@dexterai/x402/batch-settlement`. Where batch-settlement
 * amortizes gas across discrete paid requests, `tab` is for continuous
 * metered consumption (tokens, bytes, frames, seconds) billed by the seller
 * on chain as it goes.
 *
 * A Tab is a Running Tab on the Dexter Account (`@dexterai/account/tabs`, an
 * optional peer): the buyer's operator opens it with one commit under the
 * seller's standing offer, signs cumulative vouchers with its operator key,
 * and the seller bills them with its own billing key.
 *
 * @example
 * ```ts
 * import { openTab } from '@dexterai/x402/tab';
 *
 * const tab = await openTab({
 *   account: { principal, operator, mandate, operatorKey },
 *   rpc,                       // a @solana/kit RPC
 *   numbers,                   // a durable order-number store (never in-memory)
 *   send: createTabSender({ rpc, feePayer }), // from @dexterai/account/tabs
 *   network: 'solana:mainnet',
 *   seller: 'DhP2eR7XGwsCFUxiYxkLBpzkmuyU1Cn9CGUVNkpBu1g7',
 *   offer: sellerOfferAddress, // from the seller's 402
 *   perUnitCap: '0.001',
 *   totalCap: '5.00',
 * });
 *
 * for await (const chunk of await tab.stream('https://api.example.com/inference', {
 *   method: 'POST',
 *   body: JSON.stringify({ prompt: 'Hello' }),
 * })) {
 *   process.stdout.write(chunk);
 * }
 *
 * await tab.close();
 * ```
 */

export type {
  Tab,
  TabState,
  TabCloseResult,
  TabAccount,
  OpenTabOptions,
  TabNetworkId,
  AtomicAmount,
  HumanAmount,
  VoucherPayload,
  SignedVoucher,
  VoucherKeyStatus,
  TabAddress,
  TabsRpc,
  TabSigner,
  TabInstruction,
  TabNumberStore,
  TabLender,
  TabFunding,
  TabOpenReview,
  OpenTabNeedsSetup,
  TabTransactionSender,
  TabTransactionPurpose,
} from './types';

export {
  UnsupportedNetworkError,
  TabClosedError,
  TabLimitExceededError,
  TabNeedsSetupError,
  TabOfferNotUsableError,
  TabCloseDeferredError,
  AccountTabsUnavailableError,
} from './types';

export {
  openTab,
  humanToAtomic,
  atomicToHuman,
  voucherToHeader,
  TAB_CLOSE_HEADER,
  TAB_CHANNEL_HEADER,
  TAB_CLOSE_SIGNATURE_HEADER,
  TAB_CLOSE_REQUEST,
} from './tab';

// Pay a URL: counterparty and offer resolved from the wire, never the caller.
export { resolveTabOffer, type TabOffer, type TabOfferResult } from './resolve';
export {
  HOSTED_TAB_ACCEPTANCE_RULE,
  HOSTED_TAB_TERMS_VERSION,
  HOSTED_TAB_VOUCHER_HEADER,
} from './hosted-terms';
export {
  payUrlWithTab,
  type PayUrlWithTabOptions,
  type PayUrlWithTabResult,
} from './pay-url';

// Pre-flight: a URL's Tab offer terms without paying.
export {
  resolveTabTerms,
  type TabOfferTerms,
  type TabTerms,
  type TabTermsResult,
  type ResolveTabTermsOptions,
} from './terms';
