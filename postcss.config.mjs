// Tailwind 4 through PostCSS (@tailwindcss/postcss). Astro 7 minifies CSS with
// Lightning CSS, which adds vendor prefixes for vite.build.cssTarget
// (astro.config.mjs), so autoprefixer is no longer needed.
//
// For a colour with an opacity (bg-zinc-900/40) Tailwind writes the exact
// colour first (#18181b66) and then, inside
// `@supports (color: color-mix(in lab, red, red))`, the same colour again as
// color-mix(). With the palette in hex (src/styles/tailwind.css) the first is
// what Tailwind 3 rendered, so the second only adds bytes: this drops a
// color-mix() rule where the same selector already has its exact colour, and
// keeps it where there is none (a colour from a variable).
// tests/unit/tailwind-v4.test.ts.
const COLOR_MIX_SUPPORTS = 'color:color-mix(in lab, red, red)';

const key = (rule, prop) => {
  const media = [];
  for (let p = rule.parent; p && p.type !== 'root'; p = p.parent) {
    if (p.type === 'atrule' && p.name !== 'supports') media.push(`${p.name} ${p.params}`);
  }
  return `${media.join('|')}§${rule.selector}§${prop}`;
};

export const dropColorMixDuplicates = {
  postcssPlugin: 'drop-color-mix-duplicates',
  OnceExit(root) {
    const plain = new Set();
    root.walkRules((rule) => {
      for (let p = rule.parent; p && p.type !== 'root'; p = p.parent) {
        if (p.type === 'atrule' && p.name === 'supports') return;
      }
      rule.each((d) => {
        if (d.type === 'decl' && !d.value.includes('color-mix(')) plain.add(key(rule, d.prop));
      });
    });
    root.walkAtRules('supports', (at) => {
      if (at.params.replace(/\s+/g, '').replace(/^\(|\)$/g, '') !== COLOR_MIX_SUPPORTS.replace(/\s+/g, '')) return;
      at.walkRules((rule) => {
        rule.each((d) => {
          if (d.type === 'decl' && d.value.includes('color-mix(') && plain.has(key(rule, d.prop))) d.remove();
        });
        if (!rule.nodes.length) rule.remove();
      });
      if (!at.nodes.length) at.remove();
    });
  },
};

// Tailwind 3 wrote `.hidden` after every other display utility, so an
// element with `hidden` and `inline-flex` (toggled from scripts all over the
// app) stayed hidden. Tailwind 4 sorts them by name, and `inline-flex`,
// `inline`, `inline-block` and `table` come after `hidden`. This moves each
// `display: none` rule to the end of its run of display rules (the same
// variant, next to each other), which is where Tailwind 3 had it.
const isDisplayRule = (n) =>
  n.type === 'rule' && n.nodes.length === 1 && n.nodes[0].type === 'decl' && n.nodes[0].prop === 'display';

export const hiddenAfterDisplay = {
  postcssPlugin: 'hidden-after-display',
  OnceExit(root) {
    const containers = [root];
    root.walkAtRules((at) => { if (at.nodes) containers.push(at); });
    for (const c of containers) {
      const kids = c.nodes ?? [];
      for (let i = 0; i < kids.length; ) {
        if (!isDisplayRule(kids[i])) { i++; continue; }
        let j = i;
        while (j < kids.length && isDisplayRule(kids[j])) j++;
        const run = kids.slice(i, j);
        const none = run.filter((n) => n.nodes[0].value === 'none');
        const last = run[run.length - 1];
        for (const n of none.reverse()) if (n !== last) last.after(n);
        i = j;
      }
    }
  },
};

// space-y-* and divide-* as Tailwind 3 wrote them. Tailwind 4 gives every
// child but the last a bottom margin (border) through a zero-specificity
// :where(); Tailwind 3 gave every child after the first a top margin (border),
// skipped [hidden] children, and won over the child's own margin. Different
// results whenever a child is hidden by a class, is the last one shown, or has
// a margin of its own. This turns each such rule back into the v3 form, with
// the same values and variants.
const V4_SIBLINGS = /^:where\((.+?)\s*>\s*:not\(:last-child\)\)$/;
const SWAP = {
  'margin-block-start': 'margin-bottom',
  'margin-block-end': 'margin-top',
  'margin-inline-start': 'margin-right',
  'margin-inline-end': 'margin-left',
  'border-top-width': 'border-bottom-width',
  'border-bottom-width': 'border-top-width',
  'border-left-width': 'border-right-width',
  'border-right-width': 'border-left-width',
  'border-top-style': 'border-bottom-style',
  'border-bottom-style': 'border-top-style',
  'border-left-style': 'border-right-style',
  'border-right-style': 'border-left-style',
};

export const v3SiblingSpacing = {
  postcssPlugin: 'v3-sibling-spacing',
  OnceExit(root) {
    root.walkRules((rule) => {
      const m = V4_SIBLINGS.exec(rule.selector);
      if (!m || !/(^|[^\w-])(\.(?:[\w\\.:/-]*\\:)?(space-[xy]|divide)-?)/.test(m[1])) return;
      rule.selector = `${m[1]}>:not([hidden])~:not([hidden])`;
      for (const d of rule.nodes) if (d.type === 'decl' && SWAP[d.prop]) d.prop = SWAP[d.prop];
    });
  },
};

// A colour with an opacity whose value Tailwind knows (bg-white/90) comes out
// of Tailwind's own minifier as oklab(100% 0 0/.9). Tailwind 3 wrote the sRGB
// colour with an alpha (#ffffffe6), and the two can differ by one level once
// blended. This writes each oklab() back as that sRGB hex.
const NUM = '(-?[\\d.]+(?:e-?\\d+)?|none)';
const OKLAB = new RegExp(`oklab\\(\\s*${NUM}(%?)\\s+${NUM}\\s+${NUM}\\s*(?:\\/\\s*${NUM}(%?))?\\s*\\)`, 'g');
const num = (x) => (x === 'none' ? 0 : Number(x));
const toByte = (x) => Math.max(0, Math.min(255, Math.round(x * 255)));
const gamma = (c) => (c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(c, 1 / 2.4) - 0.055);

export function oklabToHex(L, a, b, alpha = 1) {
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  const rgb = [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ].map((c) => toByte(gamma(c)));
  const bytes = alpha >= 1 ? rgb : [...rgb, toByte(alpha)];
  return '#' + bytes.map((x) => x.toString(16).padStart(2, '0')).join('');
}

export const oklabAsHex = {
  postcssPlugin: 'oklab-as-hex',
  Declaration(d) {
    if (!d.value.includes('oklab(')) return;
    d.value = d.value.replace(OKLAB, (_, L, pct, a, b, alpha, apct) =>
      oklabToHex(num(L) / (pct ? 100 : 1), num(a), num(b),
        alpha === undefined ? 1 : num(alpha) / (apct ? 100 : 1)));
  },
};

// text-* in Tailwind 4 sets `line-height: var(--tw-leading, <size's>)`, so a
// leading-* anywhere on the element wins, also over `md:text-lg`. In Tailwind 3
// text-* set the line height itself and the later rule won: `text-base
// md:text-lg leading-relaxed` had text-lg's line height from md up. This
// writes the size's line height directly, as v3 did.
const LEADING_FALLBACK = /^var\(--tw-leading,\s*(.+)\)$/;

export const textSetsLineHeight = {
  postcssPlugin: 'text-sets-line-height',
  Declaration: {
    'line-height'(d) {
      const m = LEADING_FALLBACK.exec(d.value.trim());
      if (m) d.value = m[1];
    },
  },
};

// Tailwind 4's preflight hides [hidden] with !important; Tailwind 3's did not,
// so a display class on the element won. This drops the !important there.
export const hiddenNotImportant = {
  postcssPlugin: 'hidden-not-important',
  Rule(rule) {
    if (!/^\[hidden\]:where\(:not\(\[hidden=['"]?until-found['"]?\]\)\)$/.test(rule.selector)) return;
    rule.each((d) => { if (d.type === 'decl' && d.prop === 'display') d.important = false; });
  },
};

// Tailwind 4 puts its output in cascade layers (theme, base, components,
// utilities). CSS outside a layer beats every layered rule whatever its
// specificity, so the pages' own styles (BaseLayout's <style is:global>, a
// component's <style>) would win over utilities they lose to today. Tailwind 3
// wrote no layers: specificity and order decided. This removes the layer
// wrappers and writes the rules in the layers' declared order (a layer's
// blocks can be spread out, as in `astro dev`), where the first layer
// statement or block was.
export const withoutLayers = {
  postcssPlugin: 'without-layers',
  OnceExit(root) {
    const order = [];
    const blocks = new Map();
    let anchor = null;
    for (const node of [...root.nodes]) {
      if (node.type !== 'atrule' || node.name !== 'layer') continue;
      const names = node.params.split(',').map((n) => n.trim()).filter(Boolean);
      for (const n of names) if (!order.includes(n)) order.push(n);
      if (node.nodes) {
        const name = names[0] ?? '';
        if (!blocks.has(name)) blocks.set(name, []);
        blocks.get(name).push(...node.nodes);
      }
      if (!anchor) anchor = node;
      else node.remove();
    }
    if (!anchor) return;
    const rules = order.flatMap((n) => blocks.get(n) ?? []);
    for (const [n, list] of blocks) if (!order.includes(n)) rules.push(...list);
    anchor.replaceWith(rules);
    // Nested layers (inside @media or @supports) keep their place.
    root.walkAtRules('layer', (at) => {
      if (at.nodes && at.nodes.length) at.replaceWith(at.nodes);
      else at.remove();
    });
  },
};

export default {
  plugins: [
    (await import('@tailwindcss/postcss')).default(),
    dropColorMixDuplicates,
    hiddenAfterDisplay,
    v3SiblingSpacing,
    oklabAsHex,
    textSetsLineHeight,
    hiddenNotImportant,
    withoutLayers,
  ],
};
