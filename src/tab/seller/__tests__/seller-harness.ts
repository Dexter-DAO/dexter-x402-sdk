/**
 * Seller-side test harness over the in-memory kit fake: a seller with a
 * standing offer, a buyer operator key, an open Tab, real signed vouchers,
 * and fake Express request/response objects.
 */
import { EventEmitter } from 'node:events';

import { tabMiddleware, type TabMiddlewareConfig } from '../middleware';
import { InMemoryChannelLedger, type ChannelLedger } from '../channel-ledger';
import { voucherToHeader } from '../../tab';
import type { SignedVoucher } from '../../types';
import { fromKitVoucher } from '../../account-tabs';
import {
  createFakeKit,
  fakeSigner,
  randomAddress,
  type FakeKit,
  type FakeSigner,
} from '../../__tests__/fake-account-tabs';

/** A tail wide enough that it never triggers a bill in tests about other triggers. */
export const WIDE_TAIL = 1_000_000_000n;

export interface SellerWorld {
  fake: FakeKit;
  seller: string;
  offer: string;
  buyer: FakeSigner;
  billingKey: FakeSigner;
  feePayer: FakeSigner;
  tab: string;
  /** Sign a voucher for `cumulative` with the buyer's key at `sequence`. */
  sign(cumulative: bigint | number, sequence: number, tab?: string): Promise<SignedVoucher>;
  header(cumulative: bigint | number, sequence: number, tab?: string): Promise<string>;
  middleware(overrides?: Partial<TabMiddlewareConfig> & { ledger?: ChannelLedger }): ReturnType<typeof tabMiddleware>;
}

export function sellerWorld(
  options: {
    frontier?: { price: bigint; sequenceNumber: number };
    cap?: bigint;
    tail?: bigint;
    kit?: Parameters<typeof createFakeKit>[0];
    /** A meter- or witness-counted Tab: an operator key other than the voucher key. */
    operator?: FakeSigner;
  } = {},
): SellerWorld {
  const fake = createFakeKit(options.kit);
  fake.install();
  const seller = randomAddress();
  const offer = fake.addOffer(seller);
  const buyer = fakeSigner();
  const billingKey = fakeSigner();
  const feePayer = fakeSigner();
  const tab = fake.addTab({
    seller,
    offer,
    voucherKey: buyer.address,
    ...(options.cap !== undefined ? { cap: options.cap } : {}),
    // A wide tail by default, as with the buyer-close programs; today's
    // programs admit only tail 0, which the tail tests set explicitly.
    tail: options.tail ?? WIDE_TAIL,
    ...(options.operator ? { operator: options.operator.address } : {}),
    ...(options.frontier ? { frontier: options.frontier } : {}),
  });
  const sign = async (cumulative: bigint | number, sequence: number, onTab = tab) =>
    fromKitVoucher(await fake.kit.signTabVoucher({
      tab: (await fake.kit.readTab({}, onTab))!,
      signer: buyer,
      cumulativeAmount: BigInt(cumulative),
      sequenceNumber: BigInt(sequence),
    }));
  return {
    fake,
    seller,
    offer,
    buyer,
    billingKey,
    feePayer,
    tab,
    sign,
    header: async (cumulative, sequence, onTab) => voucherToHeader(await sign(cumulative, sequence, onTab)),
    middleware: (overrides = {}) =>
      tabMiddleware({
        rpc: {},
        sellerPubkey: seller,
        offer,
        billingKey,
        feePayer,
        send: fake.createTabSender({ rpc: {}, feePayer }),
        perUnit: '0.01',
        network: 'solana:mainnet',
        ledger: new InMemoryChannelLedger(),
        // Most tests do not exercise the threshold; billing tests override this.
        lockCadence: { thresholdAtomic: '999999999999' },
        ...overrides,
      }),
  };
}

/**
 * Fake Express request/response. The response is a real EventEmitter so the
 * middleware's res.on('close'|'finish') registration and res.emit() work.
 */
export function fakeReqRes(headers: Record<string, string>) {
  const req: any = {
    headers,
    protocol: 'http',
    originalUrl: '/paid',
    get: (h: string) => (h.toLowerCase() === 'host' ? '127.0.0.1:4455' : undefined),
  };
  const res: any = new EventEmitter();
  res.statusCode = 0;
  res.body = undefined;
  res.headers = {};
  res.status = function (c: number) { this.statusCode = c; return this; };
  res.json = function (b: unknown) { this.body = b; return this; };
  res.set = function (h: Record<string, string>) { Object.assign(this.headers, h); return this; };
  res.setHeader = function (n: string, v: string) { this.headers[n] = v; return this; };
  res.write = function () { return true; };
  res.end = function () { return this; };
  res.flushHeaders = function () {};
  res.headersSent = false;
  return { req, res };
}

export const flushMicrotasks = () => new Promise((r) => setTimeout(r, 0));

/** Let detached billing work (several awaits deep) finish. */
export async function settle(): Promise<void> {
  for (let i = 0; i < 10; i += 1) await flushMicrotasks();
}
