import { describe, it, expect, vi } from 'vitest';
import { fakeVoucher, tabId } from './tab-ids';
import { openSse } from '../meter';
import { FileChannelLedger, InMemoryChannelLedger } from '../channel-ledger';
import type { SellerTab } from '../types';
import { atomicToHuman, humanToAtomic } from '../../tab';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Minimal SSE-capable fake Express Response that records writes and supports
// the 'close' event (for the buyer-disconnect anti-grief test).
function fakeSseRes() {
  const writes: string[] = [];
  const listeners: Record<string, Array<() => void>> = {};
  return {
    headersSent: false,
    setHeader() {},
    flushHeaders() {},
    write(s: string) { writes.push(s); return true; },
    end() {},
    on(event: string, cb: () => void) { (listeners[event] ??= []).push(cb); return this; },
    prependListener(event: string, cb: () => void) { (listeners[event] ??= []).unshift(cb); return this; },
    _emit(event: string) { (listeners[event] ?? []).forEach((cb) => cb()); },
    _writes: writes,
  } as any;
}

// Flush the fire-and-forget persist kicked off by the 'close' handler.
const flushMicrotasks = () => new Promise((r) => setTimeout(r, 0));

// A SellerTab stub backed by the ledger. Mirrors the real middleware: the
// delivered baseline is read ONCE (async) and captured synchronously; the
// stub exposes it via deliveredCumulative() and persists via recordDelivered().
async function makeStubTab(
  channelId: string,
  signedCumulativeHuman: string,
  ledger: InMemoryChannelLedger,
): Promise<SellerTab & { releaseLease(): Promise<void> }> {
  const lease = await ledger.tryAcquireLease(channelId, 60_000);
  if (!lease) throw new Error('expected test channel lease');
  const prior = await ledger.get(channelId);
  const deliveredBaselineAtomic = prior ? prior.deliveredCumulativeAtomic : '0';
  return {
    channelId,
    network: 'solana:mainnet',
    voucherKey: tabId(0x9),
    sessionPublicKey: new Uint8Array(32),
    voucherKeyStatus: 'live',
    billableUntil: 4_000_000_000,
    cumulative: () => signedCumulativeHuman,
    deliveredCumulative: () => atomicToHuman(deliveredBaselineAtomic),
    charge: async () => { throw new Error('tab.charge stub'); },
    releaseLease: async () => { await ledger.releaseLease(channelId, lease); },
    recordDelivered: async (incrementAtomic: string) => {
      await ledger.update(channelId, lease, (cur) => {
        const base = cur ? BigInt(cur.deliveredCumulativeAtomic) : 0n;
        return {
          lastVoucher: cur?.lastVoucher ?? fakeVoucher(channelId, humanToAtomic(signedCumulativeHuman)),
          deliveredCumulativeAtomic: (base + (BigInt(incrementAtomic) > 0n ? BigInt(incrementAtomic) : 0n)).toString(),
        };
      });
    },
  };
}

describe('openSse delivered-ledger budget — no channel-reuse leak', () => {
  const channelId = tabId(0xa);

  it('first request budgets against the full signed cumulative (delivered baseline 0)', async () => {
    const ledger = new InMemoryChannelLedger();
    const tab = await makeStubTab(channelId, '0.10', ledger);
    const meter = openSse(fakeSseRes(), { tab, perUnit: '0.01' });
    for (let i = 0; i < 10; i++) await meter.charge(1); // 10 * 0.01 = 0.10, exactly budget
    await expect(meter.charge(1)).rejects.toThrow(/cumulative_exceeds_cap/);
    await meter.end();
    expect((await ledger.get(channelId))?.deliveredCumulativeAtomic).toBe(humanToAtomic('0.10'));
  });

  it('request 2 budget = signedCumulative − deliveredCumulative (the increment), NOT lifetime; under-delivered headroom carries forward', async () => {
    const ledger = new InMemoryChannelLedger();

    // Request 1: signed 0.10, UNDER-deliver only 0.05, then end.
    const tab1 = await makeStubTab(channelId, '0.10', ledger);
    const m1 = openSse(fakeSseRes(), { tab: tab1, perUnit: '0.01' });
    for (let i = 0; i < 5; i++) await m1.charge(1); // 0.05 delivered
    await m1.end();
    await tab1.releaseLease();
    expect((await ledger.get(channelId))?.deliveredCumulativeAtomic).toBe(humanToAtomic('0.05'));

    // Request 2: buyer bumps signed to 0.20. Correct budget = 0.20 − 0.05 = 0.15
    // (0.10 fresh + 0.05 carried headroom). The OLD bug would allow 0.20 here.
    const tab2 = await makeStubTab(channelId, '0.20', ledger);
    const m2 = openSse(fakeSseRes(), { tab: tab2, perUnit: '0.01' });
    for (let i = 0; i < 15; i++) await m2.charge(1); // 0.15 — full carried budget
    await expect(m2.charge(1)).rejects.toThrow(/cumulative_exceeds_cap/); // 16th (0.16) rejected
    await m2.end();

    // Lifetime delivered is capped at the signed 0.20 — no leak.
    expect((await ledger.get(channelId))?.deliveredCumulativeAtomic).toBe(humanToAtomic('0.20'));
  });

  it('persists delivered-so-far when a chunk is rejected for exceeding the cap', async () => {
    const ledger = new InMemoryChannelLedger();
    const tab = await makeStubTab(channelId, '0.03', ledger);
    const meter = openSse(fakeSseRes(), { tab, perUnit: '0.01' });
    await meter.charge(1);
    await meter.charge(1);
    await meter.charge(1); // 0.03, exactly budget
    await expect(meter.charge(1)).rejects.toThrow(/cumulative_exceeds_cap/);
    // delivered persisted at the cap even though end() was never called.
    expect((await ledger.get(channelId))?.deliveredCumulativeAtomic).toBe(humanToAtomic('0.03'));
  });

  it('persists delivered when the buyer disconnects mid-stream before end() (anti-grief)', async () => {
    const ledger = new InMemoryChannelLedger();
    const tab = await makeStubTab(channelId, '0.10', ledger);
    const res = fakeSseRes();
    const meter = openSse(res, { tab, perUnit: '0.01' });
    await meter.charge(1);
    await meter.charge(1); // delivered 0.02 in-flight, never reached end()
    res._emit('close');     // buyer drops the connection
    await flushMicrotasks(); // let the fire-and-forget persist settle
    // Without the close-handler this would be null/0 → req2 re-grants budget
    // (the quadratic giveaway). With it, delivered is committed at 0.02.
    expect((await ledger.get(channelId))?.deliveredCumulativeAtomic).toBe(humanToAtomic('0.02'));
  });

  it('does not double-write on a normal end() (the res.end()-triggered close is ignored)', async () => {
    const ledger = new InMemoryChannelLedger();
    const tab = await makeStubTab(channelId, '0.10', ledger);
    const res = fakeSseRes();
    const meter = openSse(res, { tab, perUnit: '0.01' });
    await meter.charge(1); // 0.01
    await meter.end();     // sets ended=true, persists 0.01
    res._emit('close');    // would fire after res.end(); must be a no-op
    await flushMicrotasks();
    expect((await ledger.get(channelId))?.deliveredCumulativeAtomic).toBe(humanToAtomic('0.01'));
  });

  it('write-ahead persists a charged chunk across hard crash before send', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'meter-crash-ledger-'));
    let nowSpy: ReturnType<typeof vi.spyOn> | undefined;
    try {
      const beforeCrash = new FileChannelLedger(dir);
      const lease = await beforeCrash.tryAcquireLease(channelId, 60_000);
      if (!lease) throw new Error('expected crash-test lease');
      const tab: SellerTab = {
        channelId,
        network: 'solana:mainnet',
        voucherKey: tabId(0x9),
        sessionPublicKey: new Uint8Array(32),
        voucherKeyStatus: 'live',
        billableUntil: 4_000_000_000,
        cumulative: () => '0.10',
        deliveredCumulative: () => '0',
        charge: async () => { throw new Error('unused'); },
        recordDelivered: async (incrementAtomic) => {
          await beforeCrash.update(channelId, lease, (cur) => ({
            lastVoucher: cur?.lastVoucher ?? null,
            deliveredCumulativeAtomic: (
              BigInt(cur?.deliveredCumulativeAtomic ?? '0') + BigInt(incrementAtomic)
            ).toString(),
          }));
        },
      };
      const meter = openSse(fakeSseRes(), { tab, perUnit: '0.01' });
      await meter.charge(1);
      // Process dies here: no send(), end(), close handler, or release.
      // Advance beyond the abandoned lease deterministically; a wall-clock
      // sleep made this regression flaky under the full parallel suite.
      nowSpy = vi.spyOn(Date, 'now').mockReturnValue(lease.heldUntilUnixMs + 1);
      const afterRestart = new FileChannelLedger(dir);
      expect((await afterRestart.get(channelId))?.deliveredCumulativeAtomic)
        .toBe(humanToAtomic('0.01'));
      const takeover = await afterRestart.tryAcquireLease(channelId, 60_000);
      expect(takeover).not.toBeNull();
    } finally {
      nowSpy?.mockRestore();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('fails before send when the write-ahead store mutation fails', async () => {
    const res = fakeSseRes();
    const tab: SellerTab = {
      channelId,
      network: 'solana:mainnet',
      voucherKey: tabId(0x9),
      sessionPublicKey: new Uint8Array(32),
      voucherKeyStatus: 'live',
      billableUntil: 4_000_000_000,
      cumulative: () => '0.10',
      deliveredCumulative: () => '0',
      charge: async () => { throw new Error('unused'); },
      recordDelivered: async () => { throw new Error('store unavailable'); },
    };
    const meter = openSse(res, { tab, perUnit: '0.01' });
    await expect(meter.charge()).rejects.toThrow('store unavailable');
    expect(() => meter.send('must-not-send')).toThrow('meter ended');
    expect(res._writes).toEqual([]);
  });

  it('serializes concurrent charges so only signed budget reaches durable state', async () => {
    const ledger = new InMemoryChannelLedger();
    const tab = await makeStubTab(channelId, '0.01', ledger);
    const meter = openSse(fakeSseRes(), { tab, perUnit: '0.01' });

    const results = await Promise.allSettled([meter.charge(1), meter.charge(1)]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((result) => result.status === 'rejected')).toHaveLength(1);
    expect((await ledger.get(channelId))?.deliveredCumulativeAtomic)
      .toBe(humanToAtomic('0.01'));
  });

  it('send fails synchronously while an un-awaited write-ahead charge is pending', async () => {
    let finishWrite!: () => void;
    const writePending = new Promise<void>((resolve) => {
      finishWrite = resolve;
    });
    const res = fakeSseRes();
    const tab: SellerTab = {
      channelId,
      network: 'solana:mainnet',
      voucherKey: tabId(0x9),
      sessionPublicKey: new Uint8Array(32),
      voucherKeyStatus: 'live',
      billableUntil: 4_000_000_000,
      cumulative: () => '0.01',
      deliveredCumulative: () => '0',
      charge: async () => { throw new Error('unused'); },
      recordDelivered: async () => writePending,
    };
    const meter = openSse(res, { tab, perUnit: '0.01' });

    const chargePending = meter.charge();
    expect(() => meter.send('too-early')).toThrow(/charge still pending/);
    expect(res._writes).toEqual([]);
    finishWrite();
    await chargePending;
    meter.send('after-commit');
    expect(res._writes).toHaveLength(1);
  });
});

import { SellerTabImpl } from '../middleware';

describe('SellerTabImpl delivered hooks', () => {
  const channelId = tabId(0xd);

  it('exposes the injected delivered baseline and persists via the recordDelivered closure', async () => {
    const ledger = new InMemoryChannelLedger();
    const recorded: string[] = [];
    const tab = new SellerTabImpl(
      {
        channelId,
        network: 'solana:mainnet',
        voucherKey: tabId(0x9),
        voucherKeyStatus: 'live',
        billableUntil: 4_000_000_000,
        cumulativeAtomic: BigInt(humanToAtomic('0.20')),       // signed cumulative
        deliveredBaselineAtomic: BigInt(humanToAtomic('0.05')), // delivered baseline
      },
      async (cumAtomic: string) => { recorded.push(cumAtomic); },
      async () => { throw new Error('tab.charge stub'); },
    );
    expect(tab.cumulative()).toBe(atomicToHuman(humanToAtomic('0.20')));
    expect(tab.deliveredCumulative()).toBe(atomicToHuman(humanToAtomic('0.05')));
    await tab.recordDelivered(humanToAtomic('0.12'));
    expect(recorded).toEqual([humanToAtomic('0.12')]);
    void ledger;
  });

  it('keeps sessionPublicKey as a deprecated alias returning the voucher key\'s bytes', () => {
    const key = tabId(0x9);
    const tab = new SellerTabImpl(
      {
        channelId,
        network: 'solana:mainnet',
        voucherKey: key,
        voucherKeyStatus: 'live',
        billableUntil: 4_000_000_000,
        cumulativeAtomic: 1n,
        deliveredBaselineAtomic: 0n,
      },
      async () => undefined,
      async () => undefined,
    );
    expect(tab.voucherKey).toBe(key);
    // The deprecated alias returns the voucher key's 32 public-key bytes.
    expect(Array.from(tab.sessionPublicKey)).toEqual(Array.from(new Uint8Array(32).fill(9)));
  });
});
