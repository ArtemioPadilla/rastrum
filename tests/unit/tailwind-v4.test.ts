/**
 * Tailwind 4 keeps Tailwind 3's rendering. src/styles/tailwind.css carries
 * the configuration and the v3 choices where v4's defaults differ;
 * postcss.config.mjs fixes three output differences (`hidden` order,
 * space-y/divide on siblings, cascade layers). These tests fail if one of
 * them goes away, or if a Tailwind update changes the shape a fix matches.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import postcss from 'postcss';
import tailwind from '@tailwindcss/postcss';
import config, { hiddenAfterDisplay, v3SiblingSpacing, withoutLayers } from '../../postcss.config.mjs';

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

  it('a breakpoint text size next to leading-* has its own leading, as v3 rendered it', () => {
    // In v4 `leading-relaxed` wins over `md:text-lg`'s line height; in v3 the
    // breakpoint's size set it. text-5xl and up have line-height 1 either way.
    const bad: string[] = [];
    for (const f of files) {
      const text = readFileSync(f, 'utf8');
      // Every string literal (class, className, classList, templates), and
      // each class:list={[...]} as one list of classes.
      const lists = [...text.matchAll(/"([^"\n]*)"|'([^'\n]*)'|`([^`]*)`/g)].map((m) => m[1] ?? m[2] ?? m[3])
        .concat([...text.matchAll(/class:list=\{\[([\s\S]*?)\]\}/g)].map((m) => m[1].replace(/["'`,]/g, ' ')));
      for (const list of lists) {
        const toks = list.split(/[\s"'`]+/);
        if (!toks.some((t) => /^leading-/.test(t))) continue;
        for (const t of toks) {
          const v = /^(sm|md|lg|xl|2xl):text-(xs|sm|base|lg|xl|2xl|3xl|4xl)$/.exec(t);
          if (v && !toks.some((x) => x.startsWith(`${v[1]}:leading-`))) bad.push(`${f.slice(ROOT.length + 1)}: ${t}`);
        }
      }
    }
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
    expect(names.slice(1)).toEqual(['hidden-after-display', 'v3-sibling-spacing', 'without-layers']);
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

// Tailwind itself on the real entry, minified as in a build and not as in
// `astro dev`. If an update changes what Tailwind writes, a fix above would
// match nothing and quietly stop working; these fail first and say which.
describe('Tailwind still writes the shapes the fixes match', () => {
  const entry = css.replace(/^@source '\.\.\/\*\*[^\n]*\n/m, '')
    + "\n@source inline('hidden inline-flex md:hidden md:block space-y-4 md:space-x-2 divide-y');\n";
  const compile = async (minify: boolean, after: postcss.AcceptedPlugin[] = []) =>
    (await postcss([tailwind({ base: ROOT, optimize: minify ? { minify: true } : false }), ...after])
      .process(entry, { from: join(ROOT, 'src/styles/tailwind.css') })).css.replace(/\s+/g, ' ');
  const pos = (out: string, sel: RegExp) => out.search(sel);

  for (const minify of [true, false]) {
    describe(minify ? 'build' : 'dev', () => {
      it('hiddenAfterDisplay: .hidden comes before .inline-flex, one display rule each', async () => {
        const raw = await compile(minify);
        const hidden = pos(raw, /\.hidden ?\{ ?display: ?none;? ?\}/);
        const flex = pos(raw, /\.inline-flex ?\{ ?display: ?inline-flex;? ?\}/);
        expect(hidden, 'Tailwind no longer writes .hidden as one display:none rule: check hiddenAfterDisplay still applies').toBeGreaterThan(-1);
        expect(flex, 'Tailwind no longer writes .inline-flex as one display rule: check hiddenAfterDisplay still applies').toBeGreaterThan(-1);
        expect(hidden, 'Tailwind writes .hidden after .inline-flex by itself now: hiddenAfterDisplay can be removed').toBeLessThan(flex);
        const fixed = await compile(minify, [hiddenAfterDisplay]);
        expect(pos(fixed, /\.hidden ?\{/), 'hiddenAfterDisplay did not move .hidden').toBeGreaterThan(pos(fixed, /\.inline-flex ?\{/));
        expect(pos(fixed, /\.md\\:hidden ?\{/), 'hiddenAfterDisplay did not move md:hidden').toBeGreaterThan(pos(fixed, /\.md\\:block ?\{/));
      });

      it('v3SiblingSpacing: space-* and divide-* are :where(X > :not(:last-child))', async () => {
        const raw = await compile(minify);
        for (const c of ['space-y-4', 'md\\\\:space-x-2', 'divide-y']) {
          expect(raw, `Tailwind writes ${c} in a new shape: update or remove v3SiblingSpacing`)
            .toMatch(new RegExp(`:where\\(\\.${c} ?> ?:not\\(:last-child\\)\\)`));
        }
        const fixed = await compile(minify, [v3SiblingSpacing]);
        expect(fixed, 'v3SiblingSpacing left a v4 sibling rule').not.toMatch(/:not\(:last-child\)/);
        expect(fixed).toMatch(/\.space-y-4 ?> ?:not\(\[hidden\]\) ?~ ?:not\(\[hidden\]\) ?\{ ?[^}]*margin-top/);
        expect(fixed).toMatch(/\.divide-y ?> ?:not\(\[hidden\]\) ?~ ?:not\(\[hidden\]\) ?\{ ?[^}]*border-top-width/);
      });

      it('withoutLayers: Tailwind writes top-level @layer blocks', async () => {
        const raw = await compile(minify);
        expect(raw, 'Tailwind writes no @layer utilities block: check withoutLayers still applies').toMatch(/@layer utilities ?\{/);
        const fixed = await compile(minify, [withoutLayers]);
        expect(fixed, 'withoutLayers left a cascade layer').not.toMatch(/@layer\b/);
        expect(pos(fixed, /\.space-y-4\b/), 'utilities are no longer after preflight').toBeGreaterThan(pos(fixed, /::file-selector-button/));
      });
    });
  }
});
