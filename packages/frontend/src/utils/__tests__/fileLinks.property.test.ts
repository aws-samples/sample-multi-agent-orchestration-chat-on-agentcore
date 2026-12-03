import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import { hasInAppFileLink } from '../fileLinks';

const segmentArb = fc.stringMatching(/^[A-Za-z0-9_.-]{1,8}$/);
const spacedSegmentArb = fc.stringMatching(/^[A-Za-z0-9_.-]{1,4}( [A-Za-z0-9_-]{1,4}){0,2}$/);
const pathArb = (segment: fc.Arbitrary<string>) =>
  fc.array(segment, { minLength: 1, maxLength: 3 }).map((s) => `/${s.join('/')}`);
const videoExt = fc.constantFrom('.mp4', '.webm', '.MOV', '.mkv');
const fileExt = fc.constantFrom('.png', '.md', '.pdf', '.csv');

const linkArb = (path: fc.Arbitrary<string>) =>
  fc
    .tuple(
      fc.string({ maxLength: 10 }).filter((t) => !/[[\]]/.test(t)),
      path,
      fc.boolean()
    )
    .map(([text, href, angle]) =>
      angle || href.includes(' ') ? `[${text}](<${href}>)` : `[${text}](${href})`
    );

describe('hasInAppFileLink (property-based)', () => {
  it('detects any storage file link, also in the angle-bracket form', () => {
    fc.assert(
      fc.property(
        fc.tuple(pathArb(spacedSegmentArb), fileExt).map(([p, ext]) => p + ext),
        (href) => {
          fc.pre(!href.startsWith('/api/'));
          expect(hasInAppFileLink(`see [f](<${href}>)`)).toBe(true);
        }
      )
    );
  });

  it('ignores storage video links, also in the angle-bracket form', () => {
    fc.assert(
      fc.property(
        fc
          .tuple(pathArb(spacedSegmentArb), videoExt)
          .chain(([p, ext]) => linkArb(fc.constant(p + ext))),
        (markdown) => {
          expect(hasInAppFileLink(markdown)).toBe(false);
        }
      )
    );
  });

  it('ignores external, protocol-relative and API links', () => {
    fc.assert(
      fc.property(
        fc.constantFrom('https://example.com', '//cdn.example.com', '/api'),
        pathArb(segmentArb),
        (prefix, path) => {
          expect(hasInAppFileLink(`[x](${prefix}${path})`)).toBe(false);
        }
      )
    );
  });
});

describe('hasInAppFileLink regressions found by property-based tests', () => {
  it('reads the whole angle-bracket target when it contains spaces', () => {
    expect(hasInAppFileLink('[clip](</my videos/demo clip.mp4>)')).toBe(false);
    expect(hasInAppFileLink('[doc](</my docs/report v2.pdf>)')).toBe(true);
  });
});
