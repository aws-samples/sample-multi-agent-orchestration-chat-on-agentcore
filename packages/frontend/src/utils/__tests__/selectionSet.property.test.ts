import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import { rangeSelect, removePaths, togglePath } from '../selectionSet';

const pathArb = fc.constantFrom('/a', '/b', '/c', '/d', '/e', '/f');
const setArb = fc.uniqueArray(pathArb).map((paths) => new Set(paths));
const orderArb = fc.uniqueArray(pathArb, { minLength: 1 });

describe('selectionSet (property-based)', () => {
  it('togglePath is an involution and never mutates its input', () => {
    fc.assert(
      fc.property(setArb, pathArb, (selected, path) => {
        const before = [...selected];
        const toggled = togglePath(selected, path);
        expect(toggled.has(path)).toBe(!selected.has(path));
        expect(togglePath(toggled, path)).toEqual(selected);
        expect([...selected]).toEqual(before);
      })
    );
  });

  it('rangeSelect adds exactly the inclusive range between anchor and target', () => {
    fc.assert(
      fc.property(setArb, orderArb, pathArb, pathArb, (selected, order, anchor, target) => {
        const result = rangeSelect(selected, order, anchor, target);
        const a = order.indexOf(anchor);
        const b = order.indexOf(target);
        const added = a === -1 || b === -1 ? [] : order.slice(Math.min(a, b), Math.max(a, b) + 1);
        expect(result).toEqual(new Set([...selected, ...added]));
        expect(rangeSelect(selected, order, target, anchor)).toEqual(result);
      })
    );
  });

  it('removePaths is set difference', () => {
    fc.assert(
      fc.property(setArb, fc.array(pathArb), (selected, paths) => {
        const result = removePaths(selected, paths);
        expect(result).toEqual(new Set([...selected].filter((p) => !paths.includes(p))));
      })
    );
  });
});
