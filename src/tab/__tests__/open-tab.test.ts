/**
 * The buyer's Tab on the Dexter Account, over the in-memory kit fake:
 * openTab (funding, needs-setup, offer checks), signNextVoucher accounting,
 * the voucher header, and close().
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { openTab, voucherToHeader, TAB_CLOSE_HEADER, TAB_CLOSE_REQUEST, type TabImpl } from '../tab';
import {
  TabCloseDeferredError,
  TabLimitExceededError,
  TabNeedsSetupError,
  TabOfferNotUsableError,
  type OpenTabOptions,
} from '../types';
import {
  AccountTabsUnavailableError,
  addressBytes,
  fromKitVoucher,
  loadAccountTabs,
  setAccountTabsKitForTests,
  toKitVoucher,
} from '../account-tabs';
import { deserializeSignedVoucher } from '../voucher-codec';
import {
  TAB_AMOUNT_METER_ID,
  createFakeKit,
  fakeNumbers,
  fakeSigner,
  randomAddress,
  uninstallFakeKit,
  type FakeKit,
} from './fake-account-tabs';

let fake: FakeKit;
let seller: string;
let offer: string;

beforeEach(() => {
  fake = createFakeKit();
  fake.install();
  seller = randomAddress();
  offer = fake.addOffer(seller);
});
afterEach(() => {
  uninstallFakeKit();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function options(overrides: Partial<OpenTabOptions> = {}): OpenTabOptions {
  return {
    account: { principal: randomAddress(), operator: randomAddress(), mandate: randomAddress(), operatorKey: fakeSigner() },
    rpc: {},
    send: fake.send,
    numbers: fakeNumbers(),
    network: 'solana:mainnet',
    seller,
    offer,
    perUnitCap: '0.01',
    totalCap: '0.05',
    ...overrides,
  };
}

describe('loading @dexterai/account/tabs', () => {
  it('without the kit installed, fails with a typed error naming the package', async () => {
    setAccountTabsKitForTests(null);
    const error = await loadAccountTabs().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AccountTabsUnavailableError);
    expect((error as AccountTabsUnavailableError).code).toBe('account_tabs_unavailable');
    expect((error as Error).message).toContain('@dexterai/account/tabs');
    await expect(openTab(options())).rejects.toBeInstanceOf(AccountTabsUnavailableError);
  });

  it('names the amount meter as ruled: 32 bytes, DEXTER:TAB-AMOUNT:1 zero-padded', () => {
    expect(TAB_AMOUNT_METER_ID).toHaveLength(32);
    expect(Buffer.from(TAB_AMOUNT_METER_ID).toString('latin1')).toBe('DEXTER:TAB-AMOUNT:1'.padEnd(32, '\0'));
  });

  it('converts once between the kit\'s bigint voucher and the x402 wire voucher', async () => {
    const tab = await openTab(options());
    const wire = await tab.signNextVoucher('4000');
    const kitForm = toKitVoucher(wire);
    expect(kitForm.payload).toMatchObject({ cumulativeAmount: 4000n, sequenceNumber: 1n, quantities: [4000n], notAfter: 0n });
    expect(kitForm.payload.reference).toHaveLength(32);
    expect(kitForm.voucherKey).toBe(wire.voucherKey);
    expect(fromKitVoucher(kitForm)).toEqual(wire);
    expect(addressBytes(wire.voucherKey)).toHaveLength(32);
  });
});

describe('openTab', () => {
  it('pays from the buyer\'s own cash by default and lands one commit', async () => {
    const opts = options();
    const tab = await openTab(opts);
    const commit = fake.calls.find((c) => c.method === 'prepareOpenTab')!.input as any;
    expect(commit.funding).toBe('own');
    expect(commit.numbers).toBe(opts.numbers); // the caller's durable store, never a default
    expect(commit.offer).toBe(offer);
    expect(commit.cap).toBe(50_000n);
    expect(commit.principal).toBe(opts.account.principal);
    expect(commit.actor).toBe(opts.account.operator);
    expect(commit.mandate).toBe(opts.account.mandate);
    expect(commit.operatorKey).toBe(opts.account.operatorKey);
    expect(commit.payer).toBe(opts.account.operatorKey); // feePayer defaults to the operator key
    expect(fake.sent).toEqual([{ purpose: 'open-tab', kinds: ['open'] }]);
    expect(fake.tabs.has(tab.channelId)).toBe(true);
    expect(tab.counterparty).toBe(seller);
    expect(tab.voucherVersion).toBe(1);
    expect(tab.state).toMatchObject({ isOpen: true, spent: '0', remaining: '0.05' });
    expect(tab.state.expiresInSec).toBeGreaterThan(3500);
  });

  it('requires a durable order-number store and never defaults one', async () => {
    const opts = options();
    delete (opts as Partial<OpenTabOptions>).numbers;
    await expect(openTab(opts)).rejects.toThrow(/durable order-number store/);
    expect(fake.calls).toHaveLength(0);
  });

  it('send is required: without it, openTab refuses before any kit call and names createTabSender', async () => {
    const opts = options();
    delete (opts as Partial<OpenTabOptions>).send;
    const error = await openTab(opts).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TypeError);
    expect((error as Error).message).toContain('send: createTabSender({ rpc, feePayer }) from @dexterai/account/tabs');
    expect(fake.calls).toHaveLength(0);
    expect(fake.sent).toHaveLength(0);
  });

  it('lands the commit with the caller\'s ready sender, called with only { instructions, purpose }', async () => {
    const calls: unknown[] = [];
    const opts = options({ send: async (transaction) => { calls.push(transaction); return fake.send(transaction); } });
    await openTab(opts);
    expect(calls).toHaveLength(1);
    expect(Object.keys(calls[0] as object).sort()).toEqual(['instructions', 'purpose']);
    expect((calls[0] as { purpose: string }).purpose).toBe('open-tab');
  });

  it('passes an explicit lender through as the other funding case', async () => {
    const lender = { terms: 'standing' };
    await openTab(options({ funding: { lender } }));
    const commit = fake.calls.find((c) => c.method === 'prepareOpenTab')!.input as any;
    expect(commit.funding).toEqual({ lender });
  });

  it('a missing own line is a typed needs-setup answer, never a facility error, and nothing is sent', async () => {
    uninstallFakeKit();
    fake = createFakeKit({ needsSetup: true });
    fake.install();
    offer = fake.addOffer(seller);
    const error = await openTab(options()).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TabNeedsSetupError);
    expect((error as TabNeedsSetupError).code).toBe('tab_needs_setup');
    expect((error as TabNeedsSetupError).setup.status).toBe('needs-setup');
    expect((error as TabNeedsSetupError).setup.steps).toHaveLength(1);
    expect((error as TabNeedsSetupError).steps[0].statement).toBe('Open your own spending line in the Dexter app');
    // A person can act on the message: it says what to do and that nothing was charged.
    expect((error as Error).message).toContain('1. Open your own spending line in the Dexter app');
    expect((error as Error).message).toMatch(/then open the Tab again/);
    expect((error as Error).message).toMatch(/Nothing was charged or sent/);
    expect((error as Error).message).not.toMatch(/facility|lender/i);
    expect(fake.sent).toHaveLength(0);
  });

  it('refuses an offer that is not this seller\'s, is paused, or is not amount-only, before anything is prepared', async () => {
    const other = fake.addOffer(randomAddress());
    await expect(openTab(options({ offer: other }))).rejects.toMatchObject({ reason: 'wrong_seller' });
    const paused = fake.addOffer(seller, undefined, true);
    await expect(openTab(options({ offer: paused }))).rejects.toMatchObject({ reason: 'paused' });
    // isAmountOnlyTab compares the tariff hash; any other list is refused.
    const perRequest = fake.addOffer(seller, new Uint8Array(32).fill(7));
    const error = await openTab(options({ offer: perRequest })).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TabOfferNotUsableError);
    expect((error as TabOfferNotUsableError).reason).toBe('not_amount_only');
    expect(fake.calls.some((c) => c.method === 'prepareOpenTab')).toBe(false);
  });

  it('refuses a non-mainnet network and bad caps before any kit call', async () => {
    await expect(openTab(options({ network: 'solana:devnet' }))).rejects.toThrow(/not yet supported/);
    await expect(openTab(options({ totalCap: '0.001' }))).rejects.toThrow(/totalCap must be >= perUnitCap/);
    expect(fake.calls).toHaveLength(0);
  });
});

describe('signNextVoucher', () => {
  it('signs amount-only tallies: quantities = [cumulativeAmount], sequence counts up', async () => {
    const opts = options();
    const tab = await openTab(opts);
    const first = await tab.signNextVoucher('4000');
    const second = await tab.signNextVoucher('6000');
    expect(first.payload).toMatchObject({ channelId: tab.channelId, cumulativeAmount: '4000', sequenceNumber: 1, quantities: ['4000'] });
    expect(second.payload).toMatchObject({ cumulativeAmount: '10000', sequenceNumber: 2, quantities: ['10000'] });
    // Signed by the operator key: the same key on every Tab that operator opens.
    expect(second.voucherKey).toBe(opts.account.operatorKey.address);
    // The seller's verifier accepts it against the Tab on chain.
    const state = (await fake.kit.readTab({}, tab.channelId))!;
    await expect(fake.kit.verifyTabVoucher(state, toKitVoucher(second), toKitVoucher(first))).resolves
      .toMatchObject({ cumulativeAmount: 10_000n });
    expect(tab.state.spent).toBe('0.01');
  });

  it('refuses past perUnitCap and the cap without signing or moving the counters', async () => {
    const tab = await openTab(options());
    await expect(tab.signNextVoucher('10001')).rejects.toMatchObject({ reason: 'per_unit_cap' });
    for (let i = 0; i < 5; i += 1) await tab.signNextVoucher('10000');
    const error = await tab.signNextVoucher('1').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TabLimitExceededError);
    expect((error as TabLimitExceededError).reason).toBe('total_cap');
    expect(tab.state.spent).toBe('0.05');
    expect(fake.calls.filter((c) => c.method === 'signTabVoucher')).toHaveLength(5);
  });

  it('refuses a voucher the kit returns for a different amount (accounting identity)', async () => {
    const tab = await openTab(options());
    const real = fake.kit.signTabVoucher;
    fake.kit.signTabVoucher = async (input) => real({ ...input, cumulativeAmount: input.cumulativeAmount! + 1n });
    await expect(tab.signNextVoucher('1000')).rejects.toThrow('tab_signer_returned_unexpected_voucher');
    expect(tab.state.spent).toBe('0');
  });

  it('rolls back an honestly refused voucher (internal), restoring the counters', async () => {
    const tab = (await openTab(options())) as unknown as TabImpl;
    const v1 = await tab.signNextVoucher('1000');
    const v2 = await tab.signNextVoucher('1000');
    expect(tab.rollbackVoucher(v2)).toBe(true);
    expect(tab.state.spent).toBe('0.001');
    const again = await tab.signNextVoucher('1000');
    expect(again.payload.sequenceNumber).toBe(2);
    expect(tab.rollbackVoucher(v1)).toBe(false); // not the last voucher
  });

  it('voucherToHeader round-trips through the shared codec with the new field names', async () => {
    const tab = await openTab(options());
    const voucher = await tab.signNextVoucher('2500');
    const json = JSON.parse(Buffer.from(voucherToHeader(voucher), 'base64').toString('utf8'));
    expect(Object.keys(json).sort()).toEqual(['payload', 'signature', 'voucherKey']);
    expect(json.sessionPublicKey).toBeUndefined();
    expect(json.sessionRegistration).toBeUndefined();
    const back = deserializeSignedVoucher(json);
    expect(back.payload).toEqual(voucher.payload);
    expect(Buffer.from(back.signature)).toEqual(Buffer.from(voucher.signature));
  });
});

describe('close()', () => {
  it('asks the seller over HTTP for its final bill and returns the result', async () => {
    const tab = await openTab(options({ closeUrl: 'https://seller.example/paid' }));
    const voucher = await tab.signNextVoucher('7000');
    const requests: { url: string; headers: Headers; method?: string }[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      requests.push({ url, headers: new Headers(init?.headers), method: init?.method });
      return new Response(JSON.stringify({ closed: true, settleTx: 'sig-final', settledAmountAtomic: '7000' }), { status: 200 });
    }));
    const result = await tab.close();
    expect(requests).toHaveLength(1);
    expect(requests[0].url).toBe('https://seller.example/paid');
    expect(requests[0].method).toBe('POST');
    expect(requests[0].headers.get(TAB_CLOSE_HEADER)).toBe(TAB_CLOSE_REQUEST);
    expect(requests[0].headers.get('x-tab-voucher')).toBe(voucherToHeader(voucher));
    expect(result).toEqual({ settledAmount: '0.007', settleTx: 'sig-final', endedBy: 'seller-closed' });
    expect('sessionRevoked' in result).toBe(false);
    expect(tab.state.isOpen).toBe(false);
    // No on-chain step was taken by the buyer.
    expect(fake.sent.map((t) => t.purpose)).toEqual(['open-tab']);
  });

  it('defaults the close URL to the last URL the Tab streamed from', async () => {
    const tab = await openTab(options());
    const calls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      calls.push(url);
      if (calls.length === 1) return new Response('data: hi\n\nevent: end\ndata: {}\n\n', { status: 200 });
      return new Response(JSON.stringify({ closed: true, settleTx: 'sig-final', settledAmountAtomic: '10000' }), { status: 200 });
    }));
    for await (const _chunk of await tab.stream('https://seller.example/stream')) { /* drain */ }
    await tab.close();
    expect(calls).toEqual(['https://seller.example/stream', 'https://seller.example/stream']);
  });

  it('when the seller does not send its final bill: TabCloseDeferredError, the Tab stays open', async () => {
    const tab = await openTab(options({ closeUrl: 'https://seller.example/paid' }));
    await tab.signNextVoucher('1000');
    vi.stubGlobal('fetch', vi.fn(async () => new Response('down', { status: 502 })));
    const error = await tab.close().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TabCloseDeferredError);
    expect((error as TabCloseDeferredError).code).toBe('tab_close_deferred');
    // It says the cap stays held until expiry, and gives the time.
    const expiresAt = (error as TabCloseDeferredError).expiresAt;
    expect((error as Error).message).toContain(
      `Its cap stays held until the Tab expires at ${new Date(expiresAt * 1000).toISOString()}`,
    );
    expect(tab.state.isOpen).toBe(true);
  });

  it('when the seller answers nothing_to_bill, close() defers to expiry and says why', async () => {
    const tab = await openTab(options({ closeUrl: 'https://seller.example/paid' }));
    await tab.signNextVoucher('1000');
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      closed: false, reason: 'nothing_to_bill', endsAt: '2026-12-01T12:00:00.000Z',
    }), { status: 200 })));
    const error = await tab.close().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TabCloseDeferredError);
    expect((error as Error).message).toMatch(/nothing unbilled, so it sent no final bill/);
    expect((error as Error).message).toMatch(/Its cap stays held until the Tab expires at/);
    expect(tab.state.isOpen).toBe(true);
  });

  it('with no seller URL known, close() defers to expiry and takes no buyer-side step', async () => {
    const tab = await openTab(options());
    await expect(tab.close()).rejects.toBeInstanceOf(TabCloseDeferredError);
    expect(fake.calls.some((c) => c.method === 'prepareEndTab')).toBe(false);
  });

  it('nothing signed, seller with the seller\'s end: close() names the Tab, signs with the operator key, and succeeds', async () => {
    uninstallFakeKit();
    fake = createFakeKit({ closeRequests: true });
    fake.install();
    offer = fake.addOffer(seller);
    const opts = options({ closeUrl: 'https://seller.example/paid' });
    const tab = await openTab(opts);
    const requests: Headers[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      requests.push(new Headers(init?.headers));
      return new Response(JSON.stringify({ closed: true, settleTx: 'sig-seller-end', settledAmountAtomic: '0' }), { status: 200 });
    }));
    const result = await tab.close();
    expect(requests[0].get(TAB_CLOSE_HEADER)).toBe(TAB_CLOSE_REQUEST);
    expect(requests[0].get('x-tab-channel')).toBe(tab.channelId);
    expect(requests[0].get('x-tab-voucher')).toBeNull();
    // Ruling 9: the operator key signs (tag, CAIP-2 network, Tab address); the seller's kit verifies it.
    const signature = new Uint8Array(Buffer.from(requests[0].get('x-tab-close-signature')!, 'base64'));
    expect(signature).toHaveLength(64);
    const state = (await fake.kit.readTab({}, tab.channelId))!;
    await expect(fake.kit.verifyTabCloseRequest!(state, { network: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp', signature })).resolves.toBeUndefined();
    expect((fake.calls.find((c) => c.method === 'signTabCloseRequest')!.input as any).signer).toBe(opts.account.operatorKey);
    expect(result).toEqual({ settledAmount: '0', settleTx: 'sig-seller-end', endedBy: 'seller-closed' });
    expect(tab.state.isOpen).toBe(false);
  });

  it('nothing signed, a kit that cannot sign a close request: close() defers and says why, nothing sent', async () => {
    const tab = await openTab(options({ closeUrl: 'https://seller.example/paid' }));
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const error = await tab.close().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TabCloseDeferredError);
    expect((error as Error).message).toMatch(/cannot sign a close request yet/);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('nothing signed, seller on today\'s kit: nothing_to_bill defers to expiry and says why', async () => {
    uninstallFakeKit();
    fake = createFakeKit({ closeRequests: true });
    fake.install();
    offer = fake.addOffer(seller);
    const tab = await openTab(options({ closeUrl: 'https://seller.example/paid' }));
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ closed: false, reason: 'nothing_to_bill' }), { status: 200 })));
    const error = await tab.close().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TabCloseDeferredError);
    expect((error as Error).message).toMatch(/signed no voucher, and the seller cannot end it yet/);
    expect((error as Error).message).toMatch(/Its cap stays held until the Tab expires at/);
    expect(tab.state.isOpen).toBe(true);
  });

  it('a seller reporting the Tab already ended (no transaction) still closes the handle', async () => {
    const tab = await openTab(options({ closeUrl: 'https://seller.example/paid' }));
    await tab.signNextVoucher('2000');
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ closed: true, settleTx: '', settledAmountAtomic: '2000' }), { status: 200 })));
    const result = await tab.close();
    expect(result).toEqual({ settledAmount: '0.002', settleTx: '', endedBy: 'seller-closed' });
  });

  it('after expiry, ends the Tab on chain itself (prepareEndTab) and reports what was billed', async () => {
    const tab = await openTab(options({ sessionDuration: 60 }));
    await tab.signNextVoucher('3000');
    vi.useFakeTimers({ now: Date.now() + 61_000, toFake: ['Date'] });
    const result = await tab.close();
    expect(fake.calls.some((c) => c.method === 'prepareEndTab')).toBe(true);
    expect(fake.sent.map((t) => t.purpose)).toEqual(['open-tab', 'end-tab']);
    expect(result.endedBy).toBe('end-after-expiry');
    expect(result.settleTx).toMatch(/^sig-end-tab-/);
    expect(result.settledAmount).toBe('0'); // the seller never billed
    expect(fake.tabs.get(tab.channelId)!.isOpen).toBe(false);
  });
});
