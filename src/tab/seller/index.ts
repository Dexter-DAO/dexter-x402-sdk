/**
 * @dexterai/x402/tab/seller: Express middleware + SSE helper for Account Tabs.
 *
 * The middleware checks each voucher against its Tab on chain (through
 * `@dexterai/account/tabs`, an optional peer), puts a `SellerTab` on
 * `req.tab` for the route handler to drive, and bills on chain with the
 * seller's own billing key. `openSse` turns an Express response into an SSE
 * meter.
 *
 * One-time setup (outside this package): the seller's owner approves
 * `prepareSellerTabSetup` from `@dexterai/account/tabs` once. It opens the
 * receiving custody, sets the billing key, posts the amount-only price list
 * and posts the standing offer whose address goes in `offer` below.
 *
 * @example
 * ```ts
 * import {
 *   FileChannelLedger,
 *   tabChallengeMiddleware,
 *   tabMiddleware,
 *   openSse,
 *   requireTab,
 * } from '@dexterai/x402/tab/seller';
 *
 * const ledger = new FileChannelLedger(process.env.TAB_LEDGER_DIR!, {
 *   channelIdCutover: 'legacy-case-aliases-migrated-or-empty',
 * });
 * const seller = { sellerPubkey: process.env.SELLER_PRINCIPAL!, offer: process.env.SELLER_OFFER! };
 * app.post('/inference',
 *   tabChallengeMiddleware({ ...seller, network: 'solana:mainnet', perUnit: '0.00003' }),
 *   tabMiddleware({
 *     ...seller,
 *     rpc,            // a @solana/kit RPC
 *     billingKey,     // the seller's billing key signer
 *     feePayer,       // pays bill and close fees
 *     send: createTabSender({ rpc, feePayer }), // from @dexterai/account/tabs
 *     perUnit: '0.00003',
 *     network: 'solana:mainnet',
 *     ledger,
 *     ledgerSafetyMode: 'production-single-instance',
 *   }),
 *   async (req, res) => {
 *     const tab = requireTab(req);
 *     const meter = openSse(res, { tab, perUnit: '0.00003' });
 *     for await (const token of llm(req.body.prompt)) {
 *       await meter.charge(1);
 *       meter.send(token);
 *     }
 *     await meter.end();
 *   }
 * );
 * ```
 */

// Public types.
export type {
  VoucherStore,
  SellerTab,
  TabMiddlewareOptions,
  OpenSseOptions,
  SseMeter,
} from './types';
export { InvalidVoucherError } from './types';

// Durable per-channel ledger (off-chain deliveredCumulative + last voucher).
//
// Every adapter declares restartSafe/multiInstanceSafe and must condition every
// mutation/release on the acquired owner token + monotonic fence. InMemory is
// development-only; File is restart-safe for one seller process; Redis provides
// multi-instance fencing and becomes restart-safe only with the explicit
// verified durability + stopped-legacy-writer attestations. tabMiddleware's
// production safety modes reject weaker adapters instead of silently falling
// back.
export type {
  ChannelLedger,
  ChannelLedgerEntry,
  ChannelLedgerCapabilities,
  ChannelLedgerUpdater,
  ChannelLease,
  ChannelIdCutover,
  FileChannelLedgerOptions,
} from './channel-ledger';
export {
  CHANNEL_LEDGER_ENTRY_VERSION,
  ChannelLeaseLostError,
  InMemoryChannelLedger,
  FileChannelLedger,
  serializeChannelLedgerEntry,
  deserializeChannelLedgerEntry,
} from './channel-ledger';
export type { SerializedEntry } from './channel-ledger';
export {
  RedisChannelLedger,
  RedisKeyspaceMigrationRequiredError,
} from './redis-channel-ledger';
export type {
  RedisLikeClient,
  RedisDurabilityAttestation,
  RedisChannelLedgerOptions,
  RedisKeyLayout,
} from './redis-channel-ledger';

// Middleware + helpers.
export {
  tabMiddleware,
  requireTab,
  TAB_VOUCHER_HEADER,
  type TabMiddlewareConfig,
} from './middleware';

export { openSse } from './meter';

// Deprecated voucher persistence — superseded by ChannelLedger above.
export {
  InMemoryVoucherStore,
  FileVoucherStore,
} from './voucher-store';

// Seller-side refusal raised by the meter.
export { ScopeViolationError } from './verify';

// Types sellers pass in (from @dexterai/account/tabs, declared in x402 until it ships).
export type {
  SignedVoucher,
  VoucherPayload,
  VoucherKeyStatus,
  TabsRpc,
  TabSigner,
  TabTransactionSender,
  TabTransactionPurpose,
} from '../types';
export { AccountTabsUnavailableError } from '../types';
export { TAB_CLOSE_HEADER, TAB_CLOSE_REQUEST, TAB_CHANNEL_HEADER, TAB_CLOSE_SIGNATURE_HEADER } from '../tab';

// Discovery: standard x402 v2 challenge for voucher-less requests.
// Compose BEFORE tabMiddleware.
export {
  tabChallengeMiddleware,
  type TabChallengeConfig,
} from './challenge';

export { tabOrExactMiddleware, type TabOrExactConfig } from './dual';
