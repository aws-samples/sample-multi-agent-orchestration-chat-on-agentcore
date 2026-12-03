import { describe, it, expect, vi } from 'vitest';
import fc from 'fast-check';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Readable } from 'stream';
import type { S3Client } from '@aws-sdk/client-s3';
import { S3WorkspaceSync } from '../src/s3-workspace-sync.js';
import { isSafeRelativeKey, validateStoragePath } from '../src/utils/path-validator.js';
import { PathValidationError } from '../src/errors.js';

const segmentArb = fc.oneof(
  fc.constantFrom('..', '.', 'a', 'b.txt', 'データ', 'x..y'),
  fc.stringMatching(/^[a-z0-9._-]{1,6}$/)
);

const storagePathArb = fc.oneof(
  fc.array(segmentArb, { maxLength: 6 }).map((s) => s.join('/')),
  fc.string({ maxLength: 40 }),
  fc.string({ unit: 'binary', maxLength: 40 })
);

describe('validateStoragePath (property-based)', () => {
  it('only accepts paths that stay inside the base directory once joined', () => {
    fc.assert(
      fc.property(storagePathArb, (p) => {
        try {
          validateStoragePath(p);
        } catch (error) {
          expect(error).toBeInstanceOf(PathValidationError);
          return;
        }
        const joined = path.posix.join('/base', p);
        expect(joined === '/base' || joined.startsWith('/base/')).toBe(true);
        // eslint-disable-next-line no-control-regex
        expect(p).not.toMatch(/[\x00-\x1F\x7F\\]/);
        expect(Buffer.byteLength(p, 'utf8')).toBeLessThanOrEqual(1024);
      }),
      { numRuns: 1000 }
    );
  });

  it('throws only PathValidationError for arbitrary (also non-string) input', () => {
    fc.assert(
      fc.property(fc.anything(), (value) => {
        try {
          validateStoragePath(value as string);
        } catch (error) {
          expect(error).toBeInstanceOf(PathValidationError);
        }
      }),
      { numRuns: 300 }
    );
  });
});

function createMockS3Client(keys: string[]) {
  return {
    send: vi.fn(async (command: { constructor: { name: string }; input: { Key?: string } }) => {
      if (command.constructor.name === 'ListObjectsV2Command') {
        return {
          Contents: keys.map((Key) => ({ Key, Size: 1, ETag: `"${Key}"` })),
          IsTruncated: false,
        };
      }
      if (command.constructor.name === 'GetObjectCommand') {
        return { Body: Readable.from(Buffer.from('x')) };
      }
      throw new Error(`Unmocked S3 command: ${command.constructor.name}`);
    }),
  } as unknown as S3Client;
}

const listFiles = (dir: string): string[] =>
  fs
    .readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => path.join(e.parentPath, e.name));

describe('isSafeRelativeKey (property-based)', () => {
  it('only accepts keys that resolve to a file strictly inside the workspace', () => {
    fc.assert(
      fc.property(storagePathArb, (rel) => {
        if (!isSafeRelativeKey(rel)) return;
        const joined = path.posix.join('/ws', rel);
        expect(joined.startsWith('/ws/')).toBe(true);
        expect(path.posix.relative('/ws', joined)).toBe(rel);
      }),
      { numRuns: 1000 }
    );
  });
});

describe('S3WorkspaceSync.pull (property-based)', () => {
  it('never writes outside workspaceDir, whatever object keys exist under the prefix', async () => {
    const keyArb = fc.array(segmentArb, { minLength: 1, maxLength: 6 }).map((s) => s.join('/'));
    // No safe key may be a directory of another one (a file and a folder
    // cannot share a local path).
    const fileSetArb = fc
      .uniqueArray(keyArb, { minLength: 1, maxLength: 4 })
      .filter((rels) =>
        rels.every((a) =>
          rels.every(
            (b) => a === b || !path.posix.normalize(b).startsWith(`${path.posix.normalize(a)}/`)
          )
        )
      );
    await fc.assert(
      fc.asyncProperty(fileSetArb, async (rels) => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pbt-sync-'));
        const workspaceDir = path.join(root, 'a', 'b', 'c', 'ws');
        try {
          const sync = new S3WorkspaceSync({
            bucket: 'bucket',
            prefix: 'users/u/',
            workspaceDir,
            s3Client: createMockS3Client(rels.map((r) => `users/u/${r}`)),
            logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
          });
          const result = await sync.pull();
          expect(result.success).toBe(true);
          for (const rel of rels.filter(isSafeRelativeKey)) {
            expect(fs.existsSync(path.join(workspaceDir, rel))).toBe(true);
          }
          for (const file of listFiles(root)) {
            expect(file.startsWith(workspaceDir + path.sep)).toBe(true);
          }
        } finally {
          fs.rmSync(root, { recursive: true, force: true });
        }
      }),
      { numRuns: 60 }
    );
  });
});
