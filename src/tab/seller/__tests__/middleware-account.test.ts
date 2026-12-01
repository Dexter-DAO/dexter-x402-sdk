/**
 * tabMiddleware on the Dexter Account, end to end over the in-memory kit
 * fake: the 402, a real signed voucher, the meter, and on-chain billing with
 * the seller's own billing key (prepareBillTab + the seller's sender).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { tabChallengeMiddleware } from '../challenge';
import { requireTab } from '../middleware';
import { openSse } from '../meter';
import { InMemoryChannelLedger } from '../channel-ledger';
import { humanToAtomic, voucherToHeader, TAB_CLOSE_HEADER, TAB_CLOSE_REQUEST } from '../../tab';
import { setAccountTabsKitForTests, AccountTabsUnavailableError } from '../../account-tabs';
import { resolveTabOffer } from '../../resolve';
import nacl from 'tweetnacl';
import { closeRequestMessage, fakeSigner, uninstallFakeKit, type FakeSigner } from '../../__tests__/fake-account-tabs';

const CAIP2 = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp';

/** The headers of a voucherless close request, signed by `signer` over (tag, network, Tab). */
function signedClose(tab: string, signer: FakeSigner, network = CAIP2): Record<string, string> {
  const signature = nacl.sign.detached(closeRequestMessage(network, tab), signer.secretKey);
  return { 'x-tab-channel': tab, 'x-tab-close-signature': Buffer.from(signature).toString('base64') };
}
import { fakeReqRes, settle, sellerWorld } from './seller-harness';

afterEach(() => {
  uninstallFakeKit();
  vi.restoreAllMocks();
});

const nowSec = () => BigInt(Math.floor(Date.now() / 1000));

describe('tabMiddleware on an Account Tab', () => {
  it('happy path: 402 names the offer -> voucher -> charge -> bill on chain at the threshold', async () => {
    const world = sellerWorld();

    // 1. The 402 carries the seller principal and its standing offer.
    const challenge = tabChallengeMiddleware({
      sellerPubkey: world.seller,
      offer: world.offer,
      network: 'solana:mainnet',
      perUnit: '0.01',
    });
    const probe = fakeReqRes({});
    challenge(probe.req, probe.res, vi.fn());
    expect(probe.res.statusCode).toBe(402);
    const offer = await resolveTabOffer('http://127.0.0.1:4455/paid', {}, (async () =>
      new Response('{}', { status: 402, headers: { 'payment-required': probe.res.headers['PAYMENT-REQUIRED'] } })) as typeof fetch);
    expect(offer.kind).toBe('offer');
    if (offer.kind !== 'offer') return;
    expect(offer.offer.payTo).toBe(world.seller);
    expect(offer.offer.offer).toBe(world.offer);

    // 2. A voucher for 0.05; the seller bills once 0.03 is delivered unbilled.
    const ledger = new InMemoryChannelLedger();
    const middleware = world.middleware({
      ledger,
      lockCadence: { thresholdAtomic: humanToAtomic('0.03'), onClose: false },
    });
    const { req, res } = fakeReqRes({ 'x-tab-voucher': await world.header(50_000, 1) });
    const next = vi.fn();
    await middleware(req, res, next);
    expect(next).toHaveBeenCalledTimes(1);

    const tab = requireTab(req);
    expect(tab.channelId).toBe(world.tab);
    expect(tab.cumulative()).toBe('0.05');
    expect(tab.voucherKeyStatus).toBe('live');
    expect(tab.voucherKey).toBe(world.buyer.address);
    // Deprecated alias: the voucher key's 32 public-key bytes.
    expect(Buffer.from(tab.sessionPublicKey)).toEqual(Buffer.from(world.buyer.publicKey));

    const meter = openSse(res, { tab, perUnit: '0.01' });
    await meter.charge(); meter.send('a');
    await meter.charge(); meter.send('b');
    await settle();
    expect(world.fake.sent).toHaveLength(0); // 0.02 delivered: below the threshold
    await meter.charge(); meter.send('c');
    await settle();

    // 3. Billed on chain: the seller's billing key, the seller's fee payer,
    //    the stored voucher; no facilitator.
    expect(world.fake.sent).toEqual([{ purpose: 'bill-tab', kinds: ['bill'] }]);
    const billCall = world.fake.calls.find((c) => c.method === 'prepareBillTab')!.input as any;
    expect(billCall.billingKey).toBe(world.billingKey);
    expect(billCall.payer).toBe(world.feePayer);
    expect(billCall.finalBill).toBeUndefined();
    expect(billCall.voucher.payload.cumulativeAmount).toBe(50_000n); // the kit's bigint voucher
    expect(world.fake.tabs.get(world.tab)!.frontier.price).toBe(50_000n);
    expect((await ledger.get(world.tab))?.lastCrystallizedCumulativeAtomic).toBe('50000');
    await meter.end();
  });

  it('amount-only default: the voucher carries quantities = [cumulativeAmount]', async () => {
    const world = sellerWorld();
    const voucher = await world.sign(12_345, 1);
    expect(voucher.payload.quantities).toEqual(['12345']);
    const ledger = new InMemoryChannelLedger();
    const { req, res } = fakeReqRes({ 'x-tab-voucher': voucherToHeader(voucher) });
    await world.middleware({ ledger })(req, res, vi.fn());
    expect((await ledger.get(world.tab))?.lastVoucher?.payload.quantities).toEqual(['12345']);
  });

  it('forward rule: a replayed or lower voucher is refused 402 non_monotonic', async () => {
    const world = sellerWorld();
    const middleware = world.middleware();
    const first = fakeReqRes({ 'x-tab-voucher': await world.header(20_000, 2) });
    await middleware(first.req, first.res, vi.fn());
    first.res.emit('close');
    await settle();

    const replay = fakeReqRes({ 'x-tab-voucher': await world.header(10_000, 1) });
    const next = vi.fn();
    await middleware(replay.req, replay.res, next);
    expect(next).not.toHaveBeenCalled();
    expect(replay.res.statusCode).toBe(402);
    expect(replay.res.body.reason).toBe('non_monotonic');
  });

  it('refuses a voucher below the billed frontier', async () => {
    const world = sellerWorld({ frontier: { price: 30_000n, sequenceNumber: 3 } });
    const { req, res } = fakeReqRes({ 'x-tab-voucher': await world.header(20_000, 2) });
    await world.middleware()(req, res, vi.fn());
    expect(res.statusCode).toBe(402);
    expect(res.body.reason).toBe('non_monotonic');
  });

  it('refuses a voucher whose signature does not verify', async () => {
    const world = sellerWorld();
    const voucher = await world.sign(10_000, 1);
    voucher.signature[0] ^= 0xff;
    const { req, res } = fakeReqRes({ 'x-tab-voucher': voucherToHeader(voucher) });
    await world.middleware()(req, res, vi.fn());
    expect(res.statusCode).toBe(402);
    expect(res.body.reason).toBe('signature_invalid');
  });

  it('refuses a Tab that is not under this seller\'s offer', async () => {
    const world = sellerWorld();
    const otherOffer = world.fake.addOffer(world.seller);
    const otherTab = world.fake.addTab({ seller: world.seller, offer: otherOffer, voucherKey: world.buyer.address });
    const { req, res } = fakeReqRes({ 'x-tab-voucher': await world.header(10_000, 1, otherTab) });
    await world.middleware()(req, res, vi.fn());
    expect(res.statusCode).toBe(402);
    expect(res.body.reason).toBe('wrong_counterparty');
  });

  it('key stopping (lane 6; the kit never reports it yet): admits the voucher and bills it at once', async () => {
    const world = sellerWorld();
    world.fake.setKeyStatus(world.tab, 'stopping', nowSec() + 600n, 100_000n);
    const { req, res } = fakeReqRes({ 'x-tab-voucher': await world.header(40_000, 1) });
    const next = vi.fn();
    await world.middleware({ lockCadence: { thresholdAtomic: '999999999', onClose: false } })(req, res, next);
    expect(next).toHaveBeenCalledTimes(1);
    const tab = requireTab(req);
    expect(tab.voucherKeyStatus).toBe('stopping');
    expect(tab.billableUntil).toBe(Number(nowSec() + 600n));
    await settle();
    expect(world.fake.sent).toEqual([{ purpose: 'bill-tab', kinds: ['bill'] }]);
    expect(world.fake.tabs.get(world.tab)!.frontier.price).toBe(40_000n);
  });

  it('key stopped: refuses 402 voucher_key_stopped and bills nothing', async () => {
    const world = sellerWorld();
    world.fake.setKeyStatus(world.tab, 'stopped', nowSec() - 1n);
    const { req, res } = fakeReqRes({ 'x-tab-voucher': await world.header(10_000, 1) });
    const next = vi.fn();
    await world.middleware()(req, res, next);
    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(402);
    expect(res.body.reason).toBe('voucher_key_stopped');
    expect(world.fake.sent).toHaveLength(0);
  });

  it('past billableUntil: refuses even while the key reads stopping', async () => {
    const world = sellerWorld();
    world.fake.setKeyStatus(world.tab, 'stopping', nowSec() - 5n, 100_000n);
    const { req, res } = fakeReqRes({ 'x-tab-voucher': await world.header(10_000, 1) });
    await world.middleware()(req, res, vi.fn());
    expect(res.statusCode).toBe(402);
    expect(res.body.reason).toBe('voucher_key_stopped');
  });

  it('above billableUpToAmount for a stopping key: refuses', async () => {
    const world = sellerWorld();
    world.fake.setKeyStatus(world.tab, 'stopping', nowSec() + 600n, 20_000n);
    const { req, res } = fakeReqRes({ 'x-tab-voucher': await world.header(30_000, 1) });
    await world.middleware()(req, res, vi.fn());
    expect(res.statusCode).toBe(402);
    expect(res.body.reason).toBe('voucher_key_stopped');
    expect(res.body.detail).toMatch(/above 20000/);
  });

  it('bills before delivering anything large: the route runs only after the bill lands', async () => {
    const world = sellerWorld();
    const ledger = new InMemoryChannelLedger();
    const next = vi.fn(() => {
      // By the time the route runs, the voucher is billed on chain.
      expect(world.fake.tabs.get(world.tab)!.frontier.price).toBe(60_000n);
    });
    const { req, res } = fakeReqRes({ 'x-tab-voucher': await world.header(60_000, 1) });
    await world.middleware({ ledger, billBeforeDeliveryAtomic: '50000' })(req, res, next);
    expect(next).toHaveBeenCalledTimes(1);
    expect(world.fake.sent).toEqual([{ purpose: 'bill-tab', kinds: ['bill'] }]);
    expect((await ledger.get(world.tab))?.lastCrystallizedCumulativeAtomic).toBe('60000');
  });

  it('a large voucher that cannot be billed is refused 402 voucher_unbillable, nothing delivered or stored', async () => {
    const world = sellerWorld();
    const ledger = new InMemoryChannelLedger();
    const failing: typeof world.fake.send = async () => { throw new Error('permission revoked: bill refused'); };
    const { req, res } = fakeReqRes({ 'x-tab-voucher': await world.header(60_000, 1) });
    const next = vi.fn();
    await world.middleware({ ledger, send: failing, billBeforeDeliveryAtomic: '50000' })(req, res, next);
    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(402);
    expect(res.body.reason).toBe('voucher_unbillable');
    expect(await ledger.get(world.tab)).toBeNull();
  });

  it('tail 0 (today\'s programs): every voucher is billed on chain before delivery', async () => {
    const world = sellerWorld({ tail: 0n });
    const ledger = new InMemoryChannelLedger();
    const middleware = world.middleware({ ledger, billBeforeDeliveryAtomic: '900000' });
    for (const [cumulative, sequence] of [[1_000, 1], [2_000, 2], [3_000, 3]] as const) {
      const { req, res } = fakeReqRes({ 'x-tab-voucher': await world.header(cumulative, sequence) });
      const next = vi.fn(() => {
        expect(world.fake.tabs.get(world.tab)!.frontier.price).toBe(BigInt(cumulative)); // billed before the route
      });
      await middleware(req, res, next);
      expect(next).toHaveBeenCalledTimes(1);
      res.emit('finish');
      await settle();
    }
    expect(world.fake.sent).toEqual([
      { purpose: 'bill-tab', kinds: ['bill'] },
      { purpose: 'bill-tab', kinds: ['bill'] },
      { purpose: 'bill-tab', kinds: ['bill'] },
    ]);
    expect((await ledger.get(world.tab))?.lastCrystallizedCumulativeAtomic).toBe('3000');
  });

  it('a nonzero tail: delivers below it, bills before delivery once the unbilled amount reaches it', async () => {
    const world = sellerWorld({ tail: 10_000n });
    const middleware = world.middleware({ billBeforeDeliveryAtomic: '900000' });
    const first = fakeReqRes({ 'x-tab-voucher': await world.header(6_000, 1) });
    await middleware(first.req, first.res, vi.fn());
    first.res.emit('finish');
    await settle();
    expect(world.fake.sent).toHaveLength(0); // 6,000 unbilled is below the 10,000 tail
    const second = fakeReqRes({ 'x-tab-voucher': await world.header(12_000, 2) });
    const next = vi.fn(() => {
      expect(world.fake.tabs.get(world.tab)!.frontier.price).toBe(12_000n);
    });
    await middleware(second.req, second.res, next);
    expect(next).toHaveBeenCalledTimes(1);
    expect(world.fake.sent).toEqual([{ purpose: 'bill-tab', kinds: ['bill'] }]); // 12,000 unbilled reached the tail
  });

  it('a voucher below the trigger is delivered first and billed later by the cadence', async () => {
    const world = sellerWorld();
    const { req, res } = fakeReqRes({ 'x-tab-voucher': await world.header(40_000, 1) });
    const next = vi.fn();
    await world.middleware()(req, res, next); // default trigger 0.10
    expect(next).toHaveBeenCalledTimes(1);
    expect(world.fake.sent).toHaveLength(0);
  });

  it('send is required: without it, construction fails and names createTabSender', () => {
    const world = sellerWorld();
    expect(() => world.middleware({ send: undefined as never }))
      .toThrow('send: createTabSender({ rpc, feePayer }) from @dexterai/account/tabs');
  });

  it('bills through the seller\'s ready sender, built with its own fee payer', async () => {
    const world = sellerWorld();
    const { req, res } = fakeReqRes({ 'x-tab-voucher': await world.header(10_000, 1) });
    await world.middleware({ billBeforeDeliveryAtomic: '1' })(req, res, vi.fn());
    expect(world.fake.senders.map((s) => s.feePayer)).toEqual([world.feePayer]);
    expect(world.fake.feePayers).toEqual([{ purpose: 'bill-tab', feePayer: world.feePayer }]);
  });

  it.each([
    ['TAB_SEND_REFUSED', false],
    ['TAB_SEND_FAILED', false],
    ['TAB_SEND_EXPIRED', false],
    ['TAB_SEND_EXPIRED', true],
  ] as const)('after a %s refusal (landed: %s) the bill reads the chain before treating itself as unsent', async (code, landed) => {
    const world = sellerWorld();
    const ledger = new InMemoryChannelLedger();
    world.fake.sendRefusals.push({ code, landed });
    const { req, res } = fakeReqRes({ 'x-tab-voucher': await world.header(60_000, 1) });
    const next = vi.fn();
    await world.middleware({ ledger, billBeforeDeliveryAtomic: '50000' })(req, res, next);
    expect(world.fake.calls.filter((c) => c.method === 'readTabBill')).toHaveLength(1);
    if (landed) {
      // The chain shows it billed: delivered, never re-sent.
      expect(next).toHaveBeenCalledTimes(1);
      expect((await ledger.get(world.tab))?.lastCrystallizedCumulativeAtomic).toBe('60000');
    } else {
      expect(next).not.toHaveBeenCalled();
      expect(res.body.reason).toBe('voucher_unbillable');
      expect(res.body.detail).toContain(code);
    }
    expect(world.fake.calls.filter((c) => c.method === 'prepareBillTab')).toHaveLength(1);
  });

  it('a lost bill reply is settled by reading the chain, never sent twice blind', async () => {
    const world = sellerWorld();
    const ledger = new InMemoryChannelLedger();
    // The send lands on chain but its reply is lost.
    const send = world.fake.send;
    let lost = true;
    const lossySend: typeof send = async (tx) => {
      if (lost) {
        lost = false;
        await send(tx).catch(() => undefined);
        throw new Error('timeout waiting for confirmation');
      }
      return send(tx);
    };
    const mw = world.middleware({ ledger, send: lossySend, lockCadence: { thresholdAtomic: '1', onClose: false } });
    const { req, res } = fakeReqRes({ 'x-tab-voucher': await world.header(10_000, 1) });
    await mw(req, res, vi.fn());
    const meter = openSse(res, { tab: requireTab(req), perUnit: '0.01' });
    await meter.charge(); meter.send('a');
    await settle();
    expect(world.fake.calls.some((c) => c.method === 'readTabBill')).toBe(true);
    expect((await ledger.get(world.tab))?.lastCrystallizedCumulativeAtomic).toBe('10000');
    expect(world.fake.calls.filter((c) => c.method === 'prepareBillTab')).toHaveLength(1);
  });

  it('resume: the billed frontier seeds delivered, so billed service is not budget again', async () => {
    const world = sellerWorld({ frontier: { price: 30_000n, sequenceNumber: 3 } });
    const ledger = new InMemoryChannelLedger();
    const { req, res } = fakeReqRes({ 'x-tab-voucher': await world.header(40_000, 4) });
    await world.middleware({ ledger })(req, res, vi.fn());
    const tab = requireTab(req);
    expect(tab.deliveredCumulative()).toBe('0.03');
    const meter = openSse(res, { tab, perUnit: '0.01' });
    await meter.charge();
    await expect(meter.charge()).rejects.toThrow(/cumulative_exceeds_cap/);
    expect((await ledger.get(world.tab))?.lastCrystallizedCumulativeAtomic).toBe('30000');
  });

  it('close request: sends the final bill and answers with it instead of running the route', async () => {
    const world = sellerWorld();
    const ledger = new InMemoryChannelLedger();
    const middleware = world.middleware({ ledger });
    const first = fakeReqRes({ 'x-tab-voucher': await world.header(25_000, 1) });
    await middleware(first.req, first.res, vi.fn());
    first.res.emit('close');
    await settle();

    const close = fakeReqRes({
      'x-tab-voucher': await world.header(25_000, 1),
      [TAB_CLOSE_HEADER]: TAB_CLOSE_REQUEST,
    });
    const next = vi.fn();
    await middleware(close.req, close.res, next);
    expect(next).not.toHaveBeenCalled();
    expect(close.res.statusCode).toBe(200);
    expect(close.res.body).toEqual({ closed: true, settleTx: expect.stringMatching(/^sig-final-bill-/), settledAmountAtomic: '25000' });
    const state = world.fake.tabs.get(world.tab)!;
    expect(state.finalBilled).toBe(true);
    expect(state.frontier.price).toBe(25_000n);
  });

  it('once the final-billed Tab is settled, sends the closes; the seller\'s fee payer pays only the fee', async () => {
    const world = sellerWorld({ kit: { settleOnFinalBill: true } });
    const middleware = world.middleware();
    const close = fakeReqRes({ 'x-tab-voucher': await world.header(25_000, 1), [TAB_CLOSE_HEADER]: TAB_CLOSE_REQUEST });
    await middleware(close.req, close.res, vi.fn());
    expect(close.res.statusCode).toBe(200);
    await settle();
    expect(world.fake.sent.map((t) => t.purpose)).toEqual(['final-bill', 'close-tab']);
    const closeCall = world.fake.calls.find((c) => c.method === 'prepareCloseTab')!.input as any;
    expect(closeCall).toEqual({ tab: world.tab }); // no payer: the closes create nothing
    expect(world.fake.feePayers.find((f) => f.purpose === 'close-tab')!.feePayer).toBe(world.feePayer);
    expect(world.fake.tabs.has(world.tab)).toBe(false); // deposits back to their recorded payers, Tab gone
  });

  it('a failure sending the closes never fails the close request it rides behind', async () => {
    const world = sellerWorld({ kit: { settleOnFinalBill: true, failCloses: true } });
    const close = fakeReqRes({ 'x-tab-voucher': await world.header(25_000, 1), [TAB_CLOSE_HEADER]: TAB_CLOSE_REQUEST });
    await world.middleware()(close.req, close.res, vi.fn());
    await settle();
    expect(close.res.statusCode).toBe(200);
    expect(close.res.body.closed).toBe(true);
    expect(world.fake.calls.some((c) => c.method === 'prepareCloseTab')).toBe(true);
    expect(world.fake.tabs.get(world.tab)!.finalBilled).toBe(true);
  });

  it('an ended Tab that is not settled yet gets no closes; once settled, it gets them when next seen', async () => {
    const world = sellerWorld();
    const middleware = world.middleware();
    const close = fakeReqRes({ 'x-tab-voucher': await world.header(25_000, 1), [TAB_CLOSE_HEADER]: TAB_CLOSE_REQUEST });
    await middleware(close.req, close.res, vi.fn());
    await settle();
    expect(world.fake.sent.map((t) => t.purpose)).toEqual(['final-bill']);
    expect(world.fake.calls.some((c) => c.method === 'prepareCloseTab')).toBe(false); // final-billed is not settled
    world.fake.tabs.get(world.tab)!.settled = true; // collected elsewhere, nothing owed
    const late = fakeReqRes({ 'x-tab-voucher': await world.header(26_000, 2) });
    await middleware(late.req, late.res, vi.fn());
    await settle();
    expect(late.res.statusCode).toBe(402); // the Tab is closed to new vouchers
    expect(world.fake.sent.map((t) => t.purpose)).toEqual(['final-bill', 'close-tab']);
  });

  it('a close request with nothing unbilled sends no bill and answers nothing_to_bill with the expiry', async () => {
    const world = sellerWorld({ frontier: { price: 25_000n, sequenceNumber: 1 } });
    // The buyer's last voucher is exactly what the Tab already billed.
    const state = world.fake.tabs.get(world.tab)!;
    const { fromKitVoucher } = await import('../../account-tabs');
    const last = fromKitVoucher({
      payload: { channelId: world.tab, cumulativeAmount: 25_000n, sequenceNumber: 1n, quantities: [25_000n], notAfter: 0n, reference: new Uint8Array(32) },
      voucherKey: world.buyer.address,
      signature: new Uint8Array(64),
    });
    const close = fakeReqRes({ 'x-tab-voucher': voucherToHeader(last), [TAB_CLOSE_HEADER]: TAB_CLOSE_REQUEST });
    const next = vi.fn();
    await world.middleware()(close.req, close.res, next);
    expect(next).not.toHaveBeenCalled();
    expect(close.res.statusCode).toBe(200);
    expect(close.res.body).toMatchObject({
      closed: false,
      reason: 'nothing_to_bill',
      endsAt: new Date(Number(state.expiresAt) * 1000).toISOString(),
      endSendableAt: new Date(Number(state.endSendableAt) * 1000).toISOString(),
    });
    expect(world.fake.calls.some((c) => c.method === 'prepareBillTab')).toBe(false); // the program would refuse it
    expect(world.fake.sent).toHaveLength(0);
    expect(world.fake.tabs.get(world.tab)!.finalBilled).toBe(false);
  });

  it('a final bill goes out only with a voucher past the frontier', async () => {
    const world = sellerWorld({ frontier: { price: 25_000n, sequenceNumber: 1 } });
    const close = fakeReqRes({ 'x-tab-voucher': await world.header(30_000, 2), [TAB_CLOSE_HEADER]: TAB_CLOSE_REQUEST });
    await world.middleware()(close.req, close.res, vi.fn());
    expect(close.res.body).toMatchObject({ closed: true, settledAmountAtomic: '30000' });
    const bill = world.fake.calls.find((c) => c.method === 'prepareBillTab')!.input as any;
    expect(bill.finalBill).toBe(true);
    expect(bill.voucher.payload.cumulativeAmount).toBe(30_000n);
  });

  it('lockCadence.onClose off: a buyer\'s close request is still answered with the final bill', async () => {
    const world = sellerWorld();
    const close = fakeReqRes({ 'x-tab-voucher': await world.header(25_000, 1), [TAB_CLOSE_HEADER]: TAB_CLOSE_REQUEST });
    await world.middleware({ lockCadence: { onClose: false } })(close.req, close.res, vi.fn());
    expect(close.res.statusCode).toBe(200);
    expect(close.res.body.closed).toBe(true);
    expect(world.fake.sent).toEqual([{ purpose: 'final-bill', kinds: ['final-bill'] }]);
    expect(world.fake.tabs.get(world.tab)!.finalBilled).toBe(true);
  });

  it('a response end bills what the threshold says is due, without ending the Tab', async () => {
    const world = sellerWorld();
    const ledger = new InMemoryChannelLedger();
    const middleware = world.middleware({ ledger, lockCadence: { thresholdAtomic: '20000' } });
    const { req, res } = fakeReqRes({ 'x-tab-voucher': await world.header(50_000, 1) });
    await middleware(req, res, vi.fn());
    // The delivery-time bill fails, so the response end is what bills.
    const real = world.fake.kit.prepareBillTab;
    let failNext = true;
    world.fake.kit.prepareBillTab = async (rpc, input) => {
      if (failNext) { failNext = false; throw new Error('rpc unavailable'); }
      return real(rpc, input);
    };
    const meter = openSse(res, { tab: requireTab(req), perUnit: '0.01' });
    await meter.charge(); meter.send('a');
    await meter.charge(); meter.send('b'); // 0.02 delivered: the threshold bill is attempted and fails
    await settle();
    expect(world.fake.sent).toHaveLength(0);
    await meter.end();
    res.emit('finish');
    await settle();
    expect(world.fake.sent).toEqual([{ purpose: 'bill-tab', kinds: ['bill'] }]);
    const state = world.fake.tabs.get(world.tab)!;
    expect(state.frontier.price).toBe(50_000n);
    expect(state.finalBilled).toBe(false); // never a Tab-ending bill
    expect(state.isOpen).toBe(true);
    expect((await ledger.get(world.tab))?.lastCrystallizedCumulativeAtomic).toBe('50000');
  });

  describe('close request with a kit that exports prepareEndTabBySeller (ruling 8)', () => {
    const closeWith = async (world: ReturnType<typeof sellerWorld>, headers: Record<string, string>) => {
      const close = fakeReqRes({ ...headers, [TAB_CLOSE_HEADER]: TAB_CLOSE_REQUEST });
      const next = vi.fn();
      await world.middleware()(close.req, close.res, next);
      expect(next).not.toHaveBeenCalled();
      await settle();
      return close.res;
    };

    it('a forward voucher: bills it first (not final), then ends the Tab', async () => {
      const world = sellerWorld({ kit: { sellerEnd: true } });
      const res = await closeWith(world, { 'x-tab-voucher': await world.header(25_000, 1) });
      expect(world.fake.sent).toEqual([
        { purpose: 'seller-end', kinds: ['bill'] },
        { purpose: 'seller-end', kinds: ['seller-end'] },
      ]);
      expect(res.statusCode).toBe(200);
      expect(res.body).toEqual({ closed: true, settleTx: expect.stringMatching(/^sig-seller-end-/), settledAmountAtomic: '25000' });
      const input = world.fake.calls.find((c) => c.method === 'prepareEndTabBySeller')!.input as any;
      expect(input.by).toEqual({ billingKey: world.billingKey });
      expect(input.payer).toBe(world.feePayer);
      expect(input.voucher.payload.cumulativeAmount).toBe(25_000n); // the kit's bigint voucher
      const state = world.fake.tabs.get(world.tab)!;
      expect(state.isOpen).toBe(false);
      expect(state.finalBilled).toBe(false); // ended by the seller, not by a final bill
      expect(state.frontier.price).toBe(25_000n);
      expect(world.fake.calls.some((c) => c.method === 'prepareBillTab')).toBe(false);
    });

    it('nothing unbilled: just the end, and the close still succeeds', async () => {
      const world = sellerWorld({ kit: { sellerEnd: true }, frontier: { price: 25_000n, sequenceNumber: 1 } });
      const { fromKitVoucher } = await import('../../account-tabs');
      const atFrontier = fromKitVoucher({
        payload: { channelId: world.tab, cumulativeAmount: 25_000n, sequenceNumber: 1n, quantities: [25_000n], notAfter: 0n, reference: new Uint8Array(32) },
        voucherKey: world.buyer.address,
        signature: new Uint8Array(64),
      });
      const res = await closeWith(world, { 'x-tab-voucher': voucherToHeader(atFrontier) });
      expect(world.fake.sent).toEqual([{ purpose: 'seller-end', kinds: ['seller-end'] }]);
      expect(res.body).toEqual({ closed: true, settleTx: expect.stringMatching(/^sig-seller-end-/), settledAmountAtomic: '25000' });
      const input = world.fake.calls.find((c) => c.method === 'prepareEndTabBySeller')!.input as any;
      expect(input.voucher).toBeUndefined(); // nothing past the frontier to bill
    });

    it('\'ended\': nothing to send; the close answers closed with no transaction', async () => {
      const world = sellerWorld({ kit: { sellerEnd: true } });
      world.fake.sellerEnded.add(world.tab);
      const res = await closeWith(world, { 'x-tab-voucher': await world.header(25_000, 1) });
      expect(world.fake.sent).toHaveLength(0);
      expect(res.body).toEqual({ closed: true, settleTx: '', settledAmountAtomic: '0' });
    });

    it('ruling 9: a close request signed by the Tab operator ends an unused Tab', async () => {
      const world = sellerWorld({ kit: { sellerEnd: true, closeRequests: true } });
      const res = await closeWith(world, signedClose(world.tab, world.buyer));
      expect(res.body).toMatchObject({ closed: true, settledAmountAtomic: '0' });
      expect(world.fake.sent).toEqual([{ purpose: 'seller-end', kinds: ['seller-end'] }]);
      const verify = world.fake.calls.find((c) => c.method === 'verifyTabCloseRequest')!.input as any;
      expect(verify.network).toBe(CAIP2); // the CAIP-2 string the payment names
      // Verified before the seller's end was prepared.
      const order = world.fake.calls.map((c) => c.method);
      expect(order.indexOf('verifyTabCloseRequest')).toBeLessThan(order.indexOf('prepareEndTabBySeller'));
    });

    it('a voucherless close request without a signature: 401 close_signature_invalid, nothing ends', async () => {
      const world = sellerWorld({ kit: { sellerEnd: true, closeRequests: true } });
      const res = await closeWith(world, { 'x-tab-channel': world.tab });
      expect(res.statusCode).toBe(401);
      expect(res.body.error).toBe('close_signature_invalid');
      expect(world.fake.calls.some((c) => c.method === 'prepareEndTabBySeller')).toBe(false);
      expect(world.fake.tabs.get(world.tab)!.isOpen).toBe(true);
    });

    it('an invalid signature: 401 close_signature_invalid with the kit\'s code', async () => {
      const world = sellerWorld({ kit: { sellerEnd: true, closeRequests: true } });
      const res = await closeWith(world, {
        'x-tab-channel': world.tab,
        'x-tab-close-signature': Buffer.from(new Uint8Array(64).fill(7)).toString('base64'),
      });
      expect(res.statusCode).toBe(401);
      expect(res.body).toMatchObject({ error: 'close_signature_invalid', code: 'TAB_CLOSE_REQUEST_SIGNATURE' });
      expect(world.fake.sent).toHaveLength(0);
    });

    it('a signature over another network: 401, the request cannot be replayed across networks', async () => {
      const world = sellerWorld({ kit: { sellerEnd: true, closeRequests: true } });
      const res = await closeWith(world, signedClose(world.tab, world.buyer, 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1'));
      expect(res.statusCode).toBe(401);
      expect(res.body.error).toBe('close_signature_invalid');
      expect(world.fake.sent).toHaveLength(0);
    });

    it('a meter-counted Tab: the voucher key\'s signature is refused, the operator\'s is accepted', async () => {
      const operator = fakeSigner();
      const world = sellerWorld({ kit: { sellerEnd: true, closeRequests: true }, operator });
      expect(world.fake.tabs.get(world.tab)!.operator).not.toBe(world.fake.tabs.get(world.tab)!.voucherKey);
      const byVoucherKey = await closeWith(world, signedClose(world.tab, world.buyer));
      expect(byVoucherKey.statusCode).toBe(401);
      expect(world.fake.tabs.get(world.tab)!.isOpen).toBe(true);
      const byOperator = await closeWith(world, signedClose(world.tab, operator));
      expect(byOperator.statusCode).toBe(200);
      expect(byOperator.body.closed).toBe(true);
      expect(world.fake.tabs.get(world.tab)!.isOpen).toBe(false);
    });

    it('a kit that can end a Tab but not verify a close request refuses: 501, nothing ends', async () => {
      const world = sellerWorld({ kit: { sellerEnd: true } });
      const res = await closeWith(world, signedClose(world.tab, world.buyer));
      expect(res.statusCode).toBe(501);
      expect(res.body.error).toBe('close_signature_unverifiable');
      expect(world.fake.sent).toHaveLength(0);
    });

    it('a used Tab, even with a valid signature: 409 voucher_required (the signed voucher is the close)', async () => {
      const world = sellerWorld({ kit: { sellerEnd: true, closeRequests: true }, frontier: { price: 5_000n, sequenceNumber: 1 } });
      const res = await closeWith(world, signedClose(world.tab, world.buyer));
      expect(res.statusCode).toBe(409);
      expect(res.body.error).toBe('voucher_required');
      expect(world.fake.sent).toHaveLength(0);
    });

    it.each(['TAB_NOT_RUNNING_TAB', 'TAB_NOT_THIS_SELLER', 'TAB_BILLING_KEY_REQUIRED'] as const)(
      'the kit\'s %s refusal surfaces plainly as 502 seller_end_refused with its code',
      async (code) => {
        const world = sellerWorld({ kit: { sellerEnd: { refuse: code } } });
        const res = await closeWith(world, { 'x-tab-voucher': await world.header(25_000, 1) });
        expect(res.statusCode).toBe(502);
        expect(res.body).toMatchObject({ error: 'seller_end_refused', code });
        expect(res.body.detail).toContain(code);
        expect(world.fake.sent).toHaveLength(0);
      },
    );

    it('a send that fails after the end landed is settled by preparing again (\'ended\')', async () => {
      const world = sellerWorld({ kit: { sellerEnd: true, closeRequests: true } });
      world.fake.sendRefusals.push({ code: 'TAB_SEND_EXPIRED', landed: true });
      const res = await closeWith(world, signedClose(world.tab, world.buyer));
      expect(res.statusCode).toBe(200);
      expect(res.body).toMatchObject({ closed: true, settleTx: '' });
      expect(world.fake.calls.filter((c) => c.method === 'prepareEndTabBySeller')).toHaveLength(2);
    });

    it('a send that fails without landing answers 502 seller_end_failed with the code', async () => {
      const world = sellerWorld({ kit: { sellerEnd: true, closeRequests: true } });
      world.fake.sendRefusals.push({ code: 'TAB_SEND_REFUSED', landed: false });
      const res = await closeWith(world, signedClose(world.tab, world.buyer));
      expect(res.statusCode).toBe(502);
      expect(res.body).toMatchObject({ error: 'seller_end_failed', code: 'TAB_SEND_REFUSED' });
      expect(world.fake.tabs.get(world.tab)!.isOpen).toBe(true);
    });
  });

  describe('close request with today\'s kit (no prepareEndTabBySeller)', () => {
    it('a buyer that signed nothing gets nothing_to_bill: the Tab ends at expiry', async () => {
      const world = sellerWorld();
      const close = fakeReqRes({ ...signedClose(world.tab, world.buyer), [TAB_CLOSE_HEADER]: TAB_CLOSE_REQUEST });
      await world.middleware()(close.req, close.res, vi.fn());
      expect(close.res.statusCode).toBe(200);
      expect(close.res.body).toMatchObject({ closed: false, reason: 'nothing_to_bill' });
      expect(world.fake.sent).toHaveLength(0);
    });
  });

  it('without @dexterai/account installed, a voucher request fails with the typed error naming the package', async () => {
    const world = sellerWorld();
    const header = await world.header(10_000, 1);
    setAccountTabsKitForTests(null); // back to the real (absent) module
    const { req, res } = fakeReqRes({ 'x-tab-voucher': header });
    const next = vi.fn();
    await world.middleware()(req, res, next);
    expect(next).toHaveBeenCalledTimes(1);
    const error = next.mock.calls[0][0];
    expect(error).toBeInstanceOf(AccountTabsUnavailableError);
    expect(error.message).toContain('@dexterai/account/tabs');
  });
});
