/**
 * THE GATE THAT POLICED A DUPLICATION, AND THE DUPLICATION IT POLICED, ARE BOTH GONE (2026-08-31).
 *
 * `VmCostEstimate`, `CostSummary` and `CostTrend` were declared in `@idlezero/contracts` AND again in
 * `cost-shared/cost-types.ts`. Both copies drifted within one week — `storageIncomplete` was added here and not
 * there, so a marker saying "this number is approximate" was computed, carried through the service, returned by
 * the endpoint, and dropped at the boundary; `estimatePartial` then went the other way. A compile-time parity
 * check was built, and it worked: it caught the second drift the day it was written.
 *
 * But a gate that compares two definitions is a tax on keeping two definitions. `cost-types.ts` now RE-EXPORTS the
 * contract's, so there is one, and nothing left to compare. What remains here is the check that the duplication
 * has not quietly returned — which is a much smaller thing to guard, and the only thing still worth guarding.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const COST_TYPES = join(__dirname, 'cost-types.ts');

describe('the cost shapes have exactly ONE definition', () => {
  const text = readFileSync(COST_TYPES, 'utf8');

  it('reads the file at all (a scan over nothing would pass vacuously)', () => {
    expect(text.length).toBeGreaterThan(200);
    expect(text).toContain('@idlezero/contracts'); // the import that makes one definition possible
  });

  it.each(['VmCostEstimate', 'CostSummary', 'CostTrend'])(
    '%s is re-exported from the contract, never re-declared here',
    (name) => {
      // A re-declaration is what brought back the drift last time; the import is what makes it impossible.
      expect(text).not.toMatch(new RegExp(`^export interface ${name}\\b`, 'm'));
      expect(text).toMatch(new RegExp(`\\b${name}\\b`)); // …and it is still exported, so no consumer had to move
    },
  );
});
