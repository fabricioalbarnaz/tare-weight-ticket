import fs from 'node:fs/promises';
import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3';

export interface R2ClientOptions {
  accountId?: string;
  accessKeyId?: string;
  secretAccessKey?: string;
  bucket?: string;
}

/** What `cloud-backup/upload.ts` needs — lets tests inject a fake instead of a real R2Client. */
export interface R2UploadClient {
  uploadFile(localPath: string, key: string): Promise<void>;
}

/**
 * Thin wrapper around the AWS S3 SDK for uploading to Cloudflare R2
 * (S3-compatible via a custom endpoint —
 * https://developers.cloudflare.com/r2/api/s3/api/). Config comes from
 * R2_ACCOUNT_ID/R2_ACCESS_KEY_ID/R2_SECRET_ACCESS_KEY/R2_BUCKET (no fixed
 * defaults) unless overridden via the constructor. Throws if any is
 * missing — server.ts catches that and disables the cloud-backup upload
 * step entirely (same pattern as ClaudeService/AI plate verification),
 * never blocking startup or the local backup itself.
 */
export class R2Client implements R2UploadClient {
  private readonly s3: S3Client;
  private readonly bucket: string;

  constructor(options: R2ClientOptions = {}) {
    const accountId = options.accountId ?? process.env.R2_ACCOUNT_ID;
    const accessKeyId = options.accessKeyId ?? process.env.R2_ACCESS_KEY_ID;
    const secretAccessKey = options.secretAccessKey ?? process.env.R2_SECRET_ACCESS_KEY;
    const bucket = options.bucket ?? process.env.R2_BUCKET;

    if (!accountId) throw new Error('R2_ACCOUNT_ID is not set.');
    if (!accessKeyId) throw new Error('R2_ACCESS_KEY_ID is not set.');
    if (!secretAccessKey) throw new Error('R2_SECRET_ACCESS_KEY is not set.');
    if (!bucket) throw new Error('R2_BUCKET is not set.');

    this.bucket = bucket;
    this.s3 = new S3Client({
      region: 'auto',
      endpoint: `https://${accountId}.r2.cloudflarestorage.com`,
      credentials: { accessKeyId, secretAccessKey },
    });
  }

  async uploadFile(localPath: string, key: string): Promise<void> {
    const body = await fs.readFile(localPath);
    await this.s3.send(new PutObjectCommand({ Bucket: this.bucket, Key: key, Body: body }));
  }
}
