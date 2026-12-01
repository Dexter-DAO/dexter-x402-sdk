import bs58 from 'bs58';

import type { SignedVoucher } from '../../types';

/** A Tab address: canonical base58 of 32 bytes. */
export const tabId = (byte: number): string => bs58.encode(new Uint8Array(32).fill(byte));

/** A well-formed (unsigned) Account voucher for ledger and store tests. */
export function fakeVoucher(channelId: string, cumulativeAmount: string, sequenceNumber = 1): SignedVoucher {
  return {
    payload: {
      channelId,
      cumulativeAmount,
      sequenceNumber,
      quantities: [cumulativeAmount],
      notAfter: 0,
      reference: '00'.repeat(32),
    },
    voucherKey: new Uint8Array(32).fill(1),
    signature: new Uint8Array(64).fill(3),
  };
}
