// Tailwind 4 through PostCSS (@tailwindcss/postcss). Astro 7 minifies CSS with
// Lightning CSS, which adds vendor prefixes for vite.build.cssTarget
// (astro.config.mjs), so autoprefixer is no longer needed.
//
// Each fix below matches the exact shape Tailwind writes; tests/unit/
// tailwind-v4.test.ts runs Tailwind itself and fails if an update changes
// that shape, so none of them can stop working without notice.
//
// Tailwind 3 wrote `.hidden` after every other display utility, so an
// element with `hidden` and `inline-flex` (toggled from scripts all over the
// app) stayed hidden. Tailwind 4 sorts them by name, and `inline-flex`,
// `inline`, `inline-block` and `table` come after `hidden`. This moves each
// `display: none` rule to the end of its run of display rules (the same
// variant, next to each other), which is where Tailwind 3 had it.
// Remove when no element has the `hidden` class together with another display
// class of the same variant: scripts toggle the `hidden` attribute instead,
// which wins over a display class in Tailwind 4.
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
// Remove when space-* and divide-* are gone from src (gap-* on a flex or grid
// parent, or a margin on the children), each page checked against screenshots.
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

// Tailwind 4 puts its output in cascade layers (theme, base, components,
// utilities). CSS outside a layer beats every layered rule whatever its
// specificity, so the pages' own styles (BaseLayout's <style is:global>, a
// component's <style>) would win over utilities they lose to today. Tailwind 3
// wrote no layers: specificity and order decided. This removes the layer
// wrappers and writes the rules in the layers' declared order (a layer's
// blocks can be spread out, as in `astro dev`), where the first layer
// statement or block was.
// Remove when every <style> in src and every imported stylesheet (maplibre-gl)
// sits in a layer, so utilities win or lose to it on purpose.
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
    hiddenAfterDisplay,
    v3SiblingSpacing,
    withoutLayers,
  ],
};
