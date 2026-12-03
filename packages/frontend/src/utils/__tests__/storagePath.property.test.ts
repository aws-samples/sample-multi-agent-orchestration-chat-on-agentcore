import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import { isStoragePath, storageBasename, storageDirname } from '../storagePath';

const segmentArb = fc.stringMatching(/^[^/]{1,8}$/);
const filePathArb = fc
  .array(segmentArb, { minLength: 1, maxLength: 5 })
  .map((s) => `/${s.join('/')}`);

describe('storagePath (property-based)', () => {
  it('splits a file path into dirname and basename that join back to it', () => {
    fc.assert(
      fc.property(filePathArb, (path) => {
        const dir = storageDirname(path);
        const base = storageBasename(path);
        expect(base).not.toContain('/');
        expect(dir === '/' ? `/${base}` : `${dir}/${base}`).toBe(path);
        expect(isStoragePath(dir)).toBe(true);
      }),
      { numRuns: 500 }
    );
  });
});
