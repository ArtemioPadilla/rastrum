import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { PutError, uploadWithSizeFallback, type UploadUrlResponse } from '../src/api-client.js';

const resp = (n: number): UploadUrlResponse => ({
  key: `k${n}`, upload_url: `https://r2.example/u${n}`, public_url: `https://media.example/p${n}`, content_type: 'image/jpeg',
});

describe('uploadWithSizeFallback', () => {
  it('signs the size first; on a 403 asks once more without it and PUTs again', async () => {
    const sizes: Array<number | undefined> = [];
    const puts: string[] = [];
    const warnings: string[] = [];
    const out = await uploadWithSizeFallback(
      async (size) => { sizes.push(size); return resp(sizes.length); },
      async (url) => { puts.push(url); if (puts.length === 1) throw new PutError(403, 'denied'); },
      1234,
      (m) => warnings.push(m),
    );
    assert.deepEqual(sizes, [1234, undefined]);
    assert.deepEqual(puts, ['https://r2.example/u1', 'https://r2.example/u2']);
    assert.equal(out.public_url, 'https://media.example/p2');
    assert.equal(warnings.length, 1);
    assert.doesNotMatch(warnings[0], /r2\.example|https?:/);
  });

  it('retries only once, and only on 403', async () => {
    let calls = 0;
    await assert.rejects(uploadWithSizeFallback(
      async () => resp(++calls),
      async () => { throw new PutError(403, 'denied'); },
      10, () => {},
    ), PutError);
    assert.equal(calls, 2);

    calls = 0;
    await assert.rejects(uploadWithSizeFallback(
      async () => resp(++calls),
      async () => { throw new PutError(500, 'boom'); },
      10, () => {},
    ), /boom/);
    assert.equal(calls, 1);
  });

  it('a first PUT that works makes one request', async () => {
    let calls = 0;
    const out = await uploadWithSizeFallback(async () => resp(++calls), async () => {}, 10, () => {});
    assert.equal(calls, 1);
    assert.equal(out.key, 'k1');
  });
});
