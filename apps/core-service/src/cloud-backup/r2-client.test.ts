import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { sendMock, s3ClientCtorMock, putObjectCommandMock } = vi.hoisted(() => ({
  sendMock: vi.fn(),
  s3ClientCtorMock: vi.fn(),
  putObjectCommandMock: vi.fn(),
}));

vi.mock('@aws-sdk/client-s3', () => ({
  S3Client: vi.fn().mockImplementation(function (this: unknown, config: unknown) {
    s3ClientCtorMock(config);
    return { send: sendMock };
  }),
  // A constructor function, not an arrow — the production code calls
  // `new PutObjectCommand(...)`.
  PutObjectCommand: vi.fn().mockImplementation(function (this: { input: unknown }, input: unknown) {
    putObjectCommandMock(input);
    this.input = input;
  }),
}));

const { R2Client } = await import('./r2-client.js');

describe('R2Client', () => {
  const originalEnv = { ...process.env };
  let tempFile: string | undefined;

  beforeEach(() => {
    sendMock.mockReset().mockResolvedValue({});
    s3ClientCtorMock.mockReset();
    putObjectCommandMock.mockClear();
    process.env.R2_ACCOUNT_ID = 'acc123';
    process.env.R2_ACCESS_KEY_ID = 'key123';
    process.env.R2_SECRET_ACCESS_KEY = 'secret123';
    process.env.R2_BUCKET = 'tare-backups';
  });

  afterEach(async () => {
    process.env = { ...originalEnv };
    if (tempFile) {
      await fs.rm(tempFile, { force: true });
      tempFile = undefined;
    }
  });

  it('throws when R2_ACCOUNT_ID is not set', () => {
    delete process.env.R2_ACCOUNT_ID;
    expect(() => new R2Client()).toThrow('R2_ACCOUNT_ID is not set.');
  });

  it('throws when R2_ACCESS_KEY_ID is not set', () => {
    delete process.env.R2_ACCESS_KEY_ID;
    expect(() => new R2Client()).toThrow('R2_ACCESS_KEY_ID is not set.');
  });

  it('throws when R2_SECRET_ACCESS_KEY is not set', () => {
    delete process.env.R2_SECRET_ACCESS_KEY;
    expect(() => new R2Client()).toThrow('R2_SECRET_ACCESS_KEY is not set.');
  });

  it('throws when R2_BUCKET is not set', () => {
    delete process.env.R2_BUCKET;
    expect(() => new R2Client()).toThrow('R2_BUCKET is not set.');
  });

  it('constructs the S3 client with the R2 account endpoint, region "auto", and the given credentials', () => {
    new R2Client();

    expect(s3ClientCtorMock).toHaveBeenCalledWith({
      region: 'auto',
      endpoint: 'https://acc123.r2.cloudflarestorage.com',
      credentials: { accessKeyId: 'key123', secretAccessKey: 'secret123' },
    });
  });

  it('uses constructor-option overrides instead of env vars', () => {
    delete process.env.R2_ACCOUNT_ID;
    delete process.env.R2_ACCESS_KEY_ID;
    delete process.env.R2_SECRET_ACCESS_KEY;
    delete process.env.R2_BUCKET;

    new R2Client({
      accountId: 'override-acc',
      accessKeyId: 'override-key',
      secretAccessKey: 'override-secret',
      bucket: 'override-bucket',
    });

    expect(s3ClientCtorMock).toHaveBeenCalledWith({
      region: 'auto',
      endpoint: 'https://override-acc.r2.cloudflarestorage.com',
      credentials: { accessKeyId: 'override-key', secretAccessKey: 'override-secret' },
    });
  });

  it('uploadFile reads the local file and sends a PutObjectCommand with the bucket, key, and file content', async () => {
    tempFile = path.join(os.tmpdir(), `r2-client-test-${randomUUID()}.txt`);
    await fs.writeFile(tempFile, 'hello from the backup file');

    const client = new R2Client();
    await client.uploadFile(tempFile, 'backups/tare-2026-12-27.sqlite');

    expect(putObjectCommandMock).toHaveBeenCalledWith({
      Bucket: 'tare-backups',
      Key: 'backups/tare-2026-12-27.sqlite',
      Body: Buffer.from('hello from the backup file'),
    });
    expect(sendMock).toHaveBeenCalledTimes(1);
  });
});
