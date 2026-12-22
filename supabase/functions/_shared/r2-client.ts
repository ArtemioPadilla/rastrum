/**
 * The one way the Edge Functions build an S3 client for R2.
 *
 * Since @aws-sdk/client-s3 3.729 the SDK adds a CRC32 checksum to every
 * request that supports one. In a presigned PUT that puts
 * x-amz-checksum-crc32 (of an empty body) and x-amz-sdk-checksum-algorithm
 * into the URL, so the browser's upload of the real file fails. WHEN_REQUIRED
 * sends a checksum only where S3 requires one.
 *
 * DeleteObjects is such an operation, and the SDK now sends CRC32 there
 * instead of Content-MD5. R2 rejected that header in January 2025 and its
 * documentation does not list it for DeleteObjects, so this client keeps
 * sending Content-MD5 for DeleteObjects, as the SDK did before.
 *
 * tests/unit/r2-client-checksum.test.ts keeps every S3 client here.
 */
import { S3Client } from '@aws-sdk/client-s3';

export interface R2Credentials {
  accessKeyId: string;
  secretAccessKey: string;
}

const CHECKSUM_HEADER = /^x-amz-(checksum-|sdk-checksum-algorithm$)/i;

export function r2Client(endpoint: string, credentials: R2Credentials): S3Client {
  const client = new S3Client({
    region: 'auto',
    endpoint,
    credentials,
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
  });
  const { md5: Md5, base64Encoder } = client.config;
  const contentMd5 =
    <A extends { request: unknown }, R>(next: (args: A) => Promise<R>, context: { commandName?: string }) =>
    async (args: A): Promise<R> => {
      const request = args.request as { headers?: Record<string, string>; body?: unknown };
      if (context.commandName === 'DeleteObjectsCommand' && request.headers && (typeof request.body === 'string' || request.body instanceof Uint8Array)) {
        for (const name of Object.keys(request.headers)) {
          if (CHECKSUM_HEADER.test(name)) delete request.headers[name];
        }
        const hash = new Md5();
        hash.update(request.body);
        request.headers['content-md5'] = base64Encoder(await hash.digest());
      }
      return next(args);
    };
  client.middlewareStack.addRelativeTo(contentMd5, {
    name: 'r2DeleteObjectsContentMd5',
    relation: 'before',
    toMiddleware: 'httpSigningMiddleware',
  });
  return client;
}
