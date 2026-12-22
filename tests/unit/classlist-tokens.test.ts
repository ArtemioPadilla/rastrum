import { afterAll, describe, expect, it } from 'vitest';
import { closeParser, findSpacedClassTokens, scanSrc } from '../../scripts/lib/classlist-tokens.mjs';

// classList.add/remove throw on a token with a space. A class list with one
// unsplit entry ('text-x dark:text-y') left the reaction and follow buttons
// without click handlers and stopped the home hero mid-setup, all silently.

afterAll(() => closeParser());

describe('findSpacedClassTokens', () => {
  it.each([
    ['mixed class array', "const C = ['bg-white', 'text-zinc-600 dark:text-zinc-400'];", 1],
    ['mixed array inside an object map', "const M = { a: ['border-x', 'text-a dark:text-b'] };", 1],
    ['classList argument with a space', "el.classList.add('hidden md:block');", 1],
    ['toggle with a space', "el.classList.toggle('text-a dark:text-b', on);", 1],
    ['single tokens', "const C = ['bg-white', 'dark:bg-zinc-900', 'hidden']; el.classList.add(...C);", 0],
    ['all multi-class strings (joined into className)', "const C = ['px-2 py-1', 'text-a dark:text-b'];", 0],
    ['plain words, not classes', "const L = ['leaf', 'whole plant', 'dorsal view'];", 0],
    ['classList call with single tokens', "el.classList.remove('hidden', 'opacity-0');", 0],
  ])('%s', (_name, code, n) => {
    expect(findSpacedClassTokens(code)).toHaveLength(n);
  });
});

describe('src/', () => {
  it('has no class list entry or classList argument with a space', () => {
    const found = scanSrc(process.cwd()).map((p) => `${p.file}:${p.line} ${JSON.stringify(p.text)} (${p.why})`);
    expect(found).toEqual([]);
  });
});
