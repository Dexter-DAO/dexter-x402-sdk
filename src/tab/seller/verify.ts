/**
 * Seller-side refusals the middleware and the meter raise themselves.
 *
 * Voucher verification is the kit's `verifyTabVoucher` (signature, voucher
 * key, forward rule, quantities, cap, `notAfter`, sequence, and the voucher
 * key's last billable moment) over the Tab read with `readTab`. There is no
 * session registration to parse: the Tab on chain is the registration.
 */

export class ScopeViolationError extends Error {
  constructor(
    public readonly reason: 'cumulative_exceeds_cap' | 'non_monotonic',
    detail?: string,
  ) {
    super(`Scope violation: ${reason}${detail ? ` (${detail})` : ''}`);
    this.name = 'ScopeViolationError';
  }
}
