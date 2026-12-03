import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import { settleWithConcurrency } from '../settleWithConcurrency';

describe('settleWithConcurrency (property-based)', () => {
  it('settles every item in input order without exceeding the limit', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.record({ delay: fc.nat(3), fails: fc.boolean() }), { maxLength: 12 }),
        fc.integer({ min: -1, max: 6 }),
        async (items, limit) => {
          let inFlight = 0;
          let peak = 0;
          const results = await settleWithConcurrency(items, limit, async (item) => {
            inFlight++;
            peak = Math.max(peak, inFlight);
            await new Promise((resolve) => setTimeout(resolve, item.delay));
            inFlight--;
            if (item.fails) throw item;
            return item;
          });

          expect(peak).toBeLessThanOrEqual(Math.max(1, limit));
          expect(results).toHaveLength(items.length);
          results.forEach((result, i) => {
            expect(result).toEqual(
              items[i].fails
                ? { status: 'rejected', reason: items[i] }
                : { status: 'fulfilled', value: items[i] }
            );
          });
        }
      ),
      { numRuns: 100 }
    );
  });
});
