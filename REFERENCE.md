# @dexterai/x402 — Reference

The full API surface. For what the SDK *is* and why, start with the [README](./README.md).

- [Package exports](#package-exports)
- [Tabs (buyer)](#tabs-buyer)
- [Sellers](#sellers)
- [One-shot payments](#one-shot-payments)
- [Server middleware](#server-middleware)
- [Batch settlement (EVM)](#batch-settlement-evm)
- [Discovery & sponsored access](#discovery--sponsored-access)
- [Migration](#migration)
- [Development](#development)

---

## Package exports

```typescript
// Tabs (Solana, on the Dexter Account): buyer
import { openTab, payUrlWithTab, resolveTabTerms, resolveTabOffer } from '@dexterai/x402/tab';

// Tabs (Solana): seller
import { tabChallengeMiddleware, tabMiddleware, tabOrExactMiddleware, requireTab, openSse } from '@dexterai/x402/tab/seller';

// One-shot client
import { payAndFetch, createKeypairWallet, createEvmKeypairWallet, getPaymentReceipt } from '@dexterai/x402/client';

// React
import { useX402Payment } from '@dexterai/x402/react';

// Server middleware + discovery
import { x402Middleware, bazaarExtension, declareDiscoveryExtension, createX402Server } from '@dexterai/x402/server';

// Batch settlement
import { openBatchChannel, resumeBatchChannel } from '@dexterai/x402/batch-settlement';
import { createBatchSettlementSeller } from '@dexterai/x402/batch-settlement/seller';

// Adapters (advanced) + utilities
import { createSolanaAdapter, createEvmAdapter } from '@dexterai/x402/adapters';
import { toAtomicUnits, fromAtomicUnits } from '@dexterai/x402/utils';
```

> The Tab entries run on `@dexterai/account` (the Dexter Account kit), an optional peer dependency: install it to use `./tab` or `./tab/seller`. Nothing else in the package needs it. Without it, a Tab call fails with `AccountTabsUnavailableError`.

---

## Tabs (buyer)

A Tab is a Running Tab on the Dexter Account. The buyer's operator opens it with one commit under the seller's standing offer; the operator key signs every voucher; the seller bills on chain with its own billing key. The kit (`@dexterai/account/tabs`) prepares each transaction and never sends one; you pass the kit's ready sender as `send: createTabSender({ rpc, feePayer })` (from `@dexterai/account/tabs`), and x402 lands each prepared transaction through it. `send` is required on both sides; nobody writes one, and a call without it fails with an error naming `createTabSender`.

### `openTab(options) → Promise<Tab>`

| Option | Type | Description |
|---|---|---|
| `account` | `TabAccount` | `{ principal, operator, mandate, operatorKey }`: the buyer's principal, the operator, the operator's permission, and the operator key signer |
| `rpc` | `TabsRpc` | A `@solana/kit` RPC |
| `send` | `TabTransactionSender` | Required: `send: createTabSender({ rpc, feePayer })` from `@dexterai/account/tabs`, with the same fee payer as `feePayer` (the operator key when omitted). Lands a prepared transaction and returns its signature |
| `network` | `'solana:mainnet'` | |
| `seller` | `string` | The seller's principal (the `402`'s `payTo`) |
| `offer` | `string` | The seller's standing offer (the `402` tab entry's `extra.offer`) |
| `perUnitCap` | `HumanAmount` | Largest single voucher increment this handle signs (checked locally) |
| `totalCap` | `HumanAmount` | The Tab's cap |
| `sessionDuration` | `number` | Seconds until the Tab expires, within the offer's life. Default 3600 |
| `funding` | `'own' \| { lender }` | Default `'own'`: the buyer's own cash. `{ lender }` opens the Tab on a lender's line |
| `feePayer` | `TabSigner` | Pays the commit's fees and deposits. Default: `account.operatorKey` |
| `numbers` | `TabNumberStore` | Required. The kit's order-number store; it must be durable (a file or database store, never in-memory), because it is what stops a crash between preparing and landing the commit from opening a second Tab on retry |
| `closeUrl` | `string` | A URL behind the seller's middleware for `close()`. Default: the last URL the handle streamed from or was opened for |

Before preparing anything, `openTab` reads the offer from chain and refuses one that belongs to another seller, is paused, or does not post the amount-only price list (`TabOfferNotUsableError`). When the buyer's own line does not exist yet, it throws `TabNeedsSetupError`; its `setup` carries the kit's steps, and nothing was sent.

The returned `Tab`:

- `channelId`: the Tab's address. `counterparty`: the seller's principal. `voucherVersion`: `1`, the Account's tally message.
- `state`: `{ isOpen, spent, remaining, expiresInSec }`, in human units.
- `signNextVoucher(incrementAtomic)`: signs the next cumulative voucher. On an amount-only Tab its `quantities` is `[cumulativeAmount]`. Throws `TabLimitExceededError` past `perUnitCap`, the cap or the expiry, without signing.
- `stream(url, init)`: signs a voucher for `perUnitCap`, sends it as `X-Tab-Voucher`, and yields the seller's SSE chunks.
- `close()`: the buyer cannot close a Tab on chain yet. `close()` asks the seller over HTTP to close it (`x-tab-close: final-bill`, with the last voucher; when none was signed, the Tab's address in `x-tab-channel`, signed with the operator key the handle holds through the kit's `signTabCloseRequest`, per ruling 9), and returns `{ settledAmount, settleTx, endedBy: 'seller-closed' }`. A seller whose kit has the seller's end closes the Tab even when nothing is unbilled or nothing was signed. If the seller does not answer with a close (on today's kit, that includes a `nothing_to_bill` answer), it throws `TabCloseDeferredError` and the handle stays open; its message says the cap stays held until the Tab expires, with the time. Called once `readTab` reports `endSendableAt` reached, `close()` ends the Tab on chain (`prepareEndTab`) and returns `endedBy: 'end-after-expiry'`. The on-chain buyer close comes in a later kit version. The wire is specified in [docs/tab-scheme.md](./docs/tab-scheme.md). `grossAmount`, `feeAmount` and `netAmount` are present when the seller reports them.

### `payUrlWithTab(url, init, opts) → Promise<{ result, tab }>`

Opens (or reuses) a Tab with the seller and standing offer discovered from the URL's `402` challenge, and pays. `opts`: `{ account, rpc, numbers, send, perUnitCap, totalCap, tabs, sessionDuration?, funding?, feePayer? }`, with `send: createTabSender({ rpc, feePayer })`. Reuse one `tabs` map across calls to keep a single open Tab per seller. A seller quote above `perUnitCap` is refused before any chain step.

```ts
import { payUrlWithTab } from '@dexterai/x402/tab';
import { createTabSender } from '@dexterai/account/tabs';

const tabs = new Map();
const { result, tab } = await payUrlWithTab(
  'https://api.example.com/paid/infer',
  { method: 'GET' },
  { account, rpc, numbers, send: createTabSender({ rpc, feePayer }), perUnitCap: '0.01', totalCap: '1.00', tabs },
);
await tab?.close();
```

### `resolveTabTerms(url) → Promise<TabTermsResult>`

Reads a URL's Tab offer terms without paying. Returns `{ kind: 'terms', terms }` with `terms: TabOfferTerms` (`counterparty`, `offer`, `perRequest`, `asset`, `network`, `settlement`, `credit`), or a non-terms kind when the URL offers no Tab. The price list, limits, life, the seller's fee rate and the billing authority are on chain: read them with `readTabOffer(rpc, terms.offer)` from `@dexterai/account/tabs`.

`TabOfferTerms` was named `TabTerms`; that name stays as a deprecated alias. The kit exports a different `TabTerms` (a Tab's committed terms), which x402 does not re-export.

```ts
import { resolveTabTerms } from '@dexterai/x402/tab';

const resolved = await resolveTabTerms('https://api.example.com/paid/tick');
if (resolved.kind === 'terms') {
  console.log(resolved.terms.counterparty, resolved.terms.offer, resolved.terms.perRequest.human);
  // settlement: { custody: 'non-custodial', capHeld: 'at-open', billing: 'seller-cadence', moneyMoves: 'at-collection' }
  // credit: { underCreditLine: true, defaultFunding: 'own' }
}
```

---

## Sellers

Setup, once: the seller's owner approves `prepareSellerTabSetup` from `@dexterai/account/tabs`. That one approval opens the receiving custody where the seller's money lands, sets the billing key, posts the price list (amount-only by default: one meter, one base unit at price 1) and posts the standing offer. The offer's address is what the middleware advertises.

`tabOrExactMiddleware` is the recommended default: one middleware that advertises a tab and a one-shot price in a single 402 challenge, so agents pay by tab and one-shot callers pay exact, at the same price.

```ts
import {
  FileChannelLedger,
  tabOrExactMiddleware,
  requireTab,
  openSse,
} from '@dexterai/x402/tab/seller';
import type { X402Request } from '@dexterai/x402/server';

const ledgerDir = process.env.TAB_LEDGER_DIR;
const channelIdCutover = process.env.TAB_CHANNEL_ID_CUTOVER;
if (!ledgerDir) throw new Error('TAB_LEDGER_DIR must name persistent storage');
if (channelIdCutover !== 'legacy-case-aliases-migrated-or-empty') {
  throw new Error('prove the seller ledger empty or complete the documented alias migration first');
}
const ledger = new FileChannelLedger(ledgerDir, { channelIdCutover });

app.get('/paid/tick',
  tabOrExactMiddleware({
    rpc,                    // a @solana/kit RPC
    sellerPubkey,           // the seller's principal
    offer,                  // the standing offer
    billingKey,             // signs bills
    feePayer,               // pays bill fees
    send: createTabSender({ rpc, feePayer }),   // required; the kit's ready sender
    network: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
    perUnit: '0.01',
    ledger,
    ledgerSafetyMode: 'production-single-instance',
  }),
  async (req, res) => {
    if ((req as X402Request).x402) { res.json({ data: '...', paidVia: 'exact' }); return; } // exact rail
    const tab = requireTab(req);                                                            // tab rail
    const meter = openSse(res, { tab, perUnit: '0.01' });
    await meter.charge(1);                  // demand a fresh voucher; throws if the cap is exceeded
    meter.send(JSON.stringify({ data: '...' }));
    await meter.end();                      // ALWAYS await — closes the metered response
  });
```

`FileChannelLedger` is restart-safe for exactly one seller process and its
directory must live on persistent storage. `channelIdCutover` is an operator
assertion supplied through `TAB_CHANNEL_ID_CUTOVER`, not an automatic or
copy/paste default: use it immediately only for a
proven-empty store, or after the changelog's case-alias merge. Multiple replicas
require `RedisChannelLedger`, `production-multi-instance`, exact durability and
writer/channel/keyspace cutover attestations.
Outside exact `NODE_ENV=test` or `development`, `ledgerSafetyMode` is required;
there is no silent production fallback to memory or a topology guess.

For a replicated seller, use a fail-fast Redis client configured for primary
reads and pass the exact operational attestations only after verifying them:

```ts
import { RedisChannelLedger } from '@dexterai/x402/tab/seller';

const writerCutover = process.env.TAB_WRITER_CUTOVER;
const channelIdCutover = process.env.TAB_CHANNEL_ID_CUTOVER;
if (writerCutover !== 'all-legacy-writers-stopped') {
  throw new Error('stop and verify every pre-fencing seller writer first');
}
if (channelIdCutover !== 'legacy-case-aliases-migrated-or-empty') {
  throw new Error('prove the Redis store empty or complete the documented alias migration first');
}
const ledger = new RedisChannelLedger(redis, {
  keyPrefix: 'tab:',
  durability: {
    persistence: 'aof-always',
    failover: 'no-data-loss',
    maxmemoryPolicy: 'noeviction',
    isolation: 'dedicated-instance',
  },
  writerCutover,
  channelIdCutover,
});
```

The default `legacy-v0` layout preserves existing Redis ledger and lease keys.
Do not select `cluster-v1` during a rolling deploy: first complete the
stop-the-world ledger/fence copy and legacy-key removal procedure in
[CHANGELOG.md](./CHANGELOG.md#seller-ledger-upgrade-and-redis-keyspace-migration), then add
`keyLayout: 'cluster-v1'` and
`keyspaceCutover: 'legacy-state-migrated-or-empty'`.

For a tab-only endpoint, compose the two middlewares directly: `tabChallengeMiddleware({ sellerPubkey, offer, network, perUnit })` (answers voucher-less requests with the standard x402 challenge, so any agent can discover you; it calls no facilitator) before `tabMiddleware` (checks each voucher and bills). Both are exported from `@dexterai/x402/tab/seller`.

`tabMiddleware` options:

| Option | Type | Description |
|---|---|---|
| `rpc` | `TabsRpc` | A `@solana/kit` RPC; each voucher's Tab is read with it |
| `sellerPubkey` | `string \| PublicKey` | The seller's principal. Every Tab served must be this seller's |
| `offer` | `string` | The standing offer. Every Tab served must be under it |
| `billingKey` | `TabSigner` | The seller's billing key; signs every bill |
| `feePayer` | `TabSigner` | Pays bill fees |
| `send` | `TabTransactionSender` | Required: `send: createTabSender({ rpc, feePayer })` from `@dexterai/account/tabs`, with the same `feePayer`. Any failed send is checked with `readTabBill` before a bill is treated as unsent |
| `perUnit`, `network` | | Price per unit and network |
| `ledger`, `ledgerSafetyMode`, `leaseTtlMs` | | Durable channel state and its safety contract (above) |
| `maxPerVoucherAtomic` | `AtomicAmount` | Largest single voucher increment accepted. Default 100 × `perUnit` |
| `lockCadence` | `{ thresholdAtomic?, onClose? }` | The billing dial. `thresholdAtomic` (default 0.10 USDC): bill when the delivered amount not yet billed reaches it, checked as work is delivered and again when each response ends; these bills never end the Tab. `onClose` (default true) means "when the Tab is closed": `true` sends the Tab-ending final bill when the seller's own code ends the Tab, `false` turns only that off. A buyer's close request is answered either way (the final bill, or `nothing_to_bill` when everything is billed). x402 has no seller-initiated end call yet, so today `onClose` has no effect |
| `billBeforeDeliveryAtomic` | `AtomicAmount` | Default 0.10 USDC. An extra trigger beside the Tab's tail: when a voucher would leave this much or more unbilled, bill it on chain before the route runs; if that bill fails, refuse with `402 voucher_unbillable` and deliver nothing. A new option, not a reuse of `maxPerVoucherAtomic` (which only refuses oversized vouchers) |

For every voucher the middleware reads the Tab (`readTab`), checks that it is this seller's Tab under this offer, and verifies the voucher against it (`verifyTabVoucher`: signature, voucher key, forward rule against the billed frontier and the last accepted voucher, cap, `notAfter`, sequence). The route then gets `requireTab(req)`: a `SellerTab` with `channelId` (the Tab's address), `voucherKey` (the key's address; `sessionPublicKey` remains as a deprecated alias returning its 32 public-key bytes), `voucherKeyStatus`, `billableUntil`, `cumulative()`, `deliveredCumulative()`, `recordDelivered()` and `charge()`.

The buyer's owner can stop the operator's voucher key. A voucher from a `stopped` key, presented after `billableUntil`, or (for a `stopping` key) above `billableUpToAmount`, is refused with `402 voucher_key_stopped`. When the Tab reads `stopping`, the middleware admits the voucher and bills it at once. Until the kit's stopping work (lane 6) lands, the kit never reports `stopping`: a stop takes effect at once.

Unbilled work is at risk today. Until that stopping work lands, an owner who revokes the buyer agent's permission makes every later bill on the Tab fail at once, with no grace period, and whatever was delivered against unbilled vouchers is lost.

The Tab's tail (`TabState.tail`, the smaller of the offer's tail and the buyer's ceiling) is the most it lets go unbilled. The middleware never lets the unbilled amount pass it: once a voucher would bring the unbilled amount to the tail, it bills on chain before the route runs. A tail of 0 means every voucher is billed before delivery, and today's programs admit only tail 0, so today every paid request bills on chain until wider tails land with the buyer-close programs. `billBeforeDeliveryAtomic` and `thresholdAtomic` are extra, earlier triggers.

The cadence bills are best-effort and never block a response. Any failed send, the kit sender's `TAB_SEND_REFUSED`, `TAB_SEND_FAILED` and `TAB_SEND_EXPIRED` included, is settled by reading the chain (`readTabBill`) before the bill is treated as unsent, so a voucher is never billed twice blind.

A request carrying `x-tab-close: final-bill` is the buyer's close request; the route does not run ([docs/tab-scheme.md](./docs/tab-scheme.md) specifies the wire). The middleware decides by what the loaded kit exports, never by its version:

- When the kit exports `prepareEndTabBySeller` (CREDIT SEAT 2 ruling 8), it calls `prepareEndTabBySeller(rpc, { tab, payer: feePayer, by: { billingKey }, voucher })` with the highest valid voucher past the billed frontier. The kit bills that voucher first (not final), then ends the Tab; with nothing unbilled it is just the end. The middleware sends each transaction in order and answers `{ closed: true, settleTx, settledAmountAtomic }`. `'ended'` means nothing to send. Kit refusals (`TAB_NOT_RUNNING_TAB`, `TAB_NOT_THIS_SELLER`, `TAB_BILLING_KEY_REQUIRED`) answer `502 seller_end_refused` with the code. A close request without a voucher names the Tab in `x-tab-channel` and must carry `x-tab-close-signature`: the Tab operator's signature (not the voucher key's) over a tag, the CAIP-2 network and the Tab's address, checked with the kit's `verifyTabCloseRequest` before anything else (ruling 9). A missing or invalid signature answers `401 close_signature_invalid`; a kit that can end a Tab but cannot verify the signature answers `501 close_signature_unverifiable`. A signed request ends only a Tab with nothing billed and no voucher held; otherwise it answers `409 voucher_required`, since the signed voucher is the close there.
- When it doesn't (today's kit), with a voucher past the billed frontier, the middleware sends the final bill (`finalBill`) and answers `{ closed: true, settleTx, settledAmountAtomic }`. With nothing unbilled it sends no bill (the program refuses a final bill that is not forward of the frontier or does not move the price) and answers `{ closed: false, reason: 'nothing_to_bill', endsAt, endSendableAt }`: the Tab ends at its expiry, and from `endSendableAt` anyone may send `end_running_tab`.

Once an ended Tab is `settled` (collected, nothing owed, no hold), the middleware sends its closes (`prepareCloseTab(rpc, { tab })`). The closes create nothing: every deposit returns to its recorded payer, and the seller's fee payer pays only the transaction fee. A failure there never fails a request, and a keeper is the backstop.

---

## One-shot payments

When a charge is a single discrete purchase rather than metered consumption, pay it one-shot. x402 is HTTP's payment protocol: a server returns `402 Payment Required` describing what it wants paid, the client signs and retries, and the resource comes back. USDC on Solana and the major EVM chains, behind one API.

```typescript
import { payAndFetch, createKeypairWallet, createEvmKeypairWallet } from '@dexterai/x402/client';

const solana = await createKeypairWallet(process.env.SOLANA_PRIVATE_KEY);
const evm = await createEvmKeypairWallet(process.env.EVM_PRIVATE_KEY);  // requires: npm install viem

const result = await payAndFetch(
  'https://api.example.com/protected',
  { method: 'GET' },
  { solana, evm },
  {},
);

if (result.ok) {
  if (result.paid) console.log(`Paid ${result.amountPaid} on ${result.network.bare}`);
  if (result.response) console.log(await result.response.json());
} else {
  console.error(result.reason, result.detail);
}
```

`payAndFetch` handles x402 v1 and v2 transparently and returns a discriminated `PayResult`: `ok` splits into `paid: true | false`, so a free 200 is distinguishable from a paid one, and expected failures don't throw.

### `payAndFetch(url, init, wallets, opts) → Promise<PayResult>`

| Argument | Type | Description |
|---|---|---|
| `url` | `string` | Endpoint to fetch |
| `init` | `RequestInit` | Standard fetch init. Body must be a string. |
| `wallets` | `WalletSet` | `{ solana?, evm? }`. The SDK picks the chain by what the merchant accepts and what you can pay |
| `opts` | `PayAndFetchOptions` | `maxAmountAtomic`, `timeoutMs`, `responseTimeoutMs`, `solanaRpcUrl` |

`PayResult` is a discriminated union. Narrow on `ok`, then on `paid`:

```typescript
if (result.ok && result.paid) {
  result.response; result.amountPaid; result.network; result.txSignature;
} else if (result.ok && !result.paid) {
  result.response;       // merchant didn't demand payment; pass-through
} else {
  result.reason;         // 'merchant_rejected' | 'settlement_failed' | 'timeout' | ...
  result.detail;
}
```

A `timeout` occurs before the client sends a payment authorization. If the merchant stops responding after dispatch, the SDK tries to confirm settlement. A confirmed payment can return `paid: true` without a merchant `Response`. If you receive `payment_unconfirmed`, check the funding wallet for the transfer before paying again.

In React, `useX402Payment` takes wallets from `@solana/wallet-adapter-react` or `wagmi` and returns a `fetch` that pays automatically. Read a settled receipt off any paid response with `getPaymentReceipt(response)`.

---

## Server middleware

Protect an endpoint with `x402Middleware`; the handler runs only after payment settles.

```typescript
import { x402Middleware } from '@dexterai/x402/server';

app.get('/api/protected',
  x402Middleware({ payTo: 'YourReceivingAddress', amount: '0.01', network: 'eip155:8453' }),
  (req, res) => res.json({ data: 'protected content' }),
);
```

### `x402Middleware(config)`

| Option | Type | Required | Description |
|---|---|---|---|
| `payTo` | `string \| { 'solana:*'?, 'eip155:*'?, [caip2]? }` | Yes | Receiver address; map for per-chain receivers |
| `amount` | `string` | Yes | USD amount, e.g., `'0.01'` |
| `network` | `string \| string[]` | No | CAIP-2 network(s). Default: Solana mainnet |
| `scheme` | `'exact' \| 'batch-settlement'` | No | `'batch-settlement'` mounts as a batch-settlement seller |
| `extensions` | `ResourceServerExtension[]` | No | E.g., `[bazaarExtension()]` |
| `sponsoredAccess` | `boolean \| { inject?, onMatch? }` | No | Instinct ad-network recommendation injection |
| `facilitatorUrl` | `string` | No | Override facilitator (default: `x402.dexter.cash`) |

Multi-chain endpoints accept any chain the buyer can pay; pass `network` as an array with a `payTo` map for per-chain receivers. Testnets supported: Solana Devnet/Testnet, Base Sepolia, SKALE Base Sepolia.

---

## Batch settlement (EVM)

Prepay an escrow once, make many discrete paid calls against it with off-chain vouchers, and settle in a handful of transactions to amortize gas. EVM only.

```ts
import { openBatchChannel } from '@dexterai/x402/batch-settlement';

const escrow = await openBatchChannel({ wallet: evmWallet, network: 'eip155:8453', deposit: '0.30' });
await escrow.fetch('https://api.example.com/v1/data');
console.log(escrow.state); // { deposited: '0.3', spent: '0.16', remaining: '0.14' }
await escrow.close();
```

`deposit` is a fixed USDC budget. Opening with `deposit: '10'` authorizes one
$10 deposit and purchases within that total, including a single purchase above
$1. Amounts support at most six decimal places. The handle binds to the first
channel configuration it uses and rejects a different seller, token, or
withdrawal delay. Exhaustion stops spending; funding another channel requires a
new `openBatchChannel` call.

Give each channel one owner and persist its salt and channel store. After a
funding attempt with an uncertain outcome, the handle refuses another deposit
signature. Reconcile that attempt before resuming the existing channel. Use
`resumeBatchChannel` after a process restart; it spends existing escrow and
refuses requests that require more funding. Its default per-call limit is one
USDC. Set a higher limit explicitly when needed:

```typescript
import { resumeBatchChannel } from '@dexterai/x402/batch-settlement';

const resumed = await resumeBatchChannel({
  wallet: evmWallet,
  network: 'eip155:8453',
  salt: savedSalt,
  store: savedChannelStore,
  maxAmountPerPayment: '2.00',
});
```

If the seller never settles, reclaim unspent escrow with `forceWithdraw()` then
`finalizeWithdraw()`. The seller mounts `createBatchSettlementSeller(config)` as
an Express handler; Dexter operates the authorizer, so the seller manages no
signing key. The returned handler exposes `.stop()`, `.closeAll()`, and
`.closeChannel(id)`.

---

## Discovery & sponsored access

`bazaarExtension()` plus `declareDiscoveryExtension(config)` attach a spec-compliant `extensions.bazaar` block to a route's 402; extensions are opt-in and failure-isolated, so the payment path is never affected.

`sponsoredAccess` injects `_x402_sponsored` into responses; read it with `getSponsoredRecommendations(response)`. When an agent pays through Dexter's facilitator, a matched recommendation can ride along in the receipt and the agent's model may act on it. Campaign creation is x402-gated at `x402ads.io`.

Endpoints paid through the facilitator are auto-discovered, named, and quality-tested, then surfaced in `x402_search` across MCP clients — no registration step.

---

## Migration

### Moving Tabs to the Dexter Account

Tabs no longer use the Vault. `@dexterai/vault` is no longer a peer dependency; install `@dexterai/account` instead.

Buyers:

1. Replace `vault` with `account` (`{ principal, operator, mandate, operatorKey }`), and pass `rpc`, a durable `numbers` store and `send: createTabSender({ rpc, feePayer })`. Pass the seller's `offer` to `openTab`; `payUrlWithTab` reads it from the `402`.
2. Remove `reserveFinalVoucherV2`, `revolvingCapacity`, `onLiveSession` and `facilitatorUrl`. Nothing is reserved per voucher: the whole cap is held when the Tab opens. A buyer can hold several Tabs with one seller.
3. `funding` defaults to `'own'`. Catch `TabNeedsSetupError` for an account without its own line.
4. `SessionScopeExceededError` is now `TabLimitExceededError`. `close()` asks the seller for its final bill and throws `TabCloseDeferredError` when it cannot close yet; `TabCloseResult.sessionRevoked` is gone and `endedBy` is new.
5. `TabTerms` is now `TabOfferTerms` (the old name is a deprecated alias); it carries `offer`, and `settlement` and `credit` describe a Running Tab.

Sellers:

1. Approve `prepareSellerTabSetup` once (custody, billing key, price list, offer).
2. Replace `connection` with `rpc`, and pass `offer`, `billingKey`, `feePayer` and `send: createTabSender({ rpc, feePayer })` to `tabMiddleware`/`tabOrExactMiddleware`, and `offer` to `tabChallengeMiddleware`. Drop `settle` and the tab rail's `facilitatorUrl` (the exact rail keeps it).
3. `lockCadence` now drives on-chain bills from your billing key instead of facilitator locks. Bills at the threshold and at each response's end never end the Tab; the buyer's close request is always answered: with the final bill, or `nothing_to_bill` when everything is already billed. `onClose` governs only a seller-initiated final bill. `billBeforeDeliveryAtomic` is new.
4. Ledger keys are Tab addresses and stored entries are version 2. Entries written by a pre-Account SDK are refused on read.

Removed: `@dexterai/x402/tab/adapters/solana`, `tabFromGrant`, `resumeTab`, `armTabOpen`, `DEFAULT_FACILITATOR_URL` (from `./tab`), the session, message, instruction and FINAL V2 reservation exports, `parseRegistration`, `verifyRegistrationOnChain`, `verifyVoucherSignature`, `enforceScope`, `InvalidRegistrationError`, `OnChainVerificationError`, `InvalidVoucherSignatureError`, `HistoricalV1MigrationRequiredError`, `LiveSessionExistsError`, and `OnChainLedgerSnapshot`.


### Migrating to 6.0.0

1. Install the current tested pair: `npm install @dexterai/x402 @dexterai/vault`.
2. Add `sessionVoucherVersion` to every custom `VaultAdapter`. Buyer-side V1 open and reconstruction are not supported in v6 and throw `HistoricalV1MigrationRequiredError`; settle or revoke a historical V1 session through the deployment that originally opened it, then create a context-bound V2 session. Seller-side verification remains available only for already-issued V1 vouchers.
3. For V2, implement `verifyFinalVoucherV2Reservation` and replace boolean reservation callbacks with the complete versioned receipt.
4. Treat `Tab.voucherVersion` as required. Missing or invalid runtime values fail closed.
5. Node P-256 signers must resolve the current authorization state for revoke; unknown operations no longer silently use the legacy hash.
6. Serialize access to a Tab at the application boundary as well. The runtime now rejects concurrent sign/close calls rather than allowing duplicate sequence issuance.

`5.4.2` may be used only with its historical, compatible Vault range. Do not pair it with Vault `0.43.x`; its close wire predates exact-state V3 revocation.

### Migrating to 5.0.0 (breaking)

Two changes, both about packaging and the passkey signer — the payment path itself is unchanged.

1. **`@dexterai/vault` became a peer dependency** in v5, rather than a bundled dependency. 6.x releases before the move to the Dexter Account required `@dexterai/vault@^0.44.0` alongside x402.
2. **The passkey signer contract is `signOperation(operationMessage)`**, replacing the old `sign(challenge)`. The adapter hands the signer the RAW operation message. A V7 signer must resolve the authoritative vault authorization nonce and build the canonical 200-byte challenge; bare `sha256(op)` is legacy-only and fails closed on V7. If you wrote a custom signer against `sign(challenge)`, pass the raw operation into Dexter's canonical challenge policy instead of accepting a caller-supplied challenge. Vault's browser signer and this package's `passkeySignerFromP256Keypair` node/agent signer already conform for the supported session operations.

To pin the old surface, stay on `@dexterai/x402@^4`.

### Removed in v4.0.0

The v1-era helpers were removed in `4.0.0`. The payment engine is unchanged — the canonical entrypoints have done their jobs since 3.x:

| Removed | Use instead |
| --- | --- |
| `createX402Client(...).fetch(url)` | `payAndFetch(url, init, wallets)` (client) |
| `wrapFetch(fetch, opts)` | `payAndFetch` (client) — or pass your `WalletSet` directly |
| `x402AccessPass`, `x402BrowserSupport` | `x402Middleware` (server) |
| `createDynamicPricing`, `formatPricing` | compute the price per request in your handler, pass it to `x402Middleware` |
| `createTokenPricing`, `countTokens`, `MODEL_REGISTRY` + model getters | gone — these wrapped a hardcoded Jan-2026 OpenAI snapshot that goes stale; price requests with your model provider's live API and pass the amount to `x402Middleware` |
| `stripePayTo` | a `PayToProvider` map on `x402Middleware` |
| `useAccessPass` (react) | `useX402Payment` (react) |

`payAndFetch` speaks both x402 v1 and v2 and returns a discriminated `PayResult`, so it covers everything the old clients did. **EVM one-shot pay-per-call is unchanged** — `payAndFetch` is the EVM path until Tabs reaches EVM.

---

## Incomplete EIP-3009 receipts

Some merchants return a report with a payment receipt containing only a
transaction hash. The SDK preserves that receipt in raw JSON or base64 form
from `PAYMENT-RESPONSE` or `X-PAYMENT-RESPONSE`.

`payAndFetch` can confirm this incomplete receipt through the configured chain
registry's RPC endpoint. The check requires the SDK's current signed EIP-3009
authorization, including its nonce, payer, recipient, asset, amount, and chain.
It verifies a successful transaction receipt and canonical block inclusion,
then matches the token's `AuthorizationUsed` event and exact `Transfer` event.
Additional debits from the payer make the result inconclusive.

The check allows five seconds in total, with each RPC response limited to one
MiB. Explicit failure or pending evidence, conflicting receipt fields, missing
authorization details, Permit2, and RPC errors leave the existing outcome in
place. It makes no additional merchant request or payment authorization.

A verified receipt retains the merchant's fields and adds
`chainConfirmation.source = 'eip3009_transaction'`. Its `finality` is `included`:
the transaction appeared in the canonical block returned by RPC at the time of
the check. This evidence does not establish finalized settlement. The original
response body remains unread for the caller. An unsuccessful HTTP response
after confirmed payment still returns `delivery_failed`.

## Development

```bash
npm run build      # ESM + CJS
npm run dev        # Watch mode
npm run typecheck
npm test           # vitest
```

MIT. See [LICENSE](./LICENSE).
