/**
 * Tailwind 4 keeps Tailwind 3's rendering. src/styles/tailwind.css carries
 * the configuration and the v3 choices where v4's defaults differ;
 * postcss.config.mjs fixes three output differences (colour duplicates,
 * `hidden` order, space-y/divide on siblings). These tests fail if one of
 * them goes away.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import postcss from 'postcss';
import config, { dropColorMixDuplicates, hiddenAfterDisplay, v3SiblingSpacing, oklabAsHex, oklabToHex, textSetsLineHeight, hiddenNotImportant, withoutLayers } from '../../postcss.config.mjs';

const ROOT = join(__dirname, '..', '..');
const read = (p: string) => readFileSync(join(ROOT, p), 'utf8');
const css = read('src/styles/tailwind.css');
const run = async (plugin: postcss.AcceptedPlugin, input: string) =>
  (await postcss([plugin]).process(input, { from: undefined })).css;

function srcFiles(dir = join(ROOT, 'src'), out: string[] = []): string[] {
  for (const e of readdirSync(dir)) {
    const p = join(dir, e);
    if (statSync(p).isDirectory()) srcFiles(p, out);
    else if (/\.(astro|ts|js|mjs)$/.test(e) && !e.endsWith('.test.ts')) out.push(p);
  }
  return out;
}

describe('the CSS entry keeps v3 choices', () => {
  it('has no JavaScript config and only Tailwind\'s own packages', () => {
    expect(existsSync(join(ROOT, 'tailwind.config.mjs'))).toBe(false);
    expect(existsSync(join(ROOT, 'tailwind.config.js'))).toBe(false);
    const pkg = JSON.parse(read('package.json'));
    const deps = { ...pkg.dependencies, ...pkg.devDependencies };
    expect(deps.tailwindcss).toMatch(/^\^?4\./);
    expect(deps['@tailwindcss/postcss']).toBeTruthy();
    expect(deps.autoprefixer).toBeUndefined();
    expect(deps['@tailwindcss/upgrade']).toBeUndefined();
    expect(css).not.toMatch(/@config\b/);
  });

  it('scans src only, as v3\'s content did', () => {
    expect(css).toMatch(/@import 'tailwindcss\/utilities\.css' layer\(utilities\) source\(none\);/);
    expect(css).toMatch(/@source '\.\.\/\*\*\/\*\.\{astro,html,js,jsx,md,mdx,svelte,ts,tsx,vue\}';/);
  });

  it('dark is a class on an ancestor and hover applies on every device', () => {
    expect(css).toContain('@custom-variant dark (&:is(.dark *));');
    expect(css).toContain('@custom-variant hover (&:hover);');
  });

  it('the palette is v3\'s hex values, written as values', () => {
    expect(css).toMatch(/@theme inline reference \{[^}]*--color-\*: initial;/);
    // Line heights in rem, as v3 had them.
    expect(css).toContain('--text-sm--line-height: 1.25rem;');
    expect(css).toContain('--text-base--line-height: 1.5rem;');
    for (const [name, hex] of [['zinc-700', '#3f3f46'], ['emerald-700', '#047857'], ['red-600', '#dc2626'], ['sky-500', '#0ea5e9'], ['gray-200', '#e5e7eb']]) {
      expect(css).toContain(`--color-${name}: ${hex};`);
    }
    expect(css).toMatch(/@import 'tailwindcss\/theme\.css' layer\(theme\) theme\(inline reference\);/);
  });

  it('borders, rings, placeholders and buttons default as in v3', () => {
    expect(css).toMatch(/border-color: #e5e7eb;/);
    expect(css).toMatch(/--tw-ring-color: rgb\(59 130 246 \/ 0\.5\);/);
    expect(css).toMatch(/textarea::placeholder \{\s*opacity: 1;\s*color: #9ca3af;/);
    expect(css).toMatch(/button:not\(:disabled\),\s*\[role='button'\]:not\(:disabled\) \{\s*cursor: pointer;/);
  });

  it('date inputs and list bullets as in v3', () => {
    expect(css).toMatch(/::-webkit-date-and-time-value \{\s*min-height: revert;/);
    expect(css).toMatch(/::-webkit-datetime-edit \{\s*display: revert;/);
    // dark: cannot follow ::marker in v4; the dark rule is written out.
    expect(css).toMatch(/\.prose :where\(li\):is\(\.dark \*\)::marker \{\s*@apply text-zinc-400;/);
    expect(css).not.toMatch(/::marker \{\s*@apply[^}]*dark:/);
  });

  it('every class built at run time by railClass() is in the safelist', () => {
    const inline = [...css.matchAll(/@source inline\('([^']*)'\);/g)].flatMap((m) => m[1].split(/\s+/));
    for (const accent of ['emerald', 'teal', 'sky', 'stone']) {
      for (const c of [`text-${accent}-700`, `dark:text-${accent}-400`, `after:bg-${accent}-500`]) expect(inline).toContain(c);
    }
    for (const c of ['after:scale-x-0', 'after:scale-x-100', 'border-slate-500', 'bg-slate-100', 'dark:bg-slate-800/40']) expect(inline).toContain(c);
  });
});

describe('source uses v4 names the way v3 rendered', () => {
  const files = srcFiles();

  it('every gradient blends in sRGB, as v3 did', () => {
    const bad: string[] = [];
    for (const f of files) {
      for (const m of readFileSync(f, 'utf8').matchAll(/\bbg-(?:linear|radial|conic)-[a-z-]+(\/[a-z0-9]+)?/g)) {
        if (m[1] !== '/srgb') bad.push(`${f.slice(ROOT.length + 1)}: ${m[0]}`);
      }
    }
    expect(bad).toEqual([]);
  });

  it('no v3 name that v4 dropped is left', () => {
    const gone = /(?<![\w-])(?:bg-gradient-to-[a-z]+|flex-shrink-\d|flex-grow(?:-\d)?|(?:bg|text|border|divide|ring|placeholder)-opacity-\d+|overflow-ellipsis|decoration-(?:slice|clone)|backdrop-blur-0)(?![\w-])/;
    const bad = files.filter((f) => gone.test(readFileSync(f, 'utf8'))).map((f) => f.slice(ROOT.length + 1));
    expect(bad).toEqual([]);
  });

  it('a component <style> that uses @apply references the entry', () => {
    const bad: string[] = [];
    for (const f of files.filter((x) => x.endsWith('.astro'))) {
      for (const m of readFileSync(f, 'utf8').matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)) {
        if (/@apply\b/.test(m[1]) && !/@reference "\.\.\/(?:\.\.\/)*styles\/tailwind\.css";/.test(m[1])) bad.push(f.slice(ROOT.length + 1));
      }
    }
    expect(bad).toEqual([]);
  });
});

describe('postcss.config.mjs output fixes', () => {
  it('runs every fix after Tailwind', () => {
    const names = (config.plugins as Array<{ postcssPlugin?: string }>).map((p) => p.postcssPlugin);
    expect(names.slice(1)).toEqual(['drop-color-mix-duplicates', 'hidden-after-display', 'v3-sibling-spacing', 'oklab-as-hex', 'text-sets-line-height', 'hidden-not-important', 'without-layers']);
  });

  it('text-* sets its own line height, so a later rule wins as in v3', async () => {
    const out = await run(textSetsLineHeight,
      '.text-sm{font-size:.875rem;line-height:var(--tw-leading,1.25rem)}.leading-tight{--tw-leading:1.25;line-height:1.25}.x{line-height:var(--y,1)}');
    expect(out).toBe('.text-sm{font-size:.875rem;line-height:1.25rem}.leading-tight{--tw-leading:1.25;line-height:1.25}.x{line-height:var(--y,1)}');
  });

  it('the [hidden] attribute loses to a display class, as in v3', async () => {
    const out = await run(hiddenNotImportant, "[hidden]:where(:not([hidden='until-found'])){display:none!important}.x{display:none!important}");
    expect(out).toBe("[hidden]:where(:not([hidden='until-found'])){display:none}.x{display:none!important}");
  });

  it('writes no cascade layers, so specificity and order decide as in v3', async () => {
    const out = await run(withoutLayers,
      '@layer theme, base, components, utilities;@layer base{a{color:red}}@layer utilities{.p-1{padding:1px}@media (width>=40rem){.sm\\:p-2{padding:2px}}}'
      + '@layer properties{@supports (x:y){*{--tw-a:0}}}');
    expect(out).toBe('a{color:red}.p-1{padding:1px}@media (width>=40rem){.sm\\:p-2{padding:2px}}@supports (x:y){*{--tw-a:0}}');
  });

  it('writes the layers in their declared order, also when a layer\'s blocks are spread out (astro dev)', async () => {
    const out = await run(withoutLayers,
      '@layer properties;@layer theme, base, components, utilities;'
      + '@layer utilities{.p-4{padding:1rem}}@layer base{a{color:red}}@layer components{.prose{color:blue}}'
      + '@layer utilities{.m-1{margin:1px}}@layer properties{@supports (x:y){*{--tw-a:0}}}@property --tw-a{syntax:"*"}');
    expect(out).toBe('@supports (x:y){*{--tw-a:0}}a{color:red}.prose{color:blue}.p-4{padding:1rem}.m-1{margin:1px}@property --tw-a{syntax:"*"}');
  });

  it('writes oklab() back as the sRGB hex Tailwind 3 shipped', async () => {
    // The values Tailwind's minifier writes for white/90, zinc-900/50 and sky-500/5.
    expect(oklabToHex(1, 0, 5.96046e-8, 0.9)).toBe('#ffffffe6');
    expect(oklabToHex(0.210331, 0.00160407, -0.0056366, 0.5)).toBe('#18181b80');
    expect(oklabToHex(0.684687, -0.0798356, -0.124464, 0.05)).toBe('#0ea5e90d');
    const out = await run(oklabAsHex, '.a{background-color:oklab(0% none none/.4)}.b{--tw-gradient-to:oklab(100% 0 5.96046e-8/.9) var(--p)}.c{color:red}');
    expect(out).toBe('.a{background-color:#00000066}.b{--tw-gradient-to:#ffffffe6 var(--p)}.c{color:red}');
  });

  it('drops a color-mix() copy only where the exact colour is already there', async () => {
    const out = await run(dropColorMixDuplicates,
      '.a{color:#0006}.b{color:red}'
      + '@supports (color:color-mix(in lab, red, red)){.a{color:color-mix(in oklab,#000 40%,transparent)}'
      + '.c{color:color-mix(in oklab,var(--x) 40%,transparent)}}');
    expect(out).toContain('.a{color:#0006}');
    expect(out).not.toMatch(/\.a\{color:color-mix/);
    expect(out).toMatch(/@supports \(color:color-mix\(in lab, red, red\)\)\{\.c\{color:color-mix/);
  });

  it('keeps a media query\'s copy when only the plain rule outside it has the colour', async () => {
    const out = await run(dropColorMixDuplicates,
      '.a{color:#0006}@media (width>=40rem){@supports (color:color-mix(in lab, red, red)){.a{color:color-mix(in oklab,#000 40%,transparent)}}}');
    expect(out).toMatch(/@media \(width>=40rem\)\{@supports/);
  });

  it('puts display:none last in its run of display rules', async () => {
    const out = await run(hiddenAfterDisplay,
      '.block{display:block}.hidden{display:none}.inline-flex{display:inline-flex}.table{display:table}.p-1{padding:1px}'
      + '@media (width>=40rem){.sm\\:hidden{display:none}.sm\\:inline{display:inline}}');
    expect(out).toBe('.block{display:block}.inline-flex{display:inline-flex}.table{display:table}.hidden{display:none}.p-1{padding:1px}'
      + '@media (width>=40rem){.sm\\:inline{display:inline}.sm\\:hidden{display:none}}');
  });

  it('turns space-y and divide back into v3\'s sibling rules', async () => {
    const out = await run(v3SiblingSpacing,
      ':where(.space-y-4>:not(:last-child)){margin-block-start:A;margin-block-end:B}'
      + ':where(.md\\:space-y-6 > :not(:last-child)){margin-block-start:A;margin-block-end:B}'
      + ':where(.divide-y>:not(:last-child)){border-top-width:A;border-bottom-width:B}'
      + ':where(.dark\\:divide-zinc-800\\/60:is(.dark *)>:not(:last-child)){border-color:C}'
      + ':where(.other>:not(:last-child)){margin-block-end:B}');
    expect(out).toContain('.space-y-4>:not([hidden])~:not([hidden]){margin-bottom:A;margin-top:B}');
    expect(out).toContain('.md\\:space-y-6>:not([hidden])~:not([hidden]){margin-bottom:A;margin-top:B}');
    expect(out).toContain('.divide-y>:not([hidden])~:not([hidden]){border-bottom-width:A;border-top-width:B}');
    expect(out).toContain('.dark\\:divide-zinc-800\\/60:is(.dark *)>:not([hidden])~:not([hidden]){border-color:C}');
    expect(out).toContain(':where(.other>:not(:last-child)){margin-block-end:B}');
  });
});
