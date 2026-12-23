# The `tab` scheme

This is the wire specification of x402's `tab` scheme as `@dexterai/x402/tab` and `@dexterai/x402/tab/seller` implement it. A Tab is a ClaimsCore Running Tab on the Dexter Account: the buyer's operator opens it with one commit under the seller's standing offer, the Tab's voucher key signs cumulative vouchers, and the seller bills them on chain with its own billing key. No facilitator signs or sends any step.

Both sides land their transactions through the kit's ready sender, passed as one required line: `send: createTabSender({ rpc, feePayer })`, imported from `@dexterai/account/tabs`. Nobody writes a sender.

## The 402 tab entry

A seller answers an unpaid request with a standard x402 v2 `402`. Its `PAYMENT-REQUIRED` header carries one `accepts` entry with `scheme: "tab"`:

| Field | Value |
|---|---|
| `scheme` | `"tab"` |
| `network` | CAIP-2, `solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp` |
| `amount`, `maxAmountRequired` | The per-request price, atomic units |
| `asset` | The USDC mint |
| `payTo` | The seller's principal |
| `maxTimeoutSeconds` | `60` |
| `extra.offer` | The seller's standing offer address |
| `extra.voucherHeader` | `"x-tab-voucher"` |
| `extra.termsVersion` | `"dexter-tab-hosted-pay-before-delivery/v1"` |
| `extra.acceptanceRule` | `"pay_before_delivery_seller_2xx"` |
| `extra.decimals` | `6` |

Everything else about the offer (price list, prices, limits, life, the seller's fee rate, billing authority) is on chain; the buyer reads it with `readTabOffer` from `@dexterai/account/tabs`. An entry without `extra.offer` is a pre-Account Tab and is refused.

## The voucher header

Each paid request carries `x-tab-voucher: <base64 of JSON>`:

```json
{
  "payload": {
    "channelId": "<the Tab's address, base58>",
    "cumulativeAmount": "<atomic, decimal string>",
    "sequenceNumber": 7,
    "quantities": ["<atomic, decimal string>"],
    "notAfter": 0,
    "reference": "<32 bytes, lowercase hex>"
  },
  "voucherKey": "<the voucher key's address, base58>",
  "signature": "<64 bytes, lowercase hex>"
}
```

The signature is the voucher key's Ed25519 signature over the program's tally digest (`DEXTER:TALLY:1`). On an amount-only Tab (one meter, `TAB_AMOUNT_METER_ID`, one base unit at price 1/1) `quantities` is `[cumulativeAmount]`. The seller checks every voucher against the Tab on chain before the route runs, and answers a refused voucher with `402` and `{ "error": "invalid_voucher", "reason", "detail" }`.

## The close request

The buyer asks the seller to close the Tab with a request to any URL behind the seller's middleware. It carries the buyer's last voucher:

```
POST <a URL behind the seller's tab middleware>
x-tab-voucher: <the last voucher>
x-tab-close: final-bill
```

When the buyer signed no voucher, the request names the Tab and is signed instead (CREDIT SEAT 2, ruling 9):

```
POST <a URL behind the seller's tab middleware>
x-tab-channel: <the Tab's address>
x-tab-close-signature: <base64 of the 64-byte signature>
x-tab-close: final-bill
```

The signature is by the Tab operator's current key, the key the program accepts for the buyer's on-chain close request. That is the voucher key on an agent-counted Tab, but not on a Tab counted by a meter or a witness, where the voucher key is the counter's; the seller verifies against the operator's key (`TabState.operator`). The signed message is a tag, the network (the same CAIP-2 string the payment names) and the Tab's address, built with the kit's `signTabCloseRequest` and checked with `verifyTabCloseRequest`. It has no timestamp: a Tab's address is never reused, so a replay can only repeat the same request. A request with a missing or invalid signature answers `401` with `{ "error": "close_signature_invalid" }`, and nothing happens to the Tab.

The seller does not run the route, and no seller setting turns the close request off. What it can do depends on its kit.

**With the seller's end** (a kit that exports `prepareEndTabBySeller`, CREDIT SEAT 2 ruling 8). The seller ends the Tab itself. A voucher past what the Tab has already billed is billed first (not as a final bill), then the Tab ends; with nothing unbilled it is just the end. Either way the seller answers:

```json
{ "closed": true, "settleTx": "<the last transaction's signature>", "settledAmountAtomic": "<what the Tab's bills captured>" }
```

`settleTx` is empty when the Tab had already ended and there was nothing to send. A signed request without a voucher ends only a Tab with nothing billed and no voucher held; for any other Tab the buyer's signed voucher is the close, and the seller answers `409` with `{ "error": "voucher_required" }`. A refusal from the kit answers `502` with `{ "error": "seller_end_refused", "code": "TAB_NOT_RUNNING_TAB" | "TAB_NOT_THIS_SELLER" | "TAB_BILLING_KEY_REQUIRED" }`, and an end that did not land answers `502` with `{ "error": "seller_end_failed" }`.

**Without it** (today's kit). The seller can only send a final bill, and the program refuses a final bill that is not forward of the Tab's billed frontier or does not move its price. With a voucher past the frontier, it sends the final bill, which ends the Tab, and answers `{ "closed": true, "settleTx", "settledAmountAtomic" }` as above. With nothing unbilled (or nothing signed), it sends no bill and answers:

```json
{ "closed": false, "reason": "nothing_to_bill", "endsAt": "<the Tab's expiry, ISO 8601>", "endSendableAt": "<ISO 8601>" }
```

The Tab then ends at its expiry: from `endSendableAt`, anyone may end it on chain (`end_running_tab`). A failed final bill answers `502` with `{ "error": "final_bill_failed" }`.

With either kit, a Tab already ended by a final bill answers `409` with `{ "error": "tab_already_closed" }`, and a stream still live on the Tab answers `409` with `{ "error": "channel_busy" }` (retry the close). Until the seller answers with a close, the buyer's cap stays held until the Tab expires, after which anyone may end the Tab on chain.

When the on-chain buyer close (lane 6's `request_tab_close`) lands before mainnet, `close()` also sends it, so a seller that ignores the header can't hold the Tab open.

## Bills during the Tab's life

Bills the seller sends during the Tab's life never end the Tab: before delivery when the unbilled amount would reach the Tab's tail or the seller's own trigger, as work is delivered, and at each response's end. Only the close does, on the buyer's request or when the seller itself decides to end the Tab. A Tab's tail is the most it lets go unbilled; today's programs admit only a tail of 0, so today the seller bills every voucher before serving it.
