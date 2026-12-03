import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import {
  buildCronExpression,
  getMinimumIntervalMinutes,
  parseCronExpression,
  validateScheduleInterval,
  MINIMUM_INTERVAL_MINUTES,
  type CronFields,
} from '../cronUtils';

type Field = { text: string; values: Set<number> };

const range = (from: number, to: number, step = 1): number[] => {
  const out: number[] = [];
  for (let v = from; v <= to; v += step) out.push(v);
  return out;
};

/** One comma-separated element of a minute/hour field together with the values it matches. */
const fieldPartArb = (max: number): fc.Arbitrary<Field> => {
  const n = fc.integer({ min: 0, max });
  const step = fc.integer({ min: 1, max: max + 1 });
  const ordered = fc.tuple(n, n).map(([a, b]) => (a <= b ? [a, b] : [b, a]));
  return fc.oneof(
    fc.constant({ text: '*', values: new Set(range(0, max)) }),
    n.map((v) => ({ text: `${v}`, values: new Set([v]) })),
    ordered.map(([a, b]) => ({ text: `${a}-${b}`, values: new Set(range(a, b)) })),
    step.map((s) => ({ text: `*/${s}`, values: new Set(range(0, max, s)) })),
    fc.tuple(n, step).map(([a, s]) => ({ text: `${a}/${s}`, values: new Set(range(a, max, s)) })),
    fc
      .tuple(ordered, step)
      .map(([[a, b], s]) => ({ text: `${a}-${b}/${s}`, values: new Set(range(a, b, s)) }))
  );
};

const fieldArb = (max: number): fc.Arbitrary<Field> =>
  fc.array(fieldPartArb(max), { minLength: 1, maxLength: 3 }).map((parts) => ({
    text: parts.map((p) => p.text).join(','),
    values: new Set(parts.flatMap((p) => [...p.values])),
  }));

/** Brute force: smallest distance between two fires over two days. */
function trueMinimumGap(minutes: Set<number>, hours: Set<number>): number {
  const fires: number[] = [];
  for (let t = 0; t < 2 * 24 * 60; t++) {
    if (minutes.has(t % 60) && hours.has(Math.floor(t / 60) % 24)) fires.push(t);
  }
  if (fires.length <= 2) return 24 * 60;
  let gap = Infinity;
  for (let i = 1; i < fires.length; i++) gap = Math.min(gap, fires[i] - fires[i - 1]);
  return gap;
}

describe('getMinimumIntervalMinutes (property-based)', () => {
  it('equals the brute-force minimum gap between fires of a cron schedule', () => {
    fc.assert(
      fc.property(fieldArb(59), fieldArb(23), (minute, hour) => {
        const expression = `${minute.text} ${hour.text} * * ? *`;
        expect(getMinimumIntervalMinutes(expression)).toBe(
          trueMinimumGap(minute.values, hour.values)
        );
      }),
      { numRuns: 500 }
    );
  });

  it('classifies every schedule that fires twice within 10 minutes as too-short', () => {
    fc.assert(
      fc.property(fieldArb(59), fieldArb(23), (minute, hour) => {
        fc.pre(trueMinimumGap(minute.values, hour.values) < MINIMUM_INTERVAL_MINUTES);
        expect(validateScheduleInterval(`cron(${minute.text} ${hour.text} * * ? *)`)).toBe(
          'too-short'
        );
      }),
      { numRuns: 300 }
    );
  });

  it('converts rate() expressions to minutes', () => {
    const units = { minute: 1, hour: 60, day: 1440 } as const;
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 1000 }),
        fc.constantFrom(...(Object.keys(units) as (keyof typeof units)[])),
        (value, unit) => {
          const suffix = value === 1 ? '' : 's';
          expect(getMinimumIntervalMinutes(`rate(${value} ${unit}${suffix})`)).toBe(
            value * units[unit]
          );
        }
      )
    );
  });
});

describe('parseCronExpression / buildCronExpression (property-based)', () => {
  const tokenArb = fc.stringMatching(/^[0-9A-Z*?,/#LW-]{1,8}$/);
  const fieldsArb: fc.Arbitrary<CronFields> = fc.record({
    minute: tokenArb,
    hour: tokenArb,
    dayOfMonth: tokenArb,
    month: tokenArb,
    dayOfWeek: tokenArb,
    year: tokenArb,
  });

  it('round-trips fields through build and parse', () => {
    fc.assert(
      fc.property(fieldsArb, (fields) => {
        expect(parseCronExpression(buildCronExpression(fields))).toEqual(fields);
      })
    );
  });

  it('ignores surrounding and repeated whitespace', () => {
    const ws = fc.stringMatching(/^[ \t]{1,3}$/);
    fc.assert(
      fc.property(fieldsArb, ws, ws, (fields, sep, pad) => {
        const spaced = `${pad}${Object.values(fields).join(sep)}${pad}`;
        expect(parseCronExpression(spaced)).toEqual(fields);
      })
    );
  });
});
