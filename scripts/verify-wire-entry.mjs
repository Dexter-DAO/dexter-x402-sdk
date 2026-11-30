#!/usr/bin/env node
// Prove the built @dexterai/x402/wire entry carries no Vault, Tab, adapter or
// wallet code, so a consumer of /wire never needs @dexterai/vault installed.
// - The JavaScript bundles must import nothing relative and no forbidden package.
// - The type files may share type-only chunks; every chunk they reach is checked too.
import { readFileSync } from 'node:fs';
import { dirname, join, normalize } from 'node:path';

const FORBIDDEN_PACKAGES = ['@dexterai/vault', '@solana/web3.js', '@solana/spl-token', 'viem', 'tweetnacl', '@x402/evm'];
const importSpecifiers = (text) => [...text.matchAll(/(?:from|import|require\()\s*['"]([^'"]+)['"]/g)].map((m) => m[1]);
let failed = false;
const fail = (message) => { console.error(message); failed = true; };

function read(file) {
  try { return readFileSync(file, 'utf8'); } catch { console.error(`missing ${file}; run the build first`); process.exit(1); }
}

for (const file of ['dist/wire/index.js', 'dist/wire/index.cjs']) {
  for (const spec of importSpecifiers(read(file))) {
    if (spec.startsWith('.')) fail(`${file} imports ${spec}; the wire bundle must be self-contained`);
    if (FORBIDDEN_PACKAGES.some((pkg) => spec === pkg || spec.startsWith(`${pkg}/`))) fail(`${file} imports ${spec}`);
  }
}

for (const entry of ['dist/wire/index.d.ts', 'dist/wire/index.d.cts']) {
  const seen = new Set();
  const queue = [normalize(entry)];
  while (queue.length) {
    const file = queue.shift();
    if (seen.has(file)) continue;
    seen.add(file);
    for (const spec of importSpecifiers(read(file))) {
      if (spec.startsWith('.')) {
        queue.push(normalize(join(dirname(file), spec.replace(/\.c?js$/, file.endsWith('.d.cts') ? '.d.cts' : '.d.ts'))));
      } else if (FORBIDDEN_PACKAGES.some((pkg) => spec === pkg || spec.startsWith(`${pkg}/`))) {
        fail(`${file} (reached from ${entry}) imports ${spec}`);
      }
    }
  }
}

const mod = await import(new URL('../dist/wire/index.js', import.meta.url));
for (const name of ['parsePaymentRequired', 'encodePaymentPayload', 'decodePaymentResponse', 'X402WireError']) {
  if (typeof mod[name] !== 'function') fail(`dist/wire/index.js does not export ${name}`);
}
if (failed) process.exit(1);
console.log('@dexterai/x402/wire: self-contained JavaScript, type chain free of vault and wallet packages, exports present.');
