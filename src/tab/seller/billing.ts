/**
 * The seller's billing cadence: bill the stored voucher on chain.
 *
 * The buyer is offline; its latest voucher is already signed and durably
 * stored in the ChannelLedger (`entry.lastVoucher`). When the delivered
 * amount not yet billed reaches the threshold (as work is delivered, and again
 * when each response ends), before delivering against a large unbilled
 * voucher, at once when the Tab's voucher key is stopping, and for the final
 * bill when the buyer closes the Tab, the middleware prepares
 * `bill_tally` with the kit (`prepareBillTab`), signed by the seller's own
 * billing key, and lands it with the seller's sender. No facilitator takes
 * part.
 *
 * The cadence bills are best-effort: a failed bill never blocks or errors
 * the seller's response; it only widens what is delivered but not yet
 * billed, and the next delivery retries. The before-delivery bill is the
 * exception: the middleware refuses the request when it fails. Every error
 * is caught and returned as a result; these helpers never throw to their
 * caller.
 *
 * Best-effort is not silent: failures log with console.error and landed bills
 * with console.info.
 *
 * A lost reply is settled by reading the chain: when the send throws, the
 * helper asks `readTabBill` whether the Tab's frontier already covers the
 * voucher. Bills are ordered by the frontier, so a bill sent twice is refused
 * on chain rather than charged twice.
 */

import type { ChannelLedgerEntry } from './channel-ledger';
import {
  kitRefusalCode,
  loadAccountTabs,
  type SignedVoucher,
  type TabSigner,
  type TabsRpc,
  type TabTransactionSender,
} from '../account-tabs';

/** Result of a bill attempt. Errors are surfaced here, never thrown. */
export interface BillResult {
  billed: boolean;
  /** The bill's signature; empty when a lost reply was settled by a chain read. */
  signature?: string;
  /** The voucher cumulative the bill covers, when billed. */
  billedCumulativeAtomic?: string;
  error?: string;
}

/** Resolved cadence (thresholdAtomic and onClose are concrete here). Only the final bill ends a Tab. */
export interface BillingCadence {
  thresholdAtomic: string;
  onClose: boolean;
}

/** What billing needs from the seller's configuration. */
export interface BillingContext {
  rpc: TabsRpc;
  send: TabTransactionSender;
  billingKey: TabSigner;
  feePayer: TabSigner;
}

export type BillReason = 'threshold' | 'response-end' | 'before-delivery' | 'key-stopping' | 'final';

function shortChannel(channelId: string): string {
  return `${channelId.slice(0, 12)}…`;
}

function logOutcome(channelId: string, voucher: SignedVoucher, reason: BillReason, result: BillResult): void {
  const where = `channel=${shortChannel(channelId)} cumulative=${voucher.payload.cumulativeAmount} seq=${voucher.payload.sequenceNumber} reason=${reason}`;
  if (result.billed) {
    console.info(`[tab/seller] bill OK ${where}${result.signature ? ` tx=${result.signature}` : ' (recorded on chain; reply was lost)'}`);
    return;
  }
  if (!result.error) return; // normal no-op: nothing new to bill
  console.error(
    `[tab/seller] bill FAILED ${where}: ${result.error} (best-effort: not billed yet, ` +
      'retries at the next threshold or response end, or refuses the request when billing before delivery)',
  );
}

/**
 * Bill `entry.lastVoucher` now, unless it is already billed. Never throws.
 * `finalBill` sends the seller's close: the Tab ends with this bill.
 */
export async function billTabNow(
  entry: ChannelLedgerEntry,
  channelId: string,
  context: BillingContext,
  reason: BillReason,
): Promise<BillResult> {
  const voucher = entry.lastVoucher;
  if (!voucher) return { billed: false };
  if (voucher.payload.channelId !== channelId) {
    const result: BillResult = { billed: false, error: 'channel_id_mismatch' };
    logOutcome(channelId, voucher, reason, result);
    return result;
  }
  const finalBill = reason === 'final';
  const lastBilled = BigInt(entry.lastCrystallizedCumulativeAtomic ?? '0');
  // Every bill, final or not, must be forward of what was billed and move the
  // price (the program refuses TallyNotForward / TallyPriceUnmoved).
  if (BigInt(voucher.payload.cumulativeAmount) <= lastBilled) {
    return { billed: false };
  }

  const finish = (result: BillResult): BillResult => {
    logOutcome(channelId, voucher, reason, result);
    return result;
  };

  let kit;
  try {
    kit = await loadAccountTabs();
  } catch (error) {
    return finish({ billed: false, error: String((error as Error)?.message ?? error) });
  }
  try {
    const prepared = await kit.prepareBillTab(context.rpc, {
      tab: channelId,
      voucher,
      billingKey: context.billingKey,
      payer: context.feePayer,
      ...(finalBill ? { finalBill: true } : {}),
    });
    const signature = await context.send({
      rpc: context.rpc,
      instructions: prepared.instructions,
      feePayer: context.feePayer,
      purpose: finalBill ? 'final-bill' : 'bill-tab',
    });
    return finish({ billed: true, signature, billedCumulativeAtomic: voucher.payload.cumulativeAmount });
  } catch (error) {
    // Any refusal, the kit sender's TAB_SEND_REFUSED / TAB_SEND_FAILED /
    // TAB_SEND_EXPIRED included, means "not known to have landed".
    const code = kitRefusalCode(error);
    const message = String((error as Error)?.message ?? error) + (code && code !== (error as Error)?.message ? ` (${code})` : '');
    // The send may have landed even though its reply was lost. Read the
    // frontier before calling the voucher unbilled.
    try {
      if ((await kit.readTabBill(context.rpc, channelId, voucher)) === 'recorded') {
        return finish({ billed: true, signature: '', billedCumulativeAtomic: voucher.payload.cumulativeAmount });
      }
    } catch {
      // Unknown either way: report the original failure; the next attempt
      // reads the chain again.
    }
    return finish({ billed: false, error: message });
  }
}

/**
 * Bill only when the delivered amount not yet billed reaches the threshold:
 *
 *   delivered - lastBilled >= thresholdAtomic
 *
 * On success advances `entry.lastCrystallizedCumulativeAtomic` (last billed)
 * to the billed voucher's cumulative. Never throws.
 */
export async function maybeBillTab(
  entry: ChannelLedgerEntry,
  channelId: string,
  context: BillingContext,
  cadence: BillingCadence,
  reason: 'threshold' | 'response-end' = 'threshold',
): Promise<BillResult> {
  const delivered = BigInt(entry.deliveredCumulativeAtomic);
  const lastBilled = BigInt(entry.lastCrystallizedCumulativeAtomic ?? '0');
  if (delivered - lastBilled < BigInt(cadence.thresholdAtomic)) {
    return { billed: false };
  }
  const result = await billTabNow(entry, channelId, context, reason);
  if (result.billed && result.billedCumulativeAtomic !== undefined) {
    entry.lastCrystallizedCumulativeAtomic = result.billedCumulativeAtomic;
  }
  return result;
}
