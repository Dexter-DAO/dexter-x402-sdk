import { describe, expect, it } from 'vitest';
import {
  decodePaymentResponse,
  encodePaymentPayload,
  parsePaymentRequired,
  X402WireError,
} from '../index';

const SOLANA = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp';
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const b64 = (value: unknown) => Buffer.from(JSON.stringify(value), 'utf8').toString('base64');
const unb64 = (value: string) => JSON.parse(Buffer.from(value, 'base64').toString('utf8'));

const v2Accept = {
  scheme: 'exact', network: SOLANA, amount: '10000', asset: USDC, payTo: 'Seller111',
  maxTimeoutSeconds: 60, extra: { feePayer: 'FeePayer111', features: { smartWallet: true } },
};
const v2Challenge = {
  x402Version: 2,
  resource: { url: 'https://api.example.com/data', description: 'Data' },
  accepts: [v2Accept, { scheme: 'exact', network: 'eip155:999999', amount: '1', asset: '0x', payTo: '0x' }],
  extensions: { bazaar: {} },
};

describe('parsePaymentRequired', () => {
  it('reads a v2 PAYMENT-REQUIRED header and drops unknown networks', async () => {
    const res = new Response('{}', { status: 402, headers: { 'PAYMENT-REQUIRED': b64(v2Challenge) } });
    const parsed = await parsePaymentRequired(res);
    expect(parsed?.x402Version).toBe(2);
    expect(parsed?.accepts).toHaveLength(1);
    const [accept] = parsed!.accepts;
    expect(accept).toMatchObject({ scheme: 'exact', network: SOLANA, family: 'svm', amount: '10000', payTo: 'Seller111' });
    expect(accept.extra).toEqual(v2Accept.extra);
    expect(accept.raw).toEqual(v2Accept);
    expect(parsed?.resource).toEqual(v2Challenge.resource);
    expect(parsed?.extensions).toEqual({ bazaar: {} });
  });

  it('reads a v1 JSON body, mapping the bare network and maxAmountRequired', async () => {
    const body = { x402Version: 1, accepts: [{ scheme: 'exact', network: 'solana', maxAmountRequired: '2500', asset: USDC, payTo: 'S1', resource: 'https://x/y', extra: { feePayer: 'F' } }] };
    const res = new Response(JSON.stringify(body), { status: 402 });
    const parsed = await parsePaymentRequired(res);
    expect(parsed?.x402Version).toBe(1);
    expect(parsed?.accepts[0]).toMatchObject({ network: SOLANA, advertisedNetwork: 'solana', amount: '2500' });
    expect(parsed?.resource).toBe('https://x/y');
    expect(await res.json()).toEqual(body); // the caller can still read the body
  });

  it('accepts plain headers and a string body', async () => {
    const fromHeaders = await parsePaymentRequired({ headers: { 'payment-required': b64(v2Challenge) } });
    expect(fromHeaders?.x402Version).toBe(2);
    const fromBody = await parsePaymentRequired({ body: JSON.stringify({ x402Version: 1, accepts: [{ scheme: 'exact', network: 'solana', maxAmountRequired: '1', asset: USDC, payTo: 'S' }] }) });
    expect(fromBody?.accepts[0].scheme).toBe('exact');
  });

  it('drops malformed options instead of half-parsing them', async () => {
    const good = { ...v2Accept };
    const bad = [
      { ...v2Accept, amount: '0' },
      { ...v2Accept, amount: '000' },
      { ...v2Accept, amount: '-5' },
      { ...v2Accept, amount: '1.5' },
      { ...v2Accept, amount: '1e6' },
      { ...v2Accept, amount: ' 100' },
      { ...v2Accept, amount: '' },
      { ...v2Accept, amount: 10000 },
      { ...v2Accept, amount: undefined, maxAmountRequired: undefined },
      { ...v2Accept, amount: '0', maxAmountRequired: '2500' },
      { ...v2Accept, scheme: '' },
      { ...v2Accept, scheme: undefined },
      { ...v2Accept, scheme: '  ' },
      { ...v2Accept, payTo: '' },
      { ...v2Accept, payTo: { address: 'Seller111' } },
      { ...v2Accept, asset: '' },
      { ...v2Accept, asset: undefined },
      { ...v2Accept, network: '' },
    ];
    const header = b64({ ...v2Challenge, accepts: [...bad, good] });
    const parsed = await parsePaymentRequired({ headers: { 'payment-required': header } });
    expect(parsed?.accepts).toHaveLength(1);
    expect(parsed?.accepts[0].raw).toEqual(good);
    expect(parsed?.rejected.map((r) => r.reason)).toEqual([
      ...Array(10).fill('invalid_amount'),
      'missing_scheme', 'missing_scheme', 'missing_scheme',
      'missing_pay_to', 'missing_pay_to',
      'missing_asset', 'missing_asset',
      'unknown_network',
    ]);
    expect(parsed?.rejected[0]).toEqual({ index: 0, reason: 'invalid_amount', network: SOLANA });

    const v1 = await parsePaymentRequired({ body: { x402Version: 1, accepts: [
      { scheme: 'exact', network: 'solana', maxAmountRequired: '0', asset: USDC, payTo: 'S1' },
      { network: 'solana', maxAmountRequired: '2500', asset: USDC, payTo: 'S1' },
      { scheme: 'exact', network: 'solana', maxAmountRequired: '2500', asset: USDC, payTo: 'S1' },
    ] } });
    expect(v1?.accepts.map((a) => a.amount)).toEqual(['2500']);
    expect(v1?.accepts[0].scheme).toBe('exact');
  });

  it('returns a challenge with no options when every option is malformed', async () => {
    const parsed = await parsePaymentRequired({ headers: { 'payment-required': b64({ ...v2Challenge, accepts: [{ ...v2Accept, amount: '0' }] }) } });
    expect(parsed?.x402Version).toBe(2);
    expect(parsed?.accepts).toEqual([]);
  });

  it('knows Solana devnet in CAIP-2 and v1 bare form', async () => {
    const DEVNET = 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1';
    const v2 = await parsePaymentRequired({ headers: { 'payment-required': b64({ ...v2Challenge, accepts: [{ ...v2Accept, network: DEVNET }] }) } });
    expect(v2?.accepts[0]).toMatchObject({ network: DEVNET, advertisedNetwork: DEVNET, family: 'svm' });
    expect(v2?.rejected).toEqual([]);
    const v1 = await parsePaymentRequired({ body: { x402Version: 1, accepts: [{ scheme: 'exact', network: 'solana-devnet', maxAmountRequired: '7000', asset: USDC, payTo: 'S1' }] } });
    expect(v1?.accepts[0]).toMatchObject({ network: DEVNET, advertisedNetwork: 'solana-devnet', family: 'svm' });
    const encoded = encodePaymentPayload({ x402Version: 1, accepted: v1!.accepts[0], payload: { transaction: 'AQID' } });
    expect(unb64(encoded.value).network).toBe('solana-devnet');
  });

  it('accepts a local validator network only when the caller names it, and reports it otherwise', async () => {
    const LOCAL = 'solana:9fBPsqgZhL1yhCRjVqzZCFMDhG2vsyMB';
    const header = b64({ ...v2Challenge, accepts: [{ ...v2Accept, network: LOCAL }] });
    const unnamed = await parsePaymentRequired({ headers: { 'payment-required': header } });
    expect(unnamed?.accepts).toEqual([]);
    expect(unnamed?.rejected).toEqual([{ index: 0, reason: 'unknown_network', network: LOCAL }]);
    const named = await parsePaymentRequired({ headers: { 'payment-required': header } }, { solanaNetworks: [LOCAL] });
    expect(named?.accepts[0]).toMatchObject({ network: LOCAL, family: 'svm', amount: '10000' });
    expect(named?.rejected).toEqual([]);
    await expect(parsePaymentRequired({ headers: { 'payment-required': header } }, { solanaNetworks: ['solana:local'] }))
      .rejects.toMatchObject({ name: 'X402WireError', code: 'invalid_options' });
    const lower = await parsePaymentRequired({ headers: { 'payment-required': b64({ ...v2Challenge, accepts: [{ ...v2Accept, network: LOCAL.toLowerCase() }] }) } }, { solanaNetworks: [LOCAL] });
    expect(lower?.rejected[0].reason).toBe('unknown_network');
  });

  it('returns null when there is no challenge', async () => {
    expect(await parsePaymentRequired(new Response('not json', { status: 402 }))).toBeNull();
    expect(await parsePaymentRequired({ headers: { 'payment-required': '%%%' } })).toBeNull();
    expect(await parsePaymentRequired({ body: { accepts: [] } })).toBeNull();
  });
});

describe('encodePaymentPayload', () => {
  const tx = 'AQID'; // base64 of [1,2,3]

  it('encodes v2 exactly as the client does: PAYMENT-SIGNATURE with the seller accept echoed', async () => {
    const parsed = (await parsePaymentRequired({ headers: { 'payment-required': b64(v2Challenge) } }))!;
    const out = encodePaymentPayload({ x402Version: 2, accepted: parsed.accepts[0], payload: { transaction: tx }, resource: parsed.resource });
    expect(out.header).toBe('PAYMENT-SIGNATURE');
    expect(unb64(out.value)).toEqual({ x402Version: 2, resource: v2Challenge.resource, accepted: v2Accept, payload: { transaction: tx } });
  });

  it('encodes v1 as X-PAYMENT with the advertised bare network', async () => {
    const parsed = (await parsePaymentRequired({ body: { x402Version: 1, accepts: [{ scheme: 'exact', network: 'solana', maxAmountRequired: '1', asset: USDC, payTo: 'S' }] } }))!;
    const out = encodePaymentPayload({ x402Version: 1, accepted: parsed.accepts[0], payload: { transaction: tx } });
    expect(out.header).toBe('X-PAYMENT');
    expect(unb64(out.value)).toEqual({ x402Version: 1, scheme: 'exact', network: 'solana', payload: { transaction: tx } });
  });

  it('refuses other schemes, other networks and malformed transactions with typed errors', async () => {
    const parsed = (await parsePaymentRequired({ headers: { 'payment-required': b64(v2Challenge) } }))!;
    const accept = parsed.accepts[0];
    const code = (fn: () => unknown) => { try { fn(); } catch (error) { return (error as X402WireError).code; } return 'none'; };
    expect(code(() => encodePaymentPayload({ x402Version: 2, accepted: { ...accept, scheme: 'tab' }, payload: { transaction: tx } }))).toBe('unsupported_scheme');
    expect(code(() => encodePaymentPayload({ x402Version: 2, accepted: { ...accept, family: 'evm', network: 'eip155:8453' }, payload: { transaction: tx } }))).toBe('unsupported_network');
    expect(code(() => encodePaymentPayload({ x402Version: 2, accepted: accept, payload: { transaction: '' } }))).toBe('invalid_payload');
    expect(code(() => encodePaymentPayload({ x402Version: 2, accepted: accept, payload: { transaction: 'not base64!' } }))).toBe('invalid_payload');
  });
});

describe('decodePaymentResponse', () => {
  const receipt = { success: true, transaction: '5sig', payer: 'Payer111', network: SOLANA };

  it('reads PAYMENT-RESPONSE, then X-PAYMENT-RESPONSE', () => {
    expect(decodePaymentResponse(new Headers({ 'PAYMENT-RESPONSE': b64(receipt) }))).toMatchObject(receipt);
    expect(decodePaymentResponse({ 'X-PAYMENT-RESPONSE': b64(receipt) })).toMatchObject(receipt);
  });

  it('returns undefined when absent, oversized or unreadable', () => {
    expect(decodePaymentResponse(new Headers())).toBeUndefined();
    expect(decodePaymentResponse({ 'PAYMENT-RESPONSE': 'x'.repeat(20_000) })).toBeUndefined();
    expect(decodePaymentResponse({ 'PAYMENT-RESPONSE': '!!!' })).toBeUndefined();
  });
});
