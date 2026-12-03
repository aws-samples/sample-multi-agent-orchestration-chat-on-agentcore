import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import { pathsInRect, rectFromPoints, type ItemRect } from '../marqueeSelection';

const coord = fc.integer({ min: -500, max: 500 });
const size = fc.integer({ min: 1, max: 300 });
const itemsArb = fc.uniqueArray(
  fc.record({
    path: fc.string({ minLength: 1, maxLength: 4 }),
    left: coord,
    top: coord,
    width: size,
    height: size,
  }),
  { selector: (item) => item.path, maxLength: 10 }
);

describe('marqueeSelection (property-based)', () => {
  it('rectFromPoints is independent of drag direction and contains both points', () => {
    fc.assert(
      fc.property(coord, coord, coord, coord, (x1, y1, x2, y2) => {
        const rect = rectFromPoints(x1, y1, x2, y2);
        expect(rectFromPoints(x2, y2, x1, y1)).toEqual(rect);
        expect(rect.width).toBeGreaterThanOrEqual(0);
        expect(rect.height).toBeGreaterThanOrEqual(0);
        for (const [x, y] of [
          [x1, y1],
          [x2, y2],
        ]) {
          expect(x).toBeGreaterThanOrEqual(rect.left);
          expect(x).toBeLessThanOrEqual(rect.left + rect.width);
          expect(y).toBeGreaterThanOrEqual(rect.top);
          expect(y).toBeLessThanOrEqual(rect.top + rect.height);
        }
      })
    );
  });

  it('hits exactly the items the marquee reaches into, in input order', () => {
    // The marquee's closed span must reach into the item's open span. A
    // zero-width/height marquee (straight horizontal or vertical drag) still
    // selects the rows it crosses; touching only an item's edge does not.
    const meets = (start: number, end: number, itemStart: number, itemEnd: number) =>
      start === end
        ? itemStart < start && start < itemEnd
        : Math.max(start, itemStart) < Math.min(end, itemEnd);

    fc.assert(
      fc.property(coord, coord, coord, coord, itemsArb, (x1, y1, x2, y2, items) => {
        const rect = rectFromPoints(x1, y1, x2, y2);
        const expected = items.filter(
          (item: ItemRect) =>
            meets(rect.left, rect.left + rect.width, item.left, item.left + item.width) &&
            meets(rect.top, rect.top + rect.height, item.top, item.top + item.height)
        );
        expect(pathsInRect(rect, items)).toEqual(expected.map((item) => item.path));
      }),
      { numRuns: 500 }
    );
  });
});
