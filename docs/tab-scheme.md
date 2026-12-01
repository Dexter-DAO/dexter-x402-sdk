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

The buyer asks the seller to close the Tab with a request to any URL behind the seller's middleware, carrying the buyer's last voucher and one more header:

```
POST <a URL behind the seller's tab middleware>
x-tab-voucher: <the last voucher>
x-tab-close: final-bill
```

The seller does not run the route. When it holds a voucher past what the Tab has already billed, it sends its final bill, which ends the Tab, and answers:

```json
{ "closed": true, "settleTx": "<the final bill's signature>", "settledAmountAtomic": "<what the Tab's bills captured>" }
```

The program refuses a final bill that is not forward of the Tab's billed frontier or does not move its price. So when everything is already billed, the seller sends no bill and answers:

```json
{ "closed": false, "reason": "nothing_to_bill", "endsAt": "<the Tab's expiry, ISO 8601>", "endSendableAt": "<ISO 8601>" }
```

The Tab then ends at its expiry: from `endSendableAt`, anyone may end it on chain (`end_running_tab`). A later kit version lets the seller end the Tab right away in that case.

No seller setting turns the close request off. A Tab already ended answers `409` with `{ "error": "tab_already_closed" }`, and a stream still live on the Tab answers `409` with `{ "error": "channel_busy" }` (retry the close). A failed final bill answers `502` with `{ "error": "final_bill_failed" }`. Until the seller answers with a final bill, the buyer's cap stays held until the Tab expires, after which anyone may end the Tab on chain.

Bills the seller sends during the Tab's life (before delivery when the unbilled amount would reach the Tab's tail or the seller's own trigger, as work is delivered, and at each response's end) never end the Tab. A Tab's tail is the most it lets go unbilled; today's programs admit only a tail of 0, so today the seller bills every voucher before serving it. Only the final bill does: on the buyer's close request, or when the seller itself decides to end the Tab.

When the on-chain buyer close (lane 6's `request_tab_close`) lands before mainnet, `close()` also sends it, so a seller that ignores the header can't hold the Tab open.
