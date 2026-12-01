/**
 * The CAIP-2 network string a Tab's payment names (`solana:5eykt…`), from
 * the SDK's network id. Signed into the buyer's close request (ruling 9) so
 * a request for one network cannot be replayed on another.
 */
import { SOLANA_MAINNET_NETWORK } from '../constants';
import { UnsupportedNetworkError } from './types';
import type { TabNetworkId } from './amounts';

export function tabNetworkCaip2(network: TabNetworkId): string {
  if (network === 'solana:mainnet' || network === SOLANA_MAINNET_NETWORK) return SOLANA_MAINNET_NETWORK;
  throw new UnsupportedNetworkError(network);
}
