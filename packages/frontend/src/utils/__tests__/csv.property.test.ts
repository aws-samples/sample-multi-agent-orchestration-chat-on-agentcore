import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import { parseDelimited } from '../csv';

const delimiterArb = fc.constantFrom(',', '\t', ';', '|');

const cellArb = fc.oneof(
  fc.string({ maxLength: 8 }),
  fc
    .array(fc.constantFrom('a', ' ', '"', ',', '\t', ';', '|', '\n', '\r', '\r\n', 'あ'), {
      maxLength: 6,
    })
    .map((parts) => parts.join(''))
);

const rowsArb = fc.array(fc.array(cellArb, { minLength: 1, maxLength: 5 }), {
  minLength: 1,
  maxLength: 6,
});

/** RFC 4180 writer: quote a field when it contains the delimiter, a quote or a line break. */
const serialize = (
  rows: string[][],
  delimiter: string,
  newline: string,
  alwaysQuote: boolean,
  trailingNewline: boolean
): string => {
  const quote = (cell: string) =>
    alwaysQuote || cell === '' || /["\r\n]/.test(cell) || cell.includes(delimiter)
      ? `"${cell.replace(/"/g, '""')}"`
      : cell;
  const body = rows.map((row) => row.map(quote).join(delimiter)).join(newline);
  return trailingNewline ? body + newline : body;
};

describe('parseDelimited (property-based)', () => {
  it('parses back exactly what an RFC 4180 writer produced', () => {
    fc.assert(
      fc.property(
        rowsArb,
        delimiterArb,
        fc.constantFrom('\n', '\r\n'),
        fc.boolean(),
        fc.boolean(),
        (rows, delimiter, newline, alwaysQuote, trailingNewline) => {
          const text = serialize(rows, delimiter, newline, alwaysQuote, trailingNewline);
          expect(parseDelimited(text, delimiter, Number.MAX_SAFE_INTEGER)).toEqual({
            rows,
            hasMore: false,
          });
        }
      ),
      { numRuns: 1000 }
    );
  });

  it('returns a prefix of the full parse and reports whether rows were cut off', () => {
    fc.assert(
      fc.property(
        rowsArb,
        delimiterArb,
        fc.boolean(),
        fc.integer({ min: 1, max: 8 }),
        (rows, delimiter, trailingNewline, maxRows) => {
          const text = serialize(rows, delimiter, '\n', false, trailingNewline);
          const full = parseDelimited(text, delimiter, Number.MAX_SAFE_INTEGER).rows;
          const limited = parseDelimited(text, delimiter, maxRows);
          expect(limited.rows).toEqual(full.slice(0, maxRows));
          expect(limited.hasMore).toBe(full.length > maxRows);
        }
      ),
      { numRuns: 1000 }
    );
  });

  it('never throws and never returns more than maxRows rows for arbitrary text', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 80 }), fc.integer({ min: 1, max: 5 }), (text, maxRows) => {
        const { rows } = parseDelimited(text, ',', maxRows);
        expect(rows.length).toBeLessThanOrEqual(maxRows);
      }),
      { numRuns: 500 }
    );
  });
});

describe('parseDelimited regressions found by property-based tests', () => {
  it('keeps a final row that is a single quoted empty field', () => {
    expect(parseDelimited('a\n""', ',', 10)).toEqual({ rows: [['a'], ['']], hasMore: false });
    expect(parseDelimited('""', ',', 10)).toEqual({ rows: [['']], hasMore: false });
  });
});
