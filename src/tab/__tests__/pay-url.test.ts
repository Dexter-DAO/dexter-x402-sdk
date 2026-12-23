// src/tab/__tests__/pay-url.test.ts
/**
 * payUrlWithTab — pay a URL through a tab with zero seller knowledge.
 * Covers: happy path, free URL, budget_exceeded (pre-chain), tab reuse,
 * post-open payment failure, the 402's offer and funding reaching the commit,
 * and no tab offered.
 */
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { payUrlWithTab } from '../pay-url';
import { openTab } from '../tab';
import type { Tab } from '../types';
import { createFakeKit, fakeNumbers, fakeSigner, randomAddress, uninstallFakeKit, type FakeKit } from './fake-account-tabs';

// ── Fixtures ──────────────────────────────────────────────────────────────────

const SELLER = 'GmaDrppjnZBxjBVgxiZJWFY7tXJVHTYUBVoBtmofpNNw';
const CAIP2 = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp';
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const URL = 'http://s/paid';

/** Encode a v2 payment-required header (resolve.test.ts idiom). */
function encode(obj: unknown): string {
  return Buffer.from(JSON.stringify(obj), 'utf8').toString('base64');
}

/** Build a 402 Response with a tab accept entry. */
function makeChallenge402(
  accepts: unknown[],
  resourceUrl = URL,
): Response {
  return new Response(JSON.stringify({ error: 'Payment required', accepts }), {
    status: 402,
    headers: {
      'payment-required': encode({ accepts, resource: { url: resourceUrl } }),
    },
  });
}

/** Standard tab accept (maxAmountRequired as string, used by resolveTabOffer). */
const tabAccept = {
  scheme: 'tab',
  network: CAIP2,
  maxAmountRequired: '10000',   // = $0.01 USDC (6 decimals)
  asset: USDC,
  payTo: SELLER,
  maxTimeoutSeconds: 60,
  extra: { offer: '' },
};

let fake: FakeKit;
let SELLER_OFFER: string;
let account: { principal: string; operator: string; mandate: string; operatorKey: ReturnType<typeof fakeSigner> };

beforeEach(() => {
  fake = createFakeKit();
  fake.install();
  SELLER_OFFER = fake.addOffer(SELLER);
  tabAccept.extra.offer = SELLER_OFFER;
  account = { principal: randomAddress(), operator: randomAddress(), mandate: randomAddress(), operatorKey: fakeSigner() };
});

const buyer = () => ({ account, rpc: {}, send: fake.send, numbers: fakeNumbers() });

/** Build an open tab for the tab-reuse test. */
async function buildOpenTab(): Promise<Tab> {
  return openTab({
    ...buyer(),
    network: 'solana:mainnet',
    seller: SELLER,
    offer: SELLER_OFFER,
    perUnitCap: '0.02',
    totalCap: '0.02',
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
  uninstallFakeKit();
});

// ── Tests ──────────────────────────────────────────────────────────────────────

describe('payUrlWithTab', () => {
  it('1. happy path — resolves offer, opens tab, pays with voucher header, returns tab', async () => {
    const voucherHeaders: string[] = [];

    // Scripted fetch sequence:
    //   (a) resolve probe → 402 challenge
    //   (b) payAndFetch probe → 402 challenge
    //   (c) request WITH x-tab-voucher → 200
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
        const headers = new Headers(init?.headers ?? undefined);

        // (c) voucher-carrying paid request
        const voucher = headers.get('X-Tab-Voucher') ?? headers.get('x-tab-voucher');
        if (voucher) {
          voucherHeaders.push(voucher);
          return new Response('paid!', { status: 200 });
        }

        // (a)/(c) probe → 402
        return makeChallenge402([tabAccept]);
      }),
    );

    const { result, tab } = await payUrlWithTab(
      URL,
      { method: 'GET' },
      {
        ...buyer(),
        perUnitCap: '0.02',
        totalCap: '0.02',
      },
    );

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('expected ok');
    expect(result.paid).toBe(true);

    expect(tab).not.toBeNull();
    expect(tab!.counterparty).toBe(SELLER);

    // A voucher-carrying request was made.
    expect(voucherHeaders).toHaveLength(1);
    // The voucher decodes correctly.
    const decoded = JSON.parse(
      Buffer.from(voucherHeaders[0], 'base64').toString('utf8'),
    );
    expect(decoded.payload).toMatchObject({
      channelId: tab!.channelId,
      cumulativeAmount: '10000',
      sequenceNumber: 1,
      quantities: ['10000'],
    });
    expect(decoded.voucherKey).toBe(account.operatorKey.address);
    expect(decoded.reservationReceipt).toBeUndefined();
    // One commit landed through the buyer's sender; no facilitator was called.
    expect(fake.sent).toEqual([{ purpose: 'open-tab', kinds: ['open'] }]);
  });

  it('2. free URL — 200 with no payment challenge returns paid:false, tab null', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('hello!', { status: 200 })),
    );

    const { result, tab } = await payUrlWithTab(
      URL,
      { method: 'GET' },
      {
        ...buyer(),
        perUnitCap: '0.02',
        totalCap: '0.02',
      },
    );

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('expected ok');
    expect(result.paid).toBe(false);
    expect(tab).toBeNull();

    // Response body is readable.
    if (result.paid === false) {
      expect(await result.response.text()).toBe('hello!');
    }
  });

  it('3. quote above perUnitCap refused BEFORE any chain action', async () => {
    // Challenge quotes 30000 atomic ($0.03); perUnitCap is $0.02 (20000 atomic)
    const bigAccept = { ...tabAccept, maxAmountRequired: '30000' };

    const fetchMock = vi.fn(async () => makeChallenge402([bigAccept]));
    vi.stubGlobal('fetch', fetchMock);

    const { result, tab } = await payUrlWithTab(
      URL,
      { method: 'GET' },
      {
        ...buyer(),
        perUnitCap: '0.02',   // 20000 atomic
        totalCap: '0.02',
      },
    );

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected failure');
    expect(result.reason).toBe('budget_exceeded');
    expect(tab).toBeNull();

    // CRITICAL: nothing was prepared or sent on chain.
    expect(fake.calls.some((c) => c.method === 'prepareOpenTab')).toBe(false);
    expect(fake.sent).toHaveLength(0);
    // Only the one resolve probe was sent.
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('4. tab reuse — existing open tab is reused; no second commit', async () => {
    // Seed: build a real open tab.
    const seededTab = await buildOpenTab();
    const tabs = new Map<string, Tab>();
    tabs.set(SELLER, seededTab);

    // Script for the second call (tab already seeded, no arm needed):
    //   (a) resolve probe → 402
    //   (b) payAndFetch probe → 402
    //   (c) voucher request → 200
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
        const headers = new Headers(init?.headers ?? undefined);

        const voucher = headers.get('X-Tab-Voucher') ?? headers.get('x-tab-voucher');
        if (voucher) {
          return new Response('paid!', { status: 200 });
        }

        return makeChallenge402([tabAccept]);
      }),
    );

    const { result, tab } = await payUrlWithTab(
      URL,
      { method: 'GET' },
      {
        ...buyer(),
        perUnitCap: '0.02',
        totalCap: '0.02',
        tabs,
      },
    );

    expect(result.ok).toBe(true);

    // The returned tab is the SAME object as the seeded one.
    expect(tab).toBe(seededTab);
    expect(fake.sent.filter((t) => t.purpose === 'open-tab')).toHaveLength(1);
  });

  it('6. payment fails AFTER the tab opened — tab is non-null so the caller can close it', async () => {
    // Script: resolve probe → 402, payAndFetch probe → 402,
    // then the voucher request → 500.
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
        const headers = new Headers(init?.headers ?? undefined);
        const voucher = headers.get('X-Tab-Voucher') ?? headers.get('x-tab-voucher');
        if (voucher) {
          return new Response('seller exploded', { status: 500 });
        }
        return makeChallenge402([tabAccept]);
      }),
    );

    const { result, tab } = await payUrlWithTab(
      URL,
      { method: 'GET' },
      {
        ...buyer(),
        perUnitCap: '0.02',
        totalCap: '0.02',
      },
    );

    expect(result.ok).toBe(false);
    // The recovery contract: the opened tab IS returned so the caller can
    // close() it (settle whatever streamed, free the freeze).
    expect(tab).not.toBeNull();
    expect(tab!.counterparty).toBe(SELLER);
    expect(tab!.state.isOpen).toBe(true);
  });

  it('7. the offer from the 402 and the funding choice reach the commit', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
        const headers = new Headers(init?.headers ?? undefined);
        if (headers.get('X-Tab-Voucher') ?? headers.get('x-tab-voucher')) {
          return new Response('paid!', { status: 200 });
        }
        return makeChallenge402([tabAccept]);
      }),
    );
    const lender = { line: 'acme-credit' };
    const { result } = await payUrlWithTab(URL, { method: 'GET' }, {
      ...buyer(),
      perUnitCap: '0.02',
      totalCap: '0.02',
      funding: { lender },
    });
    expect(result.ok).toBe(true);
    const commit = fake.calls.find((c) => c.method === 'prepareOpenTab')!.input as any;
    expect(commit.offer).toBe(SELLER_OFFER);
    expect(commit.funding).toEqual({ lender });
  });

  it('5. no tab offered — only exact scheme → reason no_payment_options, tab null', async () => {
    const exactAccept = {
      scheme: 'exact',
      network: CAIP2,
      maxAmountRequired: '10000',
      asset: USDC,
      payTo: SELLER,
      maxTimeoutSeconds: 60,
    };

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => makeChallenge402([exactAccept])),
    );

    const { result, tab } = await payUrlWithTab(
      URL,
      { method: 'GET' },
      {
        ...buyer(),
        perUnitCap: '0.02',
        totalCap: '0.02',
      },
    );

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected failure');
    expect(result.reason).toBe('no_payment_options');
    expect(tab).toBeNull();
  });
});
