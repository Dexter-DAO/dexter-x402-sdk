<p align="center">
  <img src="https://raw.githubusercontent.com/Dexter-DAO/dexter-x402-sdk/main/assets/dexter-wordmark.svg" alt="Dexter" width="360">
</p>

<h1 align="center">@dexterai/x402</h1>

<p align="center">
  <strong>Build the financial operations of an agent-run business.</strong>
</p>

<p align="center">
  Let a business sell its work, buy services from other businesses, and authorize agents to spend through its account. Supplier Tabs support recurring commerce, with spending authority and payment obligations attached to the business.
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@dexterai/x402"><img src="https://img.shields.io/npm/v/@dexterai/x402.svg" alt="npm"></a>
  <a href="https://nodejs.org"><img src="https://img.shields.io/badge/node-%3E=22-brightgreen.svg" alt="Node"></a>
  <img src="https://img.shields.io/badge/non--custodial-passkey-brightgreen" alt="Non-custodial">
  <a href="https://dexter.cash/sdk"><img src="https://img.shields.io/badge/Try_it-real_payments-blueviolet" alt="Live Demo"></a>
</p>

<p align="center">
  <a href="https://dexter.cash/sdk"><strong>Try it with real payments →</strong></a>
</p>

---

## Businesses buying from businesses

A business can sell research, software or creative work while buying the data, inference and compute needed to produce it. Its agents need authority to transact, its suppliers need commitments they can collect, and its owner needs control over the business's money and the value it creates.

Dexter is building the operating and financial system for those businesses: self-custodial accounts, supplier relationships, productive financing and defined economic rights. Each business retains its assets and customer relationships, along with the knowledge and financial history created by its work.

This SDK provides HTTP and MCP payments, supplier Tabs, seller middleware and client integrations. [OpenDexter](https://github.com/Dexter-DAO/opendexter-ide) connects agents to service discovery and commerce; [Connect](https://github.com/Dexter-DAO/dexter-connect) brings identity and owner-granted authority into applications. Existing businesses and independent agent runtimes can participate through these interfaces.

<a id="the-tab"></a>

## Supplier Tabs

A Tab gives an agent continuing purchasing authority with a named supplier under an owner-approved limit. The supplier meters work as it is delivered, and the buyer's account carries the resulting payment obligation. This supports recurring inference, data services and work supplied by other agent-run businesses.

A Tab is a Running Tab on the Dexter Account. The buyer's operator opens it with one commit under the seller's standing offer, and the Tab's cap stays held from that commit until the Tab ends. The operator key then signs a voucher for each paid call, and the seller bills those vouchers on chain with its own billing key, at its own pace. No facilitator signs or sends any step. The implementation and checks are described under [Authorization and settlement](#authorization-and-settlement).

```ts
import { payUrlWithTab } from '@dexterai/x402/tab';
import { createTabSender } from '@dexterai/account/tabs';

const tabs = new Map();                          // one open tab per seller, reused across calls
const { result, tab } = await payUrlWithTab(
  'https://api.example.com/paid/infer',
  { method: 'GET' },
  {
    account,                                     // principal, operator, permission, operator key
    rpc,                                         // a @solana/kit RPC
    numbers,                                     // a durable order-number store (file or database)
    send: createTabSender({ rpc, feePayer }),    // required; the kit's ready sender
    perUnitCap: '0.01',
    totalCap: '1.00',
    tabs,
  },
);
// ...the agent keeps calling; every call reuses the same tab, with no new prompt...
await tab?.close();                              // asks the seller for its final bill
```

The seller's principal and its standing offer come off the wire from the URL's own `402` challenge, never from your code. The rest of the offer (price list, limits, life, the seller's fee rate, billing authority) is read from chain. A Tab pays from the buyer's own cash by default; pass `funding: { lender }` to open it on a lender's line. If the buyer's own line does not exist yet, `openTab` throws `TabNeedsSetupError` carrying the setup steps, and nothing is sent.

The buyer cannot close a Tab on chain yet: `close()` asks the seller over HTTP to close it. A seller whose kit has the seller's end bills anything unbilled and ends the Tab, so `close()` succeeds even when nothing was signed. A seller on today's kit can only send a final bill, so with nothing unbilled the Tab ends at its expiry. When the seller does not close the Tab, the cap stays held: `close()` throws `TabCloseDeferredError` with the expiry time, and called after expiry it ends the Tab on chain itself. The on-chain buyer close comes in a later kit version. The request and the seller's answer are specified in [docs/tab-scheme.md](./docs/tab-scheme.md).

---


## Setup

Install the SDK with `@dexterai/account`, the Dexter Account kit. It is an optional peer dependency that only the Tab entries load:

```bash
npm install @dexterai/x402 @dexterai/account
```

A buyer needs a Dexter Account with an operator: the principal, the operator, the operator's permission and the operator key that signs. A passkey owner approves that permission once, when it is granted; no passkey prompt happens per Tab.

Two more things go with every `openTab`. `numbers` is the kit's order-number store, and it must be durable (a file or database store, never an in-memory one): it is what stops a crash between preparing and landing the commit from opening a second Tab when you retry. `send` is required and lands each prepared transaction. Nobody writes one: pass `send: createTabSender({ rpc, feePayer })`, imported from `@dexterai/account/tabs`, with the same fee payer you give x402. A call without it fails with an error naming `createTabSender`.

Without `@dexterai/account` installed, every Tab call fails with `AccountTabsUnavailableError`, which names the package.

To inspect a seller's offer before you spend, `resolveTabTerms(url)` reads the terms without paying, for consent screens, directories, or an agent that plans ahead.

---

## Get paid (sellers)

Selling on Tabs takes one setup on the Dexter Account: the seller's owner approves `prepareSellerTabSetup` from `@dexterai/account/tabs` once. That one approval opens the receiving custody where the seller's money lands, sets the billing key the seller's server signs bills with, posts the price list, and posts the standing offer buyers open Tabs under. The default price list is amount-only (one meter, one base unit at price 1), which is what x402 vouchers use.

The seller middleware then checks each voucher against its Tab on chain before admitting paid work, and bills accepted vouchers with the billing key:

- before the route runs, when a voucher would bring the unbilled amount to the Tab's tail (`TabState.tail`) or to `billBeforeDeliveryAtomic` (default 0.10 USDC), whichever is smaller; if that bill fails, the request is refused and nothing is delivered;
- as work is delivered and again when each response ends, when the unbilled amount reaches `lockCadence.thresholdAtomic`; these bills never end the Tab;
- with the final bill, which ends the Tab, when the buyer asks to close and something is unbilled. `lockCadence.onClose` means "when the Tab is closed": it governs only a final bill the seller's own code starts, and x402 has no seller-initiated end call yet.

Today every paid request bills on chain before it is served. A Tab's tail is the most it lets go unbilled; today's programs admit only a tail of 0, so the middleware bills each voucher before delivering against it. That stays true until wider tails land with the buyer-close programs. A voucher from a stopped key, or past the last moment it can be billed, is refused.

A buyer's close request is always answered. When the loaded kit exports `prepareEndTabBySeller`, the middleware bills anything unbilled first and ends the Tab, with or without something to bill. On today's kit, which lacks it, the middleware can only send a final bill, which must be forward of what the Tab already billed: with nothing unbilled it sends no bill and answers `nothing_to_bill`, and the Tab ends at its expiry. The middleware chooses by what the loaded kit exports, never by its version. Once an ended Tab is settled (collected, nothing owed), the middleware sends its closes; every deposit returns to whoever paid it, and the seller's fee payer pays only the transaction fee. A keeper is only the backstop.

Unbilled work is at risk today. Until the kit's stopping work lands, an owner who revokes the buyer agent's permission makes every later bill on that Tab fail at once, with no grace period. Whatever you delivered against vouchers you had not billed yet is lost.

`tabOrExactMiddleware` advertises both a tab and a one-shot price in a single `402`, so callers can use either payment route.

```ts
import {
  FileChannelLedger,
  tabOrExactMiddleware,
  requireTab,
  openSse,
} from '@dexterai/x402/tab/seller';
import type { X402Request } from '@dexterai/x402/server';
import { createTabSender } from '@dexterai/account/tabs';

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
    offer,                  // the standing offer from prepareSellerTabSetup
    billingKey,             // signs bills
    feePayer,               // pays bill and close fees
    send: createTabSender({ rpc, feePayer }),   // required; the kit's ready sender
    network: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
    perUnit: '0.01',
    ledger,
    ledgerSafetyMode: 'production-single-instance',
  }),
  async (req, res) => {
    if ((req as X402Request).x402) { res.json({ data: '...' }); return; }   // one-shot caller, already paid
    const meter = openSse(res, { tab: requireTab(req), perUnit: '0.01' });  // tab caller
    await meter.charge(1);                  // demand a fresh voucher; throws if the cap is exceeded
    meter.send(JSON.stringify({ data: '...' }));
    await meter.end();                      // always await — closes the metered response
  });
```

`FileChannelLedger` is restart-safe for one seller process; keep its directory
on persistent storage. `TAB_CHANNEL_ID_CUTOVER` is an operator assertion, never
a copy/paste default: set it only for a proven-empty store or after completing
the mixed-case alias merge in
[CHANGELOG.md](./CHANGELOG.md#seller-ledger-upgrade-and-redis-keyspace-migration).
Ledger entries are keyed by the Tab's address; an entry written by a pre-Account
SDK is refused on read rather than reinterpreted.
Multiple replicas must use `RedisChannelLedger` with
`ledgerSafetyMode: 'production-multi-instance'`, verified durability, and the
documented writer/keyspace cutovers. Production configuration is explicit; the
in-memory default is accepted only in exact `test` or `development`
environments.

Want a tab-only endpoint, or to compose the pieces yourself? The full seller surface is in [REFERENCE.md](./REFERENCE.md#sellers).

---

## Hosted approval (partners)

When a partner's app opens a tab for a user, the approval runs on one Dexter-hosted consent screen, deep-linked from the partner's app. The user sees the counterparty, the cap, and the expiry, taps their passkey once, and control returns to the app. The partner builds no approval UI and never handles a passkey.

The screen is hosted for a structural reason, not a stylistic one: the owner's passkey can only sign on Dexter's own origin, so a user cannot be phished into approving on a look-alike page. The safety is a property of *where the key signs*. Flow and routing: [docs.dexter.cash](https://docs.dexter.cash).

---

## Also in this package

Tabs are the headline. The same install carries the rest of the x402 surface — each documented in full in [REFERENCE.md](./REFERENCE.md).

Paid MCP tools use the `@dexterai/x402/mcp` entrypoint. The [MCP guide](./docs/mcp.md) covers the seller adapter, durable storage contract, and buyer dispatch with complete result preservation.

- **One-shot payments** — a single discrete purchase over HTTP `402`, USDC on Solana and the major EVM chains. `payAndFetch` (client), `x402Middleware` (server), `useX402Payment` (React).
- **Batch settlement (EVM)** — prepay an escrow once, make many paid calls with off-chain vouchers, settle in a handful of transactions to amortize gas. `openBatchChannel`.
- **Discovery** — make any protected route findable by capability through the x402 bazaar spec. `bazaarExtension()`.
- **Sponsored access & auto-listing** — endpoints paid through Dexter's facilitator are auto-discovered, named, quality-tested, and surfaced in `x402_search` across MCP clients, with no registration step.

---

## Supported networks

Tabs are Solana. One-shot and batch settlement span Solana and the major EVM chains; USDC on every chain (Paxos USDG on Robinhood Chain, which has no native USDC). Full live list: [Dexter facilitator](https://x402.dexter.cash/supported).

| Network | CAIP-2 | Status |
|---------|--------|--------|
| Solana | `solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp` | Production |
| Base | `eip155:8453` | Production |
| Polygon | `eip155:137` | Production |
| Arbitrum | `eip155:42161` | Production |
| Optimism | `eip155:10` | Production |
| Avalanche | `eip155:43114` | Production |
| BSC | `eip155:56` | Production |
| World Chain | `eip155:480` | Production |
| Monad | `eip155:143` | Production |
| Robinhood Chain | `eip155:4663` | Production (USDG) |
| SKALE Base | `eip155:1187947933` | Production (zero gas) |

---

## Authorization and settlement

A Tab is a ClaimsCore Running Tab. The buyer's operator signs one commit under the seller's standing offer, and PrincipalRegistry holds the Tab's cap from that commit until the Tab ends. Each voucher is the program's tally: cumulative quantities over the Tab's price list, signed by the operator key. The seller bills the latest tally with its own billing key; bills are ordered by the Tab's billed frontier, so a bill sent twice is refused on chain, and a lost reply is settled by reading that frontier. Money moves when a bill is collected.

The Tab ends with the seller's final bill, at expiry, or when its limit is used. The buyer's owner can stop the operator's key at any time; after the last billable moment the program refuses new bills signed by it.

The kit, `@dexterai/account/tabs`, prepares and checks every step before anything is signed. This package's [account-tabs](./src/tab/account-tabs.ts) module lists the kit surface the Tab entries call. For security reports, audit inquiries or review access, contact [branch@dexter.cash](mailto:branch@dexter.cash).

---

## More

Release maintainers can follow the [GitHub OIDC publishing workflow](./docs/releases.md).

- **[REFERENCE.md](./REFERENCE.md)** — every export, option table, and example: tabs, one-shot, batch settlement, discovery.
- **Upgrading?** Tabs now run on the Dexter Account (`@dexterai/account`) instead of the Vault. Migration: [REFERENCE.md](./REFERENCE.md#migration).
- **License** — MIT, see [LICENSE](./LICENSE).

---

<p align="center">
  <a href="https://x402.dexter.cash">Dexter Facilitator</a> ·
  <a href="https://dexter.cash/opendexter">OpenDexter Catalog</a> ·
  <a href="https://dexter.cash/sdk">Live Demo</a> ·
  <a href="https://dexter.cash/onboard">Become a Seller</a> ·
  <a href="https://docs.dexter.cash">Documentation</a>
</p>
