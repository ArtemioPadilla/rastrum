import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { maskLogText } from '../../tests/e2e/log-mask';

describe('maskLogText', () => {
  const id = ['1b4e28ba', '2fa1', '41d2', '883f', '0016d3cca427'].join('-');
  const mail = ['someone', 'example.org'].join('@');

  it('masks ids, coordinates, e-mail addresses, media keys and query strings', () => {
    const raw = `[error] Failed for ${id} at 19.43261,-99.13321 by ${mail}: `
      + `https://db.example.co/rest/v1/observations?id=eq.${id}&select=* `
      + `https://media.example.org/observations/${id}/photo.jpg`;
    const out = maskLogText(raw);
    expect(out).not.toContain(id);
    expect(out).not.toContain('19.43261');
    expect(out).not.toContain('99.13321');
    expect(out).not.toContain(mail);
    expect(out).not.toContain('select=');
    expect(out).toBe('[error] Failed for :id at :n,:n by :email: https://db.example.co/rest/v1/observations?… https://media.example.org/observations/:key');
  });

  it('leaves ordinary messages readable', () => {
    expect(maskLogText('[pageerror] TypeError: x is not a function (line 12)')).toBe('[pageerror] TypeError: x is not a function (line 12)');
    expect(maskLogText('[error] Failed to load resource: 404 /en/docs/')).toBe('[error] Failed to load resource: 404 /en/docs/');
  });

  it('smoke.spec.ts masks every console and page error it reports', () => {
    const spec = readFileSync(join(__dirname, '..', 'e2e', 'smoke.spec.ts'), 'utf8');
    const pushes = [...spec.matchAll(/consoleErrors\.push\(([^\n]*)\)/g)].map((m) => m[1]);
    expect(pushes.length).toBe(2);
    for (const p of pushes) expect(p).toMatch(/^maskLogText\(/);
  });
});
