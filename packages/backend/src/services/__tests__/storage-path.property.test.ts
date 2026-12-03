import fc from 'fast-check';
import { normalizePath } from '../storage-path.js';

/** A storage key segment as the listing API returns it (no `/`, no `%`). */
const segmentArb = fc.stringMatching(/^[A-Za-z0-9 ._\-()\u3042-\u3093]{1,12}$/);

const relativeKeyArb = fc
  .array(fc.oneof(segmentArb, fc.constantFrom('tmp', 'ws', 'development')), {
    minLength: 1,
    maxLength: 5,
  })
  .map((segments) => segments.join('/'))
  .filter((key) => !/^tmp\/ws(\/|$)/.test(key));

const noisyPathArb = fc.oneof(
  fc.string({ maxLength: 60 }),
  fc
    .array(fc.constantFrom('/', '//', 'tmp', 'ws', 'a', '%2F', '%252F', '%'), { maxLength: 8 })
    .map((parts) => parts.join(''))
);

describe('normalizePath (property-based)', () => {
  it('maps every path returned by the listing API back to the same key', () => {
    fc.assert(
      fc.property(relativeKeyArb, fc.boolean(), (key, trailingSlash) => {
        expect(normalizePath(`/${key}${trailingSlash ? '/' : ''}`)).toBe(key);
      }),
      { numRuns: 500 }
    );
  });

  it('is idempotent on listing paths', () => {
    fc.assert(
      fc.property(relativeKeyArb, (key) => {
        const once = normalizePath(`/${key}`);
        expect(normalizePath(once)).toBe(once);
      }),
      { numRuns: 300 }
    );
  });

  it('strips the agent workspace mount prefix from hallucinated local paths', () => {
    fc.assert(
      fc.property(relativeKeyArb, (key) => {
        expect(normalizePath(`/tmp/ws/${key}`)).toBe(key);
        expect(normalizePath(encodeURIComponent(`/tmp/ws/${key}`))).toBe(key);
      }),
      { numRuns: 300 }
    );
  });

  it('never returns a path with a leading or trailing slash', () => {
    fc.assert(
      fc.property(noisyPathArb, (input) => {
        const result = normalizePath(input);
        expect(result.startsWith('/')).toBe(false);
        expect(result.endsWith('/')).toBe(false);
      }),
      { numRuns: 500 }
    );
  });
});

describe('normalizePath regressions found by property-based tests', () => {
  it.each([
    ['/tmp/a.txt', 'tmp/a.txt'],
    ['/tmp/tmp/a.txt', 'tmp/tmp/a.txt'],
    ['/tmp/ws/a.txt', 'a.txt'],
    ['/tmp/ws', ''],
    ['tmp/ws//a', 'a'],
  ])('%s -> %s', (input, expected) => {
    expect(normalizePath(input)).toBe(expected);
  });
});
