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
  isAmountOnlyPriceList,
  loadAccountTabs,
  setAccountTabsKitForTests,
} from '../account-tabs';
import { deserializeSignedVoucher } from '../voucher-codec';
import {
  AMOUNT_ONLY_METER_ID,
  amountOnlyMeters,
  createFakeKit,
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

  it('recognizes only the amount-only price list (the kit\'s fixed meter id at 1/1)', () => {
    const kit = { AMOUNT_ONLY_METER_ID };
    expect(isAmountOnlyPriceList(kit, amountOnlyMeters())).toBe(true);
    expect(isAmountOnlyPriceList(kit, [{ ...amountOnlyMeters()[0], priceNumerator: 2n }])).toBe(false);
    expect(isAmountOnlyPriceList(kit, [{ ...amountOnlyMeters()[0], id: new Uint8Array(16) }])).toBe(false);
    expect(isAmountOnlyPriceList(kit, [...amountOnlyMeters(), ...amountOnlyMeters()])).toBe(false);
  });
});

describe('openTab', () => {
  it('pays from the buyer\'s own cash by default and lands one commit', async () => {
    const opts = options();
    const tab = await openTab(opts);
    const commit = fake.calls.find((c) => c.method === 'prepareOpenTab')!.input as any;
    expect(commit.funding).toBe('own');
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
    expect((error as Error).message).not.toMatch(/facility|lender/i);
    expect(fake.sent).toHaveLength(0);
  });

  it('refuses an offer that is not this seller\'s, is paused, or is not amount-only, before anything is prepared', async () => {
    const other = fake.addOffer(randomAddress());
    await expect(openTab(options({ offer: other }))).rejects.toMatchObject({ reason: 'wrong_seller' });
    const paused = fake.addOffer(seller, amountOnlyMeters(), true);
    await expect(openTab(options({ offer: paused }))).rejects.toMatchObject({ reason: 'paused' });
    const perRequest = fake.addOffer(seller, [{ id: new Uint8Array(16).fill(5), priceNumerator: 10n, priceDenominator: 1n, maxQuantity: 100n }]);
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
    expect(Buffer.from(second.voucherKey)).toEqual(Buffer.from((opts.account.operatorKey as ReturnType<typeof fakeSigner>).publicKey));
    // The seller's verifier accepts it against the Tab on chain.
    const state = await fake.kit.readTab({}, tab.channelId);
    expect(fake.kit.verifyTabVoucher(state, second, first)).toMatchObject({ cumulativeAmount: 10_000n });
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
    fake.kit.signTabVoucher = async (input) => real({ ...input, cumulativeAmount: input.cumulativeAmount + 1n });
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
    expect(result).toEqual({ settledAmount: '0.007', settleTx: 'sig-final', endedBy: 'seller-final-bill' });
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
    expect((error as Error).message).toMatch(/ends at its expiry/);
    expect(tab.state.isOpen).toBe(true);
  });

  it('with nothing signed there is nothing to bill: deferred to expiry, not a buyer-side close', async () => {
    const tab = await openTab(options());
    await expect(tab.close()).rejects.toBeInstanceOf(TabCloseDeferredError);
    expect(fake.calls.some((c) => c.method === 'prepareEndTab')).toBe(false);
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
