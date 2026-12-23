import { describe, it, expect, vi, afterEach } from 'vitest';

// The REAL tabMiddleware lease logic, over the in-memory kit fake with real
// signed vouchers (no verification is mocked away).
import { InMemoryChannelLedger } from '../channel-ledger';
import { fakeReqRes, flushMicrotasks, sellerWorld } from './seller-harness';
import { uninstallFakeKit } from '../../__tests__/fake-account-tabs';

afterEach(() => uninstallFakeKit());

function mw(ledger: InMemoryChannelLedger, leaseTtlMs?: number) {
  const world = sellerWorld();
  const middleware = world.middleware({ ledger, ...(leaseTtlMs !== undefined ? { leaseTtlMs } : {}) });
  const request = async (cumulative: number, sequence: number) =>
    fakeReqRes({ 'x-tab-voucher': await world.header(cumulative, sequence) });
  return Object.assign(middleware, { request });
}

describe('channel lease — end-to-end through tabMiddleware', () => {
  it('BUG 1: a second concurrent request on the same channel is rejected 402 channel_busy (the rug is closed)', async () => {
    const ledger = new InMemoryChannelLedger();
    const middleware = mw(ledger);

    // Request 1: accepted, lease acquired. We do NOT emit close/finish — the
    // stream is still open, so the lease is still held.
    const { req: req1, res: res1 } = await middleware.request(1000, 1);
    const next1 = vi.fn();
    await middleware(req1, res1, next1);
    expect(next1).toHaveBeenCalledTimes(1);
    expect(res1.statusCode).toBe(0);

    // Request 2: same channel, higher cumulative, while req1's stream is open.
    // The lease is held → must be rejected 402 channel_busy and NOT call next.
    const { req: req2, res: res2 } = await middleware.request(2000, 2);
    const next2 = vi.fn();
    await middleware(req2, res2, next2);
    expect(next2).not.toHaveBeenCalled();
    expect(res2.statusCode).toBe(402);
    expect((res2.body as any).reason).toBe('channel_busy');
  });

  it('BUG 2: the lease is released on res "close" even though no meter ever ran', async () => {
    const ledger = new InMemoryChannelLedger();
    const middleware = mw(ledger);

    const { req: req1, res: res1 } = await middleware.request(1000, 1);
    const next1 = vi.fn();
    await middleware(req1, res1, next1);
    expect(next1).toHaveBeenCalledTimes(1);

    // Handler finished (e.g. plain res.json or an error). The response closes.
    res1.emit('close');
    await flushMicrotasks();

    // A fresh request on the same channel must now be accepted — the lease was
    // freed by the response lifecycle, not by any meter.
    const { req: req2, res: res2 } = await middleware.request(2000, 2);
    const next2 = vi.fn();
    await middleware(req2, res2, next2);
    expect(next2).toHaveBeenCalledTimes(1);
    expect(res2.statusCode).toBe(0);
  });

  it('BUG 2: the lease is released on res "finish" (non-streaming handler that completes)', async () => {
    const ledger = new InMemoryChannelLedger();
    const middleware = mw(ledger);

    const { req: req1, res: res1 } = await middleware.request(1000, 1);
    const next1 = vi.fn();
    await middleware(req1, res1, next1);
    expect(next1).toHaveBeenCalledTimes(1);

    res1.emit('finish');
    await flushMicrotasks();

    const { req: req2, res: res2 } = await middleware.request(2000, 2);
    const next2 = vi.fn();
    await middleware(req2, res2, next2);
    expect(next2).toHaveBeenCalledTimes(1);
    expect(res2.statusCode).toBe(0);
  });

  it('renews a healthy stream beyond its original TTL so takeover stays closed', async () => {
    const ledger = new InMemoryChannelLedger();
    const middleware = mw(ledger, 30);
    const { req: req1, res: res1 } = await middleware.request(1000, 1);
    await middleware(req1, res1, vi.fn());

    await new Promise((resolve) => setTimeout(resolve, 80));
    const { req: req2, res: res2 } = await middleware.request(2000, 2);
    const next2 = vi.fn();
    await middleware(req2, res2, next2);
    expect(next2).not.toHaveBeenCalled();
    expect(res2.body).toMatchObject({ reason: 'channel_busy' });
    res1.emit('close');
    await flushMicrotasks();
  });

  it('destroys the response and stops renewing when the durable store heartbeat fails', async () => {
    const ledger = new InMemoryChannelLedger();
    vi.spyOn(ledger, 'renewLease').mockRejectedValue(new Error('store unavailable'));
    const middleware = mw(ledger, 15);
    const { req, res } = await middleware.request(1000, 1);
    res.destroy = vi.fn();
    await middleware(req, res, vi.fn());

    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(res.destroy).toHaveBeenCalledWith(expect.objectContaining({ message: 'store unavailable' }));
    res.emit('close');
    await flushMicrotasks();
  });
});
