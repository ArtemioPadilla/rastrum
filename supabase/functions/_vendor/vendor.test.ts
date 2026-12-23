/**
 * What the Edge Functions rely on from the vendored packages, pinned so a
 * rebuild (scripts/build-functions-vendor.mjs) cannot change it unnoticed.
 * The pinned values are what the esm.sh builds these replaced produced for
 * the same inputs (checked when they were vendored).
 */
import { assertEquals } from '@std/assert';
import { FakeTime } from '@std/testing/time';
import { S3Client, PutObjectCommand, DeleteObjectsCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import JSZip from 'jszip';
import { r2Client } from '../_shared/r2-client.ts';

const creds = { accessKeyId: 'AKIDEXAMPLE0000000000', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY' };
const endpoint = 'https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com';

async function presign(size?: number, client = () => r2Client(endpoint, creds)): Promise<string> {
  const time = new FakeTime(new Date('2026-12-22T12:00:00Z'));
  try {
    const c = client();
    const cmd = new PutObjectCommand({
      Bucket: 'rastrum-media', Key: 'observations/0000/photo 1.jpg', ContentType: 'image/jpeg',
      ...(size ? { ContentLength: size } : {}),
    });
    return await getSignedUrl(c, cmd, { expiresIn: 300, signableHeaders: new Set(['content-type']) });
  } finally {
    time.restore();
  }
}

Deno.test('vendored aws-s3: PUT presign (get-upload-url, api) is unchanged', async () => {
  assertEquals(await presign(), PRESIGN_NO_SIZE);
  assertEquals(await presign(123456), PRESIGN_WITH_SIZE);
});

Deno.test('vendored aws-s3: a client without WHEN_REQUIRED would put a checksum in the presigned URL', async () => {
  // Why _shared/r2-client.ts sets it: the default (WHEN_SUPPORTED, since
  // 3.729) signs a CRC32 of an empty body into the URL, which the browser's
  // upload of the real file cannot match.
  const url = new URL(await presign(undefined, () => new S3Client({ region: 'auto', endpoint, credentials: creds })));
  assertEquals(url.searchParams.get('x-amz-sdk-checksum-algorithm'), 'CRC32');
  assertEquals(url.searchParams.has('x-amz-checksum-crc32'), true);
});

Deno.test('vendored aws-s3: DeleteObjects (delete-observation) reads deleted keys and errors', async () => {
  const original = globalThis.fetch;
  let sent: { method: string; url: string; body: string; headers: Headers } | null = null;
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = input instanceof Request ? input : new Request(String(input), init);
    sent = { method: req.method, url: req.url, body: await req.text(), headers: req.headers };
    return new Response(
      '<?xml version="1.0" encoding="UTF-8"?><DeleteResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">' +
        '<Deleted><Key>observations/o/a.jpg</Key></Deleted>' +
        '<Error><Key>og/o.png</Key><Code>AccessDenied</Code><Message>no</Message></Error></DeleteResult>',
      { status: 200, headers: { 'content-type': 'application/xml' } },
    );
  };
  try {
    const c = r2Client(endpoint, creds);
    const out = await c.send(new DeleteObjectsCommand({
      Bucket: 'rastrum-media',
      Delete: { Objects: [{ Key: 'observations/o/a.jpg' }, { Key: 'og/o.png' }], Quiet: false },
    }));
    assertEquals(out.Deleted, [{ Key: 'observations/o/a.jpg' }]);
    assertEquals(out.Errors, [{ Key: 'og/o.png', Code: 'AccessDenied', Message: 'no' }]);
    assertEquals(sent!.method, 'POST');
    assertEquals(new URL(sent!.url).search, '?delete=');
    assertEquals(sent!.body.includes('<Key>og/o.png</Key>'), true);
    // What the SDK this replaced (3.658.1) sent for the same call: the same
    // body with Content-MD5 and no x-amz-checksum-* header
    // (_shared/r2-client.ts keeps it that way).
    assertEquals(sent!.body, DELETE_BODY);
    assertEquals([...sent!.headers.keys()].filter((h) => /checksum|md5/i.test(h)), ['content-md5']);
    assertEquals(sent!.headers.get('content-md5'), 'RySiaY+HN5htbP2+H0m3Dg==');
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test('vendored aws-s3: an aborted request rejects instead of hanging', async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (_input: RequestInfo | URL, init?: RequestInit) =>
    new Promise((_, reject) => init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))));
  try {
    const c = r2Client(endpoint, creds);
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 10);
    let name = '';
    try {
      await c.send(new DeleteObjectsCommand({ Bucket: 'b', Delete: { Objects: [{ Key: 'x' }] } }), { abortSignal: ac.signal });
    } catch (e) {
      name = (e as Error).name;
    }
    assertEquals(name, 'AbortError');
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test('vendored jszip: the DwC-A archive (export-dwca) is byte-for-byte unchanged and reads back', async () => {
  const files: Record<string, string> = {
    'meta.xml': '<archive xmlns="http://rs.tdwg.org/dwc/text/"><core rowType="http://rs.tdwg.org/dwc/terms/Occurrence"/></archive>',
    'eml.xml': '<eml:eml xmlns:eml="eml://ecoinformatics.org/eml-2.1.1"><dataset><title>Rastrum ñandú 🦜</title></dataset></eml:eml>',
    'occurrence.txt': 'occurrenceID\tscientificName\n' + Array.from({ length: 2000 }, (_, i) => `obs-${i}\tQuercus rugosa Née`).join('\n'),
    'multimedia.txt': 'coreid\tidentifier\nobs-1\thttps://media.rastrum.org/observations/1/a.jpg',
  };
  const zip = new JSZip();
  for (const [name, content] of Object.entries(files)) zip.file(name, content, { date: new Date('2026-12-22T12:00:00Z') });
  const bytes = await zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' });
  const digest = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), (b) => b.toString(16).padStart(2, '0')).join('');
  assertEquals(digest, ZIP_SHA256);
  const back = await JSZip.loadAsync(bytes);
  for (const [name, content] of Object.entries(files)) assertEquals(await back.file(name)!.async('string'), content);
});

const PRESIGN_NO_SIZE =
  'https://rastrum-media.0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com/observations/0000/photo%201.jpg?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Content-Sha256=UNSIGNED-PAYLOAD&X-Amz-Credential=AKIDEXAMPLE0000000000%2F20261222%2Fauto%2Fs3%2Faws4_request&X-Amz-Date=20261222T120000Z&X-Amz-Expires=300&X-Amz-Signature=01104c684316eb8132c87dad05a14faf88e1b1c7b2e62b90d0575ec4fa251fe4&X-Amz-SignedHeaders=content-type%3Bhost&x-id=PutObject';
const PRESIGN_WITH_SIZE =
  'https://rastrum-media.0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com/observations/0000/photo%201.jpg?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Content-Sha256=UNSIGNED-PAYLOAD&X-Amz-Credential=AKIDEXAMPLE0000000000%2F20261222%2Fauto%2Fs3%2Faws4_request&X-Amz-Date=20261222T120000Z&X-Amz-Expires=300&X-Amz-Signature=35a59de21167e9bf164265bf8d766820447d1e702f06ef93f45b514c689d3825&X-Amz-SignedHeaders=content-length%3Bcontent-type%3Bhost&x-id=PutObject';
const DELETE_BODY =
  '<?xml version="1.0" encoding="UTF-8"?><Delete xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Object><Key>observations/o/a.jpg</Key></Object><Object><Key>og/o.png</Key></Object><Quiet>false</Quiet></Delete>';
const ZIP_SHA256 = 'b1d5e83f746c20605343bf6ca0590f204979838e561131259c3b94237e0351bd';
