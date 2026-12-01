// src/payment/__tests__/tab-negotiation.test.ts
/**
 * Buyer-side tab negotiation in the v2 strategy: when the caller holds an
 * open Tab for the offered counterparty, payAndFetch pays a `tab`-scheme
 * accepts entry by signing the next voucher and attaching X-Tab-Voucher
 * itself — no facilitator round-trip. Without a tab, the generic picker
 * must SKIP tab options (never submit a plain transfer against them).
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { v2Strategy } from '../v2-strategy';
import { openTab } from '../../tab/tab';
import type { Tab } from '../../tab/types';
import type { SignedVoucher } from '../../tab/types';
import {
  createFakeKit,
  fakeNumbers,
  fakeSigner,
  randomAddress,
  uninstallFakeKit,
} from '../../tab/__tests__/fake-account-tabs';

// ── Fixtures ───────────────────────────────────────────────────────────

/** Seller pubkey the tab accepts entry pays to (base58, SVM). */
const SELLER_PUBKEY = 'DhP2eR7XGwsCFUxiYxkLBpzkmuyU1Cn9CGUVNkpBu1g7';
/** A DIFFERENT pubkey, for the counterparty-mismatch case. */
const OTHER_PUBKEY = '7S3P4HxJpyyigGzodYwHtCxZyUQe9JiBMHyRWXArAaKv';

const TAB_ACCEPT = {
  scheme: 'tab',
  network: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
  amount: '5000',
  asset: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
  payTo: SELLER_PUBKEY,
  maxTimeoutSeconds: 60,
  extra: { transport: 'voucher-header' },
};

const EXACT_EVM_ACCEPT = {
  scheme: 'exact',
  network: 'eip155:8453',
  amount: '2000',
  asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
  payTo: '0x8a598A28a435Fe44D31854251b1c88d0781ea822',
  maxTimeoutSeconds: 300,
  extra: { name: 'USD Coin', version: '2' },
};

/** A v2 402: empty body, base64 PAYMENT-REQUIRED header (real wire shape). */
function make402(accepts: unknown[]): Response {
  const challenge = {
    x402Version: 2,
    error: 'Payment required',
    resource: { url: 'https://example.com/api', mimeType: 'application/json' },
    accepts,
  };
  const header = Buffer.from(JSON.stringify(challenge)).toString('base64');
  return new Response('{}', {
    status: 402,
    headers: {
      'content-type': 'application/json',
      'payment-required': header,
    },
  });
}

/** A fake open Tab whose signNextVoucher we can observe. */
function makeFakeTab(counterparty: string, voucherVersion: 1 | 2 = 1): Tab & {
  signNextVoucher: ReturnType<typeof vi.fn>;
  rollbackVoucher?: ReturnType<typeof vi.fn>;
} {
  const signNextVoucher = vi.fn(
    async (incrementAtomic: string): Promise<SignedVoucher> => ({
      payload: {
        channelId: SELLER_PUBKEY,
        cumulativeAmount: incrementAtomic,
        sequenceNumber: 1,
        quantities: [incrementAtomic],
        notAfter: 0,
        reference: '00'.repeat(32),
      },
      voucherKey: SELLER_PUBKEY,
      signature: new Uint8Array(64).fill(3),
    }),
  );
  const tab = {
    channelId: SELLER_PUBKEY,
    voucherVersion,
    network: 'solana:mainnet',
    counterparty,
    state: { isOpen: true, spent: '0', remaining: '5', expiresInSec: 3600 },
    signNextVoucher,
    stream: vi.fn(),
    close: vi.fn(),
  } as unknown as Tab & {
    signNextVoucher: ReturnType<typeof vi.fn>;
    rollbackVoucher?: ReturnType<typeof vi.fn>;
  };
  if (voucherVersion === 1) {
    tab.rollbackVoucher = vi.fn(() => true);
  }
  return tab;
}

/**
 * A REAL Account Tab (TabImpl via openTab) over the in-memory kit fake, for
 * tests that assert the tab's internal voucher accounting.
 */
async function makeRealTab(): Promise<
  Tab & {
    rollbackVoucher(v: SignedVoucher): boolean;
    lastSignedVoucher: SignedVoucher | null;
  }
> {
  const fake = createFakeKit();
  fake.install();
  const offer = fake.addOffer(SELLER_PUBKEY);
  const tab = await openTab({
    account: { principal: randomAddress(), operator: randomAddress(), mandate: randomAddress(), operatorKey: fakeSigner() },
    rpc: {},
    send: fake.send,
    numbers: fakeNumbers(),
    network: 'solana:mainnet',
    seller: SELLER_PUBKEY, // matches TAB_ACCEPT.payTo
    offer,
    perUnitCap: '0.005', // 5000 atomic = TAB_ACCEPT.amount
    totalCap: '5',
  });
  return tab as Tab & {
    rollbackVoucher(v: SignedVoucher): boolean;
    lastSignedVoucher: SignedVoucher | null;
  };
}

async function makeEvmWallets() {
  const { createEvmKeypairWallet } = await import('../../client/evm-wallet');
  return {
    evm: await createEvmKeypairWallet(
      '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d',
    ),
  } as never;
}

afterEach(() => {
  vi.unstubAllGlobals();
  uninstallFakeKit();
});

// ── Tests ──────────────────────────────────────────────────────────────

describe('v2Strategy.pay — tab negotiation', () => {
  it('pays a tab-only 402 by X-Tab-Voucher header when opts.tab matches payTo', async () => {
    const tab = makeFakeTab(SELLER_PUBKEY);
    const voucherHeaders: string[] = [];

    const mockFetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers ?? undefined);
      const voucher = headers.get('X-Tab-Voucher');
      if (voucher) {
        voucherHeaders.push(voucher);
        return new Response('{"data":"paid-by-tab"}', { status: 200 });
      }
      return make402([TAB_ACCEPT]);
    });
    vi.stubGlobal('fetch', mockFetch);

    const challenge = await v2Strategy.parseChallenge(make402([TAB_ACCEPT]));
    expect(challenge).not.toBeNull();

    const result = await v2Strategy.pay(
      'https://example.com/api',
      { method: 'GET' },
      challenge!,
      {} as never,
      { tab },
    );

    // signNextVoucher driven with the OPTION's amount.
    expect(tab.signNextVoucher).toHaveBeenCalledTimes(1);
    expect(tab.signNextVoucher).toHaveBeenCalledWith('5000');

    // The re-request carried the serialized voucher.
    expect(voucherHeaders).toHaveLength(1);
    const decoded = JSON.parse(
      Buffer.from(voucherHeaders[0], 'base64').toString('utf8'),
    );
    expect(decoded.payload.cumulativeAmount).toBe('5000');
    expect(decoded.payload.quantities).toEqual(['5000']);
    expect(decoded.voucherKey).toBe(SELLER_PUBKEY);
    expect(decoded.signature).toBe('03'.repeat(64));

    // The file's real success shape.
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.paid).toBe(true);
      if (result.paid) {
        expect(result.amountPaid).toBe('5000');
        expect(result.network.family).toBe('svm');
        expect(await result.response!.text()).toBe('{"data":"paid-by-tab"}');
      }
    }
  });

  it('returns a graceful no-option result for a tab-only 402 WITHOUT opts.tab', async () => {
    const mockFetch = vi.fn(async () => make402([TAB_ACCEPT]));
    vi.stubGlobal('fetch', mockFetch);

    const challenge = await v2Strategy.parseChallenge(make402([TAB_ACCEPT]));
    const result = await v2Strategy.pay(
      'https://example.com/api',
      { method: 'GET' },
      challenge!,
      // A connected Solana wallet must NOT cause a plain transfer against
      // the tab accept — the scheme filter, not wallet absence, skips it.
      { solana: {} } as never,
      {},
    );

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe('no_payment_options');
    }
    // No payment request of any kind was sent.
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('picks the exact option from a mixed tab+exact 402 without opts.tab', async () => {
    let sawTabVoucher = false;
    let sawPaymentSignature = false;

    const mockFetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers ?? undefined);
      if (headers.has('X-Tab-Voucher')) sawTabVoucher = true;
      if (headers.has('PAYMENT-SIGNATURE')) {
        sawPaymentSignature = true;
        return new Response('{"ok":true}', { status: 200 });
      }
      // Probe (and any RPC noise) → the mixed 402. RPC parse failures are
      // tolerated by the adapter's skip-on-RPC-failure balance check.
      return make402([TAB_ACCEPT, EXACT_EVM_ACCEPT]);
    });
    vi.stubGlobal('fetch', mockFetch);

    const challenge = await v2Strategy.parseChallenge(
      make402([TAB_ACCEPT, EXACT_EVM_ACCEPT]),
    );
    const result = await v2Strategy.pay(
      'https://example.com/api',
      { method: 'GET' },
      challenge!,
      await makeEvmWallets(),
      { maxAmountAtomic: '100000' },
    );

    // The exact path ran; the tab option was never paid as anything.
    expect(sawTabVoucher).toBe(false);
    expect(sawPaymentSignature).toBe(true);
    // Mock merchant doesn't verify signatures — assert the SHAPE only.
    expect(result).toHaveProperty('ok');
  });

  it('falls through to the generic path when the seller refuses the voucher (second 402)', async () => {
    const tab = makeFakeTab(SELLER_PUBKEY);
    const order: string[] = [];

    const mockFetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers ?? undefined);
      if (headers.has('X-Tab-Voucher')) {
        order.push('voucher');
        return make402([TAB_ACCEPT, EXACT_EVM_ACCEPT]); // seller refuses
      }
      if (headers.has('PAYMENT-SIGNATURE')) {
        order.push('exact');
        return new Response('{"ok":true}', { status: 200 });
      }
      return make402([TAB_ACCEPT, EXACT_EVM_ACCEPT]);
    });
    vi.stubGlobal('fetch', mockFetch);

    const challenge = await v2Strategy.parseChallenge(
      make402([TAB_ACCEPT, EXACT_EVM_ACCEPT]),
    );
    const result = await v2Strategy.pay(
      'https://example.com/api',
      { method: 'GET' },
      challenge!,
      await makeEvmWallets(),
      { tab, maxAmountAtomic: '100000' },
    );

    // Voucher attempted first, then the generic exact path.
    expect(order[0]).toBe('voucher');
    expect(order).toContain('exact');
    expect(tab.signNextVoucher).toHaveBeenCalledTimes(1);
    expect(result).toHaveProperty('ok');
  });

  it.each(['missing', 'false'] as const)(
    'does not fall through to exact when V1 rollback is %s',
    async rollbackBehavior => {
      const tab = makeFakeTab(SELLER_PUBKEY, 1);
      if (rollbackBehavior === 'missing') {
        delete tab.rollbackVoucher;
      } else {
        tab.rollbackVoucher = vi.fn(() => false);
      }
      const order: string[] = [];
      const mockFetch = vi.fn(
        async (_url: string | URL | Request, init?: RequestInit) => {
          const headers = new Headers(init?.headers ?? undefined);
          if (headers.has('X-Tab-Voucher')) {
            order.push('voucher');
            return make402([TAB_ACCEPT, EXACT_EVM_ACCEPT]);
          }
          if (headers.has('PAYMENT-SIGNATURE')) {
            order.push('exact');
            return new Response('{"ok":true}', { status: 200 });
          }
          return make402([TAB_ACCEPT, EXACT_EVM_ACCEPT]);
        },
      );
      vi.stubGlobal('fetch', mockFetch);

      const challenge = await v2Strategy.parseChallenge(
        make402([TAB_ACCEPT, EXACT_EVM_ACCEPT]),
      );
      const result = await v2Strategy.pay(
        'https://example.com/api',
        { method: 'GET' },
        challenge!,
        await makeEvmWallets(),
        { tab, maxAmountAtomic: '100000' },
      );

      expect(order).toEqual(['voucher']);
      expect(result).toMatchObject({
        ok: false,
        reason: 'error',
        detail: expect.stringMatching(/rollback.*avoid double payment/i),
      });
    },
  );

  it('never falls through to exact after a seller refuses an irrevocable V2 FINAL voucher', async () => {
    const tab = makeFakeTab(SELLER_PUBKEY, 2);
    const order: string[] = [];
    const mockFetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers ?? undefined);
      if (headers.has('X-Tab-Voucher')) {
        order.push('voucher');
        return make402([TAB_ACCEPT, EXACT_EVM_ACCEPT]);
      }
      if (headers.has('PAYMENT-SIGNATURE')) {
        order.push('exact');
        return new Response('{"ok":true}', { status: 200 });
      }
      return make402([TAB_ACCEPT, EXACT_EVM_ACCEPT]);
    });
    vi.stubGlobal('fetch', mockFetch);

    const challenge = await v2Strategy.parseChallenge(
      make402([TAB_ACCEPT, EXACT_EVM_ACCEPT]),
    );
    const result = await v2Strategy.pay(
      'https://example.com/api',
      { method: 'GET' },
      challenge!,
      await makeEvmWallets(),
      { tab, maxAmountAtomic: '100000' },
    );

    expect('rollbackVoucher' in tab).toBe(false);
    expect(order).toEqual(['voucher']);
    expect(result).toMatchObject({
      ok: false,
      reason: 'error',
      detail: expect.stringMatching(/must be reconciled/i),
    });
  });

  it('never falls through to exact when V2 signing or durable reservation is indeterminate', async () => {
    const tab = makeFakeTab(SELLER_PUBKEY, 2);
    tab.signNextVoucher.mockRejectedValueOnce(new Error('reservation timeout'));
    const mockFetch = vi.fn(async () => new Response('{"ok":true}', { status: 200 }));
    vi.stubGlobal('fetch', mockFetch);

    const challenge = await v2Strategy.parseChallenge(
      make402([TAB_ACCEPT, EXACT_EVM_ACCEPT]),
    );
    const result = await v2Strategy.pay(
      'https://example.com/api',
      { method: 'GET' },
      challenge!,
      await makeEvmWallets(),
      { tab, maxAmountAtomic: '100000' },
    );

    expect(tab.signNextVoucher).toHaveBeenCalledOnce();
    expect(mockFetch).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      ok: false,
      reason: 'error',
      detail: expect.stringMatching(/reconcile.*another payment rail/i),
    });
  });

  it.each([
    ['missing', undefined],
    ['invalid', 3],
  ])(
    'fails closed when the tab voucher generation is %s',
    async (_label, voucherVersion) => {
      const tab = makeFakeTab(SELLER_PUBKEY);
      Object.defineProperty(tab, 'voucherVersion', {
        configurable: true,
        value: voucherVersion,
      });
      tab.signNextVoucher.mockRejectedValueOnce(
        new Error('indeterminate reservation'),
      );
      const mockFetch = vi.fn(async () =>
        new Response('{"ok":true}', { status: 200 }));
      vi.stubGlobal('fetch', mockFetch);

      const challenge = await v2Strategy.parseChallenge(
        make402([TAB_ACCEPT, EXACT_EVM_ACCEPT]),
      );
      const result = await v2Strategy.pay(
        'https://example.com/api',
        { method: 'GET' },
        challenge!,
        await makeEvmWallets(),
        { tab, maxAmountAtomic: '100000' },
      );

      expect(tab.signNextVoucher).toHaveBeenCalledOnce();
      expect(mockFetch).not.toHaveBeenCalled();
      expect(result).toMatchObject({
        ok: false,
        reason: 'error',
        detail: expect.stringMatching(/reconcile.*another payment rail/i),
      });
    },
  );

  it('a real Account Tab rolls back a refused voucher, then pays exact once (no double count)', async () => {
    const tab = await makeRealTab();
    expect(tab.voucherVersion).toBe(1);

    // A prior paid voucher on the tab.
    const preRefusal = await tab.signNextVoucher('5000');
    expect(preRefusal.payload.sequenceNumber).toBe(1);

    const refusedVouchers: string[] = [];
    const order: string[] = [];
    const mockFetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers ?? undefined);
      const voucher = headers.get('X-Tab-Voucher');
      if (voucher) {
        order.push('voucher');
        refusedVouchers.push(voucher);
        return make402([TAB_ACCEPT, EXACT_EVM_ACCEPT]); // seller refuses
      }
      if (headers.has('PAYMENT-SIGNATURE')) {
        order.push('exact');
        return new Response('{"ok":true}', { status: 200 });
      }
      return make402([TAB_ACCEPT, EXACT_EVM_ACCEPT]);
    });
    vi.stubGlobal('fetch', mockFetch);

    const challenge = await v2Strategy.parseChallenge(
      make402([TAB_ACCEPT, EXACT_EVM_ACCEPT]),
    );
    await v2Strategy.pay(
      'https://example.com/api',
      { method: 'GET' },
      challenge!,
      await makeEvmWallets(),
      { tab, maxAmountAtomic: '100000' },
    );

    // Nothing is reserved per voucher on the Account, so the refused voucher
    // rolls back and the generic path pays exact once.
    expect(order[0]).toBe('voucher');
    expect(order).toContain('exact');
    expect(refusedVouchers).toHaveLength(1);
    const refused = JSON.parse(Buffer.from(refusedVouchers[0], 'base64').toString('utf8'));
    expect(refused.payload.sequenceNumber).toBe(2);
    expect(refused.payload.cumulativeAmount).toBe('10000');
    expect(refused.reservationReceipt).toBeUndefined();
    // The tab's odometer is back at the pre-refusal voucher.
    expect(tab.lastSignedVoucher?.payload).toEqual(preRefusal.payload);
    expect(tab.state.spent).toBe('0.005');
  });

  it('ignores the tab when its counterparty does not match the option payTo', async () => {
    const tab = makeFakeTab(OTHER_PUBKEY); // opened against a DIFFERENT seller
    const mockFetch = vi.fn(async () => make402([TAB_ACCEPT]));
    vi.stubGlobal('fetch', mockFetch);

    const challenge = await v2Strategy.parseChallenge(make402([TAB_ACCEPT]));
    const result = await v2Strategy.pay(
      'https://example.com/api',
      { method: 'GET' },
      challenge!,
      {} as never,
      { tab },
    );

    // The tab was never spent against the wrong seller.
    expect(tab.signNextVoucher).not.toHaveBeenCalled();
    expect(mockFetch).not.toHaveBeenCalled();
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe('no_payment_options');
    }
  });
});
