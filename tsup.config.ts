import { defineConfig } from 'tsup';

export default defineConfig({
  entry: {
    'seller/index': 'src/seller/index.ts',
    'wire/index': 'src/wire/index.ts',
    'client/index': 'src/client/index.ts',
    'server/index': 'src/server/index.ts',
    'mcp/index': 'src/mcp/index.ts',
    'react/index': 'src/react/index.ts',
    'adapters/index': 'src/adapters/index.ts',
    'utils/index': 'src/utils/index.ts',
    'batch-settlement/index': 'src/batch-settlement/index.ts',
    'batch-settlement/seller/index': 'src/batch-settlement/seller/index.ts',
    'tab/index': 'src/tab/index.ts',
    'tab/seller/index': 'src/tab/seller/index.ts',
  },
  format: ['esm', 'cjs'],
  dts: true,
  clean: true,
  minify: true,
  splitting: false,
  sourcemap: false,
  target: 'es2022',
  external: [
    // Solana
    '@solana/web3.js',
    '@solana/spl-token',
    '@solana/wallet-adapter-base',
    // EVM (optional - only needed for advanced usage)
    'viem',
    // React (optional)
    'react',
    'react-dom',
    // Stripe (optional - only needed for stripePayTo)
    'stripe',
    // x402 upstream (batch-settlement)
    '@x402/core',
    '@x402/evm',
    // Dexter Account kit (optional peer, loaded lazily by the Tab entries)
    '@dexterai/account',
    '@dexterai/account/tabs',
  ],
  // The ads-types package is ESM-only. Bundle its one runtime constant so the
  // documented CommonJS server entrypoint remains require()-able.
  noExternal: ['@dexterai/x402-ads-types'],
});
