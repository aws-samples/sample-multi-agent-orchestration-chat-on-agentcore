import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import { formatBytes } from '../formatBytes';

const UNITS = { B: 1, KB: 1024, MB: 1024 ** 2, GB: 1024 ** 3 } as const;

const parse = (text: string) => {
  const [value, unit] = text.split(' ') as [string, keyof typeof UNITS];
  return { value: Number(value), unit };
};

const sizeArb = fc.oneof(
  fc.integer({ min: 0, max: 2 ** 40 }),
  fc.constantFrom(1023, 1024, 1024 ** 2 - 1, 1024 ** 2 - 52, 1024 ** 3 - 1, 1024 ** 3)
);

describe('formatBytes (property-based)', () => {
  it.each(['MB', 'GB'] as const)(
    'never shows 1024 or more of a unit that has a larger tier (maxUnit %s)',
    (maxUnit) => {
      const topUnit = maxUnit;
      fc.assert(
        fc.property(sizeArb, (bytes) => {
          const { value, unit } = parse(formatBytes(bytes, { maxUnit }));
          if (unit !== topUnit) expect(value).toBeLessThan(1024);
        }),
        { numRuns: 1000 }
      );
    }
  );

  it('stays within rounding error of the real size', () => {
    fc.assert(
      fc.property(
        sizeArb,
        fc.constantFrom('MB', 'GB') as fc.Arbitrary<'MB' | 'GB'>,
        (bytes, maxUnit) => {
          const { value, unit } = parse(formatBytes(bytes, { maxUnit }));
          expect(Math.abs(value * UNITS[unit] - bytes)).toBeLessThanOrEqual(0.05 * UNITS[unit]);
        }
      ),
      { numRuns: 1000 }
    );
  });

  it('is monotonic in the byte count', () => {
    const toBytes = (text: string) => {
      const { value, unit } = parse(text);
      return value * UNITS[unit];
    };
    fc.assert(
      fc.property(sizeArb, sizeArb, (a, b) => {
        const [lo, hi] = a <= b ? [a, b] : [b, a];
        expect(toBytes(formatBytes(lo, { maxUnit: 'GB' }))).toBeLessThanOrEqual(
          toBytes(formatBytes(hi, { maxUnit: 'GB' }))
        );
      }),
      { numRuns: 1000 }
    );
  });
});

describe('formatBytes regressions found by property-based tests', () => {
  it('rolls over to the next unit when rounding reaches 1024', () => {
    expect(formatBytes(1024 ** 2 - 1)).toBe('1.0 MB');
    expect(formatBytes(1024 ** 3 - 1, { maxUnit: 'GB' })).toBe('1.0 GB');
    expect(formatBytes(1024 ** 3 - 1)).toBe('1024.0 MB');
  });
});
