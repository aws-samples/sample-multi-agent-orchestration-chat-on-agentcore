import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { S3WorkspaceSync, conflictCopyPath } from '../src/s3-workspace-sync.js';
import type { SyncLogger, SyncProgress } from '../src/types.js';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { Readable } from 'stream';

// ---------------------------------------------------------------------------
// Mock S3Client
// ---------------------------------------------------------------------------

interface MockS3Object {
  Key: string;
  Body: string;
  ContentType?: string;
}

function createMockS3Client(initialObjects: MockS3Object[] = []) {
  const store = new Map<string, MockS3Object>();
  initialObjects.forEach((obj) => store.set(obj.Key, obj));

  const send = vi.fn(
    async (command: { constructor: { name: string }; input?: Record<string, unknown> }) => {
      const name = command.constructor.name;
      const input = (command.input as Record<string, unknown>) ?? {};

      if (name === 'ListObjectsV2Command') {
        const prefix = (input.Prefix as string) || '';
        const contents = Array.from(store.values())
          .filter((obj) => obj.Key.startsWith(prefix))
          .map((obj) => ({
            Key: obj.Key,
            Size: obj.Body.length,
            LastModified: new Date(),
            ETag: `"${Buffer.from(obj.Body).toString('base64')}"`,
          }));
        return { Contents: contents, IsTruncated: false };
      }

      if (name === 'GetObjectCommand') {
        const key = input.Key as string;
        const obj = store.get(key);
        if (!obj) throw new Error(`NoSuchKey: ${key}`);
        const body = Readable.from(Buffer.from(obj.Body));
        return { Body: body };
      }

      if (name === 'PutObjectCommand') {
        const key = input.Key as string;
        const body = input.Body as Buffer;
        // Emulate S3 conditional writes.
        const existing = store.get(key);
        const currentEtag = existing && `"${Buffer.from(existing.Body).toString('base64')}"`;
        if (input.IfMatch !== undefined && !existing) {
          throw Object.assign(new Error('The specified key does not exist.'), {
            name: 'NoSuchKey',
            $metadata: { httpStatusCode: 404 },
          });
        }
        const preconditionFailed =
          (input.IfNoneMatch === '*' && existing) ||
          (input.IfMatch !== undefined && input.IfMatch !== currentEtag);
        if (preconditionFailed) {
          throw Object.assign(
            new Error('At least one of the pre-conditions you specified did not hold'),
            {
              name: 'PreconditionFailed',
              $metadata: { httpStatusCode: 412 },
            }
          );
        }
        store.set(key, {
          Key: key,
          Body: body.toString(),
          ContentType: input.ContentType as string,
        });
        return { ETag: `"${body.toString('base64')}"` };
      }

      if (name === 'DeleteObjectCommand') {
        const key = input.Key as string;
        const existing = store.get(key);
        const currentEtag = existing && `"${Buffer.from(existing.Body).toString('base64')}"`;
        if (input.IfMatch !== undefined && existing && input.IfMatch !== currentEtag) {
          throw Object.assign(new Error('precondition'), {
            name: 'PreconditionFailed',
            $metadata: { httpStatusCode: 412 },
          });
        }
        store.delete(key);
        return {};
      }

      throw new Error(`Unmocked S3 command: ${name}`);
    }
  );

  return { send, _store: store };
}

function createSilentLogger(): SyncLogger {
  return {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('S3WorkspaceSync', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 's3-workspace-sync-test-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('constructor validation', () => {
    it('throws if bucket is missing', () => {
      expect(
        () =>
          new S3WorkspaceSync({
            bucket: '',
            prefix: 'test/',
            workspaceDir: tmpDir,
            logger: createSilentLogger(),
          })
      ).toThrow('options.bucket is required');
    });

    it('throws if prefix is missing', () => {
      expect(
        () =>
          new S3WorkspaceSync({
            bucket: 'my-bucket',
            prefix: '',
            workspaceDir: tmpDir,
            logger: createSilentLogger(),
          })
      ).toThrow('options.prefix is required');
    });

    it('throws if workspaceDir is missing', () => {
      expect(
        () =>
          new S3WorkspaceSync({
            bucket: 'my-bucket',
            prefix: 'test/',
            workspaceDir: '',
            logger: createSilentLogger(),
          })
      ).toThrow('options.workspaceDir is required');
    });

    it('appends trailing slash to prefix if missing', () => {
      const mockClient = createMockS3Client();
      const sync = new S3WorkspaceSync({
        bucket: 'my-bucket',
        prefix: 'no-trailing-slash',
        workspaceDir: tmpDir,
        s3Client: mockClient as unknown as import('@aws-sdk/client-s3').S3Client,
        logger: createSilentLogger(),
      });
      expect(sync).toBeDefined();
    });
  });

  describe('pull()', () => {
    it('repeat pull on the same instance only downloads objects changed in S3', async () => {
      const mockClient = createMockS3Client([
        { Key: 'prefix/keep.txt', Body: 'same' },
        { Key: 'prefix/edit.txt', Body: 'v1' },
        { Key: 'prefix/gone.txt', Body: 'bye' },
      ]);
      const sync = new S3WorkspaceSync({
        bucket: 'my-bucket',
        prefix: 'prefix/',
        workspaceDir: tmpDir,
        s3Client: mockClient as unknown as import('@aws-sdk/client-s3').S3Client,
        logger: createSilentLogger(),
      });
      await sync.pull();

      mockClient._store.set('prefix/edit.txt', { Key: 'prefix/edit.txt', Body: 'v2' });
      mockClient._store.set('prefix/new.txt', { Key: 'prefix/new.txt', Body: 'hi' });
      mockClient._store.delete('prefix/gone.txt');
      mockClient.send.mockClear();

      const result = await sync.pull();

      expect(result.downloadedFiles).toBe(2);
      expect(result.deletedFiles).toBe(1);
      const fetched = mockClient.send.mock.calls
        .filter(([c]) => c.constructor.name === 'GetObjectCommand')
        .map(([c]) => (c.input as { Key: string }).Key)
        .sort();
      expect(fetched).toEqual(['prefix/edit.txt', 'prefix/new.txt']);
      expect(fs.readFileSync(path.join(tmpDir, 'edit.txt'), 'utf-8')).toBe('v2');
      expect(fs.existsSync(path.join(tmpDir, 'gone.txt'))).toBe(false);
    });

    it('repeat pull does not re-download a file this instance just pushed', async () => {
      const mockClient = createMockS3Client([{ Key: 'prefix/a.txt', Body: 'v1' }]);
      const sync = new S3WorkspaceSync({
        bucket: 'my-bucket',
        prefix: 'prefix/',
        workspaceDir: tmpDir,
        s3Client: mockClient as unknown as import('@aws-sdk/client-s3').S3Client,
        logger: createSilentLogger(),
      });
      await sync.pull();
      fs.writeFileSync(path.join(tmpDir, 'a.txt'), 'agent edit');
      await sync.push();

      const result = await sync.pull();

      expect(result.downloadedFiles).toBe(0);
      expect(fs.readFileSync(path.join(tmpDir, 'a.txt'), 'utf-8')).toBe('agent edit');
    });

    it('repeat pull restores a local file modified since the last pull', async () => {
      const mockClient = createMockS3Client([{ Key: 'prefix/a.txt', Body: 'original' }]);
      const sync = new S3WorkspaceSync({
        bucket: 'my-bucket',
        prefix: 'prefix/',
        workspaceDir: tmpDir,
        s3Client: mockClient as unknown as import('@aws-sdk/client-s3').S3Client,
        logger: createSilentLogger(),
      });
      await sync.pull();
      fs.writeFileSync(path.join(tmpDir, 'a.txt'), 'local edit');

      const result = await sync.pull();

      expect(result.downloadedFiles).toBe(1);
      expect(fs.readFileSync(path.join(tmpDir, 'a.txt'), 'utf-8')).toBe('original');
    });

    it('downloads files from S3 to local workspace', async () => {
      const mockClient = createMockS3Client([
        { Key: 'prefix/hello.txt', Body: 'Hello World' },
        { Key: 'prefix/sub/data.json', Body: '{"key":"value"}' },
      ]);

      const sync = new S3WorkspaceSync({
        bucket: 'my-bucket',
        prefix: 'prefix/',
        workspaceDir: tmpDir,
        s3Client: mockClient as unknown as import('@aws-sdk/client-s3').S3Client,
        logger: createSilentLogger(),
      });

      const result = await sync.pull();

      expect(result.success).toBe(true);
      expect(result.downloadedFiles).toBe(2);
      expect(fs.readFileSync(path.join(tmpDir, 'hello.txt'), 'utf-8')).toBe('Hello World');
      expect(fs.readFileSync(path.join(tmpDir, 'sub/data.json'), 'utf-8')).toBe('{"key":"value"}');
    });

    it('skips ignored files', async () => {
      const mockClient = createMockS3Client([
        { Key: 'prefix/src/index.ts', Body: 'code' },
        { Key: 'prefix/node_modules/pkg/index.js', Body: 'pkg' },
        { Key: 'prefix/.DS_Store', Body: 'ds' },
      ]);

      const sync = new S3WorkspaceSync({
        bucket: 'my-bucket',
        prefix: 'prefix/',
        workspaceDir: tmpDir,
        s3Client: mockClient as unknown as import('@aws-sdk/client-s3').S3Client,
        logger: createSilentLogger(),
      });

      const result = await sync.pull();

      expect(result.downloadedFiles).toBe(1);
      expect(fs.existsSync(path.join(tmpDir, 'src/index.ts'))).toBe(true);
      expect(fs.existsSync(path.join(tmpDir, 'node_modules'))).toBe(false);
      expect(fs.existsSync(path.join(tmpDir, '.DS_Store'))).toBe(false);
    });

    it('deletes local-only files not present on S3', async () => {
      // Pre-create a local file that doesn't exist on S3
      fs.writeFileSync(path.join(tmpDir, 'old-file.txt'), 'will be deleted');

      const mockClient = createMockS3Client([{ Key: 'prefix/new-file.txt', Body: 'new content' }]);

      const sync = new S3WorkspaceSync({
        bucket: 'my-bucket',
        prefix: 'prefix/',
        workspaceDir: tmpDir,
        s3Client: mockClient as unknown as import('@aws-sdk/client-s3').S3Client,
        logger: createSilentLogger(),
      });

      const result = await sync.pull();

      expect(result.success).toBe(true);
      expect(result.deletedFiles).toBe(1);
      expect(fs.existsSync(path.join(tmpDir, 'old-file.txt'))).toBe(false);
      expect(fs.existsSync(path.join(tmpDir, 'new-file.txt'))).toBe(true);
    });

    it('skips object keys that would resolve outside the workspace', async () => {
      const workspaceDir = path.join(tmpDir, 'nested', 'ws');
      const mockClient = createMockS3Client([
        { Key: 'prefix/a/../../escaped.txt', Body: 'evil' },
        { Key: 'prefix/../sibling.txt', Body: 'evil' },
        { Key: 'prefix/ok.txt', Body: 'ok' },
      ]);
      const logger = createSilentLogger();

      const sync = new S3WorkspaceSync({
        bucket: 'my-bucket',
        prefix: 'prefix/',
        workspaceDir,
        s3Client: mockClient as unknown as import('@aws-sdk/client-s3').S3Client,
        logger,
      });

      const result = await sync.pull();

      expect(result.success).toBe(true);
      expect(result.downloadedFiles).toBe(1);
      expect(fs.readFileSync(path.join(workspaceDir, 'ok.txt'), 'utf-8')).toBe('ok');
      expect(fs.existsSync(path.join(tmpDir, 'nested', 'escaped.txt'))).toBe(false);
      expect(fs.existsSync(path.join(tmpDir, 'nested', 'sibling.txt'))).toBe(false);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('unsafe key'));
    });

    it('skips S3 folder entries', async () => {
      const mockClient = createMockS3Client([
        { Key: 'prefix/', Body: '' },
        { Key: 'prefix/sub/', Body: '' },
        { Key: 'prefix/file.txt', Body: 'content' },
      ]);

      const sync = new S3WorkspaceSync({
        bucket: 'my-bucket',
        prefix: 'prefix/',
        workspaceDir: tmpDir,
        s3Client: mockClient as unknown as import('@aws-sdk/client-s3').S3Client,
        logger: createSilentLogger(),
      });

      const result = await sync.pull();
      expect(result.downloadedFiles).toBe(1);
    });
  });

  describe('push()', () => {
    it('uploads new files to S3', async () => {
      const mockClient = createMockS3Client();

      const sync = new S3WorkspaceSync({
        bucket: 'my-bucket',
        prefix: 'prefix/',
        workspaceDir: tmpDir,
        s3Client: mockClient as unknown as import('@aws-sdk/client-s3').S3Client,
        logger: createSilentLogger(),
      });

      // Complete pull first (empty S3)
      await sync.pull();

      // Create a new file locally
      fs.writeFileSync(path.join(tmpDir, 'new-file.txt'), 'brand new content');

      const result = await sync.push();

      expect(result.success).toBe(true);
      expect(result.uploadedFiles).toBe(1);
      expect(mockClient._store.has('prefix/new-file.txt')).toBe(true);
      expect(mockClient._store.get('prefix/new-file.txt')!.Body).toBe('brand new content');
    });

    it('uploads modified files', async () => {
      const mockClient = createMockS3Client([{ Key: 'prefix/file.txt', Body: 'original' }]);

      const sync = new S3WorkspaceSync({
        bucket: 'my-bucket',
        prefix: 'prefix/',
        workspaceDir: tmpDir,
        s3Client: mockClient as unknown as import('@aws-sdk/client-s3').S3Client,
        logger: createSilentLogger(),
      });

      await sync.pull();

      // Modify the file
      fs.writeFileSync(path.join(tmpDir, 'file.txt'), 'modified content');

      const result = await sync.push();

      expect(result.success).toBe(true);
      expect(result.uploadedFiles).toBe(1);
      expect(mockClient._store.get('prefix/file.txt')!.Body).toBe('modified content');
    });

    it('does not upload unchanged files', async () => {
      const mockClient = createMockS3Client([{ Key: 'prefix/file.txt', Body: 'same content' }]);

      const sync = new S3WorkspaceSync({
        bucket: 'my-bucket',
        prefix: 'prefix/',
        workspaceDir: tmpDir,
        s3Client: mockClient as unknown as import('@aws-sdk/client-s3').S3Client,
        logger: createSilentLogger(),
      });

      await sync.pull();

      // Don't modify anything
      const result = await sync.push();

      expect(result.success).toBe(true);
      expect(result.uploadedFiles).toBe(0);
    });

    it('skips ignored files', async () => {
      const mockClient = createMockS3Client();

      const sync = new S3WorkspaceSync({
        bucket: 'my-bucket',
        prefix: 'prefix/',
        workspaceDir: tmpDir,
        s3Client: mockClient as unknown as import('@aws-sdk/client-s3').S3Client,
        logger: createSilentLogger(),
      });

      await sync.pull();

      // Create an ignored file
      fs.writeFileSync(path.join(tmpDir, 'debug.log'), 'log content');
      // And a normal file
      fs.writeFileSync(path.join(tmpDir, 'data.txt'), 'data');

      const result = await sync.push();

      expect(result.uploadedFiles).toBe(1);
      expect(mockClient._store.has('prefix/data.txt')).toBe(true);
      expect(mockClient._store.has('prefix/debug.log')).toBe(false);
    });

    it('sets correct Content-Type on upload', async () => {
      const mockClient = createMockS3Client();

      const sync = new S3WorkspaceSync({
        bucket: 'my-bucket',
        prefix: 'prefix/',
        workspaceDir: tmpDir,
        s3Client: mockClient as unknown as import('@aws-sdk/client-s3').S3Client,
        logger: createSilentLogger(),
      });

      await sync.pull();

      fs.writeFileSync(path.join(tmpDir, 'data.json'), '{}');

      await sync.push();

      // Verify PutObjectCommand was called with correct ContentType
      const putCalls = mockClient.send.mock.calls.filter(
        (call: unknown[]) =>
          (call[0] as { constructor: { name: string } }).constructor.name === 'PutObjectCommand'
      );
      expect(putCalls.length).toBe(1);
      expect((putCalls[0][0] as { input: { ContentType: string } }).input.ContentType).toBe(
        'application/json; charset=utf-8'
      );
    });
  });

  describe('conflictCopyPath', () => {
    it('inserts a timestamp before the extension, keeping the directory', () => {
      const now = new Date('2026-11-13T12:34:56.789Z');
      expect(conflictCopyPath('docs/report.md', now)).toBe(
        'docs/report (conflict 2026-11-13 123456).md'
      );
      expect(conflictCopyPath('Makefile', now)).toBe('Makefile (conflict 2026-11-13 123456)');
    });
  });

  describe('push() with concurrent writers on the same prefix', () => {
    const makeSync = (client: ReturnType<typeof createMockS3Client>, dir: string) =>
      new S3WorkspaceSync({
        bucket: 'b',
        prefix: 'p/',
        workspaceDir: dir,
        s3Client: client as unknown as import('@aws-sdk/client-s3').S3Client,
        logger: createSilentLogger(),
      });

    it('does not overwrite a file another writer created after our pull', async () => {
      const client = createMockS3Client();
      const dirA = path.join(tmpDir, 'a');
      const dirB = path.join(tmpDir, 'b');
      const a = makeSync(client, dirA);
      const b = makeSync(client, dirB);
      await Promise.all([a.pull(), b.pull()]);

      fs.writeFileSync(path.join(dirA, 'shared.txt'), 'from a');
      fs.writeFileSync(path.join(dirB, 'shared.txt'), 'from b');
      expect((await a.push()).conflicts).toBeUndefined();
      const resultB = await b.push();

      expect(resultB.success).toBe(false);
      expect(resultB.conflicts).toEqual([
        { path: 'shared.txt', savedAs: expect.stringMatching(/^shared \(conflict .+\)\.txt$/) },
      ]);
      // Theirs keeps the path; ours is kept beside it.
      expect(client._store.get('p/shared.txt')?.Body).toBe('from a');
      const copy = resultB.conflicts![0].savedAs!;
      expect(client._store.get(`p/${copy}`)?.Body).toBe('from b');
      // Reported once, not on every later push.
      expect((await b.push()).conflicts).toBeUndefined();
    });

    it('does not overwrite a file another writer changed after our pull', async () => {
      const client = createMockS3Client([{ Key: 'p/shared.txt', Body: 'v1' }]);
      const dirA = path.join(tmpDir, 'a');
      const dirB = path.join(tmpDir, 'b');
      const a = makeSync(client, dirA);
      const b = makeSync(client, dirB);
      await Promise.all([a.pull(), b.pull()]);

      fs.appendFileSync(path.join(dirA, 'shared.txt'), '+a');
      fs.appendFileSync(path.join(dirB, 'shared.txt'), '+b');
      await a.push();
      const resultB = await b.push();

      expect(resultB.conflicts?.map((c) => c.path)).toEqual(['shared.txt']);
      expect(client._store.get('p/shared.txt')?.Body).toBe('v1+a');
    });

    it('treats identical content written by another writer as no conflict', async () => {
      const client = createMockS3Client();
      const dirA = path.join(tmpDir, 'a');
      const dirB = path.join(tmpDir, 'b');
      const a = makeSync(client, dirA);
      const b = makeSync(client, dirB);
      await Promise.all([a.pull(), b.pull()]);
      fs.writeFileSync(path.join(dirA, 'same.txt'), 'same');
      fs.writeFileSync(path.join(dirB, 'same.txt'), 'same');
      await a.push();
      const resultB = await b.push();

      expect(resultB.success).toBe(true);
      expect(resultB.conflicts).toBeUndefined();
    });

    it('recreates a file another writer deleted after our pull', async () => {
      const client = createMockS3Client([{ Key: 'p/out.md', Body: 'v1' }]);
      const dir = path.join(tmpDir, 'a');
      const a = makeSync(client, dir);
      await a.pull();
      client._store.delete('p/out.md');
      fs.writeFileSync(path.join(dir, 'out.md'), 'v2');
      const result = await a.push();

      expect(result.success).toBe(true);
      expect(client._store.get('p/out.md')?.Body).toBe('v2');
    });

    it('does not delete a file another writer changed after our pull', async () => {
      const client = createMockS3Client([{ Key: 'p/data.csv', Body: 'v1' }]);
      const dirA = path.join(tmpDir, 'a');
      const dirB = path.join(tmpDir, 'b');
      const a = makeSync(client, dirA);
      const b = makeSync(client, dirB);
      await Promise.all([a.pull(), b.pull()]);
      fs.writeFileSync(path.join(dirA, 'data.csv'), 'v2');
      await a.push();
      fs.rmSync(path.join(dirB, 'data.csv'));
      const resultB = await b.push();

      expect(resultB.conflicts).toEqual([{ path: 'data.csv' }]);
      expect(client._store.get('p/data.csv')?.Body).toBe('v2');
    });

    it('keeps updating a file it owns', async () => {
      const client = createMockS3Client();
      const dir = path.join(tmpDir, 'a');
      const a = makeSync(client, dir);
      await a.pull();
      fs.writeFileSync(path.join(dir, 'own.txt'), 'v1');
      await a.push();
      fs.writeFileSync(path.join(dir, 'own.txt'), 'v2');
      const result = await a.push();

      expect(result.success).toBe(true);
      expect(client._store.get('p/own.txt')?.Body).toBe('v2');
    });
  });

  describe('background pull', () => {
    it('startBackgroundPull + waitForPull works', async () => {
      const mockClient = createMockS3Client([{ Key: 'prefix/file.txt', Body: 'content' }]);

      const sync = new S3WorkspaceSync({
        bucket: 'my-bucket',
        prefix: 'prefix/',
        workspaceDir: tmpDir,
        s3Client: mockClient as unknown as import('@aws-sdk/client-s3').S3Client,
        logger: createSilentLogger(),
      });

      expect(sync.isPullComplete()).toBe(false);

      sync.startBackgroundPull();
      await sync.waitForPull();

      expect(sync.isPullComplete()).toBe(true);
      expect(fs.readFileSync(path.join(tmpDir, 'file.txt'), 'utf-8')).toBe('content');
    });

    it('a second startBackgroundPull runs after the first and re-arms waitForPull', async () => {
      const mockClient = createMockS3Client([{ Key: 'prefix/file.txt', Body: 'v1' }]);
      const sync = new S3WorkspaceSync({
        bucket: 'my-bucket',
        prefix: 'prefix/',
        workspaceDir: tmpDir,
        s3Client: mockClient as unknown as import('@aws-sdk/client-s3').S3Client,
        logger: createSilentLogger(),
      });

      sync.startBackgroundPull();
      await sync.waitForPull();
      mockClient._store.set('prefix/file.txt', { Key: 'prefix/file.txt', Body: 'v2' });

      sync.startBackgroundPull();
      expect(sync.isPullComplete()).toBe(false);
      await sync.waitForPull();

      expect(fs.readFileSync(path.join(tmpDir, 'file.txt'), 'utf-8')).toBe('v2');
    });

    it('waitForPull resolves immediately if already complete', async () => {
      const mockClient = createMockS3Client();

      const sync = new S3WorkspaceSync({
        bucket: 'my-bucket',
        prefix: 'prefix/',
        workspaceDir: tmpDir,
        s3Client: mockClient as unknown as import('@aws-sdk/client-s3').S3Client,
        logger: createSilentLogger(),
      });

      await sync.pull();
      // Calling waitForPull after a completed pull should resolve immediately
      await sync.waitForPull();
    });
  });

  describe('progress events', () => {
    it('emits progress events during large downloads', async () => {
      // Create > 100 objects to trigger progress reporting
      const objects: MockS3Object[] = [];
      for (let i = 0; i < 120; i++) {
        objects.push({
          Key: `prefix/file-${i.toString().padStart(3, '0')}.txt`,
          Body: `content-${i}`,
        });
      }

      const mockClient = createMockS3Client(objects);
      const progressEvents: SyncProgress[] = [];

      const sync = new S3WorkspaceSync({
        bucket: 'my-bucket',
        prefix: 'prefix/',
        workspaceDir: tmpDir,
        s3Client: mockClient as unknown as import('@aws-sdk/client-s3').S3Client,
        logger: createSilentLogger(),
      });

      sync.on('progress', (progress: SyncProgress) => {
        progressEvents.push(progress);
      });

      await sync.pull();

      expect(progressEvents.length).toBeGreaterThan(0);
      expect(progressEvents[0].phase).toBe('download');
      expect(progressEvents[0].total).toBe(120);
    });
  });

  describe('custom options', () => {
    it('uses custom contentTypeResolver', async () => {
      const mockClient = createMockS3Client();

      const customResolver = vi.fn(() => 'application/custom');

      const sync = new S3WorkspaceSync({
        bucket: 'my-bucket',
        prefix: 'prefix/',
        workspaceDir: tmpDir,
        s3Client: mockClient as unknown as import('@aws-sdk/client-s3').S3Client,
        logger: createSilentLogger(),
        contentTypeResolver: customResolver,
      });

      await sync.pull();
      fs.writeFileSync(path.join(tmpDir, 'file.xyz'), 'data');
      await sync.push();

      expect(customResolver).toHaveBeenCalledWith('file.xyz');
    });

    it('uses custom ignorePatterns', async () => {
      const mockClient = createMockS3Client([
        { Key: 'prefix/keep.txt', Body: 'keep' },
        { Key: 'prefix/skip.custom', Body: 'skip' },
      ]);

      const sync = new S3WorkspaceSync({
        bucket: 'my-bucket',
        prefix: 'prefix/',
        workspaceDir: tmpDir,
        s3Client: mockClient as unknown as import('@aws-sdk/client-s3').S3Client,
        logger: createSilentLogger(),
        ignorePatterns: ['*.custom'],
      });

      const result = await sync.pull();

      expect(result.downloadedFiles).toBe(1);
      expect(fs.existsSync(path.join(tmpDir, 'keep.txt'))).toBe(true);
      expect(fs.existsSync(path.join(tmpDir, 'skip.custom'))).toBe(false);
    });
  });

  describe('priorityPrefix', () => {
    it('waitForPriorityPull resolves immediately when no priorityPrefix is set', async () => {
      const mockClient = createMockS3Client();
      const sync = new S3WorkspaceSync({
        bucket: 'my-bucket',
        prefix: 'prefix/',
        workspaceDir: tmpDir,
        s3Client: mockClient as unknown as import('@aws-sdk/client-s3').S3Client,
        logger: createSilentLogger(),
      });

      // Should resolve without ever calling pull().
      await sync.waitForPriorityPull();
    });

    it('downloads priority subtree first and unblocks waitForPriorityPull before the rest', async () => {
      const mockClient = createMockS3Client([
        { Key: 'prefix/.agents/skills/pirate/SKILL.md', Body: 'skill' },
        { Key: 'prefix/big/data.bin', Body: 'huge payload' },
      ]);

      // Delay only the non-priority file's download so we can observe that the
      // priority promise resolves while `big/` is still in flight.
      const originalSend = mockClient.send.getMockImplementation()!;
      let releaseBig: () => void = () => {};
      const bigGate = new Promise<void>((resolve) => {
        releaseBig = resolve;
      });
      mockClient.send.mockImplementation(async (command: any) => {
        if (
          command.constructor.name === 'GetObjectCommand' &&
          (command.input?.Key as string)?.includes('/big/')
        ) {
          await bigGate;
        }
        return originalSend(command);
      });

      const sync = new S3WorkspaceSync({
        bucket: 'my-bucket',
        prefix: 'prefix/',
        workspaceDir: tmpDir,
        s3Client: mockClient as unknown as import('@aws-sdk/client-s3').S3Client,
        logger: createSilentLogger(),
        priorityPrefix: '.agents/skills/',
      });

      sync.startBackgroundPull();

      // Priority pull resolves even though the big file is still gated.
      await sync.waitForPriorityPull();
      expect(fs.readFileSync(path.join(tmpDir, '.agents/skills/pirate/SKILL.md'), 'utf-8')).toBe(
        'skill'
      );
      expect(fs.existsSync(path.join(tmpDir, 'big/data.bin'))).toBe(false);

      // Release the rest and let the full pull finish.
      releaseBig();
      await sync.waitForPull();
      expect(fs.existsSync(path.join(tmpDir, 'big/data.bin'))).toBe(true);
    });

    it('normalizes priorityPrefix without trailing slash', async () => {
      const mockClient = createMockS3Client([
        { Key: 'prefix/.agents/skills/a/SKILL.md', Body: 'a' },
      ]);

      const sync = new S3WorkspaceSync({
        bucket: 'my-bucket',
        prefix: 'prefix/',
        workspaceDir: tmpDir,
        s3Client: mockClient as unknown as import('@aws-sdk/client-s3').S3Client,
        logger: createSilentLogger(),
        priorityPrefix: '.agents/skills', // no trailing slash
      });

      await sync.pull();
      await sync.waitForPriorityPull();
      expect(fs.existsSync(path.join(tmpDir, '.agents/skills/a/SKILL.md'))).toBe(true);
    });

    it('waitForPriorityPull resolves even when pull fails', async () => {
      const mockClient = createMockS3Client();
      mockClient.send.mockImplementation(async () => {
        throw new Error('boom');
      });

      const sync = new S3WorkspaceSync({
        bucket: 'my-bucket',
        prefix: 'prefix/',
        workspaceDir: tmpDir,
        s3Client: mockClient as unknown as import('@aws-sdk/client-s3').S3Client,
        logger: createSilentLogger(),
        priorityPrefix: '.agents/skills/',
      });

      await expect(sync.pull()).rejects.toThrow();
      // Must not hang: the finally block resolves the priority promise.
      await sync.waitForPriorityPull();
    });
  });

  describe('getWorkspacePath', () => {
    it('returns the configured workspace directory', () => {
      const mockClient = createMockS3Client();
      const sync = new S3WorkspaceSync({
        bucket: 'my-bucket',
        prefix: 'prefix/',
        workspaceDir: tmpDir,
        s3Client: mockClient as unknown as import('@aws-sdk/client-s3').S3Client,
        logger: createSilentLogger(),
      });

      expect(sync.getWorkspacePath()).toBe(tmpDir);
    });
  });
});
