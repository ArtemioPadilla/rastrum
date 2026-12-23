/**
 * No key appears twice in the same object of a translation file.
 *
 * JSON.parse keeps the last of two equal keys without a word, so a new text
 * can silently take over, or lose to, one that already had that name: the
 * note "shown about 1 km from where it was observed" came out as
 * "Near {coords} (approximate)", the text of the older key.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/** Dotted paths of the keys that repeat within one object. */
function duplicateKeys(json: string): string[] {
  const found: string[] = [];
  const open: Array<{ path: string; keys: Set<string>; last: string }> = [];
  // Strings (a key when a colon follows) and the braces and brackets around them.
  for (const [, text, colon, bracket] of json.matchAll(/("(?:[^"\\]|\\.)*")(\s*:)?|([{}[\]])/g)) {
    const here = open.at(-1);
    if (bracket === '{' || bracket === '[') {
      open.push({ path: here ? [here.path, here.last].filter(Boolean).join('.') : '', keys: new Set(), last: '' });
    } else if (bracket) {
      open.pop();
    } else if (colon && here) {
      const key = JSON.parse(text) as string;
      if (here.keys.has(key)) found.push([here.path, key].filter(Boolean).join('.'));
      here.keys.add(key);
      here.last = key;
    }
  }
  return found;
}

describe('translation files', () => {
  it.each(['en', 'es'])('%s.json has no repeated key', (lang) => {
    expect(duplicateKeys(readFileSync(`src/i18n/${lang}.json`, 'utf8'))).toEqual([]);
  });

  it('a repeated key is found where it is', () => {
    expect(duplicateKeys('{"a":{"x":"1","y":{"x":"{\\"x\\":"},"x":"2"},"b":[{"x":1},{"x":2}],"a":1}')).toEqual(['a.x', 'a']);
  });
});
